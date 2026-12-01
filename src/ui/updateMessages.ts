import { plural, quote } from '../util/format';

/** At most this many branches are named in a summary; longer lists are counted instead. */
const MAX_NAMED = 3;

export interface BranchUpdate {
	readonly branch: string;
	readonly upstream: string;
	/** Commits the update brought in. */
	readonly commits: number;
	/** False when the branch was fast-forwarded without being checked out. */
	readonly checkedOut: boolean;
	/** Set when more than one repository is open, so the message says which one. */
	readonly repository?: string;
}

/**
 * The status bar message after updating one branch. It always names the updated branch, says when
 * that branch is not the checked-out one, and names the repository when several are open, so an
 * update of another branch cannot be mistaken for an update of the current one.
 */
export function describeBranchUpdate(update: BranchUpdate): string {
	const subject = `${quote(update.branch)}${update.checkedOut ? '' : ' (not checked out)'}${update.repository ? ` in ${quote(update.repository)}` : ''}`;
	return update.commits === 0
		? `${subject} is already up to date with ${update.upstream}`
		: `${subject} updated with ${plural(update.commits, 'commit')} from ${update.upstream}`;
}

export interface UpdatedBranch {
	readonly branch: string;
	readonly repository: string;
}

/** Summary after updating several branches; up to three are named, more are counted. */
export function describeUpdatedBranches(branches: readonly UpdatedBranch[], nameRepositories: boolean): string {
	if (branches.length <= MAX_NAMED) {
		const names = branches.map(entry => nameRepositories ? `${quote(entry.branch)} in ${quote(entry.repository)}` : quote(entry.branch));
		return `Updated ${names.join(', ')}`;
	}
	const repositoryCount = new Set(branches.map(entry => entry.repository)).size;
	const where = nameRepositories && repositoryCount > 1 ? ` in ${plural(repositoryCount, 'repository', 'repositories')}` : '';
	return `Updated ${plural(branches.length, 'branch', 'branches')}${where}`;
}

export interface RepositoryUpdate {
	readonly repository: string;
	readonly branch: string;
	readonly commits: number;
}

/** Summary of Update Project across several repositories. */
export function describeProjectUpdate(updates: readonly RepositoryUpdate[]): string {
	const changed = updates.filter(update => update.commits > 0);
	if (changed.length === 0) {
		return `All files are up-to-date in ${plural(updates.length, 'repository', 'repositories')}`;
	}
	const names = changed.length <= MAX_NAMED
		? changed.map(update => `${quote(update.branch)} in ${quote(update.repository)} (${plural(update.commits, 'commit')})`).join(', ')
		: plural(changed.length, 'branch', 'branches');
	const upToDate = updates.length - changed.length;
	return `Updated ${names}${upToDate > 0 ? ` · ${upToDate} already up to date` : ''}`;
}

/**
 * Progress message for work running in several repositories at once. Naming the repositories that
 * are still running shows which one holds the operation up (e.g. a fetch from an unresponsive server).
 */
export function describePending(total: number, pending: readonly string[]): string {
	const done = `${total - pending.length} of ${total} done`;
	return pending.length > 0 && pending.length <= MAX_NAMED ? `${done} · waiting for ${pending.join(', ')}` : done;
}
