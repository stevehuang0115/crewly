/**
 * The backend's Limits view: the service wired to the runtime fallback, the
 * account lists, the usage events and the files the runtimes write.
 *
 * @module services/limits/limits.wiring
 */

import { readFileSync } from 'fs';
import path from 'path';
import { CODEX_USAGE_SYNC_CONSTANTS, LIMITS_CONSTANTS } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { StorageService } from '../core/storage.service.js';
import { claudeAccountsRoot, describeClaudeAccounts } from '../harness/claude-accounts.js';
import { describeRuntimeAccounts } from '../harness/runtime-accounts.js';
import { eventCostUsd, TokenUsageService } from '../monitoring/token-usage.service.js';
import { getRuntimeFallbackService } from '../runtime-fallback/runtime-fallback.service.js';
import type { OverBudgetLogin } from '../runtime-fallback/runtime-fallback.types.js';
import { runtimeOfEvent } from '../spend/spend-ledger.service.js';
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
	if (!fallback) throw new LimitsNotReadyError('Crewly is still starting.');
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
	});
	const view = service.view().catch((err: unknown) => {
		cached = null; // a failed build is not kept
		throw err;
	});
	cached = { at: Date.now(), revision, view };
	return view;
}
