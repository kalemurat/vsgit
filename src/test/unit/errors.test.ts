import * as assert from 'assert';
import * as vscode from 'vscode';
import { GitCommandError } from '../../git/cli';
import { isCancellation, isFastForwardRejected, needsCredentialPrompt } from '../../git/errors';

const failure = (stderr: string): GitCommandError => new GitCommandError(['fetch', 'origin'], 128, '', stderr);

suite('git errors', () => {
	test('credential prompts that git could not show are recognised (real git output)', () => {
		for (const stderr of [
			"fatal: could not read Username for 'https://bitbucket.example.com': terminal prompts disabled",
			"fatal: could not read Password for 'https://user@bitbucket.example.com': terminal prompts disabled",
			"remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/org/repo.git/'",
			'Host key verification failed.\nfatal: Could not read from remote repository.',
			'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.',
		]) {
			assert.strictEqual(needsCredentialPrompt(failure(stderr)), true, stderr);
		}
	});

	test('other failures are not retried through the credential prompt', () => {
		for (const stderr of [
			' ! [rejected]        feature    -> feature  (non-fast-forward)',
			"fatal: unable to access 'https://bitbucket.example.com/x.git/': Could not resolve host: bitbucket.example.com",
			"fatal: couldn't find remote ref refs/heads/gone",
			"fatal: refusing to fetch into branch 'refs/heads/develop' checked out at '/work/app'",
			"fatal: '/nowhere/repo.git' does not appear to be a git repository",
		]) {
			assert.strictEqual(needsCredentialPrompt(failure(stderr)), false, stderr);
		}
		assert.strictEqual(needsCredentialPrompt(new vscode.CancellationError()), false);
	});

	test('a rejected fast-forward from the git CLI is recognised', () => {
		assert.strictEqual(isFastForwardRejected(failure(' ! [rejected]        feature    -> feature  (non-fast-forward)')), true);
	});

	test('only a CancellationError is a cancellation', () => {
		assert.strictEqual(isCancellation(new vscode.CancellationError()), true);
		assert.strictEqual(isCancellation(failure('Cancelled')), false);
		assert.strictEqual(isCancellation(undefined), false);
	});

	test('a failure without stderr keeps stdout as its message (e.g. merge conflicts)', () => {
		const error = new GitCommandError(['merge'], 1, 'Auto-merging a.txt\nCONFLICT (content): Merge conflict in a.txt\n', '');
		assert.match(error.message, /CONFLICT \(content\)/);
	});
});
