/**
 * Runtime fallback — when an agent's runtime runs out of usage, run the agent
 * on the next runtime of its fallback chain until the limit resets, then
 * switch it back at an idle boundary.
 *
 * Flow (specs/2026-10-01-runtime-fallback.md):
 *
 * 1. **Detect** ({@link RuntimeFallbackService.reportOutput}): live output or
 *    an in-process run error matched a usage-limit rule. Transient rate limits
 *    are left to the runtime's own retries unless they keep coming.
 * 2. **Confirm** with the runtime's probe (Claude: a one-line print-mode turn);
 *    a probe that answers normally marks the match a false positive.
 * 3. **Mark the runtime exhausted** (account-wide) with its reset time.
 * 4. **Switch** the agent that hit it at its next safe point: handover file,
 *    `runtimeOverride` (the configured runtime is not changed), relaunch, then
 *    re-deliver what waited for it.
 * 5. Other agents on that runtime switch **when they next get work**
 *    ({@link RuntimeFallbackService.beforeDelivery}) or when started
 *    ({@link RuntimeFallbackService.resolveLaunch}); idle ones are not woken.
 * 6. **Switch back** ({@link RuntimeFallbackService.tick}) only after the
 *    runtime's probe answers normally (at the reset time, or on the probe
 *    interval); each agent reverts at its next idle boundary. A runtime that
 *    is out of money/credit (`billing`) has no reset time and is probed at
 *    most every BILLING_PROBE_INTERVAL_MS. A switch-back that fails (the limit
 *    comes back within FAILED_REVERT_WINDOW_MS) doubles the wait before the
 *    next one (REVERT_BACKOFF_BASE_MS up to MAX_REVERT_BACKOFF_MS). A runtime
 *    that came back on a clock rather than a passing probe is first tried by
 *    one agent (the canary); the others follow after CANARY_CONFIRM_MS
 *    without a limit, so a runtime still out costs one relaunch, not one per
 *    agent.
 * 7. **Tell the owner once** per event, and once when it is over.
 * 8. **Prefer the better target.** While the configured runtime is still out,
 *    an agent on a fallback moves (at an idle boundary, or when it is next
 *    started) to the earliest available entry of its chain when that is
 *    earlier than the one it is on — orc on `claude-code@work` goes back to
 *    `claude-code` once the default login has usage, even though its own
 *    runtime (DeepSeek, out of credit) is not back.
 * 9. **Stale marks are cleared** when the reset time passes and a probe
 *    answers, when the owner signs that login in again
 *    ({@link RuntimeFallbackService.onRuntimeLogin} /
 *    {@link RuntimeFallbackService.onAccountLogin}), or when another session
 *    on that target is seen working ({@link RuntimeFallbackService.reportWorking}).
 *
 * A chain entry may be one of the owner's other Claude Code accounts
 * (`claude-code@work`, issue #942): it is a runtime target of its own — out
 * of usage, probed and switched to independently of the default login. An
 * agent on such an account still reports `claude-code` as its runtime
 * ({@link RuntimeFallbackService.overrideFor}); the account comes from
 * {@link RuntimeFallbackService.accountFor}. When that account's login
 * expires the agent moves on along its chain, and the account comes back
 * once the owner signs it in again ({@link RuntimeFallbackService.onAccountLogin}).
 *
 * Antigravity CLI and Codex CLI accounts (`antigravity-cli@b`, `codex-cli@b`)
 * and Crewly Agent profiles (`crewly-agent@b`) work the same way
 * (services/harness/runtime-accounts.ts); their sessions learn their account
 * from {@link RuntimeFallbackService.runtimeAccountFor}.
 *
 * Nothing here throws into its callers: delivery and launch fall back to the
 * configured runtime on any error.
 *
 * @module services/runtime-fallback/runtime-fallback.service
 */

import { brand, brandText } from '../../../../config/brand.js';
import { ORCHESTRATOR_SESSION_NAME, RUNTIME_FALLBACK_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';
import { detectUsageLimit, type UsageLimitMatch } from './usage-limit-rules.js';
import { clearUsageLimit } from './usage-limit-state.js';
import { traceRuntimeBlocked } from '../trace/trace-recorder.js';
import { accountOf, baseRuntimeOf, parseRuntimeTarget, runtimeTarget } from '../harness/claude-accounts.js';
import { isRuntimeAccountTarget } from '../harness/runtime-accounts.js';
import type { LaunchRuntimeDecision, LaunchRuntimeInput, RuntimeFallbackHooks, RuntimeOutputSource } from './effective-runtime.js';
import type { RuntimeFallbackStore } from './runtime-fallback.store.js';
import {
	applySettingsPatch,
	isAntigravityApiTarget,
	runtimeLabel,
	resolveChain,
	runtimeShortLabel,
	type ExhaustedRuntime,
	type OverBudgetLogin,
	type RuntimeAvailability,
	type RuntimeFallbackSettings,
	type RuntimeFallbackState,
	type RuntimeOverride,
} from './runtime-fallback.types.js';

const C = RUNTIME_FALLBACK_CONSTANTS;

/** How often a runtime that is not installed / signed in here is looked at again. */
const LOGIN_RECHECK_MS = 2 * 60_000;

/**
 * Result of a switch-back probe: `available` (it answered normally),
 * `limited` (still out), `unknown` (the probe ran but could not tell — never
 * switches back), `unsupported` (this runtime has no probe; only a parsed
 * reset time can bring it back).
 */
export type ProbeResult = 'available' | 'limited' | 'unknown' | 'unsupported';

/**
 * Wait before switching a runtime back after failed switch-backs:
 * REVERT_BACKOFF_BASE_MS (or the probe interval, when longer) doubled for each
 * failed switch-back after the first, at most MAX_REVERT_BACKOFF_MS.
 *
 * @param failedReverts - Failed switch-backs in a row (at least 1)
 * @param probeIntervalMs - The owner's probe interval
 * @returns Milliseconds
 * @example
 * ```ts
 * revertBackoffMs(1, 15 * 60_000); // 30 minutes
 * revertBackoffMs(3, 15 * 60_000); // 2 hours
 * ```
 */
export function revertBackoffMs(failedReverts: number, probeIntervalMs: number): number {
	const base = Math.max(C.REVERT_BACKOFF_BASE_MS, probeIntervalMs);
	return Math.min(base * 2 ** Math.min(Math.max(failedReverts - 1, 0), 16), Math.max(base, C.MAX_REVERT_BACKOFF_MS));
}

/**
 * A fallback order with the entries of one runtime moved to the front:
 * `claude-code@a, antigravity-cli, antigravity-cli@api` for an
 * `antigravity-cli` agent reads `antigravity-cli, antigravity-cli@api,
 * claude-code@a`. Order within each part is kept.
 *
 * @param chain - Fallback order
 * @param primary - The agent's configured runtime target
 * @returns The reordered chain (a new array)
 */
export function sameRuntimeFirstOrder(chain: readonly string[], primary: string): string[] {
	const base = baseRuntimeOf(primary);
	const same = chain.filter((r) => baseRuntimeOf(r) === base);
	return [...same, ...chain.filter((r) => baseRuntimeOf(r) !== base)];
}

/** What the service needs to know about an agent. */
export interface FallbackAgentInfo {
	sessionName: string;
	/** Name the owner knows ("Ella", "Orc") */
	name: string;
	/** Configured runtime */
	primary: string;
	memberId?: string;
	teamId?: string;
	isOrchestrator: boolean;
}

/** A handover to write when an agent changes runtime. */
export interface HandoverRequest {
	sessionName: string;
	from: string;
	to: string;
	/**
	 * `switch`: `from` ran out; `revert`: back to the configured runtime;
	 * `upgrade`: `to` is earlier in the fallback order and has usage again
	 * (the configured runtime is still out)
	 */
	direction: 'switch' | 'revert' | 'upgrade';
	/** Conversation id on `from`, when known */
	conversationId: string | null;
	/** WorkItem the agent is on */
	workItem: { id: string; title: string } | null;
}

/** Minimal logger. */
export interface FallbackLogger {
	info(message: string, context?: Record<string, unknown>): void;
	warn(message: string, context?: Record<string, unknown>): void;
	debug(message: string, context?: Record<string, unknown>): void;
}

/** Sends the owner a DM. */
export interface FallbackOwnerNotifier {
	sendToOwner(text: string): Promise<unknown>;
}

/** Injectable dependencies. */
export interface RuntimeFallbackDeps {
	store: RuntimeFallbackStore;
	/** Configured agent behind a session (null when unknown) */
	getAgent: (sessionName: string) => Promise<FallbackAgentInfo | null>;
	/** provider/model of a Crewly Agent profile (`crewly-agent@<name>`), or null */
	crewlyAgentProfileModel?: (name: string) => string | null;
	/** Session names of every configured agent (orc included); used to re-evaluate agents on an exhausted runtime */
	listSessions?: () => Promise<string[]>;
	/** Number of agents configured on a runtime (orc included), for the notice */
	countAgentsOnRuntime?: (runtime: string) => Promise<number>;
	/** The session has a live runtime (PTY or in-process) */
	isLive: (sessionName: string) => boolean;
	/** Mid-turn, or a message is being delivered / queued */
	isBusy: (sessionName: string) => Promise<boolean>;
	/** Which runtimes are installed and signed in */
	getAvailability: (settings: RuntimeFallbackSettings) => Promise<RuntimeAvailability[]>;
	/**
	 * Logins that spent the monthly limit the owner set. Throws while the
	 * spending is not known yet (just started): nothing changes then.
	 */
	overBudget?: () => OverBudgetLogin[];
	/** Does the runtime (target: `claude-code@work` probes that account) have usage again? */
	probe: (runtime: string) => Promise<ProbeResult>;
	/**
	 * True when a passing probe says nothing about credit on this target: a Claude
	 * API-key account, whose probe runs in print mode while agents run interactive
	 * sessions — the API bills (and refuses) the two separately.
	 */
	probeMissesBilling?: (runtime: string) => Promise<boolean>;
	/** Write the handover file; returns its path */
	writeHandover: (req: HandoverRequest) => Promise<string | null>;
	/** WorkItem the agent is on */
	getActiveWorkItem: (sessionName: string) => Promise<{ id: string; title: string } | null>;
	/** Stored conversation id of a session */
	conversation: {
		get: (sessionName: string) => string | undefined;
		set: (sessionName: string, id: string) => void;
		clear: (sessionName: string) => void;
	};
	/** Stop the session and start it again (the launch resolves the runtime) */
	relaunch: (agent: FallbackAgentInfo) => Promise<boolean>;
	/** After a relaunch: re-deliver unanswered owner messages */
	redeliver: (sessionName: string) => Promise<void>;
	/** Write out messages queued for the session */
	flushQueued: (sessionName: string) => Promise<void>;
	/** This machine's name */
	machineName: () => string;
	notifier?: () => FallbackOwnerNotifier | null;
	/** Sessions the fallback never touches (smoke tests) */
	isExempt?: (sessionName: string) => boolean;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** Zone for times in owner messages and clock-only reset times */
	timeZone?: string;
	logger?: FallbackLogger;
}

/** An override as the API shows it. */
export interface RuntimeOverrideView extends RuntimeOverride {
	sessionName: string;
	/** "on DeepSeek (Claude limit)" */
	badge: string;
	runtimeLabel: string;
	primaryLabel: string;
}

/** `GET /api/system/runtime-fallback`. */
export interface RuntimeFallbackSnapshot {
	settings: RuntimeFallbackSettings;
	runtimes: Array<RuntimeAvailability & { exhausted: boolean }>;
	exhausted: ExhaustedRuntime[];
	overrides: RuntimeOverrideView[];
}

/** Outcome of a switch attempt. */
export type SwitchOutcome = 'switched' | 'reverted' | 'no_fallback' | 'skipped' | 'failed';

const SILENT: FallbackLogger = { info: () => undefined, warn: () => undefined, debug: () => undefined };

/**
 * "1 agent" / "3 agents".
 *
 * @param n - Count
 * @returns Phrase
 */
function agents(n: number): string {
	return `${n} agent${n === 1 ? '' : 's'}`;
}

/** Runtime fallback coordinator. */
export class RuntimeFallbackService implements RuntimeFallbackHooks {
	private state: RuntimeFallbackState;
	private readonly logger: FallbackLogger;
	private readonly now: () => number;
	private readonly sleep: (ms: number) => Promise<void>;
	/** Sessions being switched (messages for them are queued) */
	private readonly switching = new Set<string>();
	/** See {@link revision}. */
	private changes = 0;
	/** When each agent started waiting for its idle boundary to switch back (epoch ms). */
	private readonly revertWaitingSince = new Map<string, number>();
	/** Agents whose switch-back goes ahead although they look busy. */
	private readonly forceRevert = new Set<string>();
	/** Runtimes whose detection is being confirmed by a probe */
	private readonly confirming = new Map<string, Promise<boolean>>();
	/** A probe said the runtime is fine: ignore matches until then */
	/** Runtimes whose last detection the probe called a false positive: until when, and for which kind of limit. */
	private readonly mutedUntil = new Map<string, { until: number; billing: boolean }>();
	/** Recent transient rate limits per session */
	private readonly transients = new Map<string, number[]>();
	/** Owner notice due time per exhausted runtime */
	private readonly noticeDue = new Map<string, number>();
	/** Kickoff notes waiting for a session's next launch */
	private readonly kickoffNotes = new Map<string, string>();
	/** Last working-evidence look per session (throttle) */
	private readonly workingSeen = new Map<string, number>();
	/** Last switch-back per runtime, to recognise one that failed */
	private readonly recentRecoveries = new Map<string, { at: number; failedReverts: number; notified: boolean }>();
	/**
	 * Runtimes back on a clock, being tried by one agent before the others
	 * follow: the canary's session (null until one is idle) and when it moved.
	 */
	private readonly trials = new Map<string, { canary: string | null; startedAt: number }>();
	private availability: { at: number; list: RuntimeAvailability[] } | null = null;
	private timer: NodeJS.Timeout | null = null;
	private ticking = false;

	/**
	 * @param deps - Dependencies
	 */
	constructor(private readonly deps: RuntimeFallbackDeps) {
		this.logger = deps.logger ?? SILENT;
		this.now = deps.now ?? (() => Date.now());
		this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.state = deps.store.load();
	}

	// ---------------------------------------------------------------- lifecycle

	/** Start the periodic tick (switch-back checks, reverts, notices). */
	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => void this.tick(), C.TICK_MS);
		this.timer.unref?.();
		// Notices that were due before a restart, and a first availability read.
		void this.tick();
	}

	/** Stop the tick. */
	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	// ----------------------------------------------------------------- settings

	/**
	 * Counts changes to the settings, the logins and who runs on what, so a
	 * view built from them knows when it is out of date.
	 *
	 * @returns A number that is different after every change
	 */
	revision(): number {
		return this.changes;
	}

	/** @returns Current settings (copy) */
	getSettings(): RuntimeFallbackSettings {
		return JSON.parse(JSON.stringify(this.state.settings)) as RuntimeFallbackSettings;
	}

	/**
	 * Apply a partial settings update.
	 *
	 * @param patch - Owner's update (validated)
	 * @returns New settings
	 * @throws RuntimeFallbackSettingsError when invalid
	 */
	updateSettings(patch: unknown): RuntimeFallbackSettings {
		this.state.settings = applySettingsPatch(this.state.settings, patch);
		this.availability = null;
		this.save();
		return this.getSettings();
	}

	/** Forget the cached availability (a runtime's Terms consent changed). */
	invalidateAvailability(): void {
		this.availability = null;
		this.changes++;
	}

	// ------------------------------------------------------------------- hooks

	/**
	 * Runtime a session runs on instead of its configured one.
	 *
	 * @param sessionName - Session
	 * @returns Fallback runtime, or null
	 */
	overrideFor(sessionName: string): string | null {
		const target = this.state.overrides[sessionName]?.runtime;
		return target ? baseRuntimeOf(target) : null;
	}

	/**
	 * The owner's other Claude Code account a session runs on.
	 *
	 * @param sessionName - Session
	 * @returns Account name, or null
	 */
	accountFor(sessionName: string): string | null {
		const target = this.state.overrides[sessionName]?.runtime;
		return target && baseRuntimeOf(target) === RUNTIME_TYPES.CLAUDE_CODE ? accountOf(target) : null;
	}

	/**
	 * The full runtime target a session runs on instead of its configured
	 * runtime (`codex-cli@work`), or null.
	 *
	 * @param sessionName - Session
	 * @returns Target, or null
	 */
	targetFor(sessionName: string): string | null {
		return this.state.overrides[sessionName]?.runtime ?? null;
	}

	/**
	 * The owner's other Antigravity / Codex account, or Crewly Agent profile,
	 * a session runs on.
	 *
	 * @param sessionName - Session
	 * @returns `{ runtime, account }`, or null (the runtime's default login, or a Claude Code account)
	 */
	runtimeAccountFor(sessionName: string): { runtime: string; account: string } | null {
		const target = this.state.overrides[sessionName]?.runtime;
		if (!target || !isRuntimeAccountTarget(target)) return null;
		const { runtime, account } = parseRuntimeTarget(target);
		return account ? { runtime, account } : null;
	}

	/**
	 * Whether a session runs Antigravity CLI on the fallback Gemini API key.
	 *
	 * @param sessionName - Session
	 * @returns True while its override is `antigravity-cli@api`
	 */
	antigravityApiKeyFor(sessionName: string): boolean {
		return isAntigravityApiTarget(this.state.overrides[sessionName]?.runtime);
	}

	/**
	 * A session's login expired. When it runs on one of the owner's other
	 * Claude Code accounts, that account is marked signed out (`login`) and
	 * the agent moves on along its chain; the owner is told how to sign it
	 * in again. The default login's expiry is left to the re-login flow.
	 *
	 * @param sessionName - Session
	 * @returns True when handled here
	 */
	reportLoginExpiry(sessionName: string): boolean {
		if (!this.state.settings.enabled || this.isExempt(sessionName)) return false;
		const target = this.state.overrides[sessionName]?.runtime;
		if (!target || !accountOf(target)) return false;
		// The fallback Gemini API key and Crewly Agent profiles have no login to expire.
		if (baseRuntimeOf(target) !== RUNTIME_TYPES.CLAUDE_CODE && !(isRuntimeAccountTarget(target) && baseRuntimeOf(target) !== RUNTIME_TYPES.CREWLY_AGENT)) return false;
		void this.onAccountSignedOut(sessionName, target).catch((err) =>
			this.logger.warn('Runtime fallback failed after an account sign-out', { sessionName, error: err instanceof Error ? err.message : String(err) }),
		);
		return true;
	}

	/**
	 * One of the owner's other Claude Code accounts was signed in: if it was
	 * marked signed out, probe it and bring it back.
	 *
	 * @param account - Account name
	 * @returns Resolves when done; never rejects
	 */
	async onAccountLogin(account: string, runtime: string = RUNTIME_TYPES.CLAUDE_CODE): Promise<void> {
		this.availability = null;
		const target = runtimeTarget(runtime, account);
		try {
			await this.recheckAfterLogin(target);
		} finally {
			// The owner is away: a freshly signed-in account must be usable at once,
			// without a trip to Settings, and agents stuck on an exhausted runtime
			// move to it now rather than on their next message.
			if (this.addToChains(target)) this.logger.info('Added the signed-in account to the fallback order', { runtime: target });
			this.availability = null;
			void this.reevaluateExhausted().catch((err) =>
				this.logger.warn('Re-evaluating agents after an account sign-in failed', { runtime: target, error: err instanceof Error ? err.message : String(err) }),
			);
		}
	}

	/**
	 * Insert a target right after the last entry of its runtime
	 * (`claude-code` / `claude-code@*` for a Claude Code account) of the global
	 * chain (first when there is none for Claude Code, last for any other
	 * runtime), and of every member chain that already holds an entry of
	 * that runtime. Saves when changed.
	 *
	 * @param target - `<runtime>@<account>`
	 * @returns True when a chain changed
	 */
	addToChains(target: string): boolean {
		const base = baseRuntimeOf(target);
		const insert = (chain: string[]): string[] => {
			if (chain.includes(target)) return chain;
			let at = base === RUNTIME_TYPES.CLAUDE_CODE ? -1 : chain.length - 1;
			chain.forEach((r, i) => {
				if (baseRuntimeOf(r) === base) at = i;
			});
			const next = [...chain];
			next.splice(at + 1, 0, target);
			return next;
		};
		const settings = this.state.settings;
		let changed = false;
		const chain = insert(settings.chain);
		if (chain !== settings.chain) {
			settings.chain = chain;
			changed = true;
		}
		for (const [memberId, own] of Object.entries(settings.memberChains)) {
			if (!own.some((r) => baseRuntimeOf(r) === base)) continue;
			const next = insert(own);
			if (next !== own) {
				settings.memberChains[memberId] = next;
				changed = true;
			}
		}
		const runtimeOwn = settings.runtimeChains?.[base];
		if (runtimeOwn && !runtimeOwn.includes(target)) {
			settings.runtimeChains[base] = [...runtimeOwn, target];
			changed = true;
		}
		if (changed) this.save();
		return changed;
	}

	/**
	 * Switch every agent whose current runtime is out of usage (or signed out)
	 * to the next available runtime of its chain, at its safe point.
	 */
	private async reevaluateExhausted(): Promise<void> {
		if (!this.state.settings.enabled || !this.deps.listSessions) return;
		for (const sessionName of await this.deps.listSessions()) {
			if (this.isExempt(sessionName)) continue;
			const agent = await this.deps.getAgent(sessionName).catch(() => null);
			if (!agent) continue;
			const current = this.state.overrides[sessionName]?.runtime ?? agent.primary;
			if (!this.state.exhausted[current]) continue;
			if (!this.deps.isLive(sessionName)) continue;
			await this.switchSession(sessionName, { waitForSafePoint: true, flushAfter: false });
		}
	}

	/**
	 * The owner signed a harness's default login in again (the re-login flow
	 * finished for it). A mark on that runtime — signed out, or out of usage:
	 * the new login may be another account, or the same one with usage bought
	 * — is probed now instead of at its reset time, and cleared when the
	 * probe answers.
	 *
	 * @param runtime - Runtime id (`claude-code`, `codex-cli`, …; the harness id)
	 * @returns Resolves when done; never rejects
	 *
	 * @example
	 * ```ts
	 * relogin.setHarnessLoginHandler((harnessId) => service.onRuntimeLogin(harnessId));
	 * ```
	 */
	async onRuntimeLogin(runtime: string): Promise<void> {
		this.availability = null;
		try {
			await this.recheckAfterLogin(runtime);
		} catch (err) {
			this.logger.warn('Re-checking a runtime after a sign-in failed', { runtime, error: err instanceof Error ? err.message : String(err) });
		}
	}

	/**
	 * The vendor's own program just said a marked login works (an on-demand
	 * limit check): end the mark now instead of waiting for its reset time. A
	 * monthly limit of the owner's and an unpaid bill are never ended this way.
	 *
	 * @param target - Runtime target
	 * @returns True when a mark was ended
	 */
	async provenBack(target: string): Promise<boolean> {
		const entry = this.state.exhausted[target];
		if (!entry || entry.kind === 'budget' || entry.kind === 'billing') return false;
		this.logger.info('A limit check shows the login works — clearing its mark', { runtime: target, kind: entry.kind ?? 'usage_limit' });
		this.availability = null;
		await this.recover(target);
		return true;
	}

	/**
	 * The owner asked to check a marked login now (they topped a key up, or
	 * signed in somewhere Crewly did not see): probe it, whatever its reset
	 * time says, and bring it back when it answers.
	 *
	 * @param target - Runtime target
	 * @returns True when its mark was ended
	 */
	async recheckNow(target: string): Promise<boolean> {
		if (!this.state.exhausted[target]) return false;
		this.availability = null;
		await this.recheckAfterLogin(target);
		const back = !this.state.exhausted[target];
		if (!back) this.save();
		return back;
	}

	/**
	 * A login of a runtime target was signed in again: if it is marked (signed
	 * out or out of usage), probe it and bring it back when it answers.
	 *
	 * @param target - Runtime target (`claude-code`, `claude-code@<account>`)
	 */
	private async recheckAfterLogin(target: string): Promise<void> {
		const entry = this.state.exhausted[target];
		if (!entry || entry.kind === 'budget') return;
		const result = await this.deps.probe(target).catch((): ProbeResult => 'unknown');
		entry.lastProbeAt = new Date(this.now()).toISOString();
		if (result === 'available') {
			this.logger.info('Signed in again and the probe answers — clearing the out-of-usage mark', { runtime: target, kind: entry.kind ?? 'usage_limit' });
			await this.recover(target);
			return;
		}
		if (result === 'unsupported' && entry.kind === 'login') {
			// No usage probe for this runtime (Antigravity, Codex): the sign-in itself ends a sign-out mark.
			this.logger.info('Signed in again — clearing the signed-out mark', { runtime: target });
			await this.recover(target);
			return;
		}
		if (result === 'limited' && entry.kind === 'login') {
			// Signed in again, but that account is out of usage too.
			entry.kind = 'usage_limit';
			entry.ruleId = 'probe_limited';
		}
		this.save();
	}

	/**
	 * A session's model just answered with a tool call (Claude Code
	 * PreToolUse hook). A model cannot do that while its account is out of
	 * usage, so a mark on the target the session runs on is stale: it is
	 * cleared (agents moved off it come back at their idle boundary). Marks
	 * newer than WORKING_EVIDENCE_GRACE_MS are kept (a turn already streaming
	 * when the limit hit proves nothing). Looked at most once a minute per
	 * session, and only while a Claude Code target is marked.
	 *
	 * @param sessionName - Session the hook came from
	 */
	reportWorking(sessionName: string): void {
		if (!this.state.settings.enabled || this.isExempt(sessionName)) return;
		if (
			!Object.keys(this.state.exhausted).some((r) => {
				const base = baseRuntimeOf(r);
				return base === RUNTIME_TYPES.CLAUDE_CODE || base === RUNTIME_TYPES.ANTIGRAVITY_CLI;
			})
		) {
			return;
		}
		if (this.switching.has(sessionName)) return;
		const now = this.now();
		if (now - (this.workingSeen.get(sessionName) ?? Number.NEGATIVE_INFINITY) < C.WORKING_EVIDENCE_THROTTLE_MS) return;
		this.workingSeen.set(sessionName, now);
		void this.onWorking(sessionName).catch((err) =>
			this.logger.warn('Runtime fallback could not use a working signal', { sessionName, error: err instanceof Error ? err.message : String(err) }),
		);
	}

	/**
	 * Clear the mark on the target a working session runs on.
	 *
	 * @param sessionName - Session
	 */
	private async onWorking(sessionName: string): Promise<void> {
		const target = this.state.overrides[sessionName]?.runtime ?? (await this.deps.getAgent(sessionName).catch(() => null))?.primary;
		const base = target ? baseRuntimeOf(target) : null;
		if (!target || (base !== RUNTIME_TYPES.CLAUDE_CODE && base !== RUNTIME_TYPES.ANTIGRAVITY_CLI)) return;
		const entry = this.state.exhausted[target];
		if (!entry || entry.kind === 'login' || entry.kind === 'budget') return;
		if (this.now() - Date.parse(entry.since) < C.WORKING_EVIDENCE_GRACE_MS) return;
		this.logger.info('A session is working on a runtime marked out of usage — clearing the mark', { runtime: target, sessionName, since: entry.since });
		await this.recover(target);
	}

	/**
	 * Take the note for a session's next kickoff.
	 *
	 * @param sessionName - Session
	 * @returns Note (once) or null
	 */
	takeKickoffNote(sessionName: string): string | null {
		const note = this.kickoffNotes.get(sessionName) ?? null;
		this.kickoffNotes.delete(sessionName);
		return note;
	}

	/**
	 * Runtime output / error of a session. A usage limit starts the fallback
	 * (asynchronously); everything else is ignored.
	 *
	 * @param sessionName - Session
	 * @param runtime - Runtime it runs on
	 * @param text - Output (never logged)
	 * @param source - `output` (live chunk), `screen` (sweep, ignored: old scrollback) or `error`
	 * @returns True when a usage limit was recognised
	 */
	reportOutput(sessionName: string, runtime: string, text: string, source: RuntimeOutputSource): boolean {
		if (!this.state.settings.enabled || source === 'screen' || this.isExempt(sessionName)) return false;
		// On another Claude Code account the account is what ran out, not the default login.
		const target = this.targetOf(sessionName, runtime);
		let match = detectUsageLimit(text, runtime, this.now(), this.deps.timeZone);
		if (!match) return false;
		// A false positive mutes only its own kind: "out of credit" on an API-key
		// account is not the usage-limit text an earlier probe dismissed (a resumed
		// conversation re-renders the old account's limit notice). A billing hit is
		// never muted by a probe.
		const muted = this.mutedUntil.get(target);
		if (muted && muted.until > this.now() && match.kind !== 'billing' && !muted.billing) {
			// The re-login monitor may already have blocked the session for this hit;
			// nothing will switch it, so lift the block rather than leave it stuck.
			if (match.kind !== 'transient') clearUsageLimit(sessionName);
			return false;
		}
		if (match.kind === 'transient') {
			match = this.escalateTransient(sessionName, match);
			if (!match) return false;
		}
		void this.onUsageLimit(sessionName, target, match).catch((err) =>
			this.logger.warn('Runtime fallback failed', { sessionName, runtime, error: err instanceof Error ? err.message : String(err) }),
		);
		return true;
	}

	/**
	 * Gate before a message is written into a session.
	 *
	 * @param sessionName - Session
	 * @param runtime - Runtime the caller resolved
	 * @returns `queue` while a switch runs, when the session's runtime is out of usage and a fallback exists, or when its login spent the owner's monthly limit
	 */
	beforeDelivery(sessionName: string, runtime: string): 'deliver' | 'queue' {
		if (this.isExempt(sessionName)) return 'deliver';
		const current = this.state.overrides[sessionName]?.runtime ?? runtime;
		if (this.state.exhausted[current]?.kind === 'budget') {
			// The owner's limit holds even when there is nowhere to go: the message waits, it is not spent.
			const canMove = this.state.settings.enabled && (sessionName !== ORCHESTRATOR_SESSION_NAME || this.state.settings.orcFollows) && this.hasCandidateSync(current);
			if (canMove && !this.switching.has(sessionName)) void this.switchSession(sessionName, { waitForSafePoint: true, flushAfter: false });
			return 'queue';
		}
		if (!this.state.settings.enabled) return 'deliver';
		if (this.switching.has(sessionName)) return 'queue';
		if (!this.state.exhausted[current]) return 'deliver';
		if (sessionName === ORCHESTRATOR_SESSION_NAME && !this.state.settings.orcFollows) return 'deliver';
		if (!this.hasCandidateSync(current)) return 'deliver';
		this.logger.info('Message for an agent whose runtime is out of usage — switching it first', { sessionName, runtime: current });
		void this.switchSession(sessionName, { waitForSafePoint: true, flushAfter: true });
		return 'queue';
	}

	/**
	 * Runtime to launch a session on.
	 *
	 * @param input - Session, configured runtime
	 * @returns The decision
	 */
	async resolveLaunch(input: LaunchRuntimeInput): Promise<LaunchRuntimeDecision> {
		const configured = { runtime: input.configured, overridden: false };
		if (!this.state.settings.enabled || this.isExempt(input.sessionName)) return configured;
		const existing = this.state.overrides[input.sessionName];
		if (existing) {
			if (existing.primary !== input.configured) {
				// The owner changed the member's runtime: the override is stale.
				delete this.state.overrides[input.sessionName];
				this.save();
			} else if (existing.reason === 'priority' && !this.state.exhausted[existing.primary]) {
				// On a login the owner's order puts first: start on the best one now.
				return this.launchByPriority(input, existing);
			} else if (!this.state.exhausted[existing.primary] && this.trials.has(existing.primary)) {
				// Its runtime is being tried by one agent first: stay on the fallback until it works.
				return this.decision(existing.runtime);
			} else if (existing.revertPending && !this.state.exhausted[existing.primary]) {
				// A stopped agent being started after its runtime came back.
				await this.finishRevertOffline(input.sessionName, existing);
				return configured;
			} else if (!this.state.exhausted[existing.primary]) {
				// Its runtime is back but not yet marked for revert: the next tick reverts it.
				return this.decision(existing.runtime);
			} else {
				// Starting anyway: on the best target of its chain, not on one that ran
				// out meanwhile or below one that came back.
				const agent = await this.launchAgent(input);
				const better = await this.betterTarget(agent, existing.runtime, true);
				if (better) {
					await this.recordSwitch(agent, existing.runtime, better, null, this.state.exhausted[existing.runtime] ? 'switch' : 'upgrade');
					this.logger.info('Starting an agent on a better fallback runtime', { sessionName: input.sessionName, from: existing.runtime, runtime: better });
					return this.decision(better);
				}
				return this.decision(existing.runtime);
			}
		}
		if (!this.state.exhausted[input.configured]) {
			// Not out of usage, but maybe not installed / signed in on this machine
			// (a team moved here): run the agent on its fallback until it is.
			if (input.isOrchestrator && !this.state.settings.orcFollows) return configured;
			if (!(await this.markUnavailableHere(input.configured))) {
				// The owner's order is a priority: a login of the agent's own runtime
				// that the order puts before its configured one is where it starts.
				const starting = await this.launchAgent(input);
				const preferred = await this.preferredTarget(starting);
				if (!preferred) return configured;
				await this.recordSwitch(starting, input.configured, preferred, null, 'priority');
				this.logger.info('Starting an agent on the first login of its order', { sessionName: input.sessionName, primary: input.configured, runtime: preferred });
				return this.decision(preferred);
			}
		}
		if (input.isOrchestrator && !this.state.settings.orcFollows) return configured;

		const agent = await this.launchAgent(input);
		const target = await this.pickFallback(agent, input.configured);
		if (!target) {
			this.markNoFallback(input.configured);
			return configured;
		}
		await this.recordSwitch(agent, input.configured, target);
		this.logger.info('Starting an agent on its fallback runtime (its runtime is out of usage)', {
			sessionName: input.sessionName,
			primary: input.configured,
			runtime: target,
		});
		return this.decision(target);
	}

	/**
	 * Start an agent that runs on a login the order puts first
	 * (`priority`), while its configured runtime is fine: on the best such
	 * login now, or on its configured runtime when none is available.
	 *
	 * @param input - Launch input
	 * @param existing - Its `priority` override
	 * @returns The decision
	 */
	private async launchByPriority(input: LaunchRuntimeInput, existing: RuntimeOverride): Promise<LaunchRuntimeDecision> {
		const agent = await this.launchAgent(input);
		const preferred = await this.preferredTarget(agent);
		if (preferred === existing.runtime) return this.decision(existing.runtime);
		await this.recordSwitch(agent, existing.runtime, preferred ?? agent.primary, null, 'priority');
		this.logger.info('Starting an agent on the best login of its order', { sessionName: input.sessionName, from: existing.runtime, runtime: preferred ?? agent.primary });
		return preferred ? this.decision(preferred) : { runtime: input.configured, overridden: false };
	}

	/**
	 * The agent behind a launch (from the launch input when it is not known).
	 *
	 * @param input - Launch input
	 * @returns Agent
	 */
	private async launchAgent(input: LaunchRuntimeInput): Promise<FallbackAgentInfo> {
		return (
			(await this.deps.getAgent(input.sessionName).catch(() => null)) ?? {
				sessionName: input.sessionName,
				name: input.sessionName,
				primary: input.configured,
				memberId: input.memberId,
				teamId: input.teamId,
				isOrchestrator: input.isOrchestrator,
			}
		);
	}

	/**
	 * The configured runtime of a launching agent is not installed / not signed
	 * in on this machine: record it like a signed-out account so the agent starts
	 * on its fallback chain now and switches back once the runtime is available.
	 *
	 * @param runtime - Configured runtime
	 * @returns True when the runtime is now marked unavailable
	 */
	private async markUnavailableHere(runtime: string): Promise<boolean> {
		if (accountOf(runtime)) return false;
		const entry = (await this.getAvailability()).find((a) => a.runtime === runtime);
		if (!entry || entry.selectable || !entry.loginProblem) return false;
		this.state.exhausted[runtime] = {
			runtime,
			since: new Date(this.now()).toISOString(),
			kind: 'login',
			ruleId: entry.reason === 'Not installed' ? 'not_installed' : 'not_signed_in',
			switched: [],
			switchedTo: [],
			notified: false,
		};
		this.save();
		this.logger.info('Runtime is not available on this machine — its agents start on their fallback chain', { runtime, reason: entry.reason });
		return true;
	}

	// --------------------------------------------------------------- detection

	/**
	 * The runtime target a session's output belongs to: the account it runs
	 * on when its override is a Claude Code account of that runtime.
	 *
	 * @param sessionName - Session
	 * @param runtime - Runtime the caller resolved (no account)
	 * @returns Target
	 */
	private targetOf(sessionName: string, runtime: string): string {
		const override = this.state.overrides[sessionName]?.runtime;
		return override && baseRuntimeOf(override) === runtime ? override : runtime;
	}

	/**
	 * A session on one of the owner's other Claude Code accounts lost its
	 * login: mark the account signed out and move the agent on.
	 *
	 * @param sessionName - Session
	 * @param target - `claude-code@<account>`
	 */
	private async onAccountSignedOut(sessionName: string, target: string): Promise<void> {
		const known = this.state.exhausted[target];
		if (!known) {
			this.state.exhausted[target] = {
				runtime: target,
				since: new Date(this.now()).toISOString(),
				kind: 'login',
				ruleId: 'login_expired',
				switched: [],
				switchedTo: [],
				notified: false,
			};
			this.availability = null;
			this.save();
			this.logger.info('Account is signed out — its agents move on along their chain', { runtime: target });
		} else if (known.kind !== 'login') {
			known.kind = 'login';
			known.ruleId = 'login_expired';
			delete known.until;
			this.save();
		}
		traceRuntimeBlocked(sessionName, 'login', target);
		await this.switchSession(sessionName, { waitForSafePoint: false, flushAfter: false });
	}

	/**
	 * Count a transient rate limit; escalate when they keep coming.
	 *
	 * @param sessionName - Session
	 * @param match - Transient match
	 * @returns A usage-limit match when escalated, else null
	 */
	private escalateTransient(sessionName: string, match: UsageLimitMatch): UsageLimitMatch | null {
		const now = this.now();
		const recent = (this.transients.get(sessionName) ?? []).filter((t) => now - t < C.TRANSIENT_WINDOW_MS);
		recent.push(now);
		this.transients.set(sessionName, recent);
		if (recent.length < C.TRANSIENT_ESCALATE_COUNT) {
			this.logger.debug('Transient rate limit — the runtime retries it', { sessionName, rule: match.ruleId, count: recent.length });
			return null;
		}
		this.transients.delete(sessionName);
		return { ...match, kind: 'usage_limit', ruleId: `${match.ruleId}+repeated`, resetAt: now + C.TRANSIENT_ESCALATED_HORIZON_MS };
	}

	/**
	 * A usage limit was seen in a session.
	 *
	 * @param sessionName - Session
	 * @param runtime - Runtime that is out of usage
	 * @param match - The match
	 */
	private async onUsageLimit(sessionName: string, runtime: string, match: UsageLimitMatch): Promise<void> {
		const known = this.state.exhausted[runtime];
		const billing = match.kind === 'billing';
		if (known) {
			if (known.kind === 'budget') {
				// Already closed for the month; what the vendor says about it changes nothing until then.
			} else if (billing && known.kind !== 'billing') {
				// Out of credit trumps a window limit: no reset time to wait for.
				known.kind = 'billing';
				known.ruleId = match.ruleId;
				delete known.until;
				this.save();
			} else if (!billing && known.kind !== 'billing' && match.resetAt && known.until !== new Date(match.resetAt).toISOString()) {
				known.until = new Date(match.resetAt).toISOString();
				this.save();
			}
		} else {
			// Out of credit is not muted by a probe: a haiku call can pass while the account the
			// agents use is empty, and the strict rule only matches the CLI's own notice.
			const confirmed = billing ? true : await this.confirm(runtime, false);
			if (!confirmed) {
				// The probe answered normally: the session is not out of usage either.
				clearUsageLimit(sessionName);
				return;
			}
			if (!this.state.exhausted[runtime]) {
				// The limit came straight back after a switch-back: back off the
				// next probe, and do not tell the owner a second time.
				const recent = this.recentRecoveries.get(runtime);
				const failedRevert = recent !== undefined && this.now() - recent.at < C.FAILED_REVERT_WINDOW_MS;
				this.recentRecoveries.delete(runtime);
				const failedReverts = failedRevert ? recent.failedReverts + 1 : 0;
				const trial = this.trials.get(runtime);
				if (trial) {
					// The canary (or an agent already on it) hit the limit: nobody else moves.
					this.trials.delete(runtime);
					this.logger.info('Runtime is still out — the others stay on their fallback', { runtime, canary: trial.canary });
				}
				this.state.exhausted[runtime] = {
					runtime,
					since: new Date(this.now()).toISOString(),
					...(match.resetAt && !billing ? { until: new Date(match.resetAt).toISOString() } : {}),
					kind: billing ? 'billing' : 'usage_limit',
					...(failedReverts > 0 ? { failedReverts } : {}),
					ruleId: match.ruleId,
					switched: [],
					switchedTo: [],
					notified: failedRevert ? recent.notified : false,
				};
				this.save();
				this.logger.info(billing ? 'Runtime is out of credit (no timed retry; probed until it is topped up)' : 'Runtime is out of usage', {
					runtime,
					rule: match.ruleId,
					until: this.state.exhausted[runtime].until ?? null,
					...(failedReverts > 0 ? { failedReverts } : {}),
				});
			}
		}
		const until = this.state.exhausted[runtime]?.until;
		traceRuntimeBlocked(sessionName, billing ? 'billing' : 'usage_limit', runtime, `${match.ruleId}${until ? `, until ${until}` : ''}`);
		await this.switchSession(sessionName, { waitForSafePoint: true, flushAfter: false });
	}

	/**
	 * Confirm a detection with the runtime's probe (one probe per runtime at a time).
	 *
	 * @param runtime - Runtime
	 * @param billing - Whether the detection was "out of credit" (the mute covers only that kind)
	 * @returns False when the probe shows the runtime works (a false positive)
	 */
	private confirm(runtime: string, billing: boolean): Promise<boolean> {
		const running = this.confirming.get(runtime);
		if (running) return running;
		const run = (async () => {
			// The agent's own session was refused for credit, and this probe cannot contradict that.
			if (billing && (await this.probeMissesBilling(runtime))) return true;
			const result = await this.deps.probe(runtime).catch((): ProbeResult => 'unknown');
			if (result === 'available') {
				this.mutedUntil.set(runtime, { until: this.now() + C.FALSE_POSITIVE_MUTE_MS, billing });
				this.logger.info('Usage-limit text seen but the runtime answers normally — ignoring it', { runtime });
				return false;
			}
			return true;
		})();
		this.confirming.set(runtime, run);
		void run.finally(() => this.confirming.delete(runtime));
		return run;
	}

	/**
	 * Whether a passing probe says nothing about credit on a runtime target.
	 *
	 * @param runtime - Runtime target
	 * @returns True for a target whose probe is billed apart from its agents' sessions
	 */
	private async probeMissesBilling(runtime: string): Promise<boolean> {
		if (!this.deps.probeMissesBilling) return false;
		return this.deps.probeMissesBilling(runtime).catch(() => false);
	}

	// ------------------------------------------------------------------ switch

	/**
	 * Move a session to the next runtime of its chain (or back to its primary).
	 *
	 * @param sessionName - Session
	 * @param opts - Wait for its safe point first; flush queued messages when nothing switched
	 * @returns What happened
	 */
	async switchSession(sessionName: string, opts: { waitForSafePoint: boolean; flushAfter: boolean }): Promise<SwitchOutcome> {
		if (this.switching.has(sessionName)) return 'skipped';
		this.switching.add(sessionName);
		let outcome: SwitchOutcome = 'skipped';
		try {
			outcome = await this.doSwitch(sessionName, opts.waitForSafePoint);
			return outcome;
		} catch (err) {
			this.logger.warn('Runtime switch failed', { sessionName, error: err instanceof Error ? err.message : String(err) });
			outcome = 'failed';
			return outcome;
		} finally {
			this.switching.delete(sessionName);
			// On another runtime now (or back on one that has usage again): the
			// session's own usage-limit state no longer holds.
			if (outcome === 'switched' || outcome === 'reverted') clearUsageLimit(sessionName);
			await this.afterSwitch(sessionName, outcome, opts.flushAfter);
		}
	}

	/**
	 * After a switch, once messages are no longer held back: re-deliver what
	 * waited for the agent and write out its queue. Messages the gate queued
	 * must not wait for an event that will not come, also when nothing switched.
	 *
	 * @param sessionName - Session
	 * @param outcome - How the switch went
	 * @param flushAlways - Flush the queue even when nothing switched
	 */
	private async afterSwitch(sessionName: string, outcome: SwitchOutcome, flushAlways: boolean): Promise<void> {
		const moved = outcome === 'switched' || outcome === 'reverted';
		if (moved) await this.deps.redeliver(sessionName).catch(() => undefined);
		if (moved || flushAlways) await this.deps.flushQueued(sessionName).catch(() => undefined);
	}

	private async doSwitch(sessionName: string, waitForSafePoint: boolean): Promise<SwitchOutcome> {
		const agent = await this.deps.getAgent(sessionName);
		if (!agent) return 'skipped';
		if (agent.isOrchestrator && !this.state.settings.orcFollows) return 'skipped';
		const current = this.state.overrides[sessionName]?.runtime ?? agent.primary;
		if (!this.state.exhausted[current]) return 'skipped';
		if (waitForSafePoint) await this.waitForSafePoint(sessionName);

		const target = await this.pickFallback(agent, current);
		if (!target) {
			this.markNoFallback(current);
			this.logger.warn('No fallback runtime available — the agent waits for its runtime to reset', { sessionName, runtime: current });
			return 'no_fallback';
		}
		const handover = await this.deps
			.writeHandover({
				sessionName,
				from: current,
				to: target,
				direction: 'switch',
				conversationId: this.deps.conversation.get(sessionName) ?? null,
				workItem: await this.deps.getActiveWorkItem(sessionName).catch(() => null),
			})
			.catch(() => null);
		await this.recordSwitch(agent, current, target, handover);
		this.logger.info('Switching agent to its fallback runtime', { sessionName, from: current, to: target, handover });
		const ok = await this.deps.relaunch(agent).catch(() => false);
		if (!ok) {
			this.logger.warn('Relaunch on the fallback runtime failed (the override stays; the next start uses it)', { sessionName, runtime: target });
			return 'failed';
		}
		return 'switched';
	}

	/**
	 * Record an override (or clear it when the target is the primary) and
	 * prepare the kickoff note.
	 *
	 * @param agent - Agent
	 * @param from - Runtime it leaves (out of usage)
	 * @param target - Runtime it goes to
	 * @param handover - Handover file, when written
	 * @param direction - `switch` (`from` ran out), `upgrade` (`target` ranks higher in the chain while the
	 *   configured runtime is out) or `priority` (the configured runtime is fine; the owner's order decides)
	 */
	private async recordSwitch(
		agent: FallbackAgentInfo,
		from: string,
		target: string,
		handover: string | null = null,
		direction: 'switch' | 'upgrade' | 'priority' = 'switch',
	): Promise<void> {
		const sessionName = agent.sessionName;
		const existing = this.state.overrides[sessionName];
		const exhausted = this.state.exhausted[from];
		const currentId = this.deps.conversation.get(sessionName);
		// The primary's conversation is kept for the switch back. Between two
		// Claude Code targets (the default login and another account) the
		// conversation itself travels: its transcript is copied into the target
		// account's config dir and resumed there (crewly#1344). Any other hop
		// starts fresh with the handover.
		const primarySessionId = existing?.primarySessionId ?? (from === agent.primary ? currentId : undefined);
		// The conversation stays with the runtime (and Claude account) that made
		// it: the target starts fresh with the hand-over file.
		this.deps.conversation.clear(sessionName);
		if (target === agent.primary) {
			delete this.state.overrides[sessionName];
			if (primarySessionId) this.deps.conversation.set(sessionName, primarySessionId);
		} else {
			this.state.overrides[sessionName] = {
				runtime: target,
				primary: agent.primary,
				// A login the order puts before the configured one, while that one is fine, is no fallback.
				reason: !this.state.exhausted[agent.primary] && this.ranksBeforePrimary(agent, target) ? 'priority' : 'usage_limit',
				since: existing?.since ?? new Date(this.now()).toISOString(),
				...(this.state.exhausted[agent.primary]?.until ? { until: this.state.exhausted[agent.primary].until } : {}),
				...(primarySessionId ? { primarySessionId } : {}),
			};
		}
		if (exhausted) {
			if (!exhausted.switched.includes(sessionName)) exhausted.switched.push(sessionName);
			if (!exhausted.switchedTo.includes(target)) exhausted.switchedTo.push(target);
		}
		this.save();
		const workItem = await this.deps.getActiveWorkItem(sessionName).catch(() => null);
		this.kickoffNotes.set(
			sessionName,
			direction === 'priority'
				? this.priorityNote(from, target, handover, workItem)
				: direction === 'upgrade'
					? this.upgradeNote(agent.primary, from, target, handover, workItem)
					: this.switchNote(from, target, exhausted?.until, handover, workItem),
		);
		if (direction !== 'priority') this.scheduleNotice(from);
	}

	/**
	 * Wait until the agent is not mid-turn (bounded: a usage limit ends the turn anyway).
	 *
	 * @param sessionName - Session
	 */
	private async waitForSafePoint(sessionName: string): Promise<void> {
		const deadline = this.now() + C.SAFE_POINT_MAX_WAIT_MS;
		while (this.now() < deadline) {
			const busy = await this.deps.isBusy(sessionName).catch(() => false);
			if (!busy) return;
			await this.sleep(C.SAFE_POINT_POLL_MS);
		}
	}

	/**
	 * First runtime of the agent's chain that is not `current`, not out of
	 * usage, and installed + signed in.
	 *
	 * @param agent - Agent
	 * @param current - Runtime it is on (out of usage)
	 * @returns Runtime, or null
	 */
	private async pickFallback(agent: FallbackAgentInfo, current: string): Promise<string | null> {
		const available = await this.getAvailability();
		const selectable = new Set(available.filter((a) => a.selectable).map((a) => a.runtime));
		for (const runtime of this.chainFor(agent)) {
			if (runtime === current || this.state.exhausted[runtime]) continue;
			if (selectable.has(runtime)) return runtime;
		}
		return null;
	}

	/**
	 * The agent's chain: its own order, or its runtime's order and then the
	 * default order ({@link resolveChain}). Logins Crewly knows of (cached
	 * availability) that a runtime's order leaves out follow that order.
	 *
	 * @param agent - Agent
	 * @returns Chain
	 */
	private chainFor(agent: Pick<FallbackAgentInfo, 'memberId' | 'primary'>): string[] {
		const known = this.availability?.list.map((a) => a.runtime) ?? [];
		return resolveChain(this.state.settings, agent, known);
	}

	/**
	 * Every target any order names (default, per-runtime, per-agent).
	 *
	 * @returns Targets (may repeat)
	 */
	private allChainTargets(): string[] {
		const { chain, memberChains, runtimeChains } = this.state.settings;
		return [...chain, ...Object.values(memberChains).flat(), ...Object.values(runtimeChains ?? {}).flat()];
	}

	/**
	 * Whether the agent's order puts `target` before its configured runtime,
	 * as another login of that same runtime. Only such a login is taken by
	 * priority: an agent never leaves the runtime the owner gave it while
	 * that runtime works.
	 *
	 * @param agent - Member id and configured runtime
	 * @param target - Runtime target
	 * @returns True when `target` is preferred over the configured runtime
	 */
	private ranksBeforePrimary(agent: Pick<FallbackAgentInfo, 'memberId' | 'primary'>, target: string): boolean {
		if (target === agent.primary || baseRuntimeOf(target) !== baseRuntimeOf(agent.primary)) return false;
		const chain = this.chainFor(agent);
		const at = chain.indexOf(target);
		const primaryAt = chain.indexOf(agent.primary);
		return at >= 0 && primaryAt >= 0 && at < primaryAt;
	}

	/**
	 * The login an agent whose configured runtime is fine should run on by the
	 * owner's order: the first login of its own runtime that the order puts
	 * before its configured one and that is installed, signed in and not out
	 * of usage.
	 *
	 * @param agent - Agent
	 * @returns Target, or null when its configured runtime is where it belongs
	 */
	private async preferredTarget(agent: Pick<FallbackAgentInfo, 'memberId' | 'primary'>): Promise<string | null> {
		const available = await this.getAvailability();
		const candidates = this.chainFor(agent).filter((r) => this.ranksBeforePrimary(agent, r) && !this.state.exhausted[r]);
		if (candidates.length === 0) return null;
		const selectable = new Set(available.filter((a) => a.selectable).map((a) => a.runtime));
		return candidates.find((r) => selectable.has(r)) ?? null;
	}

	/**
	 * Where an agent whose configured runtime is out should be instead of
	 * `current`: the earliest available entry of its chain (never its
	 * configured runtime, never one marked out of usage), when that ranks
	 * before `current` — or, with `orAnyWhenCurrentOut`, any available entry
	 * when `current` itself is marked out.
	 *
	 * @param agent - Agent (its configured runtime is out)
	 * @param current - Runtime target it is on
	 * @param orAnyWhenCurrentOut - Also move off a `current` that ran out to a lower-ranked entry
	 * @returns Better target, or null to stay
	 */
	private async betterTarget(agent: FallbackAgentInfo, current: string, orAnyWhenCurrentOut: boolean): Promise<string | null> {
		const best = await this.pickFallback(agent, agent.primary);
		if (!best || best === current) return null;
		const chain = this.chainFor(agent);
		const rank = (r: string): number => {
			const i = chain.indexOf(r);
			return i < 0 ? Number.POSITIVE_INFINITY : i;
		};
		if (rank(best) < rank(current)) return best;
		if (orAnyWhenCurrentOut && this.state.exhausted[current]) return best;
		return null;
	}

	/**
	 * Whether some runtime could take over (synchronous; uses the cached
	 * availability, optimistic when nothing is cached yet).
	 *
	 * @param current - Runtime out of usage
	 * @returns True when a candidate exists
	 */
	private hasCandidateSync(current: string): boolean {
		const all = this.allChainTargets().filter((r) => r !== current && !this.state.exhausted[r]);
		if (!this.availability) return all.length > 0;
		const selectable = new Set(this.availability.list.filter((a) => a.selectable).map((a) => a.runtime));
		return all.some((r) => selectable.has(r));
	}

	/**
	 * Availability, cached for 5 minutes.
	 *
	 * @param force - Ignore the cache
	 * @returns List
	 */
	async getAvailability(force = false): Promise<RuntimeAvailability[]> {
		const ttl = 5 * 60_000;
		if (!force && this.availability && this.now() - this.availability.at < ttl) return this.availability.list;
		try {
			const list = await this.deps.getAvailability(this.state.settings);
			this.availability = { at: this.now(), list };
			return list;
		} catch (err) {
			this.logger.warn('Could not read runtime availability', { error: err instanceof Error ? err.message : String(err) });
			return this.availability?.list ?? [];
		}
	}

	private markNoFallback(runtime: string): void {
		const exhausted = this.state.exhausted[runtime];
		if (!exhausted || exhausted.noFallback) return;
		exhausted.noFallback = true;
		this.save();
		this.scheduleNotice(runtime);
	}

	// ------------------------------------------------------------- switch back

	/**
	 * Periodic work: owner notices, switch-back checks, idle-boundary reverts.
	 */
	async tick(): Promise<void> {
		if (this.ticking) return;
		this.ticking = true;
		try {
			await this.enforceBudgets();
			await this.flushNotices();
			for (const runtime of Object.keys(this.state.exhausted)) {
				await this.checkRecovery(runtime);
			}
			await this.revertIdle();
		} catch (err) {
			this.logger.warn('Runtime fallback tick failed', { error: err instanceof Error ? err.message : String(err) });
		} finally {
			this.ticking = false;
		}
	}

	/**
	 * Hold the monthly limits the owner set. A login that reached its limit is
	 * marked `budget`: no agent starts on it, the agents on it move to the next
	 * login of their order (at their safe point), and where there is none their
	 * messages wait. A login under its limit again (raised, removed, a new
	 * month) is opened and what waited is delivered.
	 */
	private async enforceBudgets(): Promise<void> {
		if (!this.deps.overBudget) return;
		let over: Map<string, OverBudgetLogin>;
		try {
			over = new Map(this.deps.overBudget().map((b) => [b.target, b]));
		} catch (err) {
			this.logger.debug('Spending is not known yet — monthly limits stay as they are', { error: err instanceof Error ? err.message : String(err) });
			return;
		}
		for (const [runtime, entry] of Object.entries(this.state.exhausted)) {
			if (entry.kind !== 'budget' || over.has(runtime)) continue;
			this.logger.info('Login is under its monthly limit again', { runtime });
			await this.recover(runtime);
			for (const sessionName of await this.sessionsOn(runtime)) await this.deps.flushQueued(sessionName).catch(() => undefined);
		}
		for (const { target, limitUsd, until } of over.values()) {
			const known = this.state.exhausted[target];
			if (!known) {
				this.trials.delete(target);
				this.state.exhausted[target] = { runtime: target, since: new Date(this.now()).toISOString(), until, kind: 'budget', limitUsd, ruleId: 'monthly_limit', switched: [], switchedTo: [], notified: false };
				this.save();
				this.logger.info('Login reached its monthly limit — closed until the limit changes or the month ends', { runtime: target, limitUsd, until });
			} else if (known.kind === 'budget' && (known.limitUsd !== limitUsd || known.until !== until)) {
				known.limitUsd = limitUsd;
				known.until = until;
				this.save();
			}
			if (this.state.exhausted[target].kind !== 'budget') continue;
			await this.clearOff(target);
		}
	}

	/**
	 * Move every running agent off a login that reached its monthly limit. The
	 * moves run on their own: one can wait minutes for its agent's safe point.
	 *
	 * @param target - Login
	 */
	private async clearOff(target: string): Promise<void> {
		for (const sessionName of await this.sessionsOn(target)) {
			if (this.switching.has(sessionName)) continue;
			const agent = await this.deps.getAgent(sessionName).catch(() => null);
			if (!agent) continue;
			const mayMove = this.state.settings.enabled && (!agent.isOrchestrator || this.state.settings.orcFollows);
			if (mayMove && (await this.pickFallback(agent, target))) void this.switchSession(sessionName, { waitForSafePoint: true, flushAfter: false });
			else this.markNoFallback(target);
		}
	}

	/**
	 * Running agents on a login now.
	 *
	 * @param target - Login
	 * @returns Session names
	 */
	private async sessionsOn(target: string): Promise<string[]> {
		const names = new Set([...Object.keys(this.state.overrides), ...((await this.deps.listSessions?.().catch(() => [])) ?? [])]);
		const out: string[] = [];
		for (const sessionName of names) {
			if (this.isExempt(sessionName) || !this.deps.isLive(sessionName)) continue;
			const on = this.state.overrides[sessionName]?.runtime ?? (await this.deps.getAgent(sessionName).catch(() => null))?.primary;
			if (on === target) out.push(sessionName);
		}
		return out;
	}

	/**
	 * Is an exhausted runtime back?
	 *
	 * @param runtime - Runtime
	 */
	private async checkRecovery(runtime: string): Promise<void> {
		const entry = this.state.exhausted[runtime];
		// A monthly limit ends in enforceBudgets, never on a probe: the login itself works.
		if (!entry || entry.kind === 'budget') return;
		const now = this.now();
		if (!this.isRecoveryCheckDue(entry, now)) return;
		if (entry.kind === 'login' && !accountOf(runtime)) {
			// Installed and signed in here now? (No usage probe: it was never about usage.)
			entry.lastProbeAt = new Date(now).toISOString();
			const available = (await this.getAvailability(true)).find((a) => a.runtime === runtime);
			if (available?.selectable) await this.recover(runtime);
			else this.save();
			return;
		}
		if (entry.kind === 'billing' && (await this.probeMissesBilling(runtime))) {
			// Its probe cannot see credit, so nothing here can show it was topped up:
			// it comes back when the owner saves the key again (recheckAfterLogin).
			entry.lastProbeAt = new Date(now).toISOString();
			this.save();
			return;
		}
		const result = await this.deps.probe(runtime).catch((): ProbeResult => 'unknown');
		entry.lastProbeAt = new Date(now).toISOString();
		const until = entry.until ? Date.parse(entry.until) : null;
		const resetPassed = until !== null && now >= until;
		// A runtime without a probe (`unsupported`, e.g. antigravity-cli) cannot
		// prove recovery actively: when it has a parsed reset time, wait until
		// that time passes; when it has no reset time (e.g. 429 quota/RPM burst),
		// recover once isRecoveryCheckDue's cooldown/backoff interval has elapsed
		// so it never deadlocks forever. Billing limits still never recover on a clock.
		const resetOrCooldownPassed = until !== null ? resetPassed : true;
		const back = result === 'available' || (result === 'unsupported' && entry.kind !== 'billing' && resetOrCooldownPassed);
		if (!back) {
			// The reset time passed but it is still limited: probe on the interval from now on.
			if (result === 'limited' && resetPassed) delete entry.until;
			this.save();
			this.logger.info(entry.kind === 'billing' ? 'Runtime is still out of credit' : 'Runtime is still out of usage', { runtime, probe: result });
			return;
		}
		// Back on a clock, not on a passing probe: one agent tries it first.
		await this.recover(runtime, { trial: result !== 'available' });
	}

	/**
	 * Whether a switch-back probe is due for an exhausted runtime.
	 *
	 * - `billing`: every BILLING_PROBE_INTERVAL_MS, whatever any clock says.
	 * - With a reset time: once it (plus a grace) passed.
	 * - Otherwise: on the owner's probe interval.
	 *
	 * After failed switch-backs: {@link revertBackoffMs} (30m, 1h, 2h, … up to
 * MAX_REVERT_BACKOFF_MS), counted from the last check, and never before a
 * known reset time.
	 *
	 * @param entry - Exhausted runtime
	 * @param now - Current time
	 * @returns True when a probe should run now
	 */
	private isRecoveryCheckDue(entry: ExhaustedRuntime, now: number): boolean {
		const lastCheck = Date.parse(entry.lastProbeAt ?? entry.since);
		const baseMs = entry.kind === 'billing' ? C.BILLING_PROBE_INTERVAL_MS : this.state.settings.probeIntervalMinutes * 60_000;
		const failed = entry.failedReverts ?? 0;
		const backoffMs =
			entry.kind === 'billing' || failed === 0
				? Math.min(baseMs * 2 ** Math.min(failed, 16), Math.max(baseMs, C.MAX_PROBE_BACKOFF_MS))
				: revertBackoffMs(failed, baseMs);
		const sinceLast = now - lastCheck;
		if (entry.kind === 'login' && !accountOf(entry.runtime)) return sinceLast >= LOGIN_RECHECK_MS;
		if (entry.kind === 'billing') return sinceLast >= backoffMs;
		const until = entry.until ? Date.parse(entry.until) : null;
		if (until !== null) {
			const minGap = entry.failedReverts ? backoffMs : C.RESET_GRACE_MS;
			return now >= until + C.RESET_GRACE_MS && sinceLast >= minGap;
		}
		return sinceLast >= backoffMs;
	}

	/**
	 * A runtime has usage again: mark every agent that left it for revert and tell the owner.
	 * With `trial` (it came back on a clock, no probe proved it) and more than
	 * one agent to move, one agent goes first and the others wait for it
	 * ({@link CANARY_CONFIRM_MS}).
	 *
	 * @param runtime - Runtime
	 * @param opts - `trial`: try it with one agent first
	 */
	async recover(runtime: string, opts: { trial?: boolean } = {}): Promise<void> {
		const entry = this.state.exhausted[runtime];
		if (!entry) return;
		delete this.state.exhausted[runtime];
		this.noticeDue.delete(runtime);
		this.recentRecoveries.set(runtime, { at: this.now(), failedReverts: entry.failedReverts ?? 0, notified: entry.notified });
		const reverting: RuntimeOverride[] = [];
		for (const [sessionName, override] of Object.entries(this.state.overrides)) {
			if (override.primary !== runtime || override.reason === 'priority') continue;
			// On a login the order puts before the one that came back: it stays, now by priority.
			const agent = (await this.deps.getAgent(sessionName).catch(() => null)) ?? { primary: override.primary };
			if (agent.primary === override.primary && !this.state.exhausted[override.runtime] && this.ranksBeforePrimary(agent, override.runtime)) {
				override.reason = 'priority';
				delete override.until;
				continue;
			}
			override.revertPending = true;
			reverting.push(override);
		}
		const trial = opts.trial === true && reverting.length > 1;
		if (trial) this.trials.set(runtime, { canary: null, startedAt: this.now() });
		else this.trials.delete(runtime);
		this.save();
		this.logger.info('Runtime has usage again', { runtime, agentsToRevert: reverting.length, ...(trial ? { canaryFirst: true } : {}) });
		if (entry.notified && reverting.length > 0) {
			const fallbacks = [...new Set(reverting.map((o) => this.label(o.runtime)))];
			await this.notify(
				`${this.label(runtime)} is available again on ${this.deps.machineName()}. ` +
					(trial
						? `One agent tries it first; the other ${reverting.length - 1} switch back from ${fallbacks.join(' / ')} once it works.`
						: `${agents(reverting.length)} ${reverting.length === 1 ? 'is' : 'are'} switching back from ${fallbacks.join(' / ')} as ${reverting.length === 1 ? 'it finishes its' : 'they finish their'} current turn.`),
			);
		}
		await this.revertIdle();
	}

	/**
	 * Advance each canary trial: pick the canary when none has moved yet (an
	 * idle, running agent; not the orchestrator when another will do), and end
	 * the trial once the canary has run on the runtime for CANARY_CONFIRM_MS
	 * without a limit. A canary that hits the limit ends the trial in
	 * {@link onUsageLimit} instead (a failed switch-back).
	 */
	private async runTrials(): Promise<void> {
		for (const [runtime, trial] of [...this.trials]) {
			if (this.state.exhausted[runtime]) {
				this.trials.delete(runtime);
				continue;
			}
			const waiting = Object.entries(this.state.overrides).filter(([, o]) => o.primary === runtime && o.reason !== 'priority');
			if (waiting.length === 0) {
				this.trials.delete(runtime);
				continue;
			}
			if (trial.canary) {
				if (!this.deps.isLive(trial.canary)) {
					// It stopped before it proved anything: try another.
					trial.canary = null;
				} else if (this.now() - trial.startedAt >= C.CANARY_CONFIRM_MS) {
					this.trials.delete(runtime);
					this.logger.info('The first agent works on the runtime again — the others follow', { runtime, canary: trial.canary, agents: waiting.length });
				}
				continue;
			}
			const candidates: Array<{ sessionName: string; orc: boolean }> = [];
			for (const [sessionName] of waiting) {
				if (this.switching.has(sessionName) || !this.deps.isLive(sessionName)) continue;
				if (await this.deps.isBusy(sessionName).catch(() => true)) continue;
				const agent = await this.deps.getAgent(sessionName).catch(() => null);
				if (agent) candidates.push({ sessionName, orc: agent.isOrchestrator });
			}
			candidates.sort((a, b) => Number(a.orc) - Number(b.orc));
			for (const { sessionName } of candidates) {
				if ((await this.revertSession(sessionName)) === 'reverted') {
					trial.canary = sessionName;
					trial.startedAt = this.now();
					this.logger.info('Trying the runtime with one agent first', { runtime, canary: sessionName, waiting: waiting.length - 1 });
					break;
				}
			}
		}
	}

	/**
	 * Revert every pending override whose agent is idle (or not running), and
	 * move an idle agent whose configured runtime is still out to a better
	 * entry of its chain ({@link betterTarget}).
	 */
	private async revertIdle(): Promise<void> {
		await this.runTrials();
		const due: string[] = [];
		for (const [sessionName, override] of Object.entries(this.state.overrides)) {
			if (this.state.exhausted[override.primary]) {
				this.revertWaitingSince.delete(sessionName);
				await this.upgradeIfBetter(sessionName, override);
				continue;
			}
			if (override.reason === 'priority') {
				// Its own runtime is fine; it is here by the owner's order. Nothing to switch back.
				this.revertWaitingSince.delete(sessionName);
				await this.followPriority(sessionName, override);
				continue;
			}
			// Waiting for the canary on this runtime (the canary itself has no override left).
			if (this.trials.has(override.primary)) continue;
			if (!override.revertPending) {
				// State from before a restart whose primary is no longer marked out of usage.
				override.revertPending = true;
				this.save();
			}
			if (this.switching.has(sessionName)) continue;
			if (!this.deps.isLive(sessionName)) {
				this.revertWaitingSince.delete(sessionName);
				await this.finishRevertOffline(sessionName, override);
				continue;
			}
			const since = this.revertWaitingSince.get(sessionName) ?? this.now();
			this.revertWaitingSince.set(sessionName, since);
			const stuck = this.now() - since >= C.REVERT_FORCE_AFTER_MS;
			if (stuck) {
				this.logger.warn('Agent never looked idle — switching it back anyway', { sessionName, waitedMs: this.now() - since });
				this.forceRevert.add(sessionName);
			} else if (await this.deps.isBusy(sessionName).catch(() => true)) {
				continue;
			}
			due.push(sessionName);
		}
		// A relaunch can take ~100 s: run a few at once so one slow agent does not hold up the rest.
		for (let i = 0; i < due.length; i += C.REVERT_CONCURRENCY) {
			await Promise.all(
				due.slice(i, i + C.REVERT_CONCURRENCY).map(async (name) => {
					this.revertWaitingSince.delete(name);
					try {
						await this.revertSession(name);
					} finally {
						this.forceRevert.delete(name);
					}
				}),
			);
		}
	}

	/**
	 * Keep an idle, running agent that is on a login by the owner's order
	 * (`priority`) on the best such login: move it up when a higher one is
	 * available again, down when its own ran out, and back to its configured
	 * runtime when none ranks before it any more. A stopped agent is left
	 * alone: its next start decides.
	 *
	 * @param sessionName - Session
	 * @param override - Its `priority` override (the configured runtime is fine)
	 */
	private async followPriority(sessionName: string, override: RuntimeOverride): Promise<void> {
		if (this.switching.has(sessionName) || this.isExempt(sessionName) || !this.deps.isLive(sessionName)) return;
		const agent = await this.deps.getAgent(sessionName).catch(() => null);
		if (!agent || agent.primary !== override.primary) return;
		if (agent.isOrchestrator && !this.state.settings.orcFollows) return;
		const wanted = (await this.preferredTarget(agent)) ?? agent.primary;
		if (wanted === override.runtime) return;
		if (await this.deps.isBusy(sessionName).catch(() => true)) return;
		if (this.switching.has(sessionName)) return;
		this.switching.add(sessionName);
		let outcome: SwitchOutcome = 'skipped';
		try {
			outcome = await this.doUpgrade(agent, override.runtime, wanted, 'priority');
		} catch (err) {
			this.logger.warn('Moving an agent to the best login of its order failed', { sessionName, error: err instanceof Error ? err.message : String(err) });
			outcome = 'failed';
		} finally {
			this.switching.delete(sessionName);
			await this.afterSwitch(sessionName, outcome, false);
		}
	}

	/**
	 * Move an idle, running agent to a better entry of its chain while its
	 * configured runtime is out. A stopped agent is left alone: its next start
	 * picks the best target.
	 *
	 * @param sessionName - Session
	 * @param override - Its override (the configured runtime is out)
	 */
	private async upgradeIfBetter(sessionName: string, override: RuntimeOverride): Promise<void> {
		if (this.switching.has(sessionName) || this.isExempt(sessionName) || !this.deps.isLive(sessionName)) return;
		// Cheap filter before reading the agent: some other chain entry must be open.
		const open = this.allChainTargets().some((r) => r !== override.runtime && r !== override.primary && !this.state.exhausted[r]);
		if (!open) return;
		const agent = await this.deps.getAgent(sessionName).catch(() => null);
		if (!agent || agent.primary !== override.primary) return;
		if (agent.isOrchestrator && !this.state.settings.orcFollows) return;
		const better = await this.betterTarget(agent, override.runtime, false);
		if (!better) return;
		if (await this.deps.isBusy(sessionName).catch(() => true)) return;
		if (this.switching.has(sessionName)) return;
		this.switching.add(sessionName);
		let outcome: SwitchOutcome = 'skipped';
		try {
			outcome = await this.doUpgrade(agent, override.runtime, better);
		} catch (err) {
			this.logger.warn('Moving an agent to a better fallback runtime failed', { sessionName, error: err instanceof Error ? err.message : String(err) });
			outcome = 'failed';
		} finally {
			this.switching.delete(sessionName);
			await this.afterSwitch(sessionName, outcome, false);
		}
	}

	/**
	 * Hand over and relaunch an idle agent on a better target.
	 *
	 * @param agent - Agent
	 * @param from - Target it is on
	 * @param target - Better target
	 * @returns Outcome
	 */
	private async doUpgrade(agent: FallbackAgentInfo, from: string, target: string, direction: 'upgrade' | 'priority' = 'upgrade'): Promise<SwitchOutcome> {
		const sessionName = agent.sessionName;
		// Last look right before: anything that started since means "not now".
		if (await this.deps.isBusy(sessionName).catch(() => true)) return 'skipped';
		const handover = await this.deps
			.writeHandover({
				sessionName,
				from,
				to: target,
				direction: 'upgrade',
				conversationId: this.deps.conversation.get(sessionName) ?? null,
				workItem: await this.deps.getActiveWorkItem(sessionName).catch(() => null),
			})
			.catch(() => null);
		await this.recordSwitch(agent, from, target, handover, direction);
		this.logger.info(
			direction === 'priority' ? 'Moving an idle agent to the best login of its order' : 'Moving an idle agent to a better fallback runtime (its own runtime is still out)',
			{ sessionName, from, to: target, primary: agent.primary },
		);
		const ok = await this.deps.relaunch(agent).catch(() => false);
		if (!ok) {
			this.logger.warn('Relaunch on the better fallback runtime failed (the override stays; the next start uses it)', { sessionName, runtime: target });
			return 'failed';
		}
		return 'switched';
	}

	/**
	 * Clear the override of an agent that is not running.
	 *
	 * @param sessionName - Session
	 * @param override - Its override
	 */
	private async finishRevertOffline(sessionName: string, override: RuntimeOverride): Promise<void> {
		delete this.state.overrides[sessionName];
		// The primary's own conversation from before the switch is resumed; the
		// fallback's one stays with the runtime (and account) that made it.
		if (override.primarySessionId) this.deps.conversation.set(sessionName, override.primarySessionId);
		else this.deps.conversation.clear(sessionName);
		this.save();
		this.logger.info('Fallback ended for a stopped agent (its next start uses its own runtime)', { sessionName, runtime: override.primary });
	}

	/**
	 * Move an idle agent back to its configured runtime.
	 *
	 * @param sessionName - Session
	 * @returns Outcome
	 */
	async revertSession(sessionName: string): Promise<SwitchOutcome> {
		if (!this.state.overrides[sessionName] || this.switching.has(sessionName)) return 'skipped';
		this.switching.add(sessionName);
		let outcome: SwitchOutcome = 'skipped';
		try {
			outcome = await this.doRevert(sessionName);
			return outcome;
		} finally {
			this.switching.delete(sessionName);
			await this.afterSwitch(sessionName, outcome, false);
		}
	}

	private async doRevert(sessionName: string): Promise<SwitchOutcome> {
		const override = this.state.overrides[sessionName];
		if (!override) return 'skipped';
		{
			// Last look right before: anything that started since means "not now".
			if (!this.forceRevert.has(sessionName) && (await this.deps.isBusy(sessionName).catch(() => true))) return 'skipped';
			const agent = (await this.deps.getAgent(sessionName)) ?? null;
			if (!agent) return 'skipped';
			const workItem = await this.deps.getActiveWorkItem(sessionName).catch(() => null);
			const handover = await this.deps
				.writeHandover({
					sessionName,
					from: override.runtime,
					to: override.primary,
					direction: 'revert',
					conversationId: this.deps.conversation.get(sessionName) ?? null,
					workItem,
				})
				.catch(() => null);
			delete this.state.overrides[sessionName];
			if (override.primarySessionId) this.deps.conversation.set(sessionName, override.primarySessionId);
			else this.deps.conversation.clear(sessionName);
			this.save();
			this.kickoffNotes.set(sessionName, this.revertNote(override, handover, workItem));
			this.logger.info('Switching agent back to its own runtime at an idle boundary', { sessionName, from: override.runtime, to: override.primary });
			const ok = await this.deps.relaunch(agent).catch(() => false);
			if (!ok) {
				this.logger.warn('Relaunch on the primary runtime failed (its next start uses it)', { sessionName });
				return 'failed';
			}
			return 'reverted';
		}
	}

	// ----------------------------------------------------------------- notices

	private scheduleNotice(runtime: string): void {
		const entry = this.state.exhausted[runtime];
		if (!entry || entry.notified || this.noticeDue.has(runtime)) return;
		this.noticeDue.set(runtime, this.now() + C.NOTICE_DELAY_MS);
		const t = setTimeout(() => void this.flushNotices(), C.NOTICE_DELAY_MS + 100);
		t.unref?.();
	}

	/** Send every owner notice that is due (once per event). */
	async flushNotices(): Promise<void> {
		// Events from before a restart that were never sent.
		for (const entry of Object.values(this.state.exhausted)) {
			if (!entry.notified && !this.noticeDue.has(entry.runtime) && (entry.switched.length > 0 || entry.noFallback)) {
				this.noticeDue.set(entry.runtime, this.now());
			}
		}
		for (const [runtime, due] of [...this.noticeDue]) {
			if (due > this.now()) continue;
			const entry = this.state.exhausted[runtime];
			if (!entry || entry.notified) {
				this.noticeDue.delete(runtime);
				continue;
			}
			const text = await this.limitNoticeText(entry);
			const sent = await this.notify(text);
			if (sent) {
				entry.notified = true;
				this.noticeDue.delete(runtime);
				this.save();
			}
		}
	}

	private async limitNoticeText(entry: ExhaustedRuntime): Promise<string> {
		if (entry.kind === 'billing') return this.billingNoticeText(entry);
		if (entry.kind === 'login') return this.signedOutNoticeText(entry);
		if (entry.kind === 'budget') return this.budgetNoticeText(entry);
		const label = this.label(entry.runtime);
		const reset = entry.until ? ` (resets ~${this.formatTime(Date.parse(entry.until))})` : '';
		const head = `${label} hit its usage limit on ${this.deps.machineName()}${reset}.`;
		const n = entry.switched.length;
		if (n === 0) {
			return `${head} No fallback runtime is available, so its agents wait until it resets. Set one in Settings → Runtimes.`;
		}
		const targets = entry.switchedTo.map((r) => this.label(r)).join(' / ');
		let text = `${head} ${agents(n)} switched to ${targets} until then.`;
		const total = this.deps.countAgentsOnRuntime ? await this.deps.countAgentsOnRuntime(entry.runtime).catch(() => n) : n;
		if (total > n) text += ' The others switch when they next get work.';
		if (entry.noFallback) text += ' Some agents had no fallback available and wait for the reset.';
		return text;
	}

	/**
	 * "Claude Code (work) is signed out on iriss-air. Reply `login claude work`
	 * to sign it in again. 2 agents switched to DeepSeek meanwhile."
	 *
	 * @param entry - The sign-out event
	 * @returns Owner message
	 */
	private signedOutNoticeText(entry: ExhaustedRuntime): string {
		const account = accountOf(entry.runtime) ?? '';
		if (!account) {
			const why = entry.ruleId === 'not_installed' ? 'is not installed' : 'is not signed in';
			const base = `${this.label(entry.runtime)} ${why} on ${this.deps.machineName()}, so its agents run on another runtime until it is.`;
			const n = entry.switched.length;
			const targets = entry.switchedTo.map((r) => this.label(r)).join(' / ');
			return n === 0 ? `${base} No other runtime is available: they wait.` : `${base} ${agents(n)} switched to ${targets}; they switch back by themselves.`;
		}
		const how =
			baseRuntimeOf(entry.runtime) === RUNTIME_TYPES.CLAUDE_CODE
				? `Reply \`login claude ${account}\` to sign it in again.`
				: 'Sign it in again in Settings → Runtimes → More accounts.';
		const head = `${this.label(entry.runtime)} is signed out on ${this.deps.machineName()}. ${how}`;
		const n = entry.switched.length;
		if (n === 0) return `${head} No other runtime is available meanwhile.`;
		const targets = entry.switchedTo.map((r) => this.label(r)).join(' / ');
		return `${head} ${agents(n)} switched to ${targets} meanwhile.`;
	}

	/**
	 * "DeepSeek is out of credit — top up at platform.deepseek.com. Orc is
	 * running on Claude Code meanwhile."
	 *
	 * @param entry - The billing event
	 * @returns Owner message
	 */
	private async billingNoticeText(entry: ExhaustedRuntime): Promise<string> {
		const label = this.label(entry.runtime);
		const url = this.topUpUrl(entry);
		const manual = await this.probeMissesBilling(entry.runtime);
		const head = `${label} is out of credit — ${url ? `top up at ${url}` : 'top up its account'}${manual ? ', then save its key again in Settings → Runtimes to switch back' : ''}.`;
		if (entry.switched.length === 0) {
			return `${head} Its agents wait until it is topped up: no fallback runtime is available (set one in Settings → Runtimes).`;
		}
		const names: string[] = [];
		for (const sessionName of entry.switched) {
			const agent = await this.deps.getAgent(sessionName).catch(() => null);
			names.push(agent?.name ?? sessionName);
		}
		const who = names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
		const targets = entry.switchedTo.map((r) => this.label(r)).join(' / ');
		let text = `${head} ${who} ${names.length === 1 ? 'is' : 'are'} running on ${targets} meanwhile.`;
		if (entry.noFallback) text += ' Some agents had no fallback available and wait for the top-up.';
		return text;
	}

	/**
	 * "Antigravity (API key) reached the $200 monthly limit you set for it on
	 * mac-mini. 3 agents switched to Claude Code (work)."
	 *
	 * @param entry - The limit event
	 * @returns Owner message
	 */
	private budgetNoticeText(entry: ExhaustedRuntime): string {
		const limit = entry.limitUsd ? `$${entry.limitUsd.toLocaleString('en-US')} ` : '';
		const back = entry.until ? ` It opens again on ${this.formatTime(Date.parse(entry.until))}, or when you change the limit in Settings → Limits.` : '';
		const n = entry.switched.length;
		const targets = entry.switchedTo.map((r) => this.label(r)).join(' / ');
		const moved = n > 0 ? ` ${agents(n)} switched to ${targets}.` : '';
		const waits = entry.noFallback ? ` ${n > 0 ? 'Some agents have' : 'Its agents have'} no other login to use: new messages for them wait.` : '';
		return `${this.label(entry.runtime)} reached the ${limit}monthly limit you set for it on ${this.deps.machineName()}, so it is no longer used.${moved}${waits}${back}`;
	}

	/**
	 * Where to top up the account behind a billing limit.
	 *
	 * @param entry - The billing event
	 * @returns Host/path, or null when unknown
	 */
	private topUpUrl(entry: ExhaustedRuntime): string | null {
		let provider: string | null = null;
		if (baseRuntimeOf(entry.runtime) === RUNTIME_TYPES.CLAUDE_CODE) provider = 'anthropic';
		else if (baseRuntimeOf(entry.runtime) === RUNTIME_TYPES.CODEX_CLI) provider = 'openai';
		else if (baseRuntimeOf(entry.runtime) === RUNTIME_TYPES.ANTIGRAVITY_CLI) provider = 'google';
		else if (baseRuntimeOf(entry.runtime) === RUNTIME_TYPES.CREWLY_AGENT && accountOf(entry.runtime)) {
			provider = this.deps.crewlyAgentProfileModel?.(accountOf(entry.runtime) as string)?.split('/')[0] ?? null;
		} else if (entry.runtime === RUNTIME_TYPES.CREWLY_AGENT) {
			// "Insufficient Balance" is DeepSeek's wording.
			if (entry.ruleId.endsWith('insufficient_balance')) provider = 'deepseek';
			else provider = this.state.settings.crewlyAgentModel.split('/')[0] ?? null;
		}
		return provider ? (C.TOP_UP_URLS[provider] ?? null) : null;
	}

	private async notify(text: string): Promise<boolean> {
		const notifier = this.deps.notifier?.() ?? null;
		if (!notifier) return false;
		try {
			const delivered = await notifier.sendToOwner(text);
			return delivered !== false;
		} catch {
			return false;
		}
	}

	// -------------------------------------------------------------------- text

	private formatTime(epochMs: number): string {
		const tz = this.deps.timeZone;
		const sameDay = new Date(epochMs).toDateString() === new Date(this.now()).toDateString() && epochMs - this.now() < 24 * 3600_000;
		return new Intl.DateTimeFormat('en-US', {
			...(sameDay ? {} : { month: 'short', day: 'numeric' }),
			hour: 'numeric',
			minute: '2-digit',
			timeZoneName: 'short',
			...(tz ? { timeZone: tz } : {}),
		}).format(new Date(epochMs));
	}

	/** The second sentence of a kickoff note: whether the conversation came along. */
	private continuity(handover: string | null): string {
		return handover
			? `This is a fresh conversation: after registering, read ${handover} once — it holds the end of your previous conversation.`
			: brandText('This is a fresh conversation: your tasks, teams and wiki are all still in Crewly.');
	}

	private switchNote(from: string, to: string, until: string | undefined, handover: string | null, workItem: { id: string; title: string } | null): string {
		const reset = until ? ` (it resets ~${this.formatTime(Date.parse(until))})` : '';
		const kind = this.state.exhausted[from]?.kind;
		const parts = [
			kind === 'billing'
				? brand`Crewly moved you from ${this.label(from)} to ${this.label(to)} because ${this.label(from)} is out of credit; you will be moved back once it is topped up.`
				: kind === 'login' && !accountOf(from)
					? brand`Crewly moved you from ${this.label(from)} to ${this.label(to)} because ${this.label(from)} is not installed or signed in on this machine yet; you will be moved back once it is.`
					: kind === 'login'
					? brand`Crewly moved you from ${this.label(from)} to ${this.label(to)} because the ${this.label(from)} login expired.`
					: brand`Crewly moved you from ${this.label(from)} to ${this.label(to)} because ${this.label(from)} hit its usage limit${reset}; you will be moved back when it resets.`,
			this.continuity(handover),
		];
		if (workItem) parts.push(`Then continue WorkItem ${workItem.id} ("${workItem.title}") where you left off.`);
		return parts.join(' ');
	}

	private upgradeNote(primary: string, from: string, to: string, handover: string | null, workItem: { id: string; title: string } | null): string {
		const parts = [
			brand`${this.label(to)} has usage again, so Crewly moved you there from ${this.label(from)}; ${this.label(primary)} is still unavailable and you will be moved back to it once it is.`,
			this.continuity(handover),
		];
		if (workItem) parts.push(`Then continue WorkItem ${workItem.id} ("${workItem.title}") where you left off.`);
		return parts.join(' ');
	}

	private priorityNote(from: string, to: string, handover: string | null, workItem: { id: string; title: string } | null): string {
		const parts = [brand`Crewly runs you on ${this.label(to)} instead of ${this.label(from)}: it follows the owner's order of logins.`, this.continuity(handover)];
		if (workItem) parts.push(`Then continue WorkItem ${workItem.id} ("${workItem.title}") where you left off.`);
		return parts.join(' ');
	}

	private revertNote(override: RuntimeOverride, handover: string | null, workItem: { id: string; title: string } | null): string {
		const parts = [
			brand`${this.label(override.primary)} is available again, so Crewly moved you back from ${this.label(override.runtime)}.`,
			handover
				? `Work went on while you were away: read ${handover} once for what happened since.`
				: 'Work went on while you were away: check your WorkItems and wiki for what happened since.',
		];
		if (workItem) parts.push(`Then continue WorkItem ${workItem.id} ("${workItem.title}").`);
		return parts.join(' ');
	}

	// ---------------------------------------------------------------- snapshot

	/**
	 * Badge data for an agent running on a fallback.
	 *
	 * @param sessionName - Session
	 * @returns Override view, or null
	 */
	overrideView(sessionName: string): RuntimeOverrideView | null {
		const override = this.state.overrides[sessionName];
		if (!override) return null;
		const label = this.label(override.runtime);
		return {
			...override,
			sessionName,
			runtimeLabel: label,
			primaryLabel: this.label(override.primary),
			badge: override.reason === 'priority' ? `on ${label}` : `on ${label} (${runtimeShortLabel(override.primary)} limit)`,
		};
	}

	/**
	 * Everything the API shows.
	 *
	 * @returns Snapshot
	 */
	async snapshot(): Promise<RuntimeFallbackSnapshot> {
		const runtimes = (await this.getAvailability()).map((a) => ({ ...a, exhausted: Boolean(this.state.exhausted[a.runtime]) }));
		return {
			settings: this.getSettings(),
			runtimes,
			exhausted: Object.values(this.state.exhausted).map((e) => ({ ...e })),
			overrides: Object.keys(this.state.overrides)
				.map((s) => this.overrideView(s))
				.filter((v): v is RuntimeOverrideView => v !== null),
		};
	}

	// ------------------------------------------------------------------ helpers

	private label(runtime: string): string {
		return runtimeLabel(runtime, this.state.settings.crewlyAgentModel);
	}

	private decision(target: string): LaunchRuntimeDecision {
		const { runtime, account } = parseRuntimeTarget(target);
		const agyApi = isAntigravityApiTarget(target);
		const claudeAccount = runtime === RUNTIME_TYPES.CLAUDE_CODE ? account : undefined;
		const runtimeAccount = account && !agyApi && runtime !== RUNTIME_TYPES.CLAUDE_CODE ? account : undefined;
		const profileModel = runtime === RUNTIME_TYPES.CREWLY_AGENT && runtimeAccount ? (this.deps.crewlyAgentProfileModel?.(runtimeAccount) ?? null) : null;
		return {
			runtime,
			overridden: true,
			...(claudeAccount ? { claudeAccount } : {}),
			...(runtimeAccount ? { runtimeAccount } : {}),
			...(agyApi ? { antigravityApiKey: true } : {}),
			...(runtime === RUNTIME_TYPES.CREWLY_AGENT ? { crewlyAgentModel: profileModel ?? this.state.settings.crewlyAgentModel } : {}),
		};
	}

	private isExempt(sessionName: string): boolean {
		if (this.deps.isExempt) return this.deps.isExempt(sessionName);
		return sessionName.startsWith(C.SMOKE.TEAM_PREFIX);
	}

	private save(): void {
		this.changes++;
		try {
			this.deps.store.save(this.state);
		} catch (err) {
			this.logger.warn('Could not save runtime-fallback state', { error: err instanceof Error ? err.message : String(err) });
		}
	}
}

/** The backend's instance (set by the wiring at boot). */
let backendInstance: RuntimeFallbackService | null = null;

/**
 * The running backend's runtime-fallback service.
 *
 * @returns The instance, or null before boot wired it (and in tests)
 */
export function getRuntimeFallbackService(): RuntimeFallbackService | null {
	return backendInstance;
}

/**
 * Set (or clear) the backend instance.
 *
 * @param service - Instance, or null
 */
export function setRuntimeFallbackService(service: RuntimeFallbackService | null): void {
	backendInstance = service;
}
