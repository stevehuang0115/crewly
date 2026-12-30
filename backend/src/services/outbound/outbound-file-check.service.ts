/**
 * Outbound file checks — a team's own check for files that leave its folders.
 *
 * A team that makes files with a quality line (films, reports, exports) can
 * register a check for the folders it works in. Before `attach-file` sends a
 * file from one of those folders, the check runs with the file's path as its
 * last argument:
 *
 * - exit 0: the file may go;
 * - any other exit: the file is not ready. The reason is read from the JSON the
 *   check printed (`why`, `reason`, `error` or `message`), or from its plain
 *   output.
 *
 * A check is one JSON file in `~/.crewly/outbound-checks/`:
 *
 * ```json
 * {
 *   "paths": ["~/.flopost/work"],
 *   "extensions": ["mp4", "mov"],
 *   "command": ["~/.crewly/skills/flopost-order/execute.sh", "check"],
 *   "mode": "warn",
 *   "refuseFrom": "2027-01-05"
 * }
 * ```
 *
 * `mode` is `warn` (the file goes, the sender is told) unless it is `refuse`.
 * With `refuseFrom`, a refusing check only warns until that day, so files
 * begun before a rule existed are not stopped by it. A check that cannot be
 * run (missing, crashed, timed out) never stops a file: the sender is warned
 * that it did not run.
 *
 * Nothing here is specific to one team; Crewly ships no checks.
 *
 * @module services/outbound/outbound-file-check.service
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** How long one check may run */
export const OUTBOUND_CHECK_TIMEOUT_MS = 30_000;

/** Longest reason passed on to the sender */
const MAX_REASON_CHARS = 600;

/** One registered check */
export interface OutboundFileCheck {
	/** File name of the registration, without `.json` */
	name: string;
	/** Absolute folders it covers */
	paths: string[];
	/** Lower-case extensions without the dot; empty means every file */
	extensions: string[];
	/** Program and its fixed arguments; the file path is appended */
	command: string[];
	/** Whether a failed check stops the file */
	mode: 'warn' | 'refuse';
	/** With `refuse`: only warn before this time (ms since epoch) */
	refuseFromMs?: number;
}

/** What running a check gave */
export interface OutboundCheckRun {
	/** Exit code, or null when the check could not be run to its end */
	code: number | null;
	/** What it printed */
	stdout: string;
}

/** Whether a file may go */
export type OutboundFileVerdict =
	| { ok: true; warnings: string[] }
	| { ok: false; warnings: string[]; check: string; refusal: string };

/** Injectable parts */
export interface OutboundFileCheckDeps {
	/** Folder of registrations (default `~/.crewly/outbound-checks`) */
	dir?: string;
	/** Runs a check (default: the real program) */
	run?: (command: string[], file: string) => Promise<OutboundCheckRun>;
	/** Current time in ms */
	now?: () => number;
}

/**
 * Expand a leading `~/` and make the path absolute.
 *
 * @param p - Path as written
 * @returns Absolute path
 */
function absolute(p: string): string {
	const expanded = p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
	return path.resolve(expanded);
}

/**
 * The real location of a path, following links; the path itself when it cannot be resolved.
 *
 * @param p - Absolute path
 * @returns Real path
 */
function real(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return p;
	}
}

/**
 * Read one registration.
 *
 * @param name - Registration name
 * @param raw - Parsed JSON
 * @returns The check, or null when it is not usable
 */
export function parseOutboundFileCheck(name: string, raw: unknown): OutboundFileCheck | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);
	const paths = strings(r.paths).map(absolute);
	const command = strings(r.command);
	if (paths.length === 0 || command.length === 0) return null;
	const refuseFromMs = typeof r.refuseFrom === 'string' ? Date.parse(r.refuseFrom) : NaN;
	return {
		name,
		paths,
		extensions: strings(r.extensions).map((e) => e.replace(/^\./, '').toLowerCase()),
		command: [absolute(command[0]), ...command.slice(1)],
		mode: r.mode === 'refuse' ? 'refuse' : 'warn',
		...(Number.isFinite(refuseFromMs) ? { refuseFromMs } : {}),
	};
}

/**
 * Read every registration in a folder. Unreadable or malformed ones are skipped.
 *
 * @param dir - Folder of registrations
 * @returns Checks, by name
 */
export function readOutboundFileChecks(dir: string): OutboundFileCheck[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
	} catch {
		return [];
	}
	const out: OutboundFileCheck[] = [];
	for (const n of names) {
		try {
			const check = parseOutboundFileCheck(n.slice(0, -'.json'.length), JSON.parse(fs.readFileSync(path.join(dir, n), 'utf-8')));
			if (check) out.push(check);
		} catch {
			// a broken registration covers nothing
		}
	}
	return out;
}

/**
 * Whether a check covers a file.
 *
 * @param check - The check
 * @param file - Real, absolute file path
 * @returns True when the file is in one of its folders and has one of its extensions
 */
export function outboundCheckCovers(check: OutboundFileCheck, file: string): boolean {
	const ext = path.extname(file).replace(/^\./, '').toLowerCase();
	if (check.extensions.length > 0 && !check.extensions.includes(ext)) return false;
	return check.paths.some((p) => {
		const base = real(p);
		return file === base || file.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
	});
}

/**
 * The reason a check gave for failing.
 *
 * @param stdout - What it printed
 * @returns A reason to show the sender
 */
export function outboundCheckReason(stdout: string): string {
	const text = stdout.trim();
	let reason = '';
	try {
		const parsed = JSON.parse(text) as Record<string, unknown>;
		for (const key of ['why', 'reason', 'error', 'message']) {
			const v = parsed?.[key];
			if (typeof v === 'string' && v.trim()) {
				reason = v.trim();
				break;
			}
		}
	} catch {
		reason = text;
	}
	if (!reason) reason = text || 'the check gave no reason';
	return reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS)}…` : reason;
}

/**
 * Run a check for real.
 *
 * @param command - Program and fixed arguments
 * @param file - File to check
 * @returns Its exit code and output; a null code when it could not be run to its end
 */
function runProgram(command: string[], file: string): Promise<OutboundCheckRun> {
	return new Promise((resolve) => {
		execFile(command[0], [...command.slice(1), file], { timeout: OUTBOUND_CHECK_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) => {
			const out = typeof stdout === 'string' ? stdout : '';
			if (!err) return resolve({ code: 0, stdout: out });
			const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
			// A numeric code is the program's own exit; anything else (not found,
			// not executable, killed on timeout) means it did not give a verdict.
			resolve({ code: typeof e.code === 'number' && !e.killed ? e.code : null, stdout: out });
		});
	});
}

/**
 * Run every registered check that covers a file.
 *
 * @param filePath - The file about to be sent
 * @param deps - Injectable parts
 * @returns Whether it may go, with any warnings for the sender
 */
export async function runOutboundFileChecks(filePath: string, deps: OutboundFileCheckDeps = {}): Promise<OutboundFileVerdict> {
	const dir = deps.dir ?? path.join(os.homedir(), '.crewly', 'outbound-checks');
	const run = deps.run ?? runProgram;
	const now = (deps.now ?? Date.now)();
	const file = real(path.resolve(filePath));
	const warnings: string[] = [];
	for (const check of readOutboundFileChecks(dir)) {
		if (!outboundCheckCovers(check, file)) continue;
		let result: OutboundCheckRun;
		try {
			result = await run(check.command, file);
		} catch {
			result = { code: null, stdout: '' };
		}
		if (result.code === 0) continue;
		if (result.code === null) {
			warnings.push(`The check "${check.name}" could not be run, so this file went out unchecked.`);
			continue;
		}
		const reason = outboundCheckReason(result.stdout);
		const refuses = check.mode === 'refuse' && (check.refuseFromMs === undefined || now >= check.refuseFromMs);
		if (refuses) return { ok: false, warnings, check: check.name, refusal: `the check "${check.name}" says it is not ready: ${reason}` };
		warnings.push(`The check "${check.name}" says this file is not ready: ${reason}`);
	}
	return { ok: true, warnings };
}
