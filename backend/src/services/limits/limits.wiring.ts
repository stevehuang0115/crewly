/**
 * The backend's Limits view: the service wired to the runtime fallback, the
 * account lists, the usage events and the files the runtimes write.
 *
 * @module services/limits/limits.wiring
 */

import { brandText } from '../../../../config/brand.js';
import { readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { CODEX_USAGE_SYNC_CONSTANTS, HARNESS_CONSTANTS, LIMITS_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { StorageService } from '../core/storage.service.js';
import { LoggerService } from '../core/logger.service.js';
import { accountOf, baseRuntimeOf, claudeAccountEnv, claudeAccountsRoot, describeClaudeAccounts } from '../harness/claude-accounts.js';
import { getHarnessCredentialsStore } from '../harness/harness-credentials.store.js';
import { buildHarnessPath, resolveExecutable, runCommand } from '../harness/harness-exec.utils.js';
import { describeRuntimeAccounts, runtimeAccountEnv } from '../harness/runtime-accounts.js';
import { eventCostUsd, TokenUsageService } from '../monitoring/token-usage.service.js';
import { getRuntimeFallbackService } from '../runtime-fallback/runtime-fallback.service.js';
import type { OverBudgetLogin } from '../runtime-fallback/runtime-fallback.types.js';
import { runtimeOfEvent } from '../spend/spend-ledger.service.js';
import { askCodexAppServer, LimitChecker, LimitChecksStore, type LimitCheck } from './limit-checks.js';
import { readClaudeReadings, readCodexReading } from './limit-readings.js';
import { LimitsBudgetsStore } from './limits-budgets.store.js';
import { LimitsService, monthOf } from './limits.service.js';
import type { LimitsView } from './limits.types.js';

/** The backend is still starting: the runtime fallback is not there yet. */
export class LimitsNotReadyError extends Error {}

/**
 * The Codex session records Crewly follows, from the usage sync's cursor file.
 *
 * @param crewlyHome - CREWLY_HOME
 * @returns Record file and the agent session it belongs to
 */
export function codexRecordsOf(crewlyHome: string): Array<{ session: string; file: string }> {
	try {
		const doc = JSON.parse(readFileSync(path.join(crewlyHome, CODEX_USAGE_SYNC_CONSTANTS.CURSOR_FILE), 'utf8')) as Record<string, { session?: unknown }>;
		return Object.entries(doc).flatMap(([file, cursor]) => (cursor && typeof cursor.session === 'string' ? [{ session: cursor.session, file }] : []));
	} catch {
		return [];
	}
}

/**
 * Estimated USD per login since a time. An event counts for the login its
 * session was moved to, else for its runtime's default login.
 *
 * @param since - Lower bound
 * @returns USD by runtime target
 */
export function spendByLoginSince(since: Date): Map<string, number> {
	const out = new Map<string, number>();
	TokenUsageService.getInstance().forEachEvent((_session, event) => {
		const key = event.login ?? runtimeOfEvent(event);
		out.set(key, (out.get(key) ?? 0) + eventCostUsd(event));
	}, since);
	return out;
}

/**
 * The logins that spent the monthly limit the owner set for them.
 *
 * @param nowMs - Now
 * @returns Logins at or over their limit, with when the next month starts
 * @throws Error while the usage events are not loaded: spending would read as nothing
 */
export function loginsOverBudget(nowMs: number = Date.now()): OverBudgetLogin[] {
	const budgets = Object.entries(getLimitsBudgetsStore().all());
	if (budgets.length === 0) return [];
	if (!TokenUsageService.getInstance().isLoaded()) throw new Error('The usage events are not loaded yet');
	const { start, end } = monthOf(nowMs);
	const spend = spendByLoginSince(start);
	return budgets.filter(([target, limitUsd]) => (spend.get(target) ?? 0) >= limitUsd).map(([target, limitUsd]) => ({ target, limitUsd, until: end.toISOString() }));
}

/** The store of the owner's monthly limits. */
export function getLimitsBudgetsStore(): LimitsBudgetsStore {
	return new LimitsBudgetsStore(getCrewlyHomePath());
}

/** Last view, with the time it was built and the fallback state it shows. */
let cached: { at: number; revision: number; view: Promise<LimitsView> } | null = null;

/** Forget the cached view (a limit changed; tests). */
export function clearLimitsCache(): void {
	cached = null;
}

/**
 * The Limits view, built at most once per {@link LIMITS_CONSTANTS.VIEW_CACHE_MS}:
 * pages poll it, and each build reads a few files. A changed order, login or
 * switch makes a new one at once: the page asks again right after a change.
 *
 * @returns The view
 * @throws LimitsNotReadyError while the backend is starting
 */
export async function limitsView(): Promise<LimitsView> {
	const fallback = getRuntimeFallbackService();
	if (!fallback) throw new LimitsNotReadyError(brandText('Crewly is still starting.'));
	const revision = fallback.revision();
	if (cached && cached.revision === revision && Date.now() - cached.at < LIMITS_CONSTANTS.VIEW_CACHE_MS) return cached.view;
	const home = getCrewlyHomePath();
	const service = new LimitsService({
		snapshot: () => fallback.snapshot(),
		claudeAccounts: () => describeClaudeAccounts(),
		runtimeAccounts: () => describeRuntimeAccounts(),
		teams: () => StorageService.getInstance().getTeams(),
		claudeReadings: (nowMs) => readClaudeReadings(path.join(home, LIMITS_CONSTANTS.CLAUDE_READINGS_DIR), claudeAccountsRoot(home), nowMs),
		codexRecords: () => codexRecordsOf(home),
		codexReading: readCodexReading,
		spendSince: spendByLoginSince,
		budgets: () => getLimitsBudgetsStore().all(),
		checks: (nowMs) => new LimitChecksStore(home).all(nowMs),
	});
	const view = service.view().catch((err: unknown) => {
		cached = null; // a failed build is not kept
		throw err;
	});
	cached = { at: Date.now(), revision, view };
	// The checks that spend nothing keep themselves fresh while someone is looking.
	if (process.env.NODE_ENV !== 'test' && Date.now() - lastFreeCheckAt > LIMITS_CONSTANTS.FREE_CHECK_EVERY_MS) {
		lastFreeCheckAt = Date.now();
		void checkLimits({ spend: false }).catch(() => undefined);
	}
	return view;
}

/** Env variables that would nest a check in a Claude session or leak Crewly's token. */
const STRIPPED_ENV = ['CREWLY_API_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'] as const;

/**
 * The env a login's own program runs with: what an agent on it gets.
 *
 * @param target - Runtime target
 * @param baseEnv - The backend's env
 * @returns The env
 */
export function envOfLogin(target: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const base = baseRuntimeOf(target);
	const account = accountOf(target);
	const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: buildHarnessPath(baseEnv.PATH, os.homedir()) };
	if (base === RUNTIME_TYPES.CLAUDE_CODE) {
		Object.assign(env, getHarnessCredentialsStore().harnessEnvForAgents(baseEnv, HARNESS_CONSTANTS.IDS.CLAUDE_CODE), account ? claudeAccountEnv(account) : {});
		// An account's blanked default credentials: leave them out entirely.
		for (const name of [HARNESS_CONSTANTS.CLAUDE.OAUTH_TOKEN_ENV, HARNESS_CONSTANTS.CLAUDE.API_KEY_ENV]) if (env[name] === '') delete env[name];
	} else if (account) {
		Object.assign(env, runtimeAccountEnv(target));
	}
	for (const name of STRIPPED_ENV) delete env[name];
	return env;
}

/** What a round of checks needs (tests inject fakes). */
export interface CheckLimitsDeps {
	/** Subscription logins to ask, by runtime target */
	targets: () => Promise<string[]>;
	checker: Pick<LimitChecker, 'claude' | 'codex' | 'antigravity'>;
	envOf: (target: string) => NodeJS.ProcessEnv;
	store: Pick<LimitChecksStore, 'merge'>;
	/** Logins marked as out or signed out now */
	marked: () => Promise<string[]>;
	provenBack: (target: string) => Promise<boolean>;
	/** Probe a marked login that no check covers (an API key), and bring it back when it answers */
	recheck: (target: string) => Promise<boolean>;
	changed: () => void;
	/** Records what a round the owner asked for came to */
	said?: (round: { only?: string; answered: string[]; back: string[] }) => void;
}

/**
 * Ask the vendors' programs about every subscription login.
 *
 * @param opts - `spend`: also run the Claude Code check, which costs a few tokens;
 *   `only`: ask about this one login and leave the others alone
 * @param deps - Dependencies
 * @returns What was found, by runtime target
 */
export async function runLimitChecks(opts: { spend: boolean; only?: string }, deps: CheckLimitsDeps): Promise<Record<string, LimitCheck>> {
	const found: Record<string, LimitCheck> = {};
	const asked = (target: string): boolean => opts.only === undefined || target === opts.only;
	await Promise.all(
		(await deps.targets()).filter(asked).map(async (target) => {
			const base = baseRuntimeOf(target);
			if (base === RUNTIME_TYPES.CLAUDE_CODE && !opts.spend) return;
			const env = deps.envOf(target);
			const check =
				base === RUNTIME_TYPES.CLAUDE_CODE ? await deps.checker.claude(env)
				: base === RUNTIME_TYPES.CODEX_CLI ? await deps.checker.codex(env)
				: base === RUNTIME_TYPES.ANTIGRAVITY_CLI ? await deps.checker.antigravity(env)
				: null;
			if (check) found[target] = check;
		}),
	);
	if (Object.keys(found).length > 0) await deps.store.merge(found);
	// A marked login the vendor says works comes back now, not at its reset time.
	// The others (API keys: topped up since?) are probed when the owner asked.
	const back: string[] = [];
	for (const target of (await deps.marked()).filter(asked)) {
		if (found[target]?.allowed === true ? await deps.provenBack(target) : opts.spend && !found[target] ? await deps.recheck(target).catch(() => false) : false) back.push(target);
	}
	// What an owner's press came to, for whoever reads the log afterwards (the timer's rounds stay quiet).
	if (opts.spend) deps.said?.({ only: opts.only, answered: Object.keys(found), back });
	deps.changed();
	return found;
}

/** When the checks that spend nothing last ran, and the round in flight. */
let lastFreeCheckAt = 0;
let lastSpendCheckAt = 0;
let checking: Promise<unknown> | null = null;

/**
 * A round of checks with the backend's own dependencies. Rounds never overlap,
 * and a spending round sooner than {@link LIMITS_CONSTANTS.CHECK_MIN_GAP_MS}
 * after the last one does nothing.
 *
 * @param opts - `spend`: also ask Claude Code (a few tokens per login); `only`: one login
 * @throws LimitsNotReadyError while the backend is starting
 */
export async function checkLimits(opts: { spend: boolean; only?: string }): Promise<void> {
	const fallback = getRuntimeFallbackService();
	if (!fallback) throw new LimitsNotReadyError(brandText('Crewly is still starting.'));
	if (checking) await checking.catch(() => undefined);
	// A round of every login is not repeated within the gap; one login asked by name always is.
	if (opts.spend && !opts.only && Date.now() - lastSpendCheckAt < LIMITS_CONSTANTS.CHECK_MIN_GAP_MS) return;
	if (opts.spend && !opts.only) lastSpendCheckAt = Date.now();
	if (!opts.only) lastFreeCheckAt = Date.now();
	const home = getCrewlyHomePath();
	const kinds = new Map<string, string>([...describeClaudeAccounts(), ...describeRuntimeAccounts()].map((a) => [a.target, a.kind]));
	const checked: readonly string[] = [RUNTIME_TYPES.CLAUDE_CODE, RUNTIME_TYPES.CODEX_CLI, RUNTIME_TYPES.ANTIGRAVITY_CLI];
	const round = runLimitChecks(opts, {
		targets: async () => {
			const snap = await fallback.snapshot();
			return snap.runtimes
				.filter((r) => r.selectable || snap.exhausted.some((e) => e.runtime === r.runtime))
				.map((r) => r.runtime)
				.filter((t) => checked.includes(baseRuntimeOf(t)) && (kinds.get(t) ?? 'subscription') === 'subscription' && t !== 'antigravity-cli@api');
		},
		checker: new LimitChecker({
			run: runCommand,
			askCodex: askCodexAppServer,
			resolve: (command) => resolveExecutable(command, buildHarnessPath(process.env.PATH, os.homedir())),
			scratchDir: path.join(os.tmpdir(), 'crewly-limit-check'),
		}),
		envOf: (target) => envOfLogin(target),
		store: new LimitChecksStore(home),
		marked: async () => (await fallback.snapshot()).exhausted.map((e) => e.runtime),
		provenBack: (target) => fallback.provenBack(target),
		recheck: (target) => fallback.recheckNow(target),
		changed: clearLimitsCache,
		said: (round) => LoggerService.getInstance().createComponentLogger('Limits').info('Limit check asked by the owner', round),
	}).catch((err: unknown) => {
		LoggerService.getInstance().createComponentLogger('Limits').warn('A limit check failed', { error: err instanceof Error ? err.message : String(err) });
	});
	checking = round;
	try {
		await round;
	} finally {
		if (checking === round) checking = null;
	}
}
