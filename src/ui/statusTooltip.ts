import { plural } from '../util/format';

export interface StatusTooltipState {
	readonly repository: string;
	/** The checked-out branch; undefined when HEAD is detached or there are no commits yet. */
	readonly branch?: string;
	/** Short commit hash of a detached HEAD. */
	readonly detachedAt?: string;
	/** `remote/branch` the current branch tracks. */
	readonly upstream?: string;
	readonly ahead: number;
	readonly behind: number;
	/** Label of an unfinished merge/rebase/cherry-pick/revert, e.g. "Rebasing". */
	readonly ongoing?: string;
	/** When the remotes were last fetched, already formatted ("57 minutes ago"); undefined if never. */
	readonly lastFetch?: string;
}

/**
 * Markdown for the branch status bar item's hover. VS Code shows it whenever the pointer rests on
 * the item, which is often right after an action started from the Branches popup, next to that
 * action's status bar message. So every line names the checked-out branch it describes, and the
 * comparison with the tracked branch is tied to the last fetch: an update of another branch must
 * not read as if the current branch had just been updated or checked.
 */
export function describeStatusTooltip(state: StatusTooltipState): string {
	const lines: string[] = [];
	if (state.branch) {
		lines.push(`**${escape(state.repository)}** — current branch ${code(state.branch)}`);
	} else if (state.detachedAt) {
		lines.push(`**${escape(state.repository)}** — HEAD is detached at ${code(state.detachedAt)}`);
	} else {
		lines.push(`**${escape(state.repository)}** — no branch`);
	}
	const lastFetch = state.lastFetch ? `last fetch, ${state.lastFetch}` : 'never fetched';
	if (state.branch && state.upstream) {
		const counts = [
			state.behind > 0 ? `$(arrow-down) ${plural(state.behind, 'incoming commit')}` : '',
			state.ahead > 0 ? `$(arrow-up) ${plural(state.ahead, 'outgoing commit')}` : '',
		].filter(Boolean);
		const status = counts.length > 0 ? counts.join(' · ') : 'no incoming or outgoing commits';
		lines.push(`Compared with ${code(state.upstream)}: ${status} (${lastFetch})`);
	} else {
		if (state.branch) {
			lines.push(`${code(state.branch)} has no tracked branch`);
		}
		lines.push(state.lastFetch ? `Last fetch: ${state.lastFetch}` : 'Never fetched');
	}
	if (state.ongoing) {
		lines.push(`$(warning) ${state.ongoing} — finish or abort it from the Git menu`);
	}
	lines.push('_Click to show branches_');
	return lines.join('\n\n');
}

/** Backslash escapes are literal inside code spans, so only backticks need replacing there. */
function code(text: string): string {
	return `\`${text.replace(/`/g, "'")}\``;
}

function escape(text: string): string {
	return text.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}
