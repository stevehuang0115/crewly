/**
 * macOS: the Crewly that the app starts itself.
 *
 * On Windows Crewly runs as the user's background service and outlives the
 * app. On macOS the app does not register anything with launchd: it starts
 * `crewly start` with the shipped Node.js as its own child, and stops it when
 * the app quits. A Crewly that already answers on the port and was started
 * another way (an npm install, a launchd service) is never started twice and
 * never stopped from here.
 *
 * The child is recorded in `rt/backend.json`, so a Crewly left behind by an
 * app that crashed is recognised as ours on the next start and stopped on
 * the next quit.
 *
 * @module desktop/main/mac-backend
 */

import { type ChildProcess, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { RUNTIME, type RuntimePaths, healthy, macEnv, portBusy, readJson, tailFile, waitFor } from './runtime';

/** What `rt/backend.json` holds. */
export interface BackendRecord {
	/** Process id of the `crewly start` the app started */
	pid?: number;
	/** Port it was started on */
	port?: number;
}

/** Largest backend log kept from earlier runs (bytes). */
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** The child started by this run of the app, if any. */
let child: ChildProcess | null = null;

/**
 * Arguments that start Crewly in the foreground on a port.
 *
 * @param p - Runtime paths
 * @param port - Port to listen on
 * @returns Arguments for the shipped Node.js
 */
export function startArgs(p: RuntimePaths, port: number = RUNTIME.PORT): string[] {
	return [p.cli, 'start', '--port', String(port), '--no-browser'];
}

/**
 * Whether a recorded process is the Crewly this app started on this port.
 *
 * @param record - Content of `rt/backend.json`
 * @param port - Port the app uses now
 * @param commandOf - Returns the command line of a live process, or null when it is gone
 * @param cli - Path of the runtime's Crewly CLI
 * @returns The pid when it is ours and alive, else null
 */
export function ownedPid(record: BackendRecord, port: number, commandOf: (pid: number) => string | null, cli: string): number | null {
	const pid = record.pid;
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || record.port !== port) return null;
	const command = commandOf(pid);
	// The pid may have been given to another program since: it is ours only while it still runs our CLI.
	return command !== null && command.includes(cli) ? pid : null;
}

/** Command line of a live process, or null when there is none. */
function commandOf(pid: number): string | null {
	try {
		process.kill(pid, 0);
		return execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf-8', timeout: 5_000 }).trim() || null;
	} catch {
		return null;
	}
}

/** Whether a process exists. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * The Crewly this app started and that still runs, from this run or an earlier one.
 *
 * @param p - Runtime paths
 * @returns Its pid, or null
 */
export function ownBackendPid(p: RuntimePaths): number | null {
	if (child?.pid && child.exitCode === null && child.signalCode === null) return child.pid;
	return ownedPid(readJson<BackendRecord>(p.backendPid), RUNTIME.PORT, commandOf, p.cli);
}

/**
 * Start Crewly as the app's own child, unless it already answers, and wait
 * until it does.
 *
 * @param p - Runtime paths
 * @returns Null when Crewly answers, else what went wrong
 */
export async function startOwnBackend(p: RuntimePaths): Promise<string | null> {
	if (await healthy()) return null;
	let started: ChildProcess | null = null;
	if (ownBackendPid(p) === null && !(await portBusy())) {
		try {
			fs.mkdirSync(path.dirname(p.serviceLog), { recursive: true });
			if (fs.existsSync(p.serviceLog) && fs.statSync(p.serviceLog).size > MAX_LOG_BYTES) fs.renameSync(p.serviceLog, `${p.serviceLog}.1`);
			const out = fs.openSync(p.serviceLog, 'a');
			// Its own process group, so a forced stop reaches the backend it supervises too.
			started = spawn(p.nodeExe, startArgs(p), { env: macEnv(p), cwd: p.home, detached: true, stdio: ['ignore', out, out] });
			fs.closeSync(out);
		} catch (error) {
			return `Crewly could not be started: ${error instanceof Error ? error.message : String(error)}`;
		}
		child = started;
		const pid = started.pid;
		started.once('error', () => undefined);
		started.once('exit', () => {
			if (child === started) child = null;
			// Forget the record, unless a newer start already wrote its own.
			if (readJson<BackendRecord>(p.backendPid).pid === pid) fs.rmSync(p.backendPid, { force: true });
		});
		if (pid) fs.writeFileSync(p.backendPid, JSON.stringify({ pid, port: RUNTIME.PORT } satisfies BackendRecord));
	}
	const gone = (): boolean => started !== null && (started.exitCode !== null || started.signalCode !== null || !started.pid);
	const answered = await waitFor(async () => gone() || (await healthy()), RUNTIME.START_TIMEOUT_MS);
	if (answered && !gone()) return null;
	if (gone()) return `Crewly stopped while starting (exit code ${started?.exitCode ?? started?.signalCode ?? 'unknown'}).\n${tailFile(p.serviceLog, 15)}`;
	if (started === null && ownBackendPid(p) === null) return `Port ${RUNTIME.PORT} is in use by another program that is not Crewly.`;
	return `Crewly did not answer on port ${RUNTIME.PORT} within ${Math.round(RUNTIME.START_TIMEOUT_MS / 1000)} seconds.`;
}

/** Wait until a process is gone. */
async function waitGone(pid: number, timeoutMs: number): Promise<boolean> {
	const end = Date.now() + timeoutMs;
	while (alive(pid)) {
		if (Date.now() >= end) return false;
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	return true;
}

/**
 * Stop the Crewly this app started; does nothing when there is none (Crewly
 * was started another way, or is not running).
 *
 * Crewly is asked to stop and given time to let its agents finish; asked a
 * second time it stops waiting for them; after that it is ended.
 *
 * @param p - Runtime paths
 * @param graceMs - How long to wait after each request
 * @returns Whether a Crewly of ours was stopped
 */
export async function stopOwnBackend(p: RuntimePaths, graceMs: number = RUNTIME.QUIT_GRACE_MS): Promise<boolean> {
	const pid = ownBackendPid(p);
	if (pid === null) return false;
	const signal = (target: number, name: NodeJS.Signals): void => {
		try {
			process.kill(target, name);
		} catch {
			// already gone
		}
	};
	signal(pid, 'SIGTERM');
	if (!(await waitGone(pid, graceMs))) {
		signal(pid, 'SIGTERM');
		if (!(await waitGone(pid, graceMs))) {
			signal(-pid, 'SIGKILL');
			await waitGone(pid, 5_000);
		}
	}
	// Whatever is left of its process group (the backend, when `crewly start` went first).
	signal(-pid, 'SIGTERM');
	if (readJson<BackendRecord>(p.backendPid).pid === pid) fs.rmSync(p.backendPid, { force: true });
	return true;
}
