import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { VsgitApi } from '../../extension';
import type { Flows } from '../../flows/context';
import type { OperationRunner } from '../../flows/runner';
import { isCancellation } from '../../git/errors';
import type { GitRepository } from '../../git/gitRepository';
import type { RepositoryRegistry } from '../../git/repositoryRegistry';
import type { GitExtension } from '../../typings/git';
import { createFixture, type Fixture } from './fixture';

const EXTENSION_ID = 'undefined_publisher.vsgit';

/**
 * A cancelled operation must settle well before `GitCli`'s 5 s grace period would settle it anyway;
 * settling sooner proves that git and its helpers were really stopped.
 */
const PROMPT_MS = 4000;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, timeoutMs = 20000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) {
			return value;
		}
		if (Date.now() > deadline) {
			throw new Error('Timed out waiting for condition');
		}
		await sleep(100);
	}
}

/**
 * Makes every fetch from `origin` hang, like a fetch from an unresponsive server: the remote side
 * sleeps for two minutes before serving. The odd duration identifies that sleep process, to check
 * that cancelling ended it as well.
 */
function slowRemote(fixture: Fixture): string {
	const marker = `120.${process.pid}${Math.floor(Math.random() * 1e6)}`;
	fixture.git(fixture.work, 'config', 'remote.origin.uploadpack', `sleep ${marker}; git-upload-pack`);
	return marker;
}

function fastRemote(fixture: Fixture): void {
	fixture.git(fixture.work, 'config', '--unset', 'remote.origin.uploadpack');
}

function isRunning(marker: string): boolean {
	try {
		execFileSync('pgrep', ['-f', `sleep ${marker}`]);
		return true;
	} catch {
		return false;
	}
}

function lockFiles(fixture: Fixture): string[] {
	const found: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(file);
			} else if (entry.name.endsWith('.lock')) {
				found.push(path.relative(fixture.work, file));
			}
		}
	};
	walk(path.join(fixture.work, '.git'));
	return found;
}

/** Pushes a commit to `origin/main` from the other clone, so the next fetch has something to bring in. */
function pushNewCommit(fixture: Fixture): string {
	const hash = fixture.commit(fixture.other, 'readme.txt', `three ${Date.now()}\n`, 'Third');
	fixture.git(fixture.other, 'push', '-q', 'origin', 'main');
	return hash;
}

const rev = (fixture: Fixture, ref: string): string => fixture.git(fixture.work, 'rev-parse', ref);

/**
 * Cancellation of network operations, against real repositories and real git processes. The Cancel
 * button of a progress notification cannot be clicked from a test; `OperationRunner.cancelAll`
 * cancels the same token.
 */
suite('Cancellation (end to end)', function () {
	this.timeout(60000);

	let flows: Flows;
	let registry: RepositoryRegistry;
	let runner: OperationRunner;
	const fixtures: Fixture[] = [];

	suiteSetup(async () => {
		const api = await vscode.extensions.getExtension<VsgitApi>(EXTENSION_ID)!.activate();
		assert.ok(api.flows && api.registry && api.runner);
		flows = api.flows;
		registry = api.registry;
		runner = api.runner;
	});

	suiteTeardown(() => fixtures.forEach(fixture => fixture.dispose()));

	async function open(): Promise<{ fixture: Fixture; repository: GitRepository }> {
		const fixture = createFixture();
		fixtures.push(fixture);
		const git = vscode.extensions.getExtension<GitExtension>('vscode.git')!.exports.getAPI(1);
		await git.openRepository(vscode.Uri.file(fixture.work));
		const repository = await waitFor(() => registry.all.find(candidate => candidate.root === fixture.work));
		await repository.api.status();
		await waitFor(() => repository.api.state.HEAD?.name === 'main' && repository.api.state.HEAD.upstream ? true : undefined);
		return { fixture, repository };
	}

	/** Waits until the hanging fetch is in flight, then presses Cancel; resolves with the time of the press. */
	async function cancelWhileFetching(marker: string): Promise<number> {
		await waitFor(() => isRunning(marker) ? true : undefined);
		assert.ok(runner.cancelAll() > 0, 'a cancellable operation is running');
		return Date.now();
	}

	async function assertStoppedCleanly(fixture: Fixture, marker: string, cancelledAt: number): Promise<void> {
		const elapsed = Date.now() - cancelledAt;
		assert.ok(elapsed < PROMPT_MS, `settled ${elapsed} ms after Cancel`);
		await waitFor(() => isRunning(marker) ? undefined : true, 2000);
		assert.deepStrictEqual(lockFiles(fixture), [], 'no lock files left behind');
	}

	test('cancelling a fetch stops git and its remote side, and a later fetch works', async () => {
		const { fixture, repository } = await open();
		const pushed = pushNewCommit(fixture);
		const before = rev(fixture, 'origin/main');
		const marker = slowRemote(fixture);
		const source = new vscode.CancellationTokenSource();

		const fetching = repository.fetchAll(source.token);
		await waitFor(() => isRunning(marker) ? true : undefined);
		const cancelledAt = Date.now();
		source.cancel();
		await assert.rejects(fetching, error => isCancellation(error));

		await assertStoppedCleanly(fixture, marker, cancelledAt);
		assert.strictEqual(rev(fixture, 'origin/main'), before, 'remote-tracking branch unchanged');
		fastRemote(fixture);
		await repository.fetchAll();
		assert.strictEqual(rev(fixture, 'origin/main'), pushed, 'the repository is intact');
	});

	test('an already cancelled token starts no git process', async () => {
		const { fixture, repository } = await open();
		const marker = slowRemote(fixture);
		const source = new vscode.CancellationTokenSource();
		source.cancel();

		await assert.rejects(repository.fetchAll(source.token), error => isCancellation(error));
		await sleep(300);
		assert.strictEqual(isRunning(marker), false);
	});

	test('Cancel during Update of a branch that is not checked out leaves the branch unchanged', async () => {
		const { fixture, repository } = await open();
		const feature = (await repository.getRefs()).local.find(branch => branch.name === 'feature')!;
		const before = rev(fixture, 'feature');
		const marker = slowRemote(fixture);

		const updating = flows.sync.updateBranch(repository, feature);
		const cancelledAt = await cancelWhileFetching(marker);
		await updating;

		await assertStoppedCleanly(fixture, marker, cancelledAt);
		assert.strictEqual(rev(fixture, 'feature'), before);
		assert.strictEqual(fixture.git(fixture.work, 'branch', '--show-current'), 'main');
		fastRemote(fixture);
		await flows.sync.updateBranch(repository, feature);
		assert.strictEqual(rev(fixture, 'feature'), rev(fixture, 'origin/feature'), 'Update works afterwards');
	});

	test('Cancel during Update of the current branch fetches and merges nothing', async () => {
		const { fixture, repository } = await open();
		pushNewCommit(fixture);
		const head = rev(fixture, 'main');
		const tracking = rev(fixture, 'origin/main');
		const marker = slowRemote(fixture);

		const updating = flows.sync.updateCurrentBranch(repository, 'merge');
		const cancelledAt = await cancelWhileFetching(marker);
		assert.strictEqual(await updating, false);

		await assertStoppedCleanly(fixture, marker, cancelledAt);
		assert.strictEqual(rev(fixture, 'main'), head);
		assert.strictEqual(rev(fixture, 'origin/main'), tracking);
		assert.strictEqual(await repository.getOngoingOperation(), undefined, 'no merge started');
		assert.strictEqual(fixture.git(fixture.work, 'status', '--porcelain'), '');
		fastRemote(fixture);
		assert.strictEqual(await flows.sync.updateCurrentBranch(repository, 'merge'), true);
		assert.strictEqual(rev(fixture, 'main'), rev(fixture, 'origin/main'), 'Update works afterwards');
	});

	test('cancelling Update Project changes no branch, also where the fetch had already finished', async () => {
		const fast = await open();
		const slow = await open();
		const fastPushed = pushNewCommit(fast.fixture);
		pushNewCommit(slow.fixture);
		const fastHead = rev(fast.fixture, 'main');
		const slowHead = rev(slow.fixture, 'main');
		const slowTracking = rev(slow.fixture, 'origin/main');
		const marker = slowRemote(slow.fixture);

		const updating = flows.sync.updateCurrentBranches([fast.repository, slow.repository], 'merge');
		await waitFor(() => rev(fast.fixture, 'origin/main') === fastPushed ? true : undefined);
		const cancelledAt = await cancelWhileFetching(marker);
		const results = await updating;

		await assertStoppedCleanly(slow.fixture, marker, cancelledAt);
		assert.deepStrictEqual([results.get(fast.repository), results.get(slow.repository)], ['cancelled', 'cancelled']);
		assert.strictEqual(rev(fast.fixture, 'main'), fastHead, 'fetched but not merged');
		assert.strictEqual(rev(slow.fixture, 'main'), slowHead);
		assert.strictEqual(rev(slow.fixture, 'origin/main'), slowTracking);
	});

	test('cancelling Fetch across repositories keeps the finished fetches and stops the rest', async () => {
		const fast = await open();
		const slow = await open();
		const fastPushed = pushNewCommit(fast.fixture);
		pushNewCommit(slow.fixture);
		const slowTracking = rev(slow.fixture, 'origin/main');
		const marker = slowRemote(slow.fixture);

		const fetching = flows.sync.fetch([fast.repository, slow.repository]);
		await waitFor(() => rev(fast.fixture, 'origin/main') === fastPushed ? true : undefined);
		const cancelledAt = await cancelWhileFetching(marker);
		await fetching;

		await assertStoppedCleanly(slow.fixture, marker, cancelledAt);
		assert.strictEqual(rev(fast.fixture, 'origin/main'), fastPushed);
		assert.strictEqual(rev(slow.fixture, 'origin/main'), slowTracking);
	});

	test('Cancel in Update Branches keeps the branches already updated and leaves the others', async () => {
		const { fixture, repository } = await open();
		const featureBefore = rev(fixture, 'feature');
		const marker = slowRemote(fixture);
		const { local } = await repository.getRefs();
		// Within a repository branches update in order: `main` merges locally, then `feature`'s fast-forward hangs.
		const entries = ['main', 'feature'].map(name => ({ repository, branch: local.find(branch => branch.name === name)! }));

		const updating = flows.sync.updateBranches(entries, 'merge');
		const cancelledAt = await cancelWhileFetching(marker);
		const result = await updating;

		await assertStoppedCleanly(fixture, marker, cancelledAt);
		assert.deepStrictEqual(result.updated.map(entry => entry.branch.name), ['main']);
		assert.deepStrictEqual(result.cancelled.map(entry => entry.branch.name), ['feature']);
		assert.deepStrictEqual(result.failed, []);
		assert.strictEqual(rev(fixture, 'main'), rev(fixture, 'origin/main'));
		assert.strictEqual(rev(fixture, 'feature'), featureBefore);
	});

	test('Cancel during Pull leaves the current branch untouched', async () => {
		const { fixture, repository } = await open();
		const source = (await repository.getRefs()).remote.find(branch => branch.name === 'origin/feature')!;
		const head = rev(fixture, 'main');
		const marker = slowRemote(fixture);

		const pulling = flows.sync.pullInto(repository, source, 'merge');
		const cancelledAt = await cancelWhileFetching(marker);
		await pulling;

		await assertStoppedCleanly(fixture, marker, cancelledAt);
		assert.strictEqual(rev(fixture, 'main'), head);
		assert.strictEqual(await repository.getOngoingOperation(), undefined);
		assert.strictEqual(fixture.git(fixture.work, 'status', '--porcelain'), '');
	});

	test("a fetch that needs a credential prompt is retried through VS Code's Git API; other failures are not", async () => {
		const { fixture, repository } = await open();
		const server = http.createServer((_, response) => {
			response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="vsgit"' });
			response.end();
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;
		// No credential helper, so git has to ask, which the extension's own git processes cannot.
		fixture.git(fixture.work, 'config', 'credential.helper', '');
		fixture.git(fixture.work, 'remote', 'add', 'secured', `http://127.0.0.1:${port}/repo.git`);
		fixture.git(fixture.work, 'remote', 'add', 'missing', path.join(fixture.root, 'missing.git'));
		// Stand-in for the API's fetch, which would open VS Code's credential prompt.
		const api = repository.api as unknown as { fetch: (options: unknown) => Promise<void> };
		const original = api.fetch;
		const calls: unknown[] = [];
		api.fetch = async options => { calls.push(options); };
		try {
			await repository.fetch('secured');
			assert.deepStrictEqual(calls, [{ remote: 'secured', ref: undefined }]);

			await assert.rejects(repository.fetch('missing'), /does not appear to be a git repository/);
			assert.strictEqual(calls.length, 1, 'not retried through the API');
		} finally {
			api.fetch = original;
			server.close();
		}
	});
});
