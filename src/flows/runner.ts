import * as vscode from 'vscode';
import { errorDetails, errorSummary, isCancellation } from '../git/errors';
import type { GitRepository } from '../git/gitRepository';
import { plural } from '../util/format';

export type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

export interface RunOptions {
	/** Return true when the caller handles the error itself, which suppresses the default notification. */
	readonly handled?: (error: unknown) => boolean;
	/**
	 * Cancels the operation while it waits for the repository's earlier operations; once it runs, the
	 * task itself decides which of its steps observe the token. A cancelled outcome is not reported.
	 */
	readonly token?: vscode.CancellationToken;
	/** False when the caller already shows progress, e.g. a cancellable notification covering several repositories. */
	readonly showProgress?: boolean;
}

/** Reports progress inside a cancellable notification. */
export type ReportProgress = (message: string) => void;

export const Commands = {
	resolveConflicts: 'vsgit.resolveConflicts',
	abortOperation: 'vsgit.abortOperation',
} as const;

export function isCancelled(outcome: Outcome<unknown>): boolean {
	return !outcome.ok && isCancellation(outcome.error);
}

/**
 * Executes repository operations one at a time per repository, shows progress in the status bar,
 * logs failures, and turns conflicts into an actionable notification.
 */
export class OperationRunner {
	private readonly cancellable = new Set<vscode.CancellationTokenSource>();

	constructor(private readonly log: vscode.LogOutputChannel) {}

	async run<T>(repository: GitRepository, title: string, task: () => Promise<T>, options: RunOptions = {}): Promise<Outcome<T>> {
		try {
			const value = await exclusive(repository, options.showProgress === false
				? task
				: () => Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, task)), options.token);
			return { ok: true, value };
		} catch (error) {
			if (isCancellation(error)) {
				this.log.info(`${title} cancelled in ${repository.root}`);
				return { ok: false, error };
			}
			this.log.error(`${title} failed in ${repository.root}\n${errorDetails(error)}`);
			if (!options.handled?.(error)) {
				void this.reportFailure(repository, title, error);
			}
			return { ok: false, error };
		}
	}

	/**
	 * Runs `work` under a progress notification with a Cancel button; pressing it cancels the token.
	 * Only `ProgressLocation.Notification` can show a Cancel button, so operations that can be
	 * cancelled (network steps) use this instead of the status bar progress of `run`.
	 */
	withCancellation<T>(title: string, work: (token: vscode.CancellationToken, report: ReportProgress) => Promise<T>): Promise<T> {
		return Promise.resolve(vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title, cancellable: true },
			async (progress, notificationToken) => {
				const source = new vscode.CancellationTokenSource();
				const forward = notificationToken.onCancellationRequested(() => {
					this.log.info(`${title}: cancel requested`);
					source.cancel();
				});
				this.cancellable.add(source);
				try {
					return await work(source.token, message => progress.report({ message }));
				} finally {
					this.cancellable.delete(source);
					forward.dispose();
					source.dispose();
				}
			}));
	}

	/**
	 * Does what pressing Cancel on every open progress notification does. Notifications cannot be
	 * clicked programmatically, so the integration tests cancel through this.
	 */
	cancelAll(): number {
		const sources = [...this.cancellable];
		sources.forEach(source => source.cancel());
		return sources.length;
	}

	info(message: string): void {
		this.log.info(message);
		void vscode.window.showInformationMessage(message);
	}

	error(message: string): void {
		this.log.error(message);
		void vscode.window.showErrorMessage(message);
	}

	private async reportFailure(repository: GitRepository, title: string, error: unknown): Promise<void> {
		const conflicts = await repository.getConflictedFiles().catch(() => []);
		if (conflicts.length > 0) {
			const resolve = 'Resolve Conflicts…';
			const abort = 'Abort';
			const choice = await vscode.window.showWarningMessage(
				`${title}: ${plural(conflicts.length, 'file')} with conflicts in '${repository.name}'.`, resolve, abort);
			if (choice === resolve) {
				await vscode.commands.executeCommand(Commands.resolveConflicts, repository.rootUri);
			} else if (choice === abort) {
				await vscode.commands.executeCommand(Commands.abortOperation, repository.rootUri);
			}
			return;
		}
		const showLog = 'Show Log';
		const choice = await vscode.window.showErrorMessage(`${title} failed: ${errorSummary(error)}`, showLog);
		if (choice === showLog) {
			this.log.show();
		}
	}
}

/**
 * Queues `task` behind the repository's running operations. A cancelled `token` settles the
 * promise right away while the task is still waiting, and the task is then skipped; once the task
 * has started, cancellation is left to it.
 */
export function exclusive<T>(repository: Pick<GitRepository, 'exclusive'>, task: () => Promise<T>, token?: vscode.CancellationToken): Promise<T> {
	if (!token) {
		return repository.exclusive(task);
	}
	if (token.isCancellationRequested) {
		return Promise.reject(new vscode.CancellationError());
	}
	return new Promise<T>((resolve, reject) => {
		const waiting = token.onCancellationRequested(() => reject(new vscode.CancellationError()));
		repository.exclusive(() => {
			waiting.dispose();
			if (token.isCancellationRequested) {
				return Promise.reject(new vscode.CancellationError());
			}
			return task();
		}).then(resolve, reject);
	});
}
