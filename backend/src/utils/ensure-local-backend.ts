/**
 * Make sure the local Crewly backend is running, starting it when it is not.
 *
 * Used by the surfaces an outside tool reaches Crewly through
 * (`crewly connect`, `crewly mcp-server`): the person is in their own Claude
 * Code or Codex and should not have to open another terminal to run
 * `crewly start` first.
 *
 * The backend is started as `crewly start` in a process of its own (detached,
 * output to `~/.crewly/logs/connect-start.log`), so it keeps running after
 * the caller exits. `crewly stop` stops it.
 *
 * @module utils/ensure-local-backend
 */

import { brand } from '../../../config/brand.js';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getCrewlyHomePath } from '../services/core/crewly-home.utils.js';
import { getLocalApiBaseUrl } from './local-api-url.utils.js';

/** Tunables of {@link ensureLocalBackend}. */
export const ENSURE_BACKEND_CONSTANTS = {
	/** One health request */
	HEALTH_TIMEOUT_MS: 2_000,
	/** How long a started backend may take to answer */
	START_TIMEOUT_MS: 90_000,
	/** Pause between health requests while it starts */
	POLL_MS: 1_000,
	/** Log of the started process, under `<crewly home>/logs/` */
	LOG_FILE: 'connect-start.log',
} as const;

/** What {@link ensureLocalBackend} did. */
export type EnsureBackendOutcome = 'running' | 'started';

/** The backend did not come up. */
export class BackendStartError extends Error {
	/**
	 * @param message - What happened
	 * @param logFile - Where the started process wrote its output
	 */
	constructor(
		message: string,
		readonly logFile: string | null,
	) {
		super(message);
		this.name = 'BackendStartError';
	}
}

/** Seams of {@link ensureLocalBackend}; every one has a default. */
export interface EnsureBackendDeps {
	/** Base URL of the backend (default: {@link getLocalApiBaseUrl}) */
	baseUrl?: string;
	fetchImpl?: typeof fetch;
	/** Start `crewly start` in its own process; returns the log file path */
	startDetached?: () => string | null;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	timeoutMs?: number;
	pollMs?: number;
}

/**
 * Whether the backend answers its health check.
 *
 * @param baseUrl - Backend base URL
 * @param fetchImpl - HTTP client
 * @returns True when `/health` answers 2xx
 *
 * @example
 * ```ts
 * if (!(await isBackendUp())) console.log('Crewly is not running');
 * ```
 */
export async function isBackendUp(baseUrl: string = getLocalApiBaseUrl(), fetchImpl: typeof fetch = fetch): Promise<boolean> {
	try {
		const response = await fetchImpl(`${baseUrl}/health`, { signal: AbortSignal.timeout(ENSURE_BACKEND_CONSTANTS.HEALTH_TIMEOUT_MS) });
		return response.ok;
	} catch {
		return false;
	}
}

/**
 * Start `crewly start` detached from this process.
 *
 * @param cliEntry - The CLI's entry script (default: the script this process runs)
 * @param homeDir - Where the process starts (the caller's directory may not outlive it)
 * @returns The log file its output goes to, or null when no log could be opened
 */
export function startBackendDetached(cliEntry: string = process.argv[1], homeDir: string = os.homedir()): string | null {
	let logFile: string | null = null;
	let out: number | 'ignore' = 'ignore';
	try {
		const logDir = path.join(getCrewlyHomePath(), 'logs');
		fs.mkdirSync(logDir, { recursive: true });
		logFile = path.join(logDir, ENSURE_BACKEND_CONSTANTS.LOG_FILE);
		out = fs.openSync(logFile, 'a');
	} catch {
		logFile = null;
	}
	const child = spawn(process.execPath, [cliEntry, 'start'], {
		cwd: homeDir,
		detached: true,
		stdio: ['ignore', out, out],
		env: process.env,
	});
	child.unref();
	if (typeof out === 'number') fs.closeSync(out);
	return logFile;
}

/**
 * Return once the local backend answers, starting it first when it is down.
 *
 * @param deps - Seams (tests)
 * @returns `running` when it was already up, `started` when this call started it
 * @throws BackendStartError when it does not answer in time
 *
 * @example
 * ```ts
 * const outcome = await ensureLocalBackend(); // 'running' | 'started'
 * ```
 */
export async function ensureLocalBackend(deps: EnsureBackendDeps = {}): Promise<EnsureBackendOutcome> {
	const baseUrl = deps.baseUrl ?? getLocalApiBaseUrl();
	const fetchImpl = deps.fetchImpl ?? fetch;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const now = deps.now ?? Date.now;
	const timeoutMs = deps.timeoutMs ?? ENSURE_BACKEND_CONSTANTS.START_TIMEOUT_MS;
	const pollMs = deps.pollMs ?? ENSURE_BACKEND_CONSTANTS.POLL_MS;

	if (await isBackendUp(baseUrl, fetchImpl)) return 'running';

	let logFile: string | null;
	try {
		logFile = (deps.startDetached ?? startBackendDetached)();
	} catch (error) {
		throw new BackendStartError(brand`Could not start Crewly: ${error instanceof Error ? error.message : String(error)}`, null);
	}
	const deadline = now() + timeoutMs;
	while (now() < deadline) {
		await sleep(pollMs);
		if (await isBackendUp(baseUrl, fetchImpl)) return 'started';
	}
	throw new BackendStartError(
		brand`Crewly was started but did not answer on ${baseUrl} within ${Math.round(timeoutMs / 1000)}s.${logFile ? ` Its output is in ${logFile}.` : ''} Run \`crewly start\` in a terminal to see why.`,
		logFile,
	);
}
