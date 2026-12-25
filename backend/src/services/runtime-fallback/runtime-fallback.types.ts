/**
 * Runtime fallback — shared types, settings defaults and validation.
 *
 * specs/2026-10-01-runtime-fallback.md
 *
 * @module services/runtime-fallback/runtime-fallback.types
 */

import { RUNTIME_FALLBACK_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';
import { baseRuntimeOf, isClaudeAccountTarget, parseRuntimeTarget } from '../harness/claude-accounts.js';
import { isRuntimeAccountTarget } from '../harness/runtime-accounts.js';

/** Every runtime id Crewly knows. */
export const KNOWN_RUNTIMES: readonly string[] = Object.values(RUNTIME_TYPES);

/**
 * Whether a chain entry is valid: a known runtime, one of the owner's
 * Claude Code accounts (`claude-code@<name>`, issue #942), one of their
 * Antigravity / Codex accounts or Crewly Agent profiles
 * (`antigravity-cli@<name>`, `codex-cli@<name>`, `crewly-agent@<name>`), or
 * Antigravity CLI on the fallback Gemini API key (`antigravity-cli@api`).
 *
 * @param target - Chain entry
 * @returns True when valid
 */
export function isKnownRuntimeTarget(target: string): boolean {
	return KNOWN_RUNTIMES.includes(target) || isClaudeAccountTarget(target) || isAntigravityApiTarget(target) || isRuntimeAccountTarget(target);
}

/**
 * Whether a target is Antigravity CLI on the fallback Gemini API key
 * (`antigravity-cli@api`).
 *
 * @param target - Runtime target
 * @returns True for that target
 */
export function isAntigravityApiTarget(target: string | null | undefined): boolean {
	return target === RUNTIME_FALLBACK_CONSTANTS.ANTIGRAVITY_API_TARGET;
}

/** Why a runtime target is unusable. `budget`: it reached the monthly limit the owner set for it. */
export type ExhaustedKind = 'usage_limit' | 'billing' | 'login' | 'budget';

/** Why an agent runs on a runtime other than its configured one. */
/**
 * Why an agent runs on something other than its configured runtime.
 * `usage_limit`: its own ran out (or is not available here).
 * `priority`: its own is fine, but the owner's order puts another login of
 * the same runtime first, so it runs there.
 */
export type RuntimeOverrideReason = 'usage_limit' | 'priority';

/**
 * An agent temporarily running on another runtime. The member's configured
 * runtime (`primary`) is never changed.
 */
export interface RuntimeOverride {
	/** Runtime the agent runs on now (a runtime target: `claude-code@work` for another account) */
	runtime: string;
	/** The member's configured runtime */
	primary: string;
	reason: RuntimeOverrideReason;
	/** ISO time the override started */
	since: string;
	/** ISO time the primary is expected back, when known */
	until?: string;
	/** Conversation id of the primary, restored when switching back */
	primarySessionId?: string;
	/** The primary is back; revert at the next idle boundary */
	revertPending?: boolean;
}

/** A runtime (or one Claude Code account) that is out of usage on this machine (account-wide). */
export interface ExhaustedRuntime {
	/** Runtime target (`claude-code`, `claude-code@work`, `crewly-agent`, …) */
	runtime: string;
	/** ISO time it was detected */
	since: string;
	/** ISO time it resets, when known (never for `billing`) */
	until?: string;
	/**
	 * `usage_limit` (a window that resets) or `billing` (out of money/credit:
	 * no timed retry, probed at most every BILLING_PROBE_INTERVAL_MS).
	 * `login`: one of the owner's other Claude Code accounts is signed out
	 * (its login expired); it comes back after the owner signs it in again.
	 * `budget`: Crewly counted as much spending on it this month as the owner
	 * allows; it comes back when the limit is raised or removed, or with the
	 * new month. No probe or working agent clears it.
	 * Missing = `usage_limit` (state from before the field existed).
	 */
	kind?: ExhaustedKind;
	/** `budget`: the owner's monthly limit (USD) it reached */
	limitUsd?: number;
	/** Switch-backs that failed (the limit came straight back); backs off the next probe */
	failedReverts?: number;
	/** Rule that matched (never contains output) */
	ruleId: string;
	/** Last switch-back probe (ISO) */
	lastProbeAt?: string;
	/** Sessions switched away during this event */
	switched: string[];
	/** Fallback runtimes those sessions went to */
	switchedTo: string[];
	/** The owner was told about this event */
	notified: boolean;
	/** No fallback was available for at least one agent */
	noFallback?: boolean;
}

/** A login that spent its monthly limit. */
export interface OverBudgetLogin {
	/** Runtime target (`antigravity-cli@api`) */
	target: string;
	/** The owner's limit (USD a month) */
	limitUsd: number;
	/** ISO time the next month starts */
	until: string;
}

/** Owner-editable settings. */
export interface RuntimeFallbackSettings {
	enabled: boolean;
	/** Global fallback order */
	chain: string[];
	/** Per-member chains, keyed by member id */
	memberChains: Record<string, string[]>;
	/** The orchestrator switches too */
	orcFollows: boolean;
	/**
	 * Per-runtime orders, keyed by runtime id (`antigravity-cli`): the order
	 * an agent of that runtime tries that runtime's logins in
	 * (`antigravity-cli@api`, then `antigravity-cli`), before the default
	 * order. Every entry belongs to that runtime.
	 */
	runtimeChains: Record<string, string[]>;
	/** After its runtime's order, an agent goes on with the default order (`chain`) */
	continueWithDefault: boolean;
	/**
	 * A runtime with no order of its own in `runtimeChains` takes one from the
	 * default order: its entries there, in that order (then its other logins).
	 * Off: such a runtime has no order of its own and its agents use the
	 * default order alone. (Before per-runtime orders this was the "try the
	 * agent's own runtime's other accounts first" switch.)
	 */
	sameRuntimeFirst: boolean;
	/** provider/model a Crewly Agent fallback runs */
	crewlyAgentModel: string;
	probeIntervalMinutes: number;
}

/** What is persisted. */
export interface RuntimeFallbackState {
	version: 1;
	settings: RuntimeFallbackSettings;
	exhausted: Record<string, ExhaustedRuntime>;
	/** Active overrides, keyed by session name */
	overrides: Record<string, RuntimeOverride>;
}

/** Availability of one runtime as a fallback target. */
export interface RuntimeAvailability {
	runtime: string;
	label: string;
	/** Installed and signed in (Crewly Agent: an API key for its model's provider) */
	selectable: boolean;
	/** Why not, when not selectable ("Not installed", "Not signed in", …) */
	reason?: string;
	/** Not selectable because its Terms are not accepted (the owner can still add it: that asks again) */
	termsBlocked?: boolean;
	/** Not selectable because it is not installed / not signed in on this machine (it comes back by itself once it is) */
	loginProblem?: boolean;
}

/**
 * Default settings.
 *
 * @returns A fresh copy
 */
export function defaultRuntimeFallbackSettings(): RuntimeFallbackSettings {
	return {
		enabled: true,
		chain: [...RUNTIME_FALLBACK_CONSTANTS.DEFAULT_CHAIN],
		memberChains: {},
		orcFollows: true,
		runtimeChains: {},
		continueWithDefault: true,
		sameRuntimeFirst: true,
		crewlyAgentModel: RUNTIME_FALLBACK_CONSTANTS.DEFAULT_CREWLY_AGENT_MODEL,
		probeIntervalMinutes: RUNTIME_FALLBACK_CONSTANTS.DEFAULT_PROBE_INTERVAL_MINUTES,
	};
}

/**
 * Display name of a runtime.
 *
 * @param runtime - Runtime target (`claude-code@work` reads as "Claude Code (work)")
 * @param crewlyAgentModel - Model a Crewly Agent runs (a DeepSeek model reads as "DeepSeek")
 * @returns e.g. "Claude Code", "DeepSeek", "Claude Code (work)"
 */
export function runtimeLabel(runtime: string, crewlyAgentModel?: string): string {
	if (isAntigravityApiTarget(runtime)) return RUNTIME_FALLBACK_CONSTANTS.ANTIGRAVITY_API_LABEL;
	const { runtime: base, account } = parseRuntimeTarget(runtime);
	if (account) return `${RUNTIME_FALLBACK_CONSTANTS.LABELS[base] ?? base} (${account})`;
	if (runtime === RUNTIME_TYPES.CREWLY_AGENT && crewlyAgentModel?.toLowerCase().startsWith('deepseek/')) return 'DeepSeek';
	return RUNTIME_FALLBACK_CONSTANTS.LABELS[runtime] ?? runtime;
}

/**
 * Short name of a runtime for "(Claude limit)".
 *
 * @param runtime - Runtime target
 * @returns e.g. "Claude", "Claude (work)"
 */
export function runtimeShortLabel(runtime: string): string {
	const { runtime: base, account } = parseRuntimeTarget(runtime);
	const label = RUNTIME_FALLBACK_CONSTANTS.SHORT_LABELS[base] ?? base;
	if (isAntigravityApiTarget(runtime)) return `${label} (API key)`;
	return account ? `${label} (${account})` : label;
}

/** A validation failure. */
export class RuntimeFallbackSettingsError extends Error {}

/**
 * Validate a chain: known runtime ids or Claude Code accounts
 * (`claude-code@<name>`), no duplicates (later duplicates dropped).
 *
 * @param value - Candidate
 * @param field - Field name for the error
 * @returns The clean chain
 * @throws RuntimeFallbackSettingsError on an unknown id or a non-array
 */
function validateChain(value: unknown, field: string): string[] {
	if (!Array.isArray(value)) throw new RuntimeFallbackSettingsError(`${field} must be a list of runtimes`);
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry !== 'string' || !isKnownRuntimeTarget(entry)) {
			throw new RuntimeFallbackSettingsError(`${field} has an unknown runtime: ${String(entry)}`);
		}
		if (!out.includes(entry)) out.push(entry);
	}
	return out;
}

/**
 * Apply a partial settings update.
 *
 * @param current - Current settings
 * @param patch - Owner's update (untrusted)
 * @returns New settings
 * @throws RuntimeFallbackSettingsError when the patch is invalid
 *
 * @example
 * ```ts
 * applySettingsPatch(defaultRuntimeFallbackSettings(), { chain: ['claude-code', 'antigravity-cli'] });
 * ```
 */
export function applySettingsPatch(current: RuntimeFallbackSettings, patch: unknown): RuntimeFallbackSettings {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
		throw new RuntimeFallbackSettingsError('Settings must be an object');
	}
	const p = patch as Record<string, unknown>;
	const next: RuntimeFallbackSettings = {
		...current,
		chain: [...current.chain],
		memberChains: { ...current.memberChains },
		runtimeChains: { ...current.runtimeChains },
	};
	if ('enabled' in p) {
		if (typeof p.enabled !== 'boolean') throw new RuntimeFallbackSettingsError('enabled must be true or false');
		next.enabled = p.enabled;
	}
	if ('orcFollows' in p) {
		if (typeof p.orcFollows !== 'boolean') throw new RuntimeFallbackSettingsError('orcFollows must be true or false');
		next.orcFollows = p.orcFollows;
	}
	if ('sameRuntimeFirst' in p) {
		if (typeof p.sameRuntimeFirst !== 'boolean') throw new RuntimeFallbackSettingsError('sameRuntimeFirst must be true or false');
		next.sameRuntimeFirst = p.sameRuntimeFirst;
	}
	if ('continueWithDefault' in p) {
		if (typeof p.continueWithDefault !== 'boolean') throw new RuntimeFallbackSettingsError('continueWithDefault must be true or false');
		next.continueWithDefault = p.continueWithDefault;
	}
	if ('chain' in p) next.chain = validateChain(p.chain, 'chain');
	if ('runtimeChains' in p) {
		const raw = p.runtimeChains;
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RuntimeFallbackSettingsError('runtimeChains must be an object');
		const chains: Record<string, string[]> = {};
		for (const [runtime, chain] of Object.entries(raw as Record<string, unknown>)) {
			if (!KNOWN_RUNTIMES.includes(runtime)) throw new RuntimeFallbackSettingsError(`runtimeChains has an unknown runtime: ${runtime}`);
			// null / empty clears a runtime's own order (it then takes one from the default order)
			if (chain === null || (Array.isArray(chain) && chain.length === 0)) continue;
			const clean = validateChain(chain, `runtimeChains.${runtime}`);
			const foreign = clean.find((r) => baseRuntimeOf(r) !== runtime);
			if (foreign) throw new RuntimeFallbackSettingsError(`runtimeChains.${runtime} has a login of another runtime: ${foreign}`);
			chains[runtime] = clean;
		}
		next.runtimeChains = chains;
	}
	if ('memberChains' in p) {
		const raw = p.memberChains;
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RuntimeFallbackSettingsError('memberChains must be an object');
		const chains: Record<string, string[]> = {};
		for (const [memberId, chain] of Object.entries(raw as Record<string, unknown>)) {
			// null / empty clears a member's override
			if (chain === null || (Array.isArray(chain) && chain.length === 0)) continue;
			chains[memberId] = validateChain(chain, `memberChains.${memberId}`);
		}
		next.memberChains = chains;
	}
	if ('crewlyAgentModel' in p) {
		if (typeof p.crewlyAgentModel !== 'string' || !/^[a-z0-9-]+\/[A-Za-z0-9._:-]+$/.test(p.crewlyAgentModel)) {
			throw new RuntimeFallbackSettingsError('crewlyAgentModel must look like provider/model');
		}
		next.crewlyAgentModel = p.crewlyAgentModel;
	}
	if ('probeIntervalMinutes' in p) {
		const n = Number(p.probeIntervalMinutes);
		const { MIN_PROBE_INTERVAL_MINUTES: min, MAX_PROBE_INTERVAL_MINUTES: max } = RUNTIME_FALLBACK_CONSTANTS;
		if (!Number.isInteger(n) || n < min || n > max) {
			throw new RuntimeFallbackSettingsError(`probeIntervalMinutes must be a whole number from ${min} to ${max}`);
		}
		next.probeIntervalMinutes = n;
	}
	return next;
}

/**
 * Settings read from disk, with defaults for anything missing or invalid.
 *
 * @param raw - Parsed JSON (untrusted)
 * @returns Settings
 */
export function normalizeSettings(raw: unknown): RuntimeFallbackSettings {
	const base = defaultRuntimeFallbackSettings();
	if (!raw || typeof raw !== 'object') return base;
	let out = base;
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		try {
			out = applySettingsPatch(out, { [key]: value });
		} catch {
			// keep the default for a field that does not validate
		}
	}
	return out;
}

/** Where an entry of an agent's resolved order comes from. */
export type ChainSource = 'agent' | 'runtime' | 'default';

/**
 * The order an agent of `runtime` tries that runtime's logins in: its own
 * order in `runtimeChains`, or (with `sameRuntimeFirst`) the runtime's
 * entries of the default order. Logins of that runtime in `known` that the
 * order leaves out follow, in `known`'s order, so a login added later is
 * still tried.
 *
 * @param settings - Fallback settings
 * @param runtime - Runtime id (`antigravity-cli`)
 * @param known - Every login target Crewly knows (availability list), optional
 * @returns Targets of that runtime
 * @example
 * ```ts
 * runtimeOrderFor({ ...s, runtimeChains: { 'antigravity-cli': ['antigravity-cli@api', 'antigravity-cli'] } }, 'antigravity-cli');
 * // ['antigravity-cli@api', 'antigravity-cli']
 * ```
 */
export function runtimeOrderFor(settings: RuntimeFallbackSettings, runtime: string, known: readonly string[] = []): string[] {
	const own = settings.runtimeChains?.[runtime];
	let order: string[];
	if (own && own.length > 0) order = [...own];
	else if (settings.sameRuntimeFirst !== false) order = settings.chain.filter((r) => baseRuntimeOf(r) === runtime);
	else return [];
	for (const r of known) if (baseRuntimeOf(r) === runtime && !order.includes(r)) order.push(r);
	return order;
}

/**
 * An agent's resolved order: its own order when it has one; else its
 * runtime's order, then (with `continueWithDefault`) the default order.
 * Each target once, in the first place it appears. Whether a target is out of
 * usage or not signed in is not looked at here: the caller skips those.
 *
 * @param settings - Fallback settings
 * @param agent - The agent's member id (optional) and configured runtime target
 * @param known - Every login target Crewly knows (availability list), optional
 * @returns Targets with where each comes from
 */
export function resolveChainWithSources(
	settings: RuntimeFallbackSettings,
	agent: { memberId?: string; primary: string },
	known: readonly string[] = [],
): Array<{ runtime: string; source: ChainSource }> {
	const own = agent.memberId ? settings.memberChains[agent.memberId] : undefined;
	if (own && own.length > 0) return own.map((runtime) => ({ runtime, source: 'agent' as const }));
	const out: Array<{ runtime: string; source: ChainSource }> = [];
	const add = (runtime: string, source: ChainSource): void => {
		if (!out.some((e) => e.runtime === runtime)) out.push({ runtime, source });
	};
	runtimeOrderFor(settings, baseRuntimeOf(agent.primary), known).forEach((r) => add(r, 'runtime'));
	if (settings.continueWithDefault !== false || out.length === 0) settings.chain.forEach((r) => add(r, 'default'));
	return out;
}

/**
 * {@link resolveChainWithSources} without the sources.
 *
 * @param settings - Fallback settings
 * @param agent - Member id and configured runtime target
 * @param known - Every login target Crewly knows, optional
 * @returns Targets, in order
 */
export function resolveChain(settings: RuntimeFallbackSettings, agent: { memberId?: string; primary: string }, known: readonly string[] = []): string[] {
	return resolveChainWithSources(settings, agent, known).map((e) => e.runtime);
}
