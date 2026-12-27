/**
 * PtySession.isRuntimeConfirmedGone (CREW-1995).
 *
 * Kept apart from pty-session.test.ts, which jest ignores. node-pty is mocked
 * under jest, so each case points the session at a real process tree.
 */

import { spawn, ChildProcess } from 'child_process';
import { PtySession } from './pty-session.js';

/**
 * Start a real POSIX shell and give it time to fork its children.
 *
 * @param script - Script the shell runs
 * @returns The running shell process
 */
async function startShell(script: string): Promise<ChildProcess> {
	const shell = spawn('/bin/sh', ['-c', script], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
	await new Promise((resolve) => setTimeout(resolve, 500));
	return shell;
}

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('PtySession.isRuntimeConfirmedGone', () => {
	let session: PtySession;
	let shell: ChildProcess | null = null;

	beforeEach(() => {
		session = new PtySession('gone-check', process.cwd(), { cwd: process.cwd(), command: '/bin/sh' });
	});

	afterEach(() => {
		// The shell leads its own process group, so this also ends its children.
		if (shell?.pid) process.kill(-shell.pid, 'SIGKILL');
		shell = null;
		session.kill();
	});

	/** Point the mocked PTY at a real process id. */
	const usePid = (pid: unknown): void => {
		(session as unknown as { ptyProcess: { pid: unknown; kill: () => void } }).ptyProcess = {
			pid,
			kill: () => undefined,
		};
	};

	it('is true for a shell with no child process', async () => {
		// `read` is a builtin: the shell waits without forking.
		shell = await startShell('read line');
		usePid(shell.pid);

		expect(session.isRuntimeConfirmedGone()).toBe(true);
	});

	it('is false while something runs in the shell', async () => {
		shell = await startShell('sleep 30 & wait');
		usePid(shell.pid);

		expect(session.isRuntimeConfirmedGone()).toBe(false);
	});

	it('is false when the process check itself errors', () => {
		usePid('not-a-pid');

		expect(session.isRuntimeConfirmedGone()).toBe(false);
	});
});
