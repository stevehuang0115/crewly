/**
 * PTY Session Module
 *
 * Implements the ISession interface using node-pty for direct PTY access.
 * This provides better input reliability and Windows support compared to tmux.
 *
 * @module pty-session
 */

import { killWindowsProcessTree, readWindowsProcessTableSync, windowsRuntimeAlive } from '../../../utils/windows-process.utils.js';
import { windowsPathsToShell } from '../../../utils/shell-path.utils.js';
import * as pty from 'node-pty';
import { execSync } from 'child_process';
import type { ISession, SessionOptions } from '../session-backend.interface.js';
import {
	DEFAULT_TERMINAL_COLS,
	DEFAULT_TERMINAL_ROWS,
} from '../session-backend.interface.js';
import { PTY_CONSTANTS, API_SECURITY_CONSTANTS } from '../../../constants.js';
import { LoggerService, ComponentLogger } from '../../core/logger.service.js';
import { stripNestedClaudeSessionEnv } from '../../agent/runtime-session-recovery.js';
import { createBareModuleRequire } from '../../../utils/node-require.utils.js';
import { historyOffSpawnEnv } from '../../../utils/shell-history.js';
import {
	ensureSpawnHelperExecutable,
	findLoadedNodePtyDir,
	resolveNodePtyDir,
} from './node-pty-install.utils.js';

/**
 * Test affordance: lets `pty-session.test.ts` swap in a stub instead of
 * calling the real `pty.spawn`. Production code path is identical.
 */
let ptySpawnImpl: typeof pty.spawn = pty.spawn;
export function _setPtySpawnImplForTesting(
	impl: typeof pty.spawn,
): () => void {
	const previous = ptySpawnImpl;
	ptySpawnImpl = impl;
	return () => {
		ptySpawnImpl = previous;
	};
}

/**
 * Retry policy for transient `pty.spawn` failures. The native node-pty
 * binding throws a generic `Error("posix_spawnp failed.")` with no errno
 * detail — on macOS this is usually EAGAIN (process table briefly
 * saturated by Chrome helpers / VS Code extensions / build spawns) and
 * retrying after a short pause succeeds. We give up after the 4th
 * attempt and throw a richer diagnostic.
 *
 * Sync sleep uses `Atomics.wait` on an ephemeral SharedArrayBuffer —
 * blocks the thread without spawning a `sleep(1)` subprocess (which
 * would compound the very problem we're working around).
 */
const PTY_SPAWN_RETRY_BACKOFFS_MS = [0, 150, 400, 1000] as const;
const PTY_TRANSIENT_ERROR_MARKERS = [
	'posix_spawnp',
	'EAGAIN',
	'ENOMEM',
	'EMFILE',
	'ENFILE',
];

function isTransientSpawnError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return PTY_TRANSIENT_ERROR_MARKERS.some((m) => msg.includes(m));
}

function syncSleepMs(ms: number): void {
	if (ms <= 0) return;
	const buf = new SharedArrayBuffer(4);
	const view = new Int32Array(buf);
	// Wait returns 'timed-out' after `ms` regardless of view[0] (which
	// nobody writes to). This is the modern synchronous sleep pattern
	// recommended for situations where a busy-wait would burn CPU.
	Atomics.wait(view, 0, 0, ms);
}

/**
 * Read current user process count cheaply. Used in the spawn-failure
 * diagnostic to tell the user if they're near macOS `kern.maxprocperuid`.
 */
function readUserProcessCount(): number | null {
	// A POSIX pipeline (`id`, `ps`, `wc`); the limit it informs is macOS-only.
	if (process.platform === 'win32') return null;
	try {
		const out = execSync('ps -u "$(id -un)" 2>/dev/null | wc -l', {
			encoding: 'utf8',
			timeout: 800,
		});
		const n = parseInt(out.trim(), 10);
		return Number.isFinite(n) ? n : null;
	} catch {
		return null;
	}
}

/** Read kern.maxprocperuid. macOS-specific; returns null on non-Darwin. */
function readMaxProcPerUid(): number | null {
	if (process.platform !== 'darwin') return null;
	try {
		const out = execSync('sysctl -n kern.maxprocperuid', {
			encoding: 'utf8',
			timeout: 500,
		});
		const n = parseInt(out.trim(), 10);
		return Number.isFinite(n) ? n : null;
	} catch {
		return null;
	}
}

/**
 * Wraps `pty.spawn` with retry-on-transient + actionable error.
 *
 * On the 4th and final failure, throws `PtySpawnExhaustedError` with a
 * human-readable message + machine-readable diagnostics. Callers should
 * surface the .message to the user (e.g. ORC → Slack).
 */
class PtySpawnExhaustedError extends Error {
	constructor(
		message: string,
		public readonly diagnostics: {
			attempts: number;
			lastError: string;
			userProcessCount: number | null;
			maxProcPerUid: number | null;
			command: string;
			platform: string;
		},
	) {
		super(message);
		this.name = 'PtySpawnExhaustedError';
	}
}

/**
 * Set once the spawn-helper exec bit has been checked in this process.
 * Holds the unfixable helper path (if any) so a later spawn failure can name
 * the real cause instead of blaming the process table.
 */
let spawnHelperCheck: { done: boolean; unfixable: string | null } = { done: false, unfixable: null };

/**
 * Once per process, make node-pty's `spawn-helper` executable (#778).
 *
 * A helper without its exec bit makes every spawn fail with `posix_spawnp
 * failed.`, which the retry loop below would treat as transient. Installs
 * that skipped Crewly's postinstall (`--ignore-scripts`, other package
 * managers) are repaired here instead.
 *
 * @param logger - Logger for the repair / failure line
 */
function ensureSpawnHelperOnce(logger: ComponentLogger): void {
	if (spawnHelperCheck.done) return;
	spawnHelperCheck = { done: true, unfixable: null };
	try {
		const nodeRequire = createBareModuleRequire(typeof require === 'function' ? require : null);
		const dir =
			findLoadedNodePtyDir(nodeRequire.cache) ??
			resolveNodePtyDir((request) => nodeRequire.resolve(request));
		if (!dir) return;
		const { fixed, failed } = ensureSpawnHelperExecutable(dir);
		if (fixed.length > 0) {
			logger.warn('node-pty spawn-helper was not executable; fixed with chmod 755', { fixed });
		}
		if (failed.length > 0) {
			spawnHelperCheck.unfixable = failed[0].path;
			logger.error('node-pty spawn-helper is not executable and could not be fixed; PTY spawns will fail', {
				failed,
				hint: `chmod +x ${failed[0].path}`,
			});
		}
	} catch (error) {
		logger.debug('spawn-helper check skipped', { error: error instanceof Error ? error.message : String(error) });
	}
}

/** Test affordance: forget the once-per-process spawn-helper check. */
export function _resetSpawnHelperCheckForTesting(): void {
	spawnHelperCheck = { done: false, unfixable: null };
}

function spawnPtyWithRetry(
	command: string,
	args: string[],
	options: Parameters<typeof pty.spawn>[2],
	logger: ComponentLogger,
): pty.IPty {
	ensureSpawnHelperOnce(logger);
	let lastError: unknown = null;
	for (let attempt = 0; attempt < PTY_SPAWN_RETRY_BACKOFFS_MS.length; attempt++) {
		const backoffMs = PTY_SPAWN_RETRY_BACKOFFS_MS[attempt];
		if (backoffMs > 0) {
			logger.warn('PTY spawn retry — sleeping then retrying', {
				attempt,
				backoffMs,
				command,
			});
			syncSleepMs(backoffMs);
		}
		try {
			return ptySpawnImpl(command, args, options);
		} catch (err) {
			lastError = err;
			if (!isTransientSpawnError(err)) {
				// Non-transient (e.g. ENOENT — command not found): fail fast.
				throw err;
			}
			// Else loop — backoff already happened next iter.
		}
	}

	// Exhausted retries — build an actionable message.
	const userProcessCount = readUserProcessCount();
	const maxProcPerUid = readMaxProcPerUid();
	const errMsg = lastError instanceof Error ? lastError.message : String(lastError);

	let humanHint = '';
	if (spawnHelperCheck.unfixable) {
		humanHint = ` node-pty's spawn-helper is not executable — run: chmod +x ${spawnHelperCheck.unfixable}`;
	} else if (
		userProcessCount !== null &&
		maxProcPerUid !== null &&
		userProcessCount > maxProcPerUid * 0.75
	) {
		humanHint = ` Your user process count is ${userProcessCount} / ${maxProcPerUid} (>75% of limit). Close some Chrome tabs / VS Code windows / other agent sessions and retry.`;
	} else if (process.platform === 'darwin') {
		humanHint =
			' Likely a transient kernel-level process-table spike (Chrome / VS Code / build tools spawning many helpers). Wait ~30 s and the next attempt should succeed; the OSS will auto-retry on the next user trigger.';
	} else {
		humanHint = ' Transient spawn failure — retry shortly.';
	}

	const message = `PTY spawn failed after ${PTY_SPAWN_RETRY_BACKOFFS_MS.length} attempts (${errMsg}).${humanHint}`;
	throw new PtySpawnExhaustedError(message, {
		attempts: PTY_SPAWN_RETRY_BACKOFFS_MS.length,
		lastError: errMsg,
		userProcessCount,
		maxProcPerUid,
		command,
		platform: process.platform,
	});
}

export { PtySpawnExhaustedError };

/**
 * PTY Session implementation using node-pty.
 *
 * Provides a direct PTY-based terminal session with the following capabilities:
 * - Spawn shell processes with configurable environment
 * - Write input and receive output via callbacks
 * - Resize terminal dimensions
 * - Graceful termination
 *
 * @example
 * ```typescript
 * const session = new PtySession('my-session', '/home/user', {
 *   cwd: '/home/user',
 *   command: '/bin/bash',
 *   cols: 120,
 *   rows: 40,
 * });
 *
 * session.onData((data) => console.log(data));
 * session.write('echo hello\n');
 * session.kill();
 * ```
 */
export class PtySession implements ISession {
	/**
	 * The underlying node-pty process
	 */
	private ptyProcess: pty.IPty;

	/**
	 * Set of data listeners for output events (O(1) add/remove)
	 */
	private dataListeners: Set<(data: string) => void> = new Set();

	/**
	 * Set of exit listeners for process termination events (O(1) add/remove)
	 */
	private exitListeners: Set<(code: number) => void> = new Set();

	/**
	 * Flag indicating whether the session has been killed
	 */
	private killed = false;

	/**
	 * Flag indicating whether the underlying PTY file descriptors have been
	 * released via {@link closePty}. Guards against double-close and makes
	 * teardown idempotent.
	 */
	private ptyClosed = false;

	/**
	 * Logger for this session
	 */
	private logger: ComponentLogger;

	/**
	 * Create a new PTY session.
	 *
	 * @param name - Unique name for this session
	 * @param cwd - Current working directory for the session
	 * @param options - Session configuration options
	 * @throws Error if PTY process spawn fails
	 *
	 * @example
	 * ```typescript
	 * const session = new PtySession('dev-session', '/home/user/project', {
	 *   cwd: '/home/user/project',
	 *   command: '/bin/bash',
	 *   args: ['--login'],
	 *   env: { NODE_ENV: 'development' },
	 *   cols: 120,
	 *   rows: 40,
	 * });
	 * ```
	 */
	constructor(
		public readonly name: string,
		public readonly cwd: string,
		options: SessionOptions
	) {
		this.logger = LoggerService.getInstance().createComponentLogger(`PtySession:${name}`);

		this.logger.info('Creating PTY session', {
			name,
			cwd,
			command: options.command,
			args: options.args,
			cols: options.cols ?? DEFAULT_TERMINAL_COLS,
			rows: options.rows ?? DEFAULT_TERMINAL_ROWS,
		});

		// Merge process environment with session-specific environment.
		// History-off vars (HISTFILE=/dev/null, …) sit between the two so an
		// agent shell never writes ~/.bash_history / ~/.zsh_history, while a
		// caller that passes its own HISTFILE still wins.
		const sessionEnv: Record<string, string> = {
			...this.sanitizeEnv(process.env),
			...historyOffSpawnEnv(),
			...options.env,
			// Set TERM for proper terminal emulation
			TERM: 'xterm-256color',
		};

		try {
			// Spawn the PTY process — wrapped in retry-with-backoff so that
			// transient `posix_spawnp failed` errors (typical on macOS when
			// Chrome / VS Code briefly saturate the process table) don't
			// turn into user-visible spawn failures. See spawnPtyWithRetry
			// for the policy + sync sleep pattern.
			this.ptyProcess = spawnPtyWithRetry(
				options.command,
				options.args ?? [],
				{
					name: 'xterm-256color',
					cols: options.cols ?? DEFAULT_TERMINAL_COLS,
					rows: options.rows ?? DEFAULT_TERMINAL_ROWS,
					cwd: options.cwd,
					env: sessionEnv,
				},
				this.logger,
			);

			this.logger.info('PTY process spawned successfully', {
				name,
				pid: this.ptyProcess.pid,
				command: options.command,
			});
		} catch (spawnError) {
			// `PtySpawnExhaustedError` carries the actionable hint already
			// in its .message; other errors (e.g. ENOENT — command not
			// found) propagate as-is. Either way we log richer context.
			const errMsg = spawnError instanceof Error ? spawnError.message : String(spawnError);
			const diagnostics =
				spawnError instanceof PtySpawnExhaustedError
					? spawnError.diagnostics
					: undefined;
			this.logger.error('Failed to spawn PTY process', {
				name,
				command: options.command,
				cwd: options.cwd,
				error: errMsg,
				diagnostics,
				stack: spawnError instanceof Error ? spawnError.stack : undefined,
			});
			throw spawnError;
		}

		// Set up event handlers
		this.setupEventHandlers();
	}

	/**
	 * The process ID of the underlying PTY process.
	 */
	get pid(): number {
		return this.ptyProcess.pid;
	}

	/**
	 * Subscribe to data output from the session.
	 *
	 * @param callback - Function called when data is received
	 * @returns Unsubscribe function to remove the listener
	 * @throws Error if maximum listener count is exceeded
	 *
	 * @example
	 * ```typescript
	 * const unsubscribe = session.onData((data) => {
	 *   process.stdout.write(data);
	 * });
	 * // Later: unsubscribe();
	 * ```
	 */
	onData(callback: (data: string) => void): () => void {
		if (this.dataListeners.size >= PTY_CONSTANTS.MAX_DATA_LISTENERS) {
			throw new Error(
				`Maximum data listener count (${PTY_CONSTANTS.MAX_DATA_LISTENERS}) exceeded for session ${this.name}`
			);
		}

		this.dataListeners.add(callback);

		// Return O(1) unsubscribe function
		return () => {
			this.dataListeners.delete(callback);
		};
	}

	/**
	 * Subscribe to the session exit event.
	 *
	 * @param callback - Function called when the process exits
	 * @returns Unsubscribe function to remove the listener
	 * @throws Error if maximum listener count is exceeded
	 *
	 * @example
	 * ```typescript
	 * const unsubscribe = session.onExit((code) => {
	 *   console.log(`Session exited with code ${code}`);
	 * });
	 * ```
	 */
	onExit(callback: (code: number) => void): () => void {
		if (this.exitListeners.size >= PTY_CONSTANTS.MAX_EXIT_LISTENERS) {
			throw new Error(
				`Maximum exit listener count (${PTY_CONSTANTS.MAX_EXIT_LISTENERS}) exceeded for session ${this.name}`
			);
		}

		this.exitListeners.add(callback);

		// Return O(1) unsubscribe function
		return () => {
			this.exitListeners.delete(callback);
		};
	}

	/**
	 * Write data to the session's stdin.
	 *
	 * @param data - String data to write to the session
	 * @throws Error if session has been killed
	 *
	 * @example
	 * ```typescript
	 * session.write('ls -la\n');
	 * session.write('\x03'); // Send Ctrl+C
	 * ```
	 */
	write(data: string): void {
		if (this.killed) {
			throw new Error(`Cannot write to killed session ${this.name}`);
		}
		// On Windows the shell is Git Bash: a `C:\a\b` in a typed line or a
		// delivered message would lose its backslashes there.
		this.ptyProcess.write(windowsPathsToShell(data));
	}

	/**
	 * Resize the terminal dimensions.
	 *
	 * @param cols - Number of columns (width)
	 * @param rows - Number of rows (height)
	 * @throws Error if session has been killed
	 *
	 * @example
	 * ```typescript
	 * session.resize(120, 40);
	 * ```
	 */
	resize(cols: number, rows: number): void {
		if (this.killed) {
			throw new Error(`Cannot resize killed session ${this.name}`);
		}

		// Validate dimensions
		if (cols <= 0 || rows <= 0 || !Number.isInteger(cols) || !Number.isInteger(rows)) {
			throw new Error(`Invalid dimensions: cols=${cols}, rows=${rows}. Values must be positive integers.`);
		}

		// Cap at reasonable maximums to prevent resource exhaustion
		if (cols > PTY_CONSTANTS.MAX_RESIZE_COLS || rows > PTY_CONSTANTS.MAX_RESIZE_ROWS) {
			throw new Error(
				`Dimensions exceed maximum: cols=${cols} (max ${PTY_CONSTANTS.MAX_RESIZE_COLS}), ` +
					`rows=${rows} (max ${PTY_CONSTANTS.MAX_RESIZE_ROWS})`
			);
		}

		this.ptyProcess.resize(cols, rows);
	}

	/**
	 * Kill the session and terminate the underlying process.
	 *
	 * After calling kill(), the session cannot be used anymore.
	 * All listeners will be cleared and subsequent write/resize calls will throw.
	 *
	 * @param signal - Optional signal to send (e.g. 'SIGTERM', 'SIGKILL'). Defaults to node-pty default (SIGHUP).
	 *
	 * @example
	 * ```typescript
	 * session.kill();
	 * session.kill('SIGKILL');
	 * ```
	 */
	kill(signal?: string): void {
		if (this.killed) {
			return; // Already killed, no-op
		}

		this.killed = true;
		if (process.platform === 'win32') {
			// Closing the ConPTY leaves the shell and the runtime under it running:
			// end the tree first, while its root can still be found. node-pty on
			// Windows also refuses a signal argument.
			killWindowsProcessTree(this.ptyProcess.pid);
			try {
				this.ptyProcess.kill();
			} catch {
				// already gone
			}
		} else {
			this.ptyProcess.kill(signal);
		}

		// Release the underlying PTY master/slave file descriptors. `kill()` only
		// signals the child shell — it does NOT close node-pty's master fd socket,
		// which is the root cause of the /dev/ptmx + /dev/ttysNNN FD leak.
		this.closePty();

		// Clear all listeners to prevent memory leaks
		this.dataListeners.clear();
		this.exitListeners.clear();
	}

	/**
	 * Release the underlying node-pty file descriptors (PTY master + slave).
	 *
	 * This is the missing piece that fixes the FD leak. node-pty's `kill(signal)`
	 * only forwards a signal to the child shell process — it does NOT close the
	 * master fd that node-pty opened on `/dev/ptmx` (and the associated
	 * `/dev/ttysNNN` slave). On Unix, `node-pty`'s concrete `UnixTerminal` exposes
	 * a `destroy()` method that closes its internal read-stream socket (and thus
	 * the master fd) before SIGHUP-ing the shell. That method is intentionally
	 * absent from the public `IPty` typings, so we feature-detect it at runtime.
	 *
	 * Idempotent and exception-safe: safe to call multiple times and after the
	 * process has already exited. Any error (already-closed socket, missing
	 * `destroy` on a future node-pty, Windows ConPTY) is swallowed — the worst
	 * case is the pre-existing behaviour (no extra close), never a throw.
	 *
	 * @example
	 * ```typescript
	 * session.closePty(); // releases /dev/ptmx + /dev/ttysNNN FDs
	 * ```
	 */
	closePty(): void {
		if (this.ptyClosed) {
			return; // Already released — idempotent no-op.
		}
		this.ptyClosed = true;

		// node-pty's IPty typing omits `destroy()`, but UnixTerminal implements it
		// and it is the only path that closes the master fd socket. Feature-detect.
		const disposable = this.ptyProcess as unknown as { destroy?: () => void };
		if (typeof disposable.destroy === 'function') {
			try {
				disposable.destroy();
			} catch (err) {
				this.logger.debug('Error destroying PTY (fd may already be closed)', {
					name: this.name,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	/**
	 * Forcefully kill the session with SIGTERM → SIGKILL escalation.
	 *
	 * Sends SIGTERM first, then after a delay escalates to SIGKILL on both
	 * the process and its process group to ensure all child processes are terminated.
	 * This is necessary because Claude Code and Gemini CLI may catch/ignore SIGHUP and SIGTERM.
	 *
	 * @returns Promise that resolves after the kill sequence completes
	 *
	 * @example
	 * ```typescript
	 * await session.forceKill();
	 * ```
	 */
	async forceKill(): Promise<void> {
		const pid = this.ptyProcess.pid;

		this.logger.info('Force-killing session', { name: this.name, pid });

		// Windows: no signals and no process groups. End the whole tree under the
		// shell now; the steps below then only close the ConPTY.
		if (process.platform === 'win32') {
			const ended = killWindowsProcessTree(pid);
			this.logger.info('Ended the session process tree', { name: this.name, pid, ended });
		}

		// Step 1: Send SIGTERM via node-pty
		if (!this.killed) {
			this.killed = true;
			try {
				if (process.platform === 'win32') this.ptyProcess.kill();
				else this.ptyProcess.kill('SIGTERM');
			} catch (err) {
				this.logger.debug('Error sending SIGTERM via node-pty (process may already be dead)', {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		// Step 2: Wait, then escalate to SIGKILL
		await new Promise<void>((resolve) => setTimeout(resolve, PTY_CONSTANTS.FORCE_KILL_ESCALATION_DELAY));

		// SIGKILL the process directly
		try {
			if (pid > 0) process.kill(pid, 'SIGKILL');
			this.logger.debug('Sent SIGKILL to process', { pid });
		} catch {
			// ESRCH = process already gone, which is fine
		}

		// SIGKILL the entire process group (negative PID)
		try {
			if (process.platform !== 'win32' && pid > 0) process.kill(-pid, 'SIGKILL');
			this.logger.debug('Sent SIGKILL to process group', { pgid: -pid });
		} catch {
			// ESRCH = process group already gone, which is fine
		}

		// Release the PTY master/slave FDs. Critical here: we SIGKILL the process
		// directly via `process.kill`, bypassing node-pty's own exit handling, so
		// node-pty never closes its master fd socket on its own — we must close it
		// explicitly or the /dev/ptmx + /dev/ttysNNN FDs leak.
		this.closePty();

		// Clear all listeners to prevent memory leaks
		this.dataListeners.clear();
		this.exitListeners.clear();
	}

	/**
	 * Check if the session has been killed.
	 *
	 * @returns true if the session has been killed
	 */
	isKilled(): boolean {
		return this.killed;
	}

	/**
	 * Check if a child process (e.g. Claude Code) is alive inside this PTY shell.
	 *
	 * Uses `pgrep -P <shellPid>` to detect child processes of the shell.
	 * Returns false if the shell has no children (Claude Code exited) or if
	 * the check itself fails (shell already dead).
	 *
	 * @returns true if at least one child process is running inside the shell
	 */
	isChildProcessAlive(): boolean {
		if (this.killed) {
			return false;
		}

		try {
			const pid = this.ptyProcess.pid;
			// Windows: no pgrep, and the Git Bash launcher always has a child (the
			// real bash) — look for a non-shell process anywhere under the session.
			// A process table that could not be read counts as alive, not dead.
			if (process.platform === 'win32') return windowsRuntimeAlive(readWindowsProcessTableSync(), pid);
			// pgrep -P <pid> lists child PIDs; exits 0 if found, 1 if none
			execSync(`pgrep -P ${pid}`, { stdio: 'pipe', timeout: 3000 });
			return true;
		} catch {
			// pgrep exits with code 1 when no children found, or command fails
			return false;
		}
	}

	/**
	 * Whether the process check positively found nothing running inside the
	 * shell. Stricter than `!isChildProcessAlive()`, which is also false when
	 * the check itself fails: an error or timeout here is "unsure", not gone.
	 *
	 * @returns true only when the shell is known to have no child process
	 */
	isRuntimeConfirmedGone(): boolean {
		if (this.killed) {
			return false;
		}

		try {
			const pid = this.ptyProcess.pid;
			if (process.platform === 'win32') return !windowsRuntimeAlive(readWindowsProcessTableSync(), pid);
			execSync(`pgrep -P ${pid}`, { stdio: 'pipe', timeout: 3000 });
			return false;
		} catch (error) {
			// pgrep exits 1 for "no match"; anything else means it could not tell
			return (error as { status?: number }).status === 1;
		}
	}

	/**
	 * Set up event handlers for the PTY process.
	 */
	private setupEventHandlers(): void {
		// Handle data output
		this.ptyProcess.onData((data) => {
			if (!this.killed) {
				// Copy listeners set to avoid issues with modifications during iteration
				const listeners = [...this.dataListeners];
				for (const callback of listeners) {
					try {
						callback(data);
					} catch (error) {
						// Log error but don't let one bad listener break others
						this.logger.error('Error in data listener', {
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}
		});

		// Handle process exit
		this.ptyProcess.onExit(({ exitCode }) => {
			// Copy listeners set to avoid issues with modifications during iteration
			const listeners = [...this.exitListeners];
			for (const callback of listeners) {
				try {
					callback(exitCode);
				} catch (error) {
					// Log error but don't let one bad listener break others
					this.logger.error('Error in exit listener', {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}

			// Mark as killed after exit, and release the PTY FDs. When the shell
			// exits on its own (idle-exit / crash / dropout / natural EOF), node-pty
			// emits onExit but the master fd socket can linger until GC — closing it
			// here makes the FD release deterministic on every end path.
			this.killed = true;
			this.closePty();
			this.dataListeners.clear();
			this.exitListeners.clear();
		});
	}

	/**
	 * Sanitize environment variables, removing undefined values and the
	 * owner API token.
	 *
	 * `CREWLY_API_TOKEN` is the owner's credential (it unlocks OKR approvals
	 * and remote API access). Agent sessions must never inherit it, otherwise
	 * an agent could approve its own proposals or hand the token to a
	 * remote caller.
	 *
	 * Backend-only integration secrets (API_SECURITY_CONSTANTS.AGENT_ENV_DENYLIST,
	 * e.g. the Slack bot token and signing secret) are dropped too: nothing in
	 * an agent reads them, and an agent running `env` printed them into its
	 * session log.
	 *
	 * @param env - Environment variables object
	 * @returns Sanitized environment object with string values only
	 */
	private sanitizeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
		const result: Record<string, string> = {};
		// A backend started from inside a Claude Code session carries that
		// session's markers; an agent that inherits them thinks it is a nested
		// session and stops saving transcripts (so it can never be resumed).
		const cleaned = stripNestedClaudeSessionEnv(env);
		for (const [key, value] of Object.entries(cleaned)) {
			// A backend started from an IDE terminal (VS Code, Cursor) passes the
			// IDE's markers on; Claude Code then opens its "Welcome to Claude
			// Code for VS Code" screen in every agent, which no one is there to
			// dismiss. Agents are not running in an IDE.
			if (isIdeTerminalEnv(key, cleaned)) continue;
			if (
				value !== undefined &&
				key !== API_SECURITY_CONSTANTS.ENV.API_TOKEN &&
				!API_SECURITY_CONSTANTS.AGENT_ENV_DENYLIST.includes(key)
			) {
				result[key] = value;
			}
		}
		return result;
	}
}

/** IDE names in `TERM_PROGRAM` (VS Code and its forks) */
const IDE_TERM_PROGRAM = /^(vscode|cursor|windsurf|trae)$/i;
/** A path inside an IDE install or its extensions (VS Code's git askpass script, …) */
const IDE_PATH = /(visual studio code|code - insiders|vscode|cursor|windsurf|trae)/i;

/**
 * Whether an environment variable marks an IDE's integrated terminal
 * (VS Code and its forks), and so must not reach an agent:
 * - every `VSCODE_*` variable (this includes `VSCODE_GIT_*`);
 * - `TERM_PROGRAM` / `TERM_PROGRAM_VERSION` when `TERM_PROGRAM` names such
 *   an IDE;
 * - `GIT_ASKPASS` / `SSH_ASKPASS` that point into an IDE, or any askpass
 *   helper inherited from an IDE terminal: VS Code's askpass script talks to
 *   the editor over the `VSCODE_GIT_*` socket we drop, so HTTPS git auth in
 *   the agent would fail instead of using the normal credential helper.
 *
 * @param key - Variable name
 * @param env - The whole environment (to read `TERM_PROGRAM` and the IDE markers)
 * @returns True when the variable should not reach an agent
 */
export function isIdeTerminalEnv(key: string, env: Record<string, string | undefined>): boolean {
	if (key.startsWith('VSCODE_')) return true;
	const fromIde = IDE_TERM_PROGRAM.test(env.TERM_PROGRAM ?? '') || Object.keys(env).some((k) => k.startsWith('VSCODE_'));
	if (key === 'TERM_PROGRAM' || key === 'TERM_PROGRAM_VERSION') return IDE_TERM_PROGRAM.test(env.TERM_PROGRAM ?? '');
	if (key === 'GIT_ASKPASS' || key === 'SSH_ASKPASS') {
		const value = env[key] ?? '';
		return IDE_PATH.test(value) || (fromIde && /askpass/i.test(value));
	}
	return false;
}
