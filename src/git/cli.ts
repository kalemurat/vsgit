import { spawn } from 'node:child_process';
import * as vscode from 'vscode';
import { parseGitVersion } from './parsers';

const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * How long a cancelled command may take to exit before the promise settles anyway. git removes its
 * lock files when it receives SIGTERM, so it is never killed harder than that.
 */
const CANCEL_GRACE_MS = 5000;

const POSIX = process.platform !== 'win32';

export class GitCommandError extends Error {
	constructor(
		readonly args: readonly string[],
		readonly exitCode: number | undefined,
		readonly stdout: string,
		readonly stderr: string,
	) {
		super(stderr.trim() || stdout.trim() || `git ${args[0]} failed with exit code ${exitCode}`);
		this.name = 'GitCommandError';
	}
}

/**
 * Runs the git executable that the built-in Git extension resolved. Used for every operation that
 * must be cancellable (fetches) and for everything the `vscode.git` API does not expose.
 *
 * Processes started here cannot use VS Code's credential prompt (askpass), which only the built-in
 * extension can provide; callers retry through the API when git needs to ask for credentials
 * (see `GitRepository.network`).
 */
export class GitCli {
	private readonly env: NodeJS.ProcessEnv;
	private noWriteFetchHead: Promise<boolean> | undefined;

	constructor(readonly gitPath: string) {
		const env: NodeJS.ProcessEnv = {
			...process.env,
			// Never block on a terminal prompt; there is no terminal to answer it.
			GIT_TERMINAL_PROMPT: '0',
			// Continue/commit steps reuse the prepared message instead of opening an editor.
			GIT_EDITOR: 'true',
			// Read-only commands must not take optional locks that would race the built-in Git extension.
			GIT_OPTIONAL_LOCKS: '0',
			// Stable English output, which error handling matches against.
			LC_ALL: 'C',
		};
		// An askpass helper inherited from whatever started VS Code (e.g. another window's terminal)
		// would ask in the wrong place; without one git fails fast and the caller retries through the API.
		delete env.GIT_ASKPASS;
		delete env.SSH_ASKPASS;
		this.env = env;
	}

	/** Whether git knows `fetch --no-write-fetch-head` (added in git 2.29). Asked once per session. */
	supportsNoWriteFetchHead(): Promise<boolean> {
		this.noWriteFetchHead ??= this.exec(process.cwd(), ['--version']).then(output => {
			const version = parseGitVersion(output);
			return version !== undefined && (version.major > 2 || (version.major === 2 && version.minor >= 29));
		}, () => false);
		return this.noWriteFetchHead;
	}

	/**
	 * Runs git and resolves with its stdout. When `token` is cancelled, git and every process it
	 * started (remote helpers, ssh, hooks) receive SIGTERM and the promise rejects with a
	 * `vscode.CancellationError`, unless git had already finished successfully.
	 *
	 * On POSIX, git runs in its own process group so that the whole group can be signalled: killing
	 * only git leaves its helpers running, and they keep the output pipes open until they finish.
	 * Windows has no process groups; there only git itself is terminated.
	 */
	exec(cwd: string, args: readonly string[], token?: vscode.CancellationToken): Promise<string> {
		if (token?.isCancellationRequested) {
			return Promise.reject(new vscode.CancellationError());
		}
		return new Promise((resolve, reject) => {
			const child = spawn(this.gitPath, ['-c', 'core.quotepath=false', ...args], {
				cwd,
				env: this.env,
				stdio: ['ignore', 'pipe', 'pipe'],
				windowsHide: true,
				// A new process group and session: the group can be signalled, and without a controlling
				// terminal ssh cannot prompt on one either.
				detached: POSIX,
			});
			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			let stdoutLength = 0;
			let overflow = false;
			let cancelled = false;
			let graceTimer: ReturnType<typeof setTimeout> | undefined;
			let settled = false;

			const terminate = (): void => {
				try {
					if (POSIX && child.pid !== undefined) {
						process.kill(-child.pid, 'SIGTERM');
					} else {
						child.kill('SIGTERM');
					}
				} catch {
					// The process group is already gone.
				}
			};
			let cancellation: vscode.Disposable | undefined;
			const settle = (complete: () => void): void => {
				if (!settled) {
					settled = true;
					clearTimeout(graceTimer);
					cancellation?.dispose();
					complete();
				}
			};
			cancellation = token?.onCancellationRequested(() => {
				cancelled = true;
				terminate();
				graceTimer = setTimeout(() => settle(() => reject(new vscode.CancellationError())), CANCEL_GRACE_MS);
			});

			child.stdout.on('data', (chunk: Buffer) => {
				stdoutLength += chunk.length;
				if (stdoutLength > MAX_BUFFER) {
					overflow = true;
					terminate();
				} else {
					stdout.push(chunk);
				}
			});
			child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
			child.on('error', error => settle(() => reject(new GitCommandError(args, undefined, '', error.message))));
			child.on('close', (code: number | null) => settle(() => {
				const out = Buffer.concat(stdout).toString('utf8');
				if (code === 0 && !overflow) {
					resolve(out);
				} else if (cancelled) {
					reject(new vscode.CancellationError());
				} else {
					const err = overflow ? `git ${args[0]} produced more than ${MAX_BUFFER} bytes of output` : Buffer.concat(stderr).toString('utf8');
					reject(new GitCommandError(args, code ?? undefined, out, err));
				}
			}));
		});
	}
}
