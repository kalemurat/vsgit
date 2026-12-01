import * as assert from 'assert';
import { describeStatusTooltip } from '../../ui/statusTooltip';

suite('status bar tooltip', () => {
	test('names the current branch and ties the comparison to the last fetch', () => {
		assert.strictEqual(
			describeStatusTooltip({ repository: 'vsgit', branch: 'develop', upstream: 'origin/develop', ahead: 0, behind: 0, lastFetch: '57 minutes ago' }),
			'**vsgit** — current branch `develop`\n\n' +
			'Compared with `origin/develop`: no incoming or outgoing commits (last fetch, 57 minutes ago)\n\n' +
			'_Click to show branches_');
	});

	test('lists incoming and outgoing commits, or says the remotes were never fetched', () => {
		assert.strictEqual(
			describeStatusTooltip({ repository: 'vsgit', branch: 'main', upstream: 'origin/main', ahead: 1, behind: 2 }).split('\n\n')[1],
			'Compared with `origin/main`: $(arrow-down) 2 incoming commits · $(arrow-up) 1 outgoing commit (never fetched)');
	});

	test('covers a branch without upstream, a detached HEAD and an unfinished operation', () => {
		assert.deepStrictEqual(
			describeStatusTooltip({ repository: 'vsgit', branch: 'local', ahead: 0, behind: 0, lastFetch: 'just now' }).split('\n\n').slice(1, 3),
			['`local` has no tracked branch', 'Last fetch: just now']);
		assert.deepStrictEqual(
			describeStatusTooltip({ repository: 'my-repo', detachedAt: 'abc12345', ahead: 0, behind: 0, ongoing: 'Rebasing' }).split('\n\n'),
			['**my\\-repo** — HEAD is detached at `abc12345`', 'Never fetched', '$(warning) Rebasing — finish or abort it from the Git menu', '_Click to show branches_']);
	});
});
