/**
 * The runtime an agent really runs on, for code that only knows the
 * member's configured runtime.
 *
 * While an agent runs on a fallback runtime (its runtime ran out of usage)
 * the member record still names its configured runtime. Every place that
 * decides HOW to talk to a session (PTY heuristics, Ctrl+C, delivery,
 * activity detection) asks {@link effectiveRuntimeType} instead.
 *
 * This module holds only the hooks the RuntimeFallbackService registers, so
 * importing it is cheap and cycle-free; with no service registered every
 * function is a no-op that returns the configured value.
 *
 * @module services/runtime-fallback/effective-runtime
 */

/** Where a usage-limit report came from. */
export type RuntimeOutputSource = 'output' | 'screen' | 'error';

/** What {@link resolveLaunchRuntime} decided. */
export interface LaunchRuntimeDecision {
	/** Runtime to launch */
	runtime: string;
	/** True when it is not the configured runtime (a fallback) */
	overridden: boolean;
	/** Model to run when the fallback is the Crewly Agent (provider/model) */
	crewlyAgentModel?: string;
	/** One of the owner's other Claude Code accounts to run on (issue #942) */
	claudeAccount?: string;
	/** Run Antigravity CLI on the fallback Gemini API key (`antigravity-cli@api`) */
	antigravityApiKey?: boolean;
	/** One of the owner's other Antigravity / Codex accounts, or a Crewly Agent profile (runtime-accounts.ts) */
	runtimeAccount?: string;
}

/** Input of a launch decision. */
export interface LaunchRuntimeInput {
	sessionName: string;
	/** The member's (or orchestrator's) configured runtime */
	configured: string;
	memberId?: string;
	teamId?: string;
	isOrchestrator: boolean;
}

/** Hooks the RuntimeFallbackService provides. */
export interface RuntimeFallbackHooks {
	/** Runtime a session runs on instead of its configured one, or null (never carries an account) */
	overrideFor(sessionName: string): string | null;
	/** The owner's other Claude Code account a session runs on, or null (its runtime's default login) */
	accountFor(sessionName: string): string | null;
	/** Whether a session runs Antigravity CLI on the fallback Gemini API key (optional) */
	antigravityApiKeyFor?(sessionName: string): boolean;
	/** The Antigravity / Codex account or Crewly Agent profile a session runs on (optional) */
	runtimeAccountFor?(sessionName: string): { runtime: string; account: string } | null;
	/** A session's login expired: true when the fallback owns it (the session runs on another account) */
	reportLoginExpiry(sessionName: string): boolean;
	/** Runtime to launch a session on (may start a fallback for an exhausted runtime) */
	resolveLaunch(input: LaunchRuntimeInput): Promise<LaunchRuntimeDecision>;
	/** Before a message is written into a session: deliver now, or queue it (a switch is running / needed) */
	beforeDelivery(sessionName: string, runtime: string): 'deliver' | 'queue';
	/** Runtime output / error text of a session, checked for a usage limit */
	reportOutput(sessionName: string, runtime: string, text: string, source: RuntimeOutputSource): boolean;
	/** One-time note for the session's next kickoff (after a switch), consumed */
	takeKickoffNote(sessionName: string): string | null;
	/** The session's model just answered with a tool call: its runtime target has usage (optional) */
	reportWorking?(sessionName: string): void;
}

let hooks: RuntimeFallbackHooks | null = null;

/**
 * Register (or clear) the hooks.
 *
 * @param next - Hooks, or null
 */
export function setRuntimeFallbackHooks(next: RuntimeFallbackHooks | null): void {
	hooks = next;
}

/**
 * The runtime a session actually runs on.
 *
 * @param sessionName - Session name (undefined → configured)
 * @param configured - Its configured runtime
 * @returns The fallback runtime while one is active, else `configured`
 *
 * @example
 * ```ts
 * const runtime = effectiveRuntimeType(member.sessionName, member.runtimeType as RuntimeType);
 * ```
 */
export function effectiveRuntimeType<T extends string>(sessionName: string | undefined | null, configured: T): T {
	if (!hooks || !sessionName) return configured;
	try {
		return (hooks.overrideFor(sessionName) as T | null) ?? configured;
	} catch {
		return configured;
	}
}

/**
 * The owner's other Claude Code account a session runs on (issue #942).
 *
 * @param sessionName - Session name
 * @returns Account name, or null when it runs on its runtime's default login
 *
 * @example
 * ```ts
 * const account = effectiveClaudeAccount(sessionName); // 'work' while on claude-code@work
 * ```
 */
export function effectiveClaudeAccount(sessionName: string | undefined | null): string | null {
	if (!hooks || !sessionName) return null;
	try {
		return hooks.accountFor(sessionName);
	} catch {
		return null;
	}
}

/**
 * The owner's other Antigravity / Codex account, or the Crewly Agent
 * profile, a session runs on (services/harness/runtime-accounts.ts).
 *
 * @param sessionName - Session name
 * @param runtime - Only an account of this runtime counts
 * @returns Account / profile name, or null (the runtime's default login)
 *
 * @example
 * ```ts
 * const account = effectiveRuntimeAccount(sessionName, RUNTIME_TYPES.CODEX_CLI); // 'work' on codex-cli@work
 * ```
 */
export function effectiveRuntimeAccount(sessionName: string | undefined | null, runtime: string): string | null {
	if (!hooks?.runtimeAccountFor || !sessionName) return null;
	try {
		const found = hooks.runtimeAccountFor(sessionName);
		return found && found.runtime === runtime ? found.account : null;
	} catch {
		return null;
	}
}

/**
 * Whether a session runs Antigravity CLI on the fallback Gemini API key
 * (`antigravity-cli@api`): its launch then gets that key and
 * `modelProvider: "gemini"` for this session alone.
 *
 * @param sessionName - Session name
 * @returns True while the fallback has it there
 *
 * @example
 * ```ts
 * if (effectiveAntigravityApiKey(sessionName)) env.GEMINI_API_KEY = fallbackKey;
 * ```
 */
export function effectiveAntigravityApiKey(sessionName: string | undefined | null): boolean {
	if (!hooks?.antigravityApiKeyFor || !sessionName) return false;
	try {
		return hooks.antigravityApiKeyFor(sessionName);
	} catch {
		return false;
	}
}

/**
 * Report an expired login of a session. A session on one of the owner's
 * other Claude Code accounts is the fallback's: that account is marked
 * signed out and the agent moves on along its chain; the default login's
 * expiry stays with the re-login flow.
 *
 * @param sessionName - Session whose output showed the expiry
 * @returns True when the fallback handled it (the caller must not start a re-login)
 */
export function reportRuntimeLoginExpiry(sessionName: string | undefined | null): boolean {
	if (!hooks || !sessionName) return false;
	try {
		return hooks.reportLoginExpiry(sessionName);
	} catch {
		return false;
	}
}

/**
 * Decide the runtime to launch a session on.
 *
 * @param input - Session and its configured runtime
 * @returns The decision (configured runtime when no hooks are registered)
 */
export async function resolveLaunchRuntime(input: LaunchRuntimeInput): Promise<LaunchRuntimeDecision> {
	if (!hooks) return { runtime: input.configured, overridden: false };
	try {
		return await hooks.resolveLaunch(input);
	} catch {
		return { runtime: input.configured, overridden: false };
	}
}

/**
 * Gate before a delivery.
 *
 * @param sessionName - Target session
 * @param runtime - Runtime the caller resolved
 * @returns `queue` when the message must wait for a runtime switch
 */
export function runtimeFallbackBeforeDelivery(sessionName: string, runtime: string): 'deliver' | 'queue' {
	if (!hooks) return 'deliver';
	try {
		return hooks.beforeDelivery(sessionName, runtime);
	} catch {
		return 'deliver';
	}
}

/**
 * Report runtime output (live chunk, screen, or an error) for usage-limit detection.
 *
 * @param sessionName - Session
 * @param runtime - Runtime it runs on
 * @param text - Output / error text (never logged)
 * @param source - Where it came from
 * @returns True when a usage limit was recognised
 */
export function reportRuntimeOutput(sessionName: string, runtime: string, text: string, source: RuntimeOutputSource): boolean {
	if (!hooks || !text) return false;
	try {
		return hooks.reportOutput(sessionName, runtime, text, source);
	} catch {
		return false;
	}
}

/**
 * Take the note a session's next kickoff should carry after a switch.
 *
 * @param sessionName - Session
 * @returns The note, once, or null
 */
export function takeRuntimeSwitchKickoffNote(sessionName: string): string | null {
	if (!hooks) return null;
	try {
		return hooks.takeKickoffNote(sessionName);
	} catch {
		return null;
	}
}

/**
 * Report that a session's model just answered (a Claude Code PreToolUse
 * hook: the model produced a tool call, which it cannot do while its account
 * is out of usage). Clears a stale "out of usage" mark on the runtime target
 * the session runs on.
 *
 * @param sessionName - Session the hook came from
 *
 * @example
 * ```ts
 * if (event === 'PreToolUse') reportRuntimeWorking(sessionName);
 * ```
 */
export function reportRuntimeWorking(sessionName: string | undefined | null): void {
	if (!hooks?.reportWorking || !sessionName) return;
	try {
		hooks.reportWorking(sessionName);
	} catch {
		// never breaks the caller
	}
}
