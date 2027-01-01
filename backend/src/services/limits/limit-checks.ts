/**
 * Asking each runtime's own program what a login has left, on demand.
 *
 * The files the runtimes write (limit-readings.ts) only exist once an agent
 * has worked on a login, and they go stale when a login changes under
 * running agents. These three checks ask the vendor's program directly:
 *
 * - **Codex**: `codex app-server`, request `account/rateLimits/read`. No turn
 *   is run, nothing is spent.
 * - **Antigravity**: `agy usage --json`. No turn is run, nothing is spent.
 * - **Claude Code**: one one-word print-mode turn on the smallest model with
 *   `--output-format stream-json`; the stream carries a `rate_limit_event`
 *   with the windows. It spends a few tokens, so it only runs when the owner
 *   asks ("Check now"), never on a timer.
 *
 * Each check also yields an `accountKey`: a short hash of the account the
 * login is signed in to, so two logins on one account can be told apart from
 * two accounts. Only the hash leaves this module; an address or an id never
 * does.
 *
 * The parsers are pure; {@link LimitChecker} runs the programs.
 *
 * @module services/limits/limit-checks
 */

import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { LIMITS_CONSTANTS } from '../../constants.js';
import { spawnTarget } from '../harness/harness-exec.utils.js';
import type { CommandResult, RunCommand } from '../harness/harness.types.js';
import { meterOf } from './limit-readings.js';
import type { LimitMeter } from './limits.types.js';

/** What one check found. */
export interface LimitCheck {
	/** ISO time of the check */
	at: string;
	/** Windows the vendor reported */
	meters: LimitMeter[];
	/** Plan as the vendor names it */
	plan?: string;
	/** Short hash of the account the login is on */
	accountKey?: string;
	/** Whether the vendor lets this login work now; absent when it did not say */
	allowed?: boolean;
}

/**
 * A short hash that stands for an account.
 *
 * @param parts - What identifies the account (an id, an address); empty parts are dropped
 * @returns 12 hex characters, or undefined when there is nothing to hash
 */
export function accountKeyOf(...parts: unknown[]): string | undefined {
	const known = parts.filter((p): p is string => typeof p === 'string' && p.length > 0).map((p) => p.trim().toLowerCase());
	if (known.length === 0) return undefined;
	return createHash('sha256').update(known.join('\n')).digest('hex').slice(0, 12);
}

/**
 * The windows in a Claude Code print-mode stream (`--output-format stream-json`).
 *
 * @param text - The stream: one JSON document per line
 * @param nowMs - Now (ms)
 * @returns Meters and whether the turn was allowed; null when the stream has no `rate_limit_event`
 *
 * @example
 * ```ts
 * claudeCheckOfStream('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","unifiedWindows":{"seven_day":{"utilization":0.4,"resetsAt":1900000000}}}}', Date.now());
 * // { meters: [{ id: 'seven_day', usedPercent: 40, resetsAt: '2030-03-17T17:46:40.000Z' }], allowed: true }
 * ```
 */
export function claudeCheckOfStream(text: string, nowMs: number): Pick<LimitCheck, 'meters' | 'allowed'> | null {
	let found: Pick<LimitCheck, 'meters' | 'allowed'> | null = null;
	for (const line of text.split('\n')) {
		if (!line.includes('"rate_limit_event"')) continue;
		let doc: { type?: unknown; rate_limit_info?: Record<string, unknown> };
		try {
			doc = JSON.parse(line) as typeof doc;
		} catch {
			continue;
		}
		const info = doc.rate_limit_info;
		if (doc.type !== 'rate_limit_event' || !info || typeof info !== 'object') continue;
		const windows = (info['unifiedWindows'] ?? {}) as Record<string, { utilization?: unknown; resetsAt?: unknown } | undefined>;
		const meters: LimitMeter[] = [];
		for (const id of ['five_hour', 'seven_day'] as const) {
			const w = windows[id];
			const used = Number(w?.utilization);
			if (!w || !Number.isFinite(used)) continue;
			// A fraction of the window (0.4 = 40%).
			const meter = meterOf(id, Math.min(100, used * 100), w.resetsAt, nowMs);
			if (meter) meters.push(meter);
		}
		const status = typeof info['status'] === 'string' ? info['status'] : '';
		found = { meters, ...(status ? { allowed: status.startsWith('allowed') } : {}) };
	}
	return found;
}

/**
 * The account a Claude Code login is on, from `claude auth status --json`.
 *
 * @param text - The command's output
 * @returns Plan and account hash; `{}` when signed out or unreadable
 */
export function claudeAccountOfStatus(text: string): Pick<LimitCheck, 'plan' | 'accountKey'> {
	try {
		const doc = JSON.parse(text) as Record<string, unknown>;
		if (doc['loggedIn'] !== true) return {};
		const plan = typeof doc['planTier'] === 'string' ? doc['planTier'] : doc['subscriptionType'];
		const accountKey = accountKeyOf(doc['email'], doc['orgId']);
		return { ...(typeof plan === 'string' && /^[a-z0-9_]{1,24}$/.test(plan) ? { plan } : {}), ...(accountKey ? { accountKey } : {}) };
	} catch {
		return {};
	}
}

/**
 * The windows in Codex's answer to `account/rateLimits/read`.
 *
 * @param result - The answer's `result`
 * @param nowMs - Now (ms)
 * @returns The check without its time; null when the answer has no limits
 */
export function codexCheckOfAnswer(result: unknown, nowMs: number): Omit<LimitCheck, 'at'> | null {
	const doc = result as { rateLimits?: Record<string, unknown>; accountId?: unknown; ordinaryUsageAllowed?: unknown } | null;
	const limits = doc?.rateLimits;
	if (!limits || typeof limits !== 'object') return null;
	const meters: LimitMeter[] = [];
	for (const key of ['primary', 'secondary']) {
		const w = limits[key] as Record<string, unknown> | null | undefined;
		const id = w ? LIMITS_CONSTANTS.WINDOW_BY_MINUTES[Number(w['windowDurationMins'])] : undefined;
		const meter = id && w ? meterOf(id, w['usedPercent'], w['resetsAt'], nowMs) : null;
		if (meter && !meters.some((m) => m.id === meter.id)) meters.push(meter);
	}
	const plan = limits['planType'];
	const accountKey = accountKeyOf(doc?.accountId);
	return {
		meters,
		...(typeof plan === 'string' && /^[a-z_]{1,24}$/.test(plan) ? { plan } : {}),
		...(accountKey ? { accountKey } : {}),
		...(typeof doc?.ordinaryUsageAllowed === 'boolean' ? { allowed: doc.ordinaryUsageAllowed && limits['rateLimitReachedType'] == null } : {}),
	};
}

/**
 * The windows in `agy usage --json`. Antigravity counts each group of models
 * apart, so every meter carries its group's name.
 *
 * @param text - The command's output
 * @param nowMs - Now (ms)
 * @returns The check without its time; null when the output has no groups
 */
export function antigravityCheckOfUsage(text: string, nowMs: number): Omit<LimitCheck, 'at'> | null {
	let groups: unknown;
	try {
		groups = (JSON.parse(text) as { command?: { data?: { groups?: unknown } } }).command?.data?.groups;
	} catch {
		return null;
	}
	if (!Array.isArray(groups)) return null;
	const meters: LimitMeter[] = [];
	for (const group of groups as Array<{ name?: unknown; buckets?: unknown }>) {
		const label = typeof group?.name === 'string' ? group.name.trim().slice(0, LIMITS_CONSTANTS.METER_LABEL_MAX_CHARS) : '';
		if (!label || !Array.isArray(group.buckets)) continue;
		for (const bucket of group.buckets as Array<Record<string, unknown>>) {
			const window = `${String(bucket?.['window'] ?? '')} ${String(bucket?.['id'] ?? '')}`.toLowerCase();
			const id = /week/.test(window) ? 'seven_day' : /hour|5h/.test(window) ? 'five_hour' : null;
			const left = Number(bucket?.['remaining_fraction']);
			const resets = Date.parse(String(bucket?.['reset_time'] ?? ''));
			if (!id || !Number.isFinite(left) || left < 0 || left > 1) continue;
			const meter = meterOf(id, (1 - left) * 100, resets / 1000, nowMs);
			if (meter && !meters.some((m) => m.id === id && m.label === label)) meters.push({ ...meter, label });
		}
	}
	if (meters.length === 0) return null;
	return { meters, allowed: meters.some((m) => m.usedPercent < 100) };
}

/** Sends one request to `codex app-server` and resolves with its `result`. */
export type CodexAsk = (binary: string, method: string, opts: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<unknown>;

/**
 * Ask `codex app-server` (JSON-RPC over stdio) one thing, then stop it.
 *
 * @param binary - The `codex` executable
 * @param method - Request method
 * @param opts - Env and time limit
 * @returns The answer's `result`; null on an error answer, a timeout or a failed start
 */
export const askCodexAppServer: CodexAsk = (binary, method, opts) =>
	new Promise((resolve) => {
		const target = spawnTarget(binary, ['app-server']);
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(target.file, target.args, { env: opts.env, stdio: ['pipe', 'pipe', 'ignore'], windowsVerbatimArguments: target.verbatim, windowsHide: true });
		} catch {
			resolve(null);
			return;
		}
		let done = false;
		const finish = (value: unknown): void => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				child.kill();
			} catch {
				// already gone
			}
			resolve(value);
		};
		const timer = setTimeout(() => finish(null), opts.timeoutMs);
		const send = (doc: unknown): void => {
			try {
				child.stdin?.write(`${JSON.stringify(doc)}\n`);
			} catch {
				finish(null);
			}
		};
		let buffer = '';
		child.stdout?.on('data', (chunk: Buffer) => {
			buffer += chunk.toString('utf8');
			let nl: number;
			while ((nl = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				let doc: { id?: unknown; result?: unknown; error?: unknown };
				try {
					doc = JSON.parse(line) as typeof doc;
				} catch {
					continue;
				}
				if (doc.id === 1) {
					send({ method: 'initialized' });
					send({ id: 2, method });
				} else if (doc.id === 2) {
					finish(doc.error ? null : (doc.result ?? null));
				}
			}
		});
		child.on('error', () => finish(null));
		child.on('exit', () => finish(null));
		child.stdin?.on('error', () => finish(null));
		send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'crewly-limits', version: '1' } } });
	});

/** Dependencies of {@link LimitChecker} (tests inject fakes). */
export interface LimitCheckerDeps {
	run: RunCommand;
	askCodex: CodexAsk;
	/** Absolute path of a runtime's program, or null when it is not installed */
	resolve: (command: string) => string | null;
	/** A directory the Claude Code turn runs in (no project, no files) */
	scratchDir: string;
	timeoutMs?: number;
	now?: () => number;
}

/** Arguments of the one-word Claude Code turn whose stream carries the windows. */
const CLAUDE_CHECK_ARGS: readonly string[] = ['-p', 'Reply with the single word OK.', '--model', 'haiku', '--no-session-persistence', '--strict-mcp-config', '--output-format', 'stream-json', '--verbose'];

/**
 * Runs the vendors' programs. Every method resolves; none rejects. Null means
 * the program is missing, failed, or said nothing about limits.
 */
export class LimitChecker {
	/**
	 * @param deps - Command runner and where the programs are
	 */
	constructor(private readonly deps: LimitCheckerDeps) {}

	private get timeoutMs(): number {
		return this.deps.timeoutMs ?? LIMITS_CONSTANTS.CHECK_TIMEOUT_MS;
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	/**
	 * Codex: no turn, nothing spent.
	 *
	 * @param env - Env of the login (its `CODEX_HOME`)
	 * @returns The check
	 */
	async codex(env: NodeJS.ProcessEnv): Promise<LimitCheck | null> {
		const binary = this.deps.resolve('codex');
		if (!binary) return null;
		const answer = await this.deps.askCodex(binary, 'account/rateLimits/read', { env, timeoutMs: this.timeoutMs }).catch(() => null);
		const check = codexCheckOfAnswer(answer, this.now());
		return check ? { at: new Date(this.now()).toISOString(), ...check } : null;
	}

	/**
	 * Antigravity: no turn, nothing spent.
	 *
	 * @param env - Env of the login (its `HOME`)
	 * @returns The check
	 */
	async antigravity(env: NodeJS.ProcessEnv): Promise<LimitCheck | null> {
		const binary = this.deps.resolve('agy');
		if (!binary) return null;
		const result: CommandResult = await this.deps.run(binary, ['usage', '--json'], { env, timeoutMs: this.timeoutMs });
		const check = result.code === 0 ? antigravityCheckOfUsage(result.stdout, this.now()) : null;
		return check ? { at: new Date(this.now()).toISOString(), ...check } : null;
	}

	/**
	 * Claude Code: one one-word turn on the smallest model. Spends a few tokens.
	 *
	 * @param env - Env of the login (its config dir)
	 * @returns The check
	 */
	async claude(env: NodeJS.ProcessEnv): Promise<LimitCheck | null> {
		const binary = this.deps.resolve('claude');
		if (!binary) return null;
		await fs.mkdir(this.deps.scratchDir, { recursive: true }).catch(() => undefined);
		const [turn, status] = await Promise.all([
			this.deps.run(binary, CLAUDE_CHECK_ARGS, { env, timeoutMs: this.timeoutMs, cwd: this.deps.scratchDir }),
			this.deps.run(binary, ['auth', 'status', '--json'], { env, timeoutMs: this.timeoutMs, cwd: this.deps.scratchDir }),
		]);
		const windows = claudeCheckOfStream(turn.stdout, this.now());
		if (!windows) return null;
		return { at: new Date(this.now()).toISOString(), ...windows, ...claudeAccountOfStatus(status.stdout) };
	}
}

/**
 * The last check of every login, kept in one small file so a restart does not
 * lose them.
 */
export class LimitChecksStore {
	private readonly file: string;

	/**
	 * @param crewlyHome - CREWLY_HOME
	 */
	constructor(crewlyHome: string) {
		this.file = path.join(crewlyHome, LIMITS_CONSTANTS.CHECKS_FILE);
	}

	/**
	 * Every stored check that is still young enough to mean something.
	 *
	 * @param nowMs - Now (ms)
	 * @returns Check by runtime target
	 */
	async all(nowMs: number = Date.now()): Promise<Record<string, LimitCheck>> {
		let doc: Record<string, LimitCheck>;
		try {
			doc = JSON.parse(await fs.readFile(this.file, 'utf8')) as Record<string, LimitCheck>;
		} catch {
			return {};
		}
		const out: Record<string, LimitCheck> = {};
		for (const [target, check] of Object.entries(doc ?? {})) {
			const at = Date.parse(String(check?.at));
			if (!Number.isFinite(at) || nowMs - at > LIMITS_CONSTANTS.READING_MAX_AGE_MS || !Array.isArray(check.meters)) continue;
			out[target] = check;
		}
		return out;
	}

	/**
	 * Keep new checks over the stored ones.
	 *
	 * @param checks - Check by runtime target
	 */
	async merge(checks: Record<string, LimitCheck>): Promise<void> {
		const next = { ...(await this.all()), ...checks };
		await fs.mkdir(path.dirname(this.file), { recursive: true });
		const tmp = `${this.file}.${process.pid}.tmp`;
		await fs.writeFile(tmp, JSON.stringify(next, null, '\t'));
		await fs.rename(tmp, this.file);
	}
}
