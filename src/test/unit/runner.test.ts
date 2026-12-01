import * as assert from 'assert';
import * as vscode from 'vscode';
import { isCancellation } from '../../git/errors';
import type { GitRepository } from '../../git/gitRepository';
import { exclusive, isCancelled, OperationRunner } from '../../flows/runner';
import { SerialQueue } from '../../util/async';

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

function fakeRepository(): GitRepository {
	const queue = new SerialQueue();
	return { root: '/repo', name: 'repo', exclusive: <T>(task: () => Promise<T>) => queue.run(task) } as unknown as GitRepository;
}

function fakeLog(): vscode.LogOutputChannel & { readonly lines: string[] } {
	const lines: string[] = [];
	return { lines, info: (line: string) => lines.push(`info ${line}`), error: (line: string) => lines.push(`error ${line}`) } as unknown as vscode.LogOutputChannel & { readonly lines: string[] };
}

suite('operation runner', () => {
	test('a task waiting behind another one is cancelled at once and never runs', async () => {
		const repository = fakeRepository();
		const blocker = deferred();
		const first = repository.exclusive(() => blocker.promise);
		const source = new vscode.CancellationTokenSource();
		let ran = false;
		const second = exclusive(repository, async () => { ran = true; }, source.token);

		source.cancel();
		await assert.rejects(second, error => isCancellation(error));
		assert.strictEqual(ran, false, 'not started while the first task runs');

		blocker.resolve();
		await first;
		await repository.exclusive(async () => undefined);
		assert.strictEqual(ran, false, 'skipped when its turn comes');
	});

	test('a task that has started is not interrupted by the token', async () => {
		const repository = fakeRepository();
		const source = new vscode.CancellationTokenSource();
		const step = deferred();
		const started = deferred();
		const task = exclusive(repository, async () => {
			started.resolve();
			await step.promise;
			return 'finished';
		}, source.token);

		await started.promise;
		source.cancel();
		step.resolve();
		assert.strictEqual(await task, 'finished');
	});

	test('an already cancelled token never queues the task', async () => {
		const source = new vscode.CancellationTokenSource();
		source.cancel();
		let ran = false;
		await assert.rejects(exclusive(fakeRepository(), async () => { ran = true; }, source.token), error => isCancellation(error));
		assert.strictEqual(ran, false);
	});

	test('a cancelled run is logged as cancelled, not reported as a failure', async () => {
		const log = fakeLog();
		const runner = new OperationRunner(log);
		const outcome = await runner.run(fakeRepository(), 'Fetching repo', () => Promise.reject(new vscode.CancellationError()), { showProgress: false });

		assert.strictEqual(isCancelled(outcome), true);
		assert.deepStrictEqual(log.lines, ['info Fetching repo cancelled in /repo']);
	});
});
