import * as vscode from 'vscode';
import { errorSummary, isFastForwardRejected, isPushRejected } from '../git/errors';
import type { GitRepository } from '../git/gitRepository';
import type { CommitSummary, LocalBranch, MergeOption, RemoteBranch, UpdateMethod } from '../git/types';
import { Settings } from '../settings';
import { openCommitChanges, toCommitItem, type CommitPickItem } from '../ui/commits';
import { buildIncomingItems, hasIncomingCommits, type IncomingBranch, type IncomingBranchItem } from '../ui/incomingBranches';
import { confirm, separator, showMultiPicker, showPicker, type Separator } from '../ui/quickInput';
import { sortRefs } from '../ui/refItems';
import { describeBranchUpdate, describePending, describeProjectUpdate, describeUpdatedBranches } from '../ui/updateMessages';
import { plural, quote } from '../util/format';
import type { FlowContext, Flows } from './context';
import { isCancelled, type ReportProgress } from './runner';

type UpdateChoice = UpdateMethod | 'reset';

export interface BranchUpdateResult {
	readonly updated: readonly IncomingBranch[];
	/** Branches that are not checked out and could not be fast-forwarded because they have local commits. */
	readonly rejected: readonly IncomingBranch[];
	/** Failures the runner already reported (network, conflicts, …). */
	readonly failed: readonly IncomingBranch[];
	/** Branches left as they were because the user cancelled. */
	readonly cancelled: readonly IncomingBranch[];
}

/** What updating the checked-out branch did in one repository; `skipped` covers a detached HEAD, no tracked branch or a declined reset. */
export type CurrentBranchUpdate = 'updated' | 'failed' | 'cancelled' | 'skipped';

interface FetchResult {
	readonly fetched: readonly GitRepository[];
	readonly total: number;
	readonly allSucceeded: boolean;
	readonly cancelled: boolean;
}

interface UpdatePlan {
	readonly repository: GitRepository;
	readonly branch: string;
	readonly upstream: string;
	/** False when the branch tracks another local branch, which needs no fetch. */
	readonly fetchFirst: boolean;
}

interface UpdateMethodItem extends vscode.QuickPickItem {
	readonly method: UpdateChoice;
}

type PullOption = MergeOption | '--rebase';

interface PullOptionItem extends vscode.QuickPickItem {
	readonly option: PullOption;
}

interface RemoteBranchItem extends vscode.QuickPickItem {
	readonly branch: RemoteBranch;
}

interface PushTarget {
	readonly remote: string;
	readonly branch: string;
	readonly setUpstream: boolean;
}

interface PushActionItem extends vscode.QuickPickItem {
	readonly force: boolean;
}

/**
 * Fetch, Pull, Push, Update Project and per-branch Update.
 *
 * Network steps (fetches, fast-forwards) run under a notification with a Cancel button, which stops
 * the git processes still running. Merge, rebase and reset steps run afterwards in the status bar
 * and are never interrupted, because stopping git midway would leave a half-updated working tree;
 * a cancel pressed before they start skips them.
 */
export class SyncFlows {
	constructor(private readonly ctx: FlowContext, private readonly flows: Flows) {}

	/** Fetches all remotes of every given repository (the Branches popup's fetch button). */
	async fetch(repositories: readonly GitRepository[]): Promise<void> {
		const result = await this.fetchRepositories(repositories);
		if (result?.cancelled) {
			this.reportFetchCancelled(result);
		} else if (result?.allSucceeded) {
			vscode.window.setStatusBarMessage('$(check) Fetch finished', 4000);
		}
	}

	/**
	 * Git | Fetch: fetches all remotes of every given repository, then reports the local branches
	 * that have incoming commits and offers to update them.
	 */
	async fetchAndReview(repositories: readonly GitRepository[]): Promise<void> {
		const result = await this.fetchRepositories(repositories);
		if (!result) {
			return;
		}
		if (result.cancelled) {
			this.reportFetchCancelled(result);
			return;
		}
		const incoming = await this.findIncomingBranches(result.fetched);
		if (incoming.length === 0) {
			if (result.allSucceeded) {
				vscode.window.setStatusBarMessage('$(check) Fetch finished: no branch has incoming commits', 5000);
			}
			return;
		}
		// Not awaited: the notification may wait in the notification center long after the fetch.
		void this.offerIncomingUpdate(incoming, result.fetched).catch(error => this.ctx.runner.error(errorSummary(error)));
	}

	/**
	 * Local branches of the given repositories whose tracked branch has commits they lack, as of the
	 * last fetch. Repositories are ordered by name, the current branch first within each.
	 */
	async findIncomingBranches(repositories: readonly GitRepository[]): Promise<IncomingBranch[]> {
		const sorted = [...repositories].sort((a, b) => a.name.localeCompare(b.name));
		const perRepository = await Promise.all(sorted.map(async repository => {
			try {
				const { local } = await repository.getRefs();
				return sortRefs(local.filter(hasIncomingCommits), () => false).map(branch => ({ repository, branch }));
			} catch (error) {
				this.ctx.runner.error(`Could not read the branches of ${quote(repository.name)}: ${errorSummary(error)}`);
				return [];
			}
		}));
		return perRepository.flat();
	}

	/** Lists the branches with incoming commits across the repositories and updates the selected ones. */
	async updateIncomingBranches(repositories: readonly GitRepository[]): Promise<void> {
		// A repository may have been closed while a notification offering this was waiting.
		const open = repositories.filter(repository => this.ctx.registry.all.includes(repository));
		const incoming = await this.findIncomingBranches(open);
		if (incoming.length === 0) {
			this.ctx.runner.info('No branch has incoming commits. Fetch first to see the latest remote changes.');
			return;
		}
		const method = Settings.updateMethod;
		const { items, selected } = buildIncomingItems(incoming, method, open.length > 1);
		const picked = await showMultiPicker<IncomingBranchItem>({
			title: 'Update Branches with Incoming Commits',
			placeholder: 'Checked-out branches are preselected; tick others to fast-forward them without a checkout, then press Enter',
			items,
			selected,
		});
		if (!picked || picked.length === 0) {
			return;
		}
		this.reportBranchUpdates(await this.updateBranches(picked.map(item => item.entry), method));
	}

	/**
	 * Updates each branch from its tracked branch without fetching again: the current branch is merged
	 * or rebased with `method`, any other branch is fast-forwarded without a checkout. Repositories
	 * run in parallel, the branches of one repository one after another. Cancel stops the
	 * fast-forwards in flight and skips the branches not started yet; a merge or rebase that has
	 * already started is completed.
	 */
	async updateBranches(entries: readonly IncomingBranch[], method: UpdateMethod): Promise<BranchUpdateResult> {
		const byRepository = new Map<GitRepository, IncomingBranch[]>();
		for (const entry of entries) {
			byRepository.set(entry.repository, [...(byRepository.get(entry.repository) ?? []), entry]);
		}
		const result = { updated: [] as IncomingBranch[], rejected: [] as IncomingBranch[], failed: [] as IncomingBranch[], cancelled: [] as IncomingBranch[] };
		const title = entries.length === 1 ? `Updating ${entries[0].branch.name}` : `Updating ${plural(entries.length, 'branch', 'branches')}`;
		await this.ctx.runner.withCancellation(title, async (token, report) => {
			let done = 0;
			const progress = (): void => {
				if (entries.length > 1) {
					report(`${done} of ${entries.length} done`);
				}
			};
			progress();
			await Promise.all([...byRepository.values()].map(async list => {
				for (const entry of list) {
					result[token.isCancellationRequested ? 'cancelled' : await this.updateIncomingBranch(entry, method, token)].push(entry);
					done++;
					progress();
				}
			}));
		});
		return result;
	}

	private async updateIncomingBranch({ repository, branch }: IncomingBranch, method: UpdateMethod, token: vscode.CancellationToken): Promise<keyof BranchUpdateResult> {
		// Read HEAD now rather than trusting the listing: the user may have switched branches meanwhile.
		if (repository.currentBranchName === branch.name) {
			const outcome = await this.ctx.runner.run(repository, `Updating ${branch.name}`,
				() => this.integrateUpstream(repository, method), { token, showProgress: false });
			return outcome.ok ? 'updated' : isCancelled(outcome) ? 'cancelled' : 'failed';
		}
		const outcome = await this.ctx.runner.run(repository, `Updating ${branch.name}`,
			() => repository.fastForward(branch, token), { handled: isFastForwardRejected, token, showProgress: false });
		if (outcome.ok) {
			return 'updated';
		}
		if (isCancelled(outcome)) {
			return 'cancelled';
		}
		return isFastForwardRejected(outcome.error) ? 'rejected' : 'failed';
	}

	private reportBranchUpdates({ updated, rejected, cancelled }: BranchUpdateResult): void {
		const parts: string[] = [];
		if (updated.length > 0) {
			const names = updated.map(({ repository, branch }) => ({ branch: branch.name, repository: repository.name }));
			parts.push(describeUpdatedBranches(names, this.ctx.registry.all.length > 1));
		}
		if (cancelled.length > 0) {
			parts.push(`Update cancelled: ${plural(cancelled.length, 'branch', 'branches')} left unchanged`);
		}
		if (parts.length > 0) {
			vscode.window.setStatusBarMessage(`${cancelled.length > 0 ? '$(circle-slash)' : '$(check)'} ${parts.join(' · ')}`, 5000);
		}
		if (rejected.length === 1) {
			const [{ repository, branch }] = rejected;
			void this.offerCheckoutAndUpdate(repository, branch);
		} else if (rejected.length > 1) {
			const names = rejected.map(({ repository, branch }) => `${quote(branch.name)} (${repository.name})`).join(', ');
			void vscode.window.showWarningMessage(
				`${plural(rejected.length, 'branch', 'branches')} could not be fast-forwarded because they have local commits: ${names}. ` +
				'Use Checkout and Update in the Branches popup to merge or rebase them.');
		}
	}

	private async offerIncomingUpdate(incoming: readonly IncomingBranch[], repositories: readonly GitRepository[]): Promise<void> {
		const repositoryCount = new Set(incoming.map(entry => entry.repository)).size;
		const where = repositoryCount > 1
			? `in ${plural(repositoryCount, 'repository', 'repositories')}`
			: `in ${quote(incoming[0].repository.name)}`;
		const checkedOut = incoming.filter(entry => entry.branch.isCurrent).length;
		const ofWhich = checkedOut > 0 ? ` (${checkedOut} checked out)` : '';
		const update = 'Update Branches…';
		const choice = await vscode.window.showInformationMessage(
			`Fetch finished: ${plural(incoming.length, 'branch', 'branches')} ${where} ${incoming.length === 1 ? 'has' : 'have'} incoming commits${ofWhich}.`,
			update);
		if (choice === update) {
			await this.updateIncomingBranches(repositories);
		}
	}

	/**
	 * Fetches every repository that has a remote, all at once, under one notification whose Cancel
	 * button stops the fetches still running. Undefined when no repository has a remote.
	 */
	private async fetchRepositories(repositories: readonly GitRepository[]): Promise<FetchResult | undefined> {
		const withRemotes = repositories.filter(repository => repository.remoteNames.length > 0);
		if (withRemotes.length === 0) {
			this.ctx.runner.error('No remotes are configured. Use Manage Remotes… to add one.');
			return undefined;
		}
		const title = withRemotes.length === 1 ? `Fetching ${withRemotes[0].name}` : `Fetching ${plural(withRemotes.length, 'repository', 'repositories')}`;
		return this.ctx.runner.withCancellation(title, async (token, report) => {
			const outcomes = await this.inParallel(withRemotes, report, repository =>
				this.ctx.runner.run(repository, `Fetching ${repository.name}`, () => repository.fetchAll(token), { token, showProgress: false }));
			return {
				fetched: withRemotes.filter((_, index) => outcomes[index].ok),
				total: withRemotes.length,
				allSucceeded: outcomes.every(outcome => outcome.ok),
				cancelled: outcomes.some(isCancelled),
			};
		});
	}

	private reportFetchCancelled({ fetched, total }: FetchResult): void {
		const detail = total > 1 ? `: ${fetched.length} of ${plural(total, 'repository', 'repositories')} fetched` : '';
		vscode.window.setStatusBarMessage(`$(circle-slash) Fetch cancelled${detail}`, 5000);
	}

	/** Runs `task` for every repository at once; the notification names the repositories still running. */
	private inParallel<T>(repositories: readonly GitRepository[], report: ReportProgress, task: (repository: GitRepository) => Promise<T>): Promise<T[]> {
		const pending = new Set(repositories);
		const update = (): void => {
			if (repositories.length > 1) {
				report(describePending(repositories.length, [...pending].map(repository => repository.name)));
			}
		};
		update();
		return Promise.all(repositories.map(async repository => {
			try {
				return await task(repository);
			} finally {
				pending.delete(repository);
				update();
			}
		}));
	}

	/** Git | Update Project…: fetches and integrates the tracked branch in every repository. */
	async updateProject(repositories: readonly GitRepository[]): Promise<void> {
		const method = await this.pickUpdateMethod();
		if (!method) {
			return;
		}
		await this.updateCurrentBranches(repositories, method);
	}

	/** Branch popup → Update: the current branch is updated in place, other branches are fast-forwarded. */
	async updateBranch(repository: GitRepository, branch: LocalBranch): Promise<void> {
		if (branch.isCurrent) {
			await this.updateCurrentBranch(repository, Settings.updateMethod);
			return;
		}
		if (!branch.upstream) {
			this.ctx.runner.error(`Tracked branch is not configured for ${quote(branch.name)}`);
			return;
		}
		const upstream = branch.upstream.name;
		const outcome = await this.ctx.runner.withCancellation(`Updating ${branch.name}`, token =>
			this.ctx.runner.run(repository, `Updating ${branch.name}`, async () => {
				await repository.fastForward(branch, token);
				return repository.countCommits(`${branch.commit}..${branch.fullName}`);
			}, { handled: isFastForwardRejected, token, showProgress: false }));
		if (outcome.ok) {
			const message = describeBranchUpdate({ branch: branch.name, upstream, commits: outcome.value, checkedOut: false, repository: this.repositoryLabel(repository) });
			vscode.window.setStatusBarMessage(`$(check) ${message}`, 5000);
		} else if (isCancelled(outcome)) {
			vscode.window.setStatusBarMessage(`$(circle-slash) Update cancelled: ${quote(branch.name)} was not changed`, 5000);
		} else if (isFastForwardRejected(outcome.error)) {
			await this.offerCheckoutAndUpdate(repository, branch);
		}
	}

	private async offerCheckoutAndUpdate(repository: GitRepository, branch: LocalBranch): Promise<void> {
		const checkoutAndUpdate = 'Checkout and Update';
		const where = this.ctx.registry.all.length > 1 ? ` in ${quote(repository.name)}` : '';
		const choice = await vscode.window.showWarningMessage(
			`${quote(branch.name)}${where} has commits that are not in ${branch.upstream?.name ?? 'its tracked branch'}, so it cannot be fast-forwarded without a checkout.`,
			checkoutAndUpdate);
		if (choice === checkoutAndUpdate) {
			await this.flows.branches.checkoutAndUpdate(repository, branch);
		}
	}

	/**
	 * Fetches all remotes, then merges, rebases or resets the current branch onto its upstream.
	 * Returns false when the branch was not updated (failed, cancelled or not updatable).
	 */
	async updateCurrentBranch(repository: GitRepository, method: UpdateChoice): Promise<boolean> {
		return (await this.updateCurrentBranches([repository], method)).get(repository) === 'updated';
	}

	/**
	 * Updates the checked-out branch of every repository from its tracked branch, the way WebStorm's
	 * Update Project does: all repositories are fetched at once under one notification whose Cancel
	 * button stops the fetches, then each branch is merged, rebased or reset. A cancel pressed before
	 * that second step leaves every branch unchanged (only remote-tracking branches may have moved).
	 */
	async updateCurrentBranches(repositories: readonly GitRepository[], method: UpdateChoice): Promise<Map<GitRepository, CurrentBranchUpdate>> {
		const results = new Map<GitRepository, CurrentBranchUpdate>();
		const plans: UpdatePlan[] = [];
		for (const repository of repositories) {
			const plan = await this.planUpdate(repository, method);
			if (plan) {
				plans.push(plan);
			} else {
				results.set(repository, 'skipped');
			}
		}

		const toFetch = plans.filter(plan => plan.fetchFirst).map(plan => plan.repository);
		if (toFetch.length > 0) {
			const title = plans.length === 1 ? `Updating ${plans[0].branch}` : `Updating ${plural(plans.length, 'repository', 'repositories')}`;
			const fetch = await this.ctx.runner.withCancellation(title, async (token, report) => {
				const outcomes = await this.inParallel(toFetch, report, repository =>
					this.ctx.runner.run(repository, `Fetching ${repository.name}`, () => repository.fetchAll(token), { token, showProgress: false }));
				return { outcomes, cancelled: token.isCancellationRequested };
			});
			if (fetch.cancelled) {
				plans.forEach(plan => results.set(plan.repository, 'cancelled'));
				vscode.window.setStatusBarMessage('$(circle-slash) Update cancelled: no branch was changed', 5000);
				return results;
			}
			toFetch.forEach((repository, index) => {
				if (!fetch.outcomes[index].ok) {
					results.set(repository, 'failed');
				}
			});
		}

		const updates = await Promise.all(plans.filter(plan => !results.has(plan.repository)).map(async plan => {
			const outcome = await this.ctx.runner.run(plan.repository, `Updating ${plan.branch}`, () => this.integrateUpstream(plan.repository, method));
			results.set(plan.repository, outcome.ok ? 'updated' : 'failed');
			return outcome.ok ? { plan, commits: outcome.value } : undefined;
		}));
		const done = updates.filter(update => update !== undefined);
		if (done.length === 1 && plans.length === 1) {
			const [{ plan, commits }] = done;
			const message = describeBranchUpdate({ branch: plan.branch, upstream: plan.upstream, commits, checkedOut: true, repository: this.repositoryLabel(plan.repository) });
			vscode.window.setStatusBarMessage(`$(check) ${message}`, 5000);
		} else if (done.length > 0) {
			const message = describeProjectUpdate(done.map(({ plan, commits }) => ({ repository: plan.repository.name, branch: plan.branch, commits })));
			vscode.window.setStatusBarMessage(`$(check) ${message}`, 8000);
		}
		return results;
	}

	/** Checks that the repository's current branch can be updated and, for a reset, asks first. */
	private async planUpdate(repository: GitRepository, method: UpdateChoice): Promise<UpdatePlan | undefined> {
		const branch = repository.currentBranchName;
		const upstream = repository.api.state.HEAD?.upstream;
		if (!branch) {
			this.ctx.runner.error(`Cannot update ${quote(repository.name)}: HEAD is detached`);
			return undefined;
		}
		if (!upstream) {
			this.ctx.runner.error(`Tracked branch is not configured for ${quote(branch)} in ${quote(repository.name)}`);
			return undefined;
		}
		const upstreamName = upstream.remote === '.' ? upstream.name : `${upstream.remote}/${upstream.name}`;
		if (method === 'reset' && !(await confirm(
			`Do you want to reset local branch ${quote(branch)} to ${quote(upstreamName)}?`, 'Reset', 'Local commits will be dropped.'))) {
			return undefined;
		}
		return { repository, branch, upstream: upstreamName, fetchFirst: upstream.remote !== '.' };
	}

	/** Merges, rebases or resets the current branch onto `@{upstream}`; resolves with the number of incoming commits. */
	private async integrateUpstream(repository: GitRepository, method: UpdateChoice): Promise<number> {
		const incoming = await repository.countCommits('HEAD..@{upstream}');
		if (incoming > 0 || method === 'reset') {
			if (method === 'merge') {
				await repository.merge('@{upstream}');
			} else if (method === 'rebase') {
				await repository.rebase({ upstream: '@{upstream}' });
			} else {
				await repository.reset('@{upstream}', 'keep');
			}
		}
		return incoming;
	}

	/** The repository name for messages, when more than one repository is open. */
	private repositoryLabel(repository: GitRepository): string | undefined {
		return this.ctx.registry.all.length > 1 ? repository.name : undefined;
	}

	/** Git | Pull…: choose a remote branch and options, then fetch it and merge or rebase. */
	async pull(repository: GitRepository): Promise<void> {
		const current = repository.currentBranchName;
		if (!current) {
			this.ctx.runner.error('Pull is not possible in the detached HEAD state');
			return;
		}
		const refs = await repository.getRefs();
		const tracked = refs.local.find(branch => branch.isCurrent)?.upstream?.ref;
		if (refs.remote.length === 0) {
			this.ctx.runner.error('There are no remote branches. Add a remote or fetch first.');
			return;
		}
		const items: (RemoteBranchItem | Separator)[] = [];
		for (const remote of new Set(refs.remote.map(branch => branch.remote))) {
			items.push(separator(remote));
			for (const branch of refs.remote.filter(candidate => candidate.remote === remote)) {
				items.push({ branch, label: branch.name, iconPath: new vscode.ThemeIcon('cloud'), description: branch.fullName === tracked ? 'tracked' : undefined });
			}
		}
		const picked = await showPicker<RemoteBranchItem>({
			title: `Pull to ${current}`,
			placeholder: 'Select the remote branch to pull',
			items,
			isActive: item => item.branch.fullName === tracked,
		});
		if (picked.kind !== 'accept') {
			return;
		}
		const source = picked.item.branch;
		const options = await this.pickPullOptions(current, source);
		if (!options) {
			return;
		}
		await this.runPull(repository, source, options.includes('--rebase') ? 'rebase' : 'merge', options.filter((option): option is MergeOption => option !== '--rebase'));
	}

	/** Remote branch → Pull into 'current' Using Rebase/Merge. */
	pullInto(repository: GitRepository, source: RemoteBranch, method: UpdateMethod): Promise<void> {
		return this.runPull(repository, source, method, []);
	}

	/** Git | Push… or branch → Push…: shows the outgoing commits and pushes them (optionally force-with-lease). */
	async push(repository: GitRepository, branch?: LocalBranch): Promise<void> {
		const local = branch ?? (await repository.getRefs()).local.find(candidate => candidate.isCurrent);
		if (!local) {
			this.ctx.runner.error(repository.head?.kind === 'detached'
				? 'Push is not possible in the detached HEAD state'
				: 'There is nothing to push yet');
			return;
		}
		const target = await this.resolvePushTarget(repository, local);
		if (!target) {
			return;
		}
		const upstreamRef = target.setUpstream ? undefined : local.upstream?.ref;
		const commits = upstreamRef
			? await repository.getCommitsMissing(local.fullName, upstreamRef)
			: await repository.getUnpublishedCommits(local.fullName, target.remote);
		if (commits.length === 0 && !target.setUpstream) {
			this.ctx.runner.info(`Everything is up-to-date: ${quote(local.name)} has no commits to push to ${target.remote}/${target.branch}`);
			return;
		}

		const choice = await this.pickPushAction(repository, local, target, commits);
		if (choice === undefined) {
			return;
		}
		if (choice.force && !(await confirm(
			`Force push ${quote(local.name)} to ${quote(`${target.remote}/${target.branch}`)}?`, 'Force Push',
			'The remote branch is overwritten with your local history (with lease: refused if someone else pushed in the meantime).'))) {
			return;
		}
		await this.runPush(repository, local, target, choice.force, commits.length);
	}

	private async runPush(repository: GitRepository, local: LocalBranch, target: PushTarget, force: boolean, count: number): Promise<void> {
		const refspec = local.name === target.branch ? local.name : `${local.name}:${target.branch}`;
		const outcome = await this.ctx.runner.run(repository, `Pushing ${local.name}`,
			() => repository.push(target.remote, refspec, target.setUpstream, force), { handled: isPushRejected });
		if (outcome.ok) {
			const what = count > 0 ? plural(count, 'commit') : 'branch';
			vscode.window.setStatusBarMessage(`$(check) Pushed ${what} to ${target.remote}/${target.branch}`, 5000);
			return;
		}
		if (!isPushRejected(outcome.error)) {
			return;
		}
		// WebStorm offers to update (merge or rebase) and push again when the remote has new commits.
		const merge = 'Merge';
		const rebase = 'Rebase';
		const actions = local.isCurrent ? [merge, rebase] : [];
		const choice = await vscode.window.showWarningMessage(
			`Push of ${quote(local.name)} was rejected: ${target.remote}/${target.branch} has commits you do not have locally.`,
			{ modal: local.isCurrent, detail: local.isCurrent ? 'Update the branch and push again?' : `Check out ${quote(local.name)} and update it first.` },
			...actions);
		if (choice === merge || choice === rebase) {
			if (await this.updateCurrentBranch(repository, choice === merge ? 'merge' : 'rebase')) {
				await this.runPush(repository, local, target, false, count);
			}
		}
	}

	private async resolvePushTarget(repository: GitRepository, local: LocalBranch): Promise<PushTarget | undefined> {
		const upstream = local.upstream;
		if (upstream && upstream.remote !== '.' && !local.upstreamGone) {
			return { remote: upstream.remote, branch: upstream.remoteRef.replace(/^refs\/heads\//, ''), setUpstream: false };
		}
		const remotes = repository.remoteNames;
		if (remotes.length === 0) {
			const manage = 'Manage Remotes…';
			const choice = await vscode.window.showErrorMessage(`${quote(repository.name)} has no remotes to push to.`, manage);
			if (choice === manage) {
				await this.flows.workspace.manageRemotes(repository);
			}
			return undefined;
		}
		let remote = remotes[0];
		if (remotes.length > 1) {
			const picked = await showPicker({
				title: `Push ${local.name}`,
				placeholder: 'Select the remote to push to',
				items: remotes.map(name => ({ label: name, iconPath: new vscode.ThemeIcon('cloud') })),
				isActive: item => item.label === 'origin',
			});
			if (picked.kind !== 'accept') {
				return undefined;
			}
			remote = picked.item.label;
		}
		return { remote, branch: local.name, setUpstream: true };
	}

	private async pickPushAction(repository: GitRepository, local: LocalBranch, target: PushTarget, commits: readonly CommitSummary[]): Promise<PushActionItem | undefined> {
		const destination = `${target.remote}/${target.branch}`;
		const summary = `${plural(commits.length, 'commit')} → ${destination}${target.setUpstream ? ' (new branch)' : ''}`;
		const items: (PushActionItem | CommitPickItem | Separator)[] = [
			{ label: 'Push', iconPath: new vscode.ThemeIcon('repo-push'), description: summary, force: false },
			{ label: 'Force Push', iconPath: new vscode.ThemeIcon('repo-force-push'), description: 'with lease', force: true },
		];
		if (commits.length > 0) {
			items.push(separator('Commits'), ...commits.map(commit => toCommitItem(commit)));
		}
		// Accepting a commit opens its changes and returns to the dialog.
		for (;;) {
			const result = await showPicker<PushActionItem | CommitPickItem>({
				title: `Push Commits to ${destination}`,
				placeholder: `Push ${quote(local.name)}`,
				items,
				ignoreFocusOut: true,
				onDidTriggerItemButton: event => {
					if ('commit' in event.item) {
						return openCommitChanges(this.ctx.registry, repository, event.item.commit);
					}
				},
			});
			if (result.kind !== 'accept') {
				return undefined;
			}
			if ('force' in result.item) {
				return result.item;
			}
			await openCommitChanges(this.ctx.registry, repository, result.item.commit);
		}
	}

	private async runPull(repository: GitRepository, source: RemoteBranch, method: UpdateMethod, mergeOptions: readonly MergeOption[]): Promise<void> {
		const current = repository.currentBranchName ?? 'HEAD';
		const fetch = await this.ctx.runner.withCancellation(`Pulling ${source.name}`, async token => ({
			outcome: await this.ctx.runner.run(repository, `Fetching ${source.name}`,
				() => repository.fetch(source.remote, source.branchName, token), { token, showProgress: false }),
			cancelled: token.isCancellationRequested,
		}));
		if (fetch.cancelled) {
			vscode.window.setStatusBarMessage(`$(circle-slash) Pull cancelled: ${quote(current)} was not changed`, 5000);
			return;
		}
		if (!fetch.outcome.ok) {
			return;
		}
		const outcome = await this.ctx.runner.run(repository, `Pulling ${source.name}`, async () => {
			if (method === 'rebase') {
				await repository.rebase({ upstream: source.fullName, flags: mergeOptions.filter(option => option === '--no-verify') });
			} else {
				await repository.merge(source.fullName, mergeOptions);
			}
		});
		if (outcome.ok) {
			vscode.window.setStatusBarMessage(`$(check) Pulled ${source.name} into ${current}`, 5000);
		}
	}

	private async pickUpdateMethod(): Promise<UpdateChoice | undefined> {
		const preferred = Settings.updateMethod;
		const items: UpdateMethodItem[] = [
			{ method: 'merge', label: 'Merge the incoming changes into the current branch', description: 'git pull --no-rebase' },
			{ method: 'rebase', label: 'Rebase the current branch on top of the incoming changes', description: 'git pull --rebase' },
			{ method: 'reset', label: 'Reset to the Remote Branch', description: 'drops local commits' },
		];
		const result = await showPicker({ title: 'Update Project', placeholder: 'Update type', items, isActive: item => item.method === preferred });
		if (result.kind !== 'accept') {
			return undefined;
		}
		const method = result.item.method;
		if (method !== 'reset' && method !== preferred) {
			await Settings.setUpdateMethod(method);
		}
		return method;
	}

	private async pickPullOptions(current: string, source: RemoteBranch): Promise<PullOption[] | undefined> {
		const items: PullOptionItem[] = [
			{ option: '--rebase', label: '--rebase', description: 'Rebase local unpushed commits onto the fetched changes' },
			{ option: '--ff-only', label: '--ff-only', description: 'Merge only if a fast-forward is possible' },
			{ option: '--no-ff', label: '--no-ff', description: 'Always create a merge commit' },
			{ option: '--squash', label: '--squash', description: 'Create a single commit with all pulled changes' },
			{ option: '--no-commit', label: '--no-commit', description: 'Merge without committing, to inspect the result' },
			{ option: '--no-verify', label: '--no-verify', description: 'Skip the pre-merge and commit-msg hooks' },
		];
		for (;;) {
			const selected = await showMultiPicker({
				title: `Pull ${source.name} into ${current}`,
				placeholder: 'Modify options (press Enter for a plain merge)',
				items,
			});
			if (!selected) {
				return undefined;
			}
			const options = selected.map(item => item.option);
			const conflict = findOptionConflict(options);
			if (!conflict) {
				return options;
			}
			await vscode.window.showWarningMessage(conflict, { modal: true });
		}
	}
}

const INCOMPATIBLE_OPTIONS: readonly [string, string][] = [
	['--ff-only', '--no-ff'],
	['--ff-only', '--squash'],
	['--squash', '--no-ff'],
	['--rebase', '--ff-only'],
	['--rebase', '--no-ff'],
	['--rebase', '--squash'],
	['--rebase', '--no-commit'],
];

/** Returns a message when two selected options cannot be combined. */
export function findOptionConflict(options: readonly string[]): string | undefined {
	const pair = INCOMPATIBLE_OPTIONS.find(([a, b]) => options.includes(a) && options.includes(b));
	return pair ? `${pair[0]} cannot be combined with ${pair[1]}` : undefined;
}
