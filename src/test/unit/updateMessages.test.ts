import * as assert from 'assert';
import { describeBranchUpdate, describePending, describeProjectUpdate, describeUpdatedBranches } from '../../ui/updateMessages';

suite('update messages', () => {
	test('a branch updated without checkout is marked as such, so it cannot pass for the current branch', () => {
		assert.strictEqual(
			describeBranchUpdate({ branch: 'develop', upstream: 'origin/develop', commits: 3, checkedOut: false }),
			"'develop' (not checked out) updated with 3 commits from origin/develop");
		assert.strictEqual(
			describeBranchUpdate({ branch: 'develop', upstream: 'origin/develop', commits: 0, checkedOut: false }),
			"'develop' (not checked out) is already up to date with origin/develop");
	});

	test('the checked-out branch is named, with the repository when several are open', () => {
		assert.strictEqual(
			describeBranchUpdate({ branch: 'main', upstream: 'origin/main', commits: 1, checkedOut: true }),
			"'main' updated with 1 commit from origin/main");
		assert.strictEqual(
			describeBranchUpdate({ branch: 'main', upstream: 'origin/main', commits: 0, checkedOut: true, repository: 'api' }),
			"'main' in 'api' is already up to date with origin/main");
		assert.strictEqual(
			describeBranchUpdate({ branch: 'master', upstream: 'origin/master', commits: 2, checkedOut: false, repository: 'web' }),
			"'master' (not checked out) in 'web' updated with 2 commits from origin/master");
	});

	test('several updated branches are named up to three, then counted', () => {
		assert.strictEqual(describeUpdatedBranches([{ branch: 'main', repository: 'a' }, { branch: 'feature', repository: 'a' }], false),
			"Updated 'main', 'feature'");
		assert.strictEqual(describeUpdatedBranches([{ branch: 'develop', repository: 'a' }, { branch: 'develop', repository: 'b' }], true),
			"Updated 'develop' in 'a', 'develop' in 'b'");
		const many = ['a', 'b', 'c', 'd'].map(repository => ({ branch: 'develop', repository }));
		assert.strictEqual(describeUpdatedBranches(many, true), 'Updated 4 branches in 4 repositories');
		assert.strictEqual(describeUpdatedBranches(many.map(entry => ({ ...entry, repository: 'a' })), false), 'Updated 4 branches');
	});

	test('Update Project names the branches that received commits and counts the rest', () => {
		assert.strictEqual(describeProjectUpdate([
			{ repository: 'a', branch: 'develop', commits: 0 },
			{ repository: 'b', branch: 'master', commits: 0 },
		]), 'All files are up-to-date in 2 repositories');
		assert.strictEqual(describeProjectUpdate([
			{ repository: 'a', branch: 'develop', commits: 2 },
			{ repository: 'b', branch: 'master', commits: 0 },
			{ repository: 'c', branch: 'develop', commits: 0 },
		]), "Updated 'develop' in 'a' (2 commits) · 2 already up to date");
		const changed = ['a', 'b', 'c', 'd'].map(repository => ({ repository, branch: 'develop', commits: 1 }));
		assert.strictEqual(describeProjectUpdate(changed), 'Updated 4 branches');
	});

	test('progress names the repositories still running when there are few', () => {
		assert.strictEqual(describePending(10, []), '10 of 10 done');
		assert.strictEqual(describePending(10, ['form']), '9 of 10 done · waiting for form');
		assert.strictEqual(describePending(10, ['a', 'b', 'c']), '7 of 10 done · waiting for a, b, c');
		assert.strictEqual(describePending(10, ['a', 'b', 'c', 'd']), '6 of 10 done');
	});
});
