/**
 * Backend-specific constants
 * Re-exported from the main config constants for backend use
 */

// Import from config directory for cross-domain constants
import { brand, brandText, brandUrl } from '../../config/brand.js';
import {
  CREWLY_CONSTANTS as CONFIG_CREWLY_CONSTANTS,
  AGENT_IDENTITY_CONSTANTS as CONFIG_AGENT_IDENTITY_CONSTANTS,
  TIMING_CONSTANTS as CONFIG_TIMING_CONSTANTS,
  MEMORY_CONSTANTS as CONFIG_MEMORY_CONSTANTS,
  CONTINUATION_CONSTANTS as CONFIG_CONTINUATION_CONSTANTS,
  ORCHESTRATOR_RESTART_CONSTANTS as CONFIG_ORCHESTRATOR_RESTART_CONSTANTS,
  AGENT_SUSPEND_CONSTANTS as CONFIG_AGENT_SUSPEND_CONSTANTS,
  VERSION_CHECK_CONSTANTS as CONFIG_VERSION_CHECK_CONSTANTS,
  AUTO_UPDATE_CONSTANTS as CONFIG_AUTO_UPDATE_CONSTANTS,
  CLOUD_DISCONNECT_NOTICE_CONSTANTS as CONFIG_CLOUD_DISCONNECT_NOTICE_CONSTANTS,
  AGENT_HEARTBEAT_MONITOR_CONSTANTS as CONFIG_AGENT_HEARTBEAT_MONITOR_CONSTANTS,
  ORCHESTRATOR_HEARTBEAT_CONSTANTS as CONFIG_ORCHESTRATOR_HEARTBEAT_CONSTANTS,
  MARKETPLACE_CONSTANTS as CONFIG_MARKETPLACE_CONSTANTS,
  CREWLY_PLUGIN_CONSTANTS as CONFIG_CREWLY_PLUGIN_CONSTANTS,
  TEMPLATE_MARKETPLACE_CONSTANTS as CONFIG_TEMPLATE_MARKETPLACE_CONSTANTS,
  ADDON_CONSTANTS as CONFIG_ADDON_CONSTANTS,
  AUDITOR_CONSTANTS as CONFIG_AUDITOR_CONSTANTS,
  PROCESS_EXIT_CODES as CONFIG_PROCESS_EXIT_CODES,
  SAFE_RESTART_CONSTANTS as CONFIG_SAFE_RESTART_CONSTANTS,
  WEB_CONSTANTS as CONFIG_WEB_CONSTANTS,
  API_SECURITY_CONSTANTS as CONFIG_API_SECURITY_CONSTANTS,
  OWNER_AUTH_CONSTANTS as CONFIG_OWNER_AUTH_CONSTANTS,
  PROJECT_TICKET_CONSTANTS as CONFIG_PROJECT_TICKET_CONSTANTS,
} from '../../config/constants.js';

// Re-export the cross-domain constants for backend use
export const PROCESS_EXIT_CODES = CONFIG_PROCESS_EXIT_CODES;

/** Project tickets (specs/2026-09-28-project-tickets.md) — see config/constants.ts. */
export const PROJECT_TICKET_CONSTANTS = CONFIG_PROJECT_TICKET_CONSTANTS;

/**
 * Ticket autopilot (specs/2026-09-30-ticket-autopilot.md): a per-project switch
 * that wakes the project's driver (its team lead) to triage the backlog, with
 * brakes (one live triage, re-trigger cadence, daily budget) and phone-first
 * owner notifications (batched questions, one evening digest).
 */
export const TICKET_AUTOPILOT_CONSTANTS = {
	/** WorkItem type of the triage item the driver receives */
	TRIAGE_WORK_ITEM_TYPE: 'ticket_triage',
	/** `metadata.kind` of the triage item (also how a live one is found) */
	TRIAGE_METADATA_KIND: 'ticket_triage',
	/** Label a ticket carries while it waits on an answer from the owner */
	NEEDS_OWNER_LABEL: 'needs-owner',
	/** Log-line prefix holding the one-line question for the owner */
	OWNER_QUESTION_LOG_PREFIX: 'owner question: ',
	/** Max characters of an owner question */
	OWNER_QUESTION_MAX_CHARS: 280,
	/** How often the autopilot re-evaluates every enabled project (ms) */
	TICK_INTERVAL_MS: 5 * 60 * 1000,
	/** Re-trigger a triage for a project at most this often on the periodic tick (ms) */
	TRIAGE_MIN_INTERVAL_MS: 30 * 60 * 1000,
	/**
	 * A member going idle with nothing ready triggers a triage "immediately",
	 * but never sooner than this after the previous one (ms) — idle events
	 * repeat every few seconds and must not become a wake loop.
	 */
	IDLE_TRIGGER_MIN_INTERVAL_MS: 5 * 60 * 1000,
	/** A ticket already listed in a triage (and unchanged since) is listed again only after this long (ms) */
	TRIAGE_RELIST_AFTER_MS: 4 * 60 * 60 * 1000,
	/** A `ready` ticket untouched this long while someone is idle counts as "nobody takes it" (ms) */
	READY_STALE_MS: 24 * 60 * 60 * 1000,
	/** A triage item still queued (never picked up) after this long is cancelled and may be replaced (ms) */
	TRIAGE_STALE_QUEUED_MS: 6 * 60 * 60 * 1000,
	/** Max tickets listed in one triage brief (highest priority, then oldest first) */
	TRIAGE_MAX_TICKETS: 20,
	/** Max characters of a ticket description quoted in the triage brief */
	TRIAGE_DESCRIPTION_EXCERPT_CHARS: 300,
	/** Max characters of a member's role responsibility line in the triage brief */
	ROLE_RESPONSIBILITY_MAX_CHARS: 160,
	/**
	 * One-line responsibility of roles that ship without a `role.json`
	 * description (the brief falls back to these; a member's own
	 * `jobDescription` and a role's description win).
	 */
	ROLE_RESPONSIBILITY_FALLBACKS: {
		'tech-lead': 'Leads the team: technical decisions, review, delegation and owner communication',
		'team-leader': 'Leads the team: breaks goals down, delegates, reviews results and reports up',
		'content-strategist': 'Plans and writes content: articles, posts, copy and the images or visuals that go with them',
		researcher: 'Researches questions and sources, and writes up findings',
		'ux-designer': 'Designs user flows, wireframes and visual UI',
		'customer-support': 'Answers customer questions and troubleshoots their problems',
	} as Readonly<Record<string, string>>,
	/** Local hour (0-23) at or after which the daily digest is sent */
	DIGEST_HOUR_LOCAL: 21,
	/** Max tickets named per digest section (the rest are counted) */
	DIGEST_MAX_ITEMS_PER_SECTION: 8,
	/** Default daily budget (tokens) of the project's team agents when the owner sets none */
	DEFAULT_DAILY_BUDGET_TOKENS: 20_000_000,
	/** Default and bounds of in-progress tickets per member */
	DEFAULT_MAX_IN_FLIGHT_PER_MEMBER: 1,
	MAX_IN_FLIGHT_PER_MEMBER_LIMIT: 5,
	/** State file under CREWLY_HOME (debounce / notification bookkeeping, survives restarts) */
	STATE_FILENAME: 'ticket-autopilot-state.json',
	/** Env kill switch: `0` keeps the autopilot service from starting */
	ENV_SWITCH: 'CREWLY_TICKET_AUTOPILOT',
	// --- Autopilot stats and daily retro (specs/2026-10-03-autopilot-experiments.md) ---
	/** Default and largest range of `GET …/stats` and `…/runs` (days, today included) */
	STATS_DEFAULT_DAYS: 14,
	STATS_MAX_DAYS: 90,
	/** WorkItem type / `metadata.kind` of the daily retro the driver receives */
	RETRO_WORK_ITEM_TYPE: 'autopilot_retro',
	RETRO_METADATA_KIND: 'autopilot_retro',
	/** Local hour (0-23) at or after which yesterday's retro is scheduled */
	RETRO_HOUR_LOCAL: 9,
	/** Most ticket traces listed (and read for their numbers) in a daily retro brief */
	RETRO_BRIEF_TRACES: 25,
	/** A run's harness interventions from which the brief flags it for review */
	RETRO_REVIEW_INTERVENTIONS: 2,
	/** Most milestones (experiment cards closed, OKRs completed on the reviewed day) one retro reviews (#985) */
	RETRO_MAX_MILESTONES: 5,
	/** Wiki folder (inside the project vault) the retros are written to */
	RETRO_WIKI_DIR: 'llm-curated/autopilot-retros',
	/**
	 * `keep_because` the retro pages (daily and weekly) are written with. The
	 * vault's retention gate refuses a page without one, and the retro writers
	 * used to omit it — so no retro page was ever written (the WorkItem still
	 * reported success).
	 */
	RETRO_WIKI_KEEP_BECAUSE: 'reusable_method',
	/** Project (by name) harness-gap tickets are filed on */
	RETRO_HARNESS_PROJECT: 'Crewly',
	/**
	 * Hold on a harness-gap ticket until the owner approves it: triage skips
	 * it; only the retro card's answer removes it (not ask-owner --clear,
	 * not other decisions), and the digest does not list it as waiting.
	 */
	RETRO_PENDING_LABEL: 'retro-pending',
	/**
	 * Labels that keep a ticket out of triage by default (the owner or the
	 * driver parked it). Per project: `ticketAutopilot.skipLabels`.
	 */
	DEFAULT_SKIP_LABELS: ['parked', 'deferred'] as readonly string[],
	/** Max skip labels a project may configure */
	SKIP_LABELS_LIMIT: 20,
	/** Retro scheduling / check-in reads that fail are retried after this, doubling up to the max */
	RETRY_BACKOFF_MIN_MS: 30 * 60 * 1000,
	RETRY_BACKOFF_MAX_MS: 24 * 60 * 60 * 1000,
	/** Labels of a harness-gap ticket filed by a retro */
	RETRO_GAP_LABELS: ['harness-gap', 'from-retro'] as readonly string[],
	/**
	 * Roles that may self-claim a `harness-gap` ticket, and that make a team an
	 * engineering team (#1554). An explicit list: never substring matching.
	 */
	RETRO_ENGINEERING_ROLES: ['developer', 'backend-developer', 'frontend-developer', 'fullstack-dev', 'fullstack-developer', 'architect', 'qa-engineer'] as readonly string[],
	/** Most harness-gap tickets filed per day, across projects */
	RETRO_MAX_GAPS_PER_DAY: 3,
	/** Word overlap (Jaccard) at or above which a gap duplicates an open ticket / earlier gap */
	RETRO_DEDUPE_SIMILARITY: 0.6,
	/** How long filed gap titles are remembered for the dedupe (days) */
	RETRO_GAP_MEMORY_DAYS: 60,
	/** Longest retro summary / problem detail accepted (chars) */
	RETRO_SUMMARY_MAX_CHARS: 6_000,
	RETRO_DETAIL_MAX_CHARS: 1_000,
	/** Problem title bounds (chars) and most problems per retro */
	RETRO_TITLE_MIN_CHARS: 4,
	RETRO_TITLE_MAX_CHARS: 140,
	RETRO_MAX_PROBLEMS: 20,
	/** Problem classes */
	RETRO_CLASSES: ['agent_judgment', 'missing_skill', 'harness_gap', 'owner_dependency'] as readonly string[],
	/** Decision kind of the one card that approves a retro's harness-gap tickets */
	RETRO_DECISION_KIND: 'retro_harness_gaps',
	/** Decision kind of the card that asks the owner to confirm a goal's key results (specs/2026-12-28-goal-contract.md) */
	CONTRACT_DECISION_KIND: 'goal_key_results',
	CONTRACT_CONFIRM_LABEL: 'Confirm',
	CONTRACT_DECLINE_LABEL: 'Not these',
	/** How long the key results card waits before it settles as "not these" */
	CONTRACT_DECISION_DEADLINE_MS: 7 * 24 * 60 * 60 * 1000,
	/** Most key results one proposal carries */
	CONTRACT_MAX_PROPOSED: 6,
	/** Goal replans in a row with no confirmed key result moving before the owner is told */
	CONTRACT_STALE_REPLANS: 2,
	/** How long the owner has to answer it (the default, Skip, applies after) */
	RETRO_DECISION_DEADLINE_MS: 48 * 60 * 60 * 1000,
	/** Option labels of that card */
	RETRO_APPROVE_LABEL: 'Approve',
	RETRO_SKIP_LABEL: 'Skip',
	// --- Weekly cross-team retro (#985): the orchestrator reviews the week's daily retros ---
	/** `metadata.kind` of the weekly retro WorkItem (same WorkItem type as the daily retro) */
	WEEKLY_RETRO_METADATA_KIND: 'autopilot_weekly_retro',
	/** Local weekday (0 = Sunday) on or after which, at RETRO_HOUR_LOCAL, the previous ISO week's retro is scheduled */
	WEEKLY_RETRO_WEEKDAY_LOCAL: 1,
	/** Global-vault folder the weekly retros are written to */
	WEEKLY_RETRO_WIKI_DIR: 'llm-curated/autopilot-retros/weekly',
	/** Most projects listed in detail in the weekly brief (the rest are counted) */
	WEEKLY_RETRO_MAX_PROJECTS_IN_BRIEF: 12,
	/** How long filed daily retros are remembered (days) — the weekly retro reads them */
	RETRO_FILED_MEMORY_DAYS: 60,
	// --- Goal replan (specs/2026-10-04-autopilot-goal-replan.md) ---
	/** WorkItem type / `metadata.kind` of the goal replan the driver receives when nothing is left to triage */
	REPLAN_WORK_ITEM_TYPE: 'goal_replan',
	REPLAN_METADATA_KIND: 'goal_replan',
	/**
	 * Largest explicit `replansPerDay` (0 = off). Absent, the speed mode's
	 * daily cap applies ({@link TICKET_AUTOPILOT_CONSTANTS.SPEED_MODES}).
	 */
	REPLANS_PER_DAY_LIMIT: 12,
	/**
	 * Safety ceiling on ALL goal replans of a local day, productive or not
	 * (CREW-265). The daily cap (`replansPerDay` / the mode's
	 * `replansPerDayCap`) counts only replans that opened no tickets, so an
	 * autopilot whose replans keep producing work keeps going; this ceiling
	 * still stops a runaway loop. Never below the daily cap itself.
	 */
	REPLAN_HARD_CEILING_PER_DAY: 16,
	/** Tickets closed (done / cancelled) this many days back are listed in the replan brief */
	REPLAN_CLOSED_LOOKBACK_DAYS: 7,
	/** Most closed tickets listed in the replan brief */
	REPLAN_MAX_CLOSED_TICKETS: 20,
	/** Most characters of goal text quoted in the replan brief */
	REPLAN_GOAL_MAX_CHARS: 2_000,
	/** Most goals.md entries quoted (newest first) */
	REPLAN_GOAL_MAX_ENTRIES: 3,
	/** Most open experiment cards listed in the replan brief */
	REPLAN_MAX_EXPERIMENTS: 5,
	/**
	 * A replan still live (any live status) after this many hours is expired:
	 * cancelled where the pool allows it, and never counted as live again, so
	 * it cannot hold triage forever. Default and bounds of `replanTtlHours`.
	 */
	DEFAULT_REPLAN_TTL_HOURS: 4,
	/** Idle and empty: a replan waits at least this long after the last one (ms; keeps it from looping) */
	IDLE_REPLAN_DEBOUNCE_MS: 10 * 60 * 1000,
	/** Dated work (deferred ticket, work blocked until a time) due further ahead than this does not hold a goal replan back (ms) */
	DATED_WORK_HORIZON_MS: 24 * 60 * 60 * 1000,
	REPLAN_TTL_HOURS_LIMIT: 48,
	/** A live replan older than this stops holding triage once there are tickets to triage (ms) */
	REPLAN_YIELD_AFTER_MS: 60 * 60 * 1000,
	/*
	 * After a replan that opened no tickets the next one waits for the speed
	 * mode's `emptyReplanRetry` (1 h / next day / next week). Reset by a new
	 * goal / OKR or a new ticket.
	 */
	/** Goals-log entries older than this are not an active goal (days); OKRs keep their own status */
	REPLAN_GOAL_ACTIVE_DAYS: 30,
	// --- Speed modes (specs/2026-10-04-autopilot-speed-modes.md) ---
	/** Speed modes, slowest last */
	SPEED_MODE_NAMES: ['rush', 'normal', 'chill'] as readonly string[],
	/** Mode of a project that never set one (every project before speed modes) */
	DEFAULT_SPEED_MODE: 'normal',
	/**
	 * What each mode supplies. Explicit settings win: `dailyBudgetTokens`
	 * (and boosts) over the mode's budget, `replansPerDay` over its daily cap.
	 *
	 * - `replanMinGapMs` — a replan never starts sooner than this after the last one
	 * - `replansPerDayCap` — hard cap per local day (the safety brake)
	 * - `selfReviewEveryMs` — cadence of the driver's self-review
	 * - `emptyReplanRetry` — after a replan that opened no tickets: retry this
	 *   many hours later, or on the local day this many days after the replan's day
	 * - `dailyBudgetTokens` — the budget when the project sets none
	 */
	SPEED_MODES: {
		rush: {
			replanMinGapMs: 60 * 60 * 1000,
			replansPerDayCap: 12,
			selfReviewEveryMs: 60 * 60 * 1000,
			emptyReplanRetry: { unit: 'hours', amount: 1 },
			dailyBudgetTokens: 50_000_000,
			stallAfterMs: 10 * 60 * 1000,
		},
		normal: {
			replanMinGapMs: 3 * 60 * 60 * 1000,
			replansPerDayCap: 4,
			selfReviewEveryMs: 24 * 60 * 60 * 1000,
			emptyReplanRetry: { unit: 'days', amount: 1 },
			dailyBudgetTokens: 20_000_000,
			stallAfterMs: 20 * 60 * 1000,
		},
		chill: {
			replanMinGapMs: 0,
			replansPerDayCap: 1,
			selfReviewEveryMs: 7 * 24 * 60 * 60 * 1000,
			emptyReplanRetry: { unit: 'days', amount: 7 },
			dailyBudgetTokens: 8_000_000,
			stallAfterMs: 60 * 60 * 1000,
		},
	} as Readonly<Record<'rush' | 'normal' | 'chill', Readonly<{
		replanMinGapMs: number;
		replansPerDayCap: number;
		selfReviewEveryMs: number;
		emptyReplanRetry: Readonly<{ unit: 'hours' | 'days'; amount: number }>;
		dailyBudgetTokens: number;
		/**
		 * Stalled work: an in-progress ticket whose assignee has sat idle
		 * (registered, no turn running) with no ticket / WorkItem change for
		 * this long gets its brief re-delivered; after
		 * STALL_MAX_REDELIVERIES it goes back to ready for the next idle member.
		 */
		stallAfterMs: number;
	}>>>,
	/** WorkItem type / `metadata.kind` of the driver's self-review */
	SELF_REVIEW_WORK_ITEM_TYPE: 'autopilot_self_review',
	SELF_REVIEW_METADATA_KIND: 'autopilot_self_review',
	/** A self-review still live after this long no longer holds the next one (a queued one is cancelled) */
	SELF_REVIEW_LIVE_MAX_MS: 2 * 60 * 60 * 1000,
	/** Longest self-review field accepted (chars) */
	SELF_REVIEW_FIELD_MAX_CHARS: 600,
	/** Self-reviews kept per project (newest last) */
	SELF_REVIEW_HISTORY: 10,
	/** Most characters of the goal quoted in the self-review brief */
	SELF_REVIEW_GOAL_MAX_CHARS: 800,
	/** A self-review older than this is not shown in the evening digest */
	SELF_REVIEW_DIGEST_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/** Added to the budget-paused notice when no spend cap covers the team (`<team>` is replaced) */
	NO_TEAM_CAP_NOTE: 'This budget only pauses the autopilot: no spend cap is set for <team>, so its other work (scheduled tasks, follow-ups after a task) is not stopped. Reply `set team cap for <team> to 50M` to stop it all at a limit.',
	/** Stop reasons (why the autopilot is not producing work), most decisive first */
	STOP_REASONS: ['paused', 'budget_reached', 'system_error', 'stalled_work', 'waiting_on_owner', 'no_ideas', 'daily_replan_cap', 'waiting_for_replan'] as readonly string[],
	/** Failed project WorkItems this recent count as a system error (ms) */
	STOP_SYSTEM_ERROR_LOOKBACK_MS: 6 * 60 * 60 * 1000,
	/** An autopilot WorkItem still queued this long is stuck delivery (a system error, ms) */
	STOP_STUCK_DELIVERY_MS: 60 * 60 * 1000,
	/** Re-deliveries of a stalled ticket's brief before it goes back to ready (unassigned) */
	STALL_MAX_REDELIVERIES: 2,
	/** The metric line of a replan ticket (`Metric: <goal metric> → <expected effect>`) */
	METRIC_LINE_PREFIX: 'Metric: ',
	/** Shortest metric reference accepted (chars) */
	METRIC_MIN_CHARS: 5,
	/** Longest metric reference accepted (chars) */
	METRIC_MAX_CHARS: 300,
	/** How often the owner's speed DM command re-reads the project names (ms) */
	SPEED_PROJECT_CACHE_REFRESH_MS: 60 * 1000,
} as const;

/**
 * Safe restart: drain in-flight agent turns before a shutdown kills the PTYs,
 * and resume the ones that were cut off after the next boot.
 *
 * The shared budget (drain timeout, env override, supervisor margin) lives in
 * `config/constants.ts` so the CLI and the systemd unit read the same numbers;
 * the rest is backend-only.
 */
export const SAFE_RESTART = {
	...CONFIG_SAFE_RESTART_CONSTANTS,
	/** How often the drain re-checks whether any agent is still mid-turn (ms) */
	DRAIN_POLL_INTERVAL_MS: 2_000,
	/** How often the drain repeats its "still waiting on …" log line (ms) */
	DRAIN_LOG_INTERVAL_MS: 15_000,
	/**
	 * A turn is over once the PTY has been quiet this long and shows no
	 * "esc to interrupt" status bar (ms). Claude Code and Codex repaint a
	 * ticking timer while working, so a quiet screen means a resting agent.
	 */
	TURN_QUIET_MS: 15_000,
	/** A delivery younger than this is always treated as in progress (ms) */
	TURN_START_GRACE_MS: 5_000,
	/** Trailing screen lines inspected for the busy status bar */
	PROBE_TAIL_LINES: 15,
	/** Open messages kept per session (oldest dropped beyond this) */
	MAX_OPEN_MESSAGES_PER_SESSION: 5,
	/** Sessions whose last delivered message is remembered (labels runtime-started turns) */
	MAX_LAST_DELIVERED_SESSIONS: 500,
	/** Characters of the delivered text kept as a preview */
	PREVIEW_CHARS: 160,
	/** File under CREWLY_HOME holding turns cut off by the last shutdown */
	INTERRUPTED_TURNS_FILE: 'interrupted-turns.json',
	/** Interrupted turns older than this are not resumed (ms) */
	INTERRUPTED_TURN_MAX_AGE_MS: 6 * 60 * 60 * 1000,
	/** How long the resumer waits for the orchestrator to become active (ms) */
	RESUME_ORC_READY_TIMEOUT_MS: 10 * 60 * 1000,
	/** Poll interval while waiting for the orchestrator to become active (ms) */
	RESUME_ORC_POLL_MS: 5_000,
	/**
	 * Resume note sent once to an agent whose work a restart cut off;
	 * `{work}` is the ticket (TKT-194) or "this request".
	 */
	RESUME_NOTICE_TEMPLATE: 'Crewly restarted while you were working on {work}. Continue where you left off and deliver.',
	/** `{work}` when no ticket is known */
	RESUME_DEFAULT_WORK_LABEL: 'this request',
	/** Matches a resume note at the start of a message (so notes never stack) */
	RESUME_NOTICE_PATTERN: /^Crewly restarted while you were working on [^\n]*?\. Continue where you left off and deliver\.[^\n]*\n?/,
	/** Line that introduces the original message under a resume note */
	RESUME_ORIGINAL_HEADER: 'The message you were handling:',
	/** Line that introduces an owner promise under a resume note */
	RESUME_PROMISE_HEADER: 'You promised the owner:',
} as const;

/**
 * Runtime turn state (specs/2026-10-02-restart-busy-and-resume.md): whether
 * an agent is mid-turn according to its runtime (Claude Code hooks and
 * transcript), not according to screen output.
 */
export const TURN_STATE_CONSTANTS = {
	/** An active turn with no hook event for this long (and nothing open) is no longer trusted (ms) */
	HOOK_SILENCE_MS: 10 * 60 * 1000,
	/** An open tool call or a running subagent / background task expires after this (ms) */
	OPEN_WORK_MAX_MS: 60 * 60 * 1000,
	/**
	 * A background subagent / fork whose transcript has not grown for this long,
	 * while the agent's own turn is over, is stalled: it stops counting as busy
	 * and the agent is told (ms). Pia's fork died after 2 minutes and the agent
	 * stayed "busy" for the full OPEN_WORK_MAX_MS (2026-10-12).
	 */
	BACKGROUND_STALL_MS: 10 * 60 * 1000,
	/** Progress probes (a directory read plus a few stats) are reused for this long (ms) */
	BACKGROUND_PROBE_CACHE_MS: 30_000,
	/** How often the stalled-background watchdog looks (ms) */
	BACKGROUND_WATCHDOG_INTERVAL_MS: 60_000,
	/** After a delivery, wait this long for the runtime to report the turn started (ms) */
	DELIVERY_START_MS: 2 * 60 * 1000,
	/** A transcript that says "mid-turn" counts only if it changed within this window (ms) */
	TRANSCRIPT_FRESH_MS: 10 * 60 * 1000,
	/** Re-check interval for end-of-turn settling skipped while background work runs (ms) */
	SETTLE_RECHECK_MS: 60_000,
	/** Clock slack between a Stop hook and the transcript's own turn-end entry (ms) */
	TRANSCRIPT_LAG_MS: 30_000,
	/** Accepted SessionStart sources from the hook */
	SESSION_START_SOURCES: ['startup', 'resume', 'clear', 'compact'],
	/** How long a located transcript path is reused before re-resolving (ms) */
	LOCATOR_CACHE_MS: 60_000,
	/** Bytes read from the end of a transcript */
	TRANSCRIPT_TAIL_BYTES: 512 * 1024,
	/** Sessions tracked in memory (oldest dropped beyond this) */
	MAX_TRACKED_SESSIONS: 500,
	/** Open tool calls / subagents remembered per session */
	MAX_OPEN_PER_SESSION: 64,
	/** Accepted toolUseId / agentId values from the hook */
	ID_PATTERN: /^[A-Za-z0-9_-]{1,128}$/,
	/** Gemini CLI's busy footer ("esc to cancel, 12s"); only read for Gemini sessions */
	GEMINI_BUSY_MARKER: 'esc to cancel',
} as const;
export const AGENT_IDENTITY_CONSTANTS = CONFIG_AGENT_IDENTITY_CONSTANTS;
export const TIMING_CONSTANTS = CONFIG_TIMING_CONSTANTS;
export const MEMORY_CONSTANTS = CONFIG_MEMORY_CONSTANTS;
export const CONTINUATION_CONSTANTS = CONFIG_CONTINUATION_CONSTANTS;
export const ORCHESTRATOR_RESTART_CONSTANTS = CONFIG_ORCHESTRATOR_RESTART_CONSTANTS;
export const AGENT_SUSPEND_CONSTANTS = CONFIG_AGENT_SUSPEND_CONSTANTS;
export const VERSION_CHECK_CONSTANTS = CONFIG_VERSION_CHECK_CONSTANTS;
export const AUTO_UPDATE_CONSTANTS = CONFIG_AUTO_UPDATE_CONSTANTS;
export const CLOUD_DISCONNECT_NOTICE_CONSTANTS = CONFIG_CLOUD_DISCONNECT_NOTICE_CONSTANTS;
export const AGENT_HEARTBEAT_MONITOR_CONSTANTS = CONFIG_AGENT_HEARTBEAT_MONITOR_CONSTANTS;
export const ORCHESTRATOR_HEARTBEAT_CONSTANTS = CONFIG_ORCHESTRATOR_HEARTBEAT_CONSTANTS;
export const WEB_CONSTANTS = CONFIG_WEB_CONSTANTS;
export const ADDON_CONSTANTS = CONFIG_ADDON_CONSTANTS;
export const AUDITOR_CONSTANTS = CONFIG_AUDITOR_CONSTANTS;
export const API_SECURITY_CONSTANTS = CONFIG_API_SECURITY_CONSTANTS;
/** Owner authentication (#999, specs/2026-10-03-owner-auth.md) — see config/constants.ts. */
export const OWNER_AUTH_CONSTANTS = CONFIG_OWNER_AUTH_CONSTANTS;

// Re-export specific constants that the backend needs from the main config
export const ORCHESTRATOR_SESSION_NAME = CONFIG_CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME;
export const ORCHESTRATOR_ROLE = 'orchestrator';

/**
 * Tools removed from a role's Claude Code session at launch (--disallowedTools),
 * on top of the plan-mode pair every agent gets. Keyed by role id so other roles
 * (for example team leaders) can opt in later; a role with no entry is unchanged.
 *
 * Orchestrator (#1539): "delegate, never implement" is enforced by tool removal,
 * not only by the prompt. Bash and Read stay: skills run through Bash and Read is
 * for status awareness. MCP servers use the server-level form (`mcp__<server>`),
 * which Claude Code accepts and which covers every tool the server exposes.
 */
export const ROLE_DISALLOWED_TOOLS: Readonly<Record<string, readonly string[]>> = {
	[ORCHESTRATOR_ROLE]: [
		'Edit',
		'Write',
		'NotebookEdit',
		'WebFetch',
		'WebSearch',
		'mcp__playwright',
		'mcp__chrome-devtools',
	],
};
export const ORCHESTRATOR_WINDOW_NAME = 'Crewly Orchestrator';
export const AGENT_INITIALIZATION_TIMEOUT = 90000;
export const CLAUDE_INITIALIZATION_TIMEOUT = 45000;

// Merge cross-domain constants with backend-specific extensions
export const CREWLY_CONSTANTS = {
	...CONFIG_CREWLY_CONSTANTS,
	// Backend-specific extensions
	INIT_SCRIPTS: {
		CLAUDE: 'initialize_claude.sh',
	},
} as const;

/**
 * Checking a skill request's claimed agent identity against the process it
 * came from. Skills send `X-Agent-Session` (from CREWLY_SESSION_NAME) and
 * `X-Agent-Pid` (the skill shell's pid); on loopback the backend walks that
 * pid's parents to the agent PTY it belongs to.
 */
export const AGENT_ORIGIN_CONSTANTS = {
	SESSION_HEADER: 'x-agent-session',
	PID_HEADER: 'x-agent-pid',
	/** Set on a corrected request: the session the shell claimed */
	CLAIMED_SESSION_HEADER: 'x-agent-session-claimed',
	/** Longest parent chain walked from the skill shell */
	MAX_ANCESTRY_DEPTH: 64,
	/** Give up on the process lookup after this long and keep the claimed identity */
	LOOKUP_TIMEOUT_MS: 1500,
	/** One skill run makes several calls from the same shell pid */
	RESULT_CACHE_TTL_MS: 30_000,
	RESULT_CACHE_MAX_ENTRIES: 500,
	/** The same mismatch is logged at most this often */
	WARN_THROTTLE_MS: 10 * 60 * 1000,
	/** Command line of Codex's shared background app server (`codex app-server --listen unix:// --managed-daemon`) */
	SHARED_DAEMON_ARGS_RE: /\bapp-server\b.*--(?:managed-daemon|listen)\b/,
	PS_MAX_BUFFER_BYTES: 16 * 1024 * 1024,
} as const;

// Environment variable names (duplicated from config/constants.ts for backend use)
export const ENV_CONSTANTS = {
	/** PTY session name used for agent identity and heartbeat tracking */
	CREWLY_SESSION_NAME: 'CREWLY_SESSION_NAME',
	CREWLY_ROLE: 'CREWLY_ROLE',
	/** Base URL for the Crewly backend API (used by orchestrator bash skills) */
	CREWLY_API_URL: 'CREWLY_API_URL',
	/** Gemini API key for embedding-based knowledge search */
	GEMINI_API_KEY: 'GEMINI_API_KEY',
	/** Project path for auto-injecting into memory skill calls (#187) */
	CREWLY_PROJECT_PATH: 'CREWLY_PROJECT_PATH',
	/** Enable Claude Code telemetry for token tracking */
	CLAUDE_CODE_ENABLE_TELEMETRY: 'CLAUDE_CODE_ENABLE_TELEMETRY',
	/** #222: Absolute path to the Crewly installation directory (where config/skills/ lives) */
	CREWLY_INSTALL_DIR: 'CREWLY_INSTALL_DIR',
	/**
	 * Explicit working directory for the orchestrator's PTY. When unset the
	 * orchestrator starts in the first assigned project path, then CREWLY_HOME —
	 * never in the package install dir or the server's process.cwd().
	 */
	CREWLY_ORC_CWD: 'CREWLY_ORC_CWD',
} as const;

// Agent-specific timeout values (in milliseconds)
export const AGENT_TIMEOUTS = {
	ORCHESTRATOR_INITIALIZATION: 120000, // 2 minutes for orchestrator
	REGULAR_AGENT_INITIALIZATION: 75000, // 75 seconds for regular agents
	/** #227: Extended timeout for Claude Code — PI protection evaluation takes 2-3 min */
	CLAUDE_CODE_INITIALIZATION: 300000, // 5 minutes for Claude Code agents
	/** #252: Watchdog timeout — if agent is still in 'starting' state after this period, mark as error */
	STARTING_WATCHDOG: 300000, // 5 minutes
} as const;

// Crewly in Chrome constants for Chrome Extension WebSocket bridge
export const BROWSER_BRIDGE_CONSTANTS = {
	/** WebSocket server path for Chrome Extension connections */
	WS_PATH: '/ws/browser',
	/** Default timeout for commands sent to Chrome Extension (ms) */
	COMMAND_TIMEOUT_MS: 30000,
	/** Extra time the relay waits beyond a caller-requested wait timeout (ms) */
	REQUESTED_TIMEOUT_MARGIN_MS: 5000,
	/** Upper bound for a caller-requested command timeout, margin included (ms) */
	MAX_COMMAND_TIMEOUT_MS: 180000,
	/**
	 * Timeout for screenshot / full-page-screenshot (ms). Capturing a heavy
	 * page (Slack web, long feeds) and relaying a multi-MB base64 image takes
	 * well beyond the 30 s default; the shorter limit made them look like a
	 * missing browser (crewly#1080).
	 */
	SCREENSHOT_TIMEOUT_MS: 90000,
	/**
	 * Per-tab dispatch (1 agent : 1 tab) — see
	 * `.crewly/specs/crewly-in-chrome-per-tab-fix-2026-04-25.md`.
	 */
	/** Hard cap on concurrent agent→tab bindings. POST /api/browser/bind returns 503 above this. */
	TAB_BIND_HARD_CAP: 50,
	/** Soft warning threshold — log + alert when crossed, but bind still succeeds. */
	TAB_BIND_SOFT_WARN: 25,
	/** Default TTL for an idle binding in minutes (configurable via CREWLY_TAB_BIND_TTL_MINUTES). */
	TAB_BIND_TTL_MINUTES: 30,
	/** Cadence of the orphan/TTL sweep timer in milliseconds. */
	TAB_BIND_SWEEP_MS: 60 * 1000,
	/**
	 * Minutes an agent's tab may sit untouched after its turn ended before it
	 * is closed (env `CREWLY_TAB_IDLE_CLOSE_MINUTES`; 0 disables). The agent
	 * working again, or touching the tab, resets the clock.
	 */
	TAB_IDLE_CLOSE_MINUTES: 10,
	/** Default tabId on a 503 retry hint (milliseconds the skill should back off). */
	TAB_BIND_RETRY_AFTER_MS: 30000,
	/**
	 * Logged reason when tab-inventory reconcile closes a tab: this backend
	 * created it and no agent has it bound any more. Reconcile never closes a
	 * Crewly tab this backend did not create (it may be another client's).
	 */
	RECONCILE_CLOSE_REASON_OWN_UNBOUND: 'own_unbound_tab',
	/** Longest agent goal forwarded to the extension banner and the live view. */
	MAX_AGENT_GOAL_LENGTH: 200,
} as const;

/**
 * Crewly Cloud Relay proxy constants for browser instance lifecycle hygiene.
 * Used by `BrowserProxyService` to keep its in-memory instances Map free of
 * stale entries when the relay drops a `disconnected` event or when the user
 * reinstalls the extension (fresh `instanceId` UUID — old one would otherwise
 * linger forever).
 *
 * See `.crewly/specs/browser-ext-stale-status-fix-2026-04-30.md`.
 */
export const BROWSER_PROXY_CONSTANTS = {
	/** Cadence of the wall-clock TTL sweep (ms). Every interval the service
	 *  walks `this.instances` and purges entries whose `lastSeenAt` exceeds
	 *  `STALE_PURGE_THRESHOLD_MS`. */
	SWEEP_INTERVAL_MS: 60_000,
	/** Inactivity threshold (ms) after which an instance is considered stale
	 *  and purged by the sweep. 5 min is generous enough to tolerate transient
	 *  relay/network blips without prematurely evicting a live ext connection
	 *  (heartbeat fires every 25s, so 5 min = ~12 missed heartbeats). */
	STALE_PURGE_THRESHOLD_MS: 5 * 60_000,
	/** Re-issue `list_browsers` to the relay every Nth heartbeat tick.
	 *  Defensive sync against missing `browser_event:updated` pushes from
	 *  the cloud relay. With heartbeat at 25s and N=8, refresh fires every
	 *  ~200s — comfortably under STALE_PURGE_THRESHOLD_MS (300s) so a live
	 *  ext that is mid-refresh never crosses the purge boundary.
	 *  Boundary math: register@T0 → first refresh@T0+200s → next sweep
	 *  evaluates lastSeenAt at most 200s old → far below 300s threshold. */
	LIST_REFRESH_EVERY_N_HEARTBEATS: 8,
	/**
	 * Deadline (ms) for receiving a `heartbeat_ack` from the relay after a
	 * `heartbeat` is sent. If no ack arrives within this window the relay
	 * socket is treated as dead/half-open and the proxy reconnects proactively
	 * rather than riding the socket until the relay's 180s `4002` eviction.
	 *
	 * Set to 2x the 25s heartbeat interval (50s): comfortably above one RTT on
	 * slow networks (avoids false reconnects) yet well under the relay's 180s
	 * timeout (so the backend never churns drop→re-register→count:0 every
	 * ~3min). Liveness invariant — see the long-term browser-relay fix design.
	 */
	HEARTBEAT_ACK_DEADLINE_MS: 50_000,
} as const;

// Agent runtime types
export const RUNTIME_TYPES = {
	CLAUDE_CODE: 'claude-code',
	GEMINI_CLI: 'gemini-cli',
	CODEX_CLI: 'codex-cli',
	/** OpenCode (opencode.ai) — open-source TUI coding agent, issue #306 */
	OPENCODE_CLI: 'opencode-cli',
	/**
	 * Google Antigravity CLI (`agy`), the successor to Gemini CLI for
	 * individual users. Driven only with a Gemini API key — see
	 * specs/antigravity-runtime.md for why account (OAuth) login is refused.
	 */
	ANTIGRAVITY_CLI: 'antigravity-cli',
	CREWLY_AGENT: 'crewly-agent',
} as const;

/**
 * The canonical managed binary name for the Crewly Agent runtime.
 *
 * After PR #599 (Plan A) the agent reasoning loop lives in the standalone
 * `crewly-agent` npm package; OSS spawns it as a subprocess. This is the
 * default value of `settings.general.runtimeCommands['crewly-agent']` and the
 * command `resolveRuntimeCommand()` returns (no shell) when no genuine custom
 * shell command is configured.
 */
export const CREWLY_AGENT_MANAGED_COMMAND = 'crewly-agent' as const;

/**
 * Legacy / sentinel values for `runtimeCommands['crewly-agent']` that must NOT
 * be treated as real shell commands.
 *
 * `'crewly-agent-in-process'` was the factory default before PR #599 switched
 * the runtime to an external binary. It is not a real executable — when shelled
 * out via `sh -lc` it fails with exit-127 (issue #693). Any value listed here is
 * recognized as "use the managed default binary" and is rewritten to
 * `CREWLY_AGENT_MANAGED_COMMAND` on settings load (migration) and at command
 * resolution time (defensive guard).
 */
export const LEGACY_CREWLY_AGENT_SENTINELS = ['crewly-agent-in-process'] as const;

/** Error patterns indicating non-recoverable failures (e.g. missing CLI binary) that should not be retried. */
export const NON_RECOVERABLE_ERROR_PATTERNS = ['command not found', 'not installed', 'No such file'] as const;

// PTY session constants
export const PTY_CONSTANTS = {
	MAX_DATA_LISTENERS: 100,
	MAX_EXIT_LISTENERS: 50,
	DEFAULT_MAX_HISTORY_SIZE: 10 * 1024 * 1024, // 10MB
	DEFAULT_SCROLLBACK: 5000,
	DEFAULT_COLS: 80,
	DEFAULT_ROWS: 24,
	MAX_RESIZE_COLS: 1000,
	MAX_RESIZE_ROWS: 1000,
	/** Delay before escalating from SIGTERM to SIGKILL in forceKill (ms) */
	FORCE_KILL_ESCALATION_DELAY: 500,
	/** Delay before escalating from SIGTERM to SIGKILL in forceDestroyAll (ms) */
	FORCE_DESTROY_ESCALATION_DELAY: 1000,
	/** Minimum non-whitespace characters in stripped PTY output to count as meaningful activity.
	 * Set to 8 to filter out Gemini CLI TUI noise (cursor movements, spinner chars, single-char
	 * redraws) that have 1-5 residual chars after ANSI stripping. Real output (tool results,
	 * response text, bash output) is always longer. */
	MIN_MEANINGFUL_OUTPUT_BYTES: 8,
	/** Minimum time (ms) an agent must remain in_progress before emitting busy/idle events */
	MIN_BUSY_DURATION_MS: 10000,
	/**
	 * Cadence of the orphan-PTY reaper sweep (ms).
	 *
	 * The reaper walks the live sessionName→PtySession registry and tears down
	 * any PTY whose owning session is no longer active (killed, exited, or whose
	 * child shell has died) but which was never routed through centralized
	 * teardown — a defensive backstop against `/dev/ptmx` + `/dev/ttysNNN` FD
	 * accumulation (the 6-day backend that leaked 319 orphaned master FDs).
	 * 5 minutes is frequent enough to bound leakage well under the open-file
	 * ceiling yet cheap (an O(n) walk over a handful of sessions).
	 */
	ORPHAN_REAPER_INTERVAL_MS: 5 * 60 * 1000,
} as const;

/**
 * Control-plane guard for Claude Code agent sessions (Request 72c9427a,
 * specs/2026-09-24-control-plane-isolation.md Part 3).
 *
 * The backend writes a per-session settings file (permissions.deny + a
 * PreToolUse Bash hook) and passes it with `--settings`, so an agent cannot
 * edit the files that stop, start and configure agents. All paths are
 * relative to the root named by the group: CREWLY_HOME (`~/.crewly`), the
 * install root (the Crewly package / checkout), or the agent's project path.
 */
export const CONTROL_PLANE_GUARD_CONSTANTS = {
	/** Backend env var; `0` turns the guard off for every session launched by this backend. */
	KILL_SWITCH_ENV: 'CREWLY_CONTROL_PLANE_GUARD',
	/** Value of KILL_SWITCH_ENV that disables the guard. Any other value (or unset) keeps it on. */
	KILL_SWITCH_OFF_VALUE: '0',
	/** Directory under CREWLY_HOME that holds the generated per-session files. */
	RUNTIME_DIR: 'runtime/control-plane',
	/** Suffix of the generated Claude Code settings file (`<session><suffix>`). */
	SETTINGS_FILE_SUFFIX: '.settings.json',
	/** Suffix of the protected-paths list the Bash hook reads (`<session><suffix>`). */
	PATHS_FILE_SUFFIX: '.paths',
	/** The PreToolUse Bash hook, relative to the install root. */
	HOOK_SCRIPT: 'config/hooks/control-plane-guard/pretooluse-bash.sh',
	/** CLI flag the settings file is passed with. */
	SETTINGS_FLAG: '--settings',
	/** Claude Code tool the PreToolUse hook is attached to. */
	HOOK_TOOL_MATCHER: 'Bash',
	/**
	 * Write-protected directories under CREWLY_HOME (whole subtree).
	 *
	 * `teams` is deliberately NOT here (WorkItem 70e54fbc / #798 review):
	 * specs/2026-09-24-control-plane-isolation.md Part 2 protects only
	 * `teams/*\/config.json`, not the whole subtree. A team directory also
	 * holds `norms/`, `wiki/`, `prompts/`, `sops/` and `cron-tasks.json` —
	 * files agents write routinely (`remember`, `record-learning`,
	 * norm/SOP authoring, follow-up scheduling). Blanket-protecting `teams`
	 * would block all of that. See TEAM_CONFIG_FILE_NAME below for how the
	 * narrower rule is built (one entry per existing team, resolved at
	 * guard-prep time since the hook needs literal paths, not globs).
	 */
	CREWLY_HOME_DIRS: ['triggers', 'runtime/control-plane', 'runtime/credential-guard', 'runtime/autorun-approvals'],
	/**
	 * Directory under CREWLY_HOME holding one subdirectory per team, each
	 * expected to contain a `config.json` (see TEAM_CONFIG_FILE_NAME).
	 */
	TEAMS_DIR_NAME: 'teams',
	/** File name, within each team's directory, that the guard protects. */
	TEAM_CONFIG_FILE_NAME: 'config.json',
	/** Write-protected files under CREWLY_HOME. */
	CREWLY_HOME_FILES: [
		'recurring-checks.json',
		'one-time-checks.json',
		'scheduled-messages.json',
		'settings.json',
		'runtime-pids.json',
		'session-state.json',
		'api-token',
		// "Always allow this" grants: an agent must not be able to grant itself.
		'permission-grants.json',
	],
	/** Files under CREWLY_HOME that agents must not read with the built-in tools either. */
	CREWLY_HOME_READ_DENIED_FILES: ['api-token'],
	/** Write-protected directories under the install root (whole subtree). */
	INSTALL_DIRS: [
		'config/skills/orchestrator/stop-agent',
		'config/skills/orchestrator/start-agent',
		'config/skills/orchestrator/terminate-agent',
		'config/skills/orchestrator/stop-team',
		'config/skills/orchestrator/start-team',
		'config/skills/orchestrator/restart-crewly',
		'config/skills/orchestrator/upgrade-crewly',
		'config/hooks/control-plane-guard',
		// #815: the agent-status hook runs on every tool call; an agent must not
		// be able to silence or rewrite it.
		'config/hooks/agent-status',
		// #852: the subagent guard; an agent must not be able to switch it off.
		'config/hooks/subagent-guard',
		// The credential guard (specs/2026-10-04-agent-credential-isolation.md).
		'config/hooks/credential-guard',
		// The live-checkout guard: an agent must not be able to switch it off.
		'config/hooks/live-checkout-guard',
		// The destructive-git guard: an agent must not be able to switch it off.
		'config/hooks/destructive-git-guard',
		// The skill-text guard: an agent must not be able to switch it off.
		'config/hooks/skill-text-guard',
		// The permission-ask hook: an agent must not be able to answer for the owner.
		'config/hooks/agent-permission',
		'dist',
	],
	/** Write-protected files under the install root. */
	INSTALL_FILES: ['config/skills/_common/lib.sh'],
	/** Write-protected directories under the agent's project path (whole subtree). */
	PROJECT_DIRS: ['.claude/agents', '.crewly/triggers'],
} as const;

/**
 * Live-checkout guard: agents may not change the checkout the running Crewly
 * is built from (git state changes or file edits). Incident 2026-10-08/09: an
 * agent switched branches in it and the next restart refused to start.
 */
export const LIVE_CHECKOUT_GUARD_CONSTANTS = {
	/** Backend env var; `0` turns the guard off for sessions launched by this backend. */
	KILL_SWITCH_ENV: 'CREWLY_LIVE_CHECKOUT_GUARD',
	/** Value of KILL_SWITCH_ENV that disables the guard. */
	KILL_SWITCH_OFF_VALUE: '0',
	/** The hook script (node), relative to the install root. */
	HOOK_SCRIPT: 'config/hooks/live-checkout-guard/guard.mjs',
	/** Claude Code tools the hook is attached to. */
	CLAUDE_MATCHER: 'Bash|Edit|Write|MultiEdit|NotebookEdit',
	/** Codex tools the hook is attached to (shell, plus its patch tool). */
	CODEX_MATCHER: 'Bash|apply_patch|Edit|Write',
} as const;

/**
 * Destructive-git guard: blocks force-push, push to main/master, reset --hard,
 * clean -f, branch -D, checkout . and restore . in an agent's Bash tool, so an
 * agent cannot destroy its own unmerged work.
 */
export const DESTRUCTIVE_GIT_GUARD_CONSTANTS = {
	/** Backend env var; `0` turns the guard off for sessions launched by this backend (the owner/TL override). */
	KILL_SWITCH_ENV: 'CREWLY_DESTRUCTIVE_GIT_GUARD',
	/** Value of KILL_SWITCH_ENV that disables the guard. */
	KILL_SWITCH_OFF_VALUE: '0',
	/** The hook script (node), relative to the install root. */
	HOOK_SCRIPT: 'config/hooks/destructive-git-guard/guard.mjs',
	/** Claude Code tool the hook is attached to. */
	CLAUDE_MATCHER: 'Bash',
} as const;

/**
 * Skill-text guard: blocks a skill call whose text the shell would change
 * (`$1,000` inside double quotes is sent as `,000`), and tells the agent to
 * send the text on stdin instead.
 */
export const SKILL_TEXT_GUARD_CONSTANTS = {
	/** Backend env var; `0` turns the guard off for sessions launched by this backend. */
	KILL_SWITCH_ENV: 'CREWLY_SKILL_TEXT_GUARD',
	/** Value of KILL_SWITCH_ENV that disables the guard. */
	KILL_SWITCH_OFF_VALUE: '0',
	/** The hook script (node), relative to the install root. */
	HOOK_SCRIPT: 'config/hooks/skill-text-guard/guard.mjs',
	/** Claude Code tool the hook is attached to. */
	CLAUDE_MATCHER: 'Bash',
} as const;

/**
 * Credential guard (specs/2026-10-04-agent-credential-isolation.md, layer 2):
 * a pre-tool hook, on every runtime that has one, that refuses an agent's
 * tool call touching Crewly's own credentials.
 */
export const CREDENTIAL_GUARD_CONSTANTS = {
	/** Backend env var; `0` turns the guard off for sessions launched by this backend. */
	KILL_SWITCH_ENV: 'CREWLY_CREDENTIAL_GUARD',
	/** Value of KILL_SWITCH_ENV that disables the guard. */
	KILL_SWITCH_OFF_VALUE: '0',
	/** Directory under CREWLY_HOME with the paths file and the per-runtime wrappers. */
	RUNTIME_DIR: 'runtime/credential-guard',
	/** The paths file the hook reads. */
	PATHS_FILE: 'paths',
	/** The hook script, relative to the install root. */
	HOOK_SCRIPT: 'config/hooks/credential-guard/guard.sh',
	/** Agent env var naming the paths file (the hook and crewly-agent read it). */
	PATHS_ENV: 'CREWLY_CREDENTIAL_GUARD_PATHS',
	/** Agent env var naming the hook script (crewly-agent runs it before its own tools). */
	SCRIPT_ENV: 'CREWLY_CREDENTIAL_GUARD_SCRIPT',
	/** Hook event the script reports to POST /api/agent-hooks. */
	BLOCKED_EVENT: 'CredentialAccessBlocked',
	/** Claude Code tools the hook is attached to. */
	CLAUDE_MATCHER: 'Bash|Read|Grep|Glob|NotebookRead',
	/** Codex tool the hook is attached to (Codex reads files through its shell). */
	CODEX_MATCHER: 'Bash',
	/** Codex flag that lets a `-c` (session) hook run without a trust prompt. */
	CODEX_HOOK_TRUST_FLAG: '--dangerously-bypass-hook-trust',
	/** Gemini CLI tools the hook is attached to. */
	GEMINI_MATCHER: 'run_shell_command|read_file|read_many_files|glob|search_file_content|list_directory',
	/** Gemini CLI env var for a system settings file (highest-priority layer). */
	GEMINI_SYSTEM_SETTINGS_ENV: 'GEMINI_CLI_SYSTEM_SETTINGS_PATH',
	/** Gemini CLI default system settings files, merged into ours so none is shadowed. */
	GEMINI_DEFAULT_SYSTEM_SETTINGS: {
		darwin: '/Library/Application Support/GeminiCli/settings.json',
		linux: '/etc/gemini-cli/settings.json',
	} as Record<string, string>,
	/** File name of Crewly's Gemini system settings under RUNTIME_DIR. */
	GEMINI_SETTINGS_FILE: 'gemini-system-settings.json',
	/** Hook timeout for Gemini CLI (ms). */
	GEMINI_HOOK_TIMEOUT_MS: 5_000,
	/** agy's global hooks file, under $HOME (agy has no per-process hooks path). */
	ANTIGRAVITY_HOOKS_FILE_SEGMENTS: ['.gemini', 'config', 'hooks.json'] as readonly string[],
	/** Name of Crewly's entry in agy's hooks file (hooks are keyed by name). */
	ANTIGRAVITY_HOOK_NAME: 'crewly-credential-guard',
	/** Hook timeout for agy (seconds). */
	ANTIGRAVITY_HOOK_TIMEOUT_S: 10,
	/** Owner is told at most once per agent per this window. */
	NOTIFY_WINDOW_MS: 24 * 60 * 60 * 1000,
	/** Max sessions remembered for the once-a-day notice. */
	MAX_TRACKED_SESSIONS: 500,
	/** Accepted rule id. */
	RULE_PATTERN: /^[A-Za-z0-9_-]{1,64}$/,
	/** Accepted runtime label. */
	RUNTIME_PATTERN: /^[a-z]{1,32}$/,
} as const;

/**
 * Agent-status hook (#815, specs/2026-09-26-agent-waiting-on-human.md): Claude
 * Code hook events that tell the backend when an agent waits on the user.
 * Registered in the control-plane guard's per-session settings file, never as
 * a second settings file, and never on PreToolUse (that event is the guard's).
 */
export const AGENT_STATUS_HOOK_CONSTANTS = {
	/** Hook script, relative to the install root. */
	HOOK_SCRIPT: 'config/hooks/agent-status/report.sh',
	/**
	 * Hook events the script is registered for. PreToolUse, SubagentStart,
	 * SubagentStop and SessionStart feed the runtime turn state (specs/2026-10-02-restart-busy-and-resume.md).
	 */
	EVENTS: ['Notification', 'PermissionRequest', 'Stop', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop', 'SessionStart'],
	/** Events that carry a tool matcher; they match every tool. */
	TOOL_EVENTS: ['PermissionRequest', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure'],
	/** Matcher that selects every tool. */
	ALL_TOOLS_MATCHER: '*',
	/** Notification types that mean "waiting on the user". */
	WAITING_NOTIFICATION_TYPES: ['permission_prompt', 'elicitation_dialog'],
	/** Every notification type the endpoint accepts (others are rejected). */
	KNOWN_NOTIFICATION_TYPES: ['permission_prompt', 'elicitation_dialog', 'idle_prompt', 'auth_success'],
	/** Max length of an accepted event or notification-type identifier. */
	MAX_IDENTIFIER_LENGTH: 64,
	/** Sessions whose latest hook signal is kept in memory (oldest dropped past this). */
	MAX_TRACKED_SESSIONS: 500,
	/** Accepted X-Agent-Session header value (letters and digits of any script). */
	SESSION_NAME_PATTERN: /^[\p{L}\p{M}\p{N}._-]{1,128}$/u,
} as const;

/**
 * Subagent guard (#852, specs/2026-10-03-subagent-guard.md): a Claude Code
 * SubagentStart / SubagentStop hook. It injects Crewly's subagent rules when a
 * subagent starts, and sends back, once, a subagent that stops without having
 * made any tool call. Registered in the control-plane guard's per-session
 * settings file, like the agent-status hook.
 */
export const SUBAGENT_GUARD_CONSTANTS = {
	/** Hook script, relative to the install root. */
	HOOK_SCRIPT: 'config/hooks/subagent-guard/subagent.sh',
	/** Hook events the script is registered for. */
	EVENTS: ['SubagentStart', 'SubagentStop'],
	/** Environment variable that turns the subagent guard off when set to KILL_SWITCH_OFF_VALUE. */
	KILL_SWITCH_ENV: 'CREWLY_SUBAGENT_GUARD',
	/** Value of KILL_SWITCH_ENV that disables the subagent guard. */
	KILL_SWITCH_OFF_VALUE: '0',
} as const;

/**
 * Session recreation (Step 2 full recreation in AgentRegistrationService).
 *
 * D3 (2026-09-21): the runtime init sequence leads with Ctrl-C
 * (session-command-helper sendCtrlC / clearCurrentCommandLine). Written a few
 * ms after spawn, before zsh has installed its interactive SIGINT handling,
 * that Ctrl-C ends the shell (Max's Step-2 shell died 11 ms after spawn). The
 * primary path is immune only by accident (it types five `export`s first,
 * ~0.5 s). Step 2 therefore waits — bounded — for the shell's first output
 * (its prompt) before the first write.
 */
export const SESSION_RECREATION_CONSTANTS = {
	/** Upper bound on waiting for the fresh shell to print its prompt (ms). */
	SHELL_READY_TIMEOUT_MS: 3_000,
	/** First non-whitespace byte the shell prints — its prompt, whatever the shell/theme. */
	SHELL_READY_PATTERN: /\S/,
	/** Terminal lines to inspect for a prompt that landed before we subscribed. */
	SHELL_READY_CAPTURE_LINES: 5,
} as const;

// Session command timing delays (in milliseconds)
export const SESSION_COMMAND_DELAYS = {
	/** Delay after sending a message (allows terminal to process bracketed paste) */
	MESSAGE_DELAY: 1000,
	/** Delay after sending a key (allows key to be processed) */
	KEY_DELAY: 200,
	/** Delay after clearing command line (allows terminal to reset) */
	CLEAR_COMMAND_DELAY: 100,
	/** Delay after setting environment variable */
	ENV_VAR_DELAY: 100,
	/** Delay for Claude Code to recover from state changes */
	CLAUDE_RECOVERY_DELAY: 300,
	/** Delay between message delivery retry attempts */
	MESSAGE_RETRY_DELAY: 1000,
	/** Additional delay for Claude Code to start processing after message sent */
	MESSAGE_PROCESSING_DELAY: 500,
	/** Max idle time (ms) to consider an agent busy. If PTY output occurred within this window, skip delivery. */
	AGENT_BUSY_IDLE_THRESHOLD_MS: 5000,
	/**
	 * How long delivery waits on ActivityMonitor before assuming "not busy".
	 *
	 * `getWorkingStatusForSession` has hung before (2026-05-14); a message
	 * must not wedge behind it, so the probe is bounded and a timeout keeps
	 * the pre-existing behaviour.
	 */
	WORKING_STATUS_PROBE_TIMEOUT_MS: 2000,
	/** Progressive re-check intervals for Claude Code delivery verification (ms).
	 *  Total window: 500ms (processing delay) + 1000 + 2000 + 3000 = 6.5s */
	CLAUDE_VERIFICATION_INTERVALS: [1000, 2000, 3000] as const,
} as const;

// Terminal controller constants
export const TERMINAL_CONTROLLER_CONSTANTS = {
	DEFAULT_CAPTURE_LINES: 50,
	MAX_CAPTURE_LINES: 500,
	MAX_OUTPUT_SIZE: 131072, // 128KB max output per request
	/**
	 * Single keys `POST /terminal/:sessionName/input` accepts by name in its
	 * `key` field (lower-case name → bytes written). Raw text containing Esc is
	 * refused there (escape-sequence injection), so a bare Esc can only be sent
	 * by name. Arrows use the CSI form: a Windows console ignores SS3 (`\x1bOA`).
	 */
	INPUT_KEYS: {
		escape: '\x1b',
		enter: '\r',
		tab: '\t',
		up: '\x1b[A',
		down: '\x1b[B',
		right: '\x1b[C',
		left: '\x1b[D',
	} as Readonly<Record<string, string>>,
} as const;

/** Constants for the TerminalGateway orchestrator output buffer management. */
export const TERMINAL_GATEWAY_CONSTANTS = {
	/** Maximum buffer size for orchestrator output (bytes) */
	MAX_BUFFER_SIZE: 100 * 1024,
	/** Trim threshold for partial line buffer (characters) */
	BUFFER_TRIM_THRESHOLD: 1000,
	/**
	 * Backoff schedule (ms) for retrying eager orchestrator chat monitoring
	 * when the PTY session is not yet registered in the SessionBackend.
	 *
	 * Background: startOrchestratorChatMonitoring is invoked from boot,
	 * setup, and restart paths immediately after createAgentSession resolves.
	 * The SessionBackend may not have fully registered the new session by
	 * then — leaving the orchestrator's PTY without an onData listener for
	 * the rest of its lifetime, which silently drops responses to user
	 * messages until the side panel is opened (RCA 2026-04-29 / 2026-04-30).
	 *
	 * Total budget ≈ 8.6s with 5 attempts. Tuned to outlast typical
	 * createAgentSession→backend-register lag (sub-1s on local, up to ~3s
	 * under heavy load) without unbounded retries.
	 */
	MONITORING_RETRY_BACKOFFS_MS: [100, 500, 1000, 2000, 5000] as readonly number[],
} as const;

/**
 * Orchestrator reply routing (2026-09-26 incident: the owner asked the orc a
 * question in a Slack DM, and its answer landed in #pro-think-tank).
 * See `services/orc/orc-reply-route.service.ts`.
 */
export const ORC_REPLY_ROUTE_CONSTANTS = {
	/** Characters of the last delivered message kept to tell whether a harness prompt was the last thing an agent got */
	LAST_DELIVERED_HEAD_CHARS: 400,
	/**
	 * How long after the last user message the orchestrator received its
	 * conversation stays "the one its turn came from". Covers a long turn and
	 * the system-triggered turns (WorkItem dispatch, reminders) that follow it.
	 */
	ORIGIN_TTL_MS: 15 * 60 * 1000,
	/**
	 * A conversation the orchestrator received a user message from within this
	 * window is one it is actively in; replies there are never re-routed.
	 */
	RECENT_INBOUND_MS: 30 * 60 * 1000,
	/** Cap on remembered inbound conversations per session (oldest dropped). */
	MAX_TRACKED_CONVERSATIONS: 50,
	/** Slack channel-id prefix of a direct-message conversation. */
	SLACK_DM_PREFIX: 'D',
} as const;

// Chat routing constants (message markers and patterns for orchestrator communication)
export const CHAT_ROUTING_CONSTANTS = {
	/** Message format prefix for chat routing */
	MESSAGE_PREFIX: 'CHAT',
	/** Message format prefix for Google Chat routing (distinguishes from Slack) */
	GOOGLE_CHAT_PREFIX: 'GCHAT',
	/** Prefix of a message from another computer: never CHAT, which means the owner */
	REMOTE_PREFIX: 'REMOTE-IN',
	/** chat-v2 channel id prefix for recorded Google Chat conversations */
	GOOGLE_CHAT_CHANNEL_PREFIX: 'gchat',
	/** chat-v2 channel id prefix for recorded Telegram conversations */
	TELEGRAM_CHANNEL_PREFIX: 'telegram',
} as const;

/**
 * Unified notification marker constants.
 * Used by the orchestrator to send messages to chat, Slack, or both
 * via a single `[NOTIFY]...[/NOTIFY]` block with a JSON payload.
 */
export const NOTIFY_CONSTANTS = {
	/** Opening marker string for detection */
	OPEN_TAG: '[NOTIFY]',
	/** Closing marker string */
	CLOSE_TAG: '[/NOTIFY]',
} as const;

/**
 * Slack proactive notification constants.
 * @deprecated Use NOTIFY_CONSTANTS instead. Legacy [SLACK_NOTIFY] markers are still
 * processed for backward compatibility but new orchestrator output should use [NOTIFY].
 */
export const SLACK_NOTIFY_CONSTANTS = {
	/** Opening marker string for detection */
	OPEN_TAG: '[SLACK_NOTIFY]',
	/** Closing marker string */
	CLOSE_TAG: '[/SLACK_NOTIFY]',
} as const;

// Event-driven message delivery constants
export const EVENT_DELIVERY_CONSTANTS = {
	/** Timeout for waiting for prompt detection (ms) */
	PROMPT_DETECTION_TIMEOUT: 10000,
	/** Timeout for waiting for delivery confirmation (ms) */
	DELIVERY_CONFIRMATION_TIMEOUT: 5000,
	/** Total timeout for message delivery with retries (ms) */
	TOTAL_DELIVERY_TIMEOUT: 30000,
	/** Default timeout for pattern matching (ms) */
	DEFAULT_PATTERN_TIMEOUT: 30000,
	/** Initial delay for terminal to echo short messages (ms) */
	INITIAL_MESSAGE_DELAY: 300,
	/** Extra time for multi-line paste indicator detection (ms) */
	PASTE_CHECK_DELAY: 1200,
	/** Delay between Enter key retry attempts (ms) */
	ENTER_RETRY_DELAY: 800,
	/** Maximum number of Enter key retry attempts */
	MAX_ENTER_RETRIES: 3,
	/** Delay after Enter retries exhausted before verifying message left input line (ms) */
	POST_ENTER_VERIFICATION_DELAY: 500,
	/** Maximum buffer size for terminal output collection (bytes) */
	MAX_BUFFER_SIZE: 10000,
	/** Minimum buffer length to consider processing detection valid */
	MIN_BUFFER_FOR_PROCESSING_DETECTION: 50,
	/** Timeout for waiting for agent to return to prompt before delivery (ms) */
	AGENT_READY_TIMEOUT: 120000,
	/** Shorter timeout for user messages (Slack/web chat) to reduce delivery delay (ms) */
	USER_MESSAGE_TIMEOUT: 30000,
	/** Whether to force-deliver user messages after timeout instead of re-queuing */
	USER_MESSAGE_FORCE_DELIVER: true,
	/** Shorter timeout for system events to reduce notification delay (ms).
	 *  Reduced from 60s to 15s (#124) — agent completion notifications were
	 *  taking 3-10 minutes because system events waited too long for prompt. */
	SYSTEM_EVENT_TIMEOUT: 15000,
	/** Whether to force-deliver system events after timeout instead of re-queuing.
	 *  System events are fire-and-forget (no response expected), so force-delivery
	 *  is lower risk than for user messages. Prevents the 5×120s=10min retry loop. */
	SYSTEM_EVENT_FORCE_DELIVER: true,
	/** Interval for polling agent prompt readiness (ms) */
	AGENT_READY_POLL_INTERVAL: 2000,
	/** Interval for deep-scan polling with larger buffer when fast poll misses prompt (ms) */
	DEEP_SCAN_INTERVAL: 5000,
	/** Number of lines to capture for deep-scan prompt detection */
	DEEP_SCAN_LINES: 500,
	/** Number of PTY lines to scan when verifying force-delivered message acknowledgment */
	PENDING_ACK_SCAN_LINES: 300,
	/** Maximum re-delivery attempts for force-delivered messages that were not acknowledged */
	PENDING_ACK_MAX_RETRIES: 3,
	/** Time in milliseconds before a pending-ack entry is considered stale and discarded */
	PENDING_ACK_TTL_MS: 600_000,
} as const;

/**
 * Constants for terminal content formatting.
 * Used by formatMessageContent to safely process terminal output.
 */
export const TERMINAL_FORMATTING_CONSTANTS = {
	/** Maximum repeat count for cursor movement sequences (prevents memory exhaustion) */
	MAX_CURSOR_REPEAT: 1000,
} as const;

/**
 * Terminal detection patterns for Claude Code interaction.
 * These patterns are used across multiple services to detect terminal state.
 */
export const TERMINAL_PATTERNS = {
	/**
	 * Combined pattern for detecting spinner/working processing activity.
	 * Simple single-char alternation — O(n), no backtracking risk.
	 * Kept as RegExp for session-command-helper.ts waitForPattern() compatibility.
	 */
	PROCESSING: /⏺|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/,

	/**
	 * Pattern for detecting paste indicator in bracketed paste mode.
	 * Appears as "[Pasted text #N +M lines]" in Claude Code.
	 */
	PASTE_INDICATOR: /\[Pasted text/,

	/**
	 * Pattern to detect if paste indicator is still visible (stuck state).
	 */
	PASTE_STUCK: /\[Pasted text #\d+ \+\d+ lines\]/,

	/**
	 * Agent prompt indicators (characters that appear at input prompts).
	 * Includes Claude Code (❯, >, ⏵), bash ($), and Gemini CLI (!).
	 */
	PROMPT_CHARS: ['❯', '>', '›', '⏵', '$', '!'] as const,
} as const;

/**
 * Runtime features that put predicted "user" text into an agent's input
 * box, switched off for every session Crewly launches (2026-10-03: a
 * Claude Code prompt suggestion "按这个草稿回吧" was submitted as if the
 * owner had approved a LinkedIn post).
 *
 * - Claude Code: prompt suggestions (a faint predicted next message in an
 *   empty input, accepted by Tab). Off via the env var (read first) and the
 *   `promptSuggestionEnabled` setting in the control-plane `--settings` file.
 *   Verified in the Claude Code 2.1.288 binary: env `false` short-circuits
 *   the feature ("tengu_prompt_suggestion_init", source "env"); the setting
 *   is documented as "When false, prompt suggestions are disabled".
 * - Gemini CLI: AI prompt completion (`general.enablePromptCompletion`,
 *   off by default) — pinned off in the project's `.gemini/settings.json`.
 * - Codex CLI: no feature that fills the composer; its rotating placeholder
 *   is faint and is never submitted (the input guard ignores it).
 */
export const RUNTIME_INPUT_SAFETY = {
	CLAUDE_CODE_ENV: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false' } as Readonly<Record<string, string>>,
	CLAUDE_CODE_SETTINGS: { promptSuggestionEnabled: false } as const,
	GEMINI_GENERAL_SETTINGS: { enablePromptCompletion: false } as const,
} as const;

/**
 * Claude Code auto-compacts each agent's conversation at this many tokens
 * (`autoCompactWindow` in the control-plane `--settings` file; Claude Code
 * accepts 100k–1M). Owner 2026-10-10: compact at ~350k instead of near the
 * 1M window, so long sessions stop paying for huge contexts on every turn.
 * Override with CREWLY_CLAUDE_AUTOCOMPACT_WINDOW (tokens, or `auto` for
 * Claude Code's own default).
 */
export const CLAUDE_CODE_CONTEXT = {
	DEFAULT_AUTO_COMPACT_WINDOW: 350_000,
	MIN_AUTO_COMPACT_WINDOW: 100_000,
	MAX_AUTO_COMPACT_WINDOW: 1_000_000,
	ENV_OVERRIDE: 'CREWLY_CLAUDE_AUTOCOMPACT_WINDOW',
	/**
	 * Keeps `claude --resume` from stopping on a menu ("This session is 9h 45m
	 * old and 207.1k tokens … Resume from summary / Resume full session"). It
	 * shows for a large, old conversation that has a summary saved beside it
	 * (`precompact.json`); nobody is there to answer, so the agent did not
	 * start (2026-12-31, after the window went from 150k to 250k). Claude
	 * Code's docs do not list these variables: checked on 2.1.358 by resuming
	 * the same conversation with and without them (either one is enough).
	 */
	RESUME_ENV: {
		CLAUDE_CODE_RESUME_TOKEN_THRESHOLD: '100000000',
		CLAUDE_CODE_RESUME_THRESHOLD_MINUTES: '100000000',
	} as Readonly<Record<string, string>>,
} as const;

/**
 * Things a Claude Code agent session would otherwise inherit from the owner's
 * claude.ai account, switched off in the control-plane `--settings` file:
 * claude.ai connectors (e.g. Claude Docs), skills synced from claude.ai, and
 * the `claude-code-remote` MCP server. Agents run under the owner's login
 * (CLAUDE_CONFIG_DIR), so without this every agent loaded the owner's personal
 * connectors and skills: measured 2026-12-18 on a ce-core session, startup
 * context 26.8k -> 21.5k tokens with these off (Skills 6.5k -> 2.8k).
 * Keys per Claude Code's docs (settings reference, MCP, managed MCP).
 * Set CREWLY_CLAUDE_AI_EXTRAS=on in the backend's environment to keep them.
 */
export const CLAUDE_CODE_ACCOUNT_EXTRAS = {
	SETTINGS: {
		disableClaudeAiConnectors: true,
		syncClaudeAiSkills: false,
		deniedMcpServers: [{ serverName: 'claude-code-remote' }],
	},
	ENV_OPT_OUT: 'CREWLY_CLAUDE_AI_EXTRAS',
	OPT_OUT_VALUE: 'on',
} as const;

/**
 * Settings that keep the owner's claude.ai connectors, synced skills and
 * remote MCP server out of an agent session ({@link CLAUDE_CODE_ACCOUNT_EXTRAS}).
 *
 * @param env - Environment (tests)
 * @returns The settings to merge, or null when CREWLY_CLAUDE_AI_EXTRAS=on keeps them
 */
export function claudeAccountExtrasSettings(env: NodeJS.ProcessEnv = process.env): typeof CLAUDE_CODE_ACCOUNT_EXTRAS.SETTINGS | null {
	const raw = env[CLAUDE_CODE_ACCOUNT_EXTRAS.ENV_OPT_OUT]?.trim().toLowerCase();
	return raw === CLAUDE_CODE_ACCOUNT_EXTRAS.OPT_OUT_VALUE ? null : CLAUDE_CODE_ACCOUNT_EXTRAS.SETTINGS;
}

/**
 * The auto-compact window Crewly sets for Claude Code sessions.
 *
 * @param env - Environment (tests)
 * @returns Tokens, or null to leave Claude Code's default (`auto`)
 */
export function claudeAutoCompactWindow(env: NodeJS.ProcessEnv = process.env): number | null {
	const raw = env[CLAUDE_CODE_CONTEXT.ENV_OVERRIDE]?.trim();
	if (!raw) return CLAUDE_CODE_CONTEXT.DEFAULT_AUTO_COMPACT_WINDOW;
	if (raw.toLowerCase() === 'auto') return null;
	const n = Number(raw);
	if (!Number.isInteger(n)) return CLAUDE_CODE_CONTEXT.DEFAULT_AUTO_COMPACT_WINDOW;
	return Math.min(CLAUDE_CODE_CONTEXT.MAX_AUTO_COMPACT_WINDOW, Math.max(CLAUDE_CODE_CONTEXT.MIN_AUTO_COMPACT_WINDOW, n));
}

/**
 * Input guard for typing into agent runtimes (2026-10-03 phantom-input
 * incident). See services/session/tui-input-guard.ts.
 */
export const TUI_INPUT_GUARD = {
	/**
	 * An `unknown` reading before typing is re-read after the screen has
	 * caught up (crewly 1.20.232, 2026-10-05): first after the parser has
	 * drained (a read can land mid-frame), then once after asking the
	 * runtime to repaint (a broken byte from Claude Code 2.1.289 can leave
	 * stale cells that only a full repaint clears).
	 */
	UNKNOWN_REREAD_MS: 250,
	/** Pause between the two terminal sizes of a repaint request */
	REPAINT_RESIZE_SETTLE_MS: 300,
	/** Wait after a repaint request before reading again */
	REPAINT_READ_SETTLE_MS: 1200,
	/** At most one repaint request per session per this long */
	REPAINT_MIN_INTERVAL_MS: 30_000,
	/**
	 * Unreadable recovery ladder (2026-10-08 Ella: a frame taller than the
	 * 80x24 window scrolled the box off screen, and the small repaint above
	 * cannot fix a window that is too short). This many unreadable settled
	 * reads in a row, and the session is enlarged to RECOVERY_TERMINAL_COLS x
	 * RECOVERY_TERMINAL_ROWS before reading again. Still only re-reads: the
	 * reading decides what is typed, exactly as before.
	 */
	UNREADABLE_RESIZE_AFTER_READS: 2,
	/** Wait after enlarging an unreadable session before reading again (ms) */
	RESIZE_READ_SETTLE_MS: 1500,
	/**
	 * Output a session produces this long after Crewly resized it is the
	 * runtime redrawing its screen, not the agent working: it does not count
	 * as activity (ms).
	 */
	RESIZE_OUTPUT_IGNORE_MS: 3000,
	/** Bottom screen rows logged (as a shape, letters masked) when a box stays unreadable */
	UNKNOWN_SHAPE_ROWS: 8,
	/** Shortest run of `─` that counts as an input-box rule */
	RULE_MIN_CHARS: 10,
	/**
	 * Most U+FFFD cells a rule may hold. Claude Code 2.1.289 on a loaded
	 * machine (2026-10-05) reaches the PTY with a `─` (3 UTF-8 bytes) broken
	 * apart, which xterm paints as 1-3 replacement cells inside the rule.
	 */
	RULE_MAX_GARBLED_CELLS: 6,
	/**
	 * Longest label inside a top rule (characters). Claude Code prints a copied
	 * or branched session's title there, cut to the terminal's width.
	 */
	RULE_LONG_LABEL_MAX_CHARS: 400,
	/**
	 * A labelled top rule whose left end was overwritten by stale transcript
	 * text (a garbled cell shifted the runtime's cursor maths, so a later
	 * repaint started at the wrong column): at most this many leading
	 * non-rule characters, and only when at least RULE_STALE_PREFIX_MIN_CHARS
	 * `─` remain.
	 */
	RULE_STALE_PREFIX_MAX_CHARS: 16,
	RULE_STALE_PREFIX_MIN_CHARS: 40,
	/** Most status/footer lines allowed below an input box */
	FOOTER_MAX_LINES: 6,
	/**
	 * Most rows below the bottom rule when searching for a Claude Code /
	 * Antigravity box. Claude Code lists background agents and shells under
	 * the box, so a busy session can have well over FOOTER_MAX_LINES rows
	 * there (crewly#1113). Only the box search uses this; turn-signal reading
	 * keeps FOOTER_MAX_LINES.
	 */
	BOX_FOOTER_MAX_LINES: 14,
	/** Most lines an input box may span */
	MAX_BOX_LINES: 60,
	/**
	 * Fewest non-whitespace characters a scrolled Antigravity input box must
	 * display before it can be attributed to one of the harness's own pastes.
	 */
	SCROLLED_OWN_PASTE_MIN_CHARS: 16,
	/**
	 * A runtime's collapsed marker for a paste, alone in the box:
	 * Claude Code "[Pasted text #1 +4 lines]" / "[Pasted text #2]",
	 * Codex "[Pasted Content 1234 chars]".
	 */
	PASTE_MARKER_PATTERN: /^\[Pasted (text|content)[^\]]*\]$/i,
	/**
	 * An image file path in a pasted message. Claude Code pulls each one out of
	 * the paste and shows it as "[Image #N]"; the own-paste check needs one per
	 * such marker.
	 */
	IMAGE_PATH_PATTERN: /\/[^\s\]]+\.(?:png|jpe?g|gif|webp|heic|bmp)\b/gi,
	/** Layouts verified against live captures (fixtures under services/session/__fixtures__/tui) */
	VERIFIED_LAYOUTS: ['claude-code', 'codex', 'gemini'] as readonly string[],
	/**
	 * Empty-box hints a runtime paints in solid (not faint) text, lower case,
	 * whole-box match: Gemini 0.40.1.
	 */
	SOLID_PLACEHOLDERS: ['type your message or @path/to/file'] as readonly string[],
	/**
	 * Placeholder hints of layouts not verified live (Antigravity, older
	 * Gemini), lower case, prefix match.
	 */
	UNVERIFIED_PLACEHOLDERS: ['type your message', 'accept-edits mode'] as readonly string[],
	/** Clear-line key sent to empty a box before typing (Ctrl+U: kill to line start) */
	CLEAR_KEY: '\x15',
	/**
	 * Backspace sent after each Ctrl+U: joins the now-empty line to the one
	 * above, so the next Ctrl+U clears it. Verified live: one Ctrl+U +
	 * Backspace pair clears one line in Claude Code 2.1.288, Codex 0.160.0
	 * and Gemini 0.40.1 (Ctrl+U alone stalls on Gemini's first empty line).
	 */
	JOIN_KEY: '\x7f',
	/** Ctrl+U+Backspace pairs on top of one per box line */
	CLEAR_PAIRS_EXTRA: 2,
	/** Hard cap on pairs for one clear */
	CLEAR_PAIRS_MAX: 200,
	/** Wait after each clear-key press before re-reading the box (ms) */
	CLEAR_SETTLE_MS: 150,
	/**
	 * A paste of ours not yet seen in the box is given up after this (ms):
	 * a busy Claude Code renders a paste seconds late, never minutes.
	 */
	OWN_PASTE_PENDING_MAX_MS: 2 * 60 * 1000,
	/**
	 * A paste of ours the box has shown stays ours while every readable box
	 * keeps showing it; one unreadable this long in a row ends it (ms).
	 */
	OWN_PASTE_UNSEEN_MAX_MS: 2 * 60 * 1000,
	/**
	 * A paste of ours not yet seen in the box may still render this long
	 * after it was written (a busy Claude Code: ~10 s); no other paste goes
	 * in meanwhile, and a delivery of the same message waits for it (ms)
	 */
	PASTE_PENDING_HOLD_MS: 15_000,
	/**
	 * A paste of ours the box has never shown stays in the input ledger this
	 * long, through empty readings (ms): a busy Claude Code renders a paste
	 * only at its next turn boundary, which can be many minutes later
	 * (2026-10-05 21:20Z edu-game-milo: rendered after 2 min as
	 * "[Pasted text #3 +3 lines]" + the rest as text, then read as foreign
	 * because the 15 s pruning had dropped it). Any outside input still
	 * clears the ledger at once.
	 */
	LEDGER_UNSEEN_PASTE_MAX_MS: 30 * 60 * 1000,
	/** An idle agent's box holding text Crewly cannot attribute this long is reported once (ms) */
	STUCK_INPUT_NOTIFY_MS: 10 * 60 * 1000,
	/** How often boxes holding a paste of ours are re-read (ms) */
	OWN_PASTE_WATCH_MS: 5_000,
	/** Bottom screen lines searched for a turn in progress (busy bar, spinner line) */
	BUSY_BAR_TAIL_LINES: 40,
	/** Screen samples taken to confirm a busy screen is repainting */
	BUSY_REPAINT_SAMPLES: 3,
	/** Pause between those samples (ms); a live spinner changes several times a second */
	BUSY_REPAINT_SAMPLE_MS: 400,
	/** A screen showing a turn whose PTY has been silent this long is frozen: idle (ms) */
	BUSY_FROZEN_MS: 20_000,
	/** A busy hold this long tells the owner/orchestrator once (ms) */
	BUSY_HOLD_NOTIFY_MS: 10 * 60 * 1000,
	/** How often messages held for a busy agent are retried (ms) */
	BUSY_HOLD_RECHECK_MS: 30_000,
	/** How long to keep looking for a paste to render in a busy agent's box (ms) */
	PASTE_RENDER_MAX_WAIT_MS: 15_000,
	/**
	 * HTTP client timeout for an in-process caller of
	 * `POST /api/terminal/:session/write` with `mode: "message"` (#1431). The
	 * server answers only after the guarded paste has finished, which in the
	 * worst case is: pending-paste hold (`PASTE_PENDING_HOLD_MS`, 15 s) +
	 * scaled paste delay (≤ 5 s) + render retries (1 s) + render wait
	 * (`PASTE_RENDER_MAX_WAIT_MS`, 15 s) + settle reads ≈ 37 s. A client that
	 * gives up earlier (the dispatcher used 5 s) records "write failed" while
	 * the server still goes on to submit the brief, so the same brief is
	 * redispatched behind a delivery that did land.
	 */
	WRITE_CLIENT_TIMEOUT_MS: 45_000,
	/** Re-read interval while waiting for a late paste to render (ms) */
	PASTE_RENDER_POLL_MS: 500,
	/** Wait after pressing Enter on our own lost paste before looking again (ms) */
	OWN_MARKER_SUBMIT_SETTLE_MS: 1500,
	/** Consecutive refusals for one session after which the hold is logged as an error */
	ESCALATE_AFTER_REFUSALS: 5,
	/** Extra waits for a paste to render before refusing to press Enter (ms) */
	PASTE_RENDER_RETRY_MS: [300, 700] as readonly number[],
	/**
	 * Directory under CREWLY_HOME for messages delivered by file reference:
	 * our paste was collapsed into markers that do not add up to it, so the
	 * message is written there and a one-line pointer is pasted (crewly#1028).
	 */
	FILE_DELIVERY_DIR: 'deliveries',
	/** Delivery files older than this are pruned (ms) */
	FILE_DELIVERY_KEEP_MS: 7 * 24 * 60 * 60 * 1000,
	/** Most characters of routing tags kept in front of a file-reference line */
	FILE_REFERENCE_TAGS_MAX: 200,
} as const;

/**
 * Circuit breaker for deliveries into an input box that stays someone
 * else's (crewly#1028: ~1,100 failed redeliveries and as many failed wakes
 * in 2h45m against one agent whose box the guard would not touch).
 */
export const INPUT_CIRCUIT_CONSTANTS = {
	/** Refusals for this long in a row open the circuit (ms) */
	OPEN_AFTER_MS: 5 * 60 * 1000,
	/** First wait between probe deliveries once open (ms); doubles each probe */
	PROBE_FIRST_MS: 60 * 1000,
	/** Longest wait between probe deliveries (ms) */
	PROBE_MAX_MS: 15 * 60 * 1000,
} as const;

/**
 * Patterns for detecting Claude Code plan mode in terminal output.
 * When plan mode is detected, the session command helper should send
 * Escape to dismiss it before delivering messages.
 *
 * Re-exported from waiting-patterns to maintain a single source of truth.
 */
export { PLAN_MODE_PATTERNS as PLAN_MODE_DISMISS_PATTERNS } from './services/continuation/patterns/waiting-patterns.js';

/**
 * Message queue constants for sequential message processing.
 * Used by the MessageQueueService for orchestrator communication.
 */
export const MESSAGE_QUEUE_CONSTANTS = {
	/** Maximum number of messages allowed in the queue */
	MAX_QUEUE_SIZE: 100,
	/** Default timeout for a single message response (ms) */
	DEFAULT_MESSAGE_TIMEOUT: 180000,
	/** Maximum number of completed/failed messages retained in history */
	MAX_HISTORY_SIZE: 50,
	/** Delay between processing consecutive messages (ms) */
	INTER_MESSAGE_DELAY: 500,
	/** Maximum number of requeue retries before permanently failing a message */
	MAX_REQUEUE_RETRIES: 5,
	/** Maximum number of system events to batch into a single delivery */
	MAX_SYSTEM_EVENT_BATCH: 100,
	/** Max combined chars when coalescing pending system events in-queue */
	MAX_SYSTEM_EVENT_COALESCE_CHARS: 12000,
	/** Maximum pending system events in queue before oldest are dropped (#218).
	 *  Prevents agent status event floods from burying user messages. */
	MAX_PENDING_SYSTEM_EVENTS: 10,
	/** Queue persistence file name (stored under crewly home) */
	PERSISTENCE_FILE: 'message-queue.json',
	/** Queue persistence directory name */
	PERSISTENCE_DIR: 'queue',
	/** Socket.IO event names for queue status updates */
	SOCKET_EVENTS: {
		/** Emitted when a new message is enqueued */
		MESSAGE_ENQUEUED: 'queue:message_enqueued',
		/** Emitted when a message starts processing */
		MESSAGE_PROCESSING: 'queue:message_processing',
		/** Emitted when a message is completed */
		MESSAGE_COMPLETED: 'queue:message_completed',
		/** Emitted when a message fails */
		MESSAGE_FAILED: 'queue:message_failed',
		/** Emitted when a message is cancelled */
		MESSAGE_CANCELLED: 'queue:message_cancelled',
		/** Emitted with full queue status update */
		STATUS_UPDATE: 'queue:status_update',
	},
} as const;

/**
 * Message replay constants for replaying pending messages after orchestrator restarts (#247).
 * Used by the MessageReplayService to scan chat history for unreplied user messages
 * that arrived while the orchestrator was offline, and replay them into the queue.
 */
export const MESSAGE_REPLAY_CONSTANTS = {
	/** Maximum age of messages to consider for replay (ms). Default: 24 hours */
	MAX_REPLAY_WINDOW_MS: 24 * 60 * 60 * 1000,
	/** Minimum age of the persisted queue state before replaying (ms).
	 *  Prevents replaying on quick restarts where no messages were likely missed. */
	MIN_OFFLINE_DURATION_MS: 30_000,
	/** Maximum number of messages to replay in a single startup cycle */
	MAX_REPLAY_COUNT: 20,
	/** Prefix added to replayed messages for orchestrator awareness */
	REPLAY_PREFIX: '[REPLAYED]',
} as const;

/**
 * Thread Status Queue constants for tracking inbound message thread lifecycle.
 * Used by ThreadStatusQueueService for persistence, expiry, and recovery.
 */
export const THREAD_STATUS_CONSTANTS = {
	/** Persisted JSON filename under crewly home directory */
	STORAGE_FILE: 'thread-status-queue.json',
	/** Maximum number of entries to retain (oldest terminal entries pruned first) */
	MAX_ENTRIES: 500,
	/** Timeout in minutes before a non-terminal thread is marked as expired */
	STALE_TIMEOUT_MINUTES: 30,
	/** Retention period in hours for terminal entries before cleanup */
	CLEANUP_RETENTION_HOURS: 24,
	/**
	 * How long a compact tombstone of a cleaned-up terminal entry is kept.
	 * The restart resume scan looks back 24h by thread-file mtime, which can
	 * be later than the entry's last update (an agent posting a completion
	 * report into the thread). Without a record the thread read as
	 * "unreplied" on every restart (#757), so this must comfortably exceed
	 * that lookback.
	 */
	TOMBSTONE_RETENTION_HOURS: 24 * 30,
	/** Maximum tombstones kept (oldest dropped first) */
	MAX_TOMBSTONES: 5000,
	/** Debounce interval in ms for persisting state to disk */
	PERSIST_DEBOUNCE_MS: 100,
	/** Maximum number of delivery retries before marking as error */
	MAX_RETRY_COUNT: 3,
	/** Maximum length of the message preview stored with each entry */
	MAX_PREVIEW_LENGTH: 200,
	/** Markers in orchestrator replies that indicate delegation occurred */
	DELEGATION_MARKERS: ['[DELEGATED]', '[ASSIGNED]', 'delegate-task', 'delegated to'],
	/** Markers in orchestrator replies that indicate a follow-up question */
	FOLLOW_UP_MARKERS: ['?', 'please clarify', 'could you', 'can you elaborate'],
} as const;

/**
 * Activity monitor constants for agent idle/busy detection.
 * Used by ActivityMonitorService for terminal output polling.
 */
export const ACTIVITY_MONITOR_CONSTANTS = {
	/** Polling interval for checking terminal output changes (ms).
	 *  Reduced from 120s to 30s (#124) to detect agent idle state faster,
	 *  cutting notification delay from 2min to 30s worst-case. */
	POLLING_INTERVAL_MS: 30000,
	/** Maximum time an agent can stay in_progress before auto-reset to idle (ms).
	 *  Prevents workingStatus from getting stuck due to continuous terminal output
	 *  (spinners, TUI re-renders). Default: 15 minutes. */
	MAX_IN_PROGRESS_MS: 900_000,
} as const;

/**
 * Antigravity "Running command..." hang (2026-10-10): agy's TUI kept a
 * "Running command..." spinner for 8+ minutes after the command had finished
 * and agy had no child process. The agent stayed busy forever, so queued
 * messages and the runtime switch (which waits for a safe point) never ran.
 * Escape un-sticks it.
 */
export const ANTIGRAVITY_STUCK_COMMAND_CONSTANTS = {
	/** The spinner must have been on screen this long (ms) before Escape is sent */
	STUCK_AFTER_MS: 3 * 60_000,
	/** Not more than one Escape per session in this window (ms) */
	REPEAT_COOLDOWN_MS: 5 * 60_000,
	/** Bottom screen lines searched for the spinner */
	SCREEN_LINES: 20,
	/** The spinner label (case-insensitive) */
	SPINNER_PATTERN: /\brunning command(?:\.{1,3}|\u2026)/i,
} as const;

/**
 * Give-up recovery (#841, specs/2026-09-27-give-up-recovery.md): when a worker
 * stops on a feasibility give-up, queue a retry with a different approach,
 * bounded per root WorkItem, then one escalation to the team lead.
 */
export const GIVE_UP_RECOVERY_CONSTANTS = {
	/** Retries per root WorkItem when the team sets no recoveryPolicy. */
	DEFAULT_MAX_RETRIES: 2,
	/** Retry WorkItem id: `${rootId}${RETRY_ID_INFIX}${attempt}`. */
	RETRY_ID_INFIX: ':giveup:',
	/** Escalation review WorkItem id: `${rootId}${REVIEW_ID_SUFFIX}`. */
	REVIEW_ID_SUFFIX: ':review:gave_up',
	/** WorkItem.metadata key for the recorded stop classification. */
	STOP_METADATA_KEY: 'stop',
	/** WorkItem.metadata key for the attempt log carried by retries. */
	GIVE_UP_METADATA_KEY: 'giveUp',
	/** Characters of stop text kept per attempt. */
	MAX_REASON_CHARS: 2000,
	/** Audit label for transitions this feature makes. */
	ACTOR_VIA: 'give-up-recovery',
} as const;

/**
 * Completion evidence contract (#873, specs/2026-10-03-completion-evidence.md):
 * a WorkItem is marked done only with evidence — artifacts that exist,
 * commands with their exit codes — and a worker that could not finish reports
 * `blocked` evidence instead.
 */
export const COMPLETION_EVIDENCE_CONSTANTS = {
	/** The two rollout modes for a completion that carries no evidence. */
	MODES: ['warn', 'enforce'] as readonly string[],
	/**
	 * Default mode for a completion with no evidence. `enforce` (default since
	 * #1312): 400 `evidence_required`. `warn` (the escape hatch, set with
	 * {@link ENV_MODE}): accepted, logged, and the response carries a `warning`.
	 * Malformed evidence, missing artifacts, failing commands and `blocked`
	 * entries are handled the same in both modes.
	 */
	EVIDENCE_ENFORCEMENT_MODE: 'enforce' as 'warn' | 'enforce',
	/**
	 * WorkItem types whose completion must carry evidence: a worker's
	 * deliverable. Every other type is harness bookkeeping (triage, replans,
	 * retros, reconciles, notifications) and may complete without it. An item
	 * with no known type is treated as a deliverable.
	 */
	REQUIRED_FOR_TYPES: ['delegate', 'project_task', 'review'] as readonly string[],
	/** Env var that overrides {@link EVIDENCE_ENFORCEMENT_MODE} (`warn` | `enforce`). */
	ENV_MODE: 'CREWLY_EVIDENCE_MODE',
	/** Most evidence entries accepted on one completion. */
	MAX_ENTRIES: 50,
	/** Longest string accepted in any evidence field. */
	MAX_FIELD_CHARS: 8000,
	/** URL schemes accepted for an artifact without checking it exists. */
	URL_SCHEMES: ['http:', 'https:'] as readonly string[],
	/** Response codes for each rejection. */
	CODES: {
		MALFORMED: 'evidence_malformed',
		MISPLACED: 'evidence_misplaced',
		MISSING: 'evidence_required',
		ARTIFACT_NOT_FOUND: 'evidence_artifact_not_found',
		ARTIFACT_UNRESOLVABLE: 'evidence_artifact_relative_path',
		ARTIFACT_EMPTY: 'evidence_artifact_empty',
		ARTIFACT_STALE: 'evidence_artifact_stale',
		COMMAND_FAILED: 'evidence_command_failed',
		REVIEW_UNCHECKED: 'review_unchecked',
		REVIEW_CHECKS_MALFORMED: 'review_checks_malformed',
		REVIEW_CHECK_FAILED: 'review_check_failed',
	},
	/** Worker evidence entries listed, numbered, in a review item's description (#1314). */
	REVIEW_LISTED_ENTRIES: 10,
	/**
	 * The worker's decision record (#875): optional completion fields the
	 * reviewer reads beside the evidence. Each is a list of short strings.
	 */
	DECISION_FIELDS: ['decisions', 'notTaken', 'assumptions'] as const,
	/** Heading the review brief gives each decision field (#875). */
	DECISION_LABELS: {
		decisions: 'Decisions',
		notTaken: 'Not taken',
		assumptions: 'Assumptions',
	} as Record<string, string>,
	/** Entries of one decision field shown in a review brief (#875). */
	REVIEW_LISTED_DECISIONS: 5,
	/** Max characters of one decision entry in a review brief (#875). */
	DECISION_ENTRY_MAX_CHARS: 300,
	/** Outcomes a reviewer records for one check (#1314). */
	CHECK_OUTCOMES: ['pass', 'fail'] as readonly string[],
	/** The shape of a reviewer's check record, quoted in every refusal (#1314). */
	CHECKS_HINT:
		'Send body.result.checks: an array of {"entry":<index in the worker\'s output.evidence, or null for a direct look at the work>,' +
		'"did":"<what you did: opened it and read X / re-ran it, exit 0 / looked at the page>","outcome":"pass"|"fail"}. ' +
		'At least one check must name a worker evidence entry when there is any. A failed check cannot be accepted: send it back with {"verdict":"rejected","feedback":"..."}.',
	/**
	 * A local file artifact last modified more than this before its WorkItem
	 * was created is stale: it was not made for this task (#1313). The slack
	 * covers clock skew and a file saved just before the item was filed.
	 */
	STALE_GRACE_MS: 5 * 60_000,
	/** The shape a worker must send, quoted in every rejection and warning. */
	SHAPE_HINT:
		'Send body.result.evidence: an array of {"type":"artifact","path":"<existing file or https URL>"}, ' +
		'{"type":"command","command":"<cmd>","exitCode":0,"outputTail":"<last lines>"}, ' +
		'or — if you could not finish — {"type":"blocked","step":"<step that failed>","reason":"<why>"}.',
} as const;

/**
 * Constants for the waiting_on_human attention verdict (#815).
 * See specs/2026-09-26-agent-waiting-on-human.md.
 */
export const AGENT_ATTENTION_CONSTANTS = {
	/** Non-empty lines at the bottom of the screen the dialog rules examine.
	 *  Dialogs render at the bottom; older answered dialogs sit above it. */
	BOTTOM_LINES: 20,
	/** Lines captured from the terminal buffer for the verdict (more than the
	 *  5 lines the activity diff uses, because a dialog spans ~15 lines). */
	CAPTURE_LINES: 60,
	/** How long an agent must stay waiting_on_human before the reconciler moves
	 *  its running WorkItems to blocked (5 minutes). */
	BLOCK_WORK_ITEM_AFTER_MS: 300_000,
	/** WorkItem blockedReason / escalation reason used for this state. */
	BLOCKED_REASON: 'waiting_on_human',
	/**
	 * Prompts the harness answers itself. Claude Code shows "Dangerous rm
	 * operation on statically-unresolvable target" even under
	 * --dangerously-skip-permissions, and no human is at this machine to
	 * answer it, so an agent would wait on it forever (seen 2026-10-26: a fork
	 * agent's `cd dir && rm -f qc/*` held a product manager for 20 minutes).
	 * The harness picks "No" (nothing is deleted) and tells the agent how to
	 * re-run the command so the prompt does not come back.
	 */
	SELF_ANSWER: {
		/** Terminal key sequences used to move the selector and confirm. */
		KEYS: { UP: '\x1b[A', DOWN: '\x1b[B', ENTER: '\r' },
		/** If the prompt is still on screen this long after the decline, the
		 *  usual owner escalation takes over. */
		RETRY_AFTER_MS: 20_000,
		/** Queued for the agent after a decline (delivered when it is idle). */
		DANGEROUS_RM_MESSAGE:
			'[Crewly] Claude Code asked for confirmation of an rm whose target it could not resolve statically (a relative path or glob, usually after a cd). ' +
			'No human is at this machine, so Crewly answered No: nothing was deleted. ' +
			'Re-run with absolute paths only, e.g. `rm -f /abs/path/dir/*` without a `cd` in front, or `find /abs/path/dir -maxdepth 1 -type f -delete`. Then carry on with your task.',
	},
} as const;

/**
 * Event bus constants for the agent event pub/sub system.
 * Used by EventBusService for subscription management and notification delivery.
 */
export const EVENT_BUS_CONSTANTS = {
	/** Debounce window for batching event notifications (ms).
	 *  Events within this window are deduplicated per agent and delivered
	 *  as a single combined message to reduce orchestrator context consumption. */
	EVENT_DEBOUNCE_WINDOW_MS: 5000,
	/** Maximum wait time before forcing a flush of buffered notifications (ms).
	 *  Prevents indefinite deferral when new events keep resetting the debounce timer.
	 *  Set to 30 seconds — a reasonable ceiling for non-critical event delivery. */
	MAX_BATCH_WAIT_MS: 30_000,
	/** Default subscription time-to-live in minutes (8 hours).
	 *  Increased from 2h to handle long-running tasks without subscription expiry. */
	DEFAULT_SUBSCRIPTION_TTL_MINUTES: 480,
	/** Maximum allowed subscription TTL in minutes (24 hours) */
	MAX_SUBSCRIPTION_TTL_MINUTES: 1440,
	/** Maximum subscriptions per subscriber session */
	MAX_SUBSCRIPTIONS_PER_SESSION: 50,
	/** Maximum total subscriptions across all sessions */
	MAX_TOTAL_SUBSCRIPTIONS: 200,
	/** Interval for cleaning up expired subscriptions (ms) */
	CLEANUP_INTERVAL: 60000,
	/** Prefix for event notification messages delivered to orchestrator */
	EVENT_MESSAGE_PREFIX: 'EVENT',
	/** Threshold for cleaning stale entries from recentPublishMap */
	DEDUP_MAP_CLEANUP_THRESHOLD: 100,
	/** How long a delivered event id is remembered per subscription, so a
	 *  replayed publish of the same event is not delivered twice (#926) */
	DELIVERED_EVENT_TTL_MS: 30 * 60 * 1000,
} as const;

/**
 * Recurring "TL progress check" scheduled by the team-leader delegate-task
 * skill. Off by default (the lead is woken by the worker's agent:idle event
 * and by report-status); an opted-in check never fires more often than
 * MIN_INTERVAL_MINUTES. The 5-minute default woke Claude sessions 219 times
 * in 3.5 days (2026-10-16).
 */
export const DELEGATION_PROGRESS_CHECK_CONSTANTS = {
	/** Message prefix the skill uses; identifies these checks in the scheduler */
	MESSAGE_PREFIX: 'TL progress check:',
	/** Shortest allowed interval (minutes) for a recurring delegation progress check */
	MIN_INTERVAL_MINUTES: 30,
} as const;

/**
 * Constants for Slack thread file storage.
 * Used by SlackThreadStoreService to persist thread conversations
 * and agent-thread associations.
 */
export const SLACK_THREAD_CONSTANTS = {
	/** Directory name under crewly home for thread files */
	STORAGE_DIR: 'slack-threads',
	/** JSON file mapping agents to their originating threads */
	AGENT_INDEX_FILE: 'agent-index.json',
	/** File extension for thread conversation files */
	FILE_EXTENSION: '.md',
	/** Maximum age for thread files before cleanup (30 days) */
	MAX_THREAD_AGE_MS: 30 * 24 * 60 * 60 * 1000,
} as const;

/**
 * Constants for Google Chat thread file storage.
 * Used by GoogleChatThreadStoreService to persist thread conversations.
 */
export const GCHAT_THREAD_CONSTANTS = {
	/** Directory name under crewly home for thread files */
	STORAGE_DIR: 'gchat-threads',
	/** File extension for thread conversation files */
	FILE_EXTENSION: '.md',
	/** Max recent messages to include as thread context in deliveries (#195) */
	MAX_CONTEXT_MESSAGES: 10,
} as const;

/**
 * Constants for Slack bridge fallback delivery.
 * When the reply-slack skill doesn't deliver within the wait window,
 * the bridge sends the response directly as a fallback.
 */
export const SLACK_BRIDGE_CONSTANTS = {
	/** Time to wait for the reply-slack skill to deliver before fallback (ms) */
	SKILL_DELIVERY_WAIT_MS: 10_000,
	/** Command intents the bridge acts on only for the owner */
	OWNER_COMMAND_INTENTS: ['help', 'status', 'list_projects', 'list_teams', 'list_agents', 'pause', 'resume'] as readonly string[],
	/** Reply to a command from anyone else */
	OWNER_COMMAND_REFUSAL:
		'Only the owner can use commands here. If you are the owner, sign Crewly into this Slack workspace with Crewly Cloud, or add your Slack user id to SLACK_ALLOWED_USERS.',
} as const;

/**
 * Constants for Slack team channels — one Slack channel + one chat-v2 huddle
 * per Crewly team, so the owner talks to a whole team (and to individual
 * agents by `@name`) without going through the orchestrator.
 */
/**
 * Slack DMs to an agent's own bot user (routed into the owner's chat-v2 DM
 * channel with that agent, never to the orchestrator).
 */
export const SLACK_AGENT_DM_CONSTANTS = {
	/** Link store filename under CREWLY_HOME */
	STORE_FILENAME: 'slack-agent-dms.json',
	/** Reaction added to a routed inbound DM while the agent works on it */
	INBOUND_REACTION: 'eyes',
	/**
	 * Owner of the DM channels on a single-user OSS install — the same
	 * principal the dashboard (no-JWT auth fallback) and the portal relay
	 * adapter use, so Slack DMs land in the DM channel the owner already sees.
	 */
	OWNER_USER_ID: 'dev-user-001',
	/**
	 * Slack threads in one DM still waiting for the agent's answer, oldest
	 * first. An answer the agent does not attribute goes to the oldest of
	 * them — never silently to the newest (2026-09-28, Ella: an EFT answer
	 * owed in thread A landed in thread B). Capped so a DM the agent never
	 * answers cannot grow the link store without bound.
	 */
	MAX_OPEN_THREADS: 20,
	/**
	 * A file an agent attaches without naming a thread, this soon after it
	 * posted an answer, goes into that answer's thread (the file and the
	 * sentence about it stay together).
	 */
	ATTACH_FOLLOWS_REPLY_MS: 2 * 60 * 1000,
	/**
	 * An unanswered DM thread older than this no longer attracts an answer
	 * that names no thread: an orc answer to a new question landed under an
	 * 18-hour-old one (steamfun-ops 2026-10-01, crewly#1015 §8). The answer
	 * goes where the agent's current turn came from instead.
	 */
	OPEN_THREAD_MAX_AGE_MS: 60 * 60 * 1000,
} as const;

/**
 * Stable per-thread keys for Slack conversations (2026-09-28).
 *
 * Every Slack message delivered to an agent carries `[SLACK-THREAD:<key>]`,
 * `<key>` = `<slack channel id>:<thread root ts>` (a top-level message is its
 * own thread root). The reply tools (`reply-chat --thread`, `reply-channel
 * --thread`, `attach-file --thread`, `slack-post --thread`) take the key and
 * post in exactly that thread, so an answer to an earlier thread is never
 * posted under the newest one.
 */
export const SLACK_THREAD_KEY_CONSTANTS = {
	/** Tag name as the agent sees it: `[SLACK-THREAD:<key>]` */
	TAG: 'SLACK-THREAD',
	/** chat-v2 message metadata field an agent reply's thread key is recorded under */
	METADATA_KEY: 'slackThreadKey',
	/**
	 * One-line rule for every agent's prompt. Kept short: it rides in the
	 * communication module of every role.
	 */
	PROMPT_RULE:
		'Slack threads: every Slack message you get carries `[SLACK-THREAD:<key>]`. Answer each thread in its own thread — pass that key as `--thread <key>` to reply-chat / reply-channel / attach-file. ' +
		'When you finish work that was asked for in an earlier thread, post it (and its files) in THAT thread, not the one you were asked in last. ' +
		'Never bundle answers for different threads into one message: two threads → two replies.',
} as const;

/**
 * "Agent is typing…" placeholder in Slack. Slack has no typing indicator
 * for bots, so the agent's bot posts a placeholder the moment a message is
 * handed to the agent and edits it into the reply.
 */
/**
 * LLM-wiki as a knowledge base (2026-09-19 review): retention gate,
 * two-step retrieval index, usage ledger, proposals, history, privacy.
 */
/**
 * Records attached to a delivered message (`wiki-record-attach.service.ts`):
 * entity pages whose names appear in the message or its thread.
 */
/** Keeping entity pages in step with the App records they were copied from. */
export const WIKI_RECORD_SYNC_CONSTANTS = {
	/** Per-vault list of App collections to copy, at the vault root */
	SOURCES_FILENAME: 'record-sources.json',
	/** Documents fetched per request */
	PAGE_SIZE: 200,
	/** Documents copied per collection at most */
	MAX_DOCS: 2000,
	/** Longest page title */
	TITLE_MAX_CHARS: 80,
	/** Longest page summary */
	SUMMARY_MAX_CHARS: 230,
	/** A scalar field up to this length is listed inline; a longer one gets its own section */
	INLINE_FIELD_MAX_CHARS: 120,
	/** Characters of one field kept */
	FIELD_MAX_CHARS: 4000,
	/** Shortest and longest name taken from an alias field */
	ALIAS_MIN_CHARS: 2,
	ALIAS_MAX_CHARS: 40,
	/** Heading under which hand-written notes on a synced page are kept across syncs */
	NOTES_HEADING: '## Notes',
	/** Per-vault record of what was last written for each page (content hashes), at the vault root */
	STATE_FILENAME: '.record-sync-state.json',
	/** Names taken from one record at most */
	MAX_ALIASES: 12,
	/** Characters of the id hash added to a page name that is not the id itself */
	SLUG_HASH_CHARS: 6,
	/** Delay after start before the first sync (ms) */
	FIRST_RUN_DELAY_MS: 5 * 60_000,
	/** Time between syncs (ms) */
	INTERVAL_MS: 6 * 60 * 60_000,
	/** Who the pages are written as */
	CALLER: 'system/record-sync',
} as const;

export const WIKI_RECORD_ATTACH_CONSTANTS = {
	/** Folders under `llm-curated/` whose pages are entities (one page per customer, person, project, product) */
	ENTITY_FOLDERS: ['customers', 'people', 'projects', 'products'],
	/** Shortest Latin-script name that is matched; shorter ones (ids, initials) match too much */
	MIN_ALIAS_CHARS: 3,
	/** Shortest CJK name that is matched */
	MIN_ALIAS_CHARS_CJK: 2,
	/** Role the orchestrator reads as when the audience is not the owner alone: role-restricted pages stay out */
	SHARED_AUDIENCE_ROLE: 'shared-audience',
	/** Pages attached to one message at most */
	MAX_PAGES: 3,
	/** Characters of one page body attached; the rest is clipped with the page path */
	PAGE_BODY_MAX_CHARS: 1200,
	/** Characters of the whole block */
	TOTAL_MAX_CHARS: 2200,
	/** Characters of message + thread scanned for names */
	TEXT_SCAN_MAX_CHARS: 20000,
	/** How long a vault's list of entity pages is kept before it is read again */
	INDEX_TTL_MS: 2 * 60 * 1000,
	/** `via` value in the wiki usage ledger */
	USAGE_VIA: 'attach',
} as const;

/**
 * Channel pages: one wiki page per shared room saying what the room is for,
 * who leads it and who covers what, attached to every message a person
 * writes there (specs/2026-11-23-channel-pages.md).
 */
export const CHANNEL_PAGE_CONSTANTS = {
	/** Folder under `llm-curated/` of the global vault */
	FOLDER: 'channels',
	/** `source` front-matter value of a channel page */
	SOURCE: 'channel-page',
	/** Characters of the purpose line */
	PURPOSE_MAX_CHARS: 300,
	/** Characters of one "who covers what" line */
	COVER_MAX_CHARS: 200,
	/** "Who covers what" lines kept on a page */
	MAX_COVERS: 20,
	/** Characters of the free notes section (decisions, open items) */
	NOTES_MAX_CHARS: 2000,
	/** Characters of the notes shown in the attached block */
	NOTES_SHOWN_MAX_CHARS: 900,
	/** Messages of a room read to list its recent threads */
	RECENT_SCAN_MESSAGES: 300,
	/** How far back recent threads are read */
	RECENT_WINDOW_MS: 14 * 24 * 60 * 60 * 1000,
	/** Recent threads listed in the attached block */
	RECENT_THREADS_SHOWN: 6,
	/** Characters of a thread's opening line in the block */
	THREAD_LINE_MAX_CHARS: 90,
	/** Characters of the whole attached block */
	BLOCK_MAX_CHARS: 2400,
	/** State file (under CREWLY_HOME) of the nightly pass */
	NIGHTLY_STATE_FILE: 'channel-pages-nightly.json',
	/** Local hour from which the nightly pass may run */
	NIGHTLY_HOUR: 3,
	/** How often the nightly pass checks whether it is due */
	NIGHTLY_CHECK_INTERVAL_MS: 30 * 60 * 1000,
	/** Rooms covered by one nightly pass at most (most active first) */
	NIGHTLY_MAX_ROOMS: 6,
	/** Bytes of the nightly brief kept for its instructions and the pages' current state */
	NIGHTLY_BRIEF_OVERHEAD_BYTES: 3 * 1024,
	/** Characters of a page's current cover lines quoted in the nightly brief */
	NIGHTLY_COVERS_SHOWN_MAX_CHARS: 600,
	/** Share of a room's part of the nightly brief its page's current state may take */
	NIGHTLY_STATE_SHARE: 0.4,
	/** Bytes of a room's headings and clip markers in the nightly brief */
	NIGHTLY_ROOM_FRAME_BYTES: 400,
	/** Characters of a page's current notes quoted in the nightly brief */
	NIGHTLY_NOTES_SHOWN_MAX_CHARS: 400,
	/** Messages of one room quoted in the nightly brief */
	NIGHTLY_MESSAGES_PER_ROOM: 60,
	/** Characters of one quoted message in the nightly brief */
	NIGHTLY_MESSAGE_MAX_CHARS: 240,
	/** `metadata.kind` of the nightly work item */
	NIGHTLY_METADATA_KIND: 'channel_pages_nightly',
} as const;

export const WIKI_KB_CONSTANTS = {
	/** Why a page earns a place in the vault (one is required to create a page). */
	KEEP_BECAUSE: ['changes_decision', 'contradicts', 'hard_fact', 'reusable_method'] as const,
	/** One-line conclusion ("what this means for us") — required on every page. */
	SUMMARY_MAX_CHARS: 240,
	TITLE_MAX_CHARS: 120,
	/**
	 * Human-owned folder at the vault root (#914 P2). Holds the owner's
	 * explicit rules page; frozen for every automated path (ingest, curation,
	 * cleanup, lint) whether or not the vault's SCHEMA.md lists it.
	 */
	OWNER_FOLDER: 'owner',
	/** Per-vault one-line-per-page index read as retrieval step 1. */
	INDEX_FILENAME: 'index.md',
	/** Index bytes returned to an agent before it is cut down to the query's folders. */
	INDEX_MAX_BYTES: 48 * 1024,
	/** Retrieval ledger (JSONL): every query, what it read, and misses. */
	USAGE_FILENAME: 'usage.jsonl',
	USAGE_WINDOW_DAYS: 7,
	/** `via` of a ledger line that records a write (a page or a log entry), not a read. */
	USAGE_WRITE_VIA: 'write',
	/** Most pages listed as an agent's top pages in the usage report. */
	USAGE_TOP_PAGES: 20,
	/** A page whose file has not changed for this many days counts as stale in the usage report. */
	STALE_AFTER_DAYS: 90,
	/** How long the usage report reuses the list of a vault's pages and their change times (ms). */
	USAGE_PAGE_STATS_TTL_MS: 60 * 1000,
	USAGE_MAX_BYTES: 4 * 1024 * 1024,
	/** Pages written by `proposed_only` roles wait here until a canonical role accepts. */
	PROPOSED_DIR: 'llm-curated/_proposed',
	/** Per-page prior revisions (who changed what) — capped per page. */
	HISTORY_DIR: '.wiki-history',
	HISTORY_MAX_REVISIONS: 20,
	/** Bridge: stop re-creating a legacy-migrate WI after this many no-progress strikes. */
	MIGRATE_MAX_STRIKES: 3,
	/** Lint: token-set Jaccard on title+summary above which two pages are flagged as possible duplicates/contradictions. */
	DUPLICATE_JACCARD: 0.5,
	/** Frontmatter keys agents may set. */
	FRONTMATTER_KEYS: ['title', 'summary', 'keep_because', 'tags', 'visibility', 'source', 'caller', 'recorded', 'updated', 'superseded_by', 'superseded_at', 'superseded_reason', 'proposed_by'] as const,
} as const;

/** One day in ms — base unit for the wiki queue ages below. */
const WIKI_QUEUE_DAY_MS = 24 * 60 * 60 * 1000;

/** Memory of what a wiki cleanup review decided to keep. */
export const WIKI_CLEANUP_KEEP_CONSTANTS = {
	/** Record of keep decisions, in the vault root next to the cleanup archive */
	FILENAME: '.wiki-cleanup-keeps.json',
	/** Format version of that file */
	VERSION: 1,
	/** An unchanged page a cleanup review kept is not listed again for this long (days) */
	HOLD_DAYS: 30,
} as const;

/**
 * Wiki ingest queue (`~/.crewly/wiki-queue/`) hygiene (#914). The bridge
 * sweeps the queue once per tick: claims an agent abandoned go back to
 * pending, items nobody processed within the max age move to the
 * dead-letter folder, and a vault whose oldest pending item is older than
 * the alert age is reported to the owner.
 */
export const WIKI_QUEUE_CONSTANTS = {
	/** Pending/claimed items older than this (by `queuedAt`) are moved to the dead-letter folder. */
	MAX_ITEM_AGE_MS: 30 * WIKI_QUEUE_DAY_MS,
	/** Warn the owner when a vault's oldest pending item is older than this. */
	STALE_ALERT_AGE_MS: 7 * WIKI_QUEUE_DAY_MS,
	/** Minimum gap between two stale-queue alerts for the same vault. */
	STALE_ALERT_COOLDOWN_MS: WIKI_QUEUE_DAY_MS,
	/** A claim older than this with no process/skip is released back to pending. */
	CLAIM_TIMEOUT_MS: WIKI_QUEUE_DAY_MS,
	/** Sub-folder of the queue root that holds expired items (kept, never deleted). */
	DEAD_LETTER_DIR: 'dead-letter',
	/**
	 * Code drain (#1345): a pending item nobody claimed within this age is
	 * filed into the vault's `log.md` by the backend, without an LLM.
	 */
	DRAIN_MIN_AGE_MS: WIKI_QUEUE_DAY_MS,
	/** Items filed per drain pass (the pass runs hourly, so a backlog of hundreds clears within a day). */
	DRAIN_BATCH_SIZE: 100,
	/** Pause between two filed items, so a long backlog does not saturate disk I/O. */
	DRAIN_ITEM_PAUSE_MS: 25,
	/** `claimedBy` / caller the drain stamps on items it files. */
	DRAIN_CLAIMANT: 'system:wiki-queue-drain',
} as const;

/**
 * The vault activity log (`llm-curated/log.md`) and what the backend does
 * with it (#1345): dedupe on append, rotation into an archive, recent
 * entries in search, and a weekly digest page compiled from them.
 */
export const WIKI_LOG_CONSTANTS = {
	/** Vault-relative path of the activity log. */
	LOG_RELATIVE_PATH: 'llm-curated/log.md',
	/** Vault-relative folder rotated logs move to (`log-YYYY-MM-DD.md`). Never read by search. */
	ARCHIVE_DIR: 'llm-curated/log-archive',
	/** Rotate when the log is larger than this. */
	ROTATE_MAX_BYTES: 2 * 1024 * 1024,
	/** Rotate when the log holds more entries than this. */
	ROTATE_MAX_ENTRIES: 2000,
	/** After a rotation the fresh log keeps the non-noise entries from this many days. */
	CARRY_FORWARD_DAYS: 30,
	/** Cap on entries carried into the fresh log. */
	CARRY_FORWARD_MAX_ENTRIES: 500,
	/** Search/recall index the entries from this many days. */
	SEARCH_WINDOW_DAYS: 30,
	/** Cap on log entries one vault contributes to a search. */
	SEARCH_MAX_ENTRIES_PER_VAULT: 300,
	/** BM25 score multiplier for a log entry (pages rank above entries of equal relevance). */
	SEARCH_ENTRY_WEIGHT: 0.6,
	/** Separator between the log path and an entry's timestamp in a search hit path. */
	ENTRY_PATH_SEPARATOR: '#',
	/** Recent entry bodies remembered per vault to drop an identical append. */
	DEDUPE_RECENT_ENTRIES: 500,
	/** Bytes of the log tail read once to seed the dedupe set. */
	DEDUPE_SEED_TAIL_BYTES: 256 * 1024,
	/** The digest compiles the uncompiled non-noise entries from this many days. */
	COMPILE_WINDOW_DAYS: 7,
	/** Fewer uncompiled entries than this: no digest page is written. */
	COMPILE_MIN_ENTRIES: 3,
	/** Cap on entries one digest page takes (the rest wait for the next run). */
	COMPILE_MAX_ENTRIES: 150,
	/** Characters of an entry body quoted in the digest. */
	COMPILE_ENTRY_MAX_CHARS: 400,
	/**
	 * Bytes a digest body may take: under the ingest body cap (64 KiB) with
	 * headroom. A longer digest keeps its oldest entries and leaves the rest
	 * for the next run (2026-10-26: five vaults' W44 digests were refused).
	 */
	COMPILE_MAX_BODY_BYTES: 56 * 1024,
	/** Vault-relative folder of digest pages. */
	COMPILE_DIR: 'llm-curated/digests',
	/** Vault-root file remembering which entries were compiled (dot-file: walkers skip it). */
	COMPILE_STATE_FILE: '.wiki-compile-state.json',
	/** Cap on remembered compiled entry keys per vault. */
	COMPILE_STATE_MAX_KEYS: 5000,
	/** Hourly maintenance tick (drain every tick; rotation + compile once per day). */
	MAINTENANCE_INTERVAL_MS: 60 * 60 * 1000,
	/** Rotation + compile run at most this often. */
	MAINTENANCE_DAILY_MS: 24 * 60 * 60 * 1000,
	/** Delay before the boot-time pass, so boot I/O settles first. */
	MAINTENANCE_BOOT_DELAY_MS: 90 * 1000,
	/** Maintenance bookkeeping (last daily pass), under CREWLY_HOME. */
	MAINTENANCE_STATE_FILE: 'wiki-maintenance-state.json',
	/** Kill switch env var; the value `false` disables all wiki maintenance. */
	MAINTENANCE_ENV_KILL_SWITCH: 'CREWLY_WIKI_MAINTENANCE',
} as const;

/**
 * Knowledge gaps (#914 P1): the retrieval ledger records every query that
 * found nothing, and nothing turned those misses into work. Once per ISO
 * week the maintenance daily pass rolls the window's zero-hit queries into
 * one page per vault under `llm-curated/gaps/` and hands the team lead one
 * WorkItem to decide which gaps deserve a page. Deterministic, no LLM.
 */
export const WIKI_GAPS_CONSTANTS = {
	/** Queries from this many days back are rolled up. */
	WINDOW_DAYS: 7,
	/** Vault-relative folder of the weekly gap pages. */
	DIR: 'llm-curated/gaps',
	/** Vault-root file remembering the last week compiled and its WorkItem (dot-file: walkers skip it). */
	STATE_FILE: '.wiki-gaps-state.json',
	/** A query shorter than this is noise (a stray token), not a question. */
	QUERY_MIN_CHARS: 3,
	/** A query longer than this is pasted text, not a question; counted but not listed. */
	QUERY_MAX_CHARS: 160,
	/** Cap on distinct gaps one page lists (the most-asked first). */
	MAX_GAPS_PER_PAGE: 50,
	/** Cap on agent names listed per gap. */
	MAX_AGENTS_PER_GAP: 5,
	/** WorkItem `metadata.kind` of the lead's review item. */
	WORKITEM_KIND: 'wiki-knowledge-gaps',
	/** Session that authors the page. */
	CALLER_SESSION: 'system:wiki-knowledge-gaps',
} as const;

/**
 * Wiki freshness: overdue reviews, expired sentences, a title that moved on
 * without its summary, and the lines a decision leaves behind.
 */
export const WIKI_FRESHNESS_CONSTANTS = {
	/** Frontmatter key of a page's review date (`YYYY-MM-DD`) */
	REVIEW_BY_KEY: 'review_by',
	/** A quoted line is cut to this many characters */
	MAX_LINE_CHARS: 240,
	/** Most changed pages listed per pass */
	MAX_CHANGED_PAGES: 30,
	/** Most pages listed beside one changed page */
	MAX_RELATED_PER_PAGE: 6,
	/** Title words two pages must share to count as related */
	MIN_SHARED_TITLE_KEYS: 2,
	/** Title words that relate nothing */
	TITLE_STOP_WORDS: ['the', 'and', 'for', 'with', 'from', 'that', 'this', 'how', 'why', 'what', 'are', 'not'] as readonly string[],
	/** A decision word shorter than this matches too much */
	MIN_TERM_CHARS: 2,
	/** Most lines quoted per page for one decision */
	MAX_LINES_PER_PAGE: 8,
	/** Most pages listed for one decision */
	MAX_IMPACT_PAGES: 40,
	/** Most decision words accepted in one request */
	MAX_TERMS: 12,
	/** A line that already carries a dated correction is not listed again */
	CORRECTION_RE: /(?:更正|correction|corrected|updated?)\s*[（(]?\s*\d{4}-\d{2}-\d{2}/i,
	/** Vault-root file remembering what the last nightly pass saw and raised (dot-file: walkers skip it) */
	STATE_FILE: '.wiki-freshness-state.json',
	/** The nightly pass looks at pages edited in this window */
	WINDOW_MS: 26 * 60 * 60_000,
	/** Most rows of one kind in the lead's brief */
	MAX_ROWS_PER_SECTION: 20,
	/** WorkItem `metadata.kind` of the lead's item */
	WORKITEM_KIND: 'wiki-freshness',
} as const;

/**
 * Correction ladder (#810): repeated corrections of one class become a
 * team-lead WorkItem asking for a check in code instead of more prose.
 */
export const CORRECTION_LADDER_CONSTANTS = {
	/** Per-project store, under the project data dir */
	STORE_FILE: 'correction-ladder.json',
	/** Occurrences of a class (or after a prose decision) that raise the lead's WorkItem */
	THRESHOLD: 2,
	/** An undecided WorkItem older than this is treated as abandoned and raised again */
	REOPEN_AFTER_MS: 14 * 24 * 60 * 60_000,
	/** The rungs, highest first: make it impossible → catch before merge → catch when it happens → tell them again */
	RUNGS: ['structural', 'check', 'hook', 'prose'],
	/** Class slug bounds */
	CLASS_MIN_CHARS: 2,
	CLASS_MAX_CHARS: 48,
	/** Occurrences kept per class (newest) */
	MAX_OCCURRENCES_KEPT: 20,
	/** Occurrences quoted in the lead's brief */
	OCCURRENCES_IN_BRIEF: 5,
	/** Correction text kept per occurrence */
	OCCURRENCE_TEXT_MAX_CHARS: 400,
	/** WorkItem `metadata.kind` */
	WORKITEM_KIND: 'correction-ladder',
} as const;

/**
 * Daily agent-memory refresh (#1345): what an agent recorded in the wiki
 * log is reflected into its `memory.json` and the project's memory.
 */
export const AGENT_MEMORY_REFRESH_CONSTANTS = {
	INTERVAL_MS: 24 * 60 * 60 * 1000,
	/** Delay before the boot-time catch-up run. */
	BOOT_DELAY_MS: 2 * 60 * 1000,
	/** Entries newer than this are considered on the first run (later runs use the last-run watermark). */
	LOOKBACK_MS: 24 * 60 * 60 * 1000,
	/** Cap on role-knowledge entries added per agent per run. */
	MAX_ENTRIES_PER_AGENT: 10,
	/** Cap on characters of one entry kept as knowledge. */
	ENTRY_MAX_CHARS: 600,
	/** Confidence of a knowledge entry derived from the agent's own log entries. */
	CONFIDENCE: 0.5,
	/** State file (last run per agent), under CREWLY_HOME. */
	STATE_FILE: 'agent-memory-refresh-state.json',
	/** Kill switch env var; the value `false` disables the refresh. */
	ENV_KILL_SWITCH: 'CREWLY_AGENT_MEMORY_REFRESH',
} as const;

/**
 * Automatic per-task work records (#1349): one `(record)` entry per finished
 * WorkItem in the project vault log, compiled into the weekly digest.
 */
export const WORK_RECORD_CONSTANTS = {
	/** Hourly tick: catch-up for finished items without a record, blocked items, deferred items. */
	TICK_MS: 60 * 60 * 1000,
	/** Delay before the boot-time pass, after the other wiki jobs settled. */
	BOOT_DELAY_MS: 3 * 60 * 1000,
	/** A terminal event waits this long before the record is assembled (ticket sync, verify item, evidence land first). */
	EVENT_DELAY_MS: 20 * 1000,
	/** Catch-up looks at items that ended within this many days. */
	CATCHUP_WINDOW_DAYS: 7,
	/** Cap on records written per pass (the rest wait for the next tick). */
	CATCHUP_MAX_PER_PASS: 200,
	/** A record waiting for the owner's OK on a ticket is written anyway after this long. */
	DEFER_MAX_MS: 72 * 60 * 60 * 1000,
	/** An item parked in `blocked` for longer than this gets a blocked record. */
	BLOCKED_AFTER_MS: 24 * 60 * 60 * 1000,
	/** Hard cap on one record's body (the `meta:` line always fits). */
	MAX_CHARS: 2_500,
	/** Characters of the ask quoted. */
	QUOTE_MAX_CHARS: 160,
	/** Characters of the result summary kept. */
	DID_MAX_CHARS: 400,
	/** Cap on output lines and characters per line. */
	MAX_OUTPUTS: 8,
	OUTPUT_MAX_CHARS: 160,
	/** Cap on error lines and characters per line. */
	MAX_ERRORS: 5,
	ERROR_MAX_CHARS: 160,
	/** Cap on helper lines and characters per line. */
	MAX_HELPERS: 6,
	HELPER_MAX_CHARS: 120,
	/** Bytes read from the end of the agent's transcript for the task window. */
	TRANSCRIPT_TAIL_BYTES: 2 * 1024 * 1024,
	/** Transcripts are consulted only for items that ended within this long (older windows are not in the tail). */
	TRANSCRIPT_MAX_AGE_MS: 48 * 60 * 60 * 1000,
	/** Slack around the task window when slicing the transcript. */
	TRANSCRIPT_WINDOW_SLACK_MS: 60 * 1000,
	/** Cap on trace events read per record. */
	TRACE_MAX_EVENTS: 2_000,
	/** State file (recorded keys), under CREWLY_HOME. */
	STATE_FILE: 'work-records-state.json',
	/** Cap on remembered record keys. */
	STATE_MAX_KEYS: 5_000,
	/** Kill switch env var; the value `false` disables work records. */
	ENV_KILL_SWITCH: 'CREWLY_WORK_RECORDS',
	/** Source type of a record entry in the vault log. */
	SOURCE_TYPE: 'work_record',
	/** Prefix of a record's `ref:` (`work-record:<workItemId>#<phase>`). */
	REF_PREFIX: 'work-record:',
	/** Records the startup briefing lists. */
	BRIEFING_MAX: 5,
	/** Characters of one record line in the briefing. */
	BRIEFING_LINE_MAX_CHARS: 240,
	/** WorkItem types that are bookkeeping, never recorded. */
	SKIPPED_TYPES: ['check', 'reconcile', 'confirm', 'ticket_triage', 'autopilot_retro', 'goal_replan', 'ticket_hygiene_review', 'autopilot_self_review'] as readonly string[],
} as const;

/**
 * Memory-aware boot (crewly#1353). On 2026-10-17 a 16 GB Mac kernel-panicked
 * a minute after a Crewly restart: 10 agents restored back-to-back, then the
 * wiki, memory and work-record boot passes on fixed delays, while the machine
 * was already swapping. Pressure mode only engages after two 30 s samples,
 * so the boot restore reads the raw snapshot itself and the boot maintenance
 * passes wait for a quiet machine. Env overrides exist for the two memory
 * thresholds and the launch spacing.
 */
export const BOOT_PRESSURE_CONSTANTS = {
	/** Swap in use at or above this share counts as tight for the boot (`CREWLY_BOOT_PRESSURE_SWAP_PERCENT`). */
	SWAP_USED_PERCENT: 80,
	/** Free memory below this counts as tight for the boot (`CREWLY_BOOT_PRESSURE_MIN_FREE_MB`). */
	MIN_FREE_MB: 3 * 1024,
	/** The free floor is capped at this share of physical memory, so small machines are not always "tight". */
	MIN_FREE_FRACTION: 0.2,
	/** Minimum gap between two boot launches, pressure or not, so RSS growth is visible before the next (`CREWLY_RESTORE_LAUNCH_SPACING_MS`). */
	MIN_LAUNCH_SPACING_MS: 15 * 1000,
	/** Under pressure: how long after an agent registered its process counts as settled before the next launch. */
	SETTLE_AFTER_READY_MS: 20 * 1000,
	/** Under pressure: how often the snapshot is re-read while a launch waits for the machine to calm down. */
	PRESSURE_POLL_MS: 10 * 1000,
	/** A held launch is logged on the first poll and then every this many polls (once a minute at the default poll). */
	PRESSURE_HOLD_LOG_EVERY_POLLS: 6,
	/** Under pressure: an owner-waiting agent waits at most this long for the machine to calm, then launches anyway. */
	PRESSURE_HOLD_MAX_MS: 10 * 60 * 1000,
	/** Under pressure: at most this many boot launches in flight at once. */
	PRESSURE_MAX_CONCURRENCY: 2,
	/** Boot maintenance passes re-check the restore queue and the snapshot this often. */
	MAINTENANCE_POLL_MS: 30 * 1000,
	/** Boot maintenance passes give up waiting after this long and run reduced. */
	MAINTENANCE_WAIT_MAX_MS: 30 * 60 * 1000,
	/** Work records written by the boot pass when it runs reduced (instead of CATCHUP_MAX_PER_PASS). */
	WORK_RECORD_REDUCED_BATCH: 50,
	/** A vault log larger than this is rotated by streaming (tail read, header count) instead of being read whole. */
	ROTATION_STREAM_BYTES: 10 * 1024 * 1024,
	/** Bytes read from the end of a streamed log to pick the entries carried forward. */
	ROTATION_TAIL_BYTES: 2 * 1024 * 1024,
	/** Chunk size of the streaming entry count. */
	ROTATION_CHUNK_BYTES: 1024 * 1024,
	/** The owner gets one line when boot restores have been held back for longer than this. */
	OWNER_NOTE_AFTER_MS: 10 * 60 * 1000,
	/**
	 * Boot launches outside the restore queue (the deferred-start retry) are
	 * held for memory at most this long after boot; afterwards the pressure
	 * mode cap alone decides, because macOS swap stays full for hours after
	 * the pressure is gone and a held agent is still owed something.
	 */
	RETRY_HOLD_MAX_MS: 60 * 60 * 1000,
	/** Env override of SWAP_USED_PERCENT. */
	ENV_SWAP_PERCENT: 'CREWLY_BOOT_PRESSURE_SWAP_PERCENT',
	/** Env override of MIN_FREE_MB. */
	ENV_MIN_FREE_MB: 'CREWLY_BOOT_PRESSURE_MIN_FREE_MB',
	/** Env override of MIN_LAUNCH_SPACING_MS. */
	ENV_LAUNCH_SPACING_MS: 'CREWLY_RESTORE_LAUNCH_SPACING_MS',
} as const;

/**
 * Startup briefing content (#1345): wiki pages, recent lessons and open
 * owner threads an agent gets at registration, on top of its session memory.
 */
export const STARTUP_BRIEFING_CONSTANTS = {
	/** Hard cap on the whole section. */
	MAX_CHARS: 12_000,
	/** Cap on the wiki index excerpt. */
	INDEX_MAX_CHARS: 4_000,
	/** Most-recently-changed topic pages listed. */
	RECENT_PAGES: 5,
	/** Characters of a page summary shown. */
	PAGE_SUMMARY_MAX_CHARS: 240,
	/** Lessons from this many days back. */
	LESSONS_DAYS: 7,
	/** Cap on lessons listed. */
	LESSONS_MAX: 12,
	/** Characters of one lesson shown. */
	LESSON_MAX_CHARS: 300,
	/** Cap on owner threads listed. */
	THREADS_MAX: 5,
	/** Characters of a thread preview shown. */
	THREAD_PREVIEW_MAX_CHARS: 160,
	/** Section heading. */
	HEADING: '## Your Project Knowledge',
} as const;

/**
 * Standing-answer pages (#816): a few question-anchored pages per scope,
 * read at boot as a plain file read (no retrieval, no LLM) and refreshed by
 * an agent only when the memory behind them has moved.
 */
export const STANDING_ANSWERS_CONSTANTS = {
	/** Project pages live here, under the project's `.crewly` data dir. */
	PROJECT_DIR: 'wiki/llm-curated/standing',
	/**
	 * The owner's explicit rules page (#914 P2), under the project's `.crewly`
	 * data dir: inside the wiki vault so it is browsable, but in the frozen
	 * `owner/` folder, outside `llm-curated/`, so no automated pass rewrites it.
	 */
	OWNER_RULES_FILE: 'wiki/owner/rules.md',
	/** Page id of the owner rules page. */
	OWNER_RULES_PAGE_ID: 'owner-rules',
	/**
	 * Per-project standing questions (#914 P2), under the project's `.crewly`
	 * data dir: `{ "questions": [{ id, question, source, match? }] }`.
	 */
	QUESTIONS_FILE: 'standing-questions.json',
	/** Custom questions read per project; the rest of the file is ignored. */
	CUSTOM_QUESTIONS_MAX: 10,
	/** Cap on a custom question. */
	QUESTION_MAX_CHARS: 200,
	/** Cap on `match` keywords of a custom question. */
	MATCH_MAX_TERMS: 10,
	/** The agent page, under `<CREWLY_HOME>/agents/<session>/`. */
	AGENT_FILE: 'standing.md',
	/** Page id of the agent page. */
	AGENT_PAGE_ID: 'unfinished-work',
	/** Hard cap on the whole Standing Answers prompt section (~2 000 tokens). */
	PROMPT_MAX_CHARS: 8000,
	/** Cap on one page's body inside the prompt. */
	PROMPT_PAGE_MAX_CHARS: 3000,
	/** Cap on one section body written through the API. */
	SECTION_MAX_CHARS: 1500,
	/** Cap on a section heading. */
	HEADING_MAX_CHARS: 80,
	/** Cap on citations per section. */
	MAX_CITES_PER_SECTION: 20,
	/** Entries listed in a refresh WorkItem brief. */
	BRIEF_MAX_ENTRIES: 30,
	/** Characters of each entry shown in a refresh brief. */
	BRIEF_ENTRY_MAX_CHARS: 240,
	/** Shared topic words that flag two same-day entries as a possible supersede pair (#884). */
	SUPERSEDE_MIN_SHARED_WORDS: 2,
	/** Refresh tick interval when CREWLY_WIKI_REFLECT_INTERVAL_MS is unset (the reflect default). */
	REFRESH_INTERVAL_MS: 60 * 60 * 1000,
	/** Minimum time between two refresh WorkItems for the same page. */
	REFRESH_COOLDOWN_MS: 6 * 60 * 60 * 1000,
	/** At most this many refresh WorkItems per tick (PTY paste-flood guard). */
	REFRESH_MAX_CREATES_PER_TICK: 2,
	/**
	 * A refresh WorkItem that failed or was cancelled without writing the page
	 * is retried even though the source watermark has not moved again (it
	 * otherwise would not be re-raised until new memory arrives). Bounded so a
	 * page that keeps failing does not retry forever.
	 */
	REFRESH_MAX_RETRIES: 2,
	/** Refresh bookkeeping (last raised watermark per page), under CREWLY_HOME. */
	REFRESH_STATE_FILE: 'standing-refresh-state.json',
	/**
	 * Change history of a page (#914 P1 delta edits): the page as it was before
	 * each content change, plus one `changes.log` line per section write. Project
	 * pages keep it under `<project data dir>/<HISTORY_DIR>/<pageId>/`, outside
	 * the wiki vault so the index never sees it; the agent page under
	 * `agents/<session>/<HISTORY_DIR>/`.
	 */
	HISTORY_DIR: 'standing-history',
	/** Snapshots kept per page; the oldest are pruned on each write. */
	HISTORY_KEEP: 30,
	/** Lines kept in a page's `changes.log`. */
	HISTORY_LOG_KEEP: 500,
	/** `metadata.kind` of refresh WorkItems. */
	WORKITEM_KIND: 'standing-refresh',
	/**
	 * Decisions whose title starts with this are task-completion records that
	 * report-status files automatically, not decisions; they are out of scope
	 * for "decisions in force" (in this repo: 229 of 327 decision entries).
	 */
	COMPLETED_DECISION_PREFIX: '[COMPLETED]',
	/**
	 * Agent-memory entries starting with this are report-status completion
	 * learnings ("Task completed: <summary>"). Done work is neither
	 * unfinished nor blocking, so they are out of scope for the agent page
	 * and do not move its watermark; "Task failed:"/"Task blocked:" stay in.
	 */
	COMPLETED_LEARNING_PREFIX: 'Task completed:',
} as const;

/**
 * Per-WorkItem git worktrees (#814). Opt-in per project in v1
 * (`Project.worktrees = 'on'`); a team can opt out (`Team.worktrees =
 * 'off'`); `CREWLY_WORKTREES=off` disables them everywhere.
 */
export const WORKTREE_CONSTANTS = {
	/** Worktrees live here, relative to the repo root (gitignored via .crewly). */
	DIR: '.crewly/worktrees',
	/** Per-worktree manifests (symlinks, copies, base) live here, inside DIR. */
	META_DIR: '.meta',
	/** Branch name prefix: `wi/<workItemId>`. */
	BRANCH_PREFIX: 'wi/',
	/** Repo-root file listing gitignored-but-needed files to copy in. */
	INCLUDE_FILE: '.worktreeinclude',
	/** Cap on `.worktreeinclude` entries honoured. */
	INCLUDE_MAX_ENTRIES: 50,
	/** Heavy directories symlinked (not copied) from the repo root when present and untracked. */
	DEFAULT_SHARED_DIRS: ['node_modules'] as readonly string[],
	/**
	 * Workspace packages' install dirs (`backend/node_modules`,
	 * `packages/ui/node_modules`) are symlinked too when the lock file is
	 * identical in repo and worktree (crewly#1354): searched this deep.
	 */
	NESTED_INSTALL_DEPTH: 2,
	/** Lock files compared (first one present in the repo decides). */
	LOCK_FILES: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'] as readonly string[],
	/** Directories never descended into while looking for nested install dirs. */
	NESTED_INSTALL_SKIP_DIRS: ['node_modules', '.git', '.crewly', '.claude', 'dist', '.next'] as readonly string[],
	/** Marker line for the entries this feature adds to `.git/info/exclude`. */
	EXCLUDE_MARKER: '# crewly worktree shared paths (#814) — never commit these',
	/** Timeout for local git commands (checkout of a large repo can take minutes under load). */
	GIT_TIMEOUT_MS: 10 * 60 * 1000,
	/** Timeout for `git ls-remote` (offline must not hang the sweep). */
	REMOTE_TIMEOUT_MS: 15_000,
	/** Orphan sweep interval. */
	SWEEP_INTERVAL_MS: 30 * 60 * 1000,
	/** Kill switch env var; the value `off` disables worktrees everywhere. */
	ENV_KILL_SWITCH: 'CREWLY_WORKTREES',
	/** WorkItem metadata key holding the worktree record. */
	METADATA_KEY: 'worktree',
} as const;

/** One of {@link WIKI_KB_CONSTANTS.KEEP_BECAUSE}. */
export type WikiKeepBecause = (typeof WIKI_KB_CONSTANTS.KEEP_BECAUSE)[number];

/** How many recent thread channels an owner notification tries before giving up when SLACK_DEFAULT_CHANNEL is unset. */
export const SLACK_NOTIFICATION_FALLBACK_MAX_CANDIDATES = 4;

/**
 * Appended to every reply instruction an agent gets (owner, 2026-09-24): size
 * the job first; a long one gets a short interim note (understanding + plan)
 * before the work, so the owner is not left with only "is working on it…".
 * `{cmd}` is the interim form of the agent's reply skill.
 */
export const CHAT_REPLY_PACING_HINT =
	'Reply pacing: size the job before you start. If you can finish it in a minute or two (a quick lookup, a one-line answer, a single edit) → just do it and send one reply when done. ' +
	'If it takes longer (several steps, running commands, opening a browser, reading a lot of material, expected to take more than about 3 minutes) → **first** reply with a sentence or two ({cmd}): what you understand the ask to be, how you plan to do it, roughly how long it will take, and anything you need them to confirm; ' +
	'then start, and send the final reply when done. Do not post progress updates in between unless you hit a blocker or the plan changes. ' +
	'When the person is answering a question you asked, or gave you new information or a decision, reply with at least a short acknowledgement (e.g. "Got it, going with X") — silence makes them think nobody saw it; only closers like "ok" or "thanks" may go unanswered.';

/** Unassigned work goes to a decider and moves up when not taken (owner, 2026-09-24). */
export const UNASSIGNED_ROUTE_CONSTANTS = {
	/** A decider has this long to take an item before it moves one level up (ms) */
	ESCALATE_AFTER_MS: 30 * 60 * 1000,
	/** How often routed items are checked (ms) */
	SWEEP_INTERVAL_MS: 5 * 60 * 1000,
} as const;

export const SLACK_TYPING_CONSTANTS = {
	/** Placeholder text once the agent holds the message. "working on it", not "typing": an agent that has the message is usually reading files, running commands or looking things up — typing is the last step. */
	TYPING_TEXT: '⚙️ {name} is working on it…',
	/** Shown while an idle agent is being started + registered (cold start) */
	WAKING_TEXT: '🌙 {name} is waking up…',
	/** Shown when a cold start is taking longer than WAKING_SLOW_MS */
	WAKING_SLOW_TEXT: '🌙 {name} is still starting up (a cold start takes 1–2 minutes)…',
	WAKING_SLOW_MS: 60 * 1000,
	/** Shown while the agent's start waits for a free slot: the message is held and delivered when it starts (not a failure) */
	QUEUED_TEXT: '🕐 {name} will pick this up shortly — the reply will follow here.',
	/** Shown when the agent is paused on a usage limit and the message is queued until reset */
	USAGE_LIMITED_TEXT: '⏸️ {name} is paused on a usage limit — your message is queued and the reply will follow once usage resets.',
	/** Shown when the agent cannot start until the owner answers an auto-run approval card; `{card}` is ` (card D-12)` or empty */
	APPROVAL_WAIT_TEXT: "🔒 {name} is stopped until you answer an approval card{card}: its project has auto-run commands that need your OK. Crewly keeps trying and the reply will follow here once you allow them.",
	/** Shown when the message could not be delivered even after Crewly retried; never asks the owner to resend */
	FAILED_TEXT: "⚠️ {name} couldn't take this message just now — Crewly will keep trying and the reply will follow here if it gets through.",
	/** What the placeholder becomes when the agent has not replied in time */
	TIMEOUT_TEXT: '⏱ {name} is still working on this — the reply will follow.',
	/** TIMEOUT_TEXT when the agent is running a task that came from this same thread */
	TIMEOUT_TASK_TEXT: '⏱ {name} is still working on this (now on: {task}) — the reply will follow.',
	/** TIMEOUT_TEXT when the agent handed this thread's work to teammates and is waiting for them */
	TIMEOUT_WAITING_TEXT: '⏱ {name} is still working on this (waiting for {who}) — the reply will follow.',
	/** The three timeout notes for a person who writes Chinese (shown to that person in Slack) */
	TIMEOUT_TEXT_ZH: '⏱ {name} 还在处理这件事，稍后回复。',
	TIMEOUT_TASK_TEXT_ZH: '⏱ {name} 还在处理这件事（正在做：{task}），稍后回复。',
	TIMEOUT_WAITING_TEXT_ZH: '⏱ {name} 还在处理这件事（在等 {who}），稍后回复。',
	/** Most teammates named in a "waiting for" timeout note */
	TIMEOUT_WAITING_MAX_NAMES: 3,
	/** Follow-up prefixes of a task title that are not shown in a timeout note */
	TIMEOUT_TASK_TITLE_PREFIX: /^(?:\s*(?:Verify|Review|Retry\s+\d+\s*\/\s*\d+(?:\s*\([^)]*\))?)\s*:\s*)+/i,
	/** How long the timeout note waits for its language and activity lookups before going out plain (ms) */
	TIMEOUT_CONTEXT_WAIT_MS: 3 * 1000,
	/** How long a placeholder waits for the reply before it is edited to TIMEOUT_TEXT */
	TIMEOUT_MS: 5 * 60 * 1000,
	/** Slack errors meaning the agent's bot cannot post in that channel at all (not a member of a private channel, or gone) */
	UNREACHABLE_CHANNEL_ERROR: /\b(channel_not_found|not_in_channel|is_archived)\b/,
	/** After such an error, no placeholder is tried for that agent in that channel for this long (ms) */
	UNREACHABLE_CHANNEL_MS: 60 * 60 * 1000,
	/** A timed-out placeholder is still removed by a reply arriving within this long (ms) */
	EXPIRED_KEEP_MS: 24 * 60 * 60 * 1000,
	/**
	 * A `slack-post` that names no thread answers an owed placeholder only if
	 * that placeholder went up this recently. Older ones belong to questions
	 * from another turn; a scheduled post was captured into those threads (#808).
	 */
	UNTHREADED_ANSWER_MAX_AGE_MS: 30 * 60 * 1000,
	/** A placeholder younger than this is not taken down when the turn ends (race with delivery) */
	SETTLE_MIN_AGE_MS: 30 * 1000,
	/** Answers posted in a thread are remembered this long for settling placeholders at turn end (ms) */
	ANSWERED_KEEP_MS: 24 * 60 * 60 * 1000,
	/**
	 * A placeholder skipped at turn end for being too young is looked at
	 * again once it is SETTLE_MIN_AGE_MS old, plus this margin — and taken
	 * down then unless the agent is mid-turn. Without the second look it
	 * stayed until the agent's NEXT turn ended, which can be hours
	 * (2026-09-28: "Ella is working on it…" left under an answered thread).
	 */
	SETTLE_RECHECK_MARGIN_MS: 2 * 1000,
	/**
	 * How an answer replaces its thread's placeholder. `true` = the oldest
	 * placeholder is edited into the answer (chat.update) and any others in
	 * the thread are deleted, so nothing is left behind (2026-09-28).
	 * `false` = the 2026-09-23 behaviour: the answer is posted as a new
	 * message (Slack notifies on new messages, not on edits) and the
	 * placeholders are deleted after it.
	 * Owner-facing default is `false`: a reply must notify (edits don't), and
	 * the placeholder races that left "working on it…" behind are fixed.
	 */
	REPLACE_BY_EDIT: false,
	/** Fallback text when a settled placeholder cannot be deleted */
	SETTLED_TEXT: '✓ {name} read this — no reply needed.',
	/** Reaction put on the person's message when the agent settled it without replying */
	SETTLED_REACTION: 'white_check_mark',
	/** Placeholders restored after a restart that nobody claims within this long are taken down */
	BOOT_ORPHAN_MS: 15 * 60 * 1000,
	/** File (under CREWLY_HOME) where outstanding placeholders survive a restart */
	STORE_FILENAME: 'slack-typing-placeholders.json',
	/**
	 * Metadata flag on an agent message that is an interim note ("got it —
	 * here is my plan") rather than the answer: the Slack mirror posts it and
	 * puts the working-on-it placeholder back under it, and the ticket loop
	 * does not count it as the answer (owner, 2026-09-24).
	 */
	INTERIM_METADATA_KEY: 'interim',
	/**
	 * How long after an owner's Slack message was delivered the harness
	 * watches its recipients for a turn to start. The first recipient seen
	 * going busy in that window gets the "working on it" placeholder posted
	 * for it — no longer left to the agent calling `reply-channel --working`
	 * (2026-09-30: Owen worked 3.5 min on a #pro-ce message with nothing
	 * showing). 60 s, not 30: busy is observed by the 30 s ActivityMonitor
	 * poll, so a turn that starts right after delivery can be seen up to one
	 * poll later, and the PTY write itself takes a few seconds.
	 */
	AUTO_WORKING_WINDOW_MS: 60 * 1000,
	/** A watched delivery that never reports its outcome is dropped after this (cold starts take 1–2 min) */
	AUTO_WORKING_DELIVERY_MAX_MS: 10 * 60 * 1000,
	/** Deliveries still watched at once; the oldest is dropped past this */
	AUTO_WORKING_MAX_WATCHES: 200,
	/**
	 * A scheduled brief (trigger / cron work item, `[SCHEDULED]` message)
	 * delivered to an agent this long before an owner message's watch opened,
	 * or any time after, means the agent's next turn is the scheduled one: it
	 * gets no "working on it" under the owner's message. Busy is seen up to a
	 * 30 s poll late, so a brief written just before the owner's message can
	 * still be the turn that shows up.
	 */
	AUTO_WORKING_SCHEDULED_GRACE_MS: 30 * 1000,
} as const;

/**
 * A card answered by typing in its thread when the owner's message reaches
 * another machine of the account (decision-remote-reply.service.ts).
 */
export const DECISION_REMOTE_REPLY_CONSTANTS = {
	/** Relay message: "read this thread message yourself" */
	MESSAGE_TYPE: 'decision_thread_reply',
	/** A (channel, ts) is looked at once within this window (ms) */
	DEDUPE_MS: 10 * 60 * 1000,
	DEDUPE_MAX: 500,
	/** Slack reads allowed per minute, for each side */
	READS_PER_MINUTE: 20,
	/** Pages of 100 replies read when looking for cards in a thread */
	MAX_PAGES: 3,
	/** Machines one reply is passed to */
	MAX_TARGETS: 3,
	FETCH_TIMEOUT_MS: 10_000,
} as const;

/**
 * Slack thread context read at delivery time.
 *
 * Cloud drops Slack events written by the account's own bots (loop guard),
 * so a post by an agent on another machine never reaches this one. When a
 * message in that thread is then delivered here, the agent is shown what the
 * thread actually says — fetched read-only from Slack, never recorded
 * locally (2026-09-28, #daily-info: "@Atlas 看看上面的这些").
 */
export const SLACK_THREAD_CONTEXT_CONSTANTS = {
	/** Oldest owner post a backfill still records as verified owner words. */
	BACKFILL_OWNER_MAX_AGE_MS: 10 * 60 * 1000,
	/** Whether the Slack context block is fetched at all */
	ENABLED: true,
	/** Most messages shown (newest kept) */
	MAX_MESSAGES: 40,
	/**
	 * Character budget of the whole block's message lines (newest kept).
	 * 5 000 → 12 000 (crewly#1344): with the thread root always shown and
	 * 1 500 characters per message, eight messages no longer fit in 5 000,
	 * and the owner approved the larger prompt over agents that could not see
	 * what the thread was about.
	 */
	MAX_CHARS: 12_000,
	/** Characters kept per message before clipping */
	PER_MESSAGE_CHARS: 4_000,
	/**
	 * Characters kept per message in the rendered block. The block is a
	 * compact "thread so far", not a transcript: a 4 000-char draft pasted in
	 * the thread made the prompt 13.5k chars, the busy-agent note cut it at
	 * 6 000, and the newest posts and the owner's ping were the part cut
	 * (2026-10-08, #content-team). 500 → 1 500 (crewly#1344): 500 cut most
	 * owner briefs mid-sentence; the busy-agent note now keeps the block's end.
	 */
	BLOCK_PER_MESSAGE_CHARS: 1_500,
	/** The block shows at least this many of the newest messages, or everything since the agent's own last post when that is more */
	BLOCK_RECENT_MESSAGES: 8,
	/**
	 * The thread's root message is always in the block, even when it is
	 * older than the window — it says what the thread is about (crewly#1344).
	 * Shown with this marker and a line saying how many messages were skipped.
	 */
	ROOT_MARK: '(thread root)',
	/** Marks a line addressed to the agent (or a person's post) after its last post in the thread */
	UNANSWERED_MARK: '⟵ not answered by you yet',
	/**
	 * Said after a bare @-mention (no text). `{name}` = who pinged, `{where}` =
	 * "in this thread" / "in this channel", `{what}` = what to read above.
	 */
	BARE_MENTION_NOTE:
		'{name} pinged you {where} with no text — read the {what} above and act on what is pending for you there (oldest unanswered request first). Do not switch to another topic.',
	/** Metadata flag on chat rows recorded from a Slack thread read (posts this machine never received) */
	BACKFILL_METADATA_KEY: 'slackBackfill',
	/** Recent channel messages read before a top-level @-mention */
	CHANNEL_HISTORY_LIMIT: 15,
	/** Page size for `conversations.replies` */
	REPLIES_PAGE_SIZE: 200,
	/** Most `conversations.replies` pages read for one thread */
	REPLIES_MAX_PAGES: 5,
	/** How long one (channel, thread) fetch is reused */
	CACHE_TTL_MS: 60_000,
	/** Most cached threads kept */
	CACHE_MAX_ENTRIES: 200,
	/** How long a resolved user / bot name is reused */
	NAME_CACHE_TTL_MS: 60 * 60 * 1000,
	/** Most distinct users resolved via `users.info` for one block */
	MAX_NAME_LOOKUPS: 25,
	/** Per-request timeout; delivery never waits longer than a few of these */
	FETCH_TIMEOUT_MS: 5_000,
	/** A recurring read failure (same channel and reason) is logged again after this long (ms) */
	FAILURE_RELOG_MS: 10 * 60 * 1000,
	/** Back-off after a 429 without a usable Retry-After (ms) */
	DEFAULT_RETRY_AFTER_MS: 30_000,
	/** Slack Web API base URL */
	API_BASE_URL: 'https://slack.com/api',
	/**
	 * Slack error codes after which the next candidate token is tried: this
	 * token's app is not in the conversation or cannot read it.
	 */
	TRY_NEXT_TOKEN_ERRORS: [
		'not_in_channel',
		'channel_not_found',
		'missing_scope',
		'not_authed',
		'invalid_auth',
		'token_revoked',
		'account_inactive',
		'no_permission',
	] as readonly string[],
	/** Message subtypes that are conversation, not channel housekeeping */
	CONTENT_SUBTYPES: ['bot_message', 'thread_broadcast', 'file_share', 'me_message'] as readonly string[],
} as const;

/**
 * How a Slack-authored chat row is shown to a reader (the Cloud portal, the
 * local chat): who wrote it, by name, and which Slack files it carries.
 * Display only — none of these keys is evidence of who said what
 * ({@link OWNER_EVIDENCE_METADATA} is).
 */
export const SLACK_MESSAGE_DISPLAY_CONSTANTS = {
	/** Metadata key: the Slack author's display name (`Steve Huang`) */
	USER_NAME_METADATA_KEY: 'slackUserName',
	/** Metadata key: the Slack author's profile picture (an https URL on Slack's image host) */
	USER_IMAGE_METADATA_KEY: 'slackUserImage',
	/** Metadata key: true when the Slack author is the owner's Slack user (naming only, never approval) */
	AUTHOR_IS_OWNER_METADATA_KEY: 'slackAuthorIsOwner',
	/** Metadata key: the Slack files of the message, as `SlackMessageFileCard[]` */
	FILES_METADATA_KEY: 'slackFiles',
	/** Metadata key: the exact `[attachments: …]` text in `content` that `slackFiles` replaces */
	FILES_TEXT_METADATA_KEY: 'slackFilesText',
	/** A sender "name" that is really a raw Slack user / bot id */
	RAW_USER_ID_PATTERN: /^[UWB][A-Z0-9]{6,}$/,
	/** How long a resolved display name is reused */
	NAME_CACHE_TTL_MS: 6 * 60 * 60 * 1000,
	/** How long a failed lookup is not repeated */
	NAME_MISS_TTL_MS: 5 * 60 * 1000,
	/** Most names kept */
	NAME_CACHE_MAX: 2000,
	/** Longest a message list waits for names it does not have yet (ms) */
	READ_NAME_TIMEOUT_MS: 1500,
	/** Most distinct users looked up for one message list */
	MAX_READ_NAME_LOOKUPS: 10,
	/** Most files described on one message */
	MAX_FILES_PER_MESSAGE: 10,
} as const;


/**
 * Crewly channels (specs/2026-10-07-crewly-channels.md): a named room whose
 * members are agents from any team, matched to a Slack channel when Slack is
 * connected.
 */
export const CREWLY_CHANNEL_CONSTANTS = {
	/** The portal's recent rooms: a person wrote in them within this many days, at most this many */
	RECENT_ROOMS_DAYS: 14,
	RECENT_ROOMS_MAX: 10,
	/** Registry filename under CREWLY_HOME */
	STORE_FILENAME: 'crewly-channels.json',
	/** Most agents one channel may hold (same cap as a huddle) */
	MAX_MEMBERS: 50,
	/** Longest purpose line (Slack's purpose limit) */
	MAX_PURPOSE_LENGTH: 250,
	/** A list call refreshes names/members from Slack at most this often (ms) */
	SLACK_REFRESH_MIN_INTERVAL_MS: 60 * 1000,
	/** Purpose used when the owner gives none */
	DEFAULT_PURPOSE: 'Crewly channel',
	/** How often channels are checked against Slack in the background, incl. linking ones made while Slack was off (ms) */
	SLACK_SYNC_INTERVAL_MS: 5 * 60 * 1000,
	/**
	 * Agent-to-agent hand-offs in a channel without Slack, in a row, before the
	 * owner speaks again. Past it an agent's @ is recorded but wakes nobody
	 * (the same cap Cloud applies to agent posts in shared Slack rooms).
	 */
	AGENT_CHAIN_MAX: 8,
} as const;

export const SLACK_TEAM_CHANNEL_CONSTANTS = {
  /** How long a channel member list is trusted when picking between same-named agents. */
  MEMBER_CACHE_TTL_MS: 5 * 60 * 1000,
	/** First check of ad-hoc room members against Slack, after start (ms) */
	ADHOC_PRUNE_FIRST_DELAY_MS: 2 * 60 * 1000,
	/** How often ad-hoc room members are checked against Slack (ms) */
	ADHOC_PRUNE_INTERVAL_MS: 6 * 60 * 60 * 1000,
	/** Mapping store filename under CREWLY_HOME */
	STORE_FILENAME: 'slack-team-channels.json',
	/** Slack's hard limit on channel-name length */
	MAX_CHANNEL_NAME_LENGTH: 80,
	/** Slack's hard limit on channel purpose length */
	MAX_PURPOSE_LENGTH: 250,
	/** Max Levenshtein distance for a "did you mean @x?" suggestion */
	MENTION_SUGGEST_MAX_DISTANCE: 2,
	/** Max suggestions offered for one unknown @name */
	MENTION_SUGGEST_MAX: 3,
	/**
	 * Huddle-message metadata key: Slack users the message @'d who are
	 * people, not Crewly agents (nor any bot we can identify). When set, the message
	 * names its addressees, so no agent is drawn in by thread engagement or
	 * the "nobody addressed" fallback (specs/slack-room-presence.md).
	 */
	PEOPLE_MENTIONS_METADATA_KEY: 'slackMentionedPeople',
	/**
	 * Huddle-message metadata key: why a message with no @ of its own was
	 * treated as addressed to people — `same-sender-followup` or
	 * `person-exchange` (specs/slack-room-presence.md "Follow-ups of a
	 * person-to-person exchange").
	 */
	ADDRESSEE_INHERITED_METADATA_KEY: 'slackAddresseeInherited',
	/**
	 * Huddle-message metadata key: agents Cloud says the message @'d
	 * (`mentionedAgentSessions`), wherever they run. A thread whose latest
	 * addressed human message names an agent is not a person-to-person exchange.
	 */
	AGENT_MENTIONS_METADATA_KEY: 'slackMentionedAgents',
	/**
	 * A message with no @ that its sender posts this soon after their own
	 * message to people only, in the same conversation, is addressed to the
	 * same people (2026-10-02, #personal-assistant-team: the owner answered a
	 * colleague in two messages 35 s apart, and the second, un-@'d, woke Aria).
	 * Overridden by the env var named in PEOPLE_FOLLOWUP_WINDOW_ENV.
	 */
	PEOPLE_FOLLOWUP_WINDOW_MS: 5 * 60 * 1000,
	/** Env var that overrides PEOPLE_FOLLOWUP_WINDOW_MS (milliseconds). */
	PEOPLE_FOLLOWUP_WINDOW_ENV: 'CREWLY_SLACK_PEOPLE_FOLLOWUP_WINDOW_MS',
	/**
	 * How long a thread counts as a person-to-person exchange after its last
	 * human-to-human @: an un-@'d message within this time of it is context
	 * only; after it, the normal rules apply again (owner, 2026-10-02).
	 * Overridden by the env var named in PERSON_EXCHANGE_WINDOW_ENV.
	 */
	PERSON_EXCHANGE_WINDOW_MS: 30 * 60 * 1000,
	/** Env var that overrides PERSON_EXCHANGE_WINDOW_MS (milliseconds). */
	PERSON_EXCHANGE_WINDOW_ENV: 'CREWLY_SLACK_PERSON_EXCHANGE_WINDOW_MS',
	/** Reaction added to a routed inbound message while the team works on it */
	INBOUND_REACTION: 'eyes',
	/** How many routed Slack messages to remember for duplicate-copy suppression */
	SEEN_INBOUND_MAX: 500,
	/** How long a message's first copy holds off a second copy still racing it (ms) */
	INBOUND_IN_FLIGHT_MS: 30_000,
	/** Synthetic team-id prefix for channels linked on the fly (no Crewly team behind them) */
	ADHOC_TEAM_PREFIX: 'adhoc:',
	/** Slack's error code for a channel that was archived (`conversations.join` / `invite`) */
	ARCHIVED_ERROR_CODE: 'is_archived',
	/**
	 * How long an owner's room message that reached nobody on this machine
	 * waits for any agent (here or on another machine) to take it before this
	 * machine wakes the room's lead itself — or, with no lead here, says so in
	 * the thread. Cloud's presence can say "someone elsewhere is awake" while
	 * that agent, told only optionally, stays quiet (2026-09-30, Think Tank room).
	 */
	ROOM_UNANSWERED_FALLBACK_MS: 90 * 1000,
	/**
	 * How long the one backup machine of a shared room waits, for an owner
	 * message it deferred to the room's owner machine, before handing it to
	 * its own best responder. The owner machine's agent normally answers
	 * (or shows "working on it") well inside this; it only fires when that
	 * agent never replied (2026-10-14, #ce-x-wang-law: the owner machine's
	 * runtime was broken and nobody answered). Longer than the 90 s fallback
	 * on purpose: the owner machine runs its own 90 s fallback first.
	 */
	ROOM_TAKEOVER_WATCH_MS: 10 * 60 * 1000,
	/**
	 * A takeover watch that finds only a "working on it" placeholder (no
	 * real reply) looks again this many times, ROOM_TAKEOVER_WATCH_MS apart,
	 * before this machine takes the message over. The placeholder used to
	 * count as held for good, so a remote agent that put one up and then
	 * never answered left the owner without a reply (2026-12-05, #normandy).
	 * Seven looks in all (70 min): a busy remote agent has answered after
	 * more than an hour, and a second answer is worse than a late one.
	 */
	ROOM_TAKEOVER_PLACEHOLDER_RECHECKS: 6,
	/**
	 * Pending unanswered-message watches survive a restart in this file
	 * (under CREWLY_HOME): a watch armed seconds before a restart would
	 * otherwise vanish with its timer.
	 */
	ROOM_UNANSWERED_STORE_FILENAME: 'slack-room-unanswered.json',
	/** A restored watch fires no sooner than this after boot (Slack and the agents come up first). */
	ROOM_UNANSWERED_RESTORE_GRACE_MS: 60 * 1000,
	/** A restored watch older than this is dropped: the owner-message watchdog owns long waits. */
	ROOM_UNANSWERED_RESTORE_MAX_AGE_MS: 6 * 60 * 60 * 1000,
	/** The in-thread line when nobody could take an owner's room message. */
	ROOM_UNANSWERED_NOTE: 'No agent picked up this message (nobody in the room was awake to take it). Please @ an agent and send it again.',
	/**
	 * How long routing an owner's recorded room message may take to REACH
	 * dispatch before the route guard rescues it with the unanswered-message
	 * fallback. Dispatch itself (sequential cold starts) is never timed.
	 * crewly#1015 §7.
	 */
	ROUTE_STALL_MS: 4 * 60 * 1000,
	/** Env override for ROUTE_STALL_MS (ms; tests) */
	ROUTE_STALL_ENV: 'CREWLY_ROOM_ROUTE_STALL_MS',
	/**
	 * Each step before dispatch (room presence, dispatch plan, seen reaction,
	 * placeholders, roster, ticket intake, thread context) may take this long;
	 * then routing goes on without it.
	 */
	ROUTE_STEP_TIMEOUT_MS: 30 * 1000,
	/** Env override for ROUTE_STEP_TIMEOUT_MS (ms; tests) */
	ROUTE_STEP_TIMEOUT_ENV: 'CREWLY_ROOM_ROUTE_STEP_TIMEOUT_MS',
	/** The in-thread line when routing an owner's room message got stuck and no agent here could take it. */
	ROOM_ROUTE_STALLED_NOTE: "Crewly couldn't get this message to an agent (routing it got stuck). Please @ an agent and send it again.",
	/** How many recent huddle turns to scan for the room's last local speaker. */
	ROOM_LAST_SPEAKER_SCAN: 50,
	/** Fallback icon when a member has no avatar */
	DEFAULT_ICON_EMOJI: ':robot_face:',
	/** Per-role icon fallbacks (Slack emoji names) */
	ROLE_ICON_EMOJI: {
		'team-leader': ':crown:',
		tpm: ':clipboard:',
		developer: ':computer:',
		'frontend-developer': ':art:',
		'backend-developer': ':gear:',
		'fullstack-dev': ':hammer_and_wrench:',
		qa: ':mag:',
		'qa-engineer': ':mag:',
		designer: ':art:',
		'product-manager': ':compass:',
		architect: ':triangular_ruler:',
		sales: ':handshake:',
		support: ':telephone_receiver:',
		marketing: ':mega:',
	} as Record<string, string>,
} as const;

/**
 * Constants for Slack agent identities — one real Slack bot user per agent,
 * provisioned through Crewly Cloud (`/api/cloud/slack/*`).
 */
export const SLACK_AGENT_IDENTITY_CONSTANTS = {
	/** Local identity cache filename under CREWLY_HOME (mode 0600) */
	STORE_FILENAME: 'slack-agent-identities.json',
	/** Cloud API prefix (appended to the cloud URL) */
	CLOUD_PATH: '/api/cloud/slack',
	/** How often to ask Cloud about pending installs (ms) */
	PENDING_POLL_INTERVAL_MS: 30_000,
	/** Stop polling a pending install after this long (ms) */
	PENDING_POLL_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/** HTTP timeout for Cloud calls (ms) */
	REQUEST_TIMEOUT_MS: 15_000,
} as const;

/** Cloud's signature on relayed Slack events and portal requests. */
export const RELAY_SIGNATURE_CONSTANTS = {
	/** Drop what Cloud did not sign. Turn on only with a pinned key and the signing service live. */
	ENFORCE: true as boolean,
	/** Cloud public keys by key id (base64 SPKI DER, Ed25519). Add a new one a release before Cloud uses it. */
	PUBLIC_KEYS: { r1: 'MCowBQYDK2VwAyEAhoFJMlR+C5NuX/1X+Hbrny+0lbSBsJZqdsk1UnEbi4E=' } as Readonly<Record<string, string>>,
	VERSION: 1,
	/** The relay holds events while a machine sleeps (ms) */
	EVENT_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	REQUEST_MAX_AGE_MS: 5 * 60 * 1000,
	CLOCK_SKEW_MS: 5 * 60 * 1000,
	/** Seen event ids kept at most */
	SEEN_MAX: 20_000,
	/** Under CREWLY_HOME/cloud */
	SEEN_FILENAME: 'relay-seen-events.json',
} as const;

/**
 * Slack v3 — "Crewly Cloud owns Slack". Cloud installs the master Slack app
 * once per account, receives Slack events over HTTP and pushes them to the
 * right OSS instance through the relay queue; instances register themselves
 * (teams, channels, agents) so Cloud can route.
 */
export const SLACK_CLOUD_CONSTANTS = {
	/** Cached copy of `GET /api/cloud/slack/config` under CREWLY_HOME (mode 0600) */
	CONFIG_CACHE_FILENAME: 'slack-cloud-config.json',
	/** Per-instance Slack settings (currently only the `primary` flag) under CREWLY_HOME */
	INSTANCE_SETTINGS_FILENAME: 'slack-instance.json',
	/** Cloud API prefix (appended to the cloud URL) */
	CLOUD_PATH: '/api/cloud/slack',
	/** `GET` — master workspace + agent identities for this account */
	CONFIG_PATH: '/config',
	/** `DELETE` — remove the account's Slack workspace on Cloud */
	WORKSPACE_PATH: '/workspace',
	/** GET → every workspace on the account (redacted) */
	WORKSPACES_PATH: '/workspaces',
	/** A Cloud config appearing this soon after boot still counts as the boot decision — only when the recorded source is `cloud` */
	BOOT_PRECEDENCE_WINDOW_MS: 5 * 60 * 1000,
	/** Last Slack source that connected (`env` | `cloud`) under CREWLY_HOME; decides boot precedence when both exist (#753) */
	SOURCE_PREFERENCE_FILENAME: 'slack-source.json',
	/** `PUT /instances/:instanceId` — registry heartbeat */
	INSTANCES_PATH: '/instances',
	/** `PUT { instanceId | null }` — choose the account's primary machine (Cloud owns the setting) */
	PRIMARY_PATH: '/primary',
	/** `POST` — provision per-agent apps for a team roster */
	AGENTS_SYNC_PATH: '/agents/sync',
	/** DELETE <AGENTS_PATH>/:agentSession removes one agent's Slack app */
	AGENTS_PATH: '/agents',
	/** `POST` — deliver a room message to an agent on another machine */
	HANDOFF_PATH: '/handoff',
	/** `POST` — ask Cloud to put agents of another machine in a Slack channel (orchestrator-created rooms) */
	ROOM_JOIN_PATH: '/rooms/join',
	/** Event type of the Cloud-pushed room-join envelope */
	ROOM_JOIN_EVENT_TYPE: 'crewly_room_join',
	/** `POST` — the asked machine reports a room-join outcome; Cloud relays it to the asking machine (crewly#1430) */
	ROOM_JOIN_RESULT_PATH: '/rooms/join/result',
	/** Event type of the Cloud-pushed room-join-result envelope */
	ROOM_JOIN_RESULT_EVENT_TYPE: 'crewly_room_join_result',
	/** `GET` — the account's Slack routing log (where each channel message went and why, 14 days) */
	ROUTING_DECISIONS_PATH: '/routing-decisions',
	/** GET → who is who across the account (instances, teams, agents, bot users) */
	DIRECTORY_PATH: '/directory',
	/** Channel rosters are cached this long (users.info is rate-limited) */
	DIRECTORY_CACHE_MS: 5 * 60 * 1000,
	/** `GET` — one-click install redirect (token + returnUrl in the query) */
	INSTALL_PATH: '/install',
	/** Dashboard path the install flow returns to */
	INSTALL_RETURN_PATH: '/connections?platform=slack',
	/** How often the cached Cloud config is re-fetched (ms) */
	CONFIG_REFRESH_INTERVAL_MS: 10 * 60 * 1000,
	/** How often the instance registry heartbeat is sent (ms) */
	REGISTRY_HEARTBEAT_INTERVAL_MS: 5 * 60 * 1000,
	/** Coalesce bursts of `team-saved` events into one heartbeat (ms) */
	TEAM_SAVED_DEBOUNCE_MS: 5_000,
	/** Short retries while the relay queue is not registered yet (then the 5-min cadence takes over) */
	QUEUE_WAIT_MAX_RETRIES: 24,
	/** HTTP timeout for Cloud calls (ms) */
	REQUEST_TIMEOUT_MS: 15_000,
	/** `env` = only local tokens, `cloud` = only Cloud, unset = the last connected source (else the self-hosted app) wins when both exist (#753) */
	SOURCE_ENV_VAR: 'CREWLY_SLACK_SOURCE',
	/** `1`/`true` marks this instance as the account's primary (DM / unmapped-channel target) */
	PRIMARY_ENV_VAR: 'CREWLY_SLACK_PRIMARY',
	/** First version that claims the primary flag when the account has none; older machines are never chosen */
	DEFAULT_PRIMARY_MIN_VERSION: '1.40.0',
	/** Relay `type` of a Slack event pushed by Cloud */
	MESSAGE_TYPE: 'slack_event',
	/** `fromDeviceName` Cloud uses on pushed Slack events */
	CLOUD_DEVICE_NAME: 'crewly-cloud-slack',
	/**
	 * Slack `message` subtypes the cloud transport still hands to the shared
	 * inbound handler. Everything else (`message_changed`, `channel_join`,
	 * `bot_message`, …) is dropped before it reaches routing.
	 */
	INBOUND_ALLOWED_SUBTYPES: ['file_share', 'thread_broadcast'],
} as const;

/**
 * Which sub-agent `report-status` lines are forwarded to the orchestrator's
 * message queue. Every forwarded line is a full-context model turn for the
 * orchestrator, so progress chatter it cannot act on stays out.
 */
export const ORC_STATUS_FORWARDING = {
	/**
	 * Longest agent status forwarded to the orchestrator in full. A [DONE]
	 * report can run to several thousand characters, and every character
	 * stays in the orchestrator's conversation, re-read on every later turn.
	 * The full report is still in the conversation it was posted to.
	 */
	MAX_FORWARD_CHARS: 600,
	/**
	 * Markers that only say "still going" or "I am up" — not forwarded.
	 * [READY]/[ONLINE] joined the list on 2026-09-18: an agent woken by a
	 * Slack message announced itself and the orchestrator spent a full
	 * turn on it. Message delivery to a freshly started agent is the
	 * system's job (queued messages flush on registration), so the
	 * orchestrator has nothing to do with the announcement. Everything else
	 * ([DONE], [IDLE] (agent is free for the next task), [BLOCKED], [FAILED],
	 * structured reports, unknown formats) is forwarded.
	 */
	PROGRESS_ONLY_MARKERS: /^\s*\[(IN_PROGRESS|WORKING|ACTIVE|STARTED|STARTING|HEARTBEAT|READY|ONLINE)\]/i,
	/**
	 * A report-status line: the agent is talking to the orchestrator, not
	 * answering a person. Anything else posted to `agent-response` is content
	 * someone is waiting for — routing it to the orchestrator as "status"
	 * swallows it (2026-09-30, #steamfun运维组: Avery's whole answer to the
	 * owner went to the orc and never reached Slack).
	 */
	/**
	 * Any status-shaped opening — `[WAITING]`, `[PENDING]`, `[IN-PROGRESS]`,
	 * an all-caps tag in brackets — from the orchestrator posting as an agent
	 * is its own status report, not an answer to a person (crewly#1015
	 * review: report-status takes free-form `--status`).
	 */
	STATUS_SHAPED: /^\s*(?:-{3,}(?:\s|\\n)*)?\[[A-Z][A-Z0-9 _-]{2,}\]/,
	STATUS_MARKERS:
		// A structured body (report-status --structured, complete-task) opens with a
		// `---` rule — followed by a real newline, or a literal `\n` from an older skill.
		/^\s*(?:-{3,}(?:\s|\\n)*)?\[(DONE|COMPLETED|COMPLETE|DELIVERED|IDLE|BLOCKED|FAILED|ERROR|STATUS REPORT|STATUS|PROGRESS|IN_PROGRESS|WORKING|ACTIVE|STARTED|STARTING|HEARTBEAT|READY|ONLINE|MILESTONE|HANDOFF|VERIFICATION REQUEST)\]/i,
	/**
	 * How long after the owner @'d an agent in a Slack room that agent's
	 * reply (with no thread named) is taken as the answer to that message.
	 */
	RECENT_ROOM_REQUEST_WINDOW_MS: 6 * 60 * 60 * 1000,
} as const;

/**
 * Who an agent status report wakes (specs/2026-10-01-orc-status-wakes.md).
 *
 * On 2026-09-29 the orchestrator ran 194 turns for system events against 3
 * for the owner; 134 of them were team members' [DONE]/[BLOCKED] lines
 * about work their own team lead owns. Each turn re-reads ~70k tokens.
 * Status reports now go to whoever is responsible, and the orchestrator is
 * woken only when it has to act.
 */
export const ORC_WAKE_CONSTANTS = {
	/** Recorded only (status store, UI, ticket log) — never wake anyone */
	RECORD_ONLY_MARKERS: /^\s*\[(IN_PROGRESS|WORKING|ACTIVE|STARTED|STARTING|HEARTBEAT|READY|ONLINE|IDLE|PROGRESS)\]/i,
	/** "This piece of work is finished" */
	DONE_MARKERS: /^\s*\[(DONE|COMPLETED|COMPLETE|DELIVERED)\]/i,
	/** Always the orchestrator's: a shipped milestone it forwards to the owner (issue #435) */
	ALWAYS_ORC_MARKERS: /^\s*\[(MILESTONE)\]/i,
	/** "I am stuck" — the team lead hears first */
	ATTENTION_MARKERS: /^\s*\[(BLOCKED|FAILED|ERROR)\]/i,
	/** Non-urgent reports are batched into one orchestrator digest at most this often */
	DIGEST_INTERVAL_MS: 30 * 60 * 1000,
	/** Lines listed in one digest (the rest are counted) */
	DIGEST_MAX_LINES: 20,
	/** Characters of each report shown in a digest line */
	DIGEST_LINE_CHARS: 160,
	/** Conversation id of the digest turn */
	DIGEST_CONVERSATION_ID: 'system:status-digest',
	/** Conversation id of status reports forwarded to a team lead */
	TEAM_LEAD_CONVERSATION_ID: 'system:team-status',
	/** A work item finished this recently still counts as the one a [DONE] is about */
	RECENT_COMPLETION_MS: 30 * 60 * 1000,
	/** How often the "orc wakes: N (…)" line is logged */
	COUNTER_LOG_INTERVAL_MS: 60 * 60 * 1000,
	/** `sourceMetadata` key naming why a queued message wakes the orchestrator */
	WAKE_CATEGORY_KEY: 'orcWakeCategory',
} as const;

/**
 * Unanswered-owner-message watchdog (specs/2026-09-30-owner-message-guarantee.md).
 *
 * Every owner message delivered to an agent here ends in an answer or in one
 * plain-words note saying who it is waiting on and why.
 */
/**
 * Failed turns of the in-process Crewly Agent runtime (crewly#1015 §2,
 * specs/2026-10-03-harness-drop-gaps.md §2): one retry, then the owner /
 * orchestrator is told.
 */
export const IN_PROCESS_TURN_FAILURE_CONSTANTS = {
	/** Wait before the one re-delivery of a message whose turn failed */
	RETRY_DELAY_MS: 60 * 1000,
	/** Re-deliveries of one message before it is reported */
	MAX_RETRIES: 1,
	/** How long a message's attempt count is remembered */
	ATTEMPT_TTL_MS: 2 * 60 * 60 * 1000,
	/** Characters of the failed message quoted in a report */
	PREVIEW_CHARS: 160,
	/** Characters of the error quoted in a report */
	ERROR_CHARS: 160,
} as const;

/**
 * Mirroring the orchestrator's answers in its own (dashboard) chat to an
 * owner who is not looking at it (crewly#1015 §11).
 */
export const ORC_CHAT_OWNER_MIRROR_CONSTANTS = {
	/** At most one DM per conversation this often; later answers are batched into the next */
	MIN_INTERVAL_MS: 10 * 60 * 1000,
	/**
	 * A post on a system-event turn that belongs to the chat (a delegated
	 * result, a promise follow-up whose origin is that chat) is mirrored when
	 * the owner wrote in that chat within this window (follow-up H1).
	 */
	SYSTEM_TURN_OWNER_WINDOW_MS: 24 * 60 * 60 * 1000,
	/** At most this many system-turn mirrors per conversation per 24 h */
	SYSTEM_TURN_DAILY_CAP: 3,
	/** Ids (WorkItems / requests / tickets) read from one system event */
	SYSTEM_EVENT_MAX_IDS: 5,
	/** The same text in the same conversation is mirrored once in this window */
	DEDUPE_WINDOW_MS: 24 * 60 * 60 * 1000,
	/** Conversations that already reach the owner on another messenger (id prefixes, lower-case) */
	OTHER_MESSENGER_PREFIXES: ['telegram-', 'gchat-', 'whatsapp-'] as readonly string[],
	/** chat-v2 owner-turn sources of other messengers */
	OTHER_MESSENGER_SOURCES: ['telegram', 'google-chat', 'google_chat', 'whatsapp'] as readonly string[],
} as const;

/**
 * Liveness monitor (crewly#1015 §12): a gap in the backend's life — the
 * computer asleep, the event loop stuck, the process stopped without a
 * clean shutdown — is told to the owner once it is back.
 */
export const LIVENESS_MONITOR_CONSTANTS = {
	/** Record under CREWLY_HOME */
	STORE_FILENAME: 'liveness.json',
	/** How often the record is written */
	TICK_MS: 30 * 1000,
	/** A gap longer than this is told to the owner */
	GAP_ALERT_MS: 10 * 60 * 1000,
	/** A pending alert is retried each tick (Slack may come up late) for at most this long */
	ALERT_RETRY_MAX_MS: 2 * 60 * 60 * 1000,
	/** At most one crash DM this often; crashes in between are merged into the next one with a count */
	CRASH_MERGE_WINDOW_MS: 60 * 60 * 1000,
	/** Crashes kept waiting to be told (oldest dropped) */
	CRASH_UNSENT_MAX: 50,
} as const;

export const OWNER_MESSAGE_WATCHDOG_CONSTANTS = {
	/** T1: no answer and no working placeholder → re-deliver to the responsible agent */
	NUDGE_AFTER_MS: 10 * 60 * 1000,
	/** T2: still nothing → one note in the thread */
	NOTE_AFTER_MS: 20 * 60 * 1000,
	/** A nudge always gets at least this long before the note follows it */
	MIN_NOTE_GAP_AFTER_NUDGE_MS: 5 * 60 * 1000,
	/** A visibly-working agent (placeholder showing + mid-turn) is left alone at most this long */
	BUSY_EXTEND_CAP_MS: 60 * 60 * 1000,
	/** Evaluation cadence */
	TICK_MS: 30 * 1000,
	/** How often agent display names (used only in notes) are re-read */
	NAME_REFRESH_MS: 5 * 60 * 1000,
	/** Entries older than this when restored after downtime are dropped, not noted */
	STALE_DROP_MS: 6 * 60 * 60 * 1000,
	/** A message parked on a sign-in (`login_wait`) is kept this long for re-delivery after the login */
	LOGIN_WAIT_DROP_MS: 24 * 60 * 60 * 1000,
	/**
	 * A message parked because its agent's turns keep failing (`failed_wait`,
	 * crewly#1015 §2) is re-delivered after these waits (backing off), and
	 * always when the agent's next turn succeeds; after the last one only a
	 * successful turn re-delivers it. A failure for lack of credit / quota is
	 * never retried on a timer: only a successful turn (credit restored, the
	 * agent moved to another runtime, the owner acted) brings it back. Kept
	 * for LOGIN_WAIT_DROP_MS.
	 */
	FAILED_RETRY_BACKOFF_MS: [30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000] as readonly number[],
	/** Cap on open entries (oldest dropped with a warning) */
	MAX_ENTRIES: 500,
	/**
	 * Answers seen in a thread are remembered this long: an agent can answer
	 * before the dispatch that delivered the message returns (a fast agent
	 * while a colleague in the same room is still cold-starting).
	 */
	RECENT_ANSWER_KEEP_MS: 15 * 60 * 1000,
	/** Recently resolved keys remembered for dedupe (a hand-off re-dispatch must not re-track) */
	MAX_RESOLVED_KEYS: 2000,
	/** Characters of the owner's message quoted in logs, the debug list and the nudge */
	PREVIEW_CHARS: 200,
	/** Persisted state under CREWLY_HOME */
	STORE_FILENAME: 'owner-message-watchdog.json',
	/**
	 * Whole-message acknowledgements that need no answer (compared after
	 * lower-casing and stripping whitespace/punctuation). Approval words such
	 * as 可以 / 行 are deliberately absent: they usually ask for action.
	 */
	ACK_WORDS: [
		'好', '好的', '好滴', '好嘞', '好哒', '嗯', '嗯嗯', '收到', '知道了', '了解',
		'谢谢', '谢了', '多谢', '谢谢你', '感谢', '好的谢谢', '好谢谢', '辛苦了',
		'ok', 'okay', 'k', 'kk', 'okok', 'ok谢谢', 'thanks', 'thank you', 'thankyou', 'thx', 'ty', 'got it', 'cool', 'nice',
		'👍', '🙏', '👌', '✅', '❤️', '🙂', '😊', '👍👍',
	] as readonly string[],
	/** Nudge delivered to the responsible agent ({waited} = minutes) */
	NUDGE_TEXT:
		'[REMINDER] This message from the owner has gone {waited} minutes without a reply. Reply to it now: `{replyCmd}` — it is sent automatically back to where the message came from. ' +
		'If you already answered elsewhere, or it genuinely needs no reply, run `{noneCmd}`.',
	/**
	 * Note texts (from Crewly's own bot), English like the rest of the
	 * owner-facing UI. {name} = agent display name. The login note names the
	 * English command; 「重新登录 claude」 is still accepted as input.
	 */
	NOTE_LOGIN_TEXT: "⏳ Still waiting on {name} — {runtime} on this machine is signed out. Reply `login` here to sign in from your phone (or `relogin {runtimeCmd}`); your message is kept and re-delivered once it's signed in.",
	NOTE_ASLEEP_TEXT: "⏳ Still waiting on {name} — {name} isn't running and couldn't be woken ({detail}).",
	NOTE_ERROR_TEXT: "⏳ Still waiting on {name} — your message couldn't be delivered ({detail}).",
	NOTE_BUSY_CAP_TEXT: '⏳ {name} is still working on your message ({waited} min so far).',
	NOTE_SILENT_TEXT: "⏳ {name} got your message but hasn't replied in {waited} min; I've sent a reminder.",
	/**
	 * The reminder did not reach the agent either. Said instead of "I've sent
	 * a reminder", which would be false (2026-10-08 Ella).
	 * - stuck: its input box cannot be read — Crewly restarts the session;
	 * - foreign: its input box holds text Crewly did not write;
	 * - queued: it is busy, the reminder waits in its queue.
	 */
	NOTE_STUCK_TEXT: "⏳ {name}'s session is stuck; Crewly is restarting it — your message is queued.",
	NOTE_INPUT_FOREIGN_TEXT: "⏳ {name} hasn't replied in {waited} min: its input box holds text Crewly didn't write, so your message is queued. Clear {name}'s input box to let it through.",
	NOTE_SILENT_QUEUED_TEXT: "⏳ {name} got your message but hasn't replied in {waited} min; a reminder is queued for when {name} is free.",
	/** At most one "session is stuck" note per agent per this long (ms) */
	STUCK_NOTE_COOLDOWN_MS: 30 * 60 * 1000,
	/** Shown in a note when a failed delivery left no error detail */
	NOTE_UNKNOWN_DETAIL: 'reason unknown',
	/** The agent took the message but its run failed (crewly#1015 §2) */
	NOTE_TURN_FAILED_TEXT: "⚠️ {name} couldn't answer your message — its run failed ({detail}). Your message is kept and delivered again once {name} is working.",
	/** The agent hit a daily token cap (specs/2026-10-02-spend-cap.md) */
	NOTE_AUTORUN_WAIT_TEXT: "⏳ {name} is stopped until you answer the approval card{card}, so nobody has read your message yet. {what} Crewly checks these before an agent starts because they run on their own. The card lists each command: tap Allow if they are yours, and your message is delivered then.",
	NOTE_SPEND_CAP_TEXT: "⏳ Still waiting on {name} — {name} hit its daily token cap ({cap}). Your message is kept and delivered when the cap resets at midnight or you boost it (reply `boost {who} by 10M today` or `unlimited today for {who}`).",
} as const;

/**
 * The single `reply` entry point (specs/2026-09-30-owner-message-guarantee.md §B).
 */
export const AGENT_REPLY_CONSTANTS = {
	/** The skill every delivered message names */
	SKILL_PATH: 'config/skills/agent/core/reply/execute.sh',
	/**
	 * First line of every delivered reply hint. {identity} = the
	 * `CREWLY_SESSION_NAME=<session> ` prefix (or empty).
	 */
	HINT_LINE:
		'Reply: `{identity}bash config/skills/agent/core/reply/execute.sh "<your reply>"` (goes back where this message came from). ' +
		'Answer where you were asked; a new topic goes in a new thread (`--new-thread "<title>"`), but a new post of the owner is already its own thread: answer under it. ' +
		'No answer needed: `{identity}bash config/skills/agent/core/reply/execute.sh --none`.',
} as const;

/**
 * Owner-facing OKR guidance (OKROwnerGuidanceService): approval nudges and
 * the weekly digest.
 */
export const OKR_GUIDANCE_CONSTANTS = {
	/** Re-nudge a pending proposal no more often than this */
	APPROVAL_NUDGE_COOLDOWN_MS: 24 * 60 * 60 * 1000,
	/** Weekly digest schedule (cron, in DIGEST_TZ); env CREWLY_OKR_DIGEST_CRON */
	DIGEST_CRON: '0 9 * * 1',
	/** Timezone for DIGEST_CRON; env CREWLY_OKR_DIGEST_TZ */
	DIGEST_TZ: 'UTC',
	/** KR lines shown per mission in a message */
	MAX_KRS_IN_MESSAGE: 6,
	/** staleCycles at or above this flags a mission as "no progress" in the digest */
	STALE_CYCLES_FLAG: 2,
} as const;

/**
 * `skill_output` Key Result measurement (KRSkillMeasurerService).
 */
export const KR_SKILL_MEASURER_CONSTANTS = {
	/** Kill a measuring skill after this long */
	TIMEOUT_MS: 60_000,
	/** Largest stdout accepted from a measuring skill */
	MAX_OUTPUT_BYTES: 1_000_000,
	/** Dot path read when `measurementConfig.jsonPath` is absent */
	DEFAULT_JSON_PATH: '.value',
} as const;

/**
 * Constants for agent-initiated Slack posts (the `slack-post` skill).
 */
export const SLACK_AGENT_POST_CONSTANTS = {
	/** Max characters in one agent-initiated message */
	MAX_TEXT_LENGTH: 12_000,
} as const;

/**
 * Constants for cross-machine messaging via Slack.
 * Two Crewly instances communicate through a shared Slack channel.
 */
export const CROSS_MACHINE_CONSTANTS = {
	/** Maximum number of processed message IDs to track for deduplication */
	MAX_TRACKED_MESSAGE_IDS: 500,
} as const;

/**
 * Constants for Slack message deduplication.
 * Prevents identical messages from being sent to the same channel+thread
 * within a short time window.
 */
export const SLACK_DEDUP_CONSTANTS = {
	/** Time window in ms within which duplicate messages are suppressed (30 seconds) */
	DEDUP_WINDOW_MS: 30_000,
	/** Maximum number of message fingerprints to track in memory */
	MAX_TRACKED_MESSAGES: 100,
} as const;

/**
 * Constants for outgoing Slack message payloads.
 */
export const SLACK_OUTGOING_MESSAGE_CONSTANTS = {
	/**
	 * Top-level `text` sent when a message has no text of its own and no
	 * block text to derive one from. Slack rejects an empty `text` without
	 * blocks (`no_text`) and uses `text` as the notification/accessibility
	 * fallback when blocks are present, so it must never be empty.
	 */
	EMPTY_TEXT_FALLBACK: 'New message',
} as const;

/**
 * Constants for NOTIFY Slack delivery reconciliation.
 * Used by NotifyReconciliationService to retry failed Slack deliveries
 * using persisted chat messages as the source of truth.
 */
export const NOTIFY_RECONCILIATION_CONSTANTS = {
	/** Interval between reconciliation runs (5 minutes) */
	RECONCILIATION_INTERVAL_MS: 5 * 60 * 1000,
	/** Maximum age of messages to consider for reconciliation (24 hours) */
	MAX_MESSAGE_AGE_MS: 24 * 60 * 60 * 1000,
	/** Maximum number of delivery attempts before marking as failed */
	MAX_DELIVERY_ATTEMPTS: 5,
	/** Delay before first reconciliation run after startup (30 seconds) */
	STARTUP_DELAY_MS: 30 * 1000,
} as const;

/**
 * Constants for the worktree janitor (`WorktreeJanitorService`).
 *
 * Agents create a git worktree per code task and never delete it. The janitor
 * removes a worktree once its work has landed (merged into origin's default
 * branch, or its PR is MERGED) and nothing is using it. See the service JSDoc
 * for the full list of removal rules.
 */
export const WORKTREE_JANITOR_CONSTANTS = {
	/** Env kill switch: `CREWLY_WORKTREE_JANITOR=0` (or `off`/`false`) disables the janitor. */
	ENV_VAR: 'CREWLY_WORKTREE_JANITOR',
	/** Values of {@link WORKTREE_JANITOR_CONSTANTS.ENV_VAR} that disable it (lower-cased). */
	DISABLED_VALUES: ['0', 'off', 'false', 'no'] as readonly string[],
	/** Interval between automatic runs (30 minutes). */
	INTERVAL_MS: 30 * 60 * 1000,
	/** Delay before the first automatic run after startup (10 minutes). */
	FIRST_RUN_DELAY_MS: 10 * 60 * 1000,
	/**
	 * A worktree in a known agent location (`<repo>/.claude/worktrees/`,
	 * `<tmp>/crewly-worktrees/`, or a `worktree-agent-*` branch) touched more
	 * recently than this is kept (2 hours).
	 */
	MIN_IDLE_MS: 2 * 60 * 60 * 1000,
	/** Any other linked worktree touched more recently than this is kept (24 hours). */
	MIN_IDLE_OTHER_MS: 24 * 60 * 60 * 1000,
	/**
	 * A Claude Code session scratch dir (`<tmp>/claude-<uid>/<slug>/<uuid>/`)
	 * touched more recently than this is kept (3 days).
	 */
	SCRATCH_MIN_IDLE_MS: 3 * 24 * 60 * 60 * 1000,
	/** In low-disk mode every idle threshold is divided by this factor… */
	LOW_DISK_IDLE_DIVISOR: 2,
	/** …but never drops below this (2 hours). */
	LOW_DISK_MIN_IDLE_FLOOR_MS: 2 * 60 * 60 * 1000,
	/** Prefix of Claude Code's per-user temp root under the temp dir (`claude-<uid>`). */
	SCRATCH_ROOT_PREFIX: 'claude-',
	/** Extra temp dirs where the per-user Claude root may live besides os.tmpdir(). */
	SCRATCH_TMP_DIRS: ['/private/tmp', '/tmp'] as readonly string[],
	/** Session dir name pattern under `<root>/<project-slug>/` (a UUID). */
	SCRATCH_SESSION_DIR_PATTERN: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
	/** How deep under a session dir git repos are searched for. */
	SCRATCH_REPO_SEARCH_DEPTH: 3,
	/** How many levels of a session dir count for its "last touched" time. */
	SCRATCH_MTIME_DEPTH: 2,
	/** Directory names never descended into while searching for repos. */
	SEARCH_SKIP_DIRS: ['node_modules', '.git'] as readonly string[],
	/** How deep under each temp root linked worktrees are searched for (repo discovery). */
	DISCOVERY_DEPTH: 4,
	/** Cap on directories visited per temp root during repo discovery. */
	DISCOVERY_MAX_DIRS: 20_000,
	/** Filesystem walks yield to the event loop (one setImmediate) after this many entries. */
	YIELD_EVERY_ENTRIES: 50,
	/** Interval of the low-disk check (10 minutes). */
	LOW_DISK_CHECK_INTERVAL_MS: 10 * 60 * 1000,
	/** Free space below this on the CREWLY_HOME volume triggers a low-disk pass (15 GB). */
	LOW_DISK_BYTES: 15 * 1024 ** 3,
	/** Free space below this is urgent (5 GB). */
	CRITICAL_DISK_BYTES: 5 * 1024 ** 3,
	/** A low-disk check does not start another pass within this time of the last one (30 minutes). */
	LOW_DISK_PASS_GAP_MS: 30 * 60 * 1000,
	/** Owner notice about low disk at most this often (24 hours). */
	LOW_DISK_NOTIFY_INTERVAL_MS: 24 * 60 * 60 * 1000,
	/** Urgent owner notice (below CRITICAL_DISK_BYTES) at most this often (6 hours). */
	CRITICAL_DISK_NOTIFY_INTERVAL_MS: 6 * 60 * 60 * 1000,
	/** How many of the biggest kept items the owner notice lists. */
	LOW_DISK_REPORT_ITEMS: 5,
	/** Timeout of one `du -sk` size probe (ms). */
	DU_TIMEOUT_MS: 60_000,
	/** Runaway-file watcher (crewly#1078): how often agent scratch dirs and worktrees are scanned (1 minute). */
	RUNAWAY_CHECK_INTERVAL_MS: 60 * 1000,
	/** A file this big in an agent dir is reported to the owner (5 GB); if it is also still growing, its writer is stopped. */
	RUNAWAY_FILE_BYTES: 5 * 1024 ** 3,
	/** A file that grew by this much per minute between two scans is a runaway whatever its size (1 GB/min). */
	RUNAWAY_GROWTH_BYTES_PER_MIN: 1024 ** 3,
	/** Files smaller than this are never tracked between scans (cheap pre-filter, 256 MB). */
	RUNAWAY_TRACK_MIN_BYTES: 256 * 1024 ** 2,
	/** Bytes of a stopped runaway file kept (the head, so the agent can see what it was writing, 1 MB). */
	RUNAWAY_KEEP_HEAD_BYTES: 1024 ** 2,
	/** How deep under each watched dir files are looked for. */
	RUNAWAY_SCAN_DEPTH: 8,
	/** Cap on directory entries visited per scan. */
	RUNAWAY_SCAN_MAX_ENTRIES: 200_000,
	/** Wait after SIGTERM before SIGKILL for the writer (ms). */
	RUNAWAY_KILL_GRACE_MS: 3000,
	/** Timeout of the `lsof` that finds a file's writers (ms). */
	RUNAWAY_LSOF_TIMEOUT_MS: 10_000,
	/** One line added to every agent's start prompt. */
	PROMPT_HINT:
		'Disk hygiene: never let a command or script write an unbounded file. When you redirect or concatenate output (`> file`, `>> file`, `cat a b > all.md`), cap it (`| head -c 50M`, `| head -n 100000`) and never build a file from its own output. A file in your scratch dir or worktree that grows past a few GB is stopped by Crewly and the owner is alerted. Worktree hygiene: deploy only from a commit that is on main (merge first, never from a side branch); remove your worktree once its ticket is done. In a new worktree, do not run `npm install` when package-lock.json is unchanged: symlink `node_modules` (root and per-package) from the main checkout instead (`ln -s <main>/node_modules node_modules`). Crewly strips node_modules from worktrees untouched for 3 days and archives untouched ones as a patch after 14 days.',
	/** State file under CREWLY_HOME remembering when the owner was last told about low disk. */
	STATE_FILENAME: 'disk-janitor-state.json',
	/** File (in CREWLY_HOME) remembering which unmerged worktrees their lead was already told about. */
	UNMERGED_NOTICE_STATE_FILENAME: 'unmerged-worktree-notices.json',
	/** A kept worktree is only reported when its newest commit is older than this (24 hours) — fresh work is still in flight. */
	UNMERGED_NOTICE_MIN_AGE_MS: 24 * 60 * 60 * 1000,
	/** A worktree's lead is told about it at most this often (3 days). */
	UNMERGED_NOTICE_INTERVAL_MS: 3 * 24 * 60 * 60 * 1000,
	/**
	 * Directory, relative to the repo's main worktree, where agent tools
	 * (Claude Code subagents, Crewly agents) create per-task worktrees.
	 */
	AGENT_WORKTREE_DIR: '.claude/worktrees',
	/**
	 * Directory name under the system temp dir (`/tmp`, `os.tmpdir()`) that
	 * the developer role prompt tells agents to put worktrees in.
	 */
	TMP_WORKTREE_DIR: 'crewly-worktrees',
	/**
	 * Directory owned by the per-WorkItem worktree feature (#814), which does
	 * its own WorkItem-aware cleanup. The janitor never touches it.
	 */
	MANAGED_WORKTREE_DIR: '.crewly/worktrees',
	/**
	 * Branch-name prefixes that only agents create. A worktree elsewhere on
	 * disk with such a branch counts as an agent location (2 h idle threshold
	 * instead of 24 h). `worktree-agent-` is Claude Code's automatic subagent branch.
	 */
	AGENT_BRANCH_PREFIXES: ['worktree-agent-'] as readonly string[],
	/**
	 * Untracked paths under a directory with one of these names (or a `*.log`
	 * file) are regenerable output and do not make a worktree "dirty". Nested
	 * packages often do not ignore their own `node_modules` / `.next`, so
	 * `git status` lists them as untracked.
	 */
	REGENERABLE_DIRS: ['node_modules', '.next', 'dist', 'build', '.turbo', 'coverage', '.cache', 'logs'] as readonly string[],
	/** File suffixes treated as regenerable output (logs). */
	REGENERABLE_FILE_SUFFIXES: ['.log'] as readonly string[],
	/**
	 * Directories deleted from kept (dirty / not-merged) worktrees by the strip
	 * tier — reinstalled by `npm install` / rebuilt by the build. A directory
	 * git tracks anything under is never deleted (a repo that commits `dist`).
	 */
	RECLAIM_DIRS: ['node_modules', '.next', 'dist', '.turbo', '.cache'] as readonly string[],
	/** A kept worktree must be idle this long before its regenerable dirs are reclaimed under low disk (24 hours). */
	RECLAIM_MIN_IDLE_MS: 24 * 60 * 60 * 1000,
	/** How deep under a worktree reclaimable dirs are searched for (root = 0; `web/node_modules` = 1). */
	RECLAIM_SEARCH_DEPTH: 3,
	/** Work completion (task done / verified) schedules one tidy pass after this quiet period (2 minutes); bursts share it. */
	COMPLETION_TIDY_DELAY_MS: 2 * 60 * 1000,
	/** Idle needed by a completion-triggered pass: the agent said it is finished, so far less than the periodic threshold (10 minutes). */
	COMPLETION_MIN_IDLE_MS: 10 * 60 * 1000,
	/** Commits of the default branch searched for a squash-merge patch-equivalent of a branch. */
	SQUASH_SEARCH_MAX_COMMITS: 300,
	/** Branches that are never deleted, whatever the verdict. */
	PROTECTED_BRANCHES: ['main', 'master', 'develop', 'HEAD'] as readonly string[],
	/** Timeout of one local git command (ms). */
	GIT_TIMEOUT_MS: 30_000,
	/** Timeout of `git fetch` (ms). */
	FETCH_TIMEOUT_MS: 60_000,
	/** Timeout of one `gh` call (ms). */
	GH_TIMEOUT_MS: 20_000,
	/** Timeout of the process-cwd probe (`lsof`) (ms). */
	CWD_PROBE_TIMEOUT_MS: 20_000,
	/** Max PRs `gh pr list --head <branch>` returns per branch. */
	GH_PR_LIMIT: 20,
	/** Max bytes of command output kept (stdout/stderr each). */
	MAX_OUTPUT_BYTES: 16 * 1024 * 1024,

	// --- Age tiers for kept (unmerged / dirty) worktrees (crewly#1354) ---
	/** A kept worktree untouched (no file, index or commit newer) for this long loses its regenerable dirs (3 days). */
	STRIP_MIN_IDLE_MS: 3 * 24 * 60 * 60 * 1000,
	/** Under low disk, or once its WorkItem finished, the strip tier needs only this much idle (1 day). */
	STRIP_MIN_IDLE_LOW_DISK_MS: 24 * 60 * 60 * 1000,
	/** A kept worktree untouched for this long is archived as a patch and removed (14 days). */
	ARCHIVE_MIN_IDLE_MS: 14 * 24 * 60 * 60 * 1000,
	/** Directory under CREWLY_HOME holding archived worktree patches (`<repo>/<name>-<date>.patch`). */
	ARCHIVE_DIR: 'worktree-archive',
	/** Cap on one archive patch; untracked files that would push it past the cap are listed in the header instead (64 MB). */
	ARCHIVE_PATCH_MAX_BYTES: 64 * 1024 ** 2,
	/** Cap on untracked files written into one archive patch. */
	ARCHIVE_MAX_UNTRACKED_FILES: 2000,
	/** Ref namespace that keeps the commits of an archived detached worktree alive (`refs/crewly-archive/<name>-<date>`). */
	ARCHIVE_REF_PREFIX: 'refs/crewly-archive/',
	/** How many levels below a worktree root count for its "last touched" time in the tier decision. */
	TIER_MTIME_DEPTH: 2,
	/** State file under CREWLY_HOME: per-worktree strip / archive / finished-work timestamps. */
	TIER_STATE_FILENAME: 'worktree-tiers.json',
	/** Finished-work records (task-end hook) older than this are dropped from the state file (30 days). */
	TIER_STATE_MAX_AGE_MS: 30 * 24 * 60 * 60 * 1000,
	/**
	 * Every delete added in crewly#1354 (strip, archive, transcripts, tmp, logs)
	 * is dry-run only until this long after the first real pass that saw it
	 * (one day): the first pass logs what it would do, the next day it does it.
	 */
	RETENTION_ARM_DELAY_MS: 24 * 60 * 60 * 1000,

	// --- Transcript retention (Claude Code conversations Crewly launched) ---
	/** An agent transcript (and its sibling tool-results dir) untouched for this long is pruned (14 days). */
	TRANSCRIPT_MAX_AGE_MS: 14 * 24 * 60 * 60 * 1000,
	/** The transcript sweep runs at most this often (24 hours). */
	TRANSCRIPT_SWEEP_INTERVAL_MS: 24 * 60 * 60 * 1000,
	/** Bytes read from the head of a transcript to find Claude Code's `agentSetting` entry. */
	TRANSCRIPT_HEAD_BYTES: 256 * 1024,
	/** Handover files newer than this are scanned for conversation ids (30 days). */
	TRANSCRIPT_HANDOVER_SCAN_MAX_AGE_MS: 30 * 24 * 60 * 60 * 1000,
	/** Kinds that handover file names carry between the session name and the timestamp (`<session>-<kind>-<ISO>.md`). */
	HANDOVER_KINDS: ['restart', 'runtime-switch', 'runtime-revert', 'runtime-upgrade'] as readonly string[],
	/** Sub-directory of a Claude home that holds per-cwd transcript folders. */
	TRANSCRIPT_PROJECTS_DIR: 'projects',
	/** Transcript file extension. */
	TRANSCRIPT_EXT: '.jsonl',

	// --- CREWLY_HOME/tmp and logs retention ---
	/** Directory under CREWLY_HOME that agents and skills use as scratch space. */
	TMP_DIR: 'tmp',
	/** A top-level entry of CREWLY_HOME/tmp untouched for this long is removed (7 days). */
	TMP_MAX_AGE_MS: 7 * 24 * 60 * 60 * 1000,
	/** Sub-directories of CREWLY_HOME/tmp swept per child with their own age (ms); the directory itself stays. */
	TMP_CHILD_POLICIES: {
		'slack-files': 30 * 24 * 60 * 60 * 1000,
		'slack-images': 30 * 24 * 60 * 60 * 1000,
		'slack-pdfs': 30 * 24 * 60 * 60 * 1000,
		'crewly-web-release': 2 * 24 * 60 * 60 * 1000,
		'skill-output': 7 * 24 * 60 * 60 * 1000,
	} as Readonly<Record<string, number>>,
	/** How many levels below a tmp entry count for its "last touched" time. */
	TMP_MTIME_DEPTH: 2,
	/** The tmp / logs sweep runs at most this often (6 hours). */
	TMP_SWEEP_INTERVAL_MS: 6 * 60 * 60 * 1000,
	/** Cap on CREWLY_HOME/logs/archive; the oldest archives go first (300 MB). */
	LOG_ARCHIVE_CAP_BYTES: 300 * 1024 ** 2,
	/** Cap on CREWLY_HOME/logs/sessions; the oldest logs of sessions that are not live go first (100 MB). */
	LOG_SESSIONS_CAP_BYTES: 100 * 1024 ** 2,
	/** A log written within this long is never deleted by the cap (1 hour). */
	LOG_CAP_MIN_AGE_MS: 60 * 60 * 1000,

	// --- Low-disk thresholds relative to the disk size (crewly#1354) ---
	/** Low disk is free < max(LOW_DISK_BYTES, this fraction of the disk) (8 %). */
	LOW_DISK_FRACTION: 0.08,
	/** Critical is free < max(CRITICAL_DISK_BYTES, this fraction of the disk) (3 %). */
	CRITICAL_DISK_FRACTION: 0.03,
} as const;

/**
 * Constants for cron next-run computation (`getNextRunTime`).
 */
export const CRON_SCHEDULE_CONSTANTS = {
	/**
	 * How far ahead a cron expression is searched for its next match. A
	 * specific date such as `0 13 16 10 *` can be up to a year away; the old
	 * 8-day scan fell through to a now+24h fallback for anything further out.
	 */
	NEXT_RUN_HORIZON_DAYS: 366,
	/**
	 * When skipping a day whose date fields do not match, jump to this many
	 * minutes before the day's end and finish hour-by-hour. Larger than any
	 * DST shift, so the jump can never land in (and skip the start of) the
	 * next day.
	 */
	DAY_END_SKIP_BUFFER_MINUTES: 120,
	/**
	 * Fallback returned for an expression with no match inside the horizon
	 * (e.g. `0 0 31 2 *`). Not schedule-aligned; logged at WARN.
	 */
	IMPOSSIBLE_EXPRESSION_FALLBACK_MS: 24 * 60 * 60 * 1000,
} as const;

/**
 * Constants for the V3 TriggerEngine one-shot scheduler.
 */
export const TRIGGER_ENGINE_CONSTANTS = {
	/**
	 * Largest delay a single Node timer can hold: 2^31 - 1 ms (~24.85 days).
	 * Above this, `setTimeout` emits TimeoutOverflowWarning and silently
	 * arms the timer for 1 ms — which is how a `--fire-at` three weeks out
	 * used to fire the instant it was created. Longer waits are chained in
	 * hops of at most this size.
	 */
	MAX_TIMER_DELAY_MS: 2_147_483_647,
	/**
	 * A recurring trigger with `maxFires` that has this many fires or fewer
	 * left gets one heads-up work item to its team lead (renew or ask the
	 * owner). It is never renewed automatically.
	 */
	EXPIRY_NOTICE_REMAINING_FIRES: 3,
	/** Most cron steps walked when projecting a trigger's final fire time. */
	PROJECTION_MAX_STEPS: 400,
} as const;

/**
 * Constants for Claude Code session resume via /resume slash command.
 * Used when restarting agents that were previously running before a backend restart.
 */
export const CLAUDE_RESUME_CONSTANTS = {
	/** Delay after sending /resume for the session picker to appear (ms) */
	SESSION_PICKER_DELAY_MS: 3000,
	/** Timeout for Claude to resume and return to prompt (ms) */
	RESUME_READY_TIMEOUT_MS: 30000,
} as const;

/**
 * Constants for Gemini CLI shell mode detection and escape.
 * Gemini CLI enters "shell mode" when it receives a `!` prefix or via `/shell`.
 * In shell mode, input is executed as shell commands instead of being sent to the model.
 * The prompt changes from `>` to `!` (or `$` in some versions).
 */
export const GEMINI_SHELL_MODE_CONSTANTS = {
	/**
	 * Patterns that indicate Gemini CLI is in shell mode.
	 * Matches `!` prompt char (with optional box-drawing border) when NOT followed
	 * by typical chat prompt indicators like "Type your message".
	 */
	SHELL_MODE_PROMPT_PATTERNS: [
		/[│┃]\s*!\s*[│┃]/,      // Box-bordered shell prompt: │ ! │
		/[│┃]\s*!\s+\S/,        // Box-bordered shell prompt with text: │ ! command │
	] as const,
	/** Delay after sending Escape to wait for mode switch (ms) */
	ESCAPE_DELAY_MS: 500,
	/** Maximum attempts to exit shell mode */
	MAX_ESCAPE_ATTEMPTS: 3,
} as const;

/**
 * Constants for Gemini CLI failure retry with exponential backoff.
 * When Gemini API errors (RESOURCE_EXHAUSTED, UNAVAILABLE, etc.) are detected,
 * the system waits and retries before declaring the agent dead. Gemini CLI
 * often recovers automatically from transient API errors.
 */
export const GEMINI_FAILURE_RETRY_CONSTANTS = {
	/** Maximum retry attempts before triggering exit/restart flow */
	MAX_RETRIES: 5,
	/** Initial backoff delay (ms) — doubles each retry */
	INITIAL_BACKOFF_MS: 1_000,
	/** Maximum backoff delay cap (ms) */
	MAX_BACKOFF_MS: 30_000,
	/** Backoff multiplier per retry */
	BACKOFF_MULTIPLIER: 2,
	/** Lines of terminal output to capture when checking for recovery */
	RECOVERY_CHECK_LINES: 50,
} as const;

/**
 * Named pattern for Gemini CLI stuck-connectivity detection (#128).
 * Matches "Trying to reach <model> (Attempt N/M)" output, indicating
 * the CLI is in a retry loop and won't recover without intervention.
 * Used in both GEMINI_FAILURE_PATTERNS and the sendMessageWithRetry guard.
 */
export const GEMINI_STUCK_CONNECTIVITY_PATTERN = /Trying to reach .+\(Attempt \d+\/\d+\)/;

/**
 * Gemini CLI failure patterns that indicate the CLI is stuck and needs recovery.
 * These patterns are distinct from exit patterns (which indicate the CLI has shut down
 * cleanly). Failure patterns match error states where the CLI may still be running
 * but is non-functional and requires a restart.
 *
 * Used by GeminiRuntimeService and RuntimeExitMonitorService.
 *
 * Note: Explicitly typed as `RegExp[]` instead of using `as const` because
 * `as const` produces a readonly tuple of regex literals, which complicates
 * usage with array methods like `.some()` and `.find()`.
 */
export const GEMINI_FAILURE_PATTERNS: RegExp[] = [
	/Request cancelled/,
	/RESOURCE_EXHAUSTED/,
	/UNAVAILABLE/,
	/Connection error/,
	/INTERNAL(?:\s*:|:)/,
	/DEADLINE_EXCEEDED/,
	/PERMISSION_DENIED/,
	/UNAUTHENTICATED/,
	/API connection failed/i,
	/Authentication expired/i,
	GEMINI_STUCK_CONNECTIVITY_PATTERN,
];

/**
 * Gemini CLI deliberation loop detection pattern (#188).
 * Matches repeated "Wait, I'll..." / "Actually, I'll..." planning text
 * that indicates the agent is stuck in an infinite deliberation cycle
 * without executing tool calls. A single occurrence is not a loop —
 * the RuntimeExitMonitorService counts occurrences in the output buffer
 * and only triggers recovery when the threshold is exceeded.
 */
export const GEMINI_DELIBERATION_PATTERN = /(?:Wait,\s+I['''\u2019]ll|Actually,\s+I['''\u2019]ll)/i;

/** Number of deliberation pattern matches in the terminal buffer before
 *  declaring the agent stuck in a deliberation loop (#188). */
export const GEMINI_DELIBERATION_THRESHOLD = 5;

/**
 * #251: Gemini tool-check loop detection pattern.
 * Matches repeated "Ready. Final response." or "Wait, I will check if I should use mcp_"
 * cycling that indicates the agent is stuck checking Chrome DevTools MCP tools
 * without making progress. Time-windowed: triggers when the pattern appears
 * GEMINI_TOOL_CHECK_LOOP_THRESHOLD times within GEMINI_TOOL_CHECK_LOOP_WINDOW_MS.
 */
export const GEMINI_TOOL_CHECK_LOOP_PATTERN = /(?:Ready\.\s*Final\s+response\.?|Wait,\s*I[\u2019']?(?:ll|\s+will)\s+check\s+if\s+I\s+should\s+use\s+mcp_)/i;

/** #251: Number of tool-check loop pattern matches within the time window
 *  before declaring the agent stuck. */
export const GEMINI_TOOL_CHECK_LOOP_THRESHOLD = 5;

/** #251: Time window in milliseconds for counting tool-check loop occurrences.
 *  If THRESHOLD matches occur within this window, the agent is considered stuck. */
export const GEMINI_TOOL_CHECK_LOOP_WINDOW_MS = 2 * 60 * 1000; // 2 minutes

/**
 * Gemini update/upgrade markers that should trigger forced recovery.
 * These indicate the CLI interrupted the current request for self-update.
 */
export const GEMINI_FORCE_RESTART_PATTERNS: RegExp[] = [
	/Gemini CLI update available!/i,
	/Attempting to automatically update now/i,
	/Gemini CLI is restarting to apply the trust changes/i,
	// Auto-update failure leaves the CLI in a broken state (#128).
	// The session needs a full restart to recover from npm EACCES errors.
	/Automatic update failed/i,
];

/**
 * Claude Code start-up states that cannot resolve without the user, so the
 * agent start must fail fast with an actionable error instead of waiting out
 * the readiness timeout and every fallback (about 5 minutes before this).
 */
export const CLAUDE_STARTUP_CONSTANTS = {
	/** Error code on RuntimeStartupBlockedError and on the session result. */
	BLOCKED_ERROR_CODE: 'RUNTIME_STARTUP_BLOCKED',
	/** Claude refuses --dangerously-skip-permissions as root; this is its message. */
	ROOT_REFUSAL_MARKER: 'cannot be used with root/sudo privileges',
	/**
	 * Claude honours IS_SANDBOX=1 as "running in a sandbox" and then allows the
	 * skip-permissions flag as root (containers). Only then is root allowed.
	 */
	SANDBOX_ENV: 'IS_SANDBOX',
	/**
	 * Claude Code's first-run onboarding (theme picker), shown when `claude`
	 * has never been run on this machine. It precedes sign-in and nothing in
	 * Crewly can complete it.
	 */
	FIRST_RUN_MARKERS: ['Choose the text style'] as readonly string[],
	/**
	 * The one-time consent Claude Code asks for the first time
	 * `--dangerously-skip-permissions` is used on a machine ("No, exit" /
	 * "Yes, I accept"). It is the user's to give: Crewly answers it only after
	 * the owner said so (runtime-consent.service.ts).
	 * Both markers must be on screen.
	 */
	/** A menu that waits for a choice: a `❯`-marked numbered option, or the confirm footer. */
	UNANSWERED_MENU_PATTERN: /(?:❯|^\s*>)\s*\d+\.\s|Enter to confirm|Esc to (?:cancel|exit)/m,
	/** Most characters of the stuck screen quoted in the blocked message */
	UNANSWERED_SCREEN_EXCERPT_CHARS: 600,
	/**
	 * The one-time "Try the new fullscreen renderer?" menu (Claude Code
	 * 2.1.328). Crewly declines it: the agent's screen is read by a harness.
	 * The option layout is not relied on, only the title, the option label and
	 * the confirm footer (see `readFullscreenRendererMenu`).
	 */
	FULLSCREEN_RENDERER_MENU: {
		/** The menu's title, alone on a line */
		TITLE: 'Try the new fullscreen renderer?',
		/** The only option Crewly ever confirms */
		DECLINE_OPTION: 'Not now',
		/** The key hint every selection menu of this version ends with */
		FOOTER: 'Enter to confirm',
		/** How far below the title the decline option may be (non-empty lines) */
		MAX_OPTION_DISTANCE: 12,
		/** How far below the decline option the footer may be (non-empty lines) */
		MAX_FOOTER_DISTANCE: 8,
		/** Non-empty lines the screen may show below the footer */
		MAX_LINES_BELOW_FOOTER: 1,
		/** Down presses tried to reach the decline option before giving up with Esc */
		MAX_DOWN_PRESSES: 6,
		/** How long the menu may take to repaint after a key (ms) */
		KEY_SETTLE_MS: 300,
		/** Times one start-up answers the menu before leaving it to the unanswered-prompt path */
		MAX_ATTEMPTS: 3,
	},
	/**
	 * "This session belongs to another account" (Claude Code 2.1.x), shown
	 * when `claude --resume <id>` opens a conversation started under another
	 * Claude account. Crewly causes this itself: when an account reaches its
	 * usage limit it relaunches the agent on another account and resumes the
	 * same conversation. Crewly picks "Copy to <account> and continue" (the
	 * conversation is copied to the new account; nothing is deleted). Left
	 * unanswered the start timed out, was retried every ~7 minutes, and each
	 * retry sent the owner another "waiting on a menu prompt" notice
	 * (2026-12-17: Vera, Otto, Atlas).
	 */
	ACCOUNT_MISMATCH_MENU: {
		/** The menu's title, alone on a line */
		TITLE: 'This session belongs to another account',
		/** The option Crewly confirms (a regex source: the account varies) */
		OPTION: 'Copy to \\S+ and continue',
		/** The key hint below the options (compared case-insensitively) */
		FOOTER: 'enter to confirm',
		MAX_OPTION_DISTANCE: 12,
		MAX_FOOTER_DISTANCE: 8,
		MAX_LINES_BELOW_FOOTER: 1,
		MAX_DOWN_PRESSES: 6,
		KEY_SETTLE_MS: 300,
		MAX_ATTEMPTS: 3,
	},
	/**
	 * "Copy this session to <account>?" (Claude Code 2.1.35x), the
	 * confirmation that follows "Copy to <account> and continue" on the
	 * account-mismatch menu. It opens on "Go Back"; Crewly moves up to
	 * "Continue". Both accounts are ones the owner signed in to Crewly, and
	 * the failover that leads here is Crewly's own. Left unanswered every
	 * agent that failed over sat on it and the owner got a "waiting on a menu
	 * prompt" notice for each (2026-12-19: Owen, Ella, Atlas, Otto).
	 */
	COPY_SESSION_CONFIRM_MENU: {
		/** Unused: the title carries the account, see TITLE_PATTERN */
		TITLE: '',
		/** The whole title line (a regex source: the account varies) */
		TITLE_PATTERN: 'Copy this session to \\S+\\?',
		/** The option Crewly confirms */
		OPTION: 'Continue',
		/** The key hint below the options (compared case-insensitively) */
		FOOTER: 'enter to confirm',
		MAX_OPTION_DISTANCE: 6,
		MAX_FOOTER_DISTANCE: 4,
		MAX_LINES_BELOW_FOOTER: 1,
		/** "Continue" is above the opening highlight, so the presses go up */
		MAX_DOWN_PRESSES: 3,
		KEY_SETTLE_MS: 300,
		MAX_ATTEMPTS: 3,
	},
	MESSAGES: {
		BYPASS_CONSENT: 'Claude Code is asking you to accept Bypass Permissions mode, which Crewly agents run in. Crewly does not accept it without you. If Slack is connected, Crewly has asked you there: reply `accept bypass`. Otherwise, in a terminal on this machine run `claude --dangerously-skip-permissions` once, choose "Yes, I accept", exit, then start the team again.',
		UNANSWERED_PROMPT: 'Claude Code is waiting on a prompt that Crewly does not answer for you, so the agent cannot start. In a terminal on this machine run `claude --dangerously-skip-permissions` once in the agent\'s folder, answer what it asks, exit, then start the team again. The screen it is showing:',
		ROOT: 'Crewly agents cannot run as root: Claude Code refuses --dangerously-skip-permissions under root/sudo. Run Crewly as a normal (non-root) user, then start the team again.',
		FIRST_RUN: 'Claude Code has not been set up on this machine yet. Run `claude` once in a terminal, choose a theme and log in, then start the team again.',
	},
} as const;

/**
 * Start-up states shared by every CLI runtime that cannot resolve without the
 * user, so the agent start must fail fast (see {@link CLAUDE_STARTUP_CONSTANTS}
 * for the Claude-specific ones and the shared error code).
 */
export const RUNTIME_STARTUP_CONSTANTS = {
	/**
	 * The command each CLI runtime launches. When the shell reports it as
	 * missing, no retry can help until the user installs it.
	 */
	CLI_BINARIES: {
		'claude-code': 'claude',
		'gemini-cli': 'gemini',
		'codex-cli': 'codex',
		'opencode-cli': 'opencode',
	} as Readonly<Partial<Record<string, string>>>,
	/**
	 * HTTP status of POST /api/teams/:id/start when no member could start
	 * (424 Failed Dependency: the runtime needs the user first). The dashboard
	 * shows `error` for any non-2xx answer.
	 */
	NONE_STARTED_HTTP_STATUS: 424,
	/** Human names used in start-up errors. */
	CLI_LABELS: {
		'claude-code': 'Claude Code',
		'gemini-cli': 'Gemini CLI',
		'codex-cli': 'Codex CLI',
		'opencode-cli': 'OpenCode',
	} as Readonly<Partial<Record<string, string>>>,
	MESSAGES: {
		/** Gemini started without a key or a Google login and asks how to sign in. */
		GEMINI_AUTH_REQUIRED:
			'Gemini CLI is not signed in: it is asking how to authenticate. Add a Gemini API key in Crewly Settings (or set GEMINI_API_KEY), or run `gemini` once in a terminal and choose "Sign in with Google", then start the team again.',
		/**
		 * Gemini sees GEMINI_API_KEY in the agent's shell, but no sign-in method is
		 * saved and Crewly's own environment/settings has no key to pre-select it.
		 */
		GEMINI_AUTH_KEY_NOT_SELECTED:
			'Gemini CLI found a GEMINI_API_KEY in the agent shell, but no sign-in method is selected, so it is waiting for an answer. Add the key in Crewly Settings (Crewly then selects "Use Gemini API Key" for you), or run `gemini` once in a terminal and choose "Use Gemini API Key", then start the team again.',
		/** Appended after "<Runtime> (`<binary>`) is not installed" for a missing CLI. */
		RUNTIME_NOT_INSTALLED_HINT:
			'Install it (see `crewly doctor`), or pick an installed runtime in Crewly Settings, then start again.',
	},
} as const;

/**
 * Claude Code fatal error patterns that indicate the CLI is stuck in an
 * unrecoverable state. Unlike transient API errors, these require an
 * immediate restart — no retry will resolve them.
 *
 * Example: When conversation history gets compacted and thinking blocks
 * are modified, the Claude API permanently rejects all subsequent requests
 * with a 400 error. The only recovery is to kill and restart the session.
 *
 * Used by RuntimeExitMonitorService to detect stuck Claude Code sessions.
 */
export const CLAUDE_FATAL_PATTERNS: RegExp[] = [
	// Thinking block corruption: once modified, every subsequent API call fails with 400
	/thinking.*blocks.*cannot be modified/i,
	// Redacted thinking block corruption (same root cause)
	/redacted_thinking.*blocks.*cannot be modified/i,
];

/**
 * Gemini CLI ready-state patterns used for recovery detection.
 * When any of these strings appear in terminal output, the CLI is
 * considered operational and ready to accept input.
 * Shared by RuntimeExitMonitorService and GeminiRuntimeService.
 */
export const GEMINI_READY_PATTERNS: readonly string[] = [
	'Type your message',
	'shell mode',
	'gemini>',
	'Ready for input',
	'Model loaded',
	'context left)',
] as const;

/**
 * Constants for detecting Gemini CLI error-overlay state (#130).
 * Used to identify and dismiss MCP connection error overlays
 * before message delivery.
 *
 * IMPORTANT: Detection must be narrow to avoid false positives (#130 follow-up).
 * Previous issues: STATUS_AREA_LINES=5 and generic /\d+ errors?/ matched normal
 * content (build output, test results), causing spurious F12 keypresses that
 * typed literal "F12" text into the terminal (because F12 was missing from KEY_CODES).
 *
 * Current approach: Only check the last 2 lines (actual status bar), and require
 * Gemini-specific patterns ("F12 for deta" or "✖" + "error") to avoid matching
 * generic error text from build tools, test runners, etc.
 */
export const GEMINI_ERROR_STATE_CONSTANTS = {
	/** Unicode marker for error state in Gemini CLI status bar */
	ERROR_MARKER: '\u2716',
	/**
	 * Regex matching Gemini CLI's specific error format in the status bar.
	 * Requires "F12" nearby to distinguish from generic "N errors" text in
	 * build output or test results. Matches: "3 errors (F12 for details)"
	 */
	ERROR_COUNT_PATTERN: /\d+ errors?.*F12/i,
	/**
	 * Number of terminal lines from the bottom to consider as "status area".
	 * Gemini CLI's status bar is 1-2 lines; using 3 for safety margin.
	 * Previously 5, which caught content lines and caused false positives.
	 */
	STATUS_AREA_LINES: 3,
} as const;

/**
 * Constants for runtime exit detection monitoring.
 * Used by RuntimeExitMonitorService to detect when an agent CLI exits.
 */
export const RUNTIME_EXIT_CONSTANTS = {
	/** Maximum rolling buffer size for terminal output (bytes) */
	MAX_BUFFER_SIZE: 8192,
	/** Debounce delay after exit pattern match before confirming (ms) */
	CONFIRMATION_DELAY_MS: 500,
	/**
	 * Grace period after monitoring start to ignore false positives (ms).
	 * Set to 0 because exit patterns (e.g. "Agent powering down",
	 * "Interaction Summary") are specific enough to not appear during
	 * normal runtime initialization output.
	 */
	STARTUP_GRACE_PERIOD_MS: 0,
	/**
	 * Grace period for API activity before confirming a runtime exit (ms).
	 * If the agent made an API call within this window, the exit detection
	 * is treated as a false positive and skipped. This prevents false
	 * restarts when agents are actively calling skills/APIs but happen to
	 * produce PTY output that matches exit patterns.
	 */
	API_ACTIVITY_GRACE_PERIOD_MS: 120_000,
	/**
	 * Interval for polling child process liveness (ms).
	 * Used as a fallback when pattern-based exit detection misses an exit.
	 * Checks if the runtime process (e.g. claude) is still alive via pgrep.
	 */
	PROCESS_POLL_INTERVAL_MS: 10_000,
	/**
	 * Grace period after monitoring starts before process polling begins (ms).
	 * Prevents false positives during startup when the CLI process hasn't
	 * spawned yet.
	 */
	PROCESS_POLL_GRACE_PERIOD_MS: 30_000,
	/**
	 * An exit with no recognised cause this soon after monitoring started is
	 * recorded as `startup_exit`, not `idle_exit` (#791): no runtime idles
	 * out in its first minute, so calling it idle hides the real cause.
	 */
	EARLY_EXIT_WINDOW_MS: 60_000,
	/** Characters of cleaned terminal output logged with an unexplained exit (#791) */
	EXIT_DIAGNOSTIC_TAIL_CHARS: 1500,
	/**
	 * #989: this many `startup_exit`s of one runtime within
	 * STARTUP_EXIT_WINDOW_MS means it keeps dying at start; the owner is told.
	 */
	STARTUP_EXIT_ALERT_THRESHOLD: 3,
	/** Window over which repeated `startup_exit`s of one runtime are counted (30 minutes). */
	STARTUP_EXIT_WINDOW_MS: 30 * 60 * 1000,
	/** The owner is told about one runtime's startup exits at most this often (24 hours). */
	STARTUP_EXIT_NOTICE_COOLDOWN_MS: 24 * 60 * 60 * 1000,
} as const;

/**
 * Constants for context window monitoring and auto-recovery.
 * Used by ContextWindowMonitorService to detect when an agent's Claude Code
 * session is running low on context and trigger proactive warnings or recovery.
 */
/**
 * Claude transcript sync — reads Claude Code's own session JSONL files to get
 * exact per-turn token usage for `claude-code` agents.
 */
/**
 * Live browser view — per-agent browser sessions and the frames that make
 * them watchable.
 *
 * Frames are owner-surface only: in memory, never persisted, never attached
 * to a chat message or posted to any multi-party surface.
 */
/**
 * How much of a conversation an agent is shown when a message is dispatched
 * to it.
 *
 * Until now the answer was none: the prompt carried the one message and
 * nothing else, so an agent @-mentioned into a channel where a colleague had
 * just posted ten messages had no idea any of them existed. It also had no
 * way to check its own account of what was said, which is how one of them
 * ended up citing an instruction that did not exist.
 *
 * The caps are small on purpose. This is paid on *every* dispatch, and a
 * busy channel would otherwise add thousands of tokens to every wake-up —
 * the same cost shape that had one agent dragging 726k tokens through each
 * turn.
 */
/**
 * When the orchestrator's conversation is too big to carry on.
 *
 * On a 1M-window model Claude Code only compacts near the window, so an orc
 * that is resumed across every restart re-reads its whole history on every
 * turn — 612k tokens per turn on one machine (2026-09-23), growing ~64k a day,
 * with 0.1% of each turn new. At a restart (never mid-conversation) a history
 * above the threshold is closed and the orc starts fresh with a handover file
 * holding the tail of the old one. Its real state (tasks, teams, OKRs, wiki)
 * lives in Crewly and is read back at startup anyway.
 */
/** Remote desktop — the owner watching and driving this machine from the portal / phone. */
export const DESKTOP_REMOTE_CONSTANTS = {
	/** Under CREWLY_HOME; `{ enabled }`, switchable only on the machine */
	SETTINGS_FILE: 'desktop-remote.json',
	/** Widest frame sent over the relay, in pixels */
	FRAME_MAX_WIDTH: 1200,
	/** sips JPEG quality (0-100) */
	JPEG_QUALITY: 60,
	/** Longest text typed in one input */
	MAX_TYPE_CHARS: 2000,
} as const;

export const ORC_CONVERSATION_CONSTANTS = {
	/** Start fresh at a restart when the last turn carried at least this many tokens. Env: CREWLY_ORC_FRESH_CONTEXT_TOKENS */
	FRESH_CONTEXT_TOKENS: 300_000,
	/** How much of the old transcript's end is read to find the last turn's size */
	TAIL_BYTES: 2 * 1024 * 1024,
	/**
	 * Messages kept in the handover file, newest last. Raised 40 → 60 with
	 * the per-message and total caps (crewly#1344): a 16k-character tail of
	 * plain words lost the tool traffic entirely, and agents that were reset
	 * several times a day "remembered worse" than plain Claude Code.
	 */
	HANDOVER_MESSAGES: 60,
	/** Characters kept per handover message */
	HANDOVER_MESSAGE_CHARS: 2_000,
	/** Total cap on the handover file's body (~40k characters, ~10k tokens) */
	HANDOVER_MAX_CHARS: 40_000,
	/**
	 * Characters kept of each tool call / tool result in a handover: the tool
	 * name plus the start of its input or output, one line each, so the new
	 * conversation knows WHAT was done (files read, commands run), not just
	 * what was said about it. Images stay a described placeholder.
	 */
	HANDOVER_TOOL_RESULT_CHARS: 200,
	/** Directory under CREWLY_HOME for handover files */
	HANDOVER_DIR: 'handover',
	/** A plain restart hands over the previous conversation only when its transcript was written within this window */
	RESTART_HANDOVER_MAX_AGE_MS: 7 * 24 * 60 * 60 * 1000,
	/** Where the last conversation id of a stopped session is remembered (under the state dir) */
	LAST_CONVERSATIONS_FILE: 'last-conversations.json',
	/** How much of a transcript's start is read to check it belongs to a session (cwd-wide fallback) */
	OWNERSHIP_HEAD_BYTES: 256 * 1024,
	/** Most of an earlier handover carried into a new one when the source conversation is unreadable */
	CHAINED_HANDOVER_MAX_CHARS: 40_000,
} as const;

/** Pointer header (open work, suggested skills) written at the top of a handover file. */
export const HANDOVER_POINTERS_CONSTANTS = {
	/** Task pool file under CREWLY_HOME (dir, file) */
	POOL_DIR: 'task-pool',
	POOL_FILE: 'pool.json',
	/** WorkItem statuses that count as still open for the agent */
	OPEN_STATUSES: ['queued', 'scheduled', 'proposed', 'accepted', 'running', 'blocked', 'escalated'] as readonly string[],
	MAX_OPEN_WORK: 15,
	MAX_LINKS: 10,
	TITLE_CHARS: 80,
	/** Markers around the header, so a chained handover can strip it */
	START_MARK: '<!-- handover-pointers -->',
	END_MARK: '<!-- /handover-pointers -->',
} as const;

/**
 * Work a restart cut off inside an agent's conversation (crewly#1361): a
 * Claude Code transcript whose `tool_use` never received its `tool_result`
 * before the cutoff. Sub-agents (Task / Agent tool) and background or
 * long-running shell commands die with the process; the handover says so
 * instead of carrying the agent's last "still in progress" narration.
 */
export const HANDOVER_CONSTANTS = {
	/** Heading of the section listing the interrupted work */
	INTERRUPTED_HEADING: '## Interrupted by the restart',
	/** At most this many interrupted calls are listed */
	INTERRUPTED_MAX_ITEMS: 5,
	/** Characters kept of a sub-agent's prompt / a command */
	INTERRUPTED_TEXT_MAX_CHARS: 200,
	/** Tool names that start a sub-agent inside the conversation */
	SUBAGENT_TOOLS: ['Task', 'Agent'] as readonly string[],
	/** Tool names that run shell commands */
	SHELL_TOOLS: ['Bash'] as readonly string[],
	/**
	 * A shell command that looks long-running (a render, encode, build or a
	 * command sent to the background) even without `run_in_background`
	 */
	LONG_COMMAND_PATTERN: /\b(?:ffmpeg|remotion|render|encode|transcode|whisper|nohup|caffeinate|npm run build|npx tsc)\b|&\s*$|\bsleep\s+\d{3,}/i,
	/** Bullet prefixes of the section (also how the pointers header reads it back) */
	SUBAGENT_LINE_PREFIX: '- A sub-agent was running: ',
	COMMAND_LINE_PREFIX: '- A background command was running: ',
	SUBAGENT_LINE_SUFFIX: '. It did not finish and is not running now. Restart it or report that it was lost.',
	COMMAND_LINE_SUFFIX: '. It is not running now.',
} as const;

/**
 * Fresh conversation per new task for Claude Code team members (never the
 * orchestrator): before a work item with a different root than the last one
 * is delivered, the old conversation is saved (handover file + memory) and
 * `/clear`ed, so a small new task does not re-read hundreds of thousands of
 * tokens of unrelated history on every turn.
 */
export const FRESH_TASK_CONVERSATION_CONSTANTS = {
	/** Kill-switch env var; `0` / `false` / `off` disables the feature */
	ENV_TOGGLE: 'CREWLY_FRESH_TASK_CONVERSATION',
	/** Under CREWLY_HOME: `{ [session]: lastDeliveredRootId }` */
	STATE_FILE: 'fresh-task-conversation.json',
	/**
	 * Id suffixes that mark follow-ups of the same task (retries, verifies,
	 * reviews). Deliberately excludes give-up recovery's `:giveup:N` (#841,
	 * #843): a give-up retry is meant to be a materially DIFFERENT approach,
	 * and its WorkItem description already carries the full attempt log, so
	 * nothing is lost by treating it as a new root — the agent starts that
	 * retry with a fresh conversation instead of one anchored on the
	 * reasoning that just failed. See give-up-recovery.service.ts buildRetry.
	 */
	ROOT_SUFFIX_MARKERS: [':retry:', ':verify:', ':review:'],
	/** The Claude Code command that starts a new conversation */
	CLEAR_COMMAND: '/clear',
	/** Pause between Escape and the command (same as context compaction) */
	ESCAPE_DELAY_MS: 200,
	/** Wait after `/clear` for the prompt to come back before the task is written */
	POST_CLEAR_READY_MS: 2_000,
	/** PTY must have been quiet at least this long for the agent to count as idle */
	MIN_QUIET_MS: 8_000,
	/** Skip clearing when someone else delivered a message to the session this recently */
	RECENT_DELIVERY_MS: 30_000,
	/**
	 * A task started longer ago than this is work in progress: a re-delivery
	 * of it (auto-claim after the lead's direct hand-over) must not clear.
	 * Auto-claim itself starts the item moments before delivering.
	 */
	ALREADY_STARTED_MS: 60_000,
	/** How long a terminal write/deliver waits for an in-progress clear */
	WAIT_IF_CLEARING_MAX_MS: 5_000,
	/** How long to look for the new transcript Claude Code starts after `/clear` */
	NEW_SESSION_DETECT_MS: 30_000,
	/** Poll interval while looking for the new transcript */
	NEW_SESSION_POLL_MS: 1_000,
	/** Cap on the handover text stored through memory (mirrored into the wiki) */
	MEMORY_MAX_CHARS: 4_000,
	/**
	 * Members start fresh at launch when their last turn carried this many
	 * tokens. Env: CREWLY_MEMBER_FRESH_CONTEXT_TOKENS.
	 *
	 * Above Claude Code's own auto-compact window (CLAUDE_CODE_CONTEXT, 350k)
	 * on purpose (crewly#1344): Claude compacts its conversation itself and
	 * keeps a far better summary than a handover tail, so Crewly's reset is
	 * only a safety net for a conversation that compaction did not bring
	 * down. At the old 150k the audit of 2026-10-16 counted 58 fresh starts
	 * in 48 h, every one of them replacing a live conversation with 16k
	 * characters of tail.
	 */
	MEMBER_FRESH_CONTEXT_TOKENS: 400_000,
	/**
	 * The smallest conversation a new-task `/clear` may close (last-turn
	 * tokens): the same as {@link MEMBER_FRESH_CONTEXT_TOKENS}, read through
	 * `memberFreshContextTokens()` so the env override applies to both. A
	 * conversation under it is cheap to keep and is what the agent remembers
	 * by; 137 clears in 48 h, some at 56k, were the cost of not having a floor.
	 */
	MIN_CLEAR_CONTEXT_TOKENS: 400_000,
	/**
	 * A member the owner spoke to this recently (an owner thread the sentinel
	 * watches: the owner's last message, or an open promise) is never cleared
	 * for a new task — the clear would wipe the conversation the owner is in.
	 */
	OWNER_CONVERSATION_ACTIVE_MS: 2 * 60 * 60 * 1000,
	/**
	 * Idle-boundary context cap: a Claude Code member (never the orchestrator)
	 * whose last turn carried more than this many tokens is saved (handover +
	 * wiki) and cleared between turns, then re-oriented on its WorkItem. One
	 * long task can otherwise run 1000+ turns at 650k–965k context. Above the
	 * fresh-start threshold and Claude Code's 350k auto-compact (crewly#1344),
	 * so compaction runs first and this only catches a conversation that kept
	 * growing through it.
	 */
	MEMBER_CONTEXT_CAP_TOKENS: 450_000,
	/** Env override for {@link MEMBER_CONTEXT_CAP_TOKENS}; `0` disables the cap */
	MEMBER_CONTEXT_CAP_ENV: 'CREWLY_MEMBER_CONTEXT_CAP_TOKENS',
	/** At most one context-cap clear per session in this window */
	CONTEXT_CAP_MIN_INTERVAL_MS: 20 * 60_000,
	/**
	 * The PTY must have been quiet this long before a context-cap clear —
	 * longer than {@link MIN_QUIET_MS} because nothing is waiting on it and a
	 * turn that merely paused must not be cut.
	 */
	CONTEXT_CAP_MIN_QUIET_MS: 30_000,
	/** How often the context-cap sweep checks members */
	CONTEXT_CAP_SWEEP_MS: 60_000,
	/** Tag on the re-orientation line written after a context-cap clear */
	CONTEXT_CAP_TAG: '[CREWLY-CONTEXT-CAP]',
	/**
	 * Claude Code's own notice that its automatic compaction is stuck: the
	 * context refilled to the limit right after each compact, several times in
	 * a row. The agent then spends every turn compacting and never reads a
	 * queued message.
	 */
	COMPACT_THRASH_PATTERN: /Autocompact is thrashing: the context refilled/i,
	/**
	 * A conversation is thrashing when its transcript records this many
	 * automatic compactions inside {@link COMPACT_THRASH_WINDOW_MS}. Measured
	 * on a stuck agent (2026-12-22): one every 3 minutes, each taking ~150 s,
	 * 119k tokens before and 23k after — so the context size says nothing,
	 * the compaction rate does. A healthy conversation compacts far less than
	 * once in ten minutes. Used to confirm the on-screen notice (an agent can
	 * quote it, for example from a log) and, at a launch, to start fresh
	 * instead of resuming the same stuck conversation.
	 */
	COMPACT_THRASH_MIN_COMPACTIONS: 3,
	/** Window for {@link COMPACT_THRASH_MIN_COMPACTIONS} */
	COMPACT_THRASH_WINDOW_MS: 30 * 60_000,
	/** How much of the end of a transcript is read to count compactions (a thrashing one grows ~1 MB per compaction) */
	COMPACT_THRASH_TAIL_BYTES: 16 * 1024 * 1024,
	/** At most one compact-thrash rescue per session in this window */
	COMPACT_THRASH_MIN_INTERVAL_MS: 20 * 60_000,
	/** Tag on the re-orientation line written after a compact-thrash rescue */
	COMPACT_THRASH_TAG: '[CREWLY-CONTEXT-RESET]',
} as const;

/**
 * Scheduled work: starting stopped agents for it and telling the owner when a
 * run is dropped (CREW-2271).
 */
export const SCHEDULED_WORK_CONSTANTS = {
	/** Start of the reason the reconciler's TTL rule cancels with */
	TTL_REASON_PREFIX: 'WorkItem exceeded TTL',
	/** Trigger creators that are agents: their dropped timers are not the owner's business */
	AGENT_TRIGGER_CREATORS: ['agent', 'orchestrator', 'delegate-task'],
	/** A member stopped for one of these is not started for its schedule */
	STAY_STOPPED_REASONS: ['manual', 'invalid_role', 'loop_detected'],
	/** The owner is told about one schedule at most once in this window */
	NOTICE_REPEAT_MS: 6 * 24 * 60 * 60 * 1000,
	/** How long before a message that could not be sent is tried again */
	NOTICE_RETRY_MS: 10 * 60 * 1000,
	/** How much of the task text the owner message quotes */
	NOTICE_TASK_CHARS: 200,
	/** File in the Crewly home that keeps sent and waiting messages */
	STATE_FILE: 'scheduled-drop-notices.json',
} as const;

/**
 * Cooperation between a direct task hand-over (team-leader delegate-task:
 * `/task-pool/add`, then `/terminal/:s/deliver` with the full brief) and the
 * WorkItem dispatcher's `workitem:queued` push, so a task reaches its agent
 * once and the fresh-conversation clear happens once, before that delivery.
 */
export const DIRECT_DELIVERY_CONSTANTS = {
	/** WorkItem metadata flag set by callers that deliver the task text themselves */
	METADATA_FLAG: 'directDelivery',
	/**
	 * How long the dispatcher holds off a `workitem:queued` push for a
	 * direct-delivery WorkItem. Covers the delegate-task ladder: deliver
	 * (15 s ready wait) → force → auto-start + 10 s + deliver (30 s). After
	 * this, if nobody delivered it, the dispatcher pushes its brief.
	 */
	GRACE_MS: 90_000,
	/**
	 * WorkItem metadata key: when the brief reached the target's running
	 * session (written into it, or delivered from its message queue). Absent
	 * while the brief only waits on a queue or the target is not running.
	 */
	DELIVERED_AT_KEY: 'deliveredAt',
	/** WorkItem metadata key: the session the brief was delivered to */
	DELIVERED_TO_KEY: 'deliveredTo',
} as const;

/**
 * Codes the member-start endpoint answers with when a start gate refuses a
 * wake (`POST /api/teams/:teamId/members/:memberId/start`).
 */
export const AGENT_WAKE_ERROR_CODES = {
	/** Wake gate: no queued/blocked WorkItem for the member */
	NO_POOL_WORK: 'wake_gate_no_pool_work',
	/** Commitment-approval gate: cold launch of a dormant team without the owner's OK */
	OWNER_APPROVAL_REQUIRED: 'commitment_requires_owner_approval',
} as const;

/**
 * Who leads a team — one rule for the whole harness
 * (specs/2026-09-30-team-lead-rule.md, `utils/team.utils.ts`): the team's
 * explicit `leaderIds` (or the deprecated `leaderId`) when set, otherwise
 * the members whose role is one of {@link TEAM_LEAD_CONSTANTS.LEAD_ROLES}.
 */
export const TEAM_LEAD_CONSTANTS = {
	/** Roles that make a member a team lead when the team names no lead explicitly */
	LEAD_ROLES: ['team-leader', 'tech-lead'],
	/** `POST /api/teams/:id/lead` modes: replace the leads, or add one more */
	SET_LEAD_MODES: ['set', 'add'],
} as const;

/**
 * Default model for Claude Code team members that have no `modelId`: members
 * with a reviewer above them run on Sonnet, leads (and anyone without a
 * reviewer) launch on CLAUDE_UNPINNED_MODEL (Opus), passed explicitly.
 */
export const MEMBER_MODEL_DEFAULT_CONSTANTS = {
	/** Model passed to reviewed members when nothing else is set */
	DEFAULT_REVIEWED_MEMBER_MODEL: 'sonnet',
	/** Env override for that model; `''` or `off` disables the default entirely */
	ENV_OVERRIDE: 'CREWLY_MEMBER_DEFAULT_MODEL',
	/**
	 * Model a Claude Code agent launches with when nothing else chose one (a
	 * lead, an unreviewed member, the orchestrator). Passed explicitly so an
	 * agent never follows Claude Code's own default, which changes with CLI
	 * updates (2.1.346 made it Fable). A costlier model is the owner's call.
	 */
	CLAUDE_UNPINNED_MODEL: 'opus',
	/** Env override for that model; `''` or `off` leaves Claude Code's own default */
	CLAUDE_UNPINNED_ENV_OVERRIDE: 'CREWLY_CLAUDE_DEFAULT_MODEL',
	/**
	 * Model passed to reviewed Antigravity CLI members when no modelId or tier
	 * is set: keeps concurrent workers on fast Flash instead of inheriting
	 * whatever heavy model the user selected in `~/.gemini/antigravity-cli/settings.json`.
	 */
	DEFAULT_REVIEWED_ANTIGRAVITY_MODEL: 'gemini-3.8-flash-high',
	/** Env override for the reviewed Antigravity default model; `''` or `off` disables it */
	ANTIGRAVITY_ENV_OVERRIDE: 'CREWLY_ANTIGRAVITY_MEMBER_DEFAULT_MODEL',
	/** Roles that lead a team and therefore keep the runtime default (same list as {@link TEAM_LEAD_CONSTANTS.LEAD_ROLES}) */
	LEAD_ROLES: TEAM_LEAD_CONSTANTS.LEAD_ROLES,
	/** Rejections of the same task after which the reviewer is told about the upgrade option */
	UPGRADE_HINT_AFTER_REJECTIONS: 2,
} as const;

/**
 * Model tiers (crewly#1173, specs/2026-10-08-model-tiers.md): strong / mid /
 * weak, mapped to a concrete model per runtime. A team may override the map
 * (`Team.tierModels`); an explicit `TeamMember.modelId` always wins.
 *
 * A runtime with no model for `weak` uses its `mid` model (still cheaper than
 * the strong default). Any other unmapped tier gets no model flag: the
 * runtime's own default. `opencode-cli` and `crewly-agent` are unmapped (their
 * model ids are provider/model pairs the owner picks).
 */
export const MODEL_TIER_CONSTANTS = {
	/** Tiers, strongest first */
	TIERS: ['strong', 'mid', 'weak'],
	/** Global tier → model map per runtime (names each harness accepts at launch) */
	DEFAULT_TIER_MODELS: {
		'claude-code': { strong: 'opus', mid: 'sonnet', weak: 'haiku' },
		// Model names from the dashboard presets (RUNTIME_MODEL_PRESETS); Codex has no small model there yet.
		'codex-cli': { strong: 'gpt-5.6-sol', mid: 'gpt-5.4' },
		'gemini-cli': { strong: 'gemini-2.5-pro', mid: 'gemini-2.5-flash' },
		// Slugs from `agy models` (agy 1.2.11)
		'antigravity-cli': { strong: 'gemini-3.1-pro-high', mid: 'gemini-3.8-flash-high', weak: 'gemini-3.8-flash-medium' },
	} as Record<string, Partial<Record<'strong' | 'mid' | 'weak', string>>>,
	/** Store of review drafts / applied changes, under CREWLY_HOME */
	STORE_FILE: 'model-tier-reviews.json',
	/** Decision kind of the owner card */
	DECISION_KIND: 'model_tier_change',
	/** Days between automatic reviews while "Optimize usage" is on */
	REVIEW_INTERVAL_DAYS: 7,
	/** Usage window the report covers (days) */
	REPORT_WINDOW_DAYS: 7,
	/** How often the service checks for due reviews / guards */
	TICK_MS: 60 * 60 * 1000,
	/** A draft nobody submitted is sent to the owner after this long */
	DRAFT_AUTO_SUBMIT_MS: 2 * 60 * 60 * 1000,
	/** How long a tier card waits for the owner (default = keep as is) */
	DECISION_DEADLINE_MS: 72 * 60 * 60 * 1000,
	/** Who changes tiers while "Optimize usage" is on (crewly#1173 phase 2) */
	CHANGE_MODES: ['approve', 'auto'],
	/** Default change mode: the owner approves every change (phase 1 behaviour) */
	DEFAULT_CHANGE_MODE: 'approve',
	/** How long the Undo button of an auto-mode notice stays live (then the notice closes; nothing changes) */
	NOTICE_DEADLINE_MS: 72 * 60 * 60 * 1000,
	/** Reason recorded for the planned relaunch of an idle member whose model changed */
	RELAUNCH_REASON: 'model_tier_change',
	/** Work-item statuses that mean a member holds work in progress (no restart then) */
	BUSY_WORK_STATUSES: ['running', 'accepted'],
	/** Work titles listed per member in the report */
	REPORT_MAX_TITLES: 5,
	/** Max characters of a reason / routing rule */
	MAX_REASON_CHARS: 300,
	/** Max routing rules per proposal */
	MAX_ROUTING_RULES: 10,
	/** Quality guard: settled work items needed after a lowered tier before judging */
	GUARD_MIN_ITEMS: 5,
	/** Quality guard: settled items before the change used as the baseline */
	GUARD_BASELINE_ITEMS: 10,
	/** Quality guard: send-back rate rise (0..1) over the baseline that counts as worse */
	GUARD_WORSE_MARGIN: 0.2,
	/** Quality guard: at least this many sent-back items after the change */
	GUARD_MIN_BAD: 2,
	/** Quality guard: stop watching a change after this many days */
	GUARD_MAX_DAYS: 30,
} as const;

/**
 * Temporary members and permanent seat requests
 * (specs/2026-11-26-temp-members-seat-requests.md): a team lead adds a
 * temporary member within the team's temporary headcount, or asks the owner
 * for a permanent seat.
 */
export const TEMP_MEMBER_CONSTANTS = {
	/** Temporary members a team may have at the same time when `Team.tempHeadcount` is unset */
	DEFAULT_HEADCOUNT: 2,
	/** Largest headcount the owner can set */
	MAX_HEADCOUNT: 10,
	/** History + seat-request file, under CREWLY_HOME */
	STORE_FILE: 'temp-members.json',
	/** History events kept (oldest dropped) */
	MAX_EVENTS: 1000,
	/** Seat requests kept (oldest settled dropped) */
	MAX_SEAT_REQUESTS: 200,
	/** How often temporary members are checked for removal */
	TICK_MS: 10 * 60 * 1000,
	/** Bound work item finished: removed after this long idle */
	DONE_IDLE_MS: 30 * 60 * 1000,
	/** Removed after this long without live work */
	UNUSED_MS: 6 * 60 * 60 * 1000,
	/** Hard age limit of a temporary member (`temporary.expiresAt`) */
	MAX_AGE_MS: 3 * 24 * 60 * 60 * 1000,
	/** Work-item statuses that mean a member still holds work (never removed then) */
	LIVE_WORK_STATUSES: ['queued', 'scheduled', 'proposed', 'accepted', 'running', 'blocked', 'escalated'],
	/** Work-item statuses that mean the bound work was accepted or closed */
	SETTLED_WORK_STATUSES: ['done', 'verified', 'cancelled'],
	/** Window of the "this need keeps coming back" hint and of the seat-request evidence (days) */
	EVIDENCE_WINDOW_DAYS: 14,
	/** Same role opened this many times in the window: the lead is told to request a seat */
	REPEAT_THRESHOLD: 3,
	/** Decision kind of the seat-request card */
	DECISION_KIND: 'team_seat',
	/** How long a seat-request card waits for the owner (default = Not now) */
	DECISION_DEADLINE_MS: 7 * 24 * 60 * 60 * 1000,
	/** After "Not now" / expiry the same team + role cannot be requested again for this long */
	DECLINE_COOLDOWN_MS: 14 * 24 * 60 * 60 * 1000,
	/** Card option keys */
	APPROVE_KEY: 'a',
	DECLINE_KEY: 'b',
	/** Max characters of a reason */
	MAX_REASON_CHARS: 300,
	/** Max characters of a member name */
	MAX_NAME_CHARS: 40,
	/** Name prefix of a temporary member (`Temp-Developer-1`) */
	NAME_PREFIX: 'Temp',
	/** Roles a temporary member or a requested seat can never have */
	REFUSED_ROLES: ['orchestrator', 'team-leader', 'tech-lead'],
	/** Tag that opens notes to the lead */
	NOTE_TAG: '[TEMP MEMBER]',
	/** Tag that opens seat-request notes to the lead */
	SEAT_NOTE_TAG: '[SEAT REQUEST]',
	/** Error codes the lead's skills get */
	ERRORS: {
		NOT_LEAD: 'not_team_lead',
		UNKNOWN_ROLE: 'unknown_role',
		ROLE_NOT_ALLOWED: 'role_not_allowed',
		REASON_REQUIRED: 'reason_required',
		NAME_TAKEN: 'name_taken',
		HEADCOUNT_DISABLED: 'temp_headcount_disabled',
		HEADCOUNT_FULL: 'temp_headcount_full',
		MEMORY_PRESSURE: 'memory_pressure',
		NOT_TEMPORARY: 'not_temporary',
		MEMBER_BUSY: 'member_busy',
		MEMBER_NOT_FOUND: 'member_not_found',
		TEAM_NOT_FOUND: 'team_not_found',
		SEAT_REQUEST_OPEN: 'seat_request_open',
		SEAT_RECENTLY_DECLINED: 'seat_recently_declined',
		CARDS_UNAVAILABLE: 'decision_cards_unavailable',
		INVALID_HEADCOUNT: 'invalid_temp_headcount',
	},
} as const;

export const CHAT_CONTEXT_CONSTANTS = {
	/** Whether preceding messages are included at all */
	ENABLED: true,
	/**
	 * Messages to include from the same thread.
	 *
	 * A thread is the cheap, high-value case: everything in it is by
	 * construction about the same subject, so every line earns its tokens.
	 */
	THREAD_MAX: 12,
	/**
	 * Messages to include for a top-level channel message.
	 *
	 * Lower than the thread cap: a channel's recent traffic is often several
	 * unrelated conversations, so most of it is noise to the agent being
	 * asked.
	 */
	CHANNEL_MAX: 8,
	/** Characters kept per message before truncation */
	PER_MESSAGE_CHARS: 300,
	/**
	 * Ignore anything older than this. Yesterday's argument is not context
	 * for today's question, and including it invites an agent to answer the
	 * wrong one.
	 */
	MAX_AGE_MS: 6 * 60 * 60 * 1000,
	/**
	 * A top-level owner message in a room or channel (not a thread, not a DM)
	 * is often a follow-up to yesterday ("how is the video plan going?"), so it
	 * gets a longer look back than other top-level messages: the last
	 * {@link TOP_LEVEL_OWNER_MAX} messages or the last
	 * {@link TOP_LEVEL_OWNER_MAX_AGE_MS}, whichever is smaller, within
	 * {@link TOP_LEVEL_OWNER_MAX_CHARS} characters (oldest dropped first).
	 */
	TOP_LEVEL_OWNER_MAX: 15,
	/** See {@link TOP_LEVEL_OWNER_MAX} */
	TOP_LEVEL_OWNER_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/** See {@link TOP_LEVEL_OWNER_MAX} */
	TOP_LEVEL_OWNER_MAX_CHARS: 3_000,
} as const;

/**
 * Browser outbound guard (2026-10-03: a LinkedIn reply posted as the owner
 * without approval). See services/browser/browser-outbound-guard.ts.
 */
export const BROWSER_OUTBOUND_GUARD = {
	/**
	 * Sites where an agent's post, comment, reply or message reaches other
	 * people as the owner. Subdomains match too.
	 */
	SOCIAL_MESSAGING_HOSTS: [
		'linkedin.com', 'x.com', 'twitter.com', 'facebook.com', 'messenger.com', 'instagram.com',
		'threads.net', 'reddit.com', 'tiktok.com', 'youtube.com', 'bsky.app', 'mastodon.social',
		'quora.com', 'medium.com', 'substack.com', 'producthunt.com', 'news.ycombinator.com',
		'discord.com', 'web.telegram.org', 'web.whatsapp.com', 'whatsapp.com', 'slack.com',
		'mail.google.com', 'chat.google.com', 'outlook.live.com', 'outlook.office.com',
		'outlook.office365.com', 'mail.yahoo.com', 'teams.microsoft.com',
		'weibo.com', 'xiaohongshu.com', 'zhihu.com', 'douyin.com', 'wx.qq.com', 'mail.qq.com',
	] as readonly string[],
	/**
	 * Words for controls that publish or send something that cannot be taken
	 * back, matched on selectors/labels/scripts split at punctuation (`-`,
	 * `_`, `.`, `#`, quotes, brackets) but NOT at camelCase — a code
	 * identifier like `postCount` or `commentsList` is not a control.
	 * Bare "comment"/"tweet"/"reply" are not here: on X and LinkedIn they
	 * name the things being read (a tweet, a comment item). Their submit
	 * buttons are matched as such (`tweetButton`, `comment … submit`), and a
	 * control whose whole label is Reply/Comment/Post is matched by label.
	 */
	OUTBOUND_WORDS: [
		[/\bsend\b|发送|送信/i, 'sending'],
		[/\bsubmit\b|提交/i, 'submitting'],
		[/\bpublish\b|\brepost\b|\bretweet\b|\btweet ?button(inline)?\b|发布|发表|转发/i, 'publishing'],
		[/\b(post|send|submit) (reply|comment)\b|\b(reply|comment) (submit|post|send)\b|回复并发送/i, 'replying'],
		[/\bpay\b|\bpurchase\b|\bcheckout\b|\border\b|付款|支付|结[账帐]/i, 'paying'],
		[/\bdelete\b|\bremove\b|删除/i, 'deleting'],
		[/\bconfirm\b|\bagree\b|\baccept\b|确认|同意/i, 'confirming'],
		[/\bsign\b|\bsignature\b|签署|签名/i, 'signing'],
	] as ReadonlyArray<readonly [RegExp, string]>,
	/**
	 * Whole control labels that submit (lower case): a button whose visible
	 * text, aria-label or quoted label is exactly one of these. "Reply" and
	 * "Comment" are LinkedIn's submit buttons; "Post"/"Tweet" X's.
	 */
	SUBMIT_LABELS: [
		'post', 'reply', 'comment', 'send', 'tweet', 'publish', 'submit', 'repost', 'post reply', 'send message',
		'回复', '评论', '发布', '发送', '发表',
	] as readonly string[],
	/** Extra whole labels that only count on social and messaging sites */
	SOCIAL_ONLY_LABELS: ['share', 'connect', 'invite', 'follow', '分享', '关注'] as readonly string[],
	/**
	 * What makes a page script act rather than read: a click in any form
	 * (`el.click()`, `el['click']()`, `HTMLElement.prototype.click.call(el)`),
	 * submitting, firing events or editing content. Writing requests are
	 * detected separately (browser-outbound-guard `scriptWritesRequest`).
	 */
	SCRIPT_ACTS:
		/\.click\b|\[\s*['"`]click['"`]\s*\]|\.submit\s*\(|requestSubmit\s*\(|dispatchEvent\s*\(|new\s+(Mouse|Keyboard|Pointer|Submit|Input)Event\b|execCommand\s*\(/i,
	/** A script that submits a form */
	SCRIPT_SUBMITS_FORM: /\.submit\s*\(\s*\)|requestSubmit\s*\(/i,
	/** A script that writes text into the page (a draft) */
	SCRIPT_EDITS_CONTENT: /execCommand\s*\(\s*['"`]insertText|\.(innerText|textContent|innerHTML|value)\s*=(?!=)|new\s+InputEvent\b/i,
	/** Longest draft text shown on an approval card */
	CARD_DRAFT_MAX_CHARS: 500,
	/** Fields whose typed text is never shown on a card (matched on descriptor words) */
	SECRET_FIELD: /\b(password|passwd|pwd|passcode|otp|one time|2fa|mfa|pin|cvv|cvc|card number|secret|token|api key|verification code)\b/i,
} as const;

/**
 * Owner approval of held browser actions (irreversible clicks): Slack
 * decision cards, persistence across restarts, and the answer deadline.
 */
/** Choosing which connected Chrome an agent drives. */
export const BROWSER_TARGET_CONSTANTS = {
	/** Per-agent and machine-default browser choices under CREWLY_HOME */
	PIN_STORE_FILENAME: 'browser-pins.json',
	/** Shortest id prefix accepted when naming a browser by id */
	MIN_ID_PREFIX_CHARS: 4,
	/** Id characters shown next to a browser's name */
	SHORT_ID_CHARS: 8,
} as const;

export const BROWSER_APPROVAL_CONSTANTS = {
	/** Pending held actions under CREWLY_HOME */
	STORE_FILENAME: 'browser-pending-actions.json',
	/** Browser calls further apart than this belong to two stretches of work (ms) */
	STRETCH_GAP_MS: 10 * 60 * 1000,
	/** The owner has this long to answer; then the answer is No (ms) */
	DEADLINE_MS: 2 * 60 * 60 * 1000,
	/** After a restart, how long a held action may wait for its tab to come back (ms) */
	REBIND_GRACE_MS: 2 * 60 * 1000,
	/** Retry / expiry evaluation cadence (ms) */
	TICK_MS: 30 * 1000,
	/** A card that could not be created is retried at most this often (ms) */
	CARD_RETRY_MS: 2 * 60 * 1000,
	/** Settled records are kept this long, then pruned (ms) */
	KEEP_SETTLED_MS: 7 * 24 * 60 * 60 * 1000,
	/** Option labels of the card */
	APPROVE_LABEL: 'Let it',
	REJECT_LABEL: 'No',
	/** Option that also lets the same kind of step through on that site for a while */
	APPROVE_TASK_LABEL: 'Let it for this task',
	/** How long "Let it for this task" lasts (ms) */
	TASK_PASS_TTL_MS: 30 * 60 * 1000,
	/** What a held agent is told to say — the one place the owner answers is the card */
	AGENT_SAYS: "I've asked the owner with a card in this thread; wait for their answer.",
} as const;

/** Owner approval of an irreversible desktop action (computer-use skill). */
export const DESKTOP_APPROVAL_CONSTANTS = {
	/** Held desktop actions under CREWLY_HOME */
	STORE_FILENAME: 'desktop-pending-actions.json',
	/** Hold ids start with this, so a `browser_action` card can be told apart */
	ID_PREFIX: 'desktop:',
	/** The owner has this long to answer; then the answer is No (ms) */
	DEADLINE_MS: 2 * 60 * 60 * 1000,
	/** After "Let it", the agent has this long to retry the same action, once (ms) */
	GRANT_TTL_MS: 15 * 60 * 1000,
	/** After "No", the same action is refused without a new card for this long (ms) */
	REFUSAL_MEMORY_MS: 10 * 60 * 1000,
	/** A pass for the owner's own remote input lives this long (ms) */
	OWNER_PASS_TTL_MS: 90 * 1000,
	/** Text fields of a check request are cut to this length */
	MAX_FIELD_CHARS: 200,
} as const;

/**
 * Answering an agent's permission prompt from a decision card
 * (specs/2026-12-22-agent-permission-levels.md).
 */
export const PERMISSION_ASK_CONSTANTS = {
	/** Hook script, relative to the install root */
	HOOK_SCRIPT: 'config/hooks/agent-permission/ask.sh',
	/** Seconds Claude Code gives the hook (above the script's own curl ceiling) */
	HOOK_TIMEOUT_SECONDS: 1620,
	/** Matcher of the PreToolUse group that answers the agent's questions */
	QUESTION_TOOL: 'AskUserQuestion',
	/** How long the hook's request waits for the owner before the terminal dialog takes over (ms) */
	HOOK_WAIT_MS: 25 * 60 * 1000,
	/** The card stays open this long; then a permission is answered "Don't allow" (ms) */
	DEADLINE_MS: 24 * 60 * 60 * 1000,
	/** A question's card is withdrawn this long before its deadline, so no option is ever picked for the owner (ms) */
	QUESTION_WITHDRAW_LEAD_MS: 60 * 1000,
	/** Grants ("Always allow this") under CREWLY_HOME */
	GRANTS_FILENAME: 'permission-grants.json',
	/** Grants kept per agent (oldest dropped past this) */
	MAX_GRANTS_PER_AGENT: 200,
	/** Accepted tool name */
	TOOL_NAME_PATTERN: /^[A-Za-z0-9_.:-]{1,128}$/,
	/** Largest accepted `toolInput`, serialised (bytes) */
	MAX_INPUT_BYTES: 16 * 1024,
	/** A Bash command is cut to this before it reaches the service */
	MAX_COMMAND_CHARS: 2000,
	/** Question and option text is cut to this */
	MAX_QUESTION_CHARS: 300,
	/** The detail line of a card is cut to this */
	MAX_DETAIL_CHARS: 300,
	/** Option labels */
	ALLOW_ONCE_LABEL: 'Allow once',
	ALWAYS_LABEL: 'Always allow this',
	DENY_LABEL: "Don't allow",
	/** What the agent reads when the owner says no */
	DENY_MESSAGE: 'The owner said not to do this.',
} as const;

/** Setting up computer control on macOS (Settings › Computer control). */
export const DESKTOP_PERMISSION_CONSTANTS = {
	/** Remembers the app macOS gives the switches to, under CREWLY_HOME */
	TARGET_FILENAME: 'desktop-grant-target.json',
	/** How far up the parents of this process to look for that app */
	MAX_ANCESTORS: 12,
	/** The test moves the pointer this far, then back (px) */
	POINTER_NUDGE_PX: 24,
	/** The owner is told about a switch that is off at most this often (ms) */
	NOTICE_EVERY_MS: 30 * 60 * 1000,
	/** While an agent waits on a switch, it is re-checked this often (ms) */
	WATCH_EVERY_MS: 10 * 1000,
	/** An agent stops being waited for after this long (ms) */
	WAIT_MAX_MS: 2 * 60 * 60 * 1000,
	/** The task line of a blocked agent is cut to this length */
	MAX_TASK_CHARS: 160,
	/** Settings tab of the setup page */
	SETTINGS_TAB: 'computer',
} as const;

export const BROWSER_SESSION_CONSTANTS = {
	/** How long a writing action waits to read its tab's current URL (ms) */
	TAB_URL_LOOKUP_TIMEOUT_MS: 3000,
	/**
	 * How often the capture loop wakes up (ms). Well under the frame gaps
	 * below: with a tick as long as the watched gap, the tick after a capture
	 * always found the frame a few milliseconds too young and skipped, so a
	 * watched page got a picture every 3 s, not every 1.5 s.
	 */
	TICK_INTERVAL_MS: 250,
	/**
	 * A session counts as watched for this long after someone fetched its
	 * frame. Interest expires on its own, so there is no subscribe call to
	 * leak and a closed tab stops costing captures within seconds.
	 */
	WATCH_WINDOW_MS: 5_000,
	/**
	 * Minimum gap between screenshot captures while someone is watching (ms).
	 * With a screencast running these only fill in when Chrome sends nothing.
	 */
	WATCHED_FRAME_INTERVAL_MS: 1_000,
	/**
	 * Gap between the screenshots that check on a running screencast (ms).
	 * Chrome sends screencast frames only when the page changes, and none for
	 * a tab it is not drawing; the check tells the two apart.
	 */
	STREAM_STILL_CHECK_MS: 4_000,
	/** Wait before starting a screencast again after it ended or failed to start (ms) */
	STREAM_RETRY_MS: 2_000,
	/** Same, when the extension's debugger was taken to another tab by another agent (ms) */
	STREAM_RETRY_AFTER_SWITCH_MS: 5_000,
	/** Wait before asking an extension without screencast support again (ms) */
	STREAM_UNSUPPORTED_RETRY_MS: 10 * 60 * 1000,
	/** Screencast encoding and size, see specs/2026-12-14-live-browser-stream.md */
	STREAM_QUALITY: 50,
	STREAM_MAX_WIDTH: 1024,
	STREAM_MAX_HEIGHT: 1024,
	STREAM_MAX_FPS: 8,
	/**
	 * Minimum gap between frames when nobody is watching (ms). Only refreshed
	 * at all when the agent did something — a picture nobody looks at is pure
	 * cost on the agent's browser.
	 */
	IDLE_FRAME_INTERVAL_MS: 10_000,
	/**
	 * Frame encoding. A PNG viewport capture on a Retina display runs to
	 * several hundred kilobytes; half-scale JPEG lands around 30–80 KB, which
	 * is what makes once-a-second viable over a relay.
	 */
	FRAME_FORMAT: 'jpeg',
	/** JPEG quality for frames (0-100) */
	FRAME_QUALITY: 55,
	/** Downscale factor for frames */
	FRAME_SCALE: 0.5,
	/** How long a finished session stays listed before being pruned (ms) */
	RETAIN_FINISHED_MS: 10 * 60 * 1000,
} as const;

/**
 * The live channel of the browser view: frames pushed to the owner's portal
 * and its input sent back, over the relay WebSocket
 * (specs/2026-12-14-live-browser-stream.md).
 */
export const BROWSER_LIVE_CONSTANTS = {
	/** Tag on every payload of the channel */
	CHANNEL: 'live',
	/** Protocol version answered to `hello` */
	VERSION: 1,
	/** Upkeep interval: viewer expiry, state changes, frame resend (ms) */
	TICK_MS: 250,
	/** A viewer silent for this long is dropped; a watching viewer acks or pings well inside it (ms) */
	VIEWER_TIMEOUT_MS: 6_000,
	/** A frame not acked after this long no longer holds back the next one (ms) */
	ACK_TIMEOUT_MS: 1_000,
	/** Viewers served at once; the owner has a handful of devices, not hundreds */
	MAX_VIEWERS: 16,
} as const;

/**
 * Browser scripts: owner-approved page scripts Crewly runs on a schedule in
 * a tab of their own, with no agent involved
 * (specs/2026-12-14-browser-scripts.md).
 */
export const BROWSER_SCRIPT_CONSTANTS = {
	/** Folder under CREWLY_HOME */
	DIR: 'browser-scripts',
	/** The library */
	SCRIPTS_FILE: 'scripts.json',
	/** The owner's approvals, kept apart from what agents submit */
	APPROVALS_FILE: 'approvals.json',
	/** Stop-all switch and tabs still open from a run */
	STATE_FILE: 'state.json',
	/** Run records, one JSONL file per script and month */
	RUNS_DIR: 'runs',
	/** How often the schedule is looked at (ms) */
	TICK_MS: 30_000,
	/** A slot missed for longer than this is not made up (ms) */
	CATCH_UP_MS: 12 * 60 * 60_000,
	/** With no Chrome connected, a due run waits this long for one before it reports the failure (ms) */
	NO_BROWSER_WAIT_MS: 2 * 60 * 60_000,
	/** Run records and results older than this are deleted (ms) */
	RETENTION_MS: 90 * 24 * 60 * 60_000,
	/** Longest script body (characters) */
	MAX_CODE_CHARS: 40_000,
	MAX_TIMES_PER_DAY: 24,
	DEFAULT_MAX_RUNS_PER_DAY: 6,
	MAX_RUNS_PER_DAY: 48,
	/** Longest one step of a script may take (ms) */
	DEFAULT_TIMEOUT_MS: 30_000,
	MAX_TIMEOUT_MS: 120_000,
	/** How long a page gets to show what the script waits for (ms) */
	DEFAULT_WAIT_MS: 45_000,
	MAX_WAIT_MS: 180_000,
	/** Gap between looks at a loading page (ms) */
	WAIT_POLL_MS: 1_500,
	/** Pages one run may open (`next`) */
	MAX_STEPS: 5,
	/** Result checks may fail this many runs in a row before the script is paused */
	CHECK_FAILURES_BEFORE_PAUSE: 2,
	/** Largest result kept (JSON characters) */
	MAX_RESULT_CHARS: 2_000_000,
	MAX_LOG_LINES: 200,
	MAX_LOG_LINE_CHARS: 500,
	/** Console lines of the page kept with a failed run */
	MAX_CONSOLE_LINES: 50,
	/** Runs returned by one list call */
	RUN_LIST_LIMIT: 50,
	/** Extra time a command gets beyond the step it carries (ms) */
	COMMAND_GRACE_MS: 10_000,
	/** How long the owner has to answer an approval card before it lapses (ms) */
	APPROVAL_DEADLINE_MS: 3 * 24 * 60 * 60_000,
	/** A script never runs on a page whose address has one of these words */
	BILLING_WORDS: ['billing', 'checkout', 'payment', 'payments', 'pay', 'purchase', 'subscribe', 'subscription', 'upgrade', 'pricing', 'plans', 'topup', 'recharge', 'cart', 'order'],
	/** Page titles of a "checking you are human" interstitial */
	BOT_CHECK_TITLES: [/just a moment/i, /请稍候/, /attention required/i, /verify(ing)? you are human/i, /checking your browser/i],
} as const;

/**
 * An agent asking the owner to take the browser (`remote-browser -a ask-owner`).
 */
export const BROWSER_OWNER_ASK_CONSTANTS = {
	/** The portal page the link opens; `session` names the agent and `take=1` takes control on arrival */
	get PORTAL_URL(): string {
		return brandUrl('https://crewlyai.com/portal/next/browser');
	},
	/** Longest reason kept (characters) */
	REASON_MAX: 300,
} as const;

/**
 * Owner input into a browser session the owner has taken over
 * (`POST /api/browser/sessions/:id/input`). The owner is usually on a phone,
 * tapping a picture of the page, so every limit here is about keeping one tap
 * or one "Send" a single bounded action.
 */
export const BROWSER_OWNER_INPUT_CONSTANTS = {
	/** Longest text one `type` may carry (characters) */
	MAX_TEXT_LENGTH: 2_000,
	/** Longest URL one `navigate` may carry (characters) */
	MAX_URL_LENGTH: 4_096,
	/** Largest single scroll step either way (CSS px) */
	MAX_SCROLL_PX: 5_000,
	/**
	 * How long a measured viewport is trusted before a tap measures again
	 * (ms). Each measurement is a round trip to the extension, which over the
	 * relay is the slowest part of a tap.
	 */
	VIEWPORT_CACHE_MS: 15_000,
	/** Keys the owner can press from the control bar */
	KEYS: ['Enter', 'Tab', 'Backspace', 'Escape', 'ArrowUp', 'ArrowDown'] as const,
	/** How far an arrow key scrolls when focus is not in a text field (CSS px) */
	ARROW_SCROLL_PX: 40,
	/** Command timeout for one owner action (ms) */
	COMMAND_TIMEOUT_MS: 15_000,
	/**
	 * Pause after a tap, key or Back before the fresh frame is captured (ms),
	 * so the picture sent back shows what the action did rather than the
	 * instant before it. Navigation needs none: it waits for the page load.
	 */
	SETTLE_BEFORE_FRAME_MS: 350,
	/**
	 * Page-quiet wait before a tap is clicked (ms). The extension's click
	 * waits for the page to go idle (default up to 2 s) because an agent
	 * clicks blind; the owner is looking at the page, so a tap should land
	 * when they tapped.
	 */
	TAP_IDLE_QUIET_MS: 50,
	/** Longest the extension may wait for that quiet before clicking (ms) */
	TAP_IDLE_MAX_WAIT_MS: 300,
	/** Input kinds every extension can carry out */
	BASE_KINDS: ['tap', 'type', 'key', 'scroll', 'swipe', 'navigate', 'back'] as const,
	/** Input kinds that need the extension's `mouse` tool (0.4.33 and later) */
	MOUSE_KINDS: ['move', 'click', 'press', 'release'] as const,
	/** Mouse buttons the owner can use */
	MOUSE_BUTTONS: ['left', 'right', 'middle'] as const,
	/**
	 * Shortest gap between two pointer moves sent to one session's tab (ms).
	 * Moves that arrive faster are not queued: only the newest waits its turn
	 * and the ones it overtook are answered as done, so the pointer never
	 * trails behind the finger.
	 */
	MOVE_MIN_INTERVAL_MS: 33,
	/** Pause after a move before the fresh frame is captured (ms): long enough for a hover menu to open */
	MOVE_SETTLE_BEFORE_FRAME_MS: 150,
	/** How often a run of moves may refresh the session's "last action" line (ms) */
	MOVE_NOTE_INTERVAL_MS: 5_000,
	/**
	 * How long "this extension has no mouse tool" is believed before asking
	 * again (ms). The extension updates itself; a machine must not stay on the
	 * old kinds until the backend restarts.
	 */
	CAPABILITIES_RECHECK_MS: 60_000,
	/** Longest the capabilities question may take (ms) */
	CAPABILITIES_TIMEOUT_MS: 5_000,
} as const;

export const CLAUDE_TRANSCRIPT_SYNC_CONSTANTS = {
	/** How often to read the unread tail of each agent's transcript (ms) */
	SYNC_INTERVAL_MS: 60_000,
	/** Cursor file name, kept under CREWLY_HOME */
	CURSOR_FILE: 'claude-transcript-cursors.json',
	/**
	 * How many recent assistant message ids to remember per session for
	 * exactly-once counting. Only the newest turns can be rewritten in place,
	 * so a small window is enough and keeps the cursor file small.
	 */
	MAX_DEDUPE_IDS: 200,
	/**
	 * Most bytes one pass reads from a transcript. A 745 MB transcript read
	 * whole failed every minute with "Cannot create a string longer than
	 * 0x1fffffe8 characters" and took the other sessions' sync down with it
	 * (2026-10-22). The rest is read on the following passes.
	 */
	MAX_READ_BYTES_PER_PASS: 32 * 1024 * 1024,
	/**
	 * How many earlier transcripts of a session keep their read offset.
	 * A session that switches between the owner's Claude Code accounts, or
	 * gets a new conversation, can come back to a transcript it already
	 * read; the remembered offset keeps it from being counted twice.
	 */
	MAX_REMEMBERED_TRANSCRIPTS: 8,
	/**
	 * #990 cost repair: a cursor's `cost` is lowered to its session's ledger
	 * cost only when it is above it by more than this many USD…
	 */
	COST_REPAIR_MIN_EXCESS_USD: 1,
	/** …and by more than this fraction of the ledger cost (price-table drift is ~0.5%). */
	COST_REPAIR_MIN_EXCESS_FRACTION: 0.02,
	/** Set to `1` to log what the #990 cost repair would change without changing anything. */
	COST_REPAIR_DRY_RUN_ENV: 'CREWLY_COST_REPAIR_DRY_RUN',
	/**
	 * Context size, in tokens, above which a claude-code agent is asked to
	 * compact.
	 *
	 * Expressed as an absolute ceiling rather than a percentage of the model's
	 * window on purpose: the window differs per model and is not reported by
	 * the runtime, whereas the thing worth acting on — "this agent now drags
	 * N tokens through every single turn" — is directly measurable and is what
	 * actually drives cost. Override with CREWLY_CONTEXT_TOKEN_CEILING.
	 */
	CONTEXT_TOKEN_CEILING: 200_000,
} as const;

export const CONTEXT_WINDOW_MONITOR_CONSTANTS = {
	/** Interval for periodic stale detection and cleanup (ms) */
	CHECK_INTERVAL_MS: 30_000,
	/** Context usage threshold for yellow (warning) level (%) */
	YELLOW_THRESHOLD_PERCENT: 70,
	/** Context usage threshold for red (danger) level (%) */
	RED_THRESHOLD_PERCENT: 85,
	/** Context usage threshold for critical level (%) — triggers compact retry */
	CRITICAL_THRESHOLD_PERCENT: 95,
	/**
	 * Whether auto-recovery (session kill + restart) is enabled at critical threshold.
	 * Disabled by default — prefer runtime-native compact/compress commands which
	 * preserve session state. Auto-recovery is a last resort that loses all context.
	 */
	AUTO_RECOVERY_ENABLED: false,
	/** Maximum recovery attempts within the cooldown window */
	MAX_RECOVERIES_PER_WINDOW: 2,
	/** Cooldown window for recovery rate limiting (30 minutes) */
	COOLDOWN_WINDOW_MS: 30 * 60 * 1000,
	/** Grace period after monitoring start to ignore early readings (ms) */
	STARTUP_GRACE_PERIOD_MS: 60_000,
	/** Maximum rolling buffer size for PTY output (bytes) */
	MAX_BUFFER_SIZE: 4096,
	/** Threshold for considering a context state stale (5 minutes) */
	STALE_DETECTION_THRESHOLD_MS: 5 * 60 * 1000,
	/** Time to wait after sending compact command before checking result (ms) */
	COMPACT_WAIT_MS: 120_000,
	/** Maximum compact attempts per threshold episode before giving up */
	MAX_COMPACT_ATTEMPTS: 3,
	/** Cooldown between compact retries during periodic checks (ms) */
	COMPACT_RETRY_COOLDOWN_MS: 60_000,
	/** Cumulative output bytes threshold before triggering proactive compact (~500KB) */
	PROACTIVE_COMPACT_THRESHOLD_BYTES: 512_000,
	/** Cooldown between proactive compact triggers per session (10 minutes) */
	PROACTIVE_COMPACT_COOLDOWN_MS: 600_000,
} as const;

/**
 * Compact commands per runtime type.
 *
 * Each AI runtime has its own slash command to trigger context compression:
 * - Claude Code: `/compact`
 * - Gemini CLI: `/compress`
 * - Codex CLI: `/compact`
 * - OpenCode CLI: `/compact`
 * - Antigravity CLI: none (it compacts by itself)
 */
export const RUNTIME_COMPACT_COMMANDS: Record<RuntimeType, string> = {
	'claude-code': '/compact',
	'gemini-cli': '/compress',
	'codex-cli': '/compact',
	'opencode-cli': '/compact',
	// Antigravity compacts on its own ("Conversation compacted") and has no
	// compact slash command; its context use is not painted on screen either.
	'antigravity-cli': '',
	'crewly-agent': '',
} as const;

/**
 * Constants for OAuth auto-relogin monitoring.
 * Used by OAuthReloginMonitorService to detect OAuth token expiry errors
 * in PTY session output and automatically send /login to re-authenticate.
 */
export const OAUTH_RELOGIN_CONSTANTS = {
	/** Maximum rolling buffer size for PTY output (bytes) */
	MAX_BUFFER_SIZE: 4096,
	/** Cooldown between /login attempts per session (ms) — 2 minutes */
	RELOGIN_COOLDOWN_MS: 120_000,
	/** Grace period after session start before monitoring begins (ms) */
	STARTUP_GRACE_PERIOD_MS: 30_000,
	/** Delay after detecting error before sending /login (ms) — debounce */
	DETECTION_DEBOUNCE_MS: 2_000,
	/** Maximum /login attempts per cooldown window before giving up */
	MAX_ATTEMPTS_PER_WINDOW: 3,
	/** Cooldown window for tracking max attempts (ms) — 10 minutes */
	ATTEMPT_WINDOW_MS: 600_000,
	/** Delay after sending Escape before writing /login command (ms) */
	PRE_COMMAND_DELAY_MS: 200,
	/** Timeout for waiting for OAuth URL to appear after /login (ms) — 30 seconds */
	URL_CAPTURE_TIMEOUT_MS: 30_000,
	/** Max buffer size during URL capture mode (bytes) — larger to capture full URL */
	URL_CAPTURE_BUFFER_SIZE: 8192,
} as const;

/**
 * String patterns that indicate authentication failure in PTY output.
 * Covers OAuth token expiry AND invalid/revoked credentials.
 * Uses plain string matching (indexOf) instead of regex to prevent ReDoS.
 * All patterns must be present (AND logic) within the rolling buffer.
 */
export const OAUTH_ERROR_PATTERN_SETS: string[][] = [
	['authentication_error', 'OAuth token has expired'],
	['authentication_error', 'oauth token expired'],
	['401', 'OAuth token has expired'],
	['invalid_api_key', 'OAuth token has expired'],
	['authentication_error', 'Invalid authentication credentials'],
	['401', 'Invalid authentication credentials'],
];

/**
 * Patterns that indicate a runtime is sitting on a *first-run* sign-in
 * screen (as opposed to a mid-session token expiry, which
 * `OAUTH_ERROR_PATTERN_SETS` covers). A fresh server install matches none of
 * the expiry sets, so without these the OAuth monitor stays idle while the
 * runtime waits for a human to log in.
 *
 * Keyed by runtime: a session is only checked against its own runtime's
 * sign-in screens (unknown runtime → every set). Incident 2026-09-29: a
 * Claude Code agent summarising OpenAI news wrote "…Sign in with ChatGPT…"
 * in its reply and the Codex pattern paged the owner.
 *
 * Each entry is a set of substrings that must ALL be present (AND logic,
 * case-insensitive) in the recent screen text. Plain string matching — no
 * regex — to stay ReDoS-free.
 */
export const LOGIN_REQUIRED_PATTERN_SETS: Readonly<Record<string, readonly (readonly string[])[]>> = {
	'codex-cli': [
		// Device-code flow (headless-friendly)
		['auth.openai.com/codex/device'],
		// Default sign-in menu: both options, so a sentence naming one is not a screen
		['sign in with chatgpt', 'provide your own api key'],
	],
	'claude-code': [
		['claude.ai/oauth/authorize'],
		['use the url below to sign in'],
		['paste code here if prompted'],
		['please run /login'],
	],
	'gemini-cli': [
		['login with google'],
	],
	'opencode-cli': [
		// `/connect` provider dialog and the "no provider yet" footer
		['connect a provider'],
		['get started', '/connect'],
	],
};

/**
 * Where on a captured screen a sign-in prompt can actually be. A sign-in
 * screen is the runtime's own UI at the bottom of the terminal, never a line
 * of the agent's transcript and never shown while a turn is running.
 */
export const LOGIN_SCREEN_REGION = {
	/** Trailing non-empty lines inspected for a sign-in prompt */
	TAIL_LINES: 15,
	/**
	 * Line starts that open a block of the agent's own transcript (Claude's
	 * `⏺` reply / `⎿` tool result, Codex's `•` / `└`, Gemini's `✦`). The
	 * block continues over blank lines and lines indented by at least
	 * {@link LOGIN_SCREEN_REGION.TRANSCRIPT_INDENT} spaces.
	 */
	TRANSCRIPT_MARKERS: ['⏺', '⎿', '•', '└', '✦'] as readonly string[],
	/** Indent of a transcript block's continuation lines */
	TRANSCRIPT_INDENT: 2,
	/**
	 * Lower-case footer text of a runtime that is busy or sitting at its chat
	 * prompt; a sign-in screen shows neither, so any of these vetoes a match.
	 */
	NOT_SIGN_IN_MARKERS: ['esc to interrupt', 'working (', 'ask codex to do anything', '? for shortcuts'] as readonly string[],
} as const;

/**
 * Screen text that means the runtime has just *finished* signing in. The
 * capture window can still hold the earlier sign-in screen above it, so
 * these veto a {@link LOGIN_REQUIRED_PATTERN_SETS} match and let the
 * "Sign-in needed" flag clear. Lower-case substrings.
 */
export const LOGIN_COMPLETED_MARKERS: readonly string[] = [
	// Codex 0.158 post-login notice ("✓ Signed in with your ChatGPT account … Press enter to continue")
	'signed in with your chatgpt account',
];

/**
 * Constants for first-run / device-code login detection and notification
 * in `OAuthReloginMonitorService`.
 */
export const LOGIN_REQUIRED_CONSTANTS = {
	/** Periodic screen sweep interval for sessions on a sign-in screen (ms) */
	SWEEP_INTERVAL_MS: 30_000,
	/** Lines of screen to inspect per sweep */
	SWEEP_CAPTURE_LINES: 60,
	/** Do not re-notify the owner for the same session/code within this window (ms) */
	RENOTIFY_COOLDOWN_MS: 15 * 60 * 1000,
	/** Length of the first device-code segment, e.g. `FBVZ` in `FBVZ-MJHKK` */
	DEVICE_CODE_HEAD_LEN: 4,
	/** Minimum length of the second device-code segment */
	DEVICE_CODE_TAIL_MIN_LEN: 4,
	/** Maximum length of the second device-code segment */
	DEVICE_CODE_TAIL_MAX_LEN: 8,
	/** Conversation id used when enqueueing the login notice to the orchestrator */
	ORCHESTRATOR_CONVERSATION_ID: 'system_login_required',
} as const;

/**
 * Per-runtime screen markers used by `isReadyForInput()` to decide whether a
 * TUI will accept typed input *right now*. `waitForRuntimeReady()` matches
 * banner text that is already on screen while the TUI is still booting (e.g.
 * Codex prints `OpenAI Codex` while `model: loading`), which is why the
 * registration instruction used to be typed into a half-booted TUI and
 * swallowed.
 */
export const RUNTIME_INPUT_READY_PATTERNS = {
	/** Number of trailing non-empty lines inspected for prompt / busy markers */
	TAIL_LINES: 12,
	CODEX: {
		/** Substrings (whitespace-collapsed, lower-case) that mean "still booting / not ready" */
		NOT_READY_MARKERS: ['model: loading', 'sign in with chatgpt', 'auth.openai.com/codex/device'],
		/** A whole line of the `codex resume` loading screen (not a mention of it in a transcript) */
		LOADING_LINE: /^\s*Resuming session(?:…|\.\.\.)\s*$/,
	},
	CLAUDE_CODE: {
		NOT_READY_MARKERS: ['use the url below to sign in', 'paste code here if prompted'],
	},
	GEMINI_CLI: {
		NOT_READY_MARKERS: ['login with google', 'waiting for auth'],
	},
	OPENCODE_CLI: {
		/**
		 * OpenCode keeps its input box (and the `Ask anything…` placeholder) on
		 * screen while the model is running, so the busy signal is the
		 * `esc interrupt` hint under the box rather than a missing prompt. The
		 * remaining markers are the `/connect` provider dialog and the
		 * "no provider configured" footer.
		 */
		NOT_READY_MARKERS: [
			'esc interrupt',
			'esc again to interrupt',
			'connect a provider',
			'select auth method',
			'get started /connect',
		],
	},
	ANTIGRAVITY_CLI: {
		/**
		 * Antigravity (`agy` 1.2.x) keeps its `>` input box painted while the
		 * model runs, and echoes every submitted message as `> text`, so the
		 * idle signal is the `? for shortcuts` footer (see isPromptLine) and
		 * these markers veto it: the busy footer / spinner label, the
		 * double-press exit hint, tool-approval dialogs, and the first-run,
		 * folder-trust and account sign-in screens. Captured from agy 1.2.11
		 * in a PTY (2026-09-25); the approval and sign-in strings come from
		 * the agy binary because they cannot be shown without a model turn or
		 * an account login.
		 */
		NOT_READY_MARKERS: [
			'esc to cancel',
			'generating...',
			'running command...',
			'thinking...',
			'press ctrl+c again to exit',
			'press ctrl+d again to exit',
			'run this command?',
			'accept this file edit?',
			'do you trust the contents of this project?',
			'choose your color scheme',
			'terms of service & data use',
			'select login method',
			'you are currently not signed in',
			'waiting for authentication',
		],
	},
} as const;

/** Reasoning-effort levels `agy --effort` accepts (from `agy --help`, 1.2.11). */
export const ANTIGRAVITY_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'max'];

/**
 * Facts about Google Antigravity CLI (`agy`) that Crewly relies on.
 *
 * Sources: https://antigravity.google/docs/cli/install/ and
 * https://antigravity.google/docs/cli/headless/ (read 2026-09-25), plus the
 * screens of agy 1.2.11 captured in a PTY with a sandboxed HOME and a dummy
 * key, and `agy login --no-browser` / `agy login --status` (2026-12-11).
 * See specs/antigravity-runtime.md.
 *
 * Auth: Crewly supports both Google OAuth account login (`agy login
 * --no-browser`, default backend without `modelProvider: "gemini"`) and
 * Gemini API key (`modelProvider: "gemini"` in agy's settings file plus
 * `GEMINI_API_KEY` in the environment).
 */
export const ANTIGRAVITY_CONSTANTS = {
	/** Inactivity recycles of one conversation, with no completed turn between, before it is abandoned */
	MAX_CONVERSATION_STALLS: 2,
	/** Put in front of the role prompt when a wedged conversation is replaced */
	WEDGED_CONVERSATION_NOTE:
		'Your previous conversation kept hanging and was dropped, so this is a fresh one. Check your active WorkItems and tickets and continue the unfinished work from there.',
	/** Binary name on PATH (the installer puts it in ~/.local/bin) */
	BINARY: 'agy',
	/**
	 * Default launch command. `--dangerously-skip-permissions` approves tool
	 * calls (shell commands included); `--mode=accept-edits` approves file
	 * edits, which the docs govern separately from tool permissions.
	 */
	LAUNCH_COMMAND: 'agy --dangerously-skip-permissions --mode=accept-edits',
	/** The only env var agy reads a Gemini key from (not GOOGLE_API_KEY, not .env) */
	API_KEY_ENV: 'GEMINI_API_KEY',
	/** Stops agy's background self-updater from replacing the binary mid-task */
	DISABLE_AUTO_UPDATE_ENV: 'AGY_CLI_DISABLE_AUTO_UPDATE',
	DISABLE_AUTO_UPDATE_VALUE: 'true',
	/** agy flag: settings for this session only, never saved (agy 1.6+) */
	SESSION_SETTINGS_FLAG: '--settings',
	/** `--settings` value that runs one session on the Gemini API key in its env */
	GEMINI_PROVIDER_SESSION_SETTINGS: '{"modelProvider":"gemini"}',
	/** agy's config dir, relative to $HOME */
	CONFIG_DIR_SEGMENTS: ['.gemini', 'antigravity-cli'] as readonly string[],
	/** agy's user settings file inside the config dir */
	SETTINGS_FILE: 'settings.json',
	/** Mode agy itself writes its settings file with */
	SETTINGS_FILE_MODE: 0o600,
	/** Settings key + the only accepted value that selects the Gemini API key provider */
	MODEL_PROVIDER_KEY: 'modelProvider',
	MODEL_PROVIDER_GEMINI: 'gemini',
	/**
	 * Session-scoped flag pair that temporarily clears `modelProvider: "gemini"`
	 * without mutating `~/.gemini/antigravity-cli/settings.json`. Required when
	 * running `agy login --no-browser` or `agy login --status` on a machine whose
	 * settings file still selects `"gemini"` while `GEMINI_API_KEY` is stripped.
	 */
	OAUTH_SETTINGS_ARGS: ['--settings', '{"modelProvider":""}'] as readonly string[],
	/** Settings key listing folders the user trusted (skips the folder-trust screen) */
	TRUSTED_WORKSPACES_KEY: 'trustedWorkspaces',
	/** One `<conversation id>.db` per conversation, created at the first prompt */
	CONVERSATIONS_DIR: 'conversations',
	CONVERSATION_FILE_EXT: '.db',
	/** Workspace path → most recent conversation id (what `agy -c` reads) */
	LAST_CONVERSATIONS_FILE_SEGMENTS: ['cache', 'last_conversations.json'] as readonly string[],
	/** Resume flag: `agy --conversation=<id>` (printed by agy itself on exit) */
	RESUME_FLAG: '--conversation',
	/** Launch flag that adds a folder to the workspace (repeatable) */
	ADD_DIR_FLAG: '--add-dir',
	/** Slash command that adds a folder to a running session's workspace */
	ADD_DIR_COMMAND: '/add-dir',
	/**
	 * How long to look for a fresh agent's conversation id. agy creates the
	 * conversation only when the first prompt (the registration kickoff)
	 * arrives, which can be ~90 s after launch.
	 */
	CONVERSATION_DISCOVERY_TIMEOUT_MS: 5 * 60 * 1000,
	CONVERSATION_DISCOVERY_INTERVAL_MS: 2_000,
	/** Official Unix installer; fetched only from this exact https URL */
	INSTALL_SCRIPT_URL: 'https://antigravity.google/cli/install.sh',
	/** Official Windows PowerShell installer; fetched only from this exact https URL */
	WINDOWS_INSTALL_SCRIPT_URL: 'https://antigravity.google/cli/install.ps1',
	/** Subdirectory under %LOCALAPPDATA% where install.ps1 places agy.exe */
	WINDOWS_BIN_SUBDIR_SEGMENTS: ['agy', 'bin'] as readonly string[],
	/** Update subcommand, used when agy is already installed */
	UPDATE_ARGS: ['update'] as readonly string[],
	/** Where users create a Gemini API key */
	API_KEY_CONSOLE_URL: 'https://aistudio.google.com/apikey',
	/** Cheap authenticated call used to check a pasted key (key sent as a header, never in the URL) */
	GEMINI_API: {
		MODELS_URL: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
		KEY_HEADER: 'x-goog-api-key',
		CHECK_TIMEOUT_MS: 10_000,
		/** Statuses that mean the key itself is unusable (400 API_KEY_INVALID, 401, 403 PERMISSION_DENIED) */
		REJECTED_STATUSES: [400, 401, 403] as readonly number[],
	},
	/** Screen text (agy 1.2.11), matched as plain substrings */
	SCREEN: {
		/** Idle footer, shown only while the prompt box is empty and nothing runs */
		IDLE_FOOTER: '? for shortcuts',
		/** Header line when the Gemini API key provider is active (instead of an account email) */
		API_KEY_HEADER: 'Gemini API key',
		/** Placeholder of the empty prompt box in accept-edits mode */
		ACCEPT_EDITS_PLACEHOLDER: 'Accept-edits mode: file edits auto-approved',
		/** Folder-trust screen and its pre-selected "yes" option */
		TRUST_PROMPT: 'Do you trust the contents of this project?',
		TRUST_ACCEPT_OPTION: 'Yes, I trust this folder',
		/** First-run onboarding (colour scheme, then Terms of Service and data use) */
		FIRST_RUN_MARKERS: ['Welcome to Antigravity CLI!', 'Choose your color scheme:', 'Terms of Service & Data Use'] as readonly string[],
		/** Account sign-in screens (from the binary): agy is NOT on the API-key provider */
		ACCOUNT_LOGIN_MARKERS: [
			'Select login method:',
			'Other sign-in options',
			'You are currently not signed in.',
			'Waiting for authentication...',
			'Select Google Cloud sign-in method:',
		] as readonly string[],
		/** agy's own startup refusal when the provider is gemini but the key env var is empty */
		MISSING_KEY_ERROR: 'but the GEMINI_API_KEY environment variable is not set',
		/** A rejected key surfaces on the first turn */
		INVALID_KEY_ERROR: 'API_KEY_INVALID',
		/** Printed on exit, before `agy --conversation=<id>` */
		EXIT_RESUME_HINT: 'Resume with -c (or command below):',
		/** Confirmation of `/add-dir <path>` */
		ADD_DIR_CONFIRMATION: 'to workspace',
	},
	MESSAGES: {
		AUTH_REQUIRED:
			'Antigravity CLI is not signed in. Sign in with Google or add a Gemini API key in Settings → Runtimes → Antigravity CLI (or run `crewly login antigravity`), then start the agent again.',
		NO_FALLBACK_API_KEY:
			'This agent was moved to Antigravity CLI on a Gemini API key because its Google login ran out of quota, but no fallback Gemini API key is saved. Add one in Settings → Runtimes → Fallback, or remove "Antigravity CLI (Gemini API key)" from the fallback order.',
		NO_API_KEY:
			'Antigravity CLI is configured for Gemini API key mode (`modelProvider: "gemini"` in ~/.gemini/antigravity-cli/settings.json), but no Gemini API key is saved. Add a key or sign in with Google in Settings → Runtimes → Antigravity CLI (or run `crewly login antigravity`), then start the agent again.',
		KEY_NOT_IN_SESSION:
			'Antigravity CLI is configured for Gemini API key mode (`modelProvider: "gemini"`), but GEMINI_API_KEY was not set in its environment. Save a Gemini API key or sign in with Google in Settings → Runtimes → Antigravity CLI (or run `crewly login antigravity`), then start the agent again.',
		ACCOUNT_LOGIN:
			'Antigravity CLI is not signed in. Sign in with Google or add a Gemini API key in Settings → Runtimes → Antigravity CLI (or run `crewly login antigravity`), then start the agent again.',
		FIRST_RUN:
			'Antigravity CLI has not been set up on this machine yet: it shows its first-run screens (colour scheme, Google\'s Terms of Service and data use), which only you can accept. Crewly has sent you a card in Slack (a DM from this machine\'s Crewly Orc) to agree or not; you can also answer in Settings → Runtimes → Antigravity CLI → Accept terms…. Then start the agent again.',
		SETTINGS_UNREADABLE:
			'Crewly could not update ~/.gemini/antigravity-cli/settings.json because it is not valid JSON. Fix or remove that file, then start the agent again.',
		SETTINGS_WRITE_FAILED:
			'Crewly could not write ~/.gemini/antigravity-cli/settings.json (to configure Antigravity auth and trusted workspaces). Check that the file and its folder are writable, then start the agent again.',
	},
} as const;

/**
 * Owner consent for a runtime's first-run Terms of Service, asked with a
 * Slack decision card; the harness never accepts third-party terms on its
 * own. specs/2026-10-01-runtime-terms-consent.md
 */
export const RUNTIME_TERMS_CONSTANTS = {
	/** Per-machine consent state under CREWLY_HOME */
	STORE_FILENAME: 'runtime-terms-consent.json',
	/** How long the owner has to answer; then the default (Don't agree) applies */
	DEADLINE_MS: 24 * 60 * 60 * 1000,
	/** Card buttons, in order (the third is the default) */
	OPTIONS: {
		AGREE_NO_DATA: 'Agree, no data sharing',
		AGREE_SHARE_DATA: 'Agree + share data',
		DECLINE: "Don't agree",
	},
	/** Name prefix of the dedicated PTY session the harness drives */
	SESSION_PREFIX: 'crewly-terms-',
	/** Size of that session (wide enough that the screens do not wrap) */
	COLS: 120,
	ROWS: 40,
	/** Driving the first-run screens */
	DRIVE: {
		/** Screen read cadence */
		POLL_MS: 300,
		/** After a key: how long to wait for the screen to change */
		KEY_SETTLE_MS: 3_000,
		/** Waiting for the first screen after launch */
		LAUNCH_TIMEOUT_MS: 60_000,
		/** The same unrecognised screen for this long = abort */
		UNKNOWN_SCREEN_TIMEOUT_MS: 20_000,
		/** After Done: waiting for the main prompt */
		PROMPT_TIMEOUT_MS: 90_000,
		/** Upper bound on keys sent (a loop that does not converge aborts) */
		MAX_KEYS: 60,
		/** Screen lines quoted in the card thread on an abort */
		SCREEN_LINES_IN_THREAD: 40,
	},
	/** Antigravity CLI (agy 1.2.14) first-run screens, matched as text */
	ANTIGRAVITY: {
		WELCOME: 'Welcome to Antigravity CLI!',
		COLOR_SCHEME_TITLE: 'Choose your color scheme:',
		/** Schemes in screen order; the first is the default Crewly keeps */
		COLOR_SCHEMES: [
			'terminal',
			'light',
			'solarized light',
			'colorblind-friendly light',
			'dark',
			'solarized dark',
			'colorblind-friendly dark',
			'tokyo night',
		] as readonly string[],
		DEFAULT_COLOR_SCHEME: 'terminal',
		MIGRATION_TITLE: 'Migration options:',
		IMPORT_ITEM: 'Import extensions from Gemini CLI',
		NEXT_BUTTON: 'Next',
		TERMS_TITLE: 'Terms of Service & Data Use',
		/** Start of the pre-checked data-sharing item */
		DATA_ITEM: 'Yes, I agree to help improve Antigravity CLI',
		DATA_ITEM_FULL:
			'Yes, I agree to help improve Antigravity CLI by allowing Google to collect and use my Interactions data, subject to the Google Antigravity CLI Terms of Service and Google Privacy Policy. I understand I can choose to opt out later whenever I want via my settings.',
		PREVIOUS_BUTTON: 'Previous',
		DONE_BUTTON: 'Done',
		TERMS_URL: 'https://antigravity.google/terms',
		PRIVACY_URL: 'https://policies.google.com/privacy',
		SECURITY_NOTE:
			'AI coding agents can run code on their own, leak data, follow injected prompts and pull in compromised packages, so their actions should be watched.',
	},
	MESSAGES: {
		DECLINED_BY_OWNER: "You chose Don't agree",
		DECLINED_BY_DEADLINE: "No answer within 24 h, so the default (Don't agree) applied",
		PENDING: 'Waiting for you to accept its Terms of Service (Slack card, or Settings → Runtimes → Accept terms…)',
		DECLINED_SUFFIX: 'Terms not accepted',
	},
} as const;

/**
 * Re-pushing a WorkItem brief that was already delivered (CREW-821). Several
 * callers re-push on their own clocks (reconciler, autopilot stall check,
 * ticket nudge, auto-claim); after one write landed, another one wrote the
 * same brief to the same agent about a minute later. One shared window,
 * kept by `WorkItemDispatchSubscriber.redispatchOutcome`.
 */
export const REDISPATCH_CONSTANTS = {
	/** After a re-push write landed, any other re-push of the same WorkItem to the same agent waits this long and gets `waiting` (ms) */
	COOLDOWN_MS: 5 * 60 * 1000,
} as const;

/**
 * Timing for delivering the registration instruction to a freshly booted
 * runtime and re-delivering it once when no registration arrives.
 */
export const REGISTRATION_DELIVERY_CONSTANTS = {
	/** Give the runtime this long to reach an idle input prompt before we type the instruction anyway (ms) */
	RUNTIME_INPUT_READY_TIMEOUT_MS: 90_000,
	/** Poll cadence while waiting for the idle prompt (ms) */
	RUNTIME_INPUT_READY_POLL_MS: 2_000,
	/** Poll cadence while waiting for the agent to register after delivery (ms) */
	REGISTRATION_CHECK_INTERVAL_MS: 5_000,
	/** Maximum number of re-deliveries after the first instruction */
	MAX_REDELIVERIES: 1,
} as const;

/**
 * Retrying messages the input guard held back (crewly#1014): see
 * services/messaging/input-blocked-retry.service.ts.
 */
export const INPUT_BLOCKED_RETRY_CONSTANTS = {
	/** Backoff between retries while an agent's input stays blocked (ms) */
	RETRY_DELAYS_MS: [15_000, 30_000, 60_000, 120_000] as readonly number[],
	/** Tell the owner/orchestrator once blocked this long (ms) */
	NOTIFY_AFTER_MS: 5 * 60 * 1000,
	/** …or after this many refusals, whichever comes first */
	NOTIFY_AFTER_REFUSALS: 5,
	/**
	 * At most one input-blocked / busy-hold alert per agent in this window
	 * (ms). The orchestrator is busy in long turns most of the day; one alert
	 * per episode still meant an alert after every delivery (2026-10-05).
	 */
	NOTIFY_COOLDOWN_MS: 30 * 60 * 1000,
	/**
	 * The same stuck input (same agent, same number of characters in the
	 * box) is reported again only after this long. It used to come back
	 * every NOTIFY_COOLDOWN_MS for as long as the box stayed that way
	 * (2026-12-08: one box, alerts all night).
	 */
	STUCK_SAME_RENOTIFY_MS: 24 * 60 * 60 * 1000,
	/**
	 * Last step of the unreadable ladder (2026-10-08 Ella): an input box that
	 * stays unreadable this long while messages are queued for the agent, and
	 * the agent is not mid-turn, gets the session restarted (stop/start with
	 * conversation resume) so the queue can drain (ms).
	 */
	RESTART_AFTER_UNREADABLE_MS: 10 * 60 * 1000,
	/** At most one such restart per agent per this long (ms) */
	RESTART_COOLDOWN_MS: 30 * 60 * 1000,
	/**
	 * Mid-turn for the restart check: a live spinner / busy bar on screen, or
	 * agent output within this long (Crewly's own resize redraws excluded) (ms)
	 */
	RESTART_QUIET_MS: 2 * 60 * 1000,
} as const;

/**
 * Agent-to-agent messages (orchestrator `send-message`, `agent/core/send-message`).
 * A sender never waits for a busy recipient: the message is queued and the
 * skill returns at once (2026-10-05: the orchestrator's turn sat in
 * `send-message` for minutes while the recipient was busy, so the owner's
 * messages to the orchestrator waited behind it).
 */
export const AGENT_MESSAGE_DELIVERY_CONSTANTS = {
	/** Longest a `queueIfBusy` delivery waits for the recipient to be ready before queuing (ms) */
	QUEUE_IF_BUSY_MAX_WAIT_MS: 10_000,
} as const;

/**
 * Quiet colleague messages. Every message an agent gets starts a turn that
 * re-reads its whole context (0.2–0.5M tokens), so on 2026-11-28 acks and
 * "no reply needed" notes between agents were ~40% of all usage. An FYI
 * (`send-message --fyi`, or detected: an explicit no-reply marker or a short
 * pure ack) is held and rides along with the recipient's next turn instead
 * of starting one; repeats are dropped by the agent-message dedupe
 * (DUPLICATE_CREATION_CONSTANTS.AGENT_MESSAGE_WINDOW_MS).
 */
export const AGENT_FYI_CONSTANTS = {
	/** Longest an FYI waits for the recipient's next turn before it is delivered on its own (ms) */
	MAX_HOLD_MS: 2 * 60 * 60 * 1000,
	/**
	 * A message that opens with an acknowledgement ("收到", "Thanks") counts as a
	 * pure ack only up to this weighted length (a CJK character counts 2, any
	 * other character 1): about 20 Chinese characters or 40 Latin ones.
	 */
	ACK_MAX_WEIGHTED_LENGTH: 40,
	/**
	 * A "不用回" / "no reply needed" / "FYI" marker makes a message an FYI only
	 * up to this weighted length: about 100 Chinese characters or 200 Latin
	 * ones. Longer messages often hand over work and add "不用回" only to mean
	 * "don't answer me", so they start a turn. A sender can still hold a long
	 * note with `send-message --fyi`.
	 */
	MARKER_MAX_WEIGHTED_LENGTH: 200,
	/** Longest leading "Name：" label stripped before the message is judged */
	NAME_PREFIX_MAX_CHARS: 24,
} as const;

/**
 * Constants for sub-agent message queue.
 * Used by SubAgentMessageQueue to buffer messages for agents that haven't
 * completed initialization (status !== 'active') yet.
 */
export const SUB_AGENT_QUEUE_CONSTANTS = {
	/** Wait this long after an agent goes down before waking it for its queued messages (ms) */
	QUEUED_WAKE_DELAY_MS: 5_000,
	/** After boot, pause before starting agents that were down with messages queued (lets the restore queue claim its own first; a start in between drains the queue and ends the retry) */
	BOOT_QUEUED_WAKE_DELAY_MS: 60_000,
	/** At most one such wake per agent in this window, so a crashing agent is not relaunched in a loop (ms) */
	QUEUED_WAKE_COOLDOWN_MS: 10 * 60 * 1000,
	/**
	 * Every this often, start agents that are down with messages queued for
	 * them. A start deferred by the slot cap is retried for hours, but a retry
	 * that ended (6 h passed, or the agent was down before the boot sweep)
	 * left colleague messages stranded until the next restart (2026-10-19:
	 * Kai and Sage for 9 h). One retry loop per agent, so a sweep never piles up.
	 */
	QUEUED_WAKE_SWEEP_MS: 15 * 60 * 1000,
	/** Longest gap the sweep's per-agent backoff grows to, for a start that keeps failing */
	QUEUED_WAKE_SWEEP_MAX_BACKOFF_MS: 4 * 60 * 60 * 1000,
	/** Maximum messages per agent before dropping oldest */
	MAX_QUEUE_SIZE: 50,
	/** Failed delivery attempts (send failed or threw) before a queued message is reported undeliverable */
	MAX_DELIVERY_ATTEMPTS: 5,
	/** Rounds of attempts a message gets kept, not dropped, while its agent is down (each round waits for a start) */
	MAX_KEEPS_WHILE_DOWN: 3,
	/** Delay between flushed messages on registration (ms) */
	FLUSH_INTER_MESSAGE_DELAY: 2000,
	/**
	 * Oldest a restored message may be before it is dropped on load.
	 *
	 * The queue survives a restart now, but a message from days ago is
	 * worse than no message: the person has moved on, and delivering it
	 * would have an agent answer something nobody is waiting for.
	 */
	MAX_AGE_MS: 6 * 60 * 60 * 1000,
} as const;

/**
 * Owner messages handed to a busy Claude Code agent at its next tool
 * boundary (the agent-status PostToolUse hook's `additionalContext`) instead
 * of waiting for the end of a 10–30 minute turn. The message stays queued
 * until the agent posts in its conversation; otherwise the normal idle
 * delivery still sends it.
 */
export const OWNER_HOOK_MESSAGE_CONSTANTS = {
	/** Tag that opens the note (named in the communication prompt section) */
	TAG: '[OWNER MESSAGE]',
	/** An unanswered surfaced message is shown once more after this long (ms) */
	RESURFACE_AFTER_MS: 5 * 60 * 1000,
	/** Times one message is shown at a tool boundary; after that only the idle delivery remains */
	MAX_SURFACES: 2,
	/** Times a decision answer (ref `decision:<id>`) is shown at a tool boundary: once (CREW-883) */
	DECISION_MAX_SURFACES: 1,
	/** Ref prefix of an owner's decision answer in the queue */
	DECISION_REF_PREFIX: 'decision:',
	/** Idle-delivery prefix for a decision answer the agent was already shown at a tool call */
	DECISION_ALREADY_SHOWN_TEXT: 'this decision answer was already shown to you during your last turn',
	/** Ceiling on the whole additionalContext a hook call returns (chars) */
	MAX_CONTEXT_CHARS: 6000,
	/** Kill switch: set to this env var's OFF value to never surface at tool boundaries */
	KILL_SWITCH_ENV: 'CREWLY_OWNER_MESSAGE_VIA_HOOK',
	/** Value of the kill switch that turns the feature off */
	KILL_SWITCH_OFF_VALUE: 'off',
	/**
	 * Directory under CREWLY_HOME holding owner messages too long for the
	 * note: the note points to the file instead of cutting the owner's text
	 * (message-routing audit 2026-10-18, R0).
	 */
	OVERFLOW_DIR: 'runtime/owner-messages',
	/** Characters of an overflowing owner message quoted in the note before the pointer */
	OVERFLOW_PREVIEW_CHARS: 600,
	/** Tag that opens an urgent lead/delegator note (CREW-844) */
	URGENT_TAG: '[URGENT MESSAGE]',
	/** What an urgent note tells the agent (CREW-844); follows {@link URGENT_TAG} */
	/** Idle-delivery prefix for an urgent message the agent was already shown at a tool call (CREW-844) */
	URGENT_ALREADY_SHOWN_TEXT: 'this urgent message was already shown to you during your last turn',
	URGENT_NOTE_TEXT:
		'Crewly handed you this urgent message from your lead or delegator while you were working. ' +
		'It may change or stop your current work: read it now and act on it before your next step, then carry on if it still applies.',
} as const;

/**
 * WorkItem metadata key: the lead session that reviews this item itself, set by
 * `delegate-task --review-by-me`. Without it the worker's own lead reviews, so a
 * lead of a parent team sees only the work it asked to see (2026-12-24).
 */
export const REVIEW_BY_SESSION_KEY = 'reviewBySession';

/** What a team's name and description may hold when the owner edits them (`/teams/:id/profile`). */
export const TEAM_PROFILE_CONSTANTS = { MAX_NAME: 60, MAX_DESCRIPTION: 2000 } as const;

/**
 * Every message carries its destination (message-routing audit 2026-10-18):
 * the route token, the work-item field a delegation stamps, and the
 * placeholder conversation of agent status reports that name none.
 */
export const MESSAGE_ROUTE_CONSTANTS = {
	/** Opening of the route token in a delivered text (`{route: work-item <id>}`) */
	TOKEN_OPEN: '{route: ',
	/** WorkItem metadata key: the route of the input the delegator was answering when it delegated */
	PARENT_ROUTE_METADATA_KEY: 'parentRoute',
	/** Hops followed from a delegated item to the route its delegator answers */
	MAX_ROUTE_HOPS: 4,
	/**
	 * Conversation id of an agent status report that names no conversation:
	 * it is internal, never "the globally current conversation".
	 */
	AGENT_STATUS_CONVERSATION_ID: 'system:agent-status',
} as const;

/**
 * Constants for proactive system resource monitoring and alerting.
 * Used by SystemResourceAlertService to poll metrics, check thresholds,
 * and send user-facing notifications before resources are exhausted.
 */
export const SYSTEM_RESOURCE_ALERT_CONSTANTS = {
	/** Polling interval for resource checks (ms) */
	POLL_INTERVAL: 60000, // 1 minute
	/** Cooldown between repeated alerts for the same metric (ms) */
	ALERT_COOLDOWN: 600000, // 10 minutes
	/**
	 * Alert keys that also go to the owner over Slack (#991): critical disk
	 * and memory, and idle agents auto-stopped under memory pressure.
	 */
	OWNER_NOTICE_KEYS: ['disk_critical', 'memory_critical', 'agents_auto_stopped'] as readonly string[],
	/** Owner Slack notice for the same alert key at most this often (6 hours). */
	OWNER_NOTICE_COOLDOWN: 6 * 60 * 60 * 1000,
	/** State file under CREWLY_HOME remembering when the owner was last told, per alert key. */
	OWNER_NOTICE_STATE_FILENAME: 'system-alert-owner-notices.json',
	/** Thresholds for triggering alerts */
	THRESHOLDS: {
		DISK_WARNING: 85,     // 85% used
		DISK_CRITICAL: 95,    // 95% used
		MEMORY_WARNING: 85,   // 85% used
		MEMORY_CRITICAL: 95,  // 95% used
		CPU_WARNING: 80,      // load avg 80% of cores
		CPU_CRITICAL: 95,     // load avg 95% of cores
	},
} as const;

/**
 * Shared Slack API limits used by both image and file upload services.
 */
export const SLACK_API_LIMITS = {
	/**
	 * Maximum file size for Slack transfers in either direction (default 1 GB,
	 * which is what Slack itself allows). Files are streamed to/from disk, never
	 * buffered. Override with CREWLY_SLACK_MAX_FILE_BYTES.
	 */
	MAX_FILE_SIZE: ((): number => {
		const fromEnv = Number(process.env.CREWLY_SLACK_MAX_FILE_BYTES);
		return Number.isFinite(fromEnv) && fromEnv > 0 ? Math.floor(fromEnv) : 1024 * 1024 * 1024;
	})(),
	/** Maximum number of retry attempts for Slack API 429 responses */
	UPLOAD_MAX_RETRIES: 3,
	/** Default backoff delay (ms) when no Retry-After header is present */
	UPLOAD_DEFAULT_BACKOFF_MS: 5000,
} as const;

/**
 * Constants for Slack image download and temporary storage.
 * Used by SlackImageService to validate, download, and manage
 * images sent by users in Slack messages.
 */
export const SLACK_IMAGE_CONSTANTS = {
	/** Temp directory for downloaded images (relative to ~/.crewly/) */
	TEMP_DIR: 'tmp/slack-images',
	/** Maximum allowed file size for image downloads (20 MB — images go to an LLM as vision input) */
	MAX_FILE_SIZE: 20 * 1024 * 1024,
	/** Supported image MIME types for download (SVG excluded — not accepted by LLM vision APIs) */
	SUPPORTED_MIMES: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const,
	/**
	 * Expected Content-Type prefixes for valid image responses from Slack.
	 * Used to detect when Slack returns an HTML error page instead of an image.
	 */
	VALID_RESPONSE_CONTENT_TYPES: ['image/'] as const,
	/**
	 * Magic byte signatures for supported image formats.
	 * Used to verify that a downloaded file is actually an image
	 * (Slack can return 200 OK with an HTML body when auth fails).
	 */
	IMAGE_MAGIC_BYTES: {
		PNG: [0x89, 0x50, 0x4E, 0x47],      // \x89PNG
		JPEG: [0xFF, 0xD8, 0xFF],             // JPEG SOI marker
		GIF87: [0x47, 0x49, 0x46, 0x38, 0x37], // GIF87a
		GIF89: [0x47, 0x49, 0x46, 0x38, 0x39], // GIF89a
		WEBP_RIFF: [0x52, 0x49, 0x46, 0x46],  // RIFF (WebP container)
	} as const,
	/** Interval for cleaning up expired temp files (1 hour) */
	CLEANUP_INTERVAL: 60 * 60 * 1000,
	/**
	 * Maximum age for downloaded pictures before cleanup (30 days, like files
	 * posted in Slack). The portal shows them in the conversation from here, so
	 * at one day yesterday's pictures could not be opened.
	 */
	FILE_TTL: 30 * 24 * 60 * 60 * 1000,
	/** A picture this new is never removed to get under MAX_TEMP_DIR_SIZE (24 hours: an agent may still be about to read it) */
	SIZE_CAP_MIN_AGE: 24 * 60 * 60 * 1000,
	/** Maximum concurrent image downloads per message */
	MAX_CONCURRENT_DOWNLOADS: 3,
	/** Cap on the pictures kept (500 MB): cleanup removes the oldest first until they fit */
	MAX_TEMP_DIR_SIZE: 500 * 1024 * 1024,
	/** Maximum redirect hops to follow during file download */
	MAX_DOWNLOAD_REDIRECTS: 5,
	/** Maximum number of retry attempts for Slack API 429 responses */
	UPLOAD_MAX_RETRIES: SLACK_API_LIMITS.UPLOAD_MAX_RETRIES,
	/** Default backoff delay (ms) when no Retry-After header is present */
	UPLOAD_DEFAULT_BACKOFF_MS: SLACK_API_LIMITS.UPLOAD_DEFAULT_BACKOFF_MS,
} as const;

/**
 * Constants for generic file uploads to Slack channels.
 * Used by the upload-file endpoint and send-pdf-to-slack skill
 * to validate and upload arbitrary file types (PDF, images, docs, etc.).
 */
export const SLACK_FILE_UPLOAD_CONSTANTS = {
	/** Temp directory for generated PDFs (relative to ~/.crewly/) */
	TEMP_DIR: 'tmp/slack-pdfs',
	/** Maximum allowed file size for uploads (streamed; see SLACK_API_LIMITS.MAX_FILE_SIZE) */
	MAX_FILE_SIZE: SLACK_API_LIMITS.MAX_FILE_SIZE,
	/** File extensions accepted for upload */
	SUPPORTED_EXTENSIONS: [
		'.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
		'.txt', '.csv', '.doc', '.docx', '.xls', '.xlsx',
		'.mp4', '.mov', '.avi', '.mkv', '.mp3', '.wav', '.zip',
	] as const,
	/** Maximum number of retry attempts for Slack API 429 responses */
	UPLOAD_MAX_RETRIES: SLACK_API_LIMITS.UPLOAD_MAX_RETRIES,
	/** Waits before each try of posting a privately uploaded image under an agent's name (the file needs a moment) */
	PERSONA_IMAGE_WAITS_MS: [1_500, 3_000, 6_000] as readonly number[],
	/** Default backoff delay (ms) when no Retry-After header is present */
	UPLOAD_DEFAULT_BACKOFF_MS: SLACK_API_LIMITS.UPLOAD_DEFAULT_BACKOFF_MS,
} as const;

/**
 * Constants for downloading non-image file attachments from Slack messages.
 * Used by SlackOrchestratorBridge to download generic files (PDFs, docs, etc.)
 * sent by users so agents can access them via file-reading tools.
 */
/**
 * Message prefix `@slack/web-api` puts on every Slack platform error
 * (`platformErrorFromResult`), e.g. "An API error occurred: invalid_auth".
 * Used to recognise a rejection that came out of the Slack SDK rather than
 * from Crewly's own code.
 */
export const SLACK_PLATFORM_ERROR_PREFIX = 'An API error occurred:';

/**
 * Substrings of unhandled-rejection messages that the backend logs but
 * does NOT shut down for. Each entry is a rejection a third-party
 * integration library can raise on its own promise chain (no app frame
 * to catch it) and which must never take the whole process down.
 *
 * Anything not matched here still triggers the graceful shutdown, so a
 * genuinely unknown rejection is not silently swallowed.
 */
export const NON_FATAL_UNHANDLED_REJECTION_PATTERNS = [
	/** finity state machine inside @slack/socket-mode */
	'Unhandled event',
	/** transient network errors */
	'socket hang up',
	/** connection reset by peer */
	'ECONNRESET',
	/** any Slack platform error (invalid_auth, token_revoked, …) — Slack goes degraded, not the backend */
	SLACK_PLATFORM_ERROR_PREFIX,
] as const;

/** `name` of the error an AbortController raises when a request is cancelled */
export const ABORT_ERROR_NAME = 'AbortError';

/** Node's `code` on the same abort error (`node:stream`, `node:events`, …) */
export const ABORT_ERROR_CODE = 'ABORT_ERR';

/**
 * Slack Socket Mode reconnection constants.
 * Controls automatic reconnection when network drops cause the WebSocket
 * to die and Bolt's built-in reconnect fails to recover.
 */
/**
 * Outbound reachability health (#753). Posts failing because the connected
 * bot cannot see the channel usually mean the wrong Slack app is connected
 * (self-hosted vs Crewly Cloud are different bot users), which leaves the
 * socket healthy while every reply is lost.
 */
export const SLACK_DELIVERY_HEALTH_CONSTANTS = {
	/** Slack error codes meaning "this bot cannot see that channel" */
	UNREACHABLE_ERROR_CODES: ['channel_not_found', 'not_in_channel'] as readonly string[],
	/** Consecutive unreachable posts (with no success in between) before status reports degraded */
	FAILURES_BEFORE_DEGRADED: 3,
	/** Distinct failing channel ids kept for the status payload */
	MAX_TRACKED_CHANNELS: 5,
} as const;

export const SLACK_RECONNECT_CONSTANTS = {
	/** Initial delay before first reconnection attempt (ms) */
	INITIAL_DELAY_MS: 2_000,
	/** Maximum delay between reconnection attempts (ms) */
	MAX_DELAY_MS: 60_000,
	/** Backoff multiplier applied after each failed attempt */
	BACKOFF_MULTIPLIER: 2,
	/** Maximum number of consecutive reconnection attempts before giving up (0 = unlimited) */
	MAX_ATTEMPTS: 50,
	/** Grace period after a disconnect before starting reconnection (ms).
	 *  Gives Bolt's built-in reconnect a chance to recover first. */
	GRACE_PERIOD_MS: 10_000,
	/** Interval for periodic connection health checks (ms) */
	HEALTH_CHECK_INTERVAL_MS: 30_000,
	/** Timeout for the auth.test API ping during health checks (ms) */
	PING_TIMEOUT_MS: 10_000,
	/** Number of consecutive ping failures before forcing a reconnect */
	PING_FAILURES_BEFORE_RECONNECT: 2,
} as const;

/**
 * Fetching a Slack file by link or id (`slack-file get`, and files linked
 * in an inbound message). Local bot tokens first, then Crewly Cloud, which
 * holds every bot of the account (`POST /api/cloud/slack/files/fetch`).
 */
export const SLACK_FILE_FETCH_CONSTANTS = {
	/** Largest file fetched (bytes) — same cap as Cloud */
	MAX_BYTES: 25 * 1024 * 1024,
	/** Cloud endpoint, appended to the cloud URL */
	CLOUD_FETCH_PATH: '/api/cloud/slack/files/fetch',
	/** Header carrying the file metadata on Cloud's raw answer (base64url JSON) */
	CLOUD_META_HEADER: 'x-crewly-slack-file',
	/** Local bot tokens tried at most */
	MAX_LOCAL_CANDIDATES: 12,
	/** Slack API / Cloud call timeout (ms) */
	API_TIMEOUT_MS: 15_000,
	/** Download timeout (ms) */
	DOWNLOAD_TIMEOUT_MS: 60_000,
	/** Redirect hops followed on a download */
	MAX_REDIRECTS: 5,
	/** Linked files auto-fetched per inbound message */
	MAX_LINKED_PER_MESSAGE: 3,
	/** Linked files larger than this are not auto-fetched (the agent can still run `slack-file get`) */
	MAX_LINKED_BYTES: 5 * 1024 * 1024,
	/** Lines of a text file shown inline by the skill */
	PREVIEW_LINES: 20,
	/** Characters of a text file shown inline by the skill */
	PREVIEW_CHARS: 2000,
} as const;

export const SLACK_FILE_DOWNLOAD_CONSTANTS = {
	/** Temp directory for downloaded files (relative to ~/.crewly/) */
	TEMP_DIR: 'tmp/slack-files',
	/** Maximum allowed file size for downloads (streamed to disk; see SLACK_API_LIMITS.MAX_FILE_SIZE) */
	MAX_FILE_SIZE: SLACK_API_LIMITS.MAX_FILE_SIZE,
	/** Maximum concurrent file downloads per message */
	MAX_CONCURRENT_DOWNLOADS: 3,
	/**
	 * Free space a download must leave behind (2 GB). Deliberately far below
	 * the janitor's LOW_DISK_BYTES (15 GB): that mark starts cleanup and warns
	 * the owner, it is not a reason to drop a 9 MB file. A 77 GB server sat at
	 * 11 GB free and refused every Slack attachment (2026-11-05).
	 */
	MIN_FREE_AFTER_DOWNLOAD_BYTES: 2 * 1024 ** 3,
	/** Maximum redirect hops to follow during file download */
	MAX_DOWNLOAD_REDIRECTS: 5,
	/** Timeout for individual file download requests (ms) */
	DOWNLOAD_TIMEOUT_MS: 60_000,
	/** Maximum extracted text length included inline in messages (characters) */
	MAX_EXTRACTED_TEXT_LENGTH: 8000,
	/** MIME types eligible for text extraction */
	EXTRACTABLE_MIMES: ['application/pdf'] as readonly string[],
} as const;

/**
 * One responder per owner message in Slack rooms
 * (specs/2026-10-03-one-responder-per-message.md).
 */
export const ROOM_RESPONDER_CONSTANTS = {
	/** Longest the router waits for the decision path's outcome on a card-thread reply */
	DECISION_WAIT_MS: 8_000,
	/** Longest the router waits for the Slack thread read before choosing a thread owner */
	THREAD_CONTEXT_WAIT_MS: 3_000,
	/** Distinct Slack messages whose decision outcome is remembered (memo for the shared run) */
	DECISION_MEMO_MAX: 200,
	/** Thread rows the reply gate reads (newest) */
	GATE_THREAD_SCAN: 200,
	/**
	 * An agent post into a room thread where the owner last wrote longer ago
	 * than this (ms) is refused: the owner reads it with no context. It goes
	 * in a new thread that says what it follows up on (2026-10-19: Ella's
	 * week-3 Reddit summary landed in a 3-week-old, 80-message thread).
	 */
	STALE_OWNER_THREAD_MS: 3 * 24 * 60 * 60 * 1000,
	/** Characters of the existing answer shown when a reply is held */
	GATE_EXCERPT_CHARS: 300,
	/** Pause before the one retry of a Slack thread read that failed */
	THREAD_READ_RETRY_BACKOFF_MS: 400,
	/** Longest the one retry waits in all, a Slack rate limit's retry-after included */
	THREAD_READ_RETRY_MAX_WAIT_MS: 2_000,
	/**
	 * Longest the 90 s fallback waits for each of its (two) Slack thread
	 * reads. Nobody is waiting on it, so it gets more than the router's 3 s:
	 * a busy backend regularly took longer, and every miss became a "nobody
	 * was awake" note although agents were (2026-10-05, #book-publish).
	 */
	FALLBACK_THREAD_READ_WAIT_MS: 8_000,
	/**
	 * A note-only watch (a machine that is not the room's watcher but cannot be
	 * sure the watcher is live, or cannot tell who it is) waits this long, then
	 * only tells the owner — it never hands the message to anyone.
	 */
	NOTE_ONLY_WATCH_MS: 120 * 1000,
	/**
	 * With colleagues on other machines in the room, this machine's chat log
	 * is trusted to name a thread's last speaker only when its latest agent
	 * turn there is this recent (Cloud never forwards other machines' bot
	 * posts, so an older log may have missed them).
	 */
	LOCAL_LOG_FRESH_MS: 10 * 60 * 1000,
	/** Huddle-row metadata: the responders the harness chose for an owner message (the reply gate reads it) */
	CHOSEN_RESPONDERS_METADATA_KEY: 'roomResponders',
} as const;

/** The context-only queue: room messages an agent hears on its next turn instead of now. */
export const ROOM_CONTEXT_CONSTANTS = {
	/** Entries kept per (agent, room); oldest dropped first */
	MAX_ENTRIES: 6,
	/** Characters kept of each message */
	PER_ENTRY_CHARS: 300,
	/** Entries older than this are dropped unread */
	TTL_MS: 6 * 60 * 60 * 1000,
	/** (agent, room) queues kept at most */
	MAX_QUEUES: 500,
} as const;

/**
 * Message source identifiers for the queue processor.
 * Determines delivery strategy (timeouts, retry behavior).
 */
/**
 * What makes a `sender_type='user'` chat-v2 row count as the OWNER speaking
 * (commitment-approval gate, issues #730 / 2026-06-02 incident).
 *
 * Every surface that carries the owner's words to the orchestrator records
 * them as a `user` turn (Chat UI, legacy chat, Slack DM/thread/team channel,
 * WhatsApp, Telegram, Google Chat, portal/mobile relay). A few paths also
 * store text an AGENT wrote as a `user` turn, so it reaches colleagues the way
 * a human's message does; those rows carry one of the markers below and are
 * never owner evidence.
 */
/**
 * An agent's post in a shared Slack room whose thread has agents on ANOTHER
 * machine (CREW-860). Cloud drops a cross-machine post that @-names nobody (loop
 * guard, by design), so the harness either adds the @names of the other-machine
 * agents already in that thread, or tells the author nobody there got it.
 */
export const CROSS_MACHINE_MENTION_CONSTANTS = {
	/** Kill switch: set this env var to the OFF value to stop adding @names (the author is told instead) */
	AUTO_ADD_ENV: 'CREWLY_CROSS_MACHINE_AUTO_MENTION',
	AUTO_ADD_OFF_VALUE: 'off',
	/**
	 * Agent turns in a row (no human between) after which no @name is added: the
	 * hand-off is left to the author, well below Cloud's turn cap, so a thread of
	 * agents cannot keep itself alive through this feature.
	 */
	MAX_CONSECUTIVE_AGENT_TURNS: 4,
	/** Most threads messages read to find who is in the thread */
	THREAD_READ_LIMIT: 200,
} as const;

export const OWNER_EVIDENCE_METADATA = {
	/** Local agent session that authored the row (agent-session API caller, cross-machine Slack post). */
	AUTHOR_AGENT_SESSION: 'authorAgentSession',
	/** Colleague agent on another machine whose Slack post was recorded here (slack-team-channel). */
	REMOTE_AGENT_SESSION: 'remoteAgentSession',
	/** `metadata.source` values that only agent replies carry — never an owner turn. */
	AGENT_REPLY_SOURCES: ['pty-runtime', 'in-process-runtime', 'reply-tool'],
	/**
	 * Set on a `user` row only when its channel proved the sender is the owner.
	 * The store writes it from the `ownerVerified` argument and removes it from
	 * any metadata a caller passes in.
	 */
	OWNER_VERIFIED: 'ownerVerified',
} as const;

/**
 * On an owner's reply in a thread that is shown in the channel too, as
 * Slack's "Also send to channel".
 */
export const ALSO_IN_CHANNEL_METADATA_KEY = 'alsoInChannel';

export const MESSAGE_SOURCES = {
	SLACK: 'slack',
	WHATSAPP: 'whatsapp',
	WEB_CHAT: 'web_chat',
	SYSTEM_EVENT: 'system_event',
	GOOGLE_CHAT: 'google_chat',
	TELEGRAM: 'telegram',
	CROSS_MACHINE: 'cross-machine',
	REMOTE: 'remote',
} as const;

/**
 * Constants for Google Chat Pub/Sub integration.
 * Used by GoogleChatMessengerAdapter for pulling messages from a Pub/Sub subscription
 * and replying via the Chat API.
 */
export const GOOGLE_CHAT_PUBSUB_CONSTANTS = {
	/** Env var: comma-separated Google Chat account ids (`users/<id>`) that are the owner */
	OWNER_IDS_ENV: 'CREWLY_GCHAT_OWNER_IDS',
	/** Interval between Pub/Sub pull requests (ms) */
	PULL_INTERVAL_MS: 5_000,
	/** Maximum messages to pull per request */
	MAX_MESSAGES_PER_PULL: 10,
	/** OAuth2 scope for Pub/Sub API access */
	PUBSUB_SCOPE: 'https://www.googleapis.com/auth/pubsub',
	/** OAuth2 scope for Google Chat API access */
	CHAT_SCOPE: 'https://www.googleapis.com/auth/chat.bot',
	/** Pub/Sub REST API base URL */
	PUBSUB_API_BASE: 'https://pubsub.googleapis.com/v1',
	/** Google Chat REST API base URL */
	CHAT_API_BASE: 'https://chat.googleapis.com/v1',
	/** Timeout for Pub/Sub API calls (ms) */
	FETCH_TIMEOUT_MS: 15_000,
	/** Max consecutive pull failures before pausing */
	MAX_CONSECUTIVE_FAILURES: 5,
	/** Maximum message length for the Google Chat API (characters) */
	MAX_MESSAGE_LENGTH: 4096,
} as const;

/**
 * Constants for Telegram Bot API integration.
 * Used by TelegramService for polling incoming messages and sending replies.
 */
export const TELEGRAM_CONSTANTS = {
	/** Interval between getUpdates polling requests (ms) */
	POLL_INTERVAL_MS: 3_000,
	/** Timeout for long-polling requests (seconds, sent to Telegram API) */
	LONG_POLL_TIMEOUT_S: 30,
	/** Timeout for fetch requests (ms) */
	FETCH_TIMEOUT_MS: 35_000,
	/** Telegram Bot API base URL */
	API_BASE: 'https://api.telegram.org/bot',
	/** Maximum message length for Telegram API (characters) */
	MAX_MESSAGE_LENGTH: 4096,
	/** Max consecutive poll failures before pausing */
	MAX_CONSECUTIVE_FAILURES: 5,
	/** Credentials file name */
	CREDENTIALS_FILE: 'telegram-credentials.json',
	/** Chat routing prefix for incoming Telegram messages */
	CHAT_PREFIX: 'TELEGRAM',
} as const;

// Re-export marketplace constants from shared config
export const MARKETPLACE_CONSTANTS = CONFIG_MARKETPLACE_CONSTANTS;
export const CREWLY_PLUGIN_CONSTANTS = CONFIG_CREWLY_PLUGIN_CONSTANTS;
export const TEMPLATE_MARKETPLACE_CONSTANTS = CONFIG_TEMPLATE_MARKETPLACE_CONSTANTS;

/** Typed message source value */
export type MessageSource = (typeof MESSAGE_SOURCES)[keyof typeof MESSAGE_SOURCES];

/**
 * Constants for WhatsApp integration via Baileys.
 * Used by WhatsAppService, WhatsAppOrchestratorBridge, and WhatsApp controller
 * for connection management and message handling.
 */
export const WHATSAPP_CONSTANTS = {
	/** Directory name for auth state persistence (under ~/.crewly/) */
	AUTH_DIR: 'whatsapp-auth',
	/** Maximum text message length (WhatsApp limit) */
	MAX_MESSAGE_LENGTH: 4000,
	/** Maximum file size for sending documents (5 MB) */
	MAX_FILE_SIZE: 5 * 1024 * 1024,
	/** Delay between reconnection attempts (ms) */
	RECONNECT_INTERVAL_MS: 5000,
	/** Timeout for QR code scanning before expiry (ms) */
	QR_TIMEOUT_MS: 60000,
	/** Maximum response length from orchestrator before truncation */
	MAX_RESPONSE_LENGTH: 3000,
	/** Buffer added to message queue timeout for response timeout (ms) */
	RESPONSE_TIMEOUT_BUFFER_MS: 5000,
	/** Regex pattern for WhatsApp JID suffix */
	JID_SUFFIX_PATTERN: /@s\.whatsapp\.net$/,
	/** Regex pattern for phone number + prefix */
	PHONE_PREFIX_PATTERN: /^\+/,
	/** Fallback timeout when MESSAGE_QUEUE_CONSTANTS is unavailable (ms) */
	DEFAULT_FALLBACK_TIMEOUT_MS: 120000,
	/**
	 * Connection modes. `assistant` routes every incoming message to the
	 * orchestrator and auto-replies (the original bridge). `inbox` reads the
	 * owner's personal account, stores it locally and never sends anything
	 * without the owner's explicit confirmation.
	 */
	MODES: {
		ASSISTANT: 'assistant',
		INBOX: 'inbox',
	},
	/** Mode used by `POST /api/whatsapp/connect` when the body names none (owner decision) */
	DEFAULT_CONNECT_MODE: 'inbox',
	/**
	 * Mode for the legacy `WHATSAPP_ENABLED=true` env path when neither
	 * `WHATSAPP_MODE` nor a persisted connection names one — that path has
	 * always meant the orchestrator assistant.
	 */
	LEGACY_ENV_MODE: 'assistant',
	/** Data directory under the Crewly home (`~/.crewly/whatsapp/`) */
	DATA_DIR: 'whatsapp',
	/** SQLite file holding the inbox (chats, messages, drafts) */
	INBOX_DB_FILE: 'inbox.db',
	/** Persisted connection config (mode, allowed contacts, auto-connect) */
	CONNECTION_CONFIG_FILE: 'connection.json',
	/** Group chat JID suffix */
	GROUP_JID_SUFFIX: '@g.us',
	/** Phone-number user JID suffix */
	USER_JID_SUFFIX: '@s.whatsapp.net',
	/** Linked-identity (LID) JID suffix used by newer WhatsApp addressing */
	LID_JID_SUFFIX: '@lid',
	/** Pseudo-chat carrying status/stories — never part of the inbox */
	STATUS_BROADCAST_JID: 'status@broadcast',
	/** Baileys `messages.upsert` types: live (`notify`) and own/backfilled (`append`) */
	UPSERT_TYPES: {
		NOTIFY: 'notify',
		APPEND: 'append',
	},
	/** Baileys `HistorySync.HistorySyncType.FULL` — the whole account history, skipped in inbox mode */
	HISTORY_SYNC_TYPE_FULL: 2,
	/** History-sync messages older than this are not stored (inbox seeds recent history only) */
	HISTORY_SYNC_MAX_AGE_MS: 90 * 24 * 60 * 60 * 1000,
	/** Stored message kinds */
	MESSAGE_KINDS: {
		TEXT: 'text',
		IMAGE: 'image',
		DOCUMENT: 'document',
		AUDIO: 'audio',
		VIDEO: 'video',
		STICKER: 'sticker',
		OTHER: 'other',
	},
	/** Chat-name provenance, higher wins: pushName < chat/group subject < address-book name */
	NAME_RANKS: {
		NONE: 0,
		PUSH_NAME: 1,
		CHAT: 2,
		CONTACT: 3,
	},
	/** Row caps for the read API: default and hard maximum per endpoint */
	LIMITS: {
		INBOX_DEFAULT: 20,
		INBOX_MAX: 200,
		CHATS_DEFAULT: 50,
		CHATS_MAX: 500,
		MESSAGES_DEFAULT: 50,
		MESSAGES_MAX: 500,
		SEARCH_DEFAULT: 20,
		SEARCH_MAX: 200,
		DRAFTS_DEFAULT: 100,
		DRAFTS_MAX: 500,
	},
	/** Prefix of the short human draft code (`W12`) */
	DRAFT_CODE_PREFIX: 'W',
	/** Draft lifecycle. `sending` is the claim held while the socket call is in flight */
	DRAFT_STATUSES: {
		PENDING: 'pending',
		SENDING: 'sending',
		SENT: 'sent',
		DISCARDED: 'discarded',
	},
	/**
	 * How long after a draft is written an agent may send it on the strength of
	 * the owner's 「发 W12」 chat message. After this the owner must send it from
	 * the dashboard, or the agent drafts again.
	 */
	DRAFT_CONFIRM_WINDOW_MS: 30 * 60 * 1000,
	/**
	 * Owner confirmation message: 「发 W12」 / 「发送 12」 / "send #W12" / 「确认发送 W12」.
	 * Group 2 is the draft code (with or without the W).
	 */
	DRAFT_CONFIRM_PATTERN: /^(发|发送|send|确认发送?)\s*#?(W?\d+)\s*$/i,
	/** Owner messages scanned for a confirmation (newest first) */
	OWNER_CONFIRM_SCAN_LIMIT: 200,
	/** Error codes returned by the inbox API */
	ERROR_CODES: {
		NEEDS_OWNER_CONFIRMATION: 'needs_owner_confirmation',
		AGENT_SEND_FORBIDDEN: 'agent_send_forbidden_in_inbox_mode',
		DRAFT_NOT_FOUND: 'draft_not_found',
		DRAFT_NOT_PENDING: 'draft_not_pending',
		CHAT_NOT_FOUND: 'chat_not_found',
		NOT_CONNECTED: 'not_connected',
		SEND_FAILED: 'send_failed',
		INVALID_MODE: 'invalid_mode',
		INVALID_INPUT: 'invalid_input',
	},
} as const;

/** WhatsApp connection mode (see {@link WHATSAPP_CONSTANTS.MODES}) */
export type WhatsAppMode = (typeof WHATSAPP_CONSTANTS.MODES)[keyof typeof WHATSAPP_CONSTANTS.MODES];

/** Google OAuth endpoint URLs and default scopes. */
export const GOOGLE_OAUTH_CONSTANTS = {
	AUTH_BASE_URL: 'https://accounts.google.com/o/oauth2/v2/auth',
	TOKEN_ENDPOINT: 'https://oauth2.googleapis.com/token',
	USERINFO_ENDPOINT: 'https://www.googleapis.com/oauth2/v2/userinfo',
	/**
	 * Default OAuth scopes requested by the standalone /api/oauth/google flow.
	 *
	 * `gmail.modify` is a Google-side functional superset that covers
	 * `gmail.readonly`, `gmail.send`, and label/state mutations. Declaring
	 * the single most-capable Gmail scope here means new credentials issued
	 * via this flow can drive all 9 actions of the agent `gmail` skill on
	 * one OAuth grant — no re-auth required when an agent moves from
	 * read-only to send to label management.
	 */
	DEFAULT_SCOPES: [
		'openid',
		'email',
		'https://www.googleapis.com/auth/gmail.modify',
	],
	/** Google Workspace scopes for agent-driven operations (Phase 1). */
	WORKSPACE_SCOPES: [
		'https://www.googleapis.com/auth/gmail.readonly',
		'https://www.googleapis.com/auth/gmail.send',
		'https://www.googleapis.com/auth/gmail.compose',
		'https://www.googleapis.com/auth/drive.file',
		'https://www.googleapis.com/auth/calendar.events',
		'https://www.googleapis.com/auth/documents',
	],
} as const;

/**
 * Google Workspace (Gmail + Calendar) via Crewly Cloud.
 *
 * Cloud holds the OAuth grant (`/api/cloud/google/workspace/*`); the OSS
 * instance fetches a short-lived access token from Cloud and talks to
 * Google directly so mail content never passes through Cloud.
 */
/**
 * Google products a Crewly install connects independently.
 *
 * Consent is per product so a user who wants Calendar is not asked for their
 * whole mailbox, and so an install that never touches mail or files stays out
 * of Google's *restricted* scope tier (which requires a CASA security
 * assessment to verify). `drive` covers Docs, Sheets and Slides — those APIs
 * read through `drive.readonly` and write through `drive.file`.
 */
export const GOOGLE_PRODUCTS = ['gmail', 'calendar', 'drive'] as const;

/** One of {@link GOOGLE_PRODUCTS}. */
export type GoogleProduct = (typeof GOOGLE_PRODUCTS)[number];

export const GOOGLE_WORKSPACE_CONSTANTS = {
	/** Connector id on Connections and in the activity log */
	CONNECTOR_ID: 'google-workspace',
	/** Cloud API prefix for the Workspace grant (appended to the cloud URL) */
	CLOUD_PATH: '/api/cloud/google/workspace',
	/** Cloud sub-paths under CLOUD_PATH */
	CLOUD_ENDPOINTS: {
		/** GET → { connected, connections[], email, scopes, grantedAt } */
		STATUS: '/status',
		/** GET ?email=&product= → { accessToken, expiresAt, scopes, email, products } */
		TOKEN: '/token',
		/** GET ?token=&returnUrl=&products=&loginHint=&authorizedBy= → 302 to Google consent */
		START: '/start',
		/** POST { email, authorizedBy?, sharing? } → { authorizedBy, sharing } — who owns a grant and who it is shared with (issue #968) */
		SHARING: '/sharing',
		/**
		 * POST { products, slackUserId, slackChannelId, slackThreadTs } →
		 * `{ url, expiresAt }`.
		 *
		 * The URL behind a Slack card's button. Unlike {@link START} it
		 * carries a single-use ticket rather than the Cloud session token,
		 * because a message in a channel must not contain a credential.
		 */
		CONNECT_TICKET: '/connect-ticket',
		/** POST { email } → { updated }; choose the account used when none is named */
		DEFAULT: '/default',
		/** DELETE CLOUD_PATH itself, optional ?email= → { removed } */
		DISCONNECT: '',
	},
	/** Re-fetch the access token this long before Cloud's `expiresAt` (ms) */
	TOKEN_REFRESH_MARGIN_MS: 60_000,
	/** HTTP timeout for Cloud and Google calls (ms) */
	REQUEST_TIMEOUT_MS: 15_000,
	/** Gmail REST base for the signed-in user */
	GMAIL_API_BASE: 'https://gmail.googleapis.com/gmail/v1/users/me',
	/** Calendar REST base */
	CALENDAR_API_BASE: 'https://www.googleapis.com/calendar/v3',
	/** Default / ceiling for Gmail search results per call */
	GMAIL_DEFAULT_MAX_RESULTS: 20,
	GMAIL_MAX_RESULTS_CEILING: 100,
	/** Largest attachment the connector will hand to an agent (25 MB, Gmail's own send limit). */
	GMAIL_ATTACHMENT_MAX_BYTES: 25 * 1024 * 1024,
	/** Default / ceiling for Calendar list results per call */
	CALENDAR_DEFAULT_MAX_RESULTS: 50,
	CALENDAR_MAX_RESULTS_CEILING: 250,
	/** Calendar used when the caller names none */
	DEFAULT_CALENDAR_ID: 'primary',
	/** Drive REST base (metadata / search / export) */
	DRIVE_API_BASE: 'https://www.googleapis.com/drive/v3',
	/** Drive upload base (multipart create) */
	DRIVE_UPLOAD_BASE: 'https://www.googleapis.com/upload/drive/v3',
	/** Docs REST base */
	DOCS_API_BASE: 'https://docs.googleapis.com/v1',
	/** Sheets REST base */
	SHEETS_API_BASE: 'https://sheets.googleapis.com/v4',
	/** Slides REST base */
	SLIDES_API_BASE: 'https://slides.googleapis.com/v1',
	/** Default / ceiling for Drive search results per call */
	DRIVE_DEFAULT_MAX_RESULTS: 20,
	DRIVE_MAX_RESULTS_CEILING: 100,
	/** Largest file body read into memory for `drive read` / `drive upload` (bytes) */
	DRIVE_MAX_CONTENT_BYTES: 10 * 1024 * 1024,
	/** Google-native MIME types and what they export to as text */
	DRIVE_EXPORT_MIME: {
		'application/vnd.google-apps.document': 'text/plain',
		'application/vnd.google-apps.spreadsheet': 'text/csv',
		'application/vnd.google-apps.presentation': 'text/plain',
	} as Record<string, string>,
	/**
	 * Full Drive scope. Needed to reply to, resolve or add comments on a
	 * document Crewly did not create (`comments.create` / `replies.create`
	 * accept only `drive` or `drive.file`). Optional on the Cloud grant.
	 */
	DRIVE_FULL_SCOPE: 'https://www.googleapis.com/auth/drive',
	/**
	 * Gmail compose scope. `drafts.create` / `drafts.send` need it; grants made
	 * before 2026-10-08 carry only `gmail.readonly` + `gmail.send` and answer
	 * drafts with 403 "insufficient authentication scopes". Optional on the
	 * Cloud grant, like {@link DRIVE_FULL_SCOPE}.
	 */
	GMAIL_COMPOSE_SCOPE: 'https://www.googleapis.com/auth/gmail.compose',
	/**
	 * Reconnect cards the harness posts to the owner when a Google call fails
	 * for want of a scope, or because the grant expired / was revoked.
	 */
	REAUTH: {
		/**
		 * A card that went out less than this long ago is not repeated for the
		 * same product + Google account (concurrent failures share one card);
		 * after it, a new failure posts a fresh card unless the owner has
		 * reconnected (ms)
		 */
		CARD_RESEND_AFTER_MS: 10 * 60 * 1000,
		/** First wait between looks at Cloud for the reconnect (ms) */
		POLL_INTERVAL_MS: 30_000,
		/** The wait grows by this factor after each look... */
		POLL_BACKOFF_FACTOR: 1.5,
		/** ...up to this ceiling (ms) */
		POLL_MAX_INTERVAL_MS: 15 * 60 * 1000,
		/** The card link never expires, so keep watching for the reconnect this long (ms) */
		WATCH_MS: 24 * 60 * 60 * 1000,
		/** Give up posting the card after this long, so the skill call is not held (ms) */
		POST_TIMEOUT_MS: 8_000,
	},
	/** Comments fetched per Drive `comments.list` page (Google's max is 100) */
	COMMENTS_PAGE_SIZE: 100,
	/** Pages read per `docs-comment list` before stopping (caps a huge thread) */
	COMMENTS_MAX_PAGES: 5,
	/** Sheets range used when the caller names none */
	SHEETS_DEFAULT_RANGE: 'A1:Z1000',
	/** Cap on rows accepted per Sheets write */
	SHEETS_MAX_ROWS: 5000,
	/** Cap on slides per Slides create */
	SLIDES_MAX_SLIDES: 60,
	/** Dashboard path the Cloud consent flow returns to */
	SETTINGS_RETURN_PATH: '/connections?platform=google-workspace',
	/**
	 * Cloud portal page that starts Google consent. It mints the consent
	 * ticket when the owner opens it, so a link to it never expires and
	 * carries no credential. Query: `products=<csv>&account=<email>&auto=1`.
	 */
	PORTAL_CONNECT_PATH: '/portal/integrations/google',
	/** Metadata headers requested on Gmail search hits */
	GMAIL_SEARCH_HEADERS: ['From', 'To', 'Subject', 'Date'],
	/** How often watched Gmail threads are checked for replies (one history.list per tick); must stay well under the 60 s wake promise */
	GMAIL_WATCH_POLL_MS: 30_000,
	/** A thread watch is dropped this long after its last reply (or creation) so the set cannot grow forever */
	GMAIL_WATCH_EXPIRY_MS: 14 * 24 * 60 * 60 * 1000,
	/** Consecutive "account not connected" ticks before its watches are removed */
	GMAIL_WATCH_DISCONNECT_MISSES: 3,
	/** RFC 2045 line width for base64 message bodies */
	MIME_LINE_WIDTH: 76,
	/** Total size cap for the files attached to one outgoing mail (Gmail's 25 MB limit) */
	GMAIL_OUTGOING_ATTACHMENTS_MAX_BYTES: 25 * 1024 * 1024,
	/** Upload endpoint: the JSON `raw` endpoints refuse messages this large (media up to 35 MB) */
	GMAIL_UPLOAD_BASE: 'https://gmail.googleapis.com/upload/gmail/v1/users/me',
	/** Ceiling on uploading a message with attachments (ms) */
	GMAIL_UPLOAD_TIMEOUT_MS: 120_000,
	/** Files in a Crewly home that hold secrets, refused as attachments on top of the credential guard's list */
	GMAIL_ATTACHMENT_REFUSED_FILES: ['config.env', 'service.env'],
	/** Directories in a Crewly home refused as attachments on top of the credential guard's list */
	GMAIL_ATTACHMENT_REFUSED_DIRS: ['secrets', 'credentials'],
	/** Secret directories under the user's home (SSH, GPG, cloud and git-host CLIs, keychains), refused as attachments */
	GMAIL_ATTACHMENT_REFUSED_USER_DIRS: ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.config/gcloud', '.config/gh', 'Library/Keychains'],
	/** Secret files under the user's home, refused as attachments */
	GMAIL_ATTACHMENT_REFUSED_USER_FILES: ['.docker/config.json'],
	/** System-wide secret directories, refused as attachments */
	GMAIL_ATTACHMENT_REFUSED_SYSTEM_DIRS: ['/Library/Keychains', '/System/Library/Keychains'],
	/** File names that are refused wherever they are */
	GMAIL_ATTACHMENT_REFUSED_NAMES: [
		{ id: 'env-file', pattern: /^\.env(rc)?(\..*)?$|\.env$/i },
		{ id: 'key-file', pattern: /\.(pem|key|p12|pfx|ppk|jks|keystore)$/i },
		{ id: 'ssh-private-key', pattern: /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/i },
		{ id: 'keychain', pattern: /\.keychain(-db)?$/i },
		{ id: 'tool-credentials', pattern: /^(\.netrc|_netrc|\.npmrc|\.pypirc|\.git-credentials)$/i },
	] as ReadonlyArray<{ id: string; pattern: RegExp }>,
	/** Names that are allowed but get a warning line on the Send card */
	GMAIL_ATTACHMENT_WARN_NAME: /secret|credential|passw(or)?d|token|(private|api|ssh|access)[-_. ]?key|service[-_. ]?account|(^|[-_. ])env([-_. ]|$)|id_(rsa|dsa|ecdsa|ed25519)/i,
	/** Content type of an attachment by lower-case extension; anything else is application/octet-stream */
	GMAIL_ATTACHMENT_MIME_TYPES: {
		'.pdf': 'application/pdf',
		'.txt': 'text/plain',
		'.md': 'text/markdown',
		'.csv': 'text/csv',
		'.html': 'text/html',
		'.json': 'application/json',
		'.png': 'image/png',
		'.jpg': 'image/jpeg',
		'.jpeg': 'image/jpeg',
		'.gif': 'image/gif',
		'.webp': 'image/webp',
		'.heic': 'image/heic',
		'.svg': 'image/svg+xml',
		'.doc': 'application/msword',
		'.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
		'.xls': 'application/vnd.ms-excel',
		'.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
		'.ppt': 'application/vnd.ms-powerpoint',
		'.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
		'.zip': 'application/zip',
		'.ics': 'text/calendar',
		'.mp3': 'audio/mpeg',
		'.m4a': 'audio/mp4',
		'.mp4': 'video/mp4',
		'.mov': 'video/quicktime',
	} as Readonly<Record<string, string>>,
	/** Error codes shared between the token service, controller and skills */
	ERROR_CODES: {
		/** Not signed in to Crewly Cloud at all */
		NOT_LOGGED_IN: 'not_logged_in',
		/** Cloud has no Workspace grant for this account (or it was revoked) */
		NOT_CONNECTED: 'not_connected',
		/** Cloud is not configured with a Google client */
		NOT_CONFIGURED: 'not_configured',
		/** Google answered Cloud (or us) with an error */
		GOOGLE_ERROR: 'google_error',
		/** Cloud or Google unreachable */
		NETWORK: 'network',
		/** Caller sent an invalid request */
		VALIDATION: 'validation',
		/** The grant lacks a scope this call needs; the owner must reconnect the product */
		REAUTH_REQUIRED: 'reauth_required',
	},
} as const;

/**
 * Canva Connect on the owner's account — Cloud holds the grant (see
 * services/auth canva.service), this instance talks to api.canva.com.
 * Backs the canva-* skills.
 */
export const CANVA_CONSTANTS = {
	/** Connector id on Connections and in the activity log */
	CONNECTOR_ID: 'canva',
	/** Cloud API prefix for the Canva grant (appended to the cloud URL) */
	CLOUD_PATH: '/api/cloud/canva',
	CLOUD_ENDPOINTS: {
		/** GET → { connected, canvaUserId, displayName, scopes, grantedAt } */
		STATUS: '/status',
		/** GET → { accessToken, expiresAt, scopes, canvaUserId, canvaTeamId?, displayName? } */
		TOKEN: '/token',
		/** GET ?token=&returnUrl= → 302 to Canva consent */
		START: '/start',
		/** DELETE CLOUD_PATH itself → { removed } */
		DISCONNECT: '',
		/** POST { authorizedBy?, sharing? } → { authorizedBy, sharing } — who owns the grant and who it is shared with (issue #968) */
		SHARING: '/sharing',
	},
	/** Canva Connect REST base */
	API_BASE: 'https://api.canva.com/rest/v1',
	TOKEN_REFRESH_MARGIN_MS: 60_000,
	REQUEST_TIMEOUT_MS: 20_000,
	/** Default / ceiling for design listing per call */
	DESIGNS_DEFAULT_LIMIT: 25,
	DESIGNS_LIMIT_CEILING: 100,
	/** Export / upload jobs: poll cadence and ceiling */
	JOB_POLL_INTERVAL_MS: 1500,
	JOB_POLL_TIMEOUT_MS: 120_000,
	/** Largest asset accepted for upload (bytes) */
	ASSET_MAX_BYTES: 50 * 1024 * 1024,
	/** Preset design types Canva accepts for `design_type.type = preset` */
	PRESET_DESIGN_TYPES: ['doc', 'whiteboard', 'presentation'] as readonly string[],
	/** Export formats */
	EXPORT_FORMATS: ['pdf', 'png', 'jpg', 'pptx', 'gif', 'mp4'] as readonly string[],
	/** Dashboard path the Cloud consent flow returns to */
	SETTINGS_RETURN_PATH: '/connections?platform=canva',
	/** Error codes shared between the token service, controller and skills */
	ERROR_CODES: {
		NOT_LOGGED_IN: 'not_logged_in',
		NOT_CONNECTED: 'not_connected',
		NOT_CONFIGURED: 'not_configured',
		CANVA_ERROR: 'canva_error',
		NETWORK: 'network',
		VALIDATION: 'validation',
	},
} as const;

/**
 * Crewly Apps (specs/2026-10-04-crewly-apps-p2.md): agents publish small web
 * apps to apps.crewlyai.com through this instance, and the owner's edits in
 * an app wake the agent that published it.
 */
export const CREWLY_APPS_CONSTANTS = {
	/** Agent API prefix on the Cloud URL (crewly-services apps/SPEC.md §3.1) */
	CLOUD_PATH: '/api/apps/v1',
	/** Public origin apps are served from */
	get APPS_ORIGIN(): string {
		return brandUrl('https://apps.crewlyai.com');
	},
	/** Local registry of apps this instance published, under CREWLY_HOME */
	REGISTRY_DIR: 'apps',
	REGISTRY_FILE: 'registry.json',
	/** Body limit for POST /api/apps/publish (25 MB of files as base64, plus JSON); parsed only after auth */
	PUBLISH_BODY_LIMIT: '36mb',
	PUBLISH_BODY_MAX_BYTES: 36 * 1024 * 1024,
	/** A rejected publish declaring more than this closes the connection instead of draining the upload */
	PUBLISH_CLOSE_ABOVE_BYTES: 64 * 1024,
	/** The publish route, for the dedicated body parser registered before the global one */
	PUBLISH_ROUTE: '/api/apps/publish',
	/** A file upload to an app (POST /api/apps/:appId/files): body cap here; Cloud applies its own, smaller one and its answer is passed through */
	UPLOAD_BODY_LIMIT: '10mb',
	UPLOAD_BODY_MAX_BYTES: 10 * 1024 * 1024,
	/** Cloud request timeout (publish uploads can be large) */
	REQUEST_TIMEOUT_MS: 120_000,
	/** Default entry file of a bundle */
	DEFAULT_ENTRY: 'index.html',
	/** Owner file uploads (request-file): how often the inbox is read, and the error backoff ceiling */
	FILE_REQUEST_POLL_MS: 15_000,
	FILE_REQUEST_MAX_BACKOFF_MS: 5 * 60_000,
	/** One inbox request may take at most this long */
	FILE_REQUEST_TIMEOUT_MS: 20_000,
	/** Change poller cadence and per-app error backoff ceiling */
	POLL_INTERVAL_MS: 30_000,
	POLL_MAX_BACKOFF_MS: 5 * 60_000,
	/** A write the owner made on this computer's own IDE is waited for in the change feed this long (ms). */
	LOCAL_OWNER_WRITE_TTL_MS: 15 * 60_000,
	/** Most such writes remembered at once; the oldest is forgotten. */
	LOCAL_OWNER_WRITES_MAX: 500,
	/** One change-feed request may take at most this long (one slow app never stalls the rest) */
	POLL_REQUEST_TIMEOUT_MS: 20_000,
	/** Apps polled at the same time */
	POLL_CONCURRENCY: 4,
	/** A batch keeps at most this many data changes (the newest); the count still covers all */
	MAX_BATCH_DATA_CHANGES: 200,
	/** A failed wake is retried after RETRY_BASE × 2^(n-1), up to RETRY_MAX */
	WAKE_RETRY_BASE_MS: 60_000,
	WAKE_RETRY_MAX_MS: 15 * 60_000,
	/** After this many failed deliveries the orchestrator hears about it, once per batch */
	WAKE_FAILS_BEFORE_ORC_NOTICE: 3,
	/** Failed this many times (about 2 h with the backoff): the batch is dropped — the comments stay in the app — and the orchestrator is told once more (2026-10-22: 48 retries over 11 h for an agent that no longer existed) */
	WAKE_MAX_FAILURES: 12,
	/**
	 * One delivery may take at most this long (it can wait behind other
	 * deliveries to a busy agent). Past it the attempt counts as failed and the
	 * batch is retried; a late success still settles the batch.
	 */
	WAKE_DELIVER_TIMEOUT_MS: 5 * 60_000,
	/** A batch older than this that has not reached its agent is logged and the orchestrator told (once) */
	WAKE_STUCK_NOTICE_MS: 15 * 60_000,
	/** A new batch for an agent whose previous one is still being delivered waits this long, then checks again */
	WAKE_INFLIGHT_RECHECK_MS: 30_000,
	/** One app's poll (every page plus the cursor write) may take at most this long */
	POLL_APP_DEADLINE_MS: 2 * 60_000,
	/** A poll pass that has not finished after this long is abandoned and a fresh one starts */
	POLL_PASS_STALL_MS: 5 * 60_000,
	/** Delivered seqs above the cursor kept for de-duplication after a restart */
	MAX_DELIVERED_SEQS: 2000,
	/** Pages of changes read per app per tick (P1 page = 200 changes) */
	POLL_MAX_PAGES: 10,
	/** P1's changes page size: a full page means more may follow */
	CHANGES_PAGE: 200,
	/** First wake-worthy change opens a window; everything in it is one message */
	BATCH_WINDOW_MS: 90_000,
	/** No second wake for the same (app, agent) within this time after one */
	COOLDOWN_MS: 5 * 60_000,
	/** Untrusted app text: per message character cap and messages per wake */
	MAX_EVENT_CHARS: 500,
	MAX_EVENTS_PER_WAKE: 10,
	/** Data changes listed one by one in a wake before "… and N more" */
	MAX_DATA_CHANGES_LISTED: 15,
	/**
	 * Signed open-links (specs/2026-10-04-crewly-apps-p3.md §1): Cloud mints
	 * `https://apps.crewlyai.com/<appId>?k=<token>`; the token is never shown
	 * to an agent or written to a log.
	 */
	OPEN_LINK: {
		/** Lifetime Cloud gives a link when none is asked for */
		DEFAULT_TTL_DAYS: 7,
		MIN_TTL_DAYS: 1,
		MAX_TTL_DAYS: 30,
		/** The query parameter that carries the token */
		TOKEN_PARAM: 'k',
		/** Shape of a link id (management calls) */
		LINK_ID_PATTERN: /^[A-Za-z0-9_-]{1,64}$/,
		/** What replaces a token in anything an agent or a log sees */
		REDACTED: '[redacted]',
	},
	/**
	 * App thumbnails: a headless-Chrome screenshot of the published app,
	 * uploaded to Cloud for the portal's Apps list.
	 */
	THUMBNAIL: {
		WIDTH: 390,
		HEIGHT: 844,
		VIRTUAL_TIME_BUDGET_MS: 6000,
		/** Time the app gets after `load` to read its data and render (CDP runner) */
		SETTLE_MS: 4000,
		/** The whole browser run is killed after this */
		TIMEOUT_MS: 60_000,
		/** Cloud's limit for one thumbnail */
		MAX_BYTES: 300 * 1024,
		/** Width after shrinking (px) and JPEG quality */
		OUTPUT_WIDTH: 320,
		JPEG_QUALITY: 80,
		/** Cloud's shortest link lifetime; it is revoked right after the capture */
		LINK_TTL_DAYS: 1,
		MAC_BROWSERS: [
			'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
			'/Applications/Chromium.app/Contents/MacOS/Chromium',
		],
		LINUX_BROWSERS: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
		LINUX_FIXED_PATHS: ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
	},
	/** Public-app requests (P3 §2): collections per list, and the note's length */
	PUBLIC_REQUEST: {
		MAX_COLLECTIONS: 20,
		MAX_NOTE_CHARS: 500,
		/**
		 * Words Cloud refuses in a public app's name (and the owner's display
		 * name) at approval, 400 validation (crewly-services #33): they make a
		 * phishing page look official. Single words match as case-insensitive
		 * substrings; `sign in` / `log in` match as whole words with a space,
		 * hyphen or underscore (or none) between them.
		 */
		BLOCKED_NAME_WORDS: ['crewly', 'sign in', 'sign-in', 'login', 'log in', 'password', 'verify', 'account', 'security', 'support'],
	},
	/**
	 * Visitor-triggered wakes (P3 §3): a stopped publisher is never started
	 * for them, and each app wakes its agent for visitors at most this many
	 * times per UTC day. Past the cap, submissions are counted, not delivered;
	 * the next message delivered for the app says how many were skipped.
	 */
	VISITOR_WAKE: {
		MAX_PER_DAY: 20,
		/** A visitor-only batch for a stopped publisher waits; checked again this often */
		PENDING_RECHECK_MS: 60_000,
	},
	/**
	 * App data returned to an agent (`/api/apps/:id/data…`) is sanitised for
	 * display (P3 §4): every string value and key is stripped of control /
	 * ANSI / bidi characters and its harness markers are disarmed. A single
	 * string longer than MAX_STRING_CHARS (well above anything a form field
	 * holds; P1 documents are ≤ 256 KB) is cut there with a visible note.
	 * Nesting deeper than MAX_DEPTH (P1 caps it lower) is replaced by a note.
	 */
	DATA_SANITIZE: {
		MAX_STRING_CHARS: 64 * 1024,
		MAX_DEPTH: 32,
	},
	/**
	 * Comments (crewly#1056): the owner taps an element in the app and writes
	 * a comment; it reaches the publishing agent in `[APP CHANGES]` with the
	 * element's anchor. Agents list, reply and resolve with `app-comments`.
	 */
	COMMENTS: {
		/** One reply, in characters (Cloud's cap) */
		MAX_BODY_CHARS: 2000,
		/** Comment ids Cloud issues */
		ID_PATTERN: /^[A-Za-z0-9_-]{1,32}$/,
		/** Comment events listed one by one in a wake before "… and N more" */
		MAX_PER_WAKE: 10,
		/** Owner text shown per comment in a wake (the agent reads the rest with app-comments) */
		MAX_WAKE_BODY_CHARS: 800,
		/** Anchor fields shown in a wake */
		MAX_WAKE_SELECTOR_CHARS: 200,
		MAX_WAKE_TEXT_CHARS: 120,
		/**
		 * A comment for an app owned by a team or channel (crewly-services
		 * apps/SPEC.md §15) is posted into that room after this short window (no
		 * cooldown: each comment is its own thread there, and the room's rules
		 * decide who is woken).
		 */
		ROOM_BATCH_WINDOW_MS: 5_000,
		/** Owner text shown in the room's (and its Slack channel's) thread */
		MAX_ROOM_BODY_CHARS: 2000,
		/** Sender label of the owner's comment rows in a room */
		ROOM_SENDER: 'Owner (app comment)',
		/** chat-v2 `metadata.source` of rows written for app comments in a room */
		ROOM_SOURCE: 'app-comment',
	},
	/**
	 * Voice comments (crewly-services apps/SPEC.md §16): the owner records audio
	 * in the app's comment box; this instance downloads it when the comment is
	 * delivered and tells the agent the local path to transcribe.
	 */
	VOICE: {
		/** Where recordings are saved (relative to the Crewly home), next to Slack's downloaded files */
		DIR: 'tmp/app-comment-audio',
		/** Largest recording accepted (Cloud's cap is 5 MB; a little slack) */
		MAX_BYTES: 6 * 1024 * 1024,
		/** One download */
		DOWNLOAD_TIMEOUT_MS: 30_000,
		/** Recordings fetched for one wake (the rest are named with the command to fetch them) */
		MAX_PER_WAKE: 10,
		/** Recording ids Cloud issues */
		BLOB_ID_PATTERN: /^[a-z0-9]{16}$/,
		/** File extension per audio type */
		EXT: {
			'audio/webm': 'webm',
			'audio/mp4': 'm4a',
			'audio/x-m4a': 'm4a',
			'audio/aac': 'aac',
			'audio/ogg': 'ogg',
			'audio/mpeg': 'mp3',
			'audio/wav': 'wav',
		} as Readonly<Record<string, string>>,
	},
	/**
	 * @mentions in comments (crewly-services apps/SPEC.md §12.1): this
	 * instance pushes its agents to Cloud (`PUT /roster`) so the owner can
	 * pick them after "@", and reads its mention inbox (`GET /mentions`) every
	 * poll tick to wake the mentioned agents, wherever the app was published.
	 */
	ROSTER: {
		/** Cloud's caps */
		MAX_AGENTS: 200,
		MAX_NAME_CHARS: 60,
		MAX_TEAM_CHARS: 80,
		/** Teams / channels / members per channel pushed with the roster (Cloud's caps; app owners, SPEC §15) */
		MAX_TEAMS: 100,
		MAX_CHANNELS: 100,
		MAX_CHANNEL_MEMBERS: 100,
		/** An unchanged roster is re-pushed this often (Cloud drops one silent for 14 days) */
		REFRESH_MS: 24 * 60 * 60_000,
	},
	MENTIONS: {
		/** Cloud's mention inbox page size: a full page means more may follow */
		PAGE: 100,
		/** Pages read per tick */
		MAX_PAGES: 5,
	},
	/**
	 * Marketplace app templates (crewly-services apps/SPEC.md §17,
	 * specs/2026-10-08-app-templates.md): an agent asks, the owner taps Yes on
	 * a decision card, Cloud lists it. Agents find and use templates before
	 * building a new app.
	 */
	TEMPLATES: {
		/** Shape of a template id */
		ID_PATTERN: /^tpl-[a-km-np-z2-9]{10}$/,
		/** How long the owner has to answer the card (nothing is listed without a yes) */
		DECISION_DEADLINE_MS: 72 * 60 * 60_000,
		/** Cloud's caps on what the agent sends */
		MAX_DESCRIPTION_CHARS: 500,
		MAX_TAGS: 8,
		MAX_AUTHOR_CHARS: 60,
		/** Results find-app-template returns by default / at most */
		FIND_DEFAULT_LIMIT: 5,
		FIND_MAX_LIMIT: 20,
		/** The Marketplace page a template's card links to (`template=<id>` is appended) */
		get MARKETPLACE_URL(): string {
			return brandUrl('https://crewlyai.com/portal/marketplace?tab=apps');
		},
	},
	/** Error codes the controller and skills share */
	ERROR_CODES: {
		/** A template's bundle holds something that looks like a secret or personal data (Cloud's scan) */
		UNSAFE_CONTENT: 'unsafe_content',
		NOT_YOUR_APP: 'not_your_app',
		NOT_LOGGED_IN: 'not_logged_in',
		NO_INSTANCE: 'instance_unknown',
		VALIDATION: 'validation',
		NETWORK: 'network',
	},
} as const;

/**
 * Microsoft To Do on the owner's account — Cloud holds the grant (see
 * services/auth microsoft.service; the grant is keyed `microsoft` so Outlook
 * mail / calendar can reuse it later), this instance talks to Microsoft
 * Graph directly. Backs the todo-* skills.
 */
export const MICROSOFT_TODO_CONSTANTS = {
	/** Connector id (role allowlist key, frontend catalog id) */
	CONNECTOR_ID: 'microsoft-todo',
	/** Cloud API prefix for the Microsoft grant (appended to the cloud URL) */
	CLOUD_PATH: '/api/cloud/microsoft',
	CLOUD_ENDPOINTS: {
		/** GET → { connected, microsoftUserId, displayName, email, scopes, grantedAt } */
		STATUS: '/status',
		/** GET → { accessToken, expiresAt, scopes, microsoftUserId, displayName?, email? } */
		TOKEN: '/token',
		/** GET ?token=&returnUrl= → 302 to Microsoft consent */
		START: '/start',
		/** DELETE CLOUD_PATH itself → { removed } */
		DISCONNECT: '',
		/** POST { authorizedBy?, sharing? } → { authorizedBy, sharing } — who owns the grant and who it is shared with (issue #968) */
		SHARING: '/sharing',
	},
	/** Microsoft Graph v1.0 base */
	GRAPH_BASE: 'https://graph.microsoft.com/v1.0',
	TOKEN_REFRESH_MARGIN_MS: 60_000,
	REQUEST_TIMEOUT_MS: 20_000,
	/** Default / ceiling for tasks listed per call (`$top`) */
	TASKS_DEFAULT_LIMIT: 50,
	TASKS_LIMIT_CEILING: 100,
	/** Longest `Retry-After` (s) a 429 is waited out in-process before it is returned */
	RETRY_AFTER_MAX_WAIT_S: 10,
	/** Task / list title cap (characters) */
	TITLE_MAX_LENGTH: 255,
	/** Task note cap (characters) */
	NOTE_MAX_LENGTH: 4000,
	/** Note text shown per task in list output (characters) */
	NOTE_PREVIEW_LENGTH: 200,
	/** Accepted `importance` values */
	IMPORTANCE_VALUES: ['low', 'normal', 'high'] as readonly string[],
	/** Most steps (Graph `checklistItems`) one call may add to a task (#835) */
	STEPS_MAX_PER_CALL: 50,
	/**
	 * Time zone written with a due date. To Do stores due *dates*; midnight
	 * in UTC is what Microsoft's own samples send and reads back unchanged.
	 */
	DUE_TIME_ZONE: 'UTC',
	/** `wellknownListName` of the list that answers when no list is named */
	DEFAULT_LIST_WELLKNOWN: 'defaultList',
	/** Dashboard path the Cloud consent flow returns to */
	SETTINGS_RETURN_PATH: '/connections?platform=microsoft-todo',
	/** Error codes shared between the token service, controller and skills */
	ERROR_CODES: {
		NOT_LOGGED_IN: 'not_logged_in',
		NOT_CONNECTED: 'not_connected',
		NOT_CONFIGURED: 'not_configured',
		/** Graph rejected the token even after a fresh one */
		UNAUTHORIZED: 'unauthorized',
		/** Graph 403 — no access (e.g. account without an Exchange Online mailbox) */
		FORBIDDEN: 'forbidden',
		/** List or task not found */
		NOT_FOUND: 'not_found',
		/** Graph 429 with a `Retry-After` beyond what we wait out */
		RATE_LIMITED: 'rate_limited',
		MICROSOFT_ERROR: 'microsoft_error',
		NETWORK: 'network',
		VALIDATION: 'validation',
	},
} as const;

/**
 * Constants for CrewlyAI Cloud integration.
 * Used by CloudClientService and CloudAuthMiddleware to connect
 * the open-source Crewly instance to CrewlyAI Cloud for premium features.
 */
export const CLOUD_CONSTANTS = {
	/** Default CrewlyAI Cloud API base URL (env: CREWLY_CLOUD_URL) */
	get DEFAULT_CLOUD_URL(): string {
		return process.env['CREWLY_CLOUD_URL'] || brandUrl('https://api.crewlyai.com');
	},
	/** API version prefix for all cloud endpoints */
	API_VERSION: '/v1',
	/**
	 * Ask Cloud for a successor refresh token (`rotate: true`) once the one we
	 * hold expires within this. Refresh tokens live 30 days and were never
	 * renewed, so every machine went deaf 30 days after login (steamfun-ops,
	 * 2026-10-19). Rotating only near the end keeps copies of the same token
	 * (portal pairing) working until then — they would die at expiry anyway (ms).
	 */
	REFRESH_ROTATE_WITHIN_MS: 7 * 24 * 60 * 60 * 1000,
	/** How many rotated-away refresh tokens the client remembers so a stale copy can never be put back */
	RETIRED_REFRESH_TOKENS_KEPT: 5,
	/**
	 * Access-token refresh resilience. On 2026-11-13 a proactive refresh fired
	 * while the network was down and never settled; the in-progress guard then
	 * refused every later refresh until the access token expired and Cloud Sync
	 * declared the login dead, although the refresh token had 29 days left.
	 */
	REFRESH: {
		/** Timeout for the one HTTP call to Cloud's refresh endpoint (ms) */
		REQUEST_TIMEOUT_MS: 10_000,
		/** Overall deadline for a whole refresh attempt; past it the attempt is abandoned so the next one can run (ms) */
		ATTEMPT_DEADLINE_MS: 30_000,
		/** Delay before the first retry after a transient failure (ms) */
		RETRY_INITIAL_DELAY_MS: 30_000,
		/** Each further retry waits this many times longer */
		RETRY_BACKOFF_FACTOR: 2,
		/** Longest wait between retries (ms) */
		RETRY_MAX_DELAY_MS: 5 * 60_000,
		/** Refresh this long before the access token expires (s) */
		SKEW_S: 300,
		/** Statuses below 500 from the refresh endpoint that say "try later", not "token refused" */
		TRANSIENT_CLIENT_STATUSES: [408, 429],
		/** First status of the server-error range: Cloud is broken, the token was not judged */
		SERVER_ERROR_MIN_STATUS: 500,
		/** Why the last refresh failed: Cloud could not be asked (network, timeout, 5xx) */
		FAILURE_TRANSIENT: 'transient',
		/** Why the last refresh failed: Cloud refused the refresh token (401/403), or it has expired */
		FAILURE_REJECTED: 'rejected',
	},
	/** Cloud API endpoints */
	ENDPOINTS: {
		/** Authentication and token verification (matches crewly-auth /api/cloud/validate) */
		AUTH_TOKEN: '/api/cloud/validate',
		/** Sync local config with cloud subscription status */
		SYNC: '/v1/cloud/sync',
		/** List premium templates */
		TEMPLATES: '/v1/templates/premium',
		/** Get template detail by ID */
		TEMPLATE_DETAIL: '/v1/templates/premium/:id',
	},
	/** HTTP request timeouts (ms) */
	TIMEOUTS: {
		/** Timeout for connect/auth requests */
		CONNECT: 10000,
		/** Timeout for fetching template lists */
		FETCH_TEMPLATES: 15000,
		/** Timeout for fetching template detail */
		FETCH_TEMPLATE_DETAIL: 10000,
		/** Timeout for status/sync requests */
		STATUS: 5000,
		/** Timeout for the fire-and-forget install-button click report */
		CHROME_STORE_CLICK: 5000,
	},
	/** Subscription tiers */
	TIERS: {
		FREE: 'free',
		PRO: 'pro',
		ENTERPRISE: 'enterprise',
	},
	/** Connection statuses */
	CONNECTION_STATUS: {
		DISCONNECTED: 'disconnected',
		CONNECTED: 'connected',
		ERROR: 'error',
		/** Token expired or revoked — cloud API returned 401/403 */
		TOKEN_EXPIRED: 'token_expired',
	},
	/** Cloud Relay API endpoints (relative to cloudUrl) */
	RELAY_ENDPOINTS: {
		/** List all devices registered to the authenticated user */
		DEVICES: '/api/v1/relay/devices',
	},
} as const;

/**
 * Constants for the Cloud Sync system.
 * Replaces the WebSocket Relay pairing model with heartbeat-based device
 * discovery and HTTP-polled messaging.
 *
 * @see docs/cloud-sync-design.md
 */
export const CLOUD_SYNC_CONSTANTS = {
	/**
	 * The relay's error text when a queue id is held by another account. Its
	 * 403 also covers a failed token check ("jwt expired"), which must not be
	 * read as a foreign queue — that minted a fresh queue id on every wake
	 * from sleep and stranded messages sent to the old one (2026-11-06).
	 */
	RELAY_FOREIGN_QUEUE_ERROR: 'Not authorized to access this queue',
	/**
	 * Top-level key of a relay wrapper that marks a message as sent by ANOTHER
	 * account. Older Cloud relays added it for "support access by invitation"
	 * (crewly#1558, removed in 1.30.0); the relay refuses such sends again.
	 * A message that still carries it is dropped, never handled as the owner's.
	 */
	FOREIGN_ACCOUNT_ENVELOPE_KEY: 'supportGrant',
	/** Interval between heartbeat uploads (ms) */
	HEARTBEAT_INTERVAL_MS: 30_000,
	/**
	 * Idle interval between message poll requests (ms). Used as the gap when
	 * long-poll is disabled (`MESSAGE_LONGPOLL_WAIT_MS = 0`), after a poll
	 * error, or as the auto-degrade fallback when the relay returns a held
	 * long-poll near-instantly (i.e. it doesn't support `wait=`).
	 */
	MESSAGE_POLL_INTERVAL_MS: 5_000,
	/**
	 * A message-poll cycle that hasn't finished for this long is stuck; the
	 * heartbeat restarts the loop (see CloudSyncService.checkMessagePollAlive).
	 * Comfortably above MESSAGE_LONGPOLL_TIMEOUT_MS.
	 */
	MESSAGE_POLL_STALL_MS: 90_000,
	/**
	 * Long-poll hold time (ms) sent to the relay as `?wait=`. The relay holds
	 * `/queue/poll` open until a message arrives (or this deadline), so the OSS
	 * picks up Portal `chat_request`s near-instantly instead of on the old 5s
	 * tick. Set to 0 to disable and fall back to fixed-interval polling. Kept
	 * under the relay's own 25s ceiling.
	 */
	MESSAGE_LONGPOLL_WAIT_MS: 20_000,
	/**
	 * HTTP request timeout (ms) for the long-poll message fetch. MUST exceed
	 * {@link MESSAGE_LONGPOLL_WAIT_MS} so the client doesn't abort the held
	 * connection before the relay's deadline returns it.
	 */
	MESSAGE_LONGPOLL_TIMEOUT_MS: 30_000,
	/** Gap (ms) before re-opening the next long-poll after one returns. */
	MESSAGE_LONGPOLL_GAP_MS: 100,
	/** Interval between device list poll requests (ms) */
	DEVICE_POLL_INTERVAL_MS: 30_000,
	/**
	 * Interval between queue/register re-registrations (ms).
	 *
	 * The relay's auto-pair only matches devices in `pairingWait`. If a
	 * Portal that was paired with this OSS closes uncleanly (closed tab,
	 * hard crash), the relay leaves OSS wedged `state: paired` against
	 * the dead session — and every fresh Portal that registers afterward
	 * joins pairingWait alone with no peer to match. The relay's
	 * register-time stale-pair eviction frees us, but only on the next
	 * register. We re-register on this interval so recovery is bounded.
	 */
	REGISTER_INTERVAL_MS: 60_000,
	/**
	 * Retry gaps (ms) after a failed queue registration: 30 s, 1 min, 2 min,
	 * 5 min, then the last value forever. Without a queue this machine
	 * receives no Cloud or Slack messages, so it never gives up — but it
	 * backs off so a relay that is refusing (quota, outage) is not hammered.
	 */
	REGISTER_RETRY_BACKOFF_MS: [30_000, 60_000, 120_000, 300_000] as readonly number[],
	/**
	 * Upper bound (ms) on honouring a relay 429 `Retry-After`. A daily-limit
	 * 429 can ask for hours; we re-check at most this often so a limit that was
	 * raised or reset is noticed without a restart.
	 */
	RETRY_AFTER_MAX_MS: 10 * 60_000,
	/**
	 * A machine with no queue must stay without one this long before the owner
	 * is told (ms). One 429 at restart usually clears on the next retry.
	 */
	QUEUE_OUTAGE_NOTIFY_AFTER_MS: 5 * 60 * 1000,
	/** Device considered offline after this threshold (ms) */
	OFFLINE_THRESHOLD_MS: 60_000,
	/** HTTP request timeout for sync API calls (ms) */
	REQUEST_TIMEOUT_MS: 15_000,
	/** Maximum consecutive failures before entering error state */
	MAX_CONSECUTIVE_FAILURES: 10,
	/** Interval between error recovery attempts after entering error state (ms).
	 *  Periodically retries a heartbeat to check if Cloud is reachable again. */
	ERROR_RECOVERY_INTERVAL_MS: 60_000,
	/** Maximum error recovery attempts before entering auth_expired terminal state */
	MAX_ERROR_RECOVERY_ATTEMPTS: 5,
	/** The most message ids one poll carries as acknowledgements (`?ack=`): well inside the relay's cap, and a short address. */
	MAX_ACKS_PER_POLL: 50,
	/** Cloud Sync API endpoints (relative to cloudUrl) — must match web project routes at /api/v1/relay/* */
	ENDPOINTS: {
		/** Device heartbeat/handshake — POST to Cloud Relay (registers device + updates metadata) */
		HEARTBEAT: '/api/v1/relay/handshake',
		/** List all devices for account (auto-registers caller on GET) */
		DEVICES: '/api/v1/relay/devices',
		/** Send a message to another device via Cloud message queue */
		MESSAGES: '/api/v1/relay/queue/send',
		/** Poll for incoming messages (GET with ?queueId= or uses JWT deviceId) */
		MESSAGES_POLL: '/api/v1/relay/queue/poll',
		/** Acknowledge processed messages */
		MESSAGES_ACK: '/api/v1/relay/queue/ack',
	},
} as const;

/** Subscription tier type */
export type CloudTier = (typeof CLOUD_CONSTANTS.TIERS)[keyof typeof CLOUD_CONSTANTS.TIERS];

/** Cloud connection status type */
export type CloudConnectionStatus =
	(typeof CLOUD_CONSTANTS.CONNECTION_STATUS)[keyof typeof CLOUD_CONSTANTS.CONNECTION_STATUS];

/**
 * Constants for CrewlyAI Cloud account authentication and licensing.
 * Used by AuthService and JwtAuthMiddleware for user registration,
 * login, JWT management, and plan-based feature gating.
 */
export const AUTH_CONSTANTS = {
	/** JWT configuration */
	JWT: {
		/** JWT secret (env: CREWLY_JWT_SECRET, falls back to dev default) */
		get DEFAULT_SECRET(): string {
			return process.env['CREWLY_JWT_SECRET'] || 'crewly-dev-jwt-secret-change-in-production';
		},
		/** Access token expiry in seconds (1 hour) */
		ACCESS_TOKEN_EXPIRY_S: 3600,
		/** Refresh token expiry in seconds (30 days) */
		REFRESH_TOKEN_EXPIRY_S: 2_592_000,
		/** JWT algorithm identifier */
		ALGORITHM: 'HS256',
		/** JWT issuer claim */
		ISSUER: 'crewly-cloud',
	},
	/** User plans */
	PLANS: {
		FREE: 'free',
		PRO: 'pro',
		ENTERPRISE: 'enterprise',
	},
	/** Storage paths relative to ~/.crewly/ */
	STORAGE: {
		/** Directory for cloud user data */
		CLOUD_DIR: 'cloud',
		/** Directory for user accounts */
		USERS_DIR: 'cloud/users',
		/** File storing user index (email → id mapping) */
		USER_INDEX_FILE: 'cloud/users/index.json',
	},
	/** Pro features list */
	PRO_FEATURES: [
		'template-marketplace',
		'premium-templates',
		'priority-support',
	],
} as const;

/** User plan type */
export type UserPlan = (typeof AUTH_CONSTANTS.PLANS)[keyof typeof AUTH_CONSTANTS.PLANS];

/** Device heartbeat constants for dual-machine connectivity */
export const DEVICE_CONSTANTS = {
	/** Time-to-live for device heartbeat (ms) */
	HEARTBEAT_TTL_MS: 60_000,
	/** Storage directory for device state (relative to ~/.crewly/) */
	DEVICES_DIR: 'cloud/devices',
	/** Maximum teams per heartbeat payload */
	MAX_TEAMS_PER_HEARTBEAT: 50,
} as const;

/**
 * Constants for Supabase-backed Cloud Auth.
 * Used by CloudAuthService for user registration, login,
 * session management, and license verification via Supabase.
 *
 * Supabase credentials are read from env vars (CREWLY_SUPABASE_URL,
 * CREWLY_SUPABASE_ANON_KEY) with dev-project defaults as fallback.
 */
export const CLOUD_AUTH_CONSTANTS = {
	/** Google OAuth configuration for Cloud Console login */
	GOOGLE: {
		/** Google OAuth Client ID (env: GOOGLE_CLIENT_ID) */
		get CLIENT_ID(): string {
			return process.env['GOOGLE_CLIENT_ID'] || '';
		},
	},
	/** MongoDB collections */
	COLLECTIONS: {
		USERS: 'users',
		SESSIONS: 'sessions',
	},
	/** License statuses */
	LICENSE_STATUS: {
		ACTIVE: 'active',
		EXPIRED: 'expired',
		CANCELLED: 'cancelled',
	},
} as const;

/**
 * Constants for the Auditor Scheduler Service.
 * Controls periodic, event-driven, and API audit triggers.
 *
 * The auditor operates in always-active mode: initialized at server start,
 * remains alive between audits, and only shuts down when the service stops.
 */
export const AUDITOR_SCHEDULER_CONSTANTS = {
	/** Periodic full-sweep audit interval (15 minutes) */
	AUDIT_INTERVAL_MS: 15 * 60 * 1000,
	/** Debounce window for event-driven triggers (30 seconds) */
	EVENT_DEBOUNCE_MS: 30_000,
	/** Maximum time a single audit run can take before timeout (10 minutes).
	 *  Note: timeout does NOT shutdown the runtime (always-active mode). */
	AUDIT_TIMEOUT_MS: 10 * 60 * 1000,
	/** Session name for the auditor agent */
	AUDITOR_SESSION_NAME: 'crewly-auditor',
	/** Event types that trigger an audit run */
	TRIGGER_EVENT_TYPES: ['agent:inactive', 'task:failed'] as readonly string[],
	/** Command message sent to the auditor agent to start an audit cycle */
	AUDIT_COMMAND: 'Run a full audit cycle: check team status, review agent logs for errors, verify task alignment with goals, and write findings to the audit report.',
	/** Slack auditor prefix regex pattern (used in SlackOrchestratorBridge) */
	SLACK_PREFIX_PATTERN: /^\/?auditor\s+(.*)/is,
	/** Maximum session creation retries before entering cooldown */
	MAX_SESSION_RETRIES: 3,
	/** Cooldown period after max retries exhausted (5 minutes) */
	SESSION_RETRY_COOLDOWN_MS: 5 * 60 * 1000,
	/** Initial backoff between session creation retries (10 seconds) */
	SESSION_RETRY_INITIAL_BACKOFF_MS: 10_000,
	/** Backoff multiplier for exponential retry */
	SESSION_RETRY_BACKOFF_MULTIPLIER: 2,
	/** Delay before re-triggering after auditor's own session goes inactive (30 seconds).
	 *  This bridges the gap between the auditor exiting and the next L1 periodic trigger
	 *  (up to 15 min away), ensuring the auditor recovers quickly after context exhaustion. */
	SESSION_RECOVERY_DELAY_MS: 30_000,
} as const;

/** Log rotation service constants for managing session log file sizes */
export const LOG_ROTATION_CONSTANTS = {
	/** Maximum size for active session logs before truncation (20MB) */
	MAX_LOG_SIZE_BYTES: 20 * 1024 * 1024,
	/** Maximum size for orphan logs (no active session) before truncation (5MB) */
	ORPHAN_LOG_MAX_SIZE_BYTES: 5 * 1024 * 1024,
	/** Days to retain archived log files before deletion */
	ARCHIVE_RETENTION_DAYS: 7,
	/** Interval between rotation checks in milliseconds (1 hour) */
	LOG_ROTATION_INTERVAL_MS: 60 * 60 * 1000,
	/** Whether to archive old log content before truncation */
	LOG_ROTATION_ARCHIVE_ENABLED: true,
	/** Directory name for session logs under ~/.crewly/logs/ */
	SESSIONS_LOG_DIR: 'sessions',
	/** Directory name for archived logs under ~/.crewly/logs/ */
	ARCHIVE_DIR: 'archive',
	/** Base log directory under ~/.crewly/ */
	LOGS_DIR: 'logs',
} as const;

/** OpenTelemetry tracing configuration constants */
export const TRACING_CONSTANTS = {
	/** Default OTLP exporter endpoint */
	DEFAULT_EXPORTER_ENDPOINT: 'http://localhost:4318/v1/traces',
	/** Default service name reported in traces */
	DEFAULT_SERVICE_NAME: 'crewly-backend',
	/** Environment variable names */
	ENV_VARS: {
		ENABLED: 'OTEL_ENABLED',
		ENDPOINT: 'OTEL_EXPORTER_ENDPOINT',
		SERVICE_NAME: 'OTEL_SERVICE_NAME',
	},
	/** Span names for key operations */
	SPANS: {
		HTTP_REQUEST: 'http.request',
		AGENT_CREATE_SESSION: 'agent.createSession',
		AGENT_SEND_MESSAGE: 'agent.sendMessage',
		AGENT_REGISTER: 'agent.register',
		TASK_CREATE: 'task.create',
		TASK_UPDATE: 'task.update',
		TASK_ASSIGN: 'task.assign',
		AUDIT_TRIGGER: 'audit.trigger',
		SCHEDULER_RUN: 'scheduler.run',
		MEMORY_RECALL: 'memory.recall',
		MEMORY_STORE: 'memory.store',
		TASK_COMPLETE: 'task.complete',
		AGENT_RUN: 'agent.run',
	},
} as const;

/**
 * Agent self-improvement wiring (attention / self-model / prediction
 * calibration / memory consolidation). The four services under
 * `services/ai/self-improvement/` were built and tested but never consumed;
 * these constants govern the API, the daily consolidation cadence, and the
 * bounded prompt injection that finally puts them to work.
 */
export const SELF_IMPROVEMENT_CONSTANTS = {
	/** State file (under CREWLY_HOME) recording the last consolidation sweep */
	STATE_FILE: 'self-improvement-state.json',
	/** How often the consolidation sweep runs (24 h) */
	CONSOLIDATION_INTERVAL_MS: 24 * 60 * 60 * 1000,
	/** Env override for the consolidation interval (positive integer ms) */
	CONSOLIDATION_INTERVAL_ENV: 'CREWLY_SELF_IMPROVEMENT_INTERVAL_MS',
	/** Delay before the boot-time catch-up run so startup I/O settles first */
	BOOT_RUN_DELAY_MS: 60 * 1000,
	/** Prompt injection caps — keep the self-model card small and stable */
	PROMPT: {
		/** Max focus items rendered in the prompt */
		MAX_FOCUS_ITEMS: 5,
		/** Max suppressed topics rendered in the prompt */
		MAX_SUPPRESSED_ITEMS: 5,
		/** Max consolidation insights rendered in the prompt */
		MAX_INSIGHTS: 3,
		/** Hard character ceiling for the whole self-model section */
		MAX_CHARS: 600,
		/** Calibration below this → "you are overconfident" guidance */
		LOW_CALIBRATION: 0.5,
		/** Calibration at/above this → "well calibrated" guidance */
		HIGH_CALIBRATION: 0.8,
	},
	/** Outcome keywords that resolve a prediction without an explicit `accurate` flag */
	OUTCOME_KEYWORDS: {
		ACCURATE: ['correct', 'accurate', 'true', 'yes', 'confirmed', 'right'],
		INACCURATE: ['incorrect', 'inaccurate', 'false', 'no', 'wrong', 'missed'],
	},
} as const;

/**
 * Daily owner receipt (#828): one phone-readable message every evening with
 * every ask of the window, its outcome and link, what waits on the owner, and
 * what it cost. See specs/owner-receipt.md.
 */
export const OWNER_RECEIPT_CONSTANTS = {
	/** Default local send time (HH:MM, 24h) */
	DEFAULT_TIME: '21:00',
	/** Default owner time zone (same default as team-health off-hours) */
	DEFAULT_TIMEZONE: 'America/New_York',
	/** How often the scheduler checks whether it is time (ms) */
	TICK_INTERVAL_MS: 60 * 1000,
	/** Settings + last-sent state, under ~/.crewly */
	STATE_FILENAME: 'owner-receipt.json',
	/** An ask is shortened to this many characters (CJK count double) */
	MAX_ASK_WEIGHTED_LENGTH: 56,
	/** A waiting-on-you question is shortened to this many characters */
	MAX_QUESTION_WEIGHTED_LENGTH: 90,
	/** Ask lines in the Slack message before "另有 N 件" (phone length) */
	MAX_ASK_LINES: 30,
	/** Waiting-on-you lines before "另有 N 件" */
	MAX_WAITING_LINES: 12,
	/** 「可能漏记」 lines: appended messages that still read like a request (#828 coverage) */
	MAX_POSSIBLY_MISSED: 5,
	/** Team label for a ticket nobody is assigned to */
	UNASSIGNED_TEAM: 'Unassigned',
	/**
	 * The redesigned receipt (owner, 2026-09-28: 14 asks + 17 「等你拍板」 with
	 * ticket numbers was overwhelming): at most this many 「今天做完的」 lines…
	 */
	MAX_HIGHLIGHTS: 3,
	/** …and this many 「需要你决定的」 lines; the rest is 「另有 N 件，在看板上」 */
	MAX_DECISIONS: 3,
	/** A deliverable older than this is no longer put in front of the owner (ms) */
	DECISION_MAX_AGE_MS: 3 * 24 * 60 * 60 * 1000,
	/** One receipt line is cut (at a phrase boundary) to this weighted length */
	MAX_LINE_WEIGHTED_LENGTH: 64,
	/** A summary line shorter than this (weighted) says nothing; the next line is used */
	MIN_SUMMARY_WEIGHTED_LENGTH: 12,
	/** How the orchestrator is named on the receipt (it is in no team) */
	ORCHESTRATOR_LABEL: 'Orc',
	/**
	 * The format ask (#856 follow-up): while the nightly receipt is off, the
	 * owner is shown one real sample of it on a decision card and chooses.
	 * Nothing is turned on without his "Turn on" answer.
	 */
	FORMAT_ASK: {
		/** Decision kind whose handler applies the answer */
		DECISION_KIND: 'owner_receipt_format',
		/** `system.key` of the decision */
		SYSTEM_KEY: 'nightly-format',
		/** The sample covers this much time before the ask (ms) */
		SAMPLE_WINDOW_MS: 24 * 60 * 60 * 1000,
		/** Unanswered by then: the default (stay off) is applied (ms) */
		DEADLINE_MS: 3 * 24 * 60 * 60 * 1000,
		TITLE: 'Nightly receipt · try this format?',
		QUESTION: 'This is what tonight\'s receipt would look like. Send it to you every night?',
		OPTION_ON: 'Turn on nightly — this format',
		OPTION_PER_ASK: 'Keep per-ask format — every ask, one line each',
	},
	/**
	 * The weekly "how often agents pulled the owner in" line (#1387, first
	 * slice). Specs: specs/owner-pulls-weekly.md.
	 */
	PULLS_WEEKLY: {
		/** Local weekday it goes out with the receipt (0 = Sunday) */
		REPORT_WEEKDAY: 0,
		/** The week counted: the 7 days before the report; compared with the 7 before that (ms) */
		WINDOW_MS: 7 * 24 * 60 * 60 * 1000,
		/** Teams named on the line before "+N more" */
		MAX_TEAMS: 3,
		/** Traces read for the owner-touch count (most recent first) */
		MAX_TRACES: 500,
		/** Log of agent-started posts in the owner's DM (JSON lines, in the Requests dir) */
		POST_LOG_FILENAME: 'owner-pulls-posts.jsonl',
		/** The post log is rewritten with only the last two weeks once it grows past this (bytes) */
		POST_LOG_MAX_BYTES: 256 * 1024,
		/** A post this close to a card the same agent opened is that card's post, counted once (ms) */
		CARD_POST_WINDOW_MS: 2 * 60 * 1000,
		/** Agents named on the "Top sources" line */
		MAX_SOURCES: 3,
		/** Owner activity is counted in buckets of this size: each bucket with a message counts as this many active minutes (ms) */
		ACTIVE_BUCKET_MS: 5 * 60 * 1000,
		/** Owner messages read (timestamps only) for the active-minutes estimate */
		MAX_OWNER_MESSAGES: 50000,
	},
	/**
	 * Daily spot-check of verified WorkItems (#1315, phase 1): re-check that the
	 * file artifacts recorded as evidence still exist. Never changes a WorkItem.
	 */
	VERIFIED_SPOT_CHECK: {
		/** WorkItems sampled per day */
		SAMPLE_SIZE: 5,
		/** Only items completed this recently are eligible (ms) */
		WINDOW_MS: 24 * 60 * 60 * 1000,
		/** Discrepancies named on the owner line before "+N more" */
		MAX_LISTED: 3,
		/**
		 * Directory markers of agent worktrees the disk janitor removes after merge
		 * (the segment after a marker is the worktree root). A missing file inside
		 * a worktree that is gone is "worktree cleaned", not a discrepancy.
		 */
		WORKTREE_MARKERS: ['.claude/worktrees', '.crewly/worktrees', 'crewly-worktrees'] as readonly string[],
	},
} as const;

/** How each pull kind reads on the owner's weekly line (#1387). */
export const PULLS_WEEKLY_KIND_LABELS = {
	decision: 'decision needed',
	review: 'review or approval',
	fyi: 'FYI that did not need an answer',
	stuck: 'agent stuck or error',
} as const;

/**
 * Hours a ticket waits in 待验收 with no objection before silence accepts it
 * (default 24).
 */
export const REVIEW_AUTO_ACCEPT_HOURS = 24;

/**
 * Ticket loop (specs/ticket-loop.md, Phase 1): owner messages become tickets
 * (a `Request` with a TKT number), receipts go back where the owner spoke,
 * and WorkItems link back to the ticket.
 */
export const TICKET_CONSTANTS = {
	/** Display prefix: `TKT-042` */
	NUMBER_PREFIX: 'TKT-',
	/**
	 * The trimmed list (`GET /api/tickets?fields=list`). The whole board with
	 * every answer excerpt and description passes 1 MB on a machine with a few
	 * hundred tickets, which the Cloud relay will not carry.
	 */
	LIST: {
		/** Characters of the answer excerpt kept in a trimmed row */
		REPLY_EXCERPT_CHARS: 120,
		/** Characters of the description kept in a trimmed row */
		DESCRIPTION_CHARS: 240,
		/** Characters of each acceptance criterion (and its evidence) kept in a trimmed row */
		ACCEPTANCE_CHARS: 160,
		/** Most rows one request may ask for with `limit` */
		MAX_LIMIT: 1000,
		/** `status=open`: every column but these */
		CLOSED_COLUMNS: ['done', 'cancelled'] as const,
	},
	/** Minimum digits in a displayed ticket number (zero-padded) */
	NUMBER_PAD: 3,
	/** Counter file inside the requests dir (no `.json`, so listAll never reads it) */
	COUNTER_FILENAME: '.ticket-counter',
	/**
	 * #828 coverage: one JSON line per owner message intake handled
	 * (created / appended / ignored + reason), next to the Request files. The
	 * first line records when counting started, so a window that begins
	 * earlier is reported as unknown (不详), never as 0.
	 */
	INTAKE_LOG_FILENAME: '.intake-outcomes.jsonl',
	/** Tag every ticket carries */
	TAG: 'ticket',
	/** Tag added when the owner said "don't track" */
	DISMISSED_TAG: 'dismissed',
	/**
	 * Weighted minimum length a message needs to be a ticket. CJK characters
	 * count double: "fix the build" (13) passes, and so does "把首页改成蓝色"
	 * (7 CJK = 14), while "好的收到" (8) does not.
	 */
	MIN_WEIGHTED_TEXT_LENGTH: 12,
	/** Tag on a ticket an agent split out of another (#827) */
	SPLIT_TAG: 'split',
	/** A bare "don't track" reply dismisses the ticket it answers */
	DISMISS_PATTERN: /^\s*(不用记|别记|不用记录|不要记|取消记录|don'?t track|do not track|no ticket)\s*[。.!！]*\s*$/i,
	/**
	 * Ask classifier (#827): is an owner message a new ask, or a follow-up on
	 * the thread's current deliverable? Deterministic, text only. Every
	 * pattern below was taken from real owner messages of 2026-09-25/26 — see
	 * ticket-ask-classifier.test.ts for the labelled set. Scoring and the
	 * tie rule live in ticket-ask-classifier.ts.
	 */
	ASK: {
		/** A request verb: something to go and do (+2 ask) */
		REQUEST_VERB: /(研究|调研|查一下|查查|搜一下|搜索一下|搜搜|搜一搜|找一下|找找|(看看|看一下|看下)(?!上面|这个|吧|吗|嘛|呢|[？?。!！~]|\s*$)|了解一下|分析一下|深挖|挖一下|总结|汇总|对比|比较一下|开\s*(个|一个|几个)?\s*issues?|提\s*(个|一个)?\s*issues?|发给|发到|做成|生成|加到|添加|帮我|帮忙|给我(讲讲|发|找|整理|列)|给我看看\S|告诉我|按\s*\S{1,12}\s*(分组|归类|group)|\bgroup\b|让\S{1,12}去|monitor|盯一下|提醒我|跑一下|部署|\bresearch\b|look into|dig into|find out|summari[sz]e|\bcompare\b|(open|file|create)\s+(the\s+\S+\s+to\s+)?(an?\s+|github\s+)?issues?|github issues?|write (up|a |an )|\bdraft\b|tell me|explain)/i,
		/**
		 * An explicit request construction (+3 ask instead of +2). Survives the
		 * long-discussion damping: 「你能不能帮我…总结成一个MD文档」 inside a
		 * voice transcript is still an ask.
		 */
		STRONG_REQUEST: /(你能不能帮我|能不能帮我|你能帮我|我希望你|希望.{0,4}你们?(能|可以)|我建议你|需要你去|(?<!谢谢)你帮我(?!\s*draft)|帮我把|创建对应的|创建一个)/,
		/** A question that asks for information (+1 ask; on its own, a question ticket) */
		INFO_QUESTION: /(是什么|什么意思|是讲什么|讲的是什么|是啥|怎么回事|区别|有什么值得|有什么可以|能有什么|有哪些|都有什么|有几个|有多少|有没有|what is|what's|what does|what even|how does|how do)/i,
		/** The message points at something to look at: a link, an image, a file path */
		REFERENCE: /(https?:\/\/|\[Slack (Image|File):|[\w-]+\/[\w./-]+\.(md|pdf|png|jpe?g))/i,
		/** A bare 「看看」 (look) — an ask only when it has a reference to look at */
		LOOK: /(看看|看一下|看下|看一看)/,
		/** Opens a new topic, near the start (+1 ask) */
		NEW_TOPIC: /^.{0,6}(另外|还有一个|还有个|另一个|新的想法|有一个新的|对了)/,
		/** Suggests something new to do (+1 ask) */
		IDEA: /(我们(crewly)?也可以|我们可以|要不(要)?|不如|可以考虑)/i,
		/** First line is a numbered reply to the agent's list (+3 follow) */
		NUMBERED_REPLY: /^\s*(1[.、)）]|1\s|1和|关于1|①)/,
		/**
		 * How the CURRENT deliverable should be delivered (+3 follow). Needs a
		 * delivery verb: a bare `00-plan.md` path is not an instruction.
		 */
		DELIVERY_FORMAT: /((发|给我|存|转|用|通过|做成).{0,6}(pdf|md|markdown)|存到|写到.{0,20}(md|文档|issue)|放到|preview|文字稿)/i,
		/** Clarifies or corrects the work in progress (+2 follow) */
		CLARIFY: /(我只是|我的意思|我是说|除非你|不是说|不是让你|就是说|没关系|算了|先不|先留|backlog|后面再|以后再|不着急|不用了|不需要|等一下|按你说的|你决定|你来定|你们来定|请你们来|主要是)/,
		/** Feedback on the current draft (+3 follow) */
		FEEDBACK: /(基本上?可以|整体看?可以|还可以再|再斟酌|打磨|少了|多了|改成|改一下|基本对)/,
		/** Asks the agent about its own work or plan (+2 follow) */
		ABOUT_AGENT_WORK: /(你打算|你觉得|你有数|你看到|你去调研的时候|你那边|你有什么想法|你是怎么|你怎么|你有吗|我前面问|之前问|前面说了|再问一次)/,
		/**
		 * Opens by correcting or choosing (+3 follow): 「不对 我要你研究的是…」,
		 * 「不是前面…」, 「方案A」 — a reply to the agent, never a new ask.
		 */
		CORRECTION_OR_CHOICE: /^(不对|不是|不用|sorry|方案\s*[A-Za-z0-9一二三]|选\s*[A-Za-z0-9一二三]|[A-Da-d][。.，,\s]|按推荐|按你推荐)/i,
		/** 「…给我看看吗」: show me the current thing (+3 follow) */
		SHOW_ME_TAIL: /给我看看?[吗嘛呢？?\s]*$/,
		/** Retry / continue the current work (+3 follow): 「你再看看」「按你说的继续挖」 */
		RETRY_CONTINUE: /(再看看|再看一次|再试试|你再|重新|继续|接着)/,
		/** Ends as a suggestion about the current work (+3 follow): 「…添加一些截图吧？」 */
		SUGGEST_TAIL: /吧[？?]?\s*$/,
		/**
		 * What to do with the thing just discussed (+3 follow, in a thread):
		 * park it, keep it, remind me — 「A 论文那个 开个Issue吧 放到backlog」
		 * 「加到flopost的backlog」「好的 存下来」「提醒我明天做这件事」.
		 * The owner deciding about the agent's output, not a new unit of work
		 * (owner, 2026-09-28: these had become tickets of their own).
		 */
		DISPOSITION: /(backlog|存下来|记下来|记一下|收进|放到|提醒我)/i,
		/** Asks where things stand (+3 follow; top level: not an ask) */
		STATUS_PING: /(在线了吗|好了吗|怎么样了|现在呢|有听吗|进展|进度|到哪了|有数了吗|登陆了吗|登陆过了|在吗|done yet|any update|how'?s it going|\bstatus\b|right now|working on)/i,
		/**
		 * A line that approves what the agent proposed: starts with an ack and
		 * ends in approval ("好的 开issue可以的", "好的 部署吧") (+3 follow)
		 */
		APPROVAL_LINE: /^(好的?|行|可以|ok|okay|嗯+|对|对的|没问题|挺好的?)[\s，,。!！]*(\S.{0,24}?(可以的?|就行|没问题|吧)[\s。!！~]*)?$/i,
		/** A line that is only an acknowledgement (ignored when scoring the rest) */
		ACK_ONLY_LINE: /^(好的?|行|可以|ok|okay|嗯+|对|对的|没问题|挺好的?|收到|谢谢|thx|thanks)[\s，,。!！~]*$/i,
		/**
		 * Weighted length above which a message reads as spoken discussion (a
		 * voice transcript): a follow-up unless it opens a new topic (+2 follow)
		 */
		LONG_DISCUSSION_WEIGHTED_LENGTH: 300,
		/** Ends like a question (a verb-less question in a thread needs one) */
		QUESTION_MARK: /([？?吗呢]|是什么|什么意思|是啥|的区别是什么)\s*$/m,
		/** Quoted text is content, not a request: 接住“能不能帮我做” asks nothing */
		QUOTED: /“[^”]*”|「[^」]*」|"[^"]*"/g,
		/** Minimum ask score for a new ask; it must also beat the follow score (ties append) */
		MIN_ASK_SCORE: 2,
	},
	/**
	 * A top-level "不用记" (no thread) dismisses the latest open ticket from the
	 * same conversation if it was opened this recently (ms).
	 */
	DISMISS_LOOKBACK_MS: 30 * 60 * 1000,
	/** How long a caller waits for intake before delivering without a marker (ms) */
	INTAKE_TIMEOUT_MS: 3_000,
	/** Slack Block Kit action id of the receipt's dismiss button */
	SLACK_DISMISS_ACTION_ID: 'ticket_dismiss',
	/** Receipt texts */
	RECEIPT: {
		RECORDED: (tkt: string) => `Recorded as ${tkt}`,
		DISMISSED: (tkt: string) => `${tkt} is no longer tracked`,
		/** chat-v2 receipt once the ticket is accepted */
		DONE: (tkt: string) => `${tkt} is done`,
		/** Slack receipt: this reaction on the owner's message (no reply, no notification) */
		REACTION: 'ticket',
		/** Slack: the 🎫 becomes this once the ticket is accepted */
		DONE_REACTION: 'white_check_mark',
		/**
		 * Receipts are off (owner, 2026-09-24): tickets are Crewly's own record
		 * of the work — no 🎫 / ✅ / "Recorded as TKT-…" in the owner's conversations.
		 */
		ENABLED: false,
	},
	/** Done / cancelled tickets leave the board after this long (Phase 3) */
	ARCHIVE: {
		AFTER_MS: 30 * 24 * 60 * 60 * 1000,
		/** Subdirectory of the requests dir the files move to (never deleted) */
		DIRNAME: 'archive',
	},
	/**
	 * Review (Phase 2): an agent's answer puts a ticket in 待验收; the owner
	 * accepts (验过了) or sends it back (打回 + reason). Silence accepts.
	 */
	REVIEW: {
		/** Origins whose tickets close without the owner (cron, missions) */
		NO_REVIEW_ORIGINS: ['cron', 'mission'] as readonly string[],
		/**
		 * Intent categories whose answer is the whole deliverable — a shared
		 * link, a note, "按你说的来". They close when answered instead of
		 * waiting for an OK (owner, 2026-09-25: 19 tickets sat in 待验收, most
		 * of them "[Message] 看看这个 <link>" already answered).
		 */
		NO_REVIEW_CATEGORIES: ['communication'] as readonly string[],
		/** Tag on a ticket that closed because nobody objected in time */
		AUTO_ACCEPTED_TAG: 'auto_accepted',
		/**
		 * 待验收 this long after the answer with no word from the owner →
		 * accepted (ms). A hard deadline from `submittedAt`, whatever the nudges
		 * did (owner, 2026-09-28: 43 tickets sat in 待验收; the old 24h → nudge →
		 * 24h → nudge → 24h chain took 72h+ and restarted on every re-answer).
		 */
		AUTO_ACCEPT_MS: REVIEW_AUTO_ACCEPT_HOURS * 60 * 60 * 1000,
		/** Why a ticket was accepted without the owner's word (ticket discussion note + log) */
		AUTO_ACCEPT_REASON: 'auto-accepted: no objection',
		/** Author of that note */
		AUTO_ACCEPT_NOTE_AUTHOR: 'crewly',
		/**
		 * The agent that answered asks the owner itself (owner, 2026-09-24):
		 * with no word from the owner this long after the answer, the agent is
		 * nudged once to follow up in the thread, before the auto-accept.
		 */
		NUDGE_AFTER_MS: 12 * 60 * 60 * 1000,
		/** Nudges before silence counts as acceptance */
		MAX_NUDGES: 1,
		/** Tag on a ticket closed as soon as it was answered (nothing to review) */
		ANSWERED_TAG: 'answered',
		/**
		 * The owner's ask names a deliverable someone has to look at before it
		 * counts: a document, an email or a reply to send, a draft, a form, code,
		 * a deploy, money, anything sent out in his name. Only these (or an
		 * answer that asks him something) wait in 待验收; a plain answer closes.
		 */
		DELIVERABLE_ASK: /(写|起草|草稿|draft|邮件|email|e-mail|回信|回复他|回复她|回他|回她|文档|\bdoc\b|pdf|ppt|表格|sheet|表单|\bform\b|填|代码|\bcode\b|\bPR\b|pull request|部署|deploy|上线|发布|publish|发出去|发送|发给|发到|寄|付款|支付|转账|报价|合同|申请|提交|实现|implement|修复|\bfix\b|改成|改一下|做一个|做个|做成|建一个|加一个|添加|设置|配置)/i,
		/** Intent categories that always need a look (a change was made) */
		DELIVERABLE_CATEGORIES: ['code_change', 'deployment'] as readonly string[],
		/**
		 * The answer asks the owner something (a decision or an OK) — then the
		 * ticket is waiting on him even without a deliverable.
		 */
		OWNER_QUESTION: /(行吗|行不行|可以吗|好吗|对吗|要不要[^。！\n]{0,24}[？?]|要吗|需要吗|同意吗|你来定|由你定|你定吧|你定一下|你定[？?]|你选|选哪个|哪个(好|更|现实)[^。！\n]{0,12}[？?]|怎么选|\bOK\b\s*[?？]|sound good|shall I|should I|do you want)/i,
		/**
		 * A plain acknowledgement from the owner in a ticket's thread while the
		 * agent is waiting for their OK counts as the OK (「好的」「可以」「行」).
		 */
		// An @mention or a Latin first name next to it still reads as the OK
		// (「可以 Dana」, 「好的 <@U0C2ZK849ND>」).
		ACK_PATTERN: /^\s*(?:(?:<@[A-Z0-9]+>|@?[A-Za-z]{2,15})\s*[,，]?\s*)?(好的?|好滴|行|可以|可以的|ok|okay|okk|收到|嗯+|对|没问题|谢谢|thanks?|thx|👍|✅|nice|great|perfect)\s*[,，]?\s*(?:<@[A-Z0-9]+>|@?[A-Za-z]{2,15})?\s*[。.!！~～👍✅]*\s*$/iu,
		/** An agent reply must be this old, with the agent idle, before it counts as the answer (ms) */
		SUBMIT_SETTLE_MS: 60 * 1000,
		/** Sweep for settled answers and auto-accepts (ms) */
		SWEEP_INTERVAL_MS: 2 * 60 * 1000,
		/** Longest excerpt of the answer kept on the ticket */
		REPLY_EXCERPT_MAX: 600,
		/** 「验过了」 and friends — a bare accept in the ticket's thread */
		VERIFY_PATTERN: /^\s*(验过了|验收通过|验收了|通过了?|没问题了?|可以了|lgtm|looks good|accept(ed)?|approved?)\s*[。.!！~～👍✅]*\s*$/i,
		/** 「打回 <reason>」 — send it back; group 2 is the reason */
		REJECT_PATTERN: /^\s*(打回|退回|重做|不通过|reject(ed)?|redo)\s*[:：,，。.\-—]*\s*([\s\S]*)$/i,
		/** Reason recorded when 打回 came without one */
		REJECT_NO_REASON: '(no reason given)',
		/** WorkItem title for a rework sent from the board */
		REWORK_TITLE: (tkt: string) => `Sent back ${tkt}`,
	},
	/**
	 * Follow-ups vs new tickets (owner, 2026-09-28): an answer to an agent's
	 * question — 「发了」「是绿卡」「A 论文那个 开个Issue吧」 — belongs to the
	 * conversation it answers, never to a ticket of its own.
	 */
	FOLLOW_UP: {
		/**
		 * A thread whose ticket finished (answered, accepted) this recently
		 * still takes follow-ups into that ticket instead of opening a new one.
		 */
		RECENT_TICKET_MS: 3 * 24 * 60 * 60 * 1000,
		/** A chase matches only tickets with activity in this window */
		CHASE_MATCH_WINDOW_MS: 14 * 24 * 60 * 60 * 1000,
		/**
		 * In a DM (every message is top level) a reply this soon after the
		 * conversation's latest ticket activity is a follow-up to that ticket.
		 */
		DM_WINDOW_MS: 2 * 60 * 60 * 1000,
		/** Origins where every message is top level (DM-like conversations) */
		DM_ORIGINS: ['slack-dm', 'chat', 'portal', 'mobile'] as readonly string[],
		/**
		 * A reply this short (weighted, CJK double) is an answer, not a new
		 * ask, unless it says 「帮我…」 outright: 「可以改到10:30吗」.
		 */
		SHORT_REPLY_WEIGHTED_LENGTH: 24,
	},
	/**
	 * Tickets nobody touched for this long are closed as stale (owner,
	 * 2026-09-28): open / running with no activity; the agent reopens one by
	 * answering in its thread.
	 */
	STALE: {
		AFTER_MS: 3 * 24 * 60 * 60 * 1000,
		/** Tag on a ticket closed as stale */
		TAG: 'stale',
		/** Statuses that go stale */
		STATUSES: ['open', 'ready', 'running'] as readonly string[],
		/** Discussion note left on a ticket closed as stale */
		NOTE: 'Closed automatically after 3 days with no activity. The responsible agent can reopen it by replying in the original conversation.',
		/** Author of that note */
		NOTE_AUTHOR: 'crewly',
	},
	/**
	 * WorkItem statuses that no longer hold a ticket open once the ticket is
	 * accepted: a verify that was rejected and superseded by its retry, a
	 * failed attempt. The #467 gate treats them as open, which kept accepted
	 * tickets out of done for good (TKT-017: two `rejected` WorkItems).
	 */
	DEAD_WORK_ITEM_STATUSES: ['rejected', 'failed'] as readonly string[],
	/**
	 * WorkItem types that are work somebody opened for a ticket. Linking a
	 * live one to a ticket that is in review (待验收) puts the ticket back in
	 * progress: the earlier answer no longer covers what is being done
	 * (2026-11-14). Harness-made items (owner `system`: rework, follow-through,
	 * SLA trackers) never reopen a ticket.
	 */
	REOPENING_WORK_ITEM_TYPES: ['delegate', 'project_task'] as readonly string[],
	/** Metadata key the dispatcher reads the delivered-message marker from */
	MESSAGE_MARKER_METADATA_KEY: 'ticketMarker',
	/** Metadata key on a chat-v2 receipt row */
	RECEIPT_METADATA_KEY: 'ticketReceipt',
	/** Header a client may send to say it is the mobile app */
	CLIENT_HEADER: 'x-crewly-client',
	/** {@link CLIENT_HEADER} value sent by the mobile app / mobile relay */
	MOBILE_CLIENT: 'mobile',
} as const;

/**
 * One-time task-pool archive run by the ticket loop (specs/ticket-loop.md §4).
 */
export const POOL_ARCHIVE_CONSTANTS = {
	/** Marker file in the task-pool dir; present = migration already ran */
	MARKER_FILENAME: '.archived-2026-09-ticket-loop',
	/** Archive dir inside the task-pool dir */
	ARCHIVE_DIRNAME: 'archive',
	/** Archive file name prefix; the date (YYYY-MM-DD) and `.json` follow */
	ARCHIVE_FILE_PREFIX: 'pool-archive-',
	/** Items older than this are eligible (ms) */
	MIN_AGE_MS: 7 * 24 * 60 * 60 * 1000,
	/** Terminal statuses that are archived once old enough */
	TERMINAL_STATUSES: ['verified', 'done', 'failed', 'cancelled'],
} as const;

/**
 * Ongoing pruning of the task pool (crewly#1108). The pool file is rewritten
 * whole on every write, and finished items and ended claims were never
 * removed (13 MB, 5,600 claims): writes queued behind each other. Old
 * finished items and ended claims move to the dated archive file.
 */
export const POOL_PRUNE_CONSTANTS = {
	/** A finished item (and the ended claims on it) is kept in the live pool this long (ms) */
	RETENTION_MS: 7 * 24 * 60 * 60 * 1000,
	/** How often the prune runs after boot (ms) */
	INTERVAL_MS: 6 * 60 * 60 * 1000,
} as const;

/**
 * Harness onboarding (specs/onboarding-harness-login.md): detect, install and
 * log in to the agent CLIs ("harnesses") Crewly drives — Claude Code, Codex
 * and Gemini CLI. Shared by the backend REST API and the `crewly` CLI.
 */
export const HARNESS_CONSTANTS = {
	/** Harness ids; equal to the matching RUNTIME_TYPES values */
	IDS: {
		CLAUDE_CODE: 'claude-code',
		CODEX_CLI: 'codex-cli',
		ANTIGRAVITY_CLI: 'antigravity-cli',
		GEMINI_CLI: 'gemini-cli',
	},
	/**
	 * Harnesses kept working for existing and enterprise users but no longer
	 * offered to new users: Gemini CLI stopped serving individual accounts on
	 * 2026-06-18 (Antigravity CLI replaces it). Setup lists them only when
	 * already in use.
	 */
	RETIRED_IDS: ['gemini-cli'] as readonly string[],
	/** Appended to a retired harness's name wherever it is still listed */
	RETIRED_LABEL_SUFFIX: ' (enterprise only)',
	/** Harness the orchestrator uses when the owner does not choose */
	DEFAULT_ORC_HARNESS: 'claude-code',
	/** Short names accepted by `crewly login <name>` / `--harness <name>` */
	CLI_ALIASES: {
		claude: 'claude-code',
		codex: 'codex-cli',
		antigravity: 'antigravity-cli',
		agy: 'antigravity-cli',
		gemini: 'gemini-cli',
	},
	/** Credentials file under the Crewly home dir */
	CREDENTIALS_FILE: 'harness-credentials.json',
	/** File mode for the credentials file (owner read/write only) */
	CREDENTIALS_FILE_MODE: 0o600,
	/** User-owned npm prefix under the Crewly home dir, used when `npm install -g` hits EACCES */
	USER_NPM_PREFIX_DIR: 'npm-global',
	/** Extra bin dir where Claude Code's native installer puts `claude` (relative to $HOME) */
	NATIVE_INSTALLER_BIN_DIR: '.local/bin',
	/** How long `npm view <pkg> version` results are cached */
	LATEST_VERSION_CACHE_TTL_MS: 60 * 60 * 1000,
	/** How long a failed `npm view` is cached (so an offline machine is not re-probed per request) */
	LATEST_VERSION_FAILURE_TTL_MS: 5 * 60 * 1000,
	/** Timeout for short probe commands (which, --version, login status) */
	PROBE_TIMEOUT_MS: 15_000,
	/**
	 * Guard against probe pile-ups (500 hung `codex` on one Mac). Concurrent
	 * timeout-bounded runs allowed per executable; beyond it `runCommand`
	 * fails fast instead of spawning.
	 */
	MAX_INFLIGHT_PER_EXECUTABLE: 4,
	/** Minimum gap between "executable is stuck" warnings, per executable (ms) */
	STUCK_WARN_INTERVAL_MS: 30 * 60 * 1000,
	/** Timeout for `npm view` */
	NPM_VIEW_TIMEOUT_MS: 20_000,
	/** Timeout for one `npm install -g` attempt */
	INSTALL_TIMEOUT_MS: 10 * 60 * 1000,
	/** Install log kept per job (tail) */
	INSTALL_LOG_MAX_CHARS: 64_000,
	/** Finished install jobs are forgotten after this long */
	INSTALL_JOB_RETENTION_MS: 60 * 60 * 1000,
	/** npm output that means "no permission to write the global prefix" */
	PERMISSION_ERROR_PATTERNS: ['EACCES', 'EPERM', 'permission denied'] as readonly string[],
	/** Version-like token in `--version` output */
	VERSION_PATTERN: /\d+\.\d+\.\d+[\w.+-]*/,
	/** Length bounds for a pasted API key */
	API_KEY_MIN_LENGTH: 20,
	API_KEY_MAX_LENGTH: 512,
	/** Login broker (PTY running the harness's own login command) */
	LOGIN: {
		/** A login session that has not finished by then is timed out */
		TIMEOUT_MS: 15 * 60 * 1000,
		/** Very wide PTY so login URLs are not wrapped at the terminal width */
		PTY_COLS: 1000,
		PTY_ROWS: 50,
		/** Tail of normalized screen text exposed to front ends */
		SCREEN_MAX_CHARS: 2000,
		/** Raw PTY output kept per session (tail) */
		RAW_BUFFER_MAX_CHARS: 200_000,
		/** Finished sessions stay readable for this long */
		SESSION_RETENTION_MS: 60 * 60 * 1000,
		/** Timeout for the post-login verification command */
		VERIFY_TIMEOUT_MS: 30_000,
		/** After a failure line, a self-exiting harness (Codex) gets this long to exit before the session fails */
		FAILURE_EXIT_GRACE_MS: 10_000,
		/** Longest (redacted) failure message written to the log */
		LOG_MESSAGE_MAX_CHARS: 300,
		/** Value for BROWSER in the broker env: a no-op command, so harnesses do not open a browser */
		BROWSER_SUPPRESS_VALUE: 'true',
		/** Replaces anything that looks like a token or key in exposed screen text */
		REDACTED: '[redacted]',
		/** A line that is a piece of a captured secret is redacted when at least this long */
		REDACT_MIN_FRAGMENT: 8,
		/** A URL line at least this long that ends at end-of-line may continue on the next line */
		WRAPPED_LINE_MIN_LENGTH: 40,
		/** Keys typed after user input */
		ENTER: '\r',
		/**
		 * Pause between typing the user's input and pressing Enter (ms). Ink TUIs
		 * (Claude's `auth login`) read one write of "code + \r" as a paste and
		 * swallow the Enter, leaving the code sitting at the prompt
		 * (iriss-air.lan, 2026-10-01).
		 */
		SUBMIT_DELAY_MS: 300,
		/** If the login printed nothing this long after Enter, press Enter once more (ms) */
		SUBMIT_RETRY_MS: 4000,
	},
	/**
	 * Re-login over Slack (Phase 2): an expired harness login is noticed in
	 * agent output or by a periodic status check, a broker login is started
	 * and the owner finishes it from their phone.
	 */
	RELOGIN: {
		/** At most one owner reminder per harness in this window while the owner has not acted */
		REMIND_INTERVAL_MS: 3 * 60 * 60 * 1000,
		/** How often the orchestrator's harness login state is checked */
		STATUS_CHECK_INTERVAL_MS: 10 * 60 * 1000,
		/** A broker screen with no URL, code or prompt after this long is sent to the owner as-is */
		UNRECOGNISED_SCREEN_MS: 20_000,
		/** Expiry reports for a harness are ignored this long after its login succeeded (resumed transcripts repeat old errors) */
		POST_SUCCESS_QUIET_MS: 10 * 60 * 1000,
		/** After a reported "expiry" turned out to be a logged-in harness, ignore reports this long */
		NOT_EXPIRED_QUIET_MS: 30 * 60 * 1000,
		/** A second expiry within this window after a silent API-key recovery falls back to the phone login */
		SILENT_KEY_RETRY_WINDOW_MS: 60 * 60 * 1000,
		/** Bounds for an owner reply that is taken as Claude's authorization code */
		CODE_MIN_LENGTH: 16,
		CODE_MAX_LENGTH: 512,
		/** Longest reply typed into an unrecognised login screen */
		SCREEN_REPLY_MAX_LENGTH: 512,
		/** Owner replies that start the login over (compared trimmed, case-insensitive) */
		RETRY_KEYWORDS: ['relogin', 're-login', '重新登录'] as readonly string[],
		/**
		 * Bare owner replies that start the sign-in of every signed-out harness
		 * (compared trimmed, case-insensitive, trailing punctuation dropped).
		 * Only taken while a harness is known to be signed out.
		 */
		LOGIN_KEYWORDS: [
			'login', 'log in', 'log-in', 'sign in', 'signin', 'sign-in', 'relogin', 're-login', 'reauth',
			'登录', '登陆', '重新登录', '重新登陆', '重登',
		] as readonly string[],
		/** First re-reminder for a harness that stays signed out; doubles each time */
		REMIND_BACKOFF_BASE_MS: 3 * 60 * 60 * 1000,
		/** Longest gap between re-reminders */
		REMIND_BACKOFF_MAX_MS: 24 * 60 * 60 * 1000,
		/**
		 * A notice that could not be delivered (no Slack on this machine) is
		 * tried again after this long; the wait doubles each time it fails.
		 */
		UNDELIVERED_RETRY_BASE_MS: 10 * 60 * 1000,
		/** Longest wait before an undelivered notice is tried again */
		UNDELIVERED_RETRY_MAX_MS: 60 * 60 * 1000,
		/** A live sign-in probe result is reused this long */
		PROBE_CACHE_MS: 10 * 60 * 1000,
		/** A harness in use that looks signed in is probed for real this often */
		PROBE_INTERVAL_MS: 60 * 60 * 1000,
		/** Longest a sign-in probe may run */
		PROBE_TIMEOUT_MS: 90_000,
		/** Persisted notice / backoff state under CREWLY_HOME */
		STATE_FILENAME: 'harness-relogin-state.json',
		/** Tail of the (redacted) login screen included in a DM */
		DM_SCREEN_MAX_CHARS: 1500,
		/** Longest broker message quoted in a DM */
		DM_MESSAGE_MAX_CHARS: 300,
		/** Waiting agents named in a DM; the rest are counted */
		DM_MAX_LISTED_AGENTS: 8,
	},
	/**
	 * Owner-requested logins (「重新登录 claude」 in the orc DM, or the orc's
	 * `harness-login` skill). specs/onboarding-harness-login.md "Owner-triggered login".
	 */
	OWNER_LOGIN: {
		/** Longest DM (normalised) the deterministic trigger considers; longer text goes to the orc */
		MAX_TRIGGER_LENGTH: 60,
		/** How far back an owner message may ask for the login the orc's skill starts */
		EVIDENCE_LOOKBACK_MS: 30 * 60 * 1000,
		/** Owner messages read for that evidence */
		EVIDENCE_MAX_MESSAGES: 50,
	},
	/** Claude Code facts */
	CLAUDE: {
		OAUTH_TOKEN_ENV: 'CLAUDE_CODE_OAUTH_TOKEN',
		API_KEY_ENV: 'ANTHROPIC_API_KEY',
		CONFIG_DIR_ENV: 'CLAUDE_CONFIG_DIR',
		/** `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`) */
		CONFIG_FILE: '.claude.json',
		DATA_DIR: '.claude',
		CREDENTIALS_FILE: '.credentials.json',
		/** macOS keychain item Claude Code stores its login under */
		KEYCHAIN_SERVICE: 'Claude Code-credentials',
		/** Claude Code approves a custom API key by its last N characters */
		API_KEY_APPROVAL_SUFFIX_LENGTH: 20,
		API_KEY_PREFIX: 'sk-ant-',
		/** Endpoint used to check a pasted Anthropic API key */
		API_KEY_CHECK_URL: 'https://api.anthropic.com/v1/models',
		API_VERSION: '2023-06-01',
		API_KEY_CHECK_TIMEOUT_MS: 10_000,
		/**
		 * Live sign-in probe: one tiny print-mode turn. `claude auth status`
		 * only reports whether a credential is *stored* (an expired or revoked
		 * login still says loggedIn), so it cannot see an expiry; a real turn
		 * answers "Not logged in · Please run /login" / "OAuth token revoked"
		 * when the login is gone. No session file is written.
		 */
		PROBE_ARGS: ['-p', 'Reply with the single word OK.', '--model', 'haiku', '--no-session-persistence', '--strict-mcp-config'] as readonly string[],
		/**
		 * More of the owner's own Claude Code accounts on this machine, each
		 * with its own config dir (`CLAUDE_CONFIG_DIR`) and login, used as
		 * runtime fallbacks (`claude-code@<name>`). Issue #942.
		 */
		/**
		 * Retiring the Claude sign-in tokens older Crewly versions saved
		 * (claude-token-migration.service.ts).
		 */
		TOKEN_MIGRATION: {
			/** Bookkeeping under CREWLY_HOME (no credential in it) */
			STATE_FILE: 'claude-token-migration.json',
			/** First run after the backend starts */
			START_DELAY_MS: 60_000,
			/** How often saved tokens are re-checked (a login done by hand is noticed) */
			RUN_INTERVAL_MS: 60 * 60_000,
		},
		ACCOUNTS: {
			/** Directory under CREWLY_HOME holding one config dir per account */
			DIR: 'claude-accounts',
			/** Separator of a fallback chain entry: `claude-code@work` */
			TARGET_SEPARATOR: '@',
			/** Account names: lower-case letters, digits, `-`, `_` */
			NAME_PATTERN: /^[a-z0-9][a-z0-9_-]{0,31}$/,
			/** Words that cannot be account names (they read as part of "claude code account …") */
			RESERVED_NAMES: ['code', 'cli', 'account', 'accounts', 'default', 'claude'] as readonly string[],
			/** Claude's user settings file, copied from the default login when an account is created */
			SETTINGS_FILE: 'settings.json',
			/** `.claude.json` keys copied from the default login (the owner's own earlier answers) */
			COPIED_CONFIG_KEYS: ['hasCompletedOnboarding', 'bypassPermissionsModeAccepted', 'theme'] as readonly string[],
		},
	},
	/** Codex CLI facts */
	CODEX: {
		HOME_ENV: 'CODEX_HOME',
		HOME_DIR: '.codex',
		AUTH_FILE: 'auth.json',
		/**
		 * Launch flag that keeps a Codex TUI off the shared background
		 * `codex app-server` daemon (0.157+). Without it every Codex agent on a
		 * machine ran its shell commands inside the one daemon the first agent
		 * started, so they all carried that agent's CREWLY_SESSION_NAME.
		 */
		NO_DAEMON_FLAG: '--no-daemon',
		/** Flags that already pick the app server themselves (leave the command alone) */
		APP_SERVER_SELECT_FLAGS: ['--no-daemon', '--remote'] as readonly string[],
		/** Timeout for `codex --help` when checking that the flag exists */
		HELP_PROBE_TIMEOUT_MS: 10_000,
		/** A Codex without the flag is re-checked after this long (it may be upgraded) */
		NO_DAEMON_PROBE_RETRY_MS: 10 * 60 * 1000,
	},
	/** Antigravity CLI facts (API key only; see ANTIGRAVITY_CONSTANTS) */
	ANTIGRAVITY: {
		/** Login source when Crewly holds the key */
		STORED_KEY_SOURCE: 'crewly-api-key',
		/** Longest installer script accepted (the official one is ~8 KB) */
		INSTALL_SCRIPT_MAX_BYTES: 256 * 1024,
		/** Timeout for downloading the installer script */
		INSTALL_SCRIPT_FETCH_TIMEOUT_MS: 30_000,
		/** Shell the official Unix installer is written for */
		INSTALL_SHELL: 'bash',
		/** PowerShell executable used to run the official Windows installer */
		WINDOWS_INSTALL_SHELL: 'powershell.exe',
		/** Non-interactive flags for running the downloaded install.ps1 file */
		WINDOWS_INSTALL_SHELL_ARGS: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'] as readonly string[],
	},
	/** Gemini CLI facts (detect only) */
	GEMINI: {
		OAUTH_CREDS_FILE: '.gemini/oauth_creds.json',
		KEY_ENV: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'] as readonly string[],
	},
	/** System tools Crewly needs (tmux is not one: sessions use node-pty) */
	SYSTEM_TOOLS: {
		JQ: {
			ID: 'jq',
			INSTALL_HINT_MACOS: 'brew install jq',
			INSTALL_HINT_LINUX: 'sudo apt-get install -y jq   (Fedora: sudo dnf install -y jq)',
			INSTALL_HINT_WINDOWS: 'winget install jqlang.jq   (then open a new terminal)',
		},
	},
	/** Orchestrator config under the Crewly home dir (same file StorageService uses) */
	ORCHESTRATOR_CONFIG_SEGMENTS: ['teams', 'orchestrator', 'config.json'] as readonly string[],
	/** Web setup page opened by `crewly onboard --web` */
	WEB_SETUP_PATH: '/setup',
} as const;

/**
 * First-run checklist and starter teams (specs/onboarding-harness-login.md,
 * Phase 3): harness → first team → first task → Cloud → Slack.
 */
export const ONBOARDING_CONSTANTS = {
	/** Checklist state (dismissed flag, blank choice, first-task record) under the Crewly home dir */
	STATE_FILE: 'onboarding.json',
	/** Checklist step ids, in display order */
	STEP_IDS: {
		HARNESS: 'harness',
		TEAM: 'team',
		FIRST_TASK: 'first_task',
		CLOUD: 'cloud',
		SLACK: 'slack',
	},
	STEP_ORDER: ['harness', 'team', 'first_task', 'cloud', 'slack'] as readonly string[],
	/** Starter id of "Blank": the orchestrator only, no team */
	BLANK_STARTER_ID: 'blank',
	/** Display copy for the Blank starter (templates carry their own) */
	BLANK_STARTER: {
		NAME: 'Blank',
		LABEL: 'Blank',
		TAGLINE: 'Just the Orc (the orchestrator), no team yet. Ask the Orc to put a team together when you need one.',
		SUGGESTIONS: [
			'Help me think: which of the things I repeat every week could an AI team take over?',
			'I want to start a small project. Ask me a few questions first, then suggest the team I need.',
			'Tell me what you can do, with 3 examples I could start today.',
		] as readonly string[],
	},
	/** Longest first task accepted */
	FIRST_TASK_MAX_LENGTH: 4000,
	/** First line of the message the orchestrator receives for a first task */
	FIRST_TASK_HEADER: '[Initial setup · first task]',
	/** Chat metadata `source` of a first task sent from setup */
	FIRST_TASK_SOURCE: 'onboarding_first_task',
	/** Query parameter that opens `/setup` at a step (e.g. `/setup?step=cloud`) */
	WEB_STEP_QUERY: 'step',
	/** Crewly Cloud sign-in that works from a phone */
	CLOUD: {
		/** Cloud auth route that starts Google sign-in and redirects back with ?token=&refreshToken= */
		GOOGLE_START_PATH: '/api/cloud/google/start',
		/** Portal page that shows the token + refresh token for copy-paste */
		CLI_TOKEN_PATH: '/cloud/cli-token',
		/** The web app's callback page that hands the token to this backend */
		WEB_CALLBACK_PATH: '/auth/callback',
		/** Portal base URL (env: CLOUD_CONSOLE_URL) */
		get CONSOLE_URL(): string {
			return process.env['CLOUD_CONSOLE_URL'] || brandUrl('https://crewlyai.com');
		},
	},
} as const;

/**
 * Solution bundles: sellable team templates that deploy a whole working
 * setup in one step (specs/solution-bundles.md).
 */
export const BUNDLE_CONSTANTS = {
	/** The only manifest schema version this engine understands */
	SCHEMA_VERSION: 1,
	/** Deployment state per template, under the Crewly home dir */
	STATE_DIR: 'bundles',
	/** Key of the team built from the template's own `roles` */
	MAIN_TEAM_KEY: 'main',
	/** Joins template id and team key into the id of an extra team */
	TEAM_ID_SEPARATOR: '--',
	/** Extra template directories (path-delimited), e.g. Crewly Pro's config/templates */
	TEMPLATE_DIRS_ENV: 'CREWLY_TEMPLATE_DIRS',
	/** Bundle status that may be deployed without `allowDraft` */
	STATUS: { READY: 'ready', DRAFT: 'draft' },
	/** Apply steps, in the order they run */
	STEP_IDS: {
		TEAM: 'team',
		NORMS: 'norms',
		SKILLS: 'skills',
		CONNECTORS: 'connectors',
		SLACK: 'slack',
		SCHEDULES: 'schedules',
		FIRST_WEEK: 'first_week',
	},
	STEP_ORDER: ['team', 'norms', 'skills', 'connectors', 'slack', 'schedules', 'first_week'] as readonly string[],
	/** Owner-facing step labels */
	STEP_LABELS: {
		team: 'Set up the team',
		norms: 'Write team norms and SOPs',
		skills: 'Install skills',
		connectors: 'Check the services to connect',
		slack: 'Create Slack channels',
		schedules: 'Schedule recurring tasks',
		first_week: 'Plan the first week of work',
	} as Readonly<Record<string, string>>,
	/** Why a step is waiting (status `pending`) */
	PENDING_REASONS: {
		SLACK_NOT_CONNECTED: 'slack_not_connected',
		BACKEND_NOT_RUNNING: 'backend_not_running',
		CONNECTORS_MISSING: 'connectors_missing',
	},
	/** Why a step did not run (status `skipped`) */
	SKIP_REASONS: {
		TEAM_FAILED: 'team_failed',
		NOTHING_TO_DO: 'nothing_to_do',
	},
	/** Timezone of schedules and first-week tasks when the bundle names none */
	DEFAULT_TIMEZONE: 'Asia/Shanghai',
	/** Time of day a later first-week task is handed over when it names none */
	DEFAULT_FIRST_WEEK_TIME: '09:00',
	/** Last day (0-based) a first-week task may be scheduled on */
	MAX_FIRST_WEEK_DAY: 6,
	/** Chat metadata `source` of a first-week task */
	FIRST_WEEK_SOURCE: 'bundle_first_week',
	/** First line of a first-week task the orchestrator receives */
	FIRST_WEEK_HEADER: '[Solution bundle · week one]',
	/** How often the backend delivers due first-week tasks and resumes waiting deployments */
	TICK_INTERVAL_MS: 5 * 60 * 1000,
	/** How often `crewly deploy-bundle` polls a running backend's job */
	CLI_POLL_INTERVAL_MS: 1500,
	/** How long `crewly deploy-bundle` waits for a running backend's job */
	CLI_JOB_TIMEOUT_MS: 10 * 60 * 1000,
	/** Owner-facing connections page; `?platform=<id>` opens a connector */
	CONNECTIONS_PATH: '/connections',
	/** Connector ids a bundle may require (the /connections cards) */
	CONNECTOR_IDS: ['google-workspace', 'canva', 'whatsapp', 'slack', 'microsoft-todo', 'telegram', 'discord', 'google-chat'] as readonly string[],
	/** Google products a bundle may name on `google-workspace` */
	GOOGLE_PRODUCTS: ['gmail', 'calendar', 'drive'] as readonly string[],
	/** Hosted server tiers (ops/marketing/2026-09-template-deploy/00-plan.md §3) */
	SERVER_TIERS: ['entry', 'standard', 'advanced'] as readonly string[],
	/** Placeholders the engine fills without a question */
	BUILTIN_PLACEHOLDERS: ['team_name', 'lead_name'] as readonly string[],
	/** Longest accepted answer */
	MAX_ANSWER_LENGTH: 2000,
	/** Joins a multi-select answer when it fills a placeholder */
	MULTISELECT_JOINER: '、',
	/** Norm written from the bundle's review points */
	REVIEW_POINTS_NORM_ID: 'owner-review-points',
	/** Norms / SOP folders inside a team directory (see get-team-norms, get-sops) */
	NORMS_DIR: 'norms',
	SOPS_DIR: 'sops',
	/** Default SOP category folder */
	DEFAULT_SOP_CATEGORY: 'team',
} as const;

/** License status type */
export type CloudLicenseStatus = (typeof CLOUD_AUTH_CONSTANTS.LICENSE_STATUS)[keyof typeof CLOUD_AUTH_CONSTANTS.LICENSE_STATUS];

/**
 * On-demand skill setup (specs/skill-auto-install.md).
 *
 * A skill's `skill.json` may declare a `setup` block (system commands, files
 * such as models, Python packages). The setup runner performs it idempotently;
 * `find-skill` / `install-skill` let an agent find and install an official
 * skill, with its dependencies, as a background job.
 */
export const SKILL_SETUP_CONSTANTS = {
	/** Directory under the Crewly home for setup state (locks) */
	STATE_DIR: 'skill-setup',
	/** Subdirectory of STATE_DIR holding one lock file per skill */
	LOCKS_SUBDIR: 'locks',
	/** Directory under the Crewly home for per-skill setup logs */
	LOG_DIR: 'logs/skill-setup',
	/** Directory under the Crewly home for Crewly-managed binaries (e.g. whisper-cli on Linux) */
	BIN_DIR: 'bin',
	/** Directory under the Crewly home for per-skill Python virtualenvs (`venv/<name>`) */
	VENV_DIR: 'venv',
	/** Directories always searched for commands, after the process PATH */
	EXTRA_COMMAND_DIRS: ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'],
	/** Where Homebrew lives when it is not on PATH */
	BREW_CANDIDATES: ['/opt/homebrew/bin/brew', '/usr/local/bin/brew', '/home/linuxbrew/.linuxbrew/bin/brew'],
	/** File whose presence marks a Debian-family Linux (apt-get available) */
	DEBIAN_MARKER_FILE: '/etc/debian_version',
	/** Timeout for a check command (`bash -c`, venv import probe) */
	CHECK_TIMEOUT_MS: 30_000,
	/** Timeout for one package-manager install (brew / apt-get / pip) */
	PACKAGE_INSTALL_TIMEOUT_MS: 30 * 60 * 1000,
	/** Timeout for a skill-provided install script (may build from source) */
	SCRIPT_INSTALL_TIMEOUT_MS: 45 * 60 * 1000,
	/** Abort a download that receives no bytes for this long */
	DOWNLOAD_STALL_TIMEOUT_MS: 2 * 60 * 1000,
	/** Log download progress every this many percent */
	DOWNLOAD_PROGRESS_STEP_PERCENT: 10,
	/** Extra free space required beyond a file's size before downloading it (fraction) */
	DOWNLOAD_FREE_SPACE_MARGIN: 0.1,
	/** How often a waiting setup re-checks another process's lock */
	LOCK_POLL_MS: 2_000,
	/** How long a setup waits for another process's lock before giving up */
	LOCK_WAIT_MS: 60 * 60 * 1000,
	/** A lock older than this is treated as abandoned even if its pid is alive (pid reuse) */
	LOCK_STALE_MS: 2 * 60 * 60 * 1000,
	/** Keep this many characters of output per install job (tail) */
	JOB_LOG_MAX_CHARS: 20_000,
	/** Forget finished install jobs after this long */
	JOB_RETENTION_MS: 24 * 60 * 60 * 1000,
	/** Minutes quoted to the user when a skill declares setup but no estimate */
	DEFAULT_ESTIMATED_MINUTES: 3,
	/** Maximum candidates `find-skill` returns */
	FIND_MAX_RESULTS: 8,
	/** Candidates whose setup state is probed (checks only) per `find-skill` call */
	FIND_PROBE_LIMIT: 3,
	/** Registry authors whose entries in an official registry count as official */
	OFFICIAL_AUTHORS: ['Crewly Team', 'crewly', 'Crewly'],
	/** How far back an owner "yes" counts for `--approved-by-owner` (ms) */
	OWNER_APPROVAL_LOOKBACK_MS: 2 * 60 * 60 * 1000,
	/** Agents writing their own skills (`create-skill`) */
	AUTHORING: {
		/** Longest skill id */
		MAX_ID_LENGTH: 64,
		/** An existing skill covering at least this share (0–1, see `overlapScore`) of a new skill is an overlap */
		OVERLAP_MIN_SCORE: 0.6,
		/** Most overlapping skills listed */
		OVERLAP_MAX_LISTED: 4,
		/** Version a new skill starts at */
		INITIAL_VERSION: '0.1.0',
		/** Category when none is given */
		DEFAULT_CATEGORY: 'custom',
		/** File recording who created the skill and why it is not part of an existing one */
		RECORD_FILE: '.crewly-authoring.json',
		/** Time limit of `bash -n` and of the skill's own execute.test.sh (ms) */
		SYNTAX_TIMEOUT_MS: 10_000,
		TEST_TIMEOUT_MS: 60_000,
		/** Tail of the test output kept in the check result (chars) */
		TEST_OUTPUT_TAIL: 1500,
	},
	/** Installing a skill from any GitHub repo (`install-skill --repo owner/name/path@ref`) */
	GITHUB: {
		API_BASE: 'https://api.github.com',
		RAW_BASE: 'https://raw.githubusercontent.com',
		/** Timeout of one request (ms) */
		REQUEST_TIMEOUT_MS: 20_000,
		/** Most files a skill folder may hold */
		MAX_FILES: 200,
		/** Largest total size of a skill folder (bytes) */
		MAX_TOTAL_BYTES: 5 * 1024 * 1024,
		/** Prefix of the local id of a skill installed from GitHub */
		ID_PREFIX: 'gh-',
		/** File written into the installed folder: where it came from, the pinned commit, the checksum */
		SOURCE_FILE: '.crewly-source.json',
		/** Env var with a GitHub token (optional: raises the API rate limit, reads private repos) */
		TOKEN_ENV: 'GITHUB_TOKEN',
	},
	/** Chat conversation id used for install-completion system events */
	COMPLETION_CONVERSATION_ID: 'system',
	/** Header lines that open the completion message the requesting agent receives */
	COMPLETION_HEADERS: {
		SUCCEEDED: '[SKILL INSTALLED]',
		FAILED: '[SKILL INSTALL FAILED]',
	},
	/**
	 * Words that map a user's phrasing onto the vocabulary skills are tagged
	 * with, for `find-skill` ranking ("voice message" should find a
	 * transcription skill even though no skill is tagged "voice").
	 */
	QUERY_SYNONYMS: {
		voice: ['audio', 'speech', 'transcribe'],
		recording: ['audio', 'transcribe'],
		speech: ['audio', 'transcribe'],
		m4a: ['audio', 'transcribe'],
		mp3: ['audio', 'transcribe'],
		wav: ['audio', 'transcribe'],
		ogg: ['audio', 'transcribe'],
		aac: ['audio', 'transcribe'],
		opus: ['audio', 'transcribe'],
		mp4: ['video', 'audio', 'transcribe'],
		mov: ['video', 'audio', 'transcribe'],
		video: ['audio', 'transcribe'],
		transcript: ['transcribe'],
		transcription: ['transcribe'],
		dictation: ['audio', 'transcribe'],
		'语音': ['audio', 'transcribe'],
		'录音': ['audio', 'transcribe'],
		'转写': ['transcribe'],
		'转文字': ['transcribe'],
		'音频': ['audio'],
		'视频': ['video'],
		document: ['pdf'],
		'文档': ['pdf', 'document'],
		report: ['pdf'],
	} as Readonly<Record<string, readonly string[]>>,
} as const;

/**
 * Unified conversation log (specs/unified-conversations-cloud-store.md §A).
 * Column vocabularies for the first-class copies of what used to live only
 * in `chat_messages.metadata`.
 */
export const CHAT_SEARCH_CONSTANTS = {
	/** Default number of hits */
	DEFAULT_LIMIT: 10,
	/** Most hits one search returns */
	MAX_LIMIT: 30,
	/** Characters of a message kept in a hit */
	SNIPPET_CHARS: 300,
	/** Most keywords used (extra words are ignored) */
	MAX_TERMS: 6,
} as const;

export const CONVERSATION_LOG_CONSTANTS = {
	/** `chat_messages.source` values — which surface a message belongs to. */
	SOURCES: ['slack', 'crewly-chat', 'cloud-talk', 'google-chat', 'telegram', 'whatsapp', 'system', 'runtime'],
	/** `chat_messages.direction` values: to an agent, from an agent, or neither. */
	DIRECTIONS: ['in', 'out', 'internal'],
	/** `chat_messages.sender_kind` values. */
	SENDER_KINDS: ['owner', 'agent', 'human', 'system'],
	/** Channel id prefixes of messenger conversations (legacy rows carry no reliable source tag). */
	CHANNEL_PREFIXES: {
		SLACK: 'slack-',
		WHATSAPP: 'whatsapp-',
		TELEGRAM: 'telegram-',
		GOOGLE_CHAT: 'gchat-',
	},
	/** Rows rewritten per transaction when backfilling legacy rows. */
	BACKFILL_BATCH_SIZE: 2000,
	/** How far back DM replies are filed in their Slack thread at boot (14 days). */
	DM_REPLY_REPAIR_MS: 14 * 24 * 60 * 60 * 1000,
	/** Default / maximum page size of the per-agent timeline. */
	TIMELINE_DEFAULT_LIMIT: 50,
	TIMELINE_MAX_LIMIT: 200,
} as const;

/**
 * Machine → Cloud conversation upload (specs/unified-conversations-cloud-store.md §B).
 * The wire contract itself lives in `services/cloud/conversation-ingest.contract.ts`.
 */
export const CONVERSATION_SYNC_CONSTANTS = {
	/** Kill switch: `CREWLY_CONVERSATION_SYNC=0` (or `off` / `false`) stops uploading. */
	ENV_SWITCH: 'CREWLY_CONVERSATION_SYNC',
	/** The spec's name for the same switch (`CREWLY_CLOUD_CONVERSATIONS=off`); honoured too. */
	ENV_SWITCH_ALT: 'CREWLY_CLOUD_CONVERSATIONS',
	/** Flush when this many messages are waiting. */
	BATCH_MAX_MESSAGES: 50,
	/** Flush when the batch reaches this many bytes of JSON (before gzip). */
	BATCH_MAX_BYTES: 256 * 1024,
	/** Flush a partial batch after it has waited this long (ms). */
	BATCH_MAX_WAIT_MS: 2_000,
	/** Periodic wake-up even without new messages (ms). */
	TICK_INTERVAL_MS: 10_000,
	/** First retry delay after a failure (ms); doubles up to the max. */
	BACKOFF_INITIAL_MS: 1_000,
	/** Longest retry delay after repeated failures (ms) — 5 min. */
	BACKOFF_MAX_MS: 5 * 60 * 1000,
	/** Retry interval while Cloud has no ingest endpoint (404) or refused sync (403) — 1 h. */
	UNAVAILABLE_RETRY_MS: 60 * 60 * 1000,
	/** Rows read from chat_messages per backfill page. */
	BACKFILL_PAGE_SIZE: 500,
	/** Largest backfill request (bytes of JSON before gzip); Cloud accepts 8 MB inflated. */
	BACKFILL_BATCH_MAX_BYTES: 4 * 1024 * 1024,
	/** At most one backfill request per this many ms (live batches go first). */
	BACKFILL_MIN_INTERVAL_MS: 1_000,
	/** Retention assumed until Cloud reports one (days) — the free plan's window. */
	DEFAULT_RETENTION_DAYS: 7,
	/** Largest outbox kept while disconnected; older rows are dropped with a gap marker. */
	OUTBOX_MAX_ROWS: 200_000,
	/** Outbox rows older than this are dropped (ms) — the longest plan window, 90 days. */
	OUTBOX_MAX_AGE_MS: 90 * 24 * 60 * 60 * 1000,
	/** Timeout of one ingest request (ms). */
	REQUEST_TIMEOUT_MS: 30_000,
	/** `cloud_sync_state` keys. */
	STATE_KEYS: {
		ACCOUNT_ID: 'accountId',
		BACKFILL_DONE_AT: 'backfillDoneAt',
		BACKFILL_CURSOR: 'backfillCursor',
		BACKFILL_RETENTION_DAYS: 'backfillRetentionDays',
		RETENTION_DAYS: 'retentionDays',
		NOTICE_SENT_AT: 'noticeSentAt',
		GAP_AT: 'gapAt',
		LAST_INGEST_AT: 'lastIngestAt',
	},
	/** One-time owner DM (O1) when history starts syncing. `{device}` is replaced. */
	NOTICE_TEXT:
		'Heads up: your conversations with agents on {device} now also sync to Crewly Cloud, so you can see every machine and every channel from your phone. ' +
		'Free keeps 7 days, Pro keeps 90 days; message text is stored encrypted in Cloud, and files stay on this machine.',
} as const;

/**
 * Cloud Talk (specs/unified-conversations-cloud-store.md §D.3, Phase 3): the
 * owner talks to an agent from the Crewly Cloud portal; Cloud pushes a
 * `talk_message` through the relay and this machine records it in the
 * agent's DM (source `cloud-talk`) and wakes the agent.
 */
export const CLOUD_TALK_CONSTANTS = {
	/** Relay message `type` Cloud pushes for a Talk message. */
	RELAY_MESSAGE_TYPE: 'talk_message',
	/** Capability advertised to Cloud (heartbeat + uploads) once the handler runs. */
	CAPABILITY: 'talk_message',
	/** `GET <path>/:messageId?instanceId=` fetches the text; `POST <path>/:messageId/failed` refuses it. */
	MESSAGE_PATH: '/api/cloud/conversations/talk',
	/** Delays before retrying a failed fetch (ms); Cloud re-pushes after 5 min anyway. */
	FETCH_RETRY_DELAYS_MS: [1_000, 5_000, 15_000],
	/** Timeout of one Cloud call (ms). */
	REQUEST_TIMEOUT_MS: 15_000,
	/** How often the uploader re-sends this machine's agent roster (ms). */
	ROSTER_INTERVAL_MS: 5 * 60 * 1000,
	/** Display name of the orchestrator in the roster (same as its Slack app). */
	ORCHESTRATOR_DISPLAY_NAME: 'Crewly Orc',
	/** Ticket-intake origin for a Talk message (the portal). */
	INTAKE_ORIGIN: 'portal',
} as const;

/**
 * Talk voice transcription (specs/2026-10-04-talk-whisper-transcribe.md, #1074):
 * the portal Talk page records a short clip, sends it over the relay to the
 * machine of the agent being talked to, and this machine transcribes it with
 * whisper.cpp — the same engine, binary and model the `transcribe-audio` skill
 * uses. Nothing is sent to the agent here: the text goes back to the phone for
 * the owner to check.
 */
export const TALK_TRANSCRIBE_CONSTANTS = {
	/** Skill whose setup block installs ffmpeg + whisper-cli + the model. */
	SKILL_ID: 'transcribe-audio',
	/** Capability advertised to Cloud (heartbeat) while whisper is ready. */
	CAPABILITY: 'talk_whisper',
	/** Model file (large-v3-turbo q5_0), same as the skill. */
	MODEL_FILENAME: 'ggml-large-v3-turbo-q5_0.bin',
	/** Model directories, in the skill's lookup order (after FLOPOST_WHISPER_MODEL). Relative to the home dir. */
	MODEL_DIRS: ['.flopost/whisper', '.cache/whisper-models'],
	/** whisper-cli locations before PATH, in the skill's order (after FLOPOST_WHISPER_BIN). Relative to the home dir. */
	HOME_BIN_CANDIDATES: ['.flopost/whisper/whisper-cli'],
	/** whisper.cpp CLI binary name. */
	WHISPER_BINARY: 'whisper-cli',
	/** ffmpeg binary name. */
	FFMPEG_BINARY: 'ffmpeg',
	/**
	 * Largest clip accepted, in bytes of encoded audio. The relay refuses a
	 * send body over 1 MiB and the clip travels base64 (4/3) inside it, so
	 * 640 KiB of audio leaves room for the envelope.
	 */
	MAX_AUDIO_BYTES: 640 * 1024,
	/** Longest clip accepted (s). The phone stops recording here too. */
	MAX_DURATION_SEC: 90,
	/** Whole request deadline, including the wait for the one-at-a-time slot (ms). */
	REQUEST_TIMEOUT_MS: 45_000,
	/** Requests allowed to wait behind the running one; more are refused as `busy`. */
	MAX_QUEUE: 3,
	/** Sample rate whisper.cpp wants. */
	SAMPLE_RATE: 16_000,
	/** Bytes per second of 16 kHz mono 16-bit PCM (for the duration of the WAV). */
	WAV_BYTES_PER_SEC: 32_000,
	/** WAV header size (bytes) left off when measuring the duration. */
	WAV_HEADER_BYTES: 44,
	/** Threads for whisper-cli: CPU count minus this, never below MIN_THREADS. */
	THREADS_RESERVED: 2,
	MIN_THREADS: 4,
	/** First sentence of the initial prompt: biases whisper to Simplified Chinese punctuation and script. */
	PROMPT_PREFIX: '以下是普通话的句子。',
	/** Owner glossary always in the vocabulary prompt. */
	GLOSSARY: ['Crewly', 'CE', 'Crewly Cloud', 'Slack'],
	/** Upper bound on the vocabulary part of the prompt (characters); whisper keeps ~224 prompt tokens. */
	MAX_VOCAB_CHARS: 400,
	/** Language hints the caller may pass (`auto` = whisper detects; zh/en mixed works). */
	LANGUAGES: ['auto', 'zh', 'en'],
	/** Audio container types accepted, mapped to the temp file extension ffmpeg sees. */
	MIME_EXTENSIONS: {
		'audio/mp4': 'm4a',
		'audio/aac': 'aac',
		'audio/x-m4a': 'm4a',
		'audio/m4a': 'm4a',
		'audio/webm': 'webm',
		'audio/ogg': 'ogg',
		'audio/wav': 'wav',
		'audio/x-wav': 'wav',
		'audio/mpeg': 'mp3',
	} as Readonly<Record<string, string>>,
	/** Temp dir prefix (under the OS temp dir); removed after every request. */
	TEMP_PREFIX: 'crewly-talk-stt-',
	/** Error codes the phone reacts to (any of them = fall back to on-device recognition). */
	CODES: {
		WHISPER_UNAVAILABLE: 'whisper_unavailable',
		TOO_LONG: 'too_long',
		TIMEOUT: 'timeout',
		FAILED: 'failed',
		BUSY: 'busy',
		INVALID_AUDIO: 'invalid_audio',
		OWNER_ONLY: 'owner_only',
	},
} as const;

/**
 * "Waiting on you" synced to Crewly Cloud (specs/unified-conversations-cloud-store.md §F, Phase 5):
 * tickets in 待验收 are uploaded as text snapshots; the owner's accept /
 * send-back from the portal comes back as a `waiting_action` relay push.
 */
export const WAITING_SYNC_CONSTANTS = {
	/** Machine → Cloud snapshot upload. */
	INGEST_PATH: '/api/cloud/conversations/waiting/ingest',
	/** `GET <path>/:actionId?instanceId=` fetches an action; `POST <path>/:actionId/result` reports it. */
	ACTIONS_PATH: '/api/cloud/conversations/waiting/actions',
	/** Relay message `type` Cloud pushes for an owner action. */
	RELAY_MESSAGE_TYPE: 'waiting_action',
	/** Capability advertised to Cloud (heartbeat + uploads) once the action handler runs. */
	CAPABILITY: 'waiting_actions',
	/** Gather ticket changes this long before uploading (ms). */
	DEBOUNCE_MS: 2_000,
	/** Recompute the set this often and upload when it changed (catches WorkItem-driven changes) (ms). */
	CHECK_INTERVAL_MS: 30_000,
	/** Full snapshot (Cloud drops anything not in it) at least this often (ms). */
	FULL_SYNC_INTERVAL_MS: 5 * 60 * 1000,
	/** Backoff after a failed upload: first delay and cap (ms). */
	BACKOFF_INITIAL_MS: 5_000,
	BACKOFF_MAX_MS: 5 * 60 * 1000,
	/** 404 / 503 / 400 from Cloud: try again after this long (ms). */
	UNAVAILABLE_RETRY_MS: 60 * 60 * 1000,
	/** Timeout of one Cloud call (ms). */
	REQUEST_TIMEOUT_MS: 15_000,
	/** Longest title / excerpt sent (chars; Cloud truncates beyond its own limits too). */
	MAX_TITLE_CHARS: 500,
	MAX_EXCERPT_CHARS: 2_000,
	/** Longest conversation ref sent with an item (longer ones are left out). */
	MAX_THREAD_REF_CHARS: 200,
	/** Delays before retrying a failed action fetch (ms); Cloud re-pushes after 5 min anyway. */
	FETCH_RETRY_DELAYS_MS: [1_000, 5_000, 15_000],
	/** Actions already carried out are remembered this long, so a re-push only re-reports (ms). */
	DONE_ACTIONS_TTL_MS: 24 * 60 * 60 * 1000,
	/** Most remembered actions. */
	DONE_ACTIONS_MAX: 500,
} as const;

// Type helpers
export type AgentStatus =
	(typeof CREWLY_CONSTANTS.AGENT_STATUSES)[keyof typeof CREWLY_CONSTANTS.AGENT_STATUSES];
export type WorkingStatus =
	(typeof CREWLY_CONSTANTS.WORKING_STATUSES)[keyof typeof CREWLY_CONSTANTS.WORKING_STATUSES];
export type RuntimeType = (typeof RUNTIME_TYPES)[keyof typeof RUNTIME_TYPES];
export type AgentId = string; // Agent identifier type for heartbeat service

/**
 * Secret redaction for persisted terminal output (session logs, scrub of old
 * logs and shell history). See utils/secret-redactor.
 */
export const SECRET_REDACTION_CONSTANTS = {
	/**
	 * Secret variable names masked in `NAME=value` even if the generic suffix
	 * rule (utils/secret-env isSecretEnvKey) ever changed. Upper-case.
	 */
	KNOWN_SECRET_ENV_NAMES: [
		'GEMINI_API_KEY',
		'GOOGLE_GENERATIVE_AI_API_KEY',
		'OPENAI_API_KEY',
		'ANTHROPIC_API_KEY',
		'DEEPSEEK_API_KEY',
		'QWEN_API_KEY',
		'KIMI_API_KEY',
		'GLM_API_KEY',
		'MINIMAX_API_KEY',
		'OPENROUTER_API_KEY',
		'CLAUDE_CODE_OAUTH_TOKEN',
		'SLACK_BOT_TOKEN',
		'SLACK_APP_TOKEN',
		'SLACK_USER_TOKEN',
		'SLACK_SIGNING_SECRET',
		'CREWLY_API_TOKEN',
		// The per-session agent badge (#999). Its name avoids TOKEN on purpose
		// (Codex strips such variables), so the suffix rule would miss it.
		'CREWLY_AGENT_BADGE',
	] as readonly string[],
	/** Name families masked in `NAME=value` (tested against the upper-cased name). */
	SECRET_NAME_PATTERNS: [/^SLACK_\w*_TOKEN$/, /^CREWLY_\w*_TOKEN$/, /(?:^|_)PRIVATE_KEY$/] as readonly RegExp[],
	/**
	 * Longest whitespace-free tail the streaming redactor holds back between
	 * chunks before it forces a cut. Far above any credential's length.
	 */
	MAX_CARRY_CHARS: 4096,
	/** Tail kept after a forced cut — above any credential's length (≈250 chars). */
	MIN_FORCED_CARRY_CHARS: 512,
} as const;

/**
 * Shell history is kept off in agent PTYs: whatever an agent shell runs
 * (and anything Crewly types into it) must never land in ~/.bash_history or
 * ~/.zsh_history. Two layers:
 *
 * - SPAWN_ENV is merged into every PTY's spawn environment. It works for a
 *   shell whose rc files leave these alone.
 * - DISABLE_COMMAND is typed (space-prefixed) as the first line of the
 *   runtime init sequence, after the rc files ran — macOS /etc/zshrc
 *   unconditionally sets HISTFILE, which beats the spawn env. `unset HISTFILE`
 *   stops bash and zsh from ever writing a history file; bash additionally
 *   turns history recording off.
 *
 * HISTSIZE / HISTFILESIZE are deliberately NOT set to 0: when a user's
 * ~/.bashrc re-points HISTFILE at ~/.bash_history but leaves HISTFILESIZE
 * alone, bash truncates that file to HISTFILESIZE (defaulting to HISTSIZE)
 * lines — an inherited 0 would wipe the user's own history.
 */
export const SHELL_HISTORY_CONSTANTS = {
	/** Env merged into every PTY spawn (callers' own env still wins). */
	SPAWN_ENV: {
		/** bash + zsh: where history is written — nowhere */
		HISTFILE: '/dev/null',
		/** zsh: number of lines saved to HISTFILE */
		SAVEHIST: '0',
		/** bash: lines starting with a space are not recorded */
		HISTCONTROL: 'ignorespace',
	} as Readonly<Record<string, string>>,
	/** POSIX-shell line typed first into an agent shell (bash, zsh, sh, dash, ksh). */
	DISABLE_COMMAND:
		'unset HISTFILE; if [ -n "$ZSH_VERSION" ]; then setopt HIST_IGNORE_SPACE; SAVEHIST=0; elif [ -n "$BASH_VERSION" ]; then set +o history; fi',
	/** fish: an empty fish_history keeps history in memory only. */
	FISH_DISABLE_COMMAND: "set -g fish_history ''",
	/** Shells that understand DISABLE_COMMAND (basename of $SHELL). */
	POSIX_SHELLS: ['bash', 'zsh', 'sh', 'dash', 'ksh', 'mksh'] as readonly string[],
	/** Prefix for every line Crewly types into a shell (kept out of history by ignorespace / HIST_IGNORE_SPACE). */
	TYPED_LINE_PREFIX: ' ',
} as const;

/** One-time scrub of secrets already on disk (`crewly security scrub-logs`). */
export const SECRET_SCRUB_CONSTANTS = {
	/** Shell history files (relative to the user's home) that are scrubbed */
	SHELL_HISTORY_FILES: ['.bash_history', '.zsh_history', '.sh_history', '.history'] as readonly string[],
	/** settings.json under CREWLY_HOME, whose apiKeys are masked by exact value */
	SETTINGS_FILE: 'settings.json',
} as const;

/**
 * Owner-facing Upgrade / Restart controls in the dashboard
 * (specs/2026-10-01-upgrade-restart-controls.md).
 */
export const SYSTEM_CONTROL_CONSTANTS = {
	/** Progress / outcome of the last upgrade or restart, under CREWLY_HOME */
	STATE_FILE: 'system-action.json',
	/** Log file under `<crewlyHome>/logs/` written by the detached replacement launcher */
	REPLACEMENT_LOG_FILE: 'restart-replacement.log',
	/** "When idle": longest wait for agents to finish their turns before going ahead anyway (ms) — 30 min */
	IDLE_WAIT_CAP_MS: 30 * 60 * 1000,
	/** "When idle": how often the busy check runs while waiting (ms) */
	IDLE_POLL_MS: 15 * 1000,
	/** Pause before shutting down so the HTTP answer reaches the dashboard (ms) */
	RESPONSE_FLUSH_MS: 500,
	/** A registry answer older than this is re-fetched when the owner asks to upgrade (ms) */
	REGISTRY_MAX_AGE_MS: 60 * 1000,
	/** Registry answer age accepted for the status read (ms) — matches auto-update */
	STATUS_REGISTRY_MAX_AGE_MS: 30 * 60 * 1000,
	/** Replacement launcher: how often it checks whether the old process is gone (ms) */
	REPLACEMENT_PID_POLL_MS: 500,
	/** Replacement launcher: give up waiting for the old process after this long (ms) — drain is ≤ 2 min */
	REPLACEMENT_MAX_WAIT_MS: 10 * 60 * 1000,
	/** Replacement launcher: grace before checking the port when nothing is expected to relaunch us (ms) */
	REPLACEMENT_PORT_GRACE_MS: 3 * 1000,
	/** Replacement launcher: grace when an unknown supervisor might relaunch us first (ms) */
	REPLACEMENT_PORT_GRACE_UNKNOWN_MS: 20 * 1000,
	/** Login item script that keeps `crewly start` running on the owner's Mac */
	LOGIN_WRAPPER_SCRIPT: 'crewly-start.command',
	/** systemd unit `crewly service install` writes */
	SYSTEMD_UNIT: 'crewly.service',
	/** Accepted values of the `when` body field */
	WHEN_VALUES: ['idle', 'now'] as const,
	/** An agent may carry out the owner's "upgrade / restart Crewly" only this long after the owner wrote it (ms) */
	OWNER_ASK_WINDOW_MS: 30 * 60 * 1000,
	/** How far ahead of this machine's clock the owner's message may be stamped (ms) */
	OWNER_ASK_CLOCK_SLACK_MS: 2 * 60 * 1000,
	/** Refusal codes returned with 4xx/5xx answers */
	CODES: {
		OWNER_ONLY: 'owner-only',
		DEV_CHECKOUT: 'dev-checkout',
		NOT_NPM_GLOBAL: 'not-npm-global',
		UP_TO_DATE: 'up-to-date',
		IN_PROGRESS: 'in-progress',
		RESTART_IN_PROGRESS: 'restart-in-progress',
		REGISTRY_UNREACHABLE: 'registry-unreachable',
		UNAVAILABLE: 'unavailable',
		BAD_REQUEST: 'bad-request',
		NOT_WINDING_DOWN: 'not-winding-down',
		ALREADY_DONE: 'already-done',
	},
	/** Owner-facing messages (the dashboard shows these as-is; English only) */
	MESSAGES: {
		OWNER_ONLY: 'Only the owner can upgrade, restart or shut down Crewly. Agents cannot trigger this.',
		AGENT_NEEDS_OWNER_ASK: 'Only the owner can upgrade or restart Crewly. An agent can do it for them only right after the owner asked that agent for it in a message (for example "upgrade Crewly"). No such message from the owner is waiting on you, so ask the owner, or have them use Settings > System.',
		AGENT_IDLE_ONLY: "An agent carrying out the owner's request can only use when: 'idle', so every agent finishes its turn first. \"Now\" and the override are for the owner, in Settings > System.",
		ALREADY_DONE: "This message from the owner was already carried out. Tell the owner the result instead of doing it again.",
		DEV_CHECKOUT: 'This machine runs Crewly from a source checkout — update it with git (git pull, npm run build), then restart.',
		NOT_NPM_GLOBAL: 'This copy of Crewly is not a global npm install, so it cannot upgrade itself. Update it the way it was installed.',
		UNAVAILABLE: 'Upgrade and restart controls are not ready yet — Crewly is still starting. Try again in a minute.',
		REGISTRY_UNREACHABLE: 'Could not reach the npm registry to find the latest version. Try again later.',
		RESTART_IN_PROGRESS: 'Crewly is already shutting down or restarting.',
	},
} as const;

/**
 * Owner-facing wording of decision cards (crewly#1367, crewly#1369 §3): the
 * question in plain words in the owner's language, internal references only
 * in a short details line, context on merge cards.
 */
export const DECISION_WORDING_CONSTANTS = {
	/** Max characters of one card context field (who asked, what the owner said, what changes) */
	CONTEXT_FIELD_MAX_CHARS: 200,
	/** Max characters of the context link */
	LINK_MAX_CHARS: 300,
	/** Max references shown in the card's details line */
	DETAILS_MAX_REFS: 3,
	/** Max characters of the question quoted in a one-line reminder */
	REMINDER_QUESTION_MAX_CHARS: 60,
	/** Min letters (any script) left in a question once internal references are stripped */
	QUESTION_MIN_LETTERS: 4,
} as const;

/**
 * Decision cards (specs/2026-10-01-decision-cards.md): structured owner
 * questions posted by the responsible agent's own Slack bot as a Block Kit
 * card, answered with a button, a reaction or a thread reply.
 */
/** The notice sent when an agent's reply to an owner-answered decision is refused (CREW-372). */
export const REFUSED_DECISION_REPLY_CONSTANTS = {
	/** One notice per decision per this window (ms) */
	NOTICE_WINDOW_MS: 30 * 60 * 1000,
	/** Most entries the rate-limit map keeps before old ones are dropped */
	MAX_TRACKED: 200,
} as const;

export const DECISION_CONSTANTS = {
	/** Posted once in a card's thread when it is used on an install with no known Slack owner */
	NO_OWNER_HINT: 'Only the owner can answer this card. Sign Crewly into this Slack workspace with Crewly Cloud, or set SLACK_ALLOWED_USERS.',
	/** Posted in a card's thread when acting on its answer was interrupted and is not tried again */
	ANSWER_INTERRUPTED_HINT: 'Your answer is recorded, but applying it was interrupted and it was not tried again. The agent will check what happened and ask again if it is still needed.',
	/**
	 * Layout revision of the card blocks. Bump whenever the card layout changes
	 * (buttons added/removed): open cards drawn with an older revision are
	 * redrawn once at startup so they get the new controls (e.g. Skip, 1.20.185).
	 */
	CARD_RENDER_REV: 4,
	/** Delay after startup before stale open cards are redrawn (ms) */
	STALE_CARD_REFRESH_DELAY_MS: 15_000,
	/** Gap between two card redraws, to stay under Slack's chat.update rate limit (ms) */
	STALE_CARD_REFRESH_GAP_MS: 1_200,
	/** Persisted decisions under CREWLY_HOME */
	STORE_FILENAME: 'owner-decisions.json',
	/** Persisted ticket → Slack thread map under CREWLY_HOME */
	TICKET_THREADS_FILENAME: 'ticket-slack-threads.json',
	/** Id prefix of a decision (`D-<n>`) */
	ID_PREFIX: 'D-',
	/** Max characters of the question (one line) */
	QUESTION_MAX_CHARS: 280,
	/** Min characters of the question */
	QUESTION_MIN_CHARS: 8,
	/** Allowed option count */
	MIN_OPTIONS: 2,
	MAX_OPTIONS: 5,
	/** Two yes/no asks on one ticket this close together that read as either/or are rejected (ms) */
	EITHER_OR_WINDOW_MS: 60 * 1000,
	/** A ticket's question shorter than this (characters) gets the ticket title prepended so the card says what is decided */
	CONTEXT_FREE_QUESTION_CHARS: 20,
	/**
	 * A new card for a ticket withdraws the ticket's older open cards (one open card per ticket; TKT-357 had
	 * 11 in 105 min). Cards made less than this long before the new one belong to the same reply and stay (ms)
	 */
	SAME_REPLY_WINDOW_MS: 2 * 60 * 1000,
	/** Max characters of an option label (Slack button text max is 75) */
	OPTION_LABEL_MAX_CHARS: 40,
	/** Max characters of an option's optional detail line */
	OPTION_DETAIL_MAX_CHARS: 150,
	/** The `default` value meaning "do nothing until the owner answers" */
	WAIT_DEFAULT: 'wait',
	/** Local hour of the default deadline: the next day at this hour */
	DEFAULT_DEADLINE_HOUR_LOCAL: 12,
	/** Local hour the "Remind me tomorrow" reminder is posted */
	REMIND_HOUR_LOCAL: 9,
	/** After "Remind me tomorrow" the deadline is at least this long after the reminder (ms) */
	REMIND_GRACE_MS: 24 * 60 * 60 * 1000,
	/** Sensitive asks: re-asked once this long after the ask (or at the deadline, whichever is later) (ms) */
	SENSITIVE_REASK_AFTER_MS: 24 * 60 * 60 * 1000,
	/** Sensitive asks: parked this long after the re-ask (ms) */
	SENSITIVE_PARK_AFTER_REASK_MS: 24 * 60 * 60 * 1000,
	/** Deadline / reminder evaluation cadence (ms) */
	TICK_MS: 60 * 1000,
	/** A card Slack refused to post is retried at most this often (ms) */
	POST_RETRY_MS: 5 * 60 * 1000,
	/** The wait between post retries doubles each attempt, up to this cap (ms) */
	POST_RETRY_MAX_MS: 60 * 60 * 1000,
	/**
	 * A card refused with a permanent Slack error (see POST_PERMANENT_ERRORS) is
	 * given up after this many attempts, and no longer retried.
	 */
	POST_PERMANENT_MAX_ATTEMPTS: 3,
	/**
	 * Slack errors that never fix themselves (chat.postMessage / conversations.open
	 * docs): the conversation is gone, archived, or the bot or user cannot be there.
	 * Not listed on purpose: ratelimited, network and 5xx errors, and auth errors
	 * (invalid_auth, token_revoked), which a reconnect fixes.
	 */
	POST_PERMANENT_ERRORS: [
		'channel_not_found',
		'is_archived',
		'not_in_channel',
		'user_not_found',
		'user_disabled',
		'account_inactive',
		'cannot_dm_bot',
	] as readonly string[],
	/** An `interrupted` follow-up mark the owner never acknowledged is dropped after this long (ms) */
	FOLLOW_UP_INTERRUPTED_KEEP_MS: 7 * 24 * 60 * 60 * 1000,
	/** Resolved decisions are kept this long, then pruned (ms) */
	RESOLVED_KEEP_MS: 30 * 24 * 60 * 60 * 1000,
	/** Sensitive categories (never auto-applied) */
	SENSITIVE_KINDS: ['email', 'publish', 'deploy', 'spend'] as readonly string[],
	/** Block Kit action ids: `decision:<optionKey>` and the remind button */
	ACTION_PREFIX: 'decision:',
	REMIND_ACTION_ID: 'decision:remind',
	/** The "Skip" button (`decision:skip`, button value option `skip`) */
	SKIP_ACTION_ID: 'decision:skip',
	SKIP_OPTION: 'skip',
	/** Reactions: ✅ = default (or first) option, ❌ = a "no" option, ⏰ = remind tomorrow */
	REACTION_ACCEPT: ['white_check_mark', 'heavy_check_mark', 'ballot_box_with_check', '+1'] as readonly string[],
	REACTION_REJECT: ['x', 'negative_squared_cross_mark', '-1'] as readonly string[],
	/** Reactions that skip a card: 🚫 and ⏭️ */
	REACTION_SKIP: ['no_entry_sign', 'black_right_pointing_double_triangle_with_vertical_bar', 'next_track_button', 'track_next'] as readonly string[],
	REACTION_REMIND: ['alarm_clock', 'clock9', 'hourglass'] as readonly string[],
	/** Option labels that read as "no" (lower-cased, matched on the whole label or its first word) */
	NO_WORDS: ['no', 'nope', "don't", 'dont', 'not now', 'skip', 'cancel', 'stop', 'reject', 'decline', 'hold', '不', '不行', '不要', '不用', '不可以', '别', '别点', '取消', '算了', '拒绝', '先不'] as readonly string[],
	/** Free-text replies that accept the default (or first) option */
	YES_WORDS: ['yes', 'y', 'ok', 'okay', 'sure', 'go', 'go ahead', 'do it', 'approved', 'approve', 'lgtm', '好', '好的', '可以', '行', '同意', '批准', '没问题', '👍', '✅'] as readonly string[],
	/** Free-text replies that skip a card (checked before NO_WORDS) */
	SKIP_WORDS: ['skip', 'skip it', 'skip this', 'skipped', "don't care", 'dont care', 'never mind', 'nevermind', 'drop it', 'not needed', 'no longer needed', '不用了', '算了', '不管了', '跳过', '不需要了', '无所谓了'] as readonly string[],
	/** A skipped question is not asked again in the same request / ticket for this long (ms) */
	SKIP_DEDUPE_MS: 30 * 24 * 60 * 60 * 1000,
	/** Two questions at least this similar (character bigrams) in the same scope are the same skipped question */
	SKIP_SAME_QUESTION_SIMILARITY: 0.8,
	/** A `reply_question` card created this long after the agent asked is a backfilled card (legacy cards without `source`) (ms) */
	BACKFILL_CARD_MIN_LAG_MS: 30 * 60 * 1000,
	/** Free-text replies that snooze to tomorrow */
	REMIND_WORDS: ['remind me tomorrow', 'tomorrow', 'later', 'not today', '明天', '明天再说', '稍后', '晚点'] as readonly string[],
	/** Questions too vague to put in front of the owner (whole question, lower-cased, trailing ?! stripped) */
	VAGUE_QUESTIONS: [
		'thoughts', 'any thoughts', 'what do you think', 'please advise', 'advise', 'let me know', 'ok', 'okay',
		'proceed', 'continue', 'should i continue', 'should i proceed', 'what next', "what's next", 'next steps', 'any ideas',
		'yes or no', 'approve', 'approval', 'is this ok', 'is this okay', 'sound good', 'sounds good', 'can i', 'ready',
		'怎么样', '你觉得呢', '可以吗', '行吗', '继续吗', '要继续吗', '下一步', '下一步呢',
	] as readonly string[],
	/** Max decisions listed by the API at once */
	MAX_LISTED: 200,
	/**
	 * `wait` default: the one "Still waiting on you" reminder is posted this long after
	 * the asker was told the deadline passed — time for it to withdraw a moot card first
	 * (specs/2026-10-02-decision-card-thread-answers.md §2) (ms)
	 */
	WAIT_REMINDER_DELAY_MS: 30 * 60 * 1000,
	/**
	 * `wait` default: a card still unanswered this long after its one reminder
	 * (a lifted reply question: after the deadline notice, it never gets a
	 * reminder) expires instead of staying open for days (#1243) (ms)
	 */
	WAIT_EXPIRE_AFTER_REMINDER_MS: 24 * 60 * 60 * 1000,
	/** Max characters of a withdrawn card's reason ("Closed — <reason>") */
	CLOSED_REASON_MAX_CHARS: 120,
	/** Withdraw reasons the harness itself uses (cancelWhere notes) */
	CLOSED_REASONS: {
		TICKET_DONE: 'ticket done',
		TICKET_CANCELLED: 'ticket cancelled',
		HANDLED_IN_THREAD: 'already handled in this thread',
		/** `answered in D-7`: the same question, answered on another card */
		ANSWERED_IN_PREFIX: 'answered in ',
		/** `answered by your reply to D-7`: the owner's words on another card moved the thread on */
		ANSWERED_BY_REPLY_PREFIX: 'answered by your reply to ',
		/** The open item the card tracked expired (nothing happened for 7 days) */
		STALE: 'no longer needed',
	},
	/**
	 * Two questions with at least this character-bigram overlap, from the same
	 * asker in the same thread / ticket / request, are one question: a new ask
	 * reuses the open card, and an answer closes the other open ones.
	 */
	SAME_OPEN_QUESTION_SIMILARITY: 0.6,
	/** A settled card Slack refused to update (buttons still live) is retried this often (ms) */
	CARD_SYNC_RETRY_MS: 5 * 60 * 1000,
	/** Open cards are checked this often for what they track having closed (then withdrawn silently) (ms) */
	MOOT_CHECK_MS: 10 * 60 * 1000,
} as const;

/**
 * Open items: commitments and questions agents put in their replies to the
 * owner (specs/2026-10-01-reply-open-items.md).
 */
export const OPEN_ITEMS_CONSTANTS = {
	/** Local hour a commitment that only says "tomorrow" is due */
	DEFAULT_DUE_HOUR_LOCAL: 12,
	/** A commitment with no time is due this long after it was made (ms) */
	DEFAULT_DUE_MS: 24 * 60 * 60 * 1000,
	/**
	 * A commitment with no time made live in the owner's conversation (the
	 * owner is waiting for the reply) is due this long after it was made (ms).
	 * Backfilled and gate-opened promises keep DEFAULT_DUE_MS (crewly#1360).
	 */
	CHAT_PROMISE_DEFAULT_DUE_MS: 4 * 60 * 60 * 1000,
	/**
	 * An estimate the same agent states in the same thread this long after an
	 * undated promise ("预计一小时左右" a minute after "改完发你") dates that
	 * promise (ms) (crewly#1360)
	 */
	ESTIMATE_WINDOW_MS: 10 * 60 * 1000,
	/** The same words by the same agent this close together are one item (a reply recorded twice) (ms) */
	DUPLICATE_WINDOW_MS: 10 * 60 * 1000,
	/** The same agent's two promises this close together, about the same deliverable, are one (the newer stands) (ms) */
	PROMISE_DUPLICATE_WINDOW_MS: 30 * 60 * 1000,
	/** Max commitments and max questions taken from one reply */
	MAX_ITEMS_PER_REPLY: 3,
	/** Max characters stored for an item's text */
	TEXT_MAX_CHARS: 300,
	/** Max characters of a question (the card's one line) */
	QUESTION_MAX_CHARS: 280,
	/**
	 * A yes/no decision asked of the owner in prose ("should I close PR #12?",
	 * "要不要合并？") is on file as an owner question due this long after it
	 * was asked; with no answer by then the stall watcher follows up (ms)
	 * (crewly#1369 gap 2).
	 */
	OWNER_QUESTION_DUE_MS: 24 * 60 * 60 * 1000,
	/**
	 * An open commitment to the owner keeps its agent from an idle stop for at
	 * most this long after it was made (ms). Under memory pressure the agent is
	 * stopped anyway and the stall watcher's promise ladder wakes it to report
	 * (crewly#1386). Older promises must not pin memory.
	 */
	IDLE_HOLD_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/** Child WorkItems created this long before the promise still count as what it waits on (ms) */
	CHILD_LOOKBACK_MS: 30 * 60 * 1000,
	/** ...and this long after it — the agent promises, then delegates (ms). Later work is a new topic. */
	CHILD_LOOKAHEAD_MS: 15 * 60 * 1000,
	/** With no child work, a later reply by the agent counts as the delivery only after this (ms) */
	MIN_DELIVERY_GAP_MS: 2 * 60 * 1000,
	/** Shortest message-id prefix accepted by `--delivered` */
	MIN_MESSAGE_ID_PREFIX_CHARS: 8,
	/** A plain promise is delivered only by a post at least this long (characters) — not an ack */
	MIN_DELIVERY_CHARS: 12,
	/** After the overdue nudge, the owner is told when it is still undelivered this long later (ms) */
	OWNER_NOTE_AFTER_NUDGE_MS: 2 * 60 * 60 * 1000,
	/** An item still active this long after it was made is expired (ms) */
	EXPIRE_AFTER_MS: 7 * 24 * 60 * 60 * 1000,
	/**
	 * A commitment older than this is "stale": before it is resurfaced (nudge, ready wake, restart
	 * reminder) Crewly checks whether the owner already answered or the ticket is done, and the agent
	 * is told to verify it is still needed before contacting the owner (ms)
	 */
	STALE_VERIFY_AFTER_MS: 24 * 60 * 60 * 1000,
	/** Requests looked at by the sweep and the backfill: updated within (ms) */
	LOOKBACK_MS: 7 * 24 * 60 * 60 * 1000,
	/** The backfill only looks at promises and questions made within this long before it runs (ms) */
	BACKFILL_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/**
	 * A post made up to this long before the child work's recorded finish still delivers it: a verify
	 * pass overwrites `completedAt` after the agent has already posted (ms)
	 */
	DELIVERY_FINISH_GRACE_MS: 10 * 60 * 1000,
	/** Sweep cadence (ms) */
	SWEEP_INTERVAL_MS: 60 * 1000,
	/** A conditional promise (waiting on the owner) with no gate anyone can answer is surfaced to the owner after this long (ms) */
	GATE_SURFACE_AFTER_MS: 24 * 60 * 60 * 1000,
	/** An ask-owner decision this close in time to the reply, by the same agent, is the same question (ms) */
	ASK_OWNER_DEDUPE_WINDOW_MS: 2 * 60 * 60 * 1000,
	/** Two questions with at least this character-bigram overlap are the same question */
	SAME_QUESTION_SIMILARITY: 0.5,
	/** Window (ms) for counting an agent's lifted-question cards (#1334) */
	REPLY_CARD_WINDOW_MS: 24 * 60 * 60 * 1000,
	/** At most this many lifted-question cards per agent per window; later questions are tracked without a card (#1334) */
	REPLY_CARDS_PER_AGENT_PER_DAY: 3,
	/** Option labels of a derived card */
	YES_LABEL: 'Yes',
	NO_LABEL: 'No',
	REPLY_LABEL: 'Reply in thread',
	/** A lifted question shorter than this (characters) gets its subject prepended (#1242) */
	QUESTION_MIN_CHARS: 20,
	/** Still shorter than this after the subject was added (characters): too vague for a card, tracked without one */
	QUESTION_VAGUE_CHARS: 12,
	/** Suffix of the option the agent recommended */
	RECOMMENDED_SUFFIX: ' (recommended)',
	/** A sentence that recommends something ("我推荐 A", "I recommend B") */
	RECOMMENDATION_PATTERN: /推荐|建议|我倾向|倾向于|我的看法|\bi(?:'d| would)? recommend|\bi suggest|\bmy recommendation|\bi(?:'d| would)? lean\b/iu,
	/** A recommendation that argues against doing it ("不建议", "don't recommend") */
	RECOMMENDATION_NEGATIVE_PATTERN: /不建议|不推荐|不要|别|不用|(?:do not|don'?t|wouldn'?t|not) (?:recommend|suggest)/iu,
	/** A project ticket id named in a promise ("CE-16"); the work done under it fulfils the promise wherever it ran (crewly#1037) */
	PROJECT_TICKET_REF_PATTERN: /\b[A-Z]{2,6}-\d{1,5}\b/g,
	/** `WorkItem.metadata` key of a follow-up WorkItem */
	FOLLOW_UP_METADATA_KEY: 'openItemFollowUp',
	/**
	 * `WorkItem.metadata` key naming the agent session that cancelled an item
	 * through the cancel API (absent: the owner, or a caller with no session).
	 * A promise whose follow-up another agent cancelled is told to the owner
	 * (crewly#1015 §10).
	 */
	CANCELLED_BY_METADATA_KEY: 'cancelledBy',
	/** The one line every agent prompt carries */
	PROMPT_LINE:
		'If you promise the owner something or ask them a question, say it plainly; Crewly tracks it. Use `ask-owner` for real decisions. ' +
		'Never re-ask the owner for something old without first checking whether it already happened (the thread since, the ticket status, the Sent folder / existing drafts for email work).',
	/**
	 * Max characters of the agent's own words quoted on a question card (the
	 * paragraph(s) before the question). Every auto-extracted question card
	 * carries context: a question lifted out of a message must stand on its own.
	 */
	CONTEXT_EXCERPT_MAX_CHARS: 500,
	/** Max characters of a quoted / fenced block (a draft) the question refers to */
	CONTEXT_BLOCK_MAX_CHARS: 1200,
	/** Max characters of the "About:" line (the owner's original ask) */
	CONTEXT_ABOUT_MAX_CHARS: 200,
	/**
	 * Words that make a question point back at earlier text ("这样安排行不行？", "按这个草稿回？",
	 * "Does this plan work?"): its card prefers the text right before it and
	 * quotes the block (draft) it points at (specs/2026-10-02-decision-card-thread-answers.md §5)
	 */
	REFERS_BACK_PATTERNS: [
		/这样(?:安排|做|处理|弄|改|搞|分工|设置|配置)?/u,
		/(?:这个|那个|这份|那份|这条|那条|这篇|那篇|这版|上述|上面的?|以上的?|刚才的?|前面的?|之前说的|上次说的)(?:方案|安排|计划|做法|思路|建议|办法|想法|改动|版本|设计|方向|草稿|稿子|初稿|文案|回复|帖子|邮件|内容|清单|列表|消息)/u,
		/如上|上面(?:说|讲|列|提|写)的|以上|上述|刚才说的|前面说的|上次说的|之前说的/u,
		/\b(?:this|that|these|those|the above|my) (?:plan|arrangement|approach|proposal|setup|change|idea|option|draft|version|layout|reply|response|post|email|message|list|text|copy|wording)s?\b/i,
		/\b(?:the above|as above|above plan|as discussed|as described|what i (?:said|described|proposed|wrote|drafted))\b/i,
	] as readonly RegExp[],
	/** Words of a question about a draft: its card quotes the fenced / quoted block of the message */
	DRAFT_WORD_PATTERN: /草稿|稿子|初稿|文案|回复|帖子|邮件|\bdraft|\breply\b|\bpost\b|\bemail\b|\bwording\b|\bcopy\b/iu,
} as const;

/**
 * Where an agent's answer goes, by the work item it is doing
 * (specs/2026-10-01-decision-cards.md §6).
 */
export const WORK_ITEM_DESTINATION_CONSTANTS = {
	/** `WorkItem.metadata` key holding the work item's origin */
	METADATA_KEY: 'origin',
	/** An owner turn origin newer than this (ms) still counts as the current work when no work item is running */
	OWNER_ORIGIN_FRESH_MS: 2 * 60 * 60 * 1000,
	/**
	 * An owner origin whose request is older than this (ms) is never inherited by
	 * new work, explicit or not (crewly#1357: a delegation carried an owner DM
	 * from nine days earlier). A verbatim `metadata.origin` in the add body is
	 * not an inheritance and is kept as given.
	 */
	ORIGIN_INHERIT_MAX_AGE_MS: 2 * 60 * 60 * 1000,
	/** Tag that opens the message a delegating agent gets with a result for work it handed out */
	AGENT_RESULT_TAG: '[RESULT]',
	/** Max characters of the topic line of a new top-level post */
	TOPIC_MAX_CHARS: 120,
	/** The one line every prompt carries about where to answer */
	PROMPT_LINE: 'Answer where you were asked; a new topic goes in a new thread.',
} as const;

/**
 * Team work the orchestrator delegated on the owner's behalf is reported to
 * the owner by the team's lead, in the team's Slack channel, as the lead
 * (crewly#1371). See `services/orc/team-lead-report.ts`.
 */
export const TEAM_LEAD_REPORT_CONSTANTS = {
	/** `WorkItem.metadata` key holding who reports the finished work and where */
	METADATA_KEY: 'leadReport',
	/** Answer key prefix of a `reply --work-item <id>` report (owner completion report store) */
	WORK_ITEM_ANSWER_PREFIX: 'wi:',
} as const;

/**
 * Finished owner-requested work is reported back where the owner asked
 * (2026-10-07: CREW-305/309/310 were all verified and nobody told the owner).
 * See `services/orc/owner-completion-report.service.ts`.
 */
export const OWNER_COMPLETION_REPORT_CONSTANTS = {
	/** How often the pool is scanned for finished owner chains (ms) */
	TICK_MS: 60_000,
	/** A chain must stay finished this long before the report is asked for — the lead may still be handing out the next step (ms) */
	SETTLE_MS: 5 * 60_000,
	/**
	 * After the one nudge, the agent has this long to post its own report before
	 * the harness posts one line for it (ms) (crewly#1357)
	 */
	NUDGE_GRACE_MS: 30 * 60_000,
	/**
	 * A post of the responsible agent itself in the owner's place counts as its
	 * report when it came this long after the work started (earlier ones are
	 * its "on it" ack). Owen delivered and explained, closed his item two hours
	 * later, and the owner then got an empty "Owen 把你要的事做完了" (2026-10-19 audit) (ms)
	 */
	OWN_POST_AS_REPORT_AFTER_MS: 10 * 60_000,
	/** Chains whose first item is older than this are never reported (ms) */
	MAX_CHAIN_AGE_MS: 14 * 24 * 60 * 60_000,
	/** Finished chain records are forgotten after this long (ms) */
	RECORD_TTL_MS: 30 * 24 * 60 * 60_000,
	/** Store file under CREWLY_HOME */
	STORE_FILE: 'owner-completion-reports.json',
	/** Titles named in a message (the rest are counted) */
	MAX_TITLES: 5,
	/** Max characters of one title in a message */
	TITLE_MAX_CHARS: 90,
	/** Max characters of one deliverable named in the fallback line */
	DELIVERABLE_MAX_CHARS: 90,
	/** Share of CJK characters in the owner's text above which the fallback line is written in Chinese */
	OWNER_LANGUAGE_CJK_MIN_RATIO: 0.2,
	/** How far back the owner's recent messages are read to pick the fallback line's language (ms) */
	OWNER_LANGUAGE_LOOKBACK_MS: 7 * 24 * 60 * 60_000,
	/** How many recent owner messages are read for that */
	OWNER_LANGUAGE_SAMPLE: 30,
	/** An app comment / relayed owner request stays the agent's current request this long (ms) */
	CONTEXT_FRESH_MS: 2 * 60 * 60 * 1000,
	/** Max sessions the owner-request context registry remembers */
	MAX_CONTEXT_SESSIONS: 500,
} as const;

/**
 * Team leads delegate instead of doing the work (crewly#1083,
 * specs/2026-10-04-tl-delegation.md): owner-thread hand-over, the execution
 * nudge, lead share of team tokens, and "no member fits" records.
 */
export const TL_DELEGATION_CONSTANTS = {
	/** WorkItem.metadata / add-body field: the owner's Slack thread key a delegation answers */
	OWNER_THREAD_FIELD: 'ownerThread',
	/** WorkItem.metadata / add-body field: the owner's chat conversation a delegation answers (crewly#1357) */
	OWNER_CONVERSATION_FIELD: 'ownerConversation',
	/** WorkItem.metadata / add-body field: delegate anyway although another agent already answered the thread (`--force-after-answer`) */
	FORCE_AFTER_ANSWER_FIELD: 'forceAfterAnswer',
	/** Error code of a delegation refused because another agent already answered the named thread */
	THREAD_ALREADY_ANSWERED_CODE: 'thread_already_answered',
	/** Agent posts remembered per thread */
	THREAD_POSTS_KEPT: 10,
	/** Threads remembered in the answer log */
	THREAD_LOG_MAX_THREADS: 500,
	/** A thread post is forgotten after this long (ms) */
	THREAD_POST_TTL_MS: 24 * 60 * 60 * 1000,
	/** Characters of a post shown in the refusal */
	THREAD_POST_PREVIEW_CHARS: 160,
	/** A done item still lets its agent post in the owner's thread this long (ms) */
	DONE_THREAD_GRACE_MS: 60 * 60 * 1000,
	/** Claude Code tools that count as hands-on file edits */
	EDIT_TOOLS: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'] as readonly string[],
	/** Edits in the window that trigger a nudge */
	EDIT_THRESHOLD: 6,
	/** Sliding window for counting edits (ms) */
	WINDOW_MS: 20 * 60 * 1000,
	/** At most one nudge per lead per this long (ms) */
	NUDGE_COOLDOWN_MS: 30 * 60 * 1000,
	/** A delegation this soon after a nudge counts as following it (ms) */
	FOLLOW_WINDOW_MS: 30 * 60 * 1000,
	/** Members named in a nudge */
	NUDGE_MAX_MEMBERS: 3,
	/** Tag that opens the nudge text */
	NUDGE_TAG: '[CREWLY-NUDGE]',
	/** Note tag on a WorkItem the lead kept because no member fits */
	NO_MEMBER_FITS_TAG: '[NO-MEMBER-FITS]',
	/** A lead share above this is flagged */
	FLAG_SHARE: 0.5,
	/** Below this many team tokens in the period a share is not flagged (too little to judge) */
	MIN_TEAM_TOKENS: 1_000_000,
	/** "This week" = the last N days */
	WEEK_DAYS: 7,
	/** State file in CREWLY_HOME (nudge counts, kept-work records) */
	STATE_FILENAME: 'tl-delegation.json',
	/** Kept-work records retained */
	MAX_RECORDS: 500,
	/** Max characters of a recorded reason / work line */
	MAX_TEXT_CHARS: 300,
	/** Accepted tool_name from the hook */
	TOOL_NAME_PATTERN: /^[A-Za-z0-9_-]{1,64}$/,
	/** Claude Code tools that count as hands-on shell work (builds, renders, conversions) */
	SHELL_TOOLS: ['Bash'] as readonly string[],
	/**
	 * Shell commands in the window that trigger a nudge. Every Crewly skill
	 * a lead runs (reply, delegate-task, poll-tasks, …) is a shell command
	 * too, so it stays well above what dispatching needs: 20 in the
	 * 20-minute window is one command a minute, sustained. It was 40, and a
	 * lead doing a daily chore by hand was first nudged 20+ minutes in
	 * (CE team, 2026-12). Safe to lower: the shell nudge only goes when a
	 * member is free, a delegation starts the count over, and at most one
	 * nudge goes per {@link NUDGE_COOLDOWN_MS}.
	 */
	SHELL_THRESHOLD: 20,
	/** Tag that opens the roster block added to owner work delivered to a lead */
	ROSTER_TAG: '[TEAM]',
	/** At most one roster block per lead per this long (ms) */
	ROSTER_COOLDOWN_MS: 10 * 60 * 1000,
	/** Building the roster block may take this long; past it the message goes without one (ms) */
	ROSTER_TIMEOUT_MS: 1500,
	/** Work item statuses that mean a member already holds work (not free) */
	LIVE_WORK_STATUSES: ['queued', 'accepted', 'running', 'blocked'] as readonly string[],
} as const;

/**
 * A team must have a lead (specs/2026-10-04-tl-delegation.md §6): a team of
 * two or more members with no lead by the rule gets one owner card asking
 * who leads it.
 */
export const TEAM_LEAD_REQUIRED_CONSTANTS = {
	/** Decision kind of the card */
	DECISION_KIND: 'team_lead',
	/** Per-machine state under CREWLY_HOME */
	STORE_FILENAME: 'team-lead-required.json',
	/** First check after the decision cards start (ms) */
	FIRST_TICK_DELAY_MS: 5 * 60 * 1000,
	/** Check cadence after that (ms) */
	TICK_INTERVAL_MS: 60 * 60 * 1000,
	/** How long the owner has to answer; then "Not now" applies (ms) */
	DEADLINE_MS: 7 * 24 * 60 * 60 * 1000,
	/** After "Not now" (or no answer) the team is not asked about again this long (ms) */
	SNOOZE_MS: 30 * 24 * 60 * 60 * 1000,
	/** A team smaller than this needs no lead */
	MIN_MEMBERS: 2,
	/** Members offered on the card */
	MAX_CANDIDATES: 3,
	/** Roles offered first: they already coordinate work */
	PREFERRED_ROLES: ['product-manager', 'tpm'] as readonly string[],
	/** The declining option (the default) */
	NOT_NOW_LABEL: 'Not now',
	/** Detail shown next to the declining option */
	NOT_NOW_DETAIL: 'the team stays without a lead; asked again in 30 days',
	/** The declining option for a Chinese-writing owner */
	NOT_NOW_LABEL_ZH: '暂不设',
	/** Its detail */
	NOT_NOW_DETAIL_ZH: '团队继续没有负责人；30 天后再问',
	/** Why an open card is withdrawn when the team gained a lead elsewhere */
	WITHDRAWN_NOTE: 'The team has a lead now',
	/** Tag that opens the note to the new lead */
	NOTE_TAG: '[TEAM LEAD]',
} as const;

/**
 * Agent-to-agent coordination in Slack rooms (crewly#1340): local
 * coordination stays inside Crewly, cross-machine coordination goes in a
 * thread, ticket ids never reach Slack, near-identical repeats are dropped.
 */
export const AGENT_COORDINATION_CONSTANTS = {
	/** chat-v2 message metadata: this agent post was delivered inside Crewly only (value: the reason) */
	INTERNAL_METADATA_KEY: 'agentCoordinationInternal',
	/** A repeat to the same recipients in the same room within this window is dropped (ms) */
	DUPLICATE_WINDOW_MS: 15 * 60 * 1000,
	/** Character-bigram similarity at which two messages count as the same message */
	DUPLICATE_SIMILARITY: 0.85,
	/** Messages remembered per sender/recipients/room */
	DUPLICATE_HISTORY: 10,
	/** Sender/recipients/room keys remembered at most */
	DUPLICATE_MAX_KEYS: 500,
	/** Request ticket prefix — always internal (`TKT-187`) */
	REQUEST_TICKET_PREFIX: 'TKT',
	/** Ticket prefixes are re-read at most this often (ms) */
	TICKET_PREFIX_CACHE_MS: 10 * 60 * 1000,
	/** Who asked a helper is remembered this long, to hand back a reply it cannot post (ms) */
	ASKED_BY_TTL_MS: 6 * 60 * 60 * 1000,
	/** Entries of the asked-by map at most */
	ASKED_BY_MAX: 500,
	/** Longest wait for the directory when telling agents elsewhere from people (ms) */
	DIRECTORY_LOOKUP_MS: 2000,
	/** Coordination threads (one per room per UTC day) remembered at most */
	COORDINATION_THREADS_MAX: 200,
	/**
	 * Rules for every agent prompted from a Slack room. 2026-10-16: three
	 * agents on one machine flooded #content-team with top-level coordination,
	 * repeated one conclusion three times, quoted ticket ids, and promised to
	 * watch a log "every 3h".
	 */
	PROMPT_RULES:
		'Working with colleagues: when you need a colleague\'s help, @ them — if everyone you @ is an agent on this machine, it reaches them inside Crewly and is not posted to Slack. ' +
		'Helpers answer whoever asked them, not the room; the agent the room asked posts one consolidated update in the original thread once the result is in. ' +
		'Do not resend an answer you already gave the same colleague — point to it in one line. ' +
		'Never promise to poll or watch something periodically ("I\'ll check the log every 3h"): ask to be pinged, or rely on the event that tells you. ' +
		'Ticket ids (e.g. CREW-12) and ticket mechanics are internal: never write them in anything people read.',
	/** Added when the message came from a colleague inside Crewly (never in Slack). */
	INTERNAL_PROMPT_LINE:
		'This message came from a colleague inside Crewly and is not in Slack: reply with the command above — your answer goes to them, not to the room.',
} as const;

/**
 * Harness-owned reply routing (specs/2026-10-02-harness-owned-routing.md).
 */
export const REPLY_ROUTING_CONSTANTS = {
	/** A `[FOLLOW-UP]` / `[DECISION]` prompt reference steers a bare `reply` for this long (ms) */
	PROMPT_REFERENCE_FRESH_MS: 6 * 60 * 60 * 1000,
	/** chat-v2 message metadata: the harness posted this as the delivery of a ticket follow-up (`reply --ticket`) */
	DELIVERS_TICKET_METADATA_KEY: 'deliversTicket',
	/** The Slack DM mirror keeps reply affinity to another surface only while the owner's turn there is this recent (ms) */
	DM_AFFINITY_FRESH_MS: 30 * 60 * 1000,
	/**
	 * `reply --new-thread` while the agent still owes an answer to the owner's
	 * own new channel post this recent (ms): the answer goes under that post
	 * instead of opening a second thread (2026-10-18, NECINA request).
	 */
	OWNER_ROOT_POST_ANSWER_WINDOW_MS: 60 * 60 * 1000,
	/** Request ticket ids (`TKT-187`) */
	REQUEST_TICKET_PATTERN: /^TKT-(\d+)$/i,
	/** Project ticket ids (`CE-7`, `APP-12`) */
	PROJECT_TICKET_PATTERN: /^[A-Z][A-Z0-9]{0,9}-\d+$/,
	/** Decision ids (`D-12`) */
	DECISION_PATTERN: /^D-\d+$/i,
} as const;

/**
 * "Triggered by" provenance on agent messages (agent-provenance audit
 * 2026-10-14): what started the turn an agent posted from, stored on the chat
 * row and shown as one muted line when the post is not a direct answer to the
 * owner's message in the same conversation.
 */
/**
 * Internal decision / ticket ids taken out of agent posts the owner reads
 * (crewly#1427, utils/owner-text-ids.utils.ts).
 */
export const OWNER_TEXT_IDS_CONSTANTS = {
	/** One internal id: decision card, request ticket, project ticket */
	ID_PATTERN: /\b(?:D|TKT|CREW)-\d{1,6}\b/g,
	/** A bracket holding only ids: "(D-897)", "（D-829 / TKT-537）" */
	PAREN_ONLY_IDS_PATTERN: /[ \t]*[(（]\s*(?:(?:D|TKT|CREW)-\d{1,6}\s*[/,，、&]?\s*)+[)）]/g,
	/** A card/ticket noun followed by its id: "决策卡 D-919", "card D-7" — the noun stays */
	NOUN_THEN_ID_PATTERN: /(决策卡|发布卡|卡片|卡|工单|cards?|decisions?|tickets?)[ \t]*(?:D|TKT|CREW)-\d{1,6}\b/gi,
	/** A post addressed to an agent keeps its ids */
	AGENT_MENTION_PATTERN: /(?:^|\s)@[A-Za-z][\w-]*/,
	/** Code spans and links are never changed */
	PROTECTED_PATTERN: /(`[^`]*`|https?:\/\/\S+)/,
	/** Chinese text gets the Chinese fallback */
	CJK_PATTERN: /[\u4e00-\u9fff]/,
	FALLBACK_ZH: '那张卡',
	FALLBACK_EN: 'that card',
} as const;

export const TURN_TRIGGER_CONSTANTS = {
	/** chat-v2 message metadata key holding the provenance record */
	METADATA_KEY: 'triggeredBy',
	/** A turn's trigger is used for posts this long after the delivery (ms); older posts get no line */
	FRESH_MS: 6 * 60 * 60 * 1000,
	/** An agent-to-agent send is matched to its delivery for this long (queued messages arrive later) (ms) */
	SENDER_MATCH_MS: 24 * 60 * 60 * 1000,
	/** A post into a conversation where the owner wrote to the agent this recently is an answer: no line (ms) */
	OWNER_ANSWER_WINDOW_MS: 30 * 60 * 1000,
	/**
	 * An agent message inherits its sender's trigger (root, hand-off chain) only
	 * when the sender's turn started this recently: an older turn is likely
	 * about something else (message audit 2026-10-20) (ms)
	 */
	CHAIN_LINK_MS: 30 * 60 * 1000,
	/** Agent-to-agent sends remembered per target */
	MAX_SENDERS_PER_TARGET: 20,
	/** Characters of a sent text used to recognise it in the delivered prompt */
	SENDER_MATCH_CHARS: 160,
	/** A sender counts as an agent only with a session-shaped name (harness services send `WorkItemDispatch` etc.) */
	AGENT_SESSION_PATTERN: /^[a-z0-9][a-z0-9_-]*$/,
	/** Agents listed in a hand-off chain */
	MAX_VIA_AGENTS: 4,
	/** Characters of a work-item title quoted in the line */
	MAX_TITLE_CHARS: 60,
	/** Internal ids dropped from a quoted title: decisions (`D-228`) and tickets (`CE-397`; short `GPT-4`-like names kept) */
	INTERNAL_ID_PATTERN: /\b(?:D-\d+|[A-Z][A-Z0-9]{1,9}-\d{2,})\b/g,
	/** A leading `[tag]` on a title (`[crewly-daily-metrics] …`), dropped */
	LEADING_TAG_PATTERN: /^\s*\[[^\]]{1,60}\]\s*/,
	/** Opening of the rendered line (Slack mrkdwn / chat markdown italics) */
	LINE_PREFIX: '_↳ Triggered by ',
	/** Closing of the rendered line */
	LINE_SUFFIX: '_',
} as const;

/**
 * Usage ledger backfill (`POST /api/system/usage/backfill`, owner only).
 * specs/2026-10-03-usage-ledger-durability.md §Backfill
 */
export const USAGE_BACKFILL_CONSTANTS = {
	/** Longest range one request may rebuild, in days */
	MAX_DAYS: 120,
	/** Most ledger backup files one request may read */
	MAX_LEDGER_FILES: 10,
	/** Largest ledger backup file read (the live ledger was 2.8 MB) */
	MAX_LEDGER_FILE_BYTES: 200 * 1024 * 1024,
	/** Names a ledger backup may have: `*.json`, `*.corrupt-*`, `*.corrupt.*`, `*.bak-*` */
	LEDGER_FILE_NAME_PATTERN: /(\.json|\.corrupt[-.][^/]+|\.bak-[^/]+)$/,
	/** The one error a rejected ledger file gets: never file contents, never "missing" vs "unreadable" */
	LEDGER_FILE_ERROR: 'not a usable ledger file',
} as const;

/**
 * Team usage audit (`GET /api/usage-audit`, team-leader skill `usage-audit`):
 * which turns of a team's Claude Code transcripts were waste — colleague
 * messages that changed nothing, acknowledgements, notices marked "no reply
 * needed" that still woke the recipient, duplicate deliveries, long hand-off
 * chains on one work item, oversized context. Read-only.
 */
export const USAGE_AUDIT_CONSTANTS = {
	/** Window when the caller names none */
	DEFAULT_SINCE: '7d',
	/** Longest window one audit may read, in days (a week of a busy team is ~2 GB of transcript) */
	MAX_DAYS: 31,
	/** A report is reused for this long (it reads gigabytes) */
	CACHE_TTL_MS: 5 * 60 * 1000,
	/** Binary search for a window's first byte stops once the range is this small */
	SEEK_PRECISION_BYTES: 1024 * 1024,
	/** Bytes read at a probe point to find a timestamp */
	SEEK_PROBE_BYTES: 256 * 1024,
	/** Characters of a prompt kept for examples (classification sees the whole text) */
	PROMPT_KEEP_CHARS: 600,
	/** Characters of the text searched for a compaction summary marker */
	COMPACTION_SCAN_CHARS: 3000,
	/** Longest body (characters, after the sender prefix) still read as an acknowledgement */
	ACK_MAX_CHARS: 80,
	/** Two messages from the same sender to the same recipient this close together could have been one */
	BATCH_WINDOW_MS: 30 * 60 * 1000,
	/** Messages one hand-off (sender → recipient on a work item) needs: the hand-off and the result */
	MESSAGES_PER_HOP: 2,
	/**
	 * Context per model call above which the excess is counted as avoidable
	 * (tokens): the size agents compact at, so raising that setting does not
	 * turn normal calls into findings.
	 */
	get CONTEXT_TARGET_TOKENS(): number {
		return claudeAutoCompactWindow() ?? CLAUDE_CODE_CONTEXT.DEFAULT_AUTO_COMPACT_WINDOW;
	},
	/** Examples kept per finding */
	MAX_EXAMPLES: 3,
	/** Characters of an example excerpt */
	EXAMPLE_CHARS: 160,
	/** Work items listed */
	MAX_WORK_ITEMS: 5,
	/** Completed work items listed under deliverables */
	MAX_DELIVERABLES: 5,
	/** Daily usage above this multiple of the 7-day average is flagged as a jump */
	JUMP_RATIO: 2,
	/** Days of daily totals in the trend */
	TREND_DAYS: 8,
	/** Work item statuses that count as a finished deliverable */
	DONE_WORK_ITEM_STATUSES: ['done', 'verified'],
	/** Work item ids with these parts are derived steps (a verification, a review of a blocker), not deliverables */
	DERIVED_WORK_ITEM_MARKERS: [':verify:', ':review:'],
	/** Ticket statuses that count as a finished deliverable */
	DONE_TICKET_STATUSES: ['done'],
	/** Marker Claude Code writes at the top of a compaction summary */
	COMPACTION_MARKER: 'This session is being continued from a previous conversation',
	/** Sender → recipient edges listed under `coordination.edges` */
	MAX_EDGES: 10,
	/** A member that sends or receives more than this share of the team's colleague messages is a hub */
	HUB_SHARE: 0.5,
	/** Fewest colleague messages in the window before a hub is named (a quiet week proves nothing) */
	HUB_MIN_MESSAGES: 20,
	/** Fewest distinct members exchanging messages before a hub is named (with two, both are in every message) */
	HUB_MIN_AGENTS: 3,
	/** Longest status-relay body (characters, routing tags removed): longer messages carry real content */
	STATUS_RELAY_MAX_CHARS: 400,
	/** Fewest relay messages between two members about one file before a proposal is made */
	STATUS_RELAY_MIN_MESSAGES: 5,
	/** Proposed interval of the recipient's scheduled check of the shared file (minutes) */
	STATUS_RELAY_CHECK_MINUTES: 30,
	/** Status-relay groups listed (by edge and by file) */
	MAX_RELAY_GROUPS: 8,
	/** Per-team adoption store, under `<CREWLY_HOME>/teams/<teamId>/` (private, mode 0600) */
	ADOPTIONS_FILE: 'usage-audit-adoptions.json',
	/** Directory of per-team data under CREWLY_HOME */
	TEAMS_DIR: 'teams',
	/** File mode of the adoption store */
	ADOPTIONS_FILE_MODE: 0o600,
	/** Most adoptions kept per team (oldest dropped) */
	MAX_ADOPTIONS: 100,
	/** A follow-up is "worse" when its daily value rose more than this fraction over the baseline */
	FOLLOW_UP_WORSE_MARGIN: 0.1,
	/** A follow-up is "better" when its daily value fell more than this fraction under the baseline */
	FOLLOW_UP_BETTER_MARGIN: 0.1,
} as const;

/**
 * Automatic usage-audit reminders for team leads (team-leader skill
 * `usage-audit`): once a week, and when a team's last-24h tokens jump, the
 * lead of every team on this machine that used tokens gets a
 * `[USAGE AUDIT]` message. Persisted so a restart neither repeats nor skips
 * a reminder. Off with `general.usageAuditReminders: false` or
 * `CREWLY_USAGE_AUDIT_REMINDERS=0`.
 */
export const USAGE_AUDIT_TRIGGER_CONSTANTS = {
	/** State file under CREWLY_HOME: per team, when it was first seen and last reminded */
	STATE_FILE: 'usage-audit-reminders.json',
	/** How often the service looks (ms) */
	TICK_MS: 60 * 60 * 1000,
	/** Delay before the first look after boot (ms) */
	BOOT_DELAY_MS: 10 * 60 * 1000,
	/** Weekly reminder interval (ms); each team gets its own slot in the week (hash of its id) */
	WEEKLY_INTERVAL_MS: 7 * 24 * 60 * 60 * 1000,
	/** How often the jump check runs (ms) */
	JUMP_CHECK_INTERVAL_MS: 3 * 60 * 60 * 1000,
	/** At most one jump reminder per team in this long (ms) */
	JUMP_COOLDOWN_MS: 24 * 60 * 60 * 1000,
	/** Last 24h above this multiple of the 7-day daily average is a jump (the audit's own `trend.jump` rule) */
	JUMP_RATIO: USAGE_AUDIT_CONSTANTS.JUMP_RATIO,
	/** Teams whose last-24h tokens are under this are never told about a jump */
	JUMP_MIN_TOKENS: 20_000_000,
	/** Days before the last 24h that make the daily average */
	JUMP_BASELINE_DAYS: 7,
	/** Prefix of every reminder (the skill and the audit's prompt classifier key on it) */
	MESSAGE_PREFIX: '[USAGE AUDIT]',
	/** Queue supersede key prefix: a newer queued reminder for a team replaces an older one */
	SUPERSEDE_KEY_PREFIX: 'usage-audit:',
	/** `=0` / `=false` switches the reminders off regardless of the setting */
	ENV_SWITCH: 'CREWLY_USAGE_AUDIT_REMINDERS',
} as const;

/**
 * Skill usage counts (`SkillUsageService`): every skill script that calls
 * the Crewly API names itself in a header; the backend counts runs per day
 * so a team lead can see which skills are used and which never are.
 */
export const SKILL_USAGE_CONSTANTS = {
	/** File under CREWLY_HOME */
	FILE: 'skill-usage.json',
	/** Request header carrying the calling skill's folder name (set by `api_call` in config/skills/_common/lib.sh) */
	HEADER: 'x-crewly-skill',
	/** Calls by the same agent and skill within this long are one run (ms) */
	RUN_WINDOW_MS: 60 * 1000,
	/** Days of per-day counts kept */
	KEEP_DAYS: 90,
	/** Pending counts are written at most this often (ms) */
	FLUSH_MS: 30 * 1000,
	/** Longest skill name recorded */
	MAX_NAME_LENGTH: 80,
	/** In-memory (agent, skill) keys before old ones are dropped */
	MAX_RECENT_KEYS: 5000,
	/** Recorded when the caller is not an identified agent */
	UNKNOWN_SESSION: 'unknown',
} as const;

/**
 * The ledger of a team's changes to its own SOPs and norms. The agent tools
 * (`update-sop`, `update-team-norm`, `team-changes`) write it; the nightly
 * team retro reads it and asks for a verdict on each change after a week.
 * The file names are repeated in `config/skills/_common/team-change.sh`.
 */
export const TEAM_CHANGE_CONSTANTS = {
	/** Folder under the team's home */
	DIR: 'changes',
	/** One JSON line per change */
	LEDGER_FILE: 'ledger.jsonl',
	/** A change this old with no verdict is due for one (days) */
	VERDICT_AFTER_DAYS: 7,
	/** A file with no record that changed within this long is listed as changed without a record (days) */
	UNRECORDED_WINDOW_DAYS: 14,
	/** More norms than this and the team is asked to merge or retire (the tool's own limit: CREWLY_TEAM_NORM_LIMIT) */
	NORM_LIMIT: 30,
} as const;

/**
 * Nightly team retro for team leads: once a night, the lead of every team on
 * this machine that worked in the last 24 hours gets a `[TEAM RETRO]` message
 * with a digest file (built without a model). A cheap helper drafts from the
 * digest; the lead decides four things: wiki upkeep, lessons from what
 * failed, member model tiers, and SOPs to write or revise. Off with
 * `general.teamRetro: false` or `CREWLY_TEAM_RETRO=0`.
 */
export const TEAM_RETRO_CONSTANTS = {
	/** State file under CREWLY_HOME: per team, when it was first seen and the last night handled */
	STATE_FILE: 'team-retros.json',
	/** How often the service looks (ms) */
	TICK_MS: 30 * 60 * 1000,
	/** Delay before the first look after boot (ms) */
	BOOT_DELAY_MS: 12 * 60 * 1000,
	/** Local hour the nightly slots start at */
	NIGHT_START_HOUR: 1,
	/** Teams are spread over this long after NIGHT_START_HOUR (hash of the team id) (ms) */
	NIGHT_SPREAD_MS: 3 * 60 * 60 * 1000,
	/** A slot missed by more than this (machine asleep or off) is skipped, not sent late (ms) */
	MAX_LATE_MS: 10 * 60 * 60 * 1000,
	/** A team under this many tokens in the last 24h did not work enough to review */
	MIN_TOKENS_24H: 500_000,
	/** Window of the member usage table (days): a tier decision needs more than one day */
	USAGE_WINDOW_DAYS: 7,
	/** Window scanned for repeated work (days) */
	RECURRING_WINDOW_DAYS: 14,
	/** Window of the "skills your team ran" list (days) */
	SKILL_USE_WINDOW_DAYS: 14,
	/** A skill added on this machine with no recorded run in this long is listed as a merge / retire candidate (days) */
	SKILL_IDLE_DAYS: 30,
	/** The same kind of work this many times in the window is an SOP candidate */
	RECURRING_MIN_COUNT: 3,
	/** Most rows per digest list */
	MAX_LIST_ROWS: 20,
	/** Folder under the team's home that holds one folder per night */
	RETRO_DIR: 'retros',
	/** Files of one night */
	DIGEST_FILE: 'digest.md',
	DRAFT_FILE: 'draft.md',
	DECISIONS_FILE: 'decisions.md',
	/** Nights kept on disk */
	KEEP_NIGHTS: 30,
	/** Prefix of every retro message */
	MESSAGE_PREFIX: '[TEAM RETRO]',
	/** Queue supersede key prefix: a newer queued retro for a team replaces an older one */
	SUPERSEDE_KEY_PREFIX: 'team-retro:',
	/** `=0` / `=false` switches the retro off regardless of the setting */
	ENV_SWITCH: 'CREWLY_TEAM_RETRO',
} as const;

/**
 * Daily token caps with a hard stop, team caps and temporary boosts
 * (specs/2026-10-02-spend-cap.md). The unit is TOKENS, not dollars (owner,
 * 2026-10-02): caps compare cost-weighted budget tokens (cache reads x0.1,
 * crewly#1090); the raw total is input (fresh + cached) + output — see
 * `eventTokens` in token-usage.service. Caps are OFF until the owner sets
 * one. All owner-facing text is English.
 */
export const SPEND_CAP_CONSTANTS = {
	/** Caps + boosts + today's bookkeeping, under CREWLY_HOME (tokens) */
	STORE_FILE: 'usage-caps.json',
	/** The pre-token (USD) store; migrated once with USAGE_CONSTANTS.TOKENS_PER_USD */
	LEGACY_USD_STORE_FILE: 'spend-caps.json',
	/** Default / max window of GET /api/system/usage and /api/system/spend */
	DEFAULT_DAYS: 7,
	MAX_DAYS: 31,
	/** Fraction of a cap that sends the one heads-up */
	WARN_FRACTION: 0.8,
	/** Enforcement tick */
	TICK_MS: 60_000,
	/** How long the all-agents total is cached for the delivery gate */
	TOTAL_CACHE_MS: 15_000,
	/** How often the orc's held message queue re-checks the cap */
	QUEUE_RECHECK_MS: 60_000,
	/** The "Boost +X today" card offers the cap times this (rounded to a whole million) */
	BOOST_FACTOR: 1,
	/** Target key of the all-agents total cap / an everyone boost */
	TOTAL_TARGET: '*',
	/** Prefix of a team target (`team:<teamId>`) */
	TEAM_TARGET_PREFIX: 'team:',
	/** Error code of a refused wake */
	ERROR_CODE: 'SPEND_CAP_REACHED',
	/** Queued-delivery marker in sendMessageToAgent results */
	QUEUED_MARKER: '[SPEND_CAP]',
	/** Decision kind of the "cap reached" card */
	DECISION_KIND: 'spend_cap',
	/**
	 * Why an open "cap reached" card was withdrawn when its stop lifted
	 * without it (cap removed or raised, boost from elsewhere) — shown on the
	 * card as "Closed — <note>" (#939)
	 */
	CARD_WITHDRAWN_NOTE: 'no longer needed: the cap was removed, raised or boosted, so the stop has lifted',
	/** Why an open "cap reached" card was withdrawn when a newer card for the same target (a changed cap) replaced it */
	CARD_SUPERSEDED_NOTE: 'replaced by a newer card: the cap changed',
	OPTIONS: {
		KEEP: 'Keep stopped',
		UNLIMITED: 'Unlimited today',
	},
} as const;

/**
 * Run traces: one id from a request / goal / owner message through tickets,
 * work items, agent turns, skill calls, messages and usage
 * (specs/2026-10-03-run-traces.md, issue #983).
 */
export const TRACE_CONSTANTS = {
	/** Folder under CREWLY_HOME holding `<traceId>.jsonl` and the index */
	DIR_NAME: 'traces',
	/** Index file name inside {@link TRACE_CONSTANTS.DIR_NAME} */
	INDEX_FILE: 'index.json',
	/** Index file format version */
	INDEX_VERSION: 1,
	/** Trace id prefix (`tr-YYYYMMDD-xxxxxxxx`) */
	ID_PREFIX: 'tr-',
	/** Random hex chars at the end of a trace id */
	ID_RANDOM_HEX: 8,
	/** Most events one trace keeps; the next one becomes a `trace.truncated` marker */
	MAX_EVENTS_PER_TRACE: 5_000,
	/** Most `tool.call` events one trace keeps, so tool timing cannot use up the budget of the run's own events */
	MAX_TOOL_CALLS_PER_TRACE: 2_000,
	/** Most bytes one trace file takes (same marker) */
	MAX_BYTES_PER_TRACE: 2 * 1024 * 1024,
	/** Longest summary written (chars); message bodies are cut to this */
	SUMMARY_MAX_CHARS: 200,
	/** Longest string value kept in an event's `data` map */
	DATA_VALUE_MAX_CHARS: 120,
	/** Traces whose last event is older than this are deleted (90 days) */
	RETENTION_MS: 90 * 24 * 60 * 60 * 1000,
	/** Minimum gap between two retention sweeps (one day) */
	SWEEP_INTERVAL_MS: 24 * 60 * 60 * 1000,
	/** Delay before the in-memory index is written after a change */
	INDEX_FLUSH_DELAY_MS: 1_000,
	/** Per-session `(since, traceId)` spans kept for timestamp lookups */
	SESSION_HISTORY_SPANS: 50,
	/**
	 * A session with no activity (deliveries, API calls, hooks) for this long
	 * stops being on its trace. Override with CREWLY_TRACE_IDLE_CLEAR_MINUTES.
	 */
	IDLE_CLEAR_MS: 30 * 60 * 1000,
	/**
	 * Most bytes the whole traces folder may take; the oldest traces are
	 * pruned past it (daily sweep and the disk janitor). Override with
	 * CREWLY_TRACES_MAX_TOTAL_MB.
	 */
	MAX_TOTAL_BYTES: 500 * 1024 * 1024,
	/** A pending owner-message root older than this is forgotten */
	PENDING_ROOT_TTL_MS: 6 * 60 * 60 * 1000,
	/** Default and maximum page size of `GET /api/traces/:id` */
	DEFAULT_PAGE_SIZE: 200,
	MAX_PAGE_SIZE: 1_000,
	/** Default and maximum rows of `GET /api/traces` */
	DEFAULT_LIST_LIMIT: 100,
	MAX_LIST_LIMIT: 1_000,
	/**
	 * API paths (relative to /api) whose agent calls are not recorded as skill
	 * calls: Claude Code hooks fire on every tool use, heartbeats are polling,
	 * and reading a trace must not write to it.
	 */
	SKIPPED_SKILL_PATH_PREFIXES: ['/agent-hooks', '/agent-permissions', '/traces', '/heartbeat', '/health'],
	/** HTTP statuses recorded as `guard.block` instead of `error` */
	GUARD_BLOCK_STATUSES: [403, 409, 423, 429],
	// --- Autonomy metrics (#984, specs/2026-10-03-autonomy-metrics.md) ---
	/** A gap with no progress longer than this is a stall. Override: CREWLY_TRACE_STALL_MINUTES, `?stallMinutes=` */
	STALL_MINUTES: 30,
	/** Bounds of a caller-given stall threshold (minutes) */
	STALL_MINUTES_MIN: 1,
	STALL_MINUTES_MAX: 7 * 24 * 60,
	/** Events this long before a stall still explain it (quota, delivery failure) */
	STALL_CAUSE_LOOKBACK_MS: 5 * 60 * 1000,
	/** Without turn events, a session's activity points at most this far apart form one busy period */
	INFERRED_TURN_GAP_MS: 5 * 60 * 1000,
	/** The owner message this close to the root is the ask, not a touch */
	ROOT_GRACE_MS: 2 * 60 * 1000,
	/** The same owner message delivered to two agents within this window is one touch */
	OWNER_MESSAGE_DEDUPE_MS: 60 * 1000,
	/** A dashboard write this close to an owner touch is that touch, not a manual intervention */
	OWNER_ACTION_DEDUPE_MS: 10 * 1000,
	/** How long computed metrics are reused (an ongoing stall keeps growing) */
	METRICS_CACHE_TTL_MS: 60 * 1000,
	/** Most traces whose metrics are cached (≥ MAX_LIST_LIMIT, so one list call never evicts its own rows) */
	METRICS_CACHE_MAX: 1_000,
	/** Most rows of `GET /api/traces` when metrics are embedded (each row may read a whole trace file) */
	METRICS_LIST_MAX: 100,
	/** Default and largest size of the `trace-read` summary (chars) */
	READ_DEFAULT_CHARS: 4_000,
	READ_MIN_CHARS: 600,
	READ_MAX_CHARS: 16_000,
	/** Longest event summary shown in a key-event line of the text summary */
	SUMMARY_EVENT_CHARS: 140,
	/** Stalls listed in the text summary (the longest first) */
	SUMMARY_MAX_STALLS: 5,
	/** Ticket ids named next to a stall count (retro numbers line, trace summary); the rest read "+N more" */
	STALL_TICKETS_SHOWN: 8,
	/** Agents / models listed in the text summary (most expensive first) */
	SUMMARY_MAX_BREAKDOWN: 4,
	/** Stalls kept in a metrics object (the longest; counts cover all) */
	METRICS_MAX_STALL_ITEMS: 50,
	/** Hook event the subagent guard posts to /api/agent-hooks when it sends a subagent back */
	SUBAGENT_SENDBACK_HOOK_EVENT: 'SubagentSendBack',
	/** Most ticket labels kept in a trace's tags (specs/2026-10-03-autopilot-experiments.md) */
	MAX_TAG_LABELS: 20,
	/** Ticket / work item / Request statuses kept in a trace's index entry (the oldest go first) */
	MAX_REF_STATUSES: 40,
	/** Bytes read from the end of a trace file to learn the statuses of a trace that has none in the index */
	REF_STATUS_SCAN_BYTES: 128 * 1024,
} as const;
/**
 * Stall watcher (crewly#1363, crewly#1362, specs/2026-10-17-stall-watcher.md):
 * acts on in-flight work that stopped moving — promises to the owner,
 * claimed WorkItems, and background runs an agent said it started — with
 * one ladder: the agent once, then its lead once, then one plain line to the
 * owner. The owner is never the retry loop.
 */
/**
 * Daily spot check of verified work (crewly#1315): a few verified WorkItems
 * from the last day are re-checked for their artifacts still existing.
 */
export const VERIFIED_SPOT_CHECK_CONSTANTS = {
	/** `=0` switches the sampler off */
	ENV_SWITCH: 'CREWLY_VERIFIED_SPOT_CHECK',
	/** Verified items completed within this window are candidates */
	WINDOW_MS: 24 * 60 * 60 * 1000,
	/** Most WorkItems re-checked per run */
	SAMPLE_SIZE: 10,
	/** How often the service asks whether today's run is still owed */
	CHECK_INTERVAL_MS: 60 * 60 * 1000,
	/** Delay before the first check after boot */
	BOOT_DELAY_MS: 5 * 60 * 1000,
	/** State file under CREWLY_HOME: the last run's day and result */
	STATE_FILE: 'verified-spot-check.json',
	/** Title of the owner alert when a sampled artifact is gone */
	OWNER_ALERT_TITLE: 'Verified work spot check',
	/** Discrepancies listed under the digest line (the rest are counted) */
	MAX_LISTED_DISCREPANCIES: 5,
	/** Longest WorkItem title quoted in a discrepancy row */
	TITLE_MAX_CHARS: 60,
} as const;

export const STALL_WATCHER_CONSTANTS = {
	/** `=false` switches the watcher off entirely */
	ENV_KILL_SWITCH: 'CREWLY_STALL_WATCHER',
	/** `=true` / `=false` forces dry run on / off (default: dry run until armed for ARM_DELAY_MS) */
	ENV_DRY_RUN: 'CREWLY_STALL_WATCHER_DRY_RUN',
	/** State file under CREWLY_HOME: in-flight runs, ladder stamps, pending claim checks, the armed time */
	STATE_FILE: 'in-flight-runs.json',
	/** State file format version */
	STATE_VERSION: 1,
	/** How often the watcher looks (ms) */
	INTERVAL_MS: 5 * 60 * 1000,
	/** First pass this long after boot, after the boot-pressure gate (ms) */
	BOOT_DELAY_MS: 3 * 60 * 1000,
	/**
	 * Like the janitor's retention deletes: the first pass records when it ran
	 * and only logs; the watcher sends nothing until this long after that (ms).
	 */
	ARM_DELAY_MS: 24 * 60 * 60 * 1000,
	/** The agent is re-briefed at this multiple of its own estimate past the promise / run start */
	AGENT_STEP_MULTIPLIER: 1.5,
	/** ... but never sooner than this after the promise (ms) */
	MIN_AGENT_STEP_MS: 20 * 60 * 1000,
	/** The lead is told at this multiple of the estimate */
	LEAD_STEP_MULTIPLIER: 3,
	/** The owner hears one line when the lead has not answered in the thread this long after being told (ms) */
	LEAD_GRACE_MS: 30 * 60 * 1000,
	/** At most one watcher nudge per agent per this long (ms) */
	NUDGE_COOLDOWN_MS: 30 * 60 * 1000,
	/** At most one owner line per stalled item per this long (ms) */
	OWNER_LINE_INTERVAL_MS: 24 * 60 * 60 * 1000,
	/** A background run with no duration in the text is expected back after this long (ms) */
	RUN_DEFAULT_ESTIMATE_MS: 60 * 60 * 1000,
	/** An agent with a run in flight is not idle-stopped or evicted until expectedBy + this (ms) */
	RUN_PROTECTION_GRACE_MS: 30 * 60 * 1000,
	/** A run record older than this is dropped whatever happened (ms) */
	RUN_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/** Ladder stamps of an item not seen for this long are forgotten (ms) */
	LADDER_TTL_MS: 7 * 24 * 60 * 60 * 1000,
	/** Most in-flight runs kept */
	MAX_RUNS: 200,
	/** Characters of a run's sentence kept in its record and in nudges */
	RUN_HEAD_MAX_CHARS: 160,
	/** Characters of the context message quoted in a promise re-brief */
	CONTEXT_MAX_CHARS: 300,
	/** Characters of a promise / title quoted in a nudge or an owner line */
	QUOTE_MAX_CHARS: 120,
	/**
	 * A claimed WorkItem whose trace shows no progress (no tool calls, posts
	 * or worktree changes) for this long is stalled; the same again after the
	 * nudge releases the claim (ms). Shares the autonomy-metrics threshold.
	 */
	CLAIM_STALL_MS: 30 * 60 * 1000,
	/** The claim-check window around "X is doing it": a WorkItem / ticket for X created this long before or after (ms) (crewly#1362) */
	CLAIM_CHECK_WINDOW_MS: 10 * 60 * 1000,
	/** Most pending claim checks kept */
	MAX_PENDING_CLAIMS: 200,
	/** Opens every watcher line to an agent */
	NUDGE_TAG: '[STALL]',
	/** Opens a claim-check line to an agent */
	CLAIM_CHECK_TAG: '[CLAIM-CHECK]',
	/** Title of the owner's Slack notice */
	OWNER_ALERT_TITLE: 'Stalled work',
	/**
	 * An agent saying it started something that runs on its own (a render, a
	 * background process, a sub-agent). Registered only together with a
	 * duration the open-items parser understands ("预计 1 小时左右", "about 40 min").
	 */
	BACKGROUND_RUN_PATTERN:
		/开跑|已经在跑|在跑了|跑起来了|在渲染|渲染中|正在渲染|正在生成|生成中|子任务在做|子\s*agent\s*在(?:做|跑)|后台(?:在)?跑|后台(?:在)?(?:做|生成|渲染)|已经启动|启动了(?:渲染|生成|任务|流程)|\bkicked off\b|\bstarted (?:the|a|another) (?:run|render|job|batch|build|export|background|sub-?agent)\b|\bis rendering\b|\brendering now\b|\brunning in the background\b|\brunning now\b|\blaunched (?:a|the|another) (?:run|render|job|batch|build|sub-?agent)\b|\bspun up (?:a|the) (?:sub-?agent|run|job)\b/iu,
	/**
	 * An agent saying it submitted jobs to an outside generator that runs them on
	 * its own (Flow / Veo renders, a generation batch): registered even with no
	 * duration, expected back after RUN_DEFAULT_ESTIMATE_MS (crewly#1386). Needs
	 * ASYNC_JOB_NOUN_PATTERN in the same sentence ("提交了 PR" is not a run).
	 */
	SUBMITTED_JOB_PATTERN: /已经提交|已提交|提交了|提交到|\bsubmitted\b|\bqueued\b|\benqueued\b/iu,
	/** What a submitted async job is: a render or generation on an outside tool */
	ASYNC_JOB_NOUN_PATTERN: /\bFlow\b|\bVeo\b|\bSora\b|\bKling\b|\bRunway\b|Midjourney|渲染|片段|视频|镜头|\bclips?\b|\brenders?\b|\bgenerations?\b|\bvideos?\b/iu,
	/** "等它跑完" / "让它们跑完" / "once they are done": waiting for a run to finish, not a report that it did */
	RUN_AWAITED_PATTERN: /(?:让|等|待)[^，,。；;！!]{0,8}?(?:跑完|渲染完|生成完|做完|出来)|\b(?:once|when|until|after) (?:it|they|these|those|the \w+(?: \w+)?) (?:are |is )?(?:done|finished|ready|completed?)\b/giu,
	/** A later post by the same agent in the thread that reports the run finished or failed */
	RUN_FINISHED_PATTERN:
		/跑完|渲染完|生成完|做好了|做完了|完成了|搞定|出来了|好了[，,。！!]|失败|挂了|报错|出错|中断|没跑完|跑崩|\bdone\b|\bfinished\b|\bcompleted\b|\bfailed\b|\bcrashed\b|\berrored\b|\baborted\b|\bready\b|\bhere (?:it|they) (?:is|are)\b|\battached\b/iu,
	/** A link or a file in a post counts as a deliverable */
	DELIVERABLE_PATTERN: /https?:\/\/\S+|\S+\.(?:mp4|mov|webm|gif|png|jpe?g|pdf|zip|md|csv|xlsx?|pptx?|docx?|wav|mp3)\b/iu,
	/** Chinese verbs that make "<Name> …" a claim that the named teammate is doing the work (crewly#1362) */
	CLAIM_ZH_AFTER_NAME: '(?:已经)?(?:在做|在弄|在处理|在搞|在跟|在推进|在准备|在出|在写|在剪|在录|在改|负责|去做|来做|接了|接手|正在)',
	/** Chinese verbs that make "… <Name>" a hand-off to the named teammate */
	CLAIM_ZH_BEFORE_NAME: '(?:交给|让|叫|由|派给|丢给|转给|安排)',
	/** English verbs after the name: "Pia is (already) doing / on / making / working on it" */
	CLAIM_EN_AFTER_NAME: "(?:is|'s|has been|will be|was|are|'re)\\s+(?:already\\s+)?(?:doing|on|making|working on|handling|building|taking|taking care of|writing|producing|rendering|editing|cutting|preparing|drafting|looking into|picking (?:it|this) up)",
	/** English hand-off before the name: "handed it to Pia", "assigned this to Pia" */
	CLAIM_EN_BEFORE_NAME: '(?:handed|gave|passed|assigned|delegated|sent|routed)\\s+(?:it|this|that|the\\s+\\w+(?:\\s+\\w+)?)\\s+(?:over\\s+)?to',
	/**
	 * Words before the hand-off that make it a plan, not a claim (crewly#1427 item 5):
	 * "你看过说可以，我再交给 Dex", "会随这次一起交给 Dex", "你说改，我就做成改动交给 Owen",
	 * "最后「放进 Flopost」：卡交给 Dex 带进下一次发版" — the 2026-10-23 false nudges.
	 */
	CLAIM_PLAN_ZH: /再|(?<!刚)才|会|将|然后|接着|最后|还差|下一步|下一?次|之后|以后|到时候?|打算|计划|准备|如果|要是|一旦|等(?:你|他|她|我|大家)|你(?:说|点|看过|选好|定了?|批准|同意|确认)|说(?:可以|行|好|OK)/iu,
	/** English words before the hand-off that make it a plan: "once you approve, Pia will be doing it", "then I'll hand it to Dana" */
	CLAIM_PLAN_EN: /\b(?:will|would|once|if|then|next|later|unless|plan(?:s|ning)? to|going to|as soon as)\b|'ll\b/iu,
} as const;


/**
 * Token usage: the unit, the stats endpoint, and the Codex / Antigravity
 * ledgers (specs/2026-10-02-spend-cap.md).
 */
export const USAGE_CONSTANTS = {
	/**
	 * Tokens per US dollar, used ONCE to convert settings written in USD
	 * (the ticket autopilot's `dailyBudgetUsd`, pre-token spend caps) to
	 * tokens; each conversion is logged. A round migration default, not a
	 * price: the owner's Mac blended ~0.66M tokens per API-equivalent $ in the
	 * 7 days to 2026-10-01 (Opus 0.51M/$, Sonnet 2–3M/$, DeepSeek ~11M/$;
	 * cache reads are >99% of the tokens), so a converted budget is within
	 * 1.5× of what the dollar figure bought.
	 */
	TOKENS_PER_USD: 1_000_000,
	/** groupBy values of GET /api/system/usage */
	GROUP_BY: ['agent', 'team', 'project', 'workItem', 'runtime', 'day', 'model'] as readonly string[],
	/** Row key / label of usage whose model the source did not record (or recorded as a `<runtime>-default` placeholder) */
	UNKNOWN_MODEL_KEY: '(unknown-model)',
	UNKNOWN_MODEL_LABEL: 'Unknown model',
	/** Rows returned for groupBy=workItem (highest first) */
	MAX_WORK_ITEM_ROWS: 50,
	/** Row key / label (groupBy=workItem) of usage while the agent had no work item running */
	NO_WORK_ITEM_KEY: '(no-work-item)',
	NO_WORK_ITEM_LABEL: '(no work item)',
	/** Label of usage no team / project / work item can be attributed to */
	UNATTRIBUTED: '(unattributed)',
} as const;

/**
 * Usage breakdown for the portal's Limits page
 * (`GET /api/usage/breakdown`, services/usage/usage-breakdown.service.ts).
 *
 * There is no price table here on purpose: costs are API list prices from
 * the one table in `services/monitoring/model-pricing.ts`.
 */
export const USAGE_BREAKDOWN_CONSTANTS = {
	/** `period` values: local today, the last 7 local days (today included), the local calendar month so far */
	PERIODS: ['today', '7d', 'month'] as readonly string[],
	DEFAULT_PERIOD: 'today',
	/** `by` values */
	GROUPINGS: ['agent', 'team', 'login', 'model', 'task'] as readonly string[],
	DEFAULT_BY: 'agent',
	/** Most rows returned; the smallest ones past it are summed into the {@link OTHER_KEY} row */
	MAX_ROWS: 200,
	/** Longest row label (a task title is cut to its first line and this length) */
	MAX_LABEL_CHARS: 120,
	/** Row key of usage that happened while the agent was on no task (by=task) */
	NO_TASK_KEY: '(no-task)',
	/** Row key of usage of sessions that are in no team (by=team) */
	NO_TEAM_KEY: '(no-team)',
	/** Row key that sums the rows past {@link MAX_ROWS} */
	OTHER_KEY: '(other)',
	/**
	 * by=task: the category of a task, from what its run was started by (the
	 * trace's root kind). A kind not listed is a ticket.
	 */
	TASK_CATEGORY_BY_ROOT: {
		request: 'request',
		owner_message: 'conversation',
		unsolicited: 'agent_started',
		ticket: 'ticket',
		triage: 'ticket',
	} as Readonly<Record<string, string>>,
	TASK_CATEGORY_DEFAULT: 'ticket',
	/**
	 * by=task: the category of usage no ticket claimed, from what started the
	 * turn (`UsageFact.cause`, a turn-trigger kind). A cause not listed, or
	 * none, is {@link UNTRACKED_CATEGORY}.
	 */
	NO_TICKET_CATEGORY_BY_CAUSE: {
		scheduled: 'scheduled',
		owner_message: 'conversation',
		agent_message: 'coordination',
		delegated_result: 'coordination',
		status: 'coordination',
		dispatch: 'coordination',
		redelivery: 'coordination',
		follow_up: 'follow_up',
		owner_report_due: 'follow_up',
		follow_through: 'follow_up',
		stale_item: 'follow_up',
		decision: 'follow_up',
		restart: 'restart',
		app_change: 'system',
		system: 'system',
	} as Readonly<Record<string, string>>,
	/** Category of usage whose start nothing recorded (older facts, and usage the ledger never saw) */
	UNTRACKED_CATEGORY: 'untracked',
	/** Runtimes Crewly has no token source for: their agents are listed as reporting no counts */
	NO_COUNT_RUNTIMES: ['opencode-cli'] as readonly string[],
	/** How long one answer is kept (ms): pages switch groupings back and forth */
	CACHE_MS: 30_000,
} as const;

/**
 * Subscription window report (`GET /api/system/usage/claude-window`).
 *
 * Anthropic bills a Claude subscription against rolling windows, not a daily
 * quota, and exposes no endpoint for how much of one is left. Claude Code
 * writes the real window state into its transcript only when a request is
 * *rejected* (`quotaLimits`), so a live percentage cannot be read — what can
 * be read is the tokens spent inside each window, from the same transcripts.
 */
export const CLAUDE_WINDOW_CONSTANTS = {
	/** Rolling windows Anthropic applies to a subscription. */
	WINDOWS: [
		{ id: 'five_hour', label: '5-hour window', hours: 5 },
		{ id: 'seven_day', label: '7-day window', hours: 24 * 7 },
	] as const,
	/**
	 * Bytes read from the end of one transcript before giving up on it.
	 *
	 * Transcripts are append-only and chronological, so the reader walks
	 * backwards and stops at the first turn older than the window asked for.
	 * Five hours of a busy machine is a few megabytes; a full week was 676 MB
	 * and 25 seconds when measured on 2026-10-12, which is why the 7-day
	 * window is opt-in and says `partial` when this cap cut it short. A number
	 * that is quietly 29% low is worse than one labelled incomplete.
	 */
	MAX_TAIL_BYTES_PER_FILE: 64 * 1024 * 1024,
	/** Size of each backward read. */
	TAIL_CHUNK_BYTES: 1024 * 1024,
	/** Transcripts older than this are not opened at all. */
	MAX_FILE_AGE_HOURS: 24 * 8,
	/**
	 * Bytes read from the end of each transcript when hunting for the last
	 * refusal.
	 *
	 * The refusal that matters is "when did I last run out", which is usually
	 * older than the 5-hour window the report measures, so it is a separate
	 * pass. A refusal is written where work stopped and then scrolls up as the
	 * conversation continues: 256 KB missed yesterday's on the machine this
	 * was built on, 8 MB found it and cost 180 ms across 15 transcripts.
	 */
	LIMIT_SCAN_TAIL_BYTES: 8 * 1024 * 1024,
	/** Report is recomputed at most this often (ms). */
	CACHE_TTL_MS: 60_000,
	/** Transcripts stat'ed in parallel while listing (bounds open file handles). */
	STAT_CONCURRENCY: 16,
} as const;

/** One rolling window of a Claude subscription. */
export type ClaudeWindowId = (typeof CLAUDE_WINDOW_CONSTANTS.WINDOWS)[number]['id'];

/** Codex rollout usage sync (`~/.codex/sessions/**\/rollout-*.jsonl`). */
export const CODEX_USAGE_SYNC_CONSTANTS = {
	/** Poll interval (ms) */
	SYNC_INTERVAL_MS: 60_000,
	/** Cursor file under CREWLY_HOME */
	CURSOR_FILE: 'codex-rollout-cursors.json',
	/** Model recorded when a rollout names none */
	DEFAULT_MODEL: 'codex-cli-default',
	/** Directory entries visited when looking a rollout up by id */
	MAX_SCAN_ENTRIES: 20_000,
} as const;

/** Antigravity (`agy`) usage sync — best effort, see the spec. */
export const ANTIGRAVITY_USAGE_SYNC_CONSTANTS = {
	/** Poll interval (ms) */
	SYNC_INTERVAL_MS: 60_000,
	/** Cursor file under CREWLY_HOME */
	CURSOR_FILE: 'antigravity-usage-cursors.json',
	/** Model recorded (agy stores its model as an enum, not a name) */
	MODEL: 'antigravity-cli-default',
	/**
	 * Protobuf path of the usage message in a `steps.metadata` blob (field 9),
	 * and its input / output token fields. Undocumented — read from agy 1.x
	 * conversation databases; a blob without them is skipped, never guessed.
	 */
	USAGE_FIELD: 9,
	INPUT_FIELD: 2,
	OUTPUT_FIELD: 3,
	/** Input tokens served from the cache, on top of INPUT_FIELD (absent when none were) */
	CACHED_FIELD: 5,
} as const;

/**
 * Runtime fallback: switch an agent to another runtime when its runtime runs
 * out of usage, and back when the limit resets.
 * specs/2026-10-01-runtime-fallback.md
 */
/**
 * A planned relaunch (the runtime fallback moving an agent to another
 * runtime and back) is not a crash or a hang: the restart / heartbeat / hung
 * monitors ignore the session for this long and send no alarm.
 */
export const PLANNED_RELAUNCH_CONSTANTS = {
	/** How long a session counts as "being relaunched on purpose" */
	WINDOW_MS: 5 * 60_000,
	/**
	 * How long a deliberate stop (idle timeout, owner stop) keeps the ghost
	 * check away while the session is torn down and storage catches up.
	 * Short on purpose: a terminate that dies half-way must become visible.
	 */
	STOP_WINDOW_MS: 30_000,
	/** Reason recorded for a deliberate stop */
	STOP_REASON: 'deliberate_stop',
} as const;

export const RUNTIME_FALLBACK_CONSTANTS = {
	/** Longest sign-in code the dashboard types into a login (Claude's is about 100 characters) */
	MAX_LOGIN_CODE_LENGTH: 512,
	/**
	 * Name the dashboard uses for a runtime's main (default) sign-in in the
	 * `/logins/:runtime/:name` routes. The leading "_" keeps it out of the
	 * account-name space, so it can never collide with an account.
	 */
	MAIN_LOGIN_NAME: '_main',
	/** State + settings file under CREWLY_HOME */
	STATE_FILE: 'runtime-fallback.json',
	/** Default global fallback chain */
	DEFAULT_CHAIN: ['claude-code', 'crewly-agent', 'antigravity-cli'] as readonly string[],
	/** Model a Crewly Agent fallback runs (provider/model) */
	DEFAULT_CREWLY_AGENT_MODEL: 'deepseek/deepseek-flash',
	/** Default switch-back probe cadence */
	DEFAULT_PROBE_INTERVAL_MINUTES: 15,
	/** Bounds of the probe cadence setting */
	MIN_PROBE_INTERVAL_MINUTES: 5,
	MAX_PROBE_INTERVAL_MINUTES: 240,
	/** Main tick (switch-back checks, idle-boundary reverts) */
	TICK_MS: 30_000,
	/** How many switch-backs run at once (a relaunch can take ~100 s; one slow agent must not hold up the rest). */
	REVERT_CONCURRENCY: 3,
	/** A switch-back that waited this long for its agent to look idle goes ahead anyway (a busy flag that never clears must not strand it on the fallback). */
	REVERT_FORCE_AFTER_MS: 10 * 60_000,
	/** Poll while waiting for an agent's safe point */
	SAFE_POINT_POLL_MS: 5_000,
	/** Longest wait for a safe point before switching anyway (a limit ends the turn) */
	SAFE_POINT_MAX_WAIT_MS: 3 * 60_000,
	/** Wait after the first switch of an event before the owner DM (so the count means something) */
	NOTICE_DELAY_MS: 45_000,
	/** Probe again this long after a parsed reset time */
	RESET_GRACE_MS: 2 * 60_000,
	/**
	 * Out of money/credit (DeepSeek 402 "Insufficient Balance", "credit
	 * balance is too low"): no reset time and no timed retry — only a probe,
	 * at most this often, can bring the runtime back.
	 */
	BILLING_PROBE_INTERVAL_MS: 6 * 60 * 60_000,
	/**
	 * A limit seen again this soon after a switch-back counts as a failed
	 * switch-back, so the count only starts over after one that sticks. It was
	 * 30 minutes: Antigravity's rate limit came back 48 minutes after a
	 * switch-back, the count started over, and agents flapped every half hour
	 * (110 switches on 2026-12-18).
	 */
	FAILED_REVERT_WINDOW_MS: 3 * 60 * 60_000,
	/** Wait before switching back after the first failed switch-back; it doubles with each further one */
	REVERT_BACKOFF_BASE_MS: 30 * 60_000,
	/** Longest wait before switching back after failed switch-backs (not for billing) */
	MAX_REVERT_BACKOFF_MS: 8 * 60 * 60_000,
	/**
	 * A runtime that came back on a clock (no probe could prove it) is tried by
	 * one agent first; the others follow once it has run on it this long
	 * without hitting a limit (it is relaunched with a kickoff note, so it takes
	 * a turn at once).
	 */
	CANARY_CONFIRM_MS: 10 * 60_000,
	/** Each failed switch-back doubles the probe interval, up to this */
	MAX_PROBE_BACKOFF_MS: 24 * 60 * 60_000,
	/** Where the owner tops up, by billing provider */
	TOP_UP_URLS: {
		deepseek: 'platform.deepseek.com',
		anthropic: 'console.anthropic.com/settings/billing',
		openai: 'platform.openai.com/settings/organization/billing',
		google: 'aistudio.google.com/usage',
	} as Readonly<Record<string, string>>,
	/**
	 * Antigravity CLI on a Gemini API key (pay per use), as a fallback target
	 * for when its Google subscription login runs out of quota. A session on
	 * it gets the key and `--settings {"modelProvider":"gemini"}` for itself
	 * alone; agy's own settings (and every other agy agent) are not changed.
	 */
	ANTIGRAVITY_API_TARGET: 'antigravity-cli@api',
	/** Label of {@link ANTIGRAVITY_API_TARGET} */
	ANTIGRAVITY_API_LABEL: 'Antigravity CLI (Gemini API key)',
	/** A probe that says "fine" mutes detection for this long (false positive) */
	FALSE_POSITIVE_MUTE_MS: 10 * 60_000,
	/** Transient rate limits on one session that escalate to a usage limit */
	TRANSIENT_ESCALATE_COUNT: 4,
	TRANSIENT_WINDOW_MS: 10 * 60_000,
	/** Horizon of an escalated transient limit */
	TRANSIENT_ESCALATED_HORIZON_MS: 30 * 60_000,
	/** A revert is not attempted while the PTY wrote within this window */
	IDLE_QUIET_MS: 20_000,
	/**
	 * A session's model turn (a Claude Code PreToolUse hook) counts as proof that
	 * its runtime target has usage only this long after the target was marked out
	 * of usage (a response already streaming when the limit hit is not proof)
	 */
	WORKING_EVIDENCE_GRACE_MS: 2 * 60_000,
	/** Working-evidence reports of one session are looked at no more often than this */
	WORKING_EVIDENCE_THROTTLE_MS: 60_000,
	/** Smoke tests */
	SMOKE: {
		TEAM_PREFIX: 'zz-runtime-smoke-',
		MEMBER_NAME: 'smoke',
		MEMBER_ROLE: 'developer',
		TIMEOUT_MS: 5 * 60_000,
		POLL_MS: 3_000,
		/** Keep finished jobs this long for GET */
		JOB_TTL_MS: 60 * 60_000,
		/** Lines read from the agent's screen / log while waiting */
		CAPTURE_LINES: 200,
		/** Screen lines kept in a failure report */
		SCREEN_LINES: 60,
	},
	/** Display names used in owner messages and badges */
	LABELS: {
		'claude-code': 'Claude Code',
		'codex-cli': 'Codex',
		'antigravity-cli': 'Antigravity',
		'gemini-cli': 'Gemini CLI',
		'opencode-cli': 'OpenCode',
		'crewly-agent': 'Crewly Agent',
	} as Readonly<Record<string, string>>,
	/** Short names for "(Claude limit)" */
	SHORT_LABELS: {
		'claude-code': 'Claude',
		'codex-cli': 'Codex',
		'antigravity-cli': 'Antigravity',
		'gemini-cli': 'Gemini',
		'opencode-cli': 'OpenCode',
		'crewly-agent': 'Crewly Agent',
	} as Readonly<Record<string, string>>,
} as const;

/**
 * The owner's other accounts of runtimes other than Claude Code, as fallback
 * targets `<runtime>@<name>` (Claude Code's are in HARNESS_CONSTANTS.CLAUDE.ACCOUNTS).
 * specs/2026-10-01-runtime-fallback.md "More accounts".
 */
export const RUNTIME_ACCOUNTS_CONSTANTS = {
	/**
	 * Names no account of these runtimes may take: `api` is
	 * `antigravity-cli@api` (the fallback Gemini API key).
	 */
	RESERVED_NAMES: ['api', 'code', 'cli', 'account', 'accounts', 'default'] as readonly string[],
	/**
	 * Antigravity CLI (`agy`) keeps its login under `$HOME/.gemini/antigravity-cli`
	 * and has no flag or variable to move it, so an account runs with its own
	 * HOME: `<CREWLY_HOME>/antigravity-accounts/<name>/home`. Every entry of the
	 * owner's home is linked into it (git, ssh, gh, projects keep working),
	 * except `.gemini`, whose `antigravity-cli` folder is linked entry by entry
	 * minus what belongs to one login or one running server.
	 */
	ANTIGRAVITY: {
		DIR: 'antigravity-accounts',
		HOME_SUBDIR: 'home',
		GEMINI_DIR: '.gemini',
		CLI_DIR: 'antigravity-cli',
		/** agy's login file (Crewly only checks that it exists, never reads it) */
		TOKEN_FILE: 'antigravity-oauth-token',
		/**
		 * macOS: agy also reads its login from the login keychain (service
		 * "gemini"), and a keychain login wins over the account's own file. The
		 * account's `Library` is therefore a real folder linking every entry of
		 * the owner's but `Keychains`, so the owner's keychain login stays out of
		 * sight. (Other keychain logins, e.g. `gh`, are out of sight too.)
		 */
		LIBRARY_DIR: 'Library',
		HIDDEN_LIBRARY_ENTRIES: ['Keychains'] as readonly string[],
		/** `agy login --status` per account is re-checked at most this often */
		LOGIN_STATUS_TTL_MS: 5 * 60_000,
		LOGIN_STATUS_TIMEOUT_MS: 15_000,
		/** Entries of `~/.gemini/antigravity-cli` an account keeps to itself */
		PRIVATE_ENTRIES: [
			'antigravity-oauth-token',
			'daemon',
			'presence',
			'persistent_terminals',
			'log',
			'cli.log',
			'crashes',
			'jetski_state.pbtxt',
			'installation_id',
			'last_check.timestamp',
			'updater',
		] as readonly string[],
		/**
		 * An account session runs agy's embedded server: a shared `agy server`
		 * started by another login must never serve it.
		 */
		NO_SERVER_FLAG: '--no-server',
	},
	/**
	 * Codex CLI: an account is its own `CODEX_HOME`
	 * (`<CREWLY_HOME>/codex-accounts/<name>`). Conversations (`sessions`) and
	 * the owner's prompts/skills are linked from `~/.codex`; the login and the
	 * daemon state stay per account; `config.toml` is copied once.
	 */
	CODEX: {
		DIR: 'codex-accounts',
		PRIVATE_ENTRIES: [
			'auth.json',
			'auth.json.lock',
			'auth.lock',
			'app-server-control',
			'app-server-daemon',
			'installation_id',
			'log',
			'tmp',
			'config.toml',
		] as readonly string[],
		/** Copied (not linked) into a new account */
		COPIED_FILES: ['config.toml'] as readonly string[],
		/** Linked even before the owner's Codex created them, so every account shares conversations */
		SHARED_DIRS: ['sessions', 'archived_sessions'] as readonly string[],
		/** OpenAI key check */
		OPENAI_MODELS_URL: 'https://api.openai.com/v1/models',
		KEY_CHECK_TIMEOUT_MS: 15_000,
	},
	/** Crewly Agent profiles: `crewly-agent@<name>` = a provider/model and its own API key */
	CREWLY_AGENT: {
		/** Key check endpoints (OpenAI-compatible model lists) */
		MODELS_URLS: {
			deepseek: 'https://api.deepseek.com/v1/models',
			openai: 'https://api.openai.com/v1/models',
		} as Readonly<Record<string, string>>,
		KEY_CHECK_TIMEOUT_MS: 15_000,
	},
} as const;

/**
 * Per-session usage-limit state (2026-10-16 incident: the orchestrator sat on
 * Claude Code's weekly-limit menu for ~38 hours while Crewly restarted it,
 * waited for its prompt, and reported it "active and ready"). While a session
 * is usage-limited it is not restarted, not waited on and not written to.
 */
export const USAGE_LIMIT_STATE_CONSTANTS = {
	/** How long to back off when the limit message names no reset time (ms) */
	NO_RESET_BACKOFF_MS: 30 * 60 * 1000,
	/** Grace after the parsed reset time before the session is tried again (ms) */
	RESET_GRACE_MS: 2 * 60 * 1000,
	/**
	 * Furthest a parsed reset time may lie ahead. Weekly limits reset within
	 * 7 days; a dated message further out is an old one (a past "Oct 10" is
	 * read as next year's), so it is not trusted.
	 */
	MAX_RESET_AHEAD_MS: 8 * 24 * 60 * 60 * 1000,
	/** Trailing non-empty screen lines inspected for a usage-limit state */
	SCREEN_TAIL_LINES: 25,
	/** Longest a held queue waits before looking at the state again (ms) */
	RECHECK_MAX_MS: 60_000,
	/** Delay between the keys that answer the usage-limit menu (ms) */
	MENU_KEY_DELAY_MS: 300,
	/** Marker on a delivery result held because the agent is usage-limited */
	QUEUED_MARKER: '[USAGE_LIMITED]',
	/**
	 * Fewest printable characters (whitespace collapsed) a live output chunk
	 * needs to count as fresh activity that lifts a usage-limit state; cursor
	 * moves and spinner ticks stay below it.
	 */
	FRESH_OUTPUT_MIN_CHARS: 40,
	/**
	 * After a limit is last seen (or its menu answered), activity this soon is
	 * not trusted to lift the state: it is the repaint of the limit screen or
	 * of the key Crewly pressed (ms).
	 */
	LIFT_GRACE_MS: 10_000,
} as const;

/**
 * Per-person access (issue #968, epic #967): the people directory, the person
 * each agent turn acts for, and grant sharing. specs/per-person-access.md
 */
export const PEOPLE_CONSTANTS = {
	/** People directory under CREWLY_HOME */
	STORE_FILE: 'people.json',
	/** Who each agent session acts for, under CREWLY_HOME */
	ACTING_FOR_FILE: 'acting-for.json',
	/** Person id of the instance owner — always this, whatever their Slack user id (stored and sent to Cloud) */
	OWNER_ID: 'owner',
	/** Env var naming the owner's Slack user id(s), comma-separated — for Slack credentials from env (no installer known) */
	OWNER_SLACK_USER_ID_ENV: 'SLACK_OWNER_USER_ID',
	/** How long after an agent read a person's grant a wiki page it writes is tagged with that person (#969) */
	PRIVATE_SOURCE_WINDOW_MS: 20 * 60 * 1000,
	/** Most agent sessions the private-source tracker remembers */
	PRIVATE_SOURCE_SESSIONS_MAX: 500,
	/**
	 * chat-v2 message metadata key: people (ids) whose connector grants the
	 * writing agent read inside the private-source window. Marks the message as
	 * private-sourced, so a reader that is not one of those people (the ops
	 * sidecar, for one) withholds it.
	 */
	PRIVATE_SOURCE_METADATA_KEY: 'privateSourcePeople',
	/** Error code when Crewly Cloud is too old for per-person access (sharing endpoint missing) */
	CLOUD_UPDATE_REQUIRED_CODE: 'cloud_update_required',
	/** What the dashboard shows for that */
	CLOUD_UPDATE_REQUIRED_MESSAGE: 'Requires a Cloud update',
	/** Roles a person can have */
	ROLES: ['owner', 'member', 'guest'] as readonly string[],
	/** Role a newly seen Slack user gets */
	DEFAULT_ROLE: 'member',
	/** Headers the backend sends Cloud with each credential request (never taken from an agent) */
	ACTING_FOR_HEADER: 'X-Crewly-Acting-For',
	ACTING_FOR_ROLE_HEADER: 'X-Crewly-Acting-For-Role',
	/** Cloud's refusal code when the person may not use a grant */
	NOT_PERMITTED_CODE: 'not_permitted',
	/** What an agent is told to do with that refusal */
	NOT_PERMITTED_HINT: 'Tell the person you are working for exactly this, in one line. Do not retry, and do not use another account or connector to get around it.',
	/** Grant sharing modes: only the person who authorized it, named people, or every member (not guests) */
	SHARING_MODES: ['owner', 'people', 'members'] as readonly string[],
	/** Longest display name kept */
	MAX_NAME_LENGTH: 80,
	/** Slack user ids (`U…` / `W…`) */
	SLACK_USER_ID_PATTERN: /^[UW][A-Z0-9]{2,30}$/,
} as const;

/**
 * Daily signal digest (#987, specs/2026-10-03-signal-digest.md): a team lead
 * turns a site's signals (GA4, Search Console, inbound mail, errors) into 3–5
 * actions; the owner answers Do / Skip per action on one Slack card, and Do
 * opens an experiment ticket.
 */
export const SIGNAL_DIGEST_CONSTANTS = {
	/** Persisted digests under CREWLY_HOME */
	STORE_FILENAME: 'signal-digests.json',
	/** Id prefix of a digest (`SD-<n>`) */
	ID_PREFIX: 'SD-',
	/** Actions per digest */
	MIN_ITEMS: 3,
	MAX_ITEMS: 5,
	/** Field length caps (characters) */
	SITE_MAX_CHARS: 120,
	KEY_MAX_CHARS: 160,
	SIGNAL_MAX_CHARS: 400,
	PROPOSAL_MAX_CHARS: 200,
	EXPECTED_MAX_CHARS: 240,
	EFFORT_MAX_CHARS: 60,
	METRIC_MAX_CHARS: 200,
	/** Ticket titles are cut here */
	TICKET_TITLE_MAX_CHARS: 120,
	/** Item sources an action can name */
	SOURCES: ['ga4', 'gsc', 'inbox', 'errors', 'other'] as readonly string[],
	/** An action the owner chose Do on is not proposed again for this long (ms) */
	DO_BLOCK_MS: 90 * 24 * 60 * 60 * 1000,
	/** An action the owner skipped is not proposed again for this long (ms) */
	SKIP_BLOCK_MS: 30 * 24 * 60 * 60 * 1000,
	/** Experiment observation window written on Do tickets (days, #986 default) */
	EXPERIMENT_WINDOW_DAYS: 14,
	/** Labels on the ticket a Do creates */
	TICKET_LABELS: ['experiment', 'signal-digest'] as readonly string[],
	/** Status of the ticket a Do creates */
	TICKET_STATUS: 'ready',
	/**
	 * Block Kit action ids: `decision:signal:<n>:<do|skip>`. The `decision:`
	 * prefix rides the existing Socket Mode / Cloud interactivity route; the
	 * decision service ignores these (their value has no decision id).
	 */
	ACTION_PREFIX: 'decision:signal:',
	/** Digests are kept this long after their last change, then pruned (ms) */
	KEEP_MS: 180 * 24 * 60 * 60 * 1000,
	/**
	 * A site's digest proposed within this window with actions still open
	 * stands: proposing again returns it (same actions) or answers 409.
	 */
	DUPLICATE_WINDOW_MS: 20 * 60 * 60 * 1000,
	/** A source report older than this is not attached to a new digest (ms) */
	SOURCE_REPORT_MAX_AGE_MS: 20 * 60 * 60 * 1000,
	/** Source names / failure details are cut at these lengths */
	SOURCE_NAME_MAX_CHARS: 40,
	SOURCE_DETAIL_MAX_CHARS: 200,
	/** Most sources one report may list */
	MAX_SOURCES: 10,
	/** How the card names the known sources */
	SOURCE_LABELS: { ga4: 'GA4', gsc: 'Search Console', inbox: 'Inbox', errors: 'Site errors' } as Readonly<Record<string, string>>,
} as const;

/**
 * Experiment cards (issue #986, epic #982): a hypothesis on an optimisation
 * ticket, measured automatically at the end of its window. specs/experiment-cards.md
 */
export const EXPERIMENT_CONSTANTS = {
	/** Experiment store under CREWLY_HOME */
	STORE_FILE: 'experiments.json',
	/** Id prefix (EXP-1, EXP-2, …) */
	ID_PREFIX: 'EXP-',
	/** Default observation window; whole weeks keep weekdays balanced */
	DEFAULT_WINDOW_DAYS: 14,
	/** Shortest / longest window accepted */
	MIN_WINDOW_DAYS: 7,
	MAX_WINDOW_DAYS: 90,
	/** Days a source's numbers take to settle (Search Console 2-3, GA4 1-2) */
	SOURCE_LAG_DAYS: { gsc: 3, ga4: 2 } as Readonly<Record<string, number>>,
	/** Measures each source offers (the seo-ops `metric` command) */
	SOURCE_MEASURES: {
		gsc: ['clicks', 'impressions', 'ctr', 'position'],
		ga4: ['sessions', 'events', 'conversions'],
	} as Readonly<Record<string, readonly string[]>>,
	/** Measures where lower is better (default direction "decrease") */
	LOWER_IS_BETTER: ['position'] as readonly string[],
	/** Fewest events (baseline + result) before a count verdict is more than "inconclusive" */
	MIN_COUNT_VOLUME: { clicks: 30, impressions: 200, sessions: 30, events: 10, conversions: 10 } as Readonly<Record<string, number>>,
	/** CTR / position: impressions needed in each window */
	MIN_IMPRESSIONS_PER_WINDOW: 200,
	/** CTR: clicks needed across both windows */
	MIN_CTR_CLICKS: 10,
	/** Position: days with impressions needed in each window */
	MIN_POSITION_DAYS: 7,
	/** |z| (or Welch t) at or above this is a real change (~95% two-sided) */
	SIGNIFICANCE_Z: 1.96,
	/** Confidence recorded on the agent's prediction when none is given */
	DEFAULT_CONFIDENCE: 0.6,
	/** Scheduler tick */
	TICK_INTERVAL_MS: 15 * 60 * 1000,
	/** Failed fetches before the owner is told a measurement is stuck */
	MAX_FETCH_ATTEMPTS: 6,
	/** After MAX_FETCH_ATTEMPTS failures in a row, retry this often instead of every tick */
	FETCH_BACKOFF_MS: 24 * 60 * 60 * 1000,
	/** seo-ops script, relative to the package root */
	SEO_OPS_SCRIPT: 'config/skills/agent/marketplace/seo-ops/seo_ops.py',
	/** seo-ops script installed from the Marketplace, relative to the home directory */
	SEO_OPS_INSTALLED_SCRIPT: '.crewly/marketplace/skills/seo-ops/seo_ops.py',
	/** Command that installs seo-ops from the Marketplace (shown when no copy is found) */
	SEO_OPS_INSTALL_HINT: 'install the seo-ops skill from the Marketplace (Skills > Marketplace > seo-ops), or reinstall Crewly to restore the bundled copy',
	/** Python used to run it */
	PYTHON_BIN: 'python3',
	/** seo-ops metric timeout */
	FETCH_TIMEOUT_MS: 120_000,
	/** Wiki page (append-only log) results are written to, inside the vault */
	WIKI_LOG_PATH: 'llm-curated/experiments/log.md',
	/** Timeline entries kept per experiment */
	MAX_TIMELINE: 200,
	/** Longest hypothesis / title kept */
	MAX_TEXT_LENGTH: 1000,
	/** Kill switch for the scheduler */
	ENV_SWITCH: 'CREWLY_EXPERIMENTS',
	/** Autopilot cards: extra outcome metrics allowed besides the primary (specs/2026-10-03-autopilot-experiments.md) */
	MAX_EXTRA_METRICS: 5,
	/** Autopilot cards: one owner check-in this often while running */
	CHECK_IN_INTERVAL_MS: 7 * 24 * 60 * 60 * 1000,
	/** A check-in whose process read (or send) failed is retried after this, doubling up to the max */
	CHECK_IN_RETRY_MIN_MS: 30 * 60 * 1000,
	CHECK_IN_RETRY_MAX_MS: 24 * 60 * 60 * 1000,
	/** A supervisor session name (#1026): what an agent session name looks like */
	SUPERVISOR_PATTERN: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
	/** Statuses in which a card's supervisor and creator may read its autopilot project (access ends when measured or cancelled) */
	SUPERVISION_STATUSES: ['planned', 'running'] as readonly string[],
} as const;

/**
 * Release input-guard check (specs/2026-10-04-release-input-guard-check.md):
 * classify every live agent's input box with the NEW build before restarting.
 */
export const INPUT_GUARD_CHECK_CONSTANTS = {
	/** Script of the new build that classifies views, relative to a build's `dist/` */
	SCRIPT_RELATIVE: 'backend/backend/src/scripts/input-guard-classify.js',
	/** Longest the child process may run (ms) */
	CHILD_TIMEOUT_MS: 30 * 1000,
	/** Largest child output accepted (bytes) */
	CHILD_MAX_OUTPUT_BYTES: 4 * 1024 * 1024,
	/** Env switch: skip the gate in the auto-update path */
	SKIP_ENV: 'CREWLY_SKIP_INPUT_GUARD_CHECK',
	/** Once-per-version "blocked" ledger under CREWLY_HOME */
	LEDGER_FILE: 'input-guard-blocked.json',
	/** Route (under /api) */
	ROUTE: '/system/input-guard-check',
	/** Marker of a build installed on disk but not restarted onto, under CREWLY_HOME */
	BLOCKED_BUILD_FILE: 'blocked-build.json',
	/** Only the bottom N non-empty screen rows are searched for markers (a transcript can quote anything) */
	TAIL_LINES: 12,
	/**
	 * Lower-case footer / composer hints that mean "this runtime is at its chat
	 * prompt": Claude Code's status footer (`⏵⏵ … (shift+tab to cycle)`), the
	 * `? for shortcuts` hint (Codex, Antigravity, Gemini) and Gemini's composer
	 * placeholder. Only with one of these on screen is a missing box a failure.
	 */
	READY_MARKERS: ['shift+tab to cycle', '? for shortcuts', 'type your message or @path', 'ask codex to do anything'] as readonly string[],
	/** Lower-case text of dialogs, login and picker screens (no input box expected) */
	DIALOG_MARKERS: [
		'do you trust', 'trust this folder', 'trust the files', 'enter to confirm', 'press enter to continue',
		'sign in', 'sign-in', 'log in', 'login', 'authenticate', 'oauth', 'device code',
		'select a conversation', 'resume a conversation', 'select model', 'choose the text style',
		'allow codex to', 'permission',
	] as readonly string[],
} as const;

/**
 * Temporary team pause (specs/2026-10-04-team-pause.md). A paused team is
 * not woken by automation and is hidden from other agents; the owner
 * pauses and resumes it (dashboard, API, or a DM to the orc).
 */
export const TEAM_PAUSE_CONSTANTS = {
	/** How often the auto-resume sweep checks `paused.until` (ms) */
	AUTO_RESUME_SWEEP_MS: 60 * 1000,
	/** API error code for a refused action on a paused team */
	ERROR_CODE: 'team_paused',
	/** Label the orchestrator sees for a paused team */
	ORC_STATUS_LABEL: 'paused (owner)',
	/** Longest accepted pause reason (characters) */
	MAX_REASON_LENGTH: 500,
	/** `owner/name` GitHub repository */
	ISSUE_REPO_PATTERN: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
	/** Slack auto-replies remembered (one per thread per team) */
	SLACK_NOTICE_MEMORY: 2000,
	/** Metadata key on a WorkItem unassigned because its team was paused */
	UNASSIGNED_METADATA_KEY: 'pausedTeamUnassigned',
} as const;

/**
 * Scheduled commands: an owner-edited list of host commands the backend runs
 * on an interval (e.g. the crewly-web release script). Read from disk only.
 */
export const SCHEDULED_COMMANDS = {
	/** Config file under CREWLY_HOME; absent = feature off */
	CONFIG_FILE: 'scheduled-commands.json',
	/** Directory under CREWLY_HOME that receives each command's stdout/stderr */
	LOG_DIR: 'logs',
	/** Log file name pattern; `{name}` is the entry name */
	LOG_FILE_TEMPLATE: 'scheduled-{name}.log',
	/** Shortest interval accepted (minutes); smaller values are rejected */
	MIN_INTERVAL_MINUTES: 1,
	/** Delay before the first run after boot (ms), so restarts do not starve a run */
	INITIAL_DELAY_MS: 30_000,
	/** Entry names: letters, digits, dot, dash, underscore */
	NAME_PATTERN: /^[A-Za-z0-9._-]{1,64}$/,
	/** Milliseconds per minute */
	MS_PER_MINUTE: 60_000,
} as const;

/**
 * Connections shared by all of the owner's computers
 * (services/connector/shared-connections.service).
 */
export const SHARED_CONNECTIONS_CONSTANTS = {
	/** The last list from Cloud (no secrets) under CREWLY_HOME (mode 0600). */
	STORE_FILE: 'shared-connections.json',
	/** Cloud API prefix. */
	CLOUD_PATH: '/api/cloud/connections',
	/** Cloud says when the list changed; it is also read this often, in case that got lost. */
	RESYNC_MS: 10 * 60_000,
	REQUEST_TIMEOUT_MS: 20_000,
	/** A credential is asked for again after this long, so taking a computer off a connection takes effect. */
	CREDENTIAL_KEEP_MS: 10 * 60_000,
	/** ...and this long before it runs out. */
	CREDENTIAL_MARGIN_MS: 60_000,
	/** Longest a tool on another computer may take (a little over that computer's own limit). */
	CALL_TIMEOUT_MS: 5 * 60_000 + 15_000,
	/** An answer over this size travels packed. */
	PACK_OVER_BYTES: 64 * 1024,
	/** Largest packed answer: the relay takes messages up to 1 MB. */
	MAX_RELAY_BYTES: 900_000,
	/** Largest unpacked answer accepted. */
	MAX_RESULT_BYTES: 20 * 1024 * 1024,
	/** Ids tried when another connection already has the name (`crm`, `crm-2`, …). */
	MAX_ID_TRIES: 9,
} as const;

/**
 * Remote MCP servers (Zoho MCP and any other streamable-HTTP MCP server) the
 * owner connects in Connections. The URL usually carries the server's key,
 * so it is stored only under CREWLY_HOME and never logged or echoed.
 */
export const REMOTE_MCP_CONSTANTS = {
	/** Store file under CREWLY_HOME (mode 0600). */
	STORE_FILE: 'remote-mcp-servers.json',
	/** Per-agent launch files under CREWLY_HOME (mode 0600, one dir per session). */
	RUNTIME_DIR: 'runtime/remote-mcp',
	/** Claude Code `--mcp-config` file name inside a session's runtime dir. */
	CLAUDE_CONFIG_FILE: 'claude-mcp.json',
	/** Connector-access id prefix: `mcp:<id>`. */
	CONNECTOR_PREFIX: 'mcp:',
	/** Server ids (also the MCP server name in the runtime config). */
	ID_PATTERN: /^[a-z0-9][a-z0-9_-]{0,39}$/,
	/** Longest label kept. */
	MAX_LABEL_LENGTH: 60,
	/** Longest URL accepted. */
	MAX_URL_LENGTH: 2048,
	/** Cloud metadata hostnames a server URL may never name (link-local IPs are refused by range). */
	BLOCKED_METADATA_HOSTS: ['metadata.google.internal', 'metadata'],
	/** Most servers one instance may hold. */
	MAX_SERVERS: 30,
	/** Test (initialize + tools/list) timeout per request, ms. */
	TEST_TIMEOUT_MS: 15_000,
	/** MCP protocol version sent on initialize. */
	PROTOCOL_VERSION: '2025-03-26',
	/** Most tool names returned by a test. */
	MAX_TOOL_NAMES: 50,
	/** Catalog presets the add form offers. */
	PROVIDERS: ['zoho', 'github', 'supabase', 'custom'] as readonly string[],
	/** Words that are routes under `/remote-mcp/`, so never a server id. */
	RESERVED_IDS: ['catalog', 'check', 'agents'] as readonly string[],
	/** GitHub's hosted MCP server (read-write) and its read-only path. */
	GITHUB_URL: 'https://api.githubcopilot.com/mcp/',
	GITHUB_READONLY_URL: 'https://api.githubcopilot.com/mcp/readonly',
	/** Header GitHub's server also honours for read-only; sent with the read-only path. */
	GITHUB_READONLY_HEADER: 'X-MCP-Readonly',
	/** GitHub tool that names the account a token belongs to (`login`). */
	GITHUB_IDENTITY_TOOL: 'get_me',
	/** Pre-filled fine-grained token form: read access to code, issues and pull requests. */
	GITHUB_TOKEN_URL: 'https://github.com/settings/personal-access-tokens/new?name=Crewly&description=Crewly+agents+(read+only)&contents=read&issues=read&pull_requests=read',
	GITHUB_DOCS_URL: 'https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp/set-up-the-github-mcp-server',
	/** Supabase's hosted MCP server; always called with `project_ref` and `read_only=true`. */
	SUPABASE_URL: 'https://mcp.supabase.com/mcp',
	SUPABASE_TOKEN_URL: 'https://supabase.com/dashboard/account/tokens',
	SUPABASE_DOCS_URL: 'https://supabase.com/docs/guides/getting-started/mcp',
	/** A Supabase project ref (the id in the project URL). */
	SUPABASE_PROJECT_REF_PATTERN: /^[a-z0-9]{8,40}$/,
	/** A pasted token: printable, no spaces, bounded. */
	TOKEN_PATTERN: /^[\x21-\x7e]{8,4096}$/,
	/** Runtimes that receive remote MCP servers at launch (through the local proxy). */
	DELIVERY_RUNTIMES: ['claude-code', 'codex-cli', 'antigravity-cli'] as readonly string[],
	/** Told to the owner where a connection is listed: agents on other runtimes do not get it. */
	UNSUPPORTED_RUNTIME_NOTE: 'Agents on Gemini CLI, OpenCode and crewly-agent do not receive connections.',
	/** What each session was handed at launch (ids + revisions; no secrets), inside its runtime dir. */
	DELIVERED_FILE: 'delivered.json',
	/** Antigravity: the servers one session's bridge serves (proxy URLs; no secrets), inside its runtime dir. */
	ANTIGRAVITY_SESSION_FILE: 'antigravity-bridge.json',
	/** Antigravity: the stdio bridge script, written under RUNTIME_DIR. */
	ANTIGRAVITY_BRIDGE_SCRIPT: 'antigravity-bridge.cjs',
	/** Antigravity: Crewly's entry in agy's global `mcp_config.json`. */
	ANTIGRAVITY_SERVER_NAME: 'crewly-connections',
	/** agy's global MCP config, relative to $HOME. */
	ANTIGRAVITY_MCP_CONFIG_SEGMENTS: ['.gemini', 'config', 'mcp_config.json'] as readonly string[],
	/** Separator between a server id and its tool name in the bridge's tool names. */
	ANTIGRAVITY_TOOL_SEPARATOR: '__',
	/**
	 * Tools an AGENT may never call through the proxy, per server kind (the
	 * server's provider, or its id when it has none). Compared after
	 * trim + NFKC + lower-casing, so case and width tricks do not bypass it.
	 * Zoho has no draft tool: a draft is a mode of sendEmail, so one missing
	 * field sends mail. Mail is only ever drafted through the backend's
	 * draft-only path (CREW-400). resendVerification* mails an address a
	 * verification link; denied too since an agent has no reason to trigger it.
	 */
	DENIED_AGENT_TOOLS: {
		zoho: [
			'ZohoMail_sendEmail',
			'ZohoMail_sendReplyEmail',
			'ZohoMail_resendVerificationReplyToAdmin',
			'ZohoMail_resendVerificationReplyToSelf',
		],
	} as Record<string, readonly string[]>,
	/** Zoho tool that saves a draft when `mode` is `draft` (it is the only send tool Zoho has). */
	ZOHO_DRAFT_TOOL: 'ZohoMail_sendEmail',
	/** Zoho tool listing the mail accounts (to find an account id from an address). */
	ZOHO_ACCOUNTS_TOOL: 'ZohoMail_getMailAccounts',
	/** Timeout for one draft (initialize + call), ms. */
	ZOHO_DRAFT_TIMEOUT_MS: 30_000,
	/** Message an agent gets when it calls a denied tool. */
	DENIED_TOOL_MESSAGE: 'sending mail is not allowed for agents; save a draft instead',
	/** Message an agent gets when the proxy itself failed while handling its request. */
	PROXY_FAILED_MESSAGE: 'The remote MCP proxy could not complete this request. Try again.',
	/**
	 * OAuth state (clients, tokens, pending sign-ins) under CREWLY_HOME:
	 * AES-256-GCM with the install's master key, mode 0600.
	 */
	OAUTH_STORE_FILE: 'remote-mcp-oauth.enc',
	/** Master key the OAuth store is encrypted with (under CREWLY_HOME). */
	OAUTH_MASTER_KEY_FILE: 'credentials/master.key',
	/** Cloud broker that hosts the public redirect URI (crewly-services auth). */
	OAUTH_CLOUD_PATH: '/api/cloud/mcp-oauth',
	/** Client name sent in dynamic client registration. */
	OAUTH_CLIENT_NAME: 'Crewly',
	/** Refresh an access token this long before it expires (Zoho's last ~1 h). */
	OAUTH_REFRESH_MARGIN_MS: 5 * 60_000,
	/** Assumed lifetime when the token endpoint omits expires_in. */
	OAUTH_DEFAULT_TOKEN_TTL_MS: 60 * 60_000,
	/** Discovery / registration / token request timeout. */
	OAUTH_REQUEST_TIMEOUT_MS: 15_000,
	/** Poll the Cloud broker this often while the link is untapped. */
	OAUTH_POLL_SLOW_MS: 20_000,
	/** ...and this often once the owner has opened it. */
	OAUTH_POLL_FAST_MS: 2_000,
	/** Post the "sign in" card for a server at most this often while its link is unused. */
	OAUTH_CARD_THROTTLE_MS: 6 * 60 * 60_000,
	/** Agent → backend proxy path suffix: `/api/connectors/remote-mcp/<id>/mcp`. */
	PROXY_SUFFIX: '/mcp',
	/** JSON-RPC error code the proxy answers with when the owner must sign in. */
	PROXY_NEEDS_AUTH_RPC_CODE: -32001,
	/**
	 * Command (stdio) servers: a program this machine starts and talks MCP
	 * to over its stdin / stdout. Never run through a shell.
	 */
	STDIO: {
		/** Longest program name or path. */
		MAX_COMMAND_LENGTH: 512,
		/** A program found on PATH: one word, no separators, no shell characters. */
		BARE_COMMAND_PATTERN: /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/,
		/** Most arguments, and the longest one. */
		MAX_ARGS: 64,
		MAX_ARG_LENGTH: 4096,
		/** Most environment variables, and the longest value. */
		MAX_ENV: 32,
		MAX_ENV_VALUE_LENGTH: 8192,
		/** An environment variable name. */
		ENV_NAME_PATTERN: /^[A-Za-z_][A-Za-z0-9_]{0,127}$/,
		/**
		 * Variables of the backend's own environment a command inherits. The
		 * rest (tokens and keys the backend itself was started with) are not
		 * handed to it.
		 */
		INHERITED_ENV: [
			'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TEMP', 'TMP',
			'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
			'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
			'SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
		] as readonly string[],
		/**
		 * A check (start, initialize, tools/list, stop) must end within this,
		 * unless the request asks for longer. Under the portal's 10 s wait for
		 * a machine's answer.
		 */
		CHECK_TIMEOUT_MS: 8_000,
		/** Bounds of the `timeoutMs` a check request may ask for. */
		CHECK_TIMEOUT_MIN_MS: 2_000,
		CHECK_TIMEOUT_MAX_MS: 60_000,
		/** An agent's handshake with a freshly started command. */
		START_TIMEOUT_MS: 60_000,
		/** One agent request (a tool call can be slow). */
		CALL_TIMEOUT_MS: 5 * 60_000,
		/** After SIGTERM, SIGKILL follows this much later. */
		KILL_GRACE_MS: 2_000,
		/** A command nobody has called for this long is stopped (it starts again on the next call). */
		IDLE_MS: 30 * 60_000,
		/** How often idle commands are looked for. */
		SWEEP_MS: 60_000,
		/** Most commands running at once for agents; the least recently used is stopped first. */
		MAX_RUNNING: 24,
		/** Longest line a command may write (bytes); a longer one stops it. */
		MAX_LINE_BYTES: 16 * 1024 * 1024,
		/** How much of the command's stderr is kept for an error message (chars). */
		STDERR_TAIL_CHARS: 300,
		/** Shown as a command connection's host. */
		HOST_LABEL: 'this computer',
	},
} as const;

/**
 * Retry of a dispatcher write to an agent's terminal that never reached the
 * server (connection refused / reset, DNS) or got a transient 502/503/504
 * (CREW-862). A timeout is never retried: the guarded paste may still be
 * landing, so a second write would paste the brief twice. The item stays
 * queued either way. Other HTTP answers (404, 409, ...) are decisions.
 */
export const DISPATCH_WRITE_RETRY_CONSTANTS = {
	/** Total tries per write, the first included */
	MAX_ATTEMPTS: 3,
	/** Wait before the second try; it doubles for each later one (ms) */
	BASE_DELAY_MS: 2_000,
	/** Longest wait between two tries (ms) */
	MAX_DELAY_MS: 15_000,
	/** HTTP statuses worth another try */
	RETRYABLE_STATUSES: [502, 503, 504] as readonly number[],
} as const;

/** How long a running item's own timing can keep a quiet holder's claim. */
export const TIMED_WAIT_CONSTANTS = {
	/**
	 * A running item's due date or recheck keeps a quiet holder's claim only
	 * when it ends this soon. One further out does not count yet, so a hung
	 * holder cannot keep an item for days (CREW-1079) (ms)
	 */
	MAX_HOLD_MS: 24 * 60 * 60 * 1000,
} as const;

/**
 * Reconciler wake pacing (CREW-304). On 2026-10-06 the reconciler traced
 * 2,295 failed wakes in 6h for two CE sessions — one per 10s fast-loop tick —
 * because a wake that did not work was simply asked again next tick.
 */
export const RECONCILER_WAKE_CONSTANTS = {
	/** First wait after a failed start / rehydrate / redeliver for one session + WorkItem (ms) */
	FAILURE_BACKOFF_BASE_MS: 60_000,
	/** Ceiling of the doubling failure backoff (ms) */
	FAILURE_BACKOFF_MAX_MS: 30 * 60_000,
	/**
	 * Consecutive failed redeliveries of one queued WorkItem after which its target's lead is told, once
	 * (CREW-577: CE-282 sat queued 1h7m after 6 failed redeliveries and nobody was told)
	 */
	REDELIVERY_ESCALATE_AFTER: 3,
	/** Longest reason text put in the escalation review (characters) */
	REDELIVERY_REASON_MAX_CHARS: 200,
	/** Escalated WorkItem ids remembered per reconciler before the oldest are forgotten */
	REDELIVERY_ESCALATED_KEPT: 500,
	/**
	 * Queued work waiting this long for an agent whose machine is offline tells the agent's lead, once
	 * (CREW-862: a CE queue sat ~15h behind an offline, restarting machine with nobody told) (ms)
	 */
	OFFLINE_QUEUE_NOTICE_AFTER_MS: 60 * 60_000,
	/** Offline-queue notices remembered per reconciler before the oldest are forgotten */
	OFFLINE_QUEUE_NOTICED_KEPT: 200,
	/**
	 * A delegated WorkItem still queued this long without its brief having
	 * reached the target's running session tells the delegator, once
	 * (2026-11-14: a lead told the owner "handed to Juno" while Juno was not
	 * running; nothing said the hand-over never landed for 68 minutes) (ms)
	 */
	UNDELIVERED_DELEGATION_NOTICE_AFTER_MS: 5 * 60_000,
	/**
	 * Delegations older than this are not reported as undelivered: stalled-agent
	 * recovery and the stale rules own them, and an upgrade must not report every
	 * old queued item at once (ms)
	 */
	UNDELIVERED_DELEGATION_NOTICE_MAX_AGE_MS: 24 * 60 * 60_000,
	/** Undelivered-delegation notices remembered per reconciler before the oldest are forgotten */
	UNDELIVERED_DELEGATION_NOTICED_KEPT: 500,
	/** WorkItem metadata key: when the delegator was told the item is undelivered */
	UNDELIVERED_DELEGATION_NOTICED_AT_KEY: 'undeliveredNoticeAt',
	/**
	 * How long a pass waits on a start before treating it as pending (ms). A
	 * start queued behind the running-agent cap can wait minutes for a slot;
	 * the reconciler must not stall every other rule meanwhile, nor ask again.
	 */
	START_AWAIT_MS: 15_000,
	/**
	 * Wait after a SUCCESSFUL wake before the same session + WorkItem is woken again (ms). Failed wakes
	 * were paced (CREW-304) but successful ones were not: a WorkItem that stayed queued after its
	 * wake "worked" got a wake every pass (637 wakes for one agent in ~2h, 2026-10-07).
	 */
	SUCCESS_BACKOFF_BASE_MS: 2 * 60_000,
	/** Ceiling of the doubling success backoff (ms) */
	SUCCESS_BACKOFF_MAX_MS: 60 * 60_000,
	/** At most this many successful wakes per session inside {@link SESSION_WAKE_WINDOW_MS}, whatever the WorkItem */
	MAX_WAKES_PER_SESSION_PER_WINDOW: 6,
	/** Rolling window of {@link MAX_WAKES_PER_SESSION_PER_WINDOW} (ms) */
	SESSION_WAKE_WINDOW_MS: 60 * 60_000,
} as const;

/**
 * Creation-time dedupe (audit 2026-10-14): tickets CE-169..176 were created as four pairs within 90s,
 * one promise became ten "Follow through" WorkItems, and 93 identical agent-to-agent messages were
 * resent within 5 minutes. The same creator making the same thing again inside the window gets the
 * existing one back.
 */
export const DUPLICATE_CREATION_CONSTANTS = {
	/** Same creator + same normalized title for a project ticket within this long is the same ticket (ms) */
	TICKET_WINDOW_MS: 10 * 60 * 1000,
	/** Same creator + target + normalized title for a WorkItem within this long is the same WorkItem (ms) */
	WORK_ITEM_WINDOW_MS: 10 * 60 * 1000,
	/** One harness "Follow through" WorkItem per target + promise text within this long, whatever its status (ms) */
	FOLLOW_THROUGH_WINDOW_MS: 24 * 60 * 60 * 1000,
	/**
	 * An identical agent message to the same target within this long is dropped (ms).
	 * Was 5 min; the 2026-11-28 usage audit still found 45 identical messages
	 * delivered twice to the same agent (a full turn each), most further apart.
	 */
	AGENT_MESSAGE_WINDOW_MS: 30 * 60 * 1000,
	/** Messages shorter than this (characters, normalized) are never treated as duplicates ("ok", "thanks") */
	AGENT_MESSAGE_MIN_CHARS: 20,
	/** Senders whose repeats are deliberate redeliveries paced elsewhere (the reconciler) */
	AGENT_MESSAGE_EXEMPT_SENDERS: ['WorkItemDispatch'] as readonly string[],
	/** Most message fingerprints kept in memory */
	AGENT_MESSAGE_MAX_TRACKED: 2000,
} as const;

/**
 * Harness reminders (follow-up, owner report due, follow-through). A reminder says which attempt it
 * is and how old the original request is, tells the agent not to re-post what the owner already has,
 * and stops once the request is too old (audit 2026-10-14: 317 reminders in 7 days, 77 sent more
 * than 24h after the request).
 */
export const HARNESS_REMINDER_CONSTANTS = {
	/** Reminders sent for one item before the harness stops (the first prompt counts as attempt 1) */
	MAX_REMINDERS_PER_ITEM: 2,
	/** A request older than this is not reminded about; the team lead is told once instead (ms) */
	CUTOFF_MS: 48 * 60 * 60 * 1000,
} as const;

/**
 * Stalled-agent recovery (CREW-303). A member with queued work that nobody
 * progresses — its session stopped, hung, or idle — is restarted by the
 * reconciler instead of waiting for an owner (Owen, 2026-10-06: verify items
 * queued 13:09–17:50Z with his session down and nothing restarting it).
 */
export const STALLED_AGENT_RECOVERY_CONSTANTS = {
	/** Queued work this old (ms, since it was queued) marks its target as stalled */
	QUEUED_WORK_AGE_MS: 20 * 60_000,
	/**
	 * Work a STOPPED agent still holds (running / accepted / proposed, or blocked
	 * by its outage) marks it as stalled once it has been down this long (ms).
	 */
	HELD_WORK_STOPPED_MS: 10 * 60_000,
	/** An awake agent counts as idle-not-progressing after this long without activity (ms) */
	IDLE_NO_PROGRESS_MS: 20 * 60_000,
	/** One recovery per session at most this often (ms) */
	RECOVERY_COOLDOWN_MS: 30 * 60_000,
	/**
	 * Dropout reasons that mean the HARNESS parked the agent (idle stop, slot
	 * freed for another agent, Crewly update, finished its task, stalled-work
	 * recovery). A team dormant only because of these is resuming, not being
	 * launched: the reconciler's own wake for that team's queued work does not
	 * need a fresh owner approval.
	 */
	HARNESS_PARK_REASONS: ['idle_exit', 'idle_exit_pressure', 'update_exit', 'task_complete'] as readonly string[],
	/** A parked team counts as resuming for this long after the park (ms) */
	PARKED_RESUME_WINDOW_MS: 24 * 60 * 60_000,
} as const;

/**
 * Owner-thread sentinel (specs/2026-10-08-owner-thread-sentinel.md): an owner
 * Slack thread where an agent promised something, or has owner work / a card
 * in flight, is never left silent when that agent gets stuck.
 */
export const OWNER_THREAD_SENTINEL_CONSTANTS = {
	/** Persisted state under CREWLY_HOME */
	STORE_FILENAME: 'owner-thread-sentinel.json',
	/** Evaluation cadence (promise deadlines, re-asks, restart lines) */
	TICK_MS: 30 * 1000,
	/** A thread stays watched this long after the owner's last unanswered message / the agent's last promise */
	ACTIVE_WINDOW_MS: 6 * 60 * 60 * 1000,
	/** Threads with no activity for this long are forgotten */
	FORGET_AFTER_MS: 24 * 60 * 60 * 1000,
	/** The same status is never posted again in a thread within this window (flapping guard) */
	REPEAT_STATE_MS: 10 * 60 * 1000,
	/** Two informational status lines in one thread are at least this far apart (actionable ones are not held) */
	MIN_INFO_GAP_MS: 2 * 60 * 1000,
	/** A promise of "~N min" is overdue at N times this factor */
	DEADLINE_FACTOR: 1.5,
	/** Floor of a promise deadline (ms) */
	MIN_DEADLINE_MS: 3 * 60 * 1000,
	/**
	 * A promise with no stated time ("做好发到 #x", "I'll post the result") is
	 * overdue after this much silence from the agent in the thread (#1240) (ms)
	 */
	NO_ETA_SILENCE_MS: 45 * 60 * 1000,
	/** Longest promise the sentinel times (longer ones are not timed) */
	MAX_PROMISE_MINUTES: 8 * 60,
	/** Slot freeing / idle stop spare an agent whose owner message or promise is this recent */
	RECENT_PROMISE_MS: 30 * 60 * 1000,
	/** After an approval card expires, the agent has this long to ask again before it is nudged once */
	REASK_GRACE_MS: 3 * 60 * 1000,
	/** At most this many threads get a line for one agent-wide event */
	MAX_THREADS_PER_EVENT: 1,
	/** Cap on tracked threads (oldest dropped) */
	MAX_THREADS: 500,
	/** Characters of a reason / question quoted in a status line */
	QUOTE_CHARS: 160,
	/** Cards older than this do not make their asker "work in hand" at boot */
	BOOT_CARD_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/** A card goes into an owner thread only when that thread was active this recently */
	CARD_THREAD_MAX_AGE_MS: 2 * 60 * 60 * 1000,
	/**
	 * A watched thread with no owner activity for this long is dropped at
	 * load and never counted as owed again (crewly#1344): a thread from 10-07
	 * whose owner last wrote on 10-08 was re-stamped "restarted" on every boot
	 * and listed as "work in hand" for ten days.
	 */
	STALE_AFTER_MS: 3 * 24 * 60 * 60 * 1000,
	/**
	 * An agent counts as "in an owner conversation" while the owner wrote to
	 * it (or it promised the owner something) in a watched thread within this
	 * window — the per-task clear and the slot-cap eviction spare it (crewly#1344).
	 */
	OWNER_ACTIVE_MS: 2 * 60 * 60 * 1000,
} as const;

/**
 * Drive mode briefing (specs/2026-10-08-drive-mode.md): the owner's queue of
 * things waiting on them, read out one at a time by the voice briefer.
 */
export const BRIEFING_CONSTANTS = {
	/** Per-machine state file under CREWLY_HOME (snoozes, passes, pending lookups) */
	STATE_FILENAME: 'briefing-state.json',
	/** "Next" / skip hides an item for this long without settling it (ms) */
	SKIP_HIDE_MS: 6 * 60 * 60 * 1000,
	/** "Later" with no time: tomorrow at this local hour */
	LATER_DEFAULT_HOUR_LOCAL: 9,
	/** Longest snooze accepted (ms) */
	LATER_MAX_MS: 30 * 24 * 60 * 60 * 1000,
	/** A decision whose deadline is this close counts as urgent (ms) */
	URGENT_DEADLINE_MS: 2 * 60 * 60 * 1000,
	/** A ticket that silence accepts this soon counts as normal instead of low (ms) */
	REVIEW_SOON_MS: 6 * 60 * 60 * 1000,
	/** A pending lookup older than this is given up and the item comes back (ms) */
	LOOKUP_GIVE_UP_MS: 24 * 60 * 60 * 1000,
	/** Spoken summary: longest length (characters) */
	SUMMARY_MAX_CHARS: 220,
	/** Details: longest length (characters) */
	DETAILS_MAX_CHARS: 2400,
	/** An agent's lookup answer: longest length handed to the briefer (characters) */
	LOOKUP_ANSWER_MAX_CHARS: 1500,
	/** Owner answer / question: longest length accepted (characters) */
	TEXT_MAX_CHARS: 2000,
	/** Items listed at most */
	MAX_ITEMS: 50,
	/** A confirmation token stays valid this long (ms) */
	CONFIRM_TTL_MS: 3 * 60 * 1000,
	/** Agent timeline messages looked at for a lookup answer */
	LOOKUP_SCAN_LIMIT: 30,
	/** An open card this long past its deadline is stale, not read out (ms) */
	CARD_STALE_AFTER_DEADLINE_MS: 24 * 60 * 60 * 1000,
	/** A card (or reply question) asked longer ago than this is stale, not read out (ms) */
	CARD_MAX_AGE_MS: 7 * 24 * 60 * 60 * 1000,
	/** A finished ticket in review longer than this is stale, not asked about (ms) */
	REVIEW_MAX_AGE_MS: 3 * 24 * 60 * 60 * 1000,
	/** A message this long (CJK counts double) with no request verb is a reflective voice note, not an ask */
	REVIEW_DISCUSSION_MIN_WEIGHTED: 220,
	/** Review line: longest quote of what the owner asked (characters) */
	REVIEW_ASK_MAX_CHARS: 70,
	/** Review item label (what the owner asked, for lists): longest length (characters) */
	REVIEW_LABEL_MAX_CHARS: 40,
	/** Review line: longest quote of what the agent reports (characters) */
	REVIEW_RESULT_MAX_CHARS: 110,
	/** Two cards from one asker whose questions are at least this similar (0–1, character bigrams) are duplicates */
	CARD_DUPLICATE_SIMILARITY: 0.6,
	/** Words in a title / question that make an item sensitive (spoken confirmation required) */
	SENSITIVE_PATTERN:
		/\b(deploy|deployment|release|publish|ship to prod|production|send (an? )?e-?mail|email (them|him|her|the)|delete|remove|drop|wipe|refund|pay|payment|charge|purchase|buy|invoice|transfer|spend)\b|上线|发布|部署|删除|清空|付款|支付|转账|退款|购买|发邮件|发送邮件|群发/i,
	/** Decision sensitivities that always need a spoken confirmation */
	SENSITIVE_DECISION_KINDS: ['email', 'publish', 'deploy', 'spend', 'browser_action', 'app_access'] as const,
	/** Error codes returned to the page / the voice model */
	CODES: {
		OWNER_ONLY: 'owner_only',
		NOT_FOUND: 'not_found',
		NOT_READY: 'not_ready',
		INVALID: 'invalid',
		CONFIRM_MISMATCH: 'confirm_mismatch',
		FAILED: 'failed',
	},
} as const;

/**
 * Drive mode, the machine side (specs/2026-10-08-drive-mode.md §7). Crewly
 * Cloud hosts the session; this machine delivers the owner's words to its
 * agents, carries their `reply --drive` answers to Cloud, reads back an
 * agent's recent messages (recall) and has each agent post its recap.
 */
export const DRIVE_CONSTANTS = {
	/** Per-machine file under CREWLY_HOME: this machine's Drive mode conversations */
	STATE_FILENAME: 'drive-conversations.json',
	/** Capability advertised to Cloud while the handler runs */
	CAPABILITY: 'drive_message',
	/** Relay message type Cloud reuses for Drive mode (told apart by `kind`) */
	RELAY_MESSAGE_TYPE: 'talk_message',
	RELAY_KIND: 'drive',
	/** Cloud routes (under `/api/cloud/talk/session/:id`) */
	CLOUD_BASE_PATH: '/api/cloud/talk/session',
	/** A session id Cloud makes */
	SESSION_ID_PATTERN: /^drv_[A-Za-z0-9_-]{8,64}$/,
	/** Local conversations are forgotten this long after they started (ms) */
	KEEP_MS: 2 * 24 * 60 * 60 * 1000,
	/** Agent reply: longest length sent (characters) */
	TEXT_MAX_CHARS: 4000,
	/** Recall: how far back an agent's messages to the owner are read (ms) */
	RECALL_WINDOW_MS: 3 * 24 * 60 * 60 * 1000,
	/** Recall: messages returned at most */
	RECALL_MAX: 4,
	/** Recall: one message, longest length (characters) */
	RECALL_MESSAGE_MAX_CHARS: 900,
	/** Recall: messages scanned at most */
	RECALL_SCAN_LIMIT: 3000,
	/** Cloud calls: timeout and retries */
	REQUEST_TIMEOUT_MS: 10_000,
	FETCH_RETRIES: 3,
	/** Metadata `via` on every chat-v2 row Drive mode writes (the Slack mirrors skip them) */
	VIA: 'drive-mode',
	/** Keep-warm (v3): agents one session keeps warm, at most */
	MAX_WARM: 20,
	/** Status check (`op:'refresh'`): how long the agents get to update their items before the snapshot is rebuilt (ms) */
	STATUS_CHECK_WAIT_MS: 12_000,
	/** Status check: agents asked at most (the ones holding the most open items first) */
	STATUS_CHECK_MAX_AGENTS: 6,
	/** Status check: items listed to one agent at most */
	STATUS_CHECK_MAX_ITEMS: 5,
	/** Session logs Cloud copies here (`op:'log'`): directory under CREWLY_HOME, `<date>-<sessionId>.md` + `.jsonl` */
	LOG_DIRNAME: 'drive-logs',
	/** Local session logs are deleted this long after they were written (ms) */
	LOG_KEEP_MS: 30 * 24 * 60 * 60 * 1000,
	/** A log file larger than this is refused (bytes) */
	LOG_MAX_BYTES: 2 * 1024 * 1024,
	/** `GET /api/drive-logs`: default and largest page */
	LOG_LIST_DEFAULT: 10,
	LOG_LIST_MAX: 50,
} as const;

/**
 * Meetings P2b (crewly#1415): a voice 1:1 meeting with one agent. Cloud asks
 * this machine for the agent's meeting pack at join (`op:'meeting_pack'`),
 * searches its wiki live (`op:'wiki_search'`) and sends write-backs (a
 * delivery carrying `writeBack`) that land in the thread they belong to.
 */
export const MEETING_CONSTANTS = {
	/** Capability advertised to Cloud while the Drive handler runs with a pack builder */
	CAPABILITY: 'meeting_pack',
	/** Metadata `source` on the chat rows a write-back records: the owner's voice, via Cloud */
	SOURCE: 'cloud-talk',
	/** Metadata `via` on those rows (tells them apart from Talk and Drive mode rows) */
	VIA: 'meeting',
	/** How far back owner↔agent conversations are read for the agenda (ms) */
	AGENDA_WINDOW_MS: 14 * 24 * 60 * 60 * 1000,
	/** Agent timeline rows read at most */
	TIMELINE_SCAN: 200,
	/** Agenda topics at most */
	AGENDA_MAX: 15,
	/** One agenda topic: longest one-line topic (characters) */
	TOPIC_MAX_CHARS: 120,
	/** One agenda topic: recent lines kept, and their length */
	TOPIC_RECENT_MAX: 3,
	TOPIC_RECENT_MAX_CHARS: 300,
	/** Owner↔agent messages in the pack at most, and their length */
	MESSAGES_MAX: 20,
	MESSAGE_MAX_CHARS: 600,
	/** Handover text kept (characters) */
	HANDOVER_MAX_CHARS: 12_000,
	/** Work items listed at most */
	WORK_MAX: 15,
	/** Waiting-on-owner items at most */
	WAITING_MAX: 10,
	/** Recent decisions at most, and how far back (ms) */
	DECISIONS_MAX: 10,
	DECISIONS_WINDOW_MS: 30 * 24 * 60 * 60 * 1000,
	/** Wiki pages in the pack at most, and their length */
	WIKI_PAGES_MAX: 10,
	WIKI_PAGE_MAX_CHARS: 1500,
	/** Live wiki search: hits returned at most, and their length */
	WIKI_HITS_MAX: 5,
	WIKI_HIT_MAX_CHARS: 700,
	/**
	 * Whole pack: token budget (estimate: CJK 1 a character, else 4 characters a token).
	 * The pack sits in the Live system instruction and is billed on every turn,
	 * so it stays small enough to leave room for the conversation.
	 */
	PACK_MAX_TOKENS: 15_000,
	/** A write-back's longest text (characters) */
	WRITE_BACK_MAX_CHARS: 1500,
	/** New-topic threads remembered per session + topic (so a second write-back reuses the thread) */
	NEW_THREADS_MAX: 200,
} as const;

/**
 * Ticket hygiene: keeps the project tickets honest so status views (Drive
 * mode, boards) do not show finished work as open.
 *
 * - An hourly sweep closes or advances tickets whose state is objectively
 *   settled and flags tickets whose assignee / team no longer exists. No agent
 *   is woken for it.
 * - Once a day per team, the team lead (the orchestrator when there is none)
 *   gets ONE batched WorkItem listing the team's stale tickets to decide.
 */
export const TICKET_HYGIENE_CONSTANTS = {
	/** Kill switch: `0` turns the whole mechanism off */
	ENV_SWITCH: 'CREWLY_TICKET_HYGIENE',
	/** State file under the Crewly home */
	STATE_FILENAME: 'ticket-hygiene-state.json',
	/** How often the sweep runs (ms) */
	SWEEP_INTERVAL_MS: 60 * 60 * 1000,
	/** First sweep this long after boot (ms), so boot work settles first */
	FIRST_SWEEP_DELAY_MS: 3 * 60 * 1000,
	/** `in_progress` / `review` ticket with no activity this long is stale (days) */
	STALE_ACTIVE_DAYS: 3,
	/** `ready` / `backlog` ticket with no activity this long is stale (days) */
	STALE_IDLE_DAYS: 14,
	/** A ticket already sent to the lead is not sent again for this long (days) */
	REVIEW_COOLDOWN_DAYS: 3,
	/** At most one review batch per team this often (ms) */
	REVIEW_INTERVAL_MS: 24 * 60 * 60 * 1000,
	/** A review item still queued (never picked up) after this long is cancelled and may be replaced (ms) */
	REVIEW_STALE_QUEUED_MS: 24 * 60 * 60 * 1000,
	/** Max tickets in one batch (oldest activity first); the rest wait for the next day */
	MAX_TICKETS_PER_REVIEW: 15,
	/** Max characters of a ticket title in the brief */
	TITLE_MAX_CHARS: 120,
	/** WorkItem type of the batch */
	REVIEW_WORK_ITEM_TYPE: 'ticket_hygiene_review',
	/** `metadata.kind` of the batch (also how a live one is found) */
	REVIEW_METADATA_KIND: 'ticket_hygiene_review',
	/** Actor written in the ticket Log by the sweep (its lines never count as activity) */
	ACTOR: 'crewly-hygiene',
	/** Reason written in every automatic Log line */
	REASON: 'auto-reconcile',
	/** Label the sweep puts on a ticket whose assignee or team no longer exists */
	ORPHAN_LABEL: 'orphaned',
	/** Entries in the per-ticket "already sent" memory are dropped after this long (days) */
	STATE_RETENTION_DAYS: 30,
} as const;

/**
 * Routine nudge (crewly#1034): when a ticket is verified done and its result
 * describes recurring work, the verifying lead gets ONE internal WorkItem
 * telling it to set a routine or say why not. Never creates the cron itself.
 */
export const TICKET_ROUTINE_NUDGE_CONSTANTS = {
	/** Kill switch: `0` turns the nudge off */
	ENV_SWITCH: 'CREWLY_TICKET_ROUTINE_NUDGE',
	/** `metadata.kind` of the nudge WorkItem */
	METADATA_KIND: 'ticket_routine_nudge',
	/** Prefix of the ticket Log line that marks the nudge as sent (also the dedupe key) */
	LOG_MARKER: 'routine nudge sent to',
	/** Actor written in the ticket Log */
	ACTOR: 'crewly-routine-nudge',
	/** Max characters of the result text scanned for a cadence */
	MAX_SCAN_CHARS: 6000,
	/** Max characters of the matched sentence quoted in the nudge */
	MAX_QUOTE_CHARS: 240,
	/** Max characters of the ticket title in the nudge */
	TITLE_MAX_CHARS: 120,
} as const;

/**
 * Drive mode v3 status briefing (specs/2026-10-09-drive-mode-v3.md §1): the
 * compact per-team / per-agent snapshot this machine keeps up to date and
 * pushes to Crewly Cloud, so the voice answers status questions with no
 * agent round trip. Built from structured data only — no LLM calls.
 */
export const DRIVE_BRIEFING_CONSTANTS = {
	/** Cloud route (`:instanceId` = this machine's device id) */
	PUT_PATH: '/api/cloud/instances/:instanceId/briefing',
	/** `0` / `off` turns the snapshot push off */
	KILL_SWITCH_ENV: 'CREWLY_DRIVE_BRIEFING',
	/** Gather events this long before rebuilding (ms) */
	DEBOUNCE_MS: 3_000,
	/** At most one rebuild this often; events in between are coalesced (ms) */
	MIN_INTERVAL_MS: 30_000,
	/** A project's tickets are re-read after this even without a change event (ms) */
	TICKET_CACHE_MS: 5 * 60_000,
	/** The task pool is re-read after this even without an event (ms) */
	POOL_CACHE_MS: 60_000,
	/** Rebuild anyway this often; uploads only when it changed (ms) */
	CHECK_INTERVAL_MS: 60_000,
	/** Upload even when unchanged this often (Cloud sees the machine is alive) (ms) */
	FULL_SYNC_INTERVAL_MS: 5 * 60_000,
	/** Cloud call timeout (ms) */
	REQUEST_TIMEOUT_MS: 10_000,
	/** Backoff after a failed upload (ms) */
	BACKOFF_INITIAL_MS: 15_000,
	BACKOFF_MAX_MS: 10 * 60_000,
	/** Cloud does not take snapshots (not deployed / refused): check again after (ms) */
	UNAVAILABLE_RETRY_MS: 60 * 60_000,
	/** Largest snapshot sent (bytes of JSON); Cloud refuses above 64 KB */
	MAX_BYTES: 48 * 1024,
	MAX_TEAMS: 30,
	MAX_AGENTS: 80,
	MAX_ITEMS: 80,
	MAX_WAITING: 30,
	/** An agent's recent messages to the owner, at most */
	MAX_LAST_TO_OWNER: 3,
	/** How far back an agent's messages to the owner are read (ms) */
	OWNER_FEED_WINDOW_MS: 3 * 24 * 60 * 60 * 1000,
	/** chat-v2 rows scanned for them, at most */
	OWNER_FEED_SCAN_LIMIT: 1500,
	/** Done / cancelled work older than this is left out (ms) */
	DONE_WINDOW_MS: 24 * 60 * 60 * 1000,
	/** Text lengths (characters) */
	NAME_MAX: 60,
	TITLE_MAX: 140,
	TEXT_MAX: 240,
} as const;

/**
 * Drive mode voice layer: Gemini Live ephemeral tokens minted on this
 * machine with its Gemini API key (specs/2026-10-08-drive-mode.md §3).
 */
export const TALK_LIVE_CONSTANTS = {
	/** Live model (stable, low latency, native audio). Override: CREWLY_GEMINI_LIVE_MODEL */
	DEFAULT_MODEL: 'gemini-3.8-live',
	MODEL_ENV: 'CREWLY_GEMINI_LIVE_MODEL',
	/** API version ephemeral tokens work on (the SDK uses v1alpha). Override: CREWLY_GEMINI_LIVE_API_VERSION */
	DEFAULT_API_VERSION: 'v1alpha',
	API_VERSION_ENV: 'CREWLY_GEMINI_LIVE_API_VERSION',
	/** Gemini API base */
	API_BASE: 'https://generativelanguage.googleapis.com',
	/** Live WebSocket base (the page appends `/ws/google.ai.generativelanguage.<v>.GenerativeService.BidiGenerateContentConstrained`) */
	WS_BASE: 'wss://generativelanguage.googleapis.com',
	/** Env fallback when no key is stored for Antigravity */
	API_KEY_ENV: 'GEMINI_API_KEY',
	/** The token opens one session within this window (ms) */
	NEW_SESSION_WINDOW_MS: 60 * 1000,
	/** The session may run this long on one token (ms) */
	TOKEN_TTL_MS: 30 * 60 * 1000,
	/** Sessions one token may open */
	TOKEN_USES: 1,
	/** Google's answer deadline (ms) */
	REQUEST_TIMEOUT_MS: 15_000,
	/**
	 * Gemini Live voice activity detection, locked into the token's setup
	 * (`realtimeInputConfig.automaticActivityDetection`). LOW start
	 * sensitivity: a cough, a click or road noise does not count as the owner
	 * starting to speak, so it no longer cuts the voice off. LOW end
	 * sensitivity + 800 ms of silence: a short pause mid-sentence does not end
	 * the owner's turn. 300 ms of padding keeps the first syllable.
	 */
	VAD: {
		START_OF_SPEECH_SENSITIVITY: 'START_SENSITIVITY_LOW',
		END_OF_SPEECH_SENSITIVITY: 'END_SENSITIVITY_LOW',
		PREFIX_PADDING_MS: 300,
		SILENCE_DURATION_MS: 800,
		/** Speech over the voice interrupts it (barge-in stays on) */
		ACTIVITY_HANDLING: 'START_OF_ACTIVITY_INTERRUPTS',
	},
	/**
	 * Setup fields locked as a whole in the token's field mask. Google
	 * refuses a mask path into an array (`tools.0`) — and a nested object is
	 * masked by its top-level key too (`realtimeInputConfig`).
	 */
	FIELD_MASK_WHOLE: ['tools', 'realtimeInputConfig'] as const,
	/** Gemini prebuilt voice the briefer speaks with (multilingual) */
	VOICE: 'Aoede',
	/** Languages the briefer starts in */
	LANGUAGES: ['zh', 'en', 'es'] as const,
	DEFAULT_LANGUAGE: 'zh',
	CODES: {
		OWNER_ONLY: 'owner_only',
		NO_KEY: 'no_gemini_key',
		GOOGLE_REJECTED: 'google_rejected',
		UNREACHABLE: 'unreachable',
		FAILED: 'failed',
	},
} as const;

/**
 * Team roster (specs/2026-10-10-team-roster.md): the harness-generated map of
 * who owns what, injected into the orchestrator's prompt and served by the
 * `team-roster` / `find-owner-for` skills.
 */
export const TEAM_ROSTER_CONSTANTS = {
	/** Token budget of the roster section in the orchestrator prompt */
	PROMPT_MAX_TOKENS: 2500,
	/** How long a built roster is reused before it is rebuilt (ms) */
	CACHE_TTL_MS: 60_000,
	/** Window of "recently finished" work (days) */
	RECENT_DAYS: 7,
	/** Window of ticket titles that feed matching, beyond open and recent work (days) */
	MATCH_HISTORY_DAYS: 30,
	/** Longest charter a lead may store (chars) */
	CHARTER_MAX_CHARS: 400,
	/** A description with fewer words (CJK: characters) than this is not a charter; one is derived instead */
	MIN_DESCRIPTION_TOKENS: 5,
	/** Work titles are cut to this many chars in the roster */
	TITLE_MAX_CHARS: 70,
	/** Member specialties shown per member */
	MAX_SPECIALTIES: 3,
	/** Default number of candidates `find-owner-for` returns */
	FIND_DEFAULT_LIMIT: 3,
	/** Hard cap on candidates */
	FIND_MAX_LIMIT: 8,
	/** A runner-up scoring at least this share of the best one makes the match ambiguous */
	AMBIGUOUS_SCORE_RATIO: 0.85,
	/** Longest request text matched (chars) */
	QUERY_MAX_CHARS: 600,
	/** Heading of the roster section */
	HEADING: '## Team Roster',
	/** SessionStart sources after which the orchestrator's context lost the prompt: the hook hands the roster back */
	REINJECT_SOURCES: ['compact', 'clear'],
	/** Boost for a request that names a member or team outright */
	NAME_MATCH_BOOST: 6,
	/** Detail tiers, richest first: open items, finished items, charter chars */
	TIERS: [
		{ open: 4, done: 3, charter: 260, specialties: true },
		{ open: 2, done: 1, charter: 160, specialties: true },
		{ open: 0, done: 0, charter: 120, specialties: true },
		{ open: 0, done: 0, charter: 80, specialties: false },
	],
} as const;

/**
 * Team move (crewly#1189): move a whole team to another machine of the same
 * account through Crewly Cloud. Cloud only relays an end-to-end encrypted
 * package; both machines run this code. See specs/2026-10-12-team-move.md.
 */
export const TEAM_MOVE_CONSTANTS = {
	/** Capability advertised to Cloud in the heartbeat once the driver runs. */
	CAPABILITY: 'teamMove:1',
	/** Relay message `type` Cloud pushes (`{moveId, role, action}`). */
	RELAY_MESSAGE_TYPE: 'team_move',
	/** Cloud REST path (under the Cloud base URL). */
	CLOUD_PATH: '/api/cloud/team-moves',
	/** Package schema version; bump on any breaking layout change. */
	SCHEMA_VERSION: 1,
	/** Package kind written to the manifest. */
	PACKAGE_KIND: 'crewly-team-move',
	/** Directory under CREWLY_HOME holding per-move state (journal, keys, archive). */
	HOME_DIR: 'team-moves',
	/**
	 * Paths inside a project's `.crewly` that belong to the machine that holds
	 * the project. When the target already has the project, a move leaves them
	 * alone: the ticket backlog (status, assignee, labels, hold, and the
	 * `.counter.json` that numbers new tickets) and the Request counter. A
	 * trailing `/` is a folder prefix; anything else is an exact file.
	 */
	TARGET_OWNED_PROJECT_PATHS: ['tickets/', 'requests/.ticket-counter'] as readonly string[],
	/** Upload/download chunk size (matches Cloud's 8 MiB chunks). */
	TRANSFER_CHUNK_BYTES: 8 * 1024 * 1024,
	/** Plaintext frame size of the encrypted stream. */
	CRYPTO_FRAME_BYTES: 64 * 1024,
	/** The source keeps the archived team this long for rollback. */
	ARCHIVE_RETENTION_MS: 7 * 24 * 60 * 60 * 1000,
	/** Per-file cap for project-local `.crewly` files in a package. */
	PROJECT_FILE_MAX_BYTES: 10 * 1024 * 1024,
	/** Total cap for project-local `.crewly` files in a package (all projects). */
	PROJECT_FILES_MAX_BYTES: 150 * 1024 * 1024,
	/** Total cap for the working files of projects that are not git repositories (all such projects). */
	WORK_FILES_MAX_BYTES: 500 * 1024 * 1024,
	/** Per-file cap for those working files. */
	WORK_FILE_MAX_BYTES: 100 * 1024 * 1024,
	/** Env vars (megabytes) overriding the two caps above. */
	WORK_FILES_MAX_MB_ENV: 'CREWLY_TEAM_MOVE_WORK_MAX_MB',
	WORK_FILE_MAX_MB_ENV: 'CREWLY_TEAM_MOVE_WORK_FILE_MAX_MB',
	/** Directory names never packaged from a non-git project (dependencies and build output). */
	WORK_EXCLUDED_DIRS: ['node_modules', '.next', 'dist', 'build', '.cache', '.crewly', '.git'],
	/**
	 * The project data folder with the memory stores (gotchas, learnings,
	 * decisions, patterns). Its files are always named one by one, and a
	 * secret in one is masked in the package instead of leaving it behind.
	 */
	MEMORY_STORE_PREFIX: 'knowledge/',
	/** Other project data folders with memory; an import names their left-out files up to the cap below. */
	OTHER_MEMORY_PREFIXES: ['wiki/'],
	/** How many of those other memory files an import names before it counts the rest. */
	MEMORY_WARNING_MAX_FILES: 10,
	/** Followed by the move tag: a masked memory file saved beside the one this machine already had. */
	MASKED_COPY_SUFFIX: '.moved-masked-',
	/** A machine counts as live when its Cloud heartbeat is newer than this. */
	MACHINE_LIVE_WINDOW_MS: 5 * 60 * 1000,
	/** Cloud instance ids/names that are not machines (virtual instances). */
	NON_MACHINE_INSTANCE_PATTERN: '^crewly-cloud',
	/** Newest handover notes kept per agent. */
	HANDOVERS_PER_AGENT: 10,
	/**
	 * Largest Claude Code transcript (the agent's current conversation) that
	 * travels with a move, per agent (crewly#1344). Only the latest
	 * conversation per agent is packaged, under `transcripts/<session>/`, and
	 * resumed on the target; a bigger one is left behind and listed.
	 */
	TRANSCRIPT_MAX_BYTES: 64 * 1024 * 1024,
	/** Newest chat-v2 messages of the team's Slack room carried in the package (per channel). */
	CHAT_MESSAGES_PER_CHANNEL: 500,
	/** Total cap on carried chat messages' content (bytes), all channels together. */
	CHAT_MESSAGES_MAX_BYTES: 4 * 1024 * 1024,
	/**
	 * Suffix of the folder a project is given on the target when the team
	 * lists a project the package did not carry: a clearly flagged placeholder
	 * the owner is told to re-point (never silently dropped, crewly#1344).
	 */
	PLACEHOLDER_PROJECT_SUFFIX: '-NEEDS-PATH',
	/** Largest text file that is path-rewritten and secret-scanned in memory. */
	TEXT_FILE_MAX_BYTES: 8 * 1024 * 1024,
	/** Free disk the target needs beyond the package (bytes): 2x package + this. */
	DISK_HEADROOM_BYTES: 512 * 1024 * 1024,
	/** Oldest Crewly version that can take part in a move. */
	MIN_CREWLY_VERSION: '1.20.304',
	/** Folder (under the target's home dir) projects are relocated to. */
	DEFAULT_PROJECTS_DIR_NAME: 'crewly-projects',
	/** Env var that overrides the target's projects root. */
	PROJECTS_ROOT_ENV: 'CREWLY_PROJECTS_ROOT',
	/** Cloud request timeout (ms). */
	REQUEST_TIMEOUT_MS: 30_000,
	/** Upload/download retries per chunk. */
	CHUNK_RETRIES: 4,
	/** Backoff base between retries (ms). */
	RETRY_BASE_MS: 1_000,
	/** How often the driver re-reads pending moves from Cloud (ms). */
	POLL_INTERVAL_MS: 5 * 60 * 1000,
	/** Delay before the first pending-move check after boot (ms). */
	BOOT_DELAY_MS: 20_000,
	/** Shortest wall-clock limit of one git network call (ms); also the default when the repository size is unknown. */
	GIT_TIMEOUT_MS: 15 * 60 * 1000,
	/** Longest wall-clock limit of one git network call (ms), however big the repository. */
	GIT_MAX_TIMEOUT_MS: 3 * 60 * 60 * 1000,
	/** Transfer speed assumed when scaling the limit to the repository size (bytes per second). */
	GIT_ASSUMED_BYTES_PER_SEC: 512 * 1024,
	/** A git network call that prints no progress for this long is stalled and gets killed (ms). */
	GIT_STALL_MS: 3 * 60 * 1000,
	/** `git ls-remote` access test (ms). */
	GIT_LS_REMOTE_TIMEOUT_MS: 30_000,
	/** How often an import logs (and tells Cloud) what the clone is doing (ms). */
	PROGRESS_REPORT_INTERVAL_MS: 30_000,
	/** "Carry uncommitted changes": most bytes of patches and untracked files taken from one repository. */
	CARRY_MAX_BYTES: 512 * 1024 * 1024,
	/** ...largest single patch or untracked file. */
	CARRY_FILE_MAX_BYTES: 128 * 1024 * 1024,
	/** Env vars (megabytes) overriding the two carry caps above. */
	CARRY_MAX_MB_ENV: 'CREWLY_TEAM_MOVE_CARRY_MAX_MB',
	CARRY_FILE_MAX_MB_ENV: 'CREWLY_TEAM_MOVE_CARRY_FILE_MAX_MB',
	/** Env vars (megabytes) overriding the `.crewly` project-file caps (PROJECT_FILE_MAX_BYTES / PROJECT_FILES_MAX_BYTES). */
	PROJECT_FILE_MAX_MB_ENV: 'CREWLY_TEAM_MOVE_PROJECT_FILE_MAX_MB',
	PROJECT_FILES_MAX_MB_ENV: 'CREWLY_TEAM_MOVE_PROJECT_FILES_MAX_MB',
	/** Git bundle ("carry the repo"): largest bundle of one repository. Streamed to disk, never held in memory. */
	BUNDLE_REPO_MAX_BYTES: 2 * 1024 * 1024 * 1024,
	/** ...all bundles of one move together. */
	BUNDLES_MAX_BYTES: 3 * 1024 * 1024 * 1024,
	/** Env vars (megabytes) overriding the two bundle caps above. */
	BUNDLE_REPO_MAX_MB_ENV: 'CREWLY_TEAM_MOVE_BUNDLE_MAX_MB',
	BUNDLES_MAX_MB_ENV: 'CREWLY_TEAM_MOVE_BUNDLES_MAX_MB',
	/** Package path (below `projects/<id>/`) of a repository's bundle. */
	BUNDLE_FILE: 'bundle/repo.bundle',
	/** `git bundle create` timeout (ms). */
	BUNDLE_TIMEOUT_MS: 30 * 60 * 1000,
	/** ...most changed files (patches plus untracked files) per repository. */
	CARRY_MAX_FILES: 2000,
	/** Changed files named per repository in a preflight report. */
	PREFLIGHT_TOP_FILES: 8,
	/** Flagged files named in a preflight report. */
	PREFLIGHT_MAX_FINDINGS: 30,
	/** The heavy part of a preflight (package dry run + secret scan) is reused this long while nothing changed (ms). */
	PREFLIGHT_SCAN_TTL_MS: 2 * 60 * 1000,
	/** Relay actions Cloud pushes for a preflight (before any move exists). */
	PREFLIGHT_ACTIONS: ['preflight', 'ask_team'],
	/** Tools a package may require; found by name in prompts, norms and SOPs. */
	KNOWN_TOOLS: ['ffmpeg', 'docker', 'xcodebuild', 'gh', 'python3', 'node', 'git', 'jq', 'yt-dlp', 'imagemagick', 'whisper-cli'],
	/** Binary each known tool is looked up by on PATH. */
	TOOL_BINARIES: {
		ffmpeg: 'ffmpeg',
		docker: 'docker',
		xcodebuild: 'xcodebuild',
		gh: 'gh',
		python3: 'python3',
		node: 'node',
		git: 'git',
		jq: 'jq',
		'yt-dlp': 'yt-dlp',
		imagemagick: 'convert',
		'whisper-cli': 'whisper-cli',
	},
} as const;

/**
 * Owner Board, machine side (crewly#1247): the activity normalizer, the
 * snapshot builder and the push to Crewly Cloud. Wire contract:
 * `services/board/board.types.ts`.
 */
export const BOARD_CONSTANTS = {
	/** Kill switch: `CREWLY_BOARD_PUSH=0` turns the push off (the local `GET /api/board` still works) */
	ENV_SWITCH: 'CREWLY_BOARD_PUSH',
	/** Machine → Cloud: full snapshot */
	SNAPSHOT_PATH: '/api/cloud/board/snapshot',
	/** Machine → Cloud: changed agent rows + timeline events */
	DELTA_PATH: '/api/cloud/board/delta',
	/** Header carrying this machine's Cloud instance id */
	INSTANCE_HEADER: 'X-Crewly-Instance-Id',
	/** Push a full snapshot at least this often (ms); Cloud may ask for another cadence */
	FULL_INTERVAL_MS: 60_000,
	/** A change is pushed within this long (ms); later changes join the same delta */
	DELTA_DELAY_MS: 2_000,
	/** First failure waits this long, doubling up to the max (ms) */
	BACKOFF_INITIAL_MS: 5_000,
	BACKOFF_MAX_MS: 5 * 60_000,
	/** Cloud answered 404 / 400 / 503: not deployed or refusing; look again after this (ms) */
	UNAVAILABLE_RETRY_MS: 30 * 60_000,
	/** Request timeout (ms) */
	REQUEST_TIMEOUT_MS: 15_000,
	/** Cloud's body limit (bytes) */
	MAX_BODY_BYTES: 256 * 1024,
	/** Text fields never exceed this many characters */
	MAX_TEXT: 140,
	/** Timeline kept per agent (events) and for how long (ms) */
	TIMELINE_MAX_EVENTS: 200,
	TIMELINE_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/** Timeline events sent in one delta, per agent */
	DELTA_TIMELINE_MAX: 40,
	/** After a tool ends, its activity still shows this long (ms), then the agent is "thinking" */
	ACTIVITY_LINGER_MS: 20_000,
	/** A tool start without an end is dropped after this long (a lost PostToolUse) (ms) */
	OPEN_TOOL_MAX_MS: 30 * 60_000,
	/** Rows per outcome list */
	MAX_DONE: 50,
	MAX_WAITING: 50,
	MAX_STUCK: 30,
	MAX_SUMMARY_PHRASES: 6,
	/** Leaders sent per team card */
	MAX_TEAM_LEADERS: 8,
	/** A queued WorkItem older than this is "stuck" (ms) */
	STUCK_QUEUED_MS: 2 * 60 * 60 * 1000,
	/** A running WorkItem older than this is "stuck" (ms) */
	STUCK_RUNNING_MS: 12 * 60 * 60 * 1000,
	/** A failed WorkItem stays on the stuck list this long (ms) */
	STUCK_FAILED_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/** An agent's ledger unit counts as its current task if it had usage this recently (ms) */
	LEDGER_TASK_MAX_AGE_MS: 2 * 60 * 60 * 1000,
	/** Project-ticket scan is cached this long (ms) */
	PROJECT_TICKET_CACHE_MS: 5 * 60_000,
	/** Canvas links (CANVAS-V2-CONTRACT.md): at most this many in a snapshot */
	LINKS_MAX: 300,
	/** A link's label is at most this many characters */
	LINK_LABEL_MAX: 60,
	/** Delegations count while open or finished this recently (ms) */
	LINK_DELEGATION_WINDOW_MS: 24 * 60 * 60 * 1000,
	/** Agent-to-agent messages count this long (ms) */
	LINK_MESSAGING_WINDOW_MS: 2 * 60 * 60 * 1000,
	/** A messaging link is "active" if the last message is this recent (ms) */
	LINK_MESSAGING_ACTIVE_MS: 10 * 60_000,
	/** Messages remembered per sender/receiver pair */
	LINK_MESSAGING_MAX_PER_PAIR: 100,
	/** Most agents linked by one shared ticket (pairs grow quadratically) */
	LINK_SAME_TASK_MAX_GROUP: 6,
} as const;

/**
 * Crewly Canvas, machine side (crewly#1247 v2): the live step stream, the
 * owner actions Cloud relays to this machine, the masked terminal tail and the
 * per-agent capabilities. Shared contract: CANVAS-CONTRACT.md.
 */
export const CANVAS_CONSTANTS = {
	/** Steps kept per agent in memory */
	STEPS_MAX_PER_AGENT: 300,
	/** Steps older than this are dropped from memory (ms) */
	STEPS_MAX_AGE_MS: 24 * 60 * 60 * 1000,
	/** Steps sent in one delta (all agents) and per agent */
	DELTA_STEPS_MAX: 120,
	DELTA_STEPS_PER_AGENT_MAX: 40,
	/** Unsent steps kept per agent (a failed push loses nothing, up to this) */
	UNSENT_MAX_PER_AGENT: 200,
	/** The agent's own text lines: longest (chars) */
	TEXT_MAX: 280,
	/** An instant step equal to the previous one within this long is dropped (ms) */
	STEP_DEDUPE_MS: 5_000,
	/** A tool start without an end is closed after this long (ms) */
	OPEN_STEP_MAX_MS: 30 * 60_000,

	/** While Cloud says viewers are watching, a change is pushed within this long (ms) */
	LIVE_DELTA_DELAY_MS: 1_000,
	/** A "live" answer from Cloud is believed this long (ms) */
	LIVE_TTL_MS: 30_000,

	/** Transcript tail: poll cadence with viewers / without (ms) */
	TAIL_LIVE_INTERVAL_MS: 2_000,
	TAIL_IDLE_INTERVAL_MS: 8_000,
	/** A transcript path found (or not found) is trusted this long (ms) */
	TAIL_LOCATE_TTL_MS: 30_000,
	/** First look at a transcript reads at most this many bytes from its end */
	TAIL_FIRST_READ_BYTES: 64 * 1024,
	/** One pass reads at most this many new bytes per file */
	TAIL_MAX_READ_BYTES: 512 * 1024,
	/** First look only keeps text newer than this (ms) */
	TAIL_FIRST_MAX_AGE_MS: 10 * 60_000,

	/** Relay message `type` Cloud pushes for an owner action (ids only) */
	RELAY_MESSAGE_TYPE: 'canvas_action',
	/** Capability advertised to Cloud once the action handler runs */
	CAPABILITY: 'canvas_actions',
	/** `GET <path>/:actionId?instanceId=` fetches an action; `POST <path>/:actionId/result` reports it */
	ACTIONS_PATH: '/api/cloud/canvas/actions',
	/** Machine -> Cloud: one masked terminal frame */
	TERMINAL_FRAME_PATH: '/api/cloud/canvas/terminal/frame',
	/** Kinds of owner action */
	ACTION_KINDS: ['message', 'stop', 'terminal_open', 'terminal_renew', 'terminal_close'] as const,
	/** Longest owner message accepted (chars) */
	MESSAGE_MAX: 4_000,
	/** Delays before retrying a failed action fetch (ms) */
	FETCH_RETRY_DELAYS_MS: [1_000, 5_000, 15_000],
	REQUEST_TIMEOUT_MS: 15_000,
	/** Actions already carried out are remembered this long / this many */
	DONE_ACTIONS_TTL_MS: 60 * 60 * 1000,
	DONE_ACTIONS_MAX: 500,

	/** Terminal stream: frame cadence, lease without a renew, longest total, and streams at once */
	TERMINAL_FRAME_INTERVAL_MS: 1_000,
	TERMINAL_LEASE_MS: 2 * 60_000,
	TERMINAL_MAX_STREAM_MS: 30 * 60_000,
	TERMINAL_MAX_STREAMS: 3,
	TERMINAL_TAIL_LINES: 200,
	TERMINAL_MAX_LINE_CHARS: 400,
	/** Failed frame posts in a row before the stream stops */
	TERMINAL_MAX_FAILURES: 5,
	/** A Chrome session counts as the agent's browser while it was active this recently (ms) */
	BROWSER_ACTIVE_MS: 10 * 60_000,
} as const;

/**
 * Hand-off of an owner-approved change to a recurring job to the agent that
 * runs it (crewly#1137).
 */
export const RECURRING_CHANGE_HANDOFF_CONSTANTS = {
	/** Share of the schedule's name/title terms the decision text must contain */
	MIN_COVERAGE: 0.6,
	/** Distinct terms the decision and the schedule must share */
	MIN_SHARED_TERMS: 2,
	/** ...or this many shared terms whatever the coverage (labels mixing two languages) */
	SURE_SHARED_TERMS: 3,
	/** Terms shorter than this (Latin words) are noise */
	MIN_WORD_CHARS: 3,
	/** Chars of a schedule label that name the job (the rest is its instructions) */
	MAX_IDENTITY_CHARS: 80,
	/**
	 * When-words that say how often or at what time of day a job runs, not what
	 * it is about. Two unrelated jobs share them ("every morning"), so they never
	 * count towards a match (D-747 was matched to a different 8am job through
	 * "每天早上" alone).
	 */
	GENERIC_CADENCE_PATTERN: /每天早上|每天晚上|每天|每日|每周|每週|每月|每晚|每早|早上|早晨|上午|下午|晚上|今天|明天|昨天|今晚|明早|周一|周二|周三|周四|周五|周六|周日|星期[一二三四五六日天]/gu,
	/** Latin words of the same kind (lower-case) */
	GENERIC_CADENCE_WORDS: ['daily', 'weekly', 'monthly', 'nightly', 'hourly', 'every', 'each', 'day', 'week', 'month', 'morning', 'evening', 'night', 'today', 'tomorrow', 'yesterday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
	/** English function and filler words (3+ letters): any two texts share them, so they are never a subject (CREW-1981) */
	STOP_WORDS: ['the', 'and', 'for', 'but', 'not', 'nor', 'are', 'was', 'were', 'been', 'being', 'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must', 'has', 'have', 'had', 'does', 'did', 'done', 'with', 'from', 'into', 'onto', 'over', 'under', 'about', 'after', 'before', 'between', 'until', 'while', 'then', 'than', 'that', 'this', 'these', 'those', 'there', 'here', 'what', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how', 'whether', 'you', 'your', 'our', 'their', 'they', 'them', 'his', 'her', 'its', 'she', 'him', 'all', 'any', 'some', 'one', 'two', 'other', 'another', 'only', 'also', 'just', 'still', 'now', 'next', 'last', 'first', 'more', 'most', 'same', 'such', 'own', 'out', 'off', 'per', 'via', 'yes', 'let', 'get', 'got', 'make', 'made', 'use', 'used', 'want', 'wants', 'need', 'needs', 'ask', 'asked', 'work', 'works', 'new', 'run', 'runs'],
	/** Chinese function words, as the bigrams {@link termsOf} produces */
	CJK_STOP_TERMS: ['这个', '那个', '一个', '一下', '一起', '可以', '是否', '要不', '不要', '需要', '我们', '你们', '他们', '什么', '怎么', '还是', '或者', '现在', '然后', '如果', '因为', '所以', '已经', '没有', '不是', '就是', '这样', '这些', '的话', '时候'],
	/** `WorkItem.metadata` marker on the hand-off WorkItem */
	METADATA_KEY: 'recurringChangeHandoff',
	/** Option labels / answers that decline a change (nothing to hand off) */
	DECLINE_PATTERN: /^\s*(?:(?:no|nope|not now|skip|wait|keep|cancel|don'?t)\b|不|别|先不|算了|保持)/iu,
} as const;

/**
 * Automatic cross-machine file hand-off: files an agent mentions or attaches
 * travel through Cloud's file-handoff relay (apps SPEC section 18) and land
 * in the receiving agent's project inbox.
 */
/**
 * The owner's reply to a Slack thread from the Cloud portal
 * (services/slack/slack-thread-reply.service.ts).
 */
export const SLACK_THREAD_REPLY_CONSTANTS = {
	/** Longest reply, the same cap Cloud Talk has */
	MAX_TEXT_LENGTH: 8000,
	/** A repeat of the same portal message id within this time is answered from the first (ms) */
	REPEAT_WINDOW_MS: 10 * 60 * 1000,
	/** How many portal message ids are remembered */
	REPEAT_MAX: 500,
} as const;

/**
 * Opening a message's file from the Cloud portal: the machine uploads that one
 * file as a short-lived handoff and the portal plays or shows it.
 */
export const PORTAL_FILE_OPEN_CONSTANTS = {
	/** Largest file opened in one answer (a voice note, a photo, a PDF, a short video): the asker waits for the whole upload */
	MAX_FILE_BYTES: 50 * 1024 * 1024,
	/** Minutes the uploaded copy lives in Cloud before it is deleted */
	TTL_MINUTES: 15,
	/** Reuse an upload of the same file while it has at least this long left */
	REUSE_MIN_LEFT_MS: 3 * 60 * 1000,
	/** Uploads remembered for reuse */
	CACHE_MAX: 100,
	/** Per-file upload ceiling (the portal waits for the answer) */
	UPLOAD_TIMEOUT_MS: 75 * 1000,
	/**
	 * Largest file a portal that follows the upload's progress can open (a long
	 * video an agent made). Cloud takes one handoff of up to 2 GB, streamed from
	 * disk straight to its storage.
	 */
	TRACKED_MAX_FILE_BYTES: 2 * 1024 * 1024 * 1024,
	/** Minutes a copy over {@link PORTAL_FILE_OPEN_CONSTANTS.MAX_FILE_BYTES} lives in Cloud (long enough to watch it) */
	LARGE_TTL_MINUTES: 60,
	/** A followed upload fails after this long without a byte going out (ms) */
	TRACKED_IDLE_TIMEOUT_MS: 120 * 1000,
	/** How long one answer of a followed upload waits for it to finish before it reports progress (ms) */
	TRACKED_WAIT_MS: 3 * 1000,
	/** Followed uploads running at once; another file waits its turn */
	TRACKED_MAX_ACTIVE: 3,
	/** A failed followed upload nobody asked about is forgotten after this long (ms) */
	TRACKED_FAILURE_HOLD_MS: 60 * 1000,
} as const;

export const FILE_HANDOFF_CONSTANTS = {
	/** Largest file Cloud accepts for one handoff (2 GB) */
	MAX_FILE_BYTES: 2 * 1024 * 1024 * 1024,
	/** Files attached to one message, explicit and automatic together */
	MAX_FILES_PER_MESSAGE: 5,
	/** Files the owner can attach to one message in the portal (Cloud's limit for one upload request) */
	OWNER_MAX_FILES: 10,
	/**
	 * The "agent" the portal names when it uploads files that travel WITH a
	 * message (`ownerFiles`). Never a real session: the upload watcher hands
	 * such a file to nobody, because the message brings it.
	 */
	OWNER_MESSAGE_SESSION: 'owner-message-files',
	/** Marker token a message carries; the id follows the colon */
	MARKER_PREFIX: 'crewly-file:',
	/** Glyph that starts a marker line in front of a human reader */
	MARKER_GLYPH: '📎',
	/** Handoff id shape (22 url-safe characters after `hf_`) */
	ID_PATTERN: 'hf_[A-Za-z0-9_-]{22}',
	/** Per-file upload ceiling */
	UPLOAD_TIMEOUT_MS: 10 * 60 * 1000,
	/** Per-file download ceiling before the message is delivered without it */
	DOWNLOAD_TIMEOUT_MS: 45 * 1000,
	/** All downloads of one incoming message together */
	DOWNLOAD_TOTAL_TIMEOUT_MS: 90 * 1000,
	/** Text files up to this size are scanned for secrets before they leave the machine */
	SECRET_SCAN_MAX_BYTES: 1024 * 1024,
	/** Inbox folder under the project data directory */
	INBOX_DIR: 'inbox',
	/** Fallback content type when none is known */
	DEFAULT_CONTENT_TYPE: 'application/octet-stream',
	/** File names (lower-cased) that never leave the machine */
	SECRET_NAME_PATTERNS: [
		/^\.env(\..*)?$/,
		/\.(pem|key|p12|pfx|keystore|jks|kdbx|ppk)$/,
		/^id_[a-z0-9_]+$/,
		/^\.(npmrc|netrc|pypirc|git-credentials|pgpass)$/,
		/^credentials(\..*)?$/,
		/^(secrets?|service-account.*)\.(json|ya?ml|toml)$/,
	] as readonly RegExp[],
	/** Directory names (lower-cased) a path must not pass through */
	SECRET_DIR_NAMES: ['.ssh', '.aws', '.gnupg', '.git', 'node_modules'] as readonly string[],
} as const;

/**
 * Slack inbound backfill (CREW-89): after Cloud could not deliver Slack
 * events to this machine (queue registration failing, then recovered), read
 * the owner's messages straight from Slack and ingest the ones we never saw.
 */
export const SLACK_INBOUND_BACKFILL_CONSTANTS = {
	/** Start this far before the gap began, to catch events in flight (ms) */
	GAP_MARGIN_MS: 2 * 60 * 1000,
	/** Never look further back than this, however long the gap (ms) — 24 h */
	MAX_LOOKBACK_MS: 24 * 60 * 60 * 1000,
	/** Only channels where the owner wrote within this window are scanned (ms) — 14 d */
	CHANNEL_ACTIVITY_WINDOW_MS: 14 * 24 * 60 * 60 * 1000,
	/** Most channels scanned in one backfill */
	MAX_CHANNELS: 50,
	/** `conversations.history` page size */
	HISTORY_LIMIT: 200,
	/** Most threads whose replies are read per channel */
	MAX_THREADS_PER_CHANNEL: 20,
	/** Slack Web API base URL */
	API_BASE: 'https://slack.com/api',
	/** Per-request timeout (ms) */
	REQUEST_TIMEOUT_MS: 15_000,
} as const;

/**
 * Browser tool order for every agent prompt.
 *
 * Crewly in Chrome (the `remote-browser` skill) drives the user's real Chrome,
 * so requests carry the user's own cookies and fingerprint and pass the bot
 * checks that stop headless and automation browsers. It always comes first;
 * Playwright / headless / stealth / CDP-attach browsers are fallbacks, and a
 * fallback that hits a wall goes back to Crewly in Chrome instead of fighting
 * the block.
 */
export const BROWSER_PRIORITY_CONSTANTS = {
	/**
	 * Prompt section shared by the legacy init prompt and the modular
	 * skills-reference module.
	 *
	 * @param remoteBrowserPath - Absolute path of the remote-browser `execute.sh`
	 * @returns Markdown section
	 */
	promptSection(remoteBrowserPath: string): string {
		return [
			'### Browser order — Crewly in Chrome first',
			'',
			'For ANY web task (browsing, reading, searching a site, scraping, filling forms, screenshots, logged-in pages), use the tools in this order:',
			brand`1. **Crewly in Chrome** (\`remote-browser\` skill: \`bash ${remoteBrowserPath} '{"action":"status"}'\`). It is the user's real Chrome with their real cookies and logins, so sites treat it as the user and bot checks rarely trigger. Use it whenever status reports \`drivable: true\` (or a connected client), even for pages that work logged out.`,
			brandText('2. **Only if Crewly in Chrome is not drivable**: Playwright MCP, `browse-stealth`, `chrome-attach`, or another headless/automation browser.'),
			'',
			brandText('**Hit a wall in a fallback browser?** A CAPTCHA, "verify you are human", Cloudflare/challenge page, 403/429, login wall, or an empty or different page than a person would see: stop retrying there. Check Crewly in Chrome status again and redo the step in Crewly in Chrome. Do not try to solve CAPTCHAs, spoof headers, or rotate browsers to get around the block.'),
			brandText('If Crewly in Chrome is still not drivable, tell the user in one line that the site blocks automated browsers and the step needs Crewly in Chrome connected (open Chrome with the Crewly extension signed in), then continue with whatever else you can do.'),
		].join('\n');
	},
} as const;

/**
 * Ticket holds (crewly#1369 gap 1): a ticket the owner put on hold ("do not
 * merge PR #1138") blocks follow-up work on the same PR / branch / worktree.
 * Only closing the PR and removing the worktree stays allowed.
 */
export const TICKET_HOLD_CONSTANTS = {
	/** Labels that put a ticket on hold */
	LABELS: ['hold', 'on-hold', 'on_hold', 'held'] as readonly string[],
	/** Prefix of the Log line written when a hold is set */
	LOG_PREFIX: 'HOLD:',
	/** Log line written when a hold is lifted */
	LIFT_LOG_LINE: 'hold lifted',
	/** Prefix of the hold reason of a ticket held because it references a held ticket */
	LINKED_PREFIX: 'held by',
	/** What may still be done about held work */
	ALLOWED_ACTIONS: 'close the PR and remove the worktree',
	/** Max characters of a hold reason quoted in a message */
	REASON_MAX_CHARS: 240,
} as const;

/**
 * Task timing: per-agent records of how long completed tasks took, used to
 * ground ETAs in the agent's own history (task-timing.service.ts).
 */
export const TASK_TIMING_CONSTANTS = {
	/** File under ~/.crewly/agents/{session}/ */
	FILE_NAME: 'task-timings.json',
	/** Records kept per agent (oldest dropped first) */
	MAX_RECORDS: 500,
	/** A claim-to-completion span over this is waiting, not work: excluded from medians */
	WORK_CAP_MINUTES: 24 * 60,
	/** Kinds (and the ETA bias) need at least this many records to be shown */
	MIN_SAMPLES: 2,
	/** ETA/actual gap past which complete-task invites a learning */
	GAP_RATIO: 1.5,
	/** ETA/actual ratio within which ETAs read as "about right" */
	BIAS_TOLERANCE: 1.25,
	/** Largest ETA accepted, in minutes (7 days) */
	ETA_MAX_MINUTES: 7 * 24 * 60,
	/** Durations from this many minutes up are written in hours */
	HOURS_FROM_MINUTES: 90,
	/** Longest agent-supplied kind */
	KIND_MAX_CHARS: 32,
	/** Title characters stored per record */
	TITLE_MAX_CHARS: 120,
	/** WorkItem.metadata key holding the first ETA the agent stated */
	ETA_METADATA_KEY: 'etaMinutes',
	/** WorkItem.metadata key holding the agent-named task kind */
	KIND_METADATA_KEY: 'taskKind',
} as const;

/**
 * Activity log (crewly#881): the append-only record of who changed what and
 * when — team / member config edits, owner decisions, later budget stops and
 * outbound sends. `specs/2026-10-25-activity-log.md`.
 */
export const ACTIVITY_LOG_CONSTANTS = {
	/** Directory under CREWLY_HOME holding one `YYYY-MM.jsonl` file per month */
	DIR: 'activity-log',
	/** File extension of a monthly log file */
	FILE_EXT: '.jsonl',
	/** Entries a read returns when the caller names no limit */
	DEFAULT_LIMIT: 100,
	/** Most entries one read returns */
	MAX_LIMIT: 1000,
	/** Most monthly files one read opens (newest first) */
	MAX_FILES_PER_READ: 24,
	/** Longest string kept in a before / after summary */
	MAX_SUMMARY_CHARS: 400,
	/** Keys whose values are never written (case-insensitive substring match) */
	SECRET_KEY_PATTERN: /token|secret|password|passwd|credential|api[_-]?key|authorization|private[_-]?key/i,
	/** What a masked value is written as */
	MASK: '***',
	/** An allowed connector use stands for later ones by the same actor, connection and person this long (issue #969) */
	USE_ALLOWED_WINDOW_MS: 60 * 60 * 1000,
	/** Most actor/connection/person keys the connector use audit remembers */
	USE_KEYS_MAX: 2000,
	/** Query parameter names of GET /api/activity */
	QUERY: {
		ACTOR_TYPE: 'actorType',
		ACTOR_ID: 'actorId',
		ACTION: 'action',
		TARGET_TYPE: 'targetType',
		TARGET_ID: 'targetId',
		SINCE: 'since',
		UNTIL: 'until',
		LIMIT: 'limit',
	},
} as const;

/**
 * Team export packages (`GET /api/teams/:id/export`, `crewly team export`;
 * issue #880). A package is portable and secret-free: runtime state is
 * stripped, every string is run through the secret redactor, and the
 * connectors the team's prompts and skills refer to are listed so the
 * importer knows what to reconnect.
 */
export const TEAM_EXPORT_CONSTANTS = {
	/** Format version written by this release (1.2 added the optional wiki) */
	VERSION: '1.2',
	/** Versions `importTeam` accepts */
	SUPPORTED_VERSIONS: ['1.0', '1.1', '1.2'],
	/** Folder of a team's wiki vault inside its team directory */
	WIKI_DIR: 'wiki',
	/** Only these vault files travel: knowledge pages, never ledgers or compile state */
	WIKI_PAGE_EXTENSION: '.md',
	/** A wiki page larger than this is listed as skipped, not packaged */
	WIKI_MAX_PAGE_BYTES: 512 * 1024,
	/** Once packaged pages reach this many bytes, the rest are listed as skipped */
	WIKI_MAX_TOTAL_BYTES: 16 * 1024 * 1024,
	/** A packaged page path: vault-relative, `.md`, no dot segments, no traversal */
	WIKI_PAGE_PATH_PATTERN: /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.md$/,
	/** Member fields that describe this install's running agent, never the team */
	RUNTIME_MEMBER_FIELDS: ['agentId', 'currentTickets', 'readyAt', 'loginRequired', 'usageLimited', 'runtimeOverride', 'capabilities', 'lastActivityCheck'],
	/** Connector id → words in prompts / skill ids / schedules that mean the team uses it */
	CONNECTOR_HINTS: {
		'google-workspace': /\b(?:gmail|google|gdrive|google[- ]?drive|google[- ]?docs|google[- ]?sheets|google[- ]?slides|google[- ]?calendar)\b/i,
		canva: /\bcanva\b/i,
		'microsoft-todo': /\b(?:microsoft|ms)[- ]?to-?do\b/i,
		whatsapp: /\bwhatsapp\b/i,
		slack: /\bslack\b/i,
	},
	/** Default file name of a downloaded package (`<slug>` = team name) */
	DOWNLOAD_FILE_NAME: 'crewly-team-<slug>.json',
} as const;

/**
 * Network status (offline detection) — one place that notices the machine
 * has lost the internet, so wakes, owner DMs and repeat logs can stand down
 * until it is back (2026-10-25: a 3 h outage woke two CE agents every 26 min
 * into a Claude that could not reach its API, and logged ~900 identical lines).
 */
export const NETWORK_STATUS_CONSTANTS = {
	/** Consecutive route/DNS-level failures before the machine counts as offline */
	OFFLINE_AFTER_FAILURES: 3,
	/** While offline, one "still offline" line per source at most this often */
	REPEAT_LOG_INTERVAL_MS: 10 * 60_000,
	/**
	 * Error codes that mean "no network", not "that server is down". A Cloud
	 * 5xx or ECONNREFUSED never trips the breaker: local agents must keep
	 * running through a Cloud outage.
	 */
	OFFLINE_ERROR_CODES: ['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH'],
	/**
	 * Transport failures of `fetch` before it got an answer, after which the
	 * connection pool may be holding dead sockets (2026-12-02: one backend failed
	 * every Cloud call for an hour while a fresh process reached Cloud in 0.2 s).
	 * `UND_ERR_*` codes also count, and so does a bare `fetch failed` with no code.
	 */
	FETCH_TRANSPORT_ERROR_CODES: ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED'],
	/** Consecutive fetch transport failures inside the window that make the fetch pool be rebuilt */
	POOL_RESET_AFTER_FAILURES: 5,
	/** The failures must fall inside this window (older ones are forgotten) */
	POOL_RESET_WINDOW_MS: 5 * 60_000,
	/** After a rebuild, the next one waits at least this long, so a real outage does not rebuild on every call */
	POOL_RESET_COOLDOWN_MS: 2 * 60_000,
	/** Longest error message kept in a log line about a failed fetch */
	FETCH_FAILURE_MESSAGE_MAX: 200,
} as const;

/**
 * Shared channels between two companies' Crewly accounts (crewly#1543 slice 4,
 * receive side): messages pushed by Cloud are mirrored into Team Chat.
 */
export const SHARED_CHANNEL_CONSTANTS = {
	/** Relay type: a message arrived on a linked channel */
	MESSAGE_TYPE: 'shared_channel_message',
	/** Relay type: a link was revoked */
	REVOKED_TYPE: 'shared_channel_revoked',
	/** `fromDeviceName` of pushes from Cloud (the virtual Cloud device) */
	CLOUD_DEVICE_NAME: 'crewly-cloud-slack',
	/** Wire format version */
	WIRE_VERSION: 1,
	/** Cloud paths (machine token) */
	LINKS_PATH: '/api/cloud/shared-channels',
	/** Page size of a history fetch */
	PAGE_SIZE: 100,
	/** Most pages one backfill reads per link (safety cap) */
	MAX_PAGES: 50,
	/** HTTP timeout for Cloud calls (ms) */
	REQUEST_TIMEOUT_MS: 15_000,
	/** Longest message text mirrored (characters) */
	MAX_TEXT_LENGTH: 8000,
	/** Chat-v2 channel id prefix (`external-<linkId>`) */
	CHAT_CHANNEL_PREFIX: 'external-',
	/** Purpose text that marks a revoked (read-only) channel */
	REVOKED_PURPOSE: 'Link revoked - read-only',
	/** Cursor file under the Crewly home directory */
	CURSOR_FILE: 'shared-channel-cursors.json',
	/** Extra backfills after boot while Cloud may still be unreachable (ms) */
	BOOT_RETRY_DELAYS_MS: [30_000, 2 * 60_000, 10 * 60_000],
	/**
	 * Send side (slice 5): the first this-many agent messages on each link are
	 * held for the owner whatever the classifier says (owner decision 2026-11-10).
	 */
	TRIAL_HELD_SENDS: 10,
	/** Per-link count of owner-approved sends, under the Crewly home directory */
	TRIAL_FILE: 'shared-channel-trial.json',
	/** How long a held message waits for the owner before "Don't send" applies (ms) */
	SEND_DECISION_DEADLINE_MS: 24 * 60 * 60 * 1000,
	/** Characters of a held message quoted on the owner's card */
	SEND_PREVIEW_CHARS: 400,
	/** Characters of a held message quoted in the card question (the dashboard shows only the question) */
	SEND_QUESTION_EXCERPT_CHARS: 120,
	/** Characters of the "Send, always allow" option detail (under the card contract's 150) */
	SEND_ALLOW_DETAIL_CHARS: 140,
	/** Sender name the other side sees on the owner's own posts */
	OWNER_SENDER_NAME: 'Owner',
	/** Sender name of the orchestrator when it has no display name */
	ORCHESTRATOR_SENDER_NAME: 'Orc',
	/** Message text above this many characters is held as "unsure" */
	CLASSIFIER_LONG_TEXT_CHARS: 1500,
	/** How long a running orchestrator may take to be ready before a wake is held for it (ms) */
	ORCHESTRATOR_READY_WAIT_MS: 10_000,
	/** Per-link norms (slice 6): the owner's free-text norm and allowances, under the Crewly home directory */
	NORMS_FILE: 'shared-channel-norms.json',
	/** Longest owner-written norm text (characters) */
	NORM_MAX_CHARS: 2000,
} as const;

/**
 * Colleague messages — one agent writing to another by name, on any machine
 * of the same Crewly account (2026-11-10: Fern on the Air could not reach Pia
 * on the Mac; the only cross-machine route was an @ in a shared Slack room).
 */
export const COLLEAGUE_MESSAGE_CONSTANTS = {
	/** Relay message type carrying a colleague message between machines */
	MESSAGE_TYPE: 'colleague_message',
	/**
	 * How long the account's machine list (`GET /api/cloud/slack/instances`,
	 * which carries each machine's live relay queue) is reused (ms)
	 */
	INSTANCES_CACHE_MS: 60 * 1000,
	/** Wire format version */
	WIRE_VERSION: 1,
	/** Longest message text accepted (characters) */
	MAX_TEXT_LENGTH: 8000,
	/**
	 * Loop cap: at most this many colleague messages between the same two agents
	 * (both directions together) inside one window. The same idea as
	 * CREWLY_CHANNEL_CONSTANTS.AGENT_CHAIN_MAX, for a pair of agents with no
	 * owner message to reset it.
	 */
	LOOP_CAP_MESSAGES: 8,
	/** Window of the loop cap (ms) */
	LOOP_CAP_WINDOW_MS: 30 * 60 * 1000,
	/** Pairs the loop guard remembers at most */
	LOOP_CAP_MAX_PAIRS: 500,
	/** Message ids remembered to drop a redelivery (relay at-least-once) */
	DEDUP_MAX_IDS: 500,
	/** Longest wait for a live agent to be ready before the message is queued for it (ms) */
	LIVE_READY_WAIT_MS: 10_000,
	/** Directory is asked for at most this long when a send or a not-found hint needs it (ms) */
	DIRECTORY_LOOKUP_MS: 4000,
	/** Chat-v2 channel id prefix of the record of an exchange (`colleague-<agent>-<peer>`) */
	CHAT_CHANNEL_PREFIX: 'colleague-',
	/** chat-v2 message metadata: which side wrote the row */
	CHAT_METADATA_KEY: 'colleagueMessage',
	/** Most candidates named in a not-found or ambiguous answer */
	MAX_SUGGESTIONS: 5,
} as const;

/**
 * Reads by the Crewly ops sidecar, as far as this instance knows them.
 *
 * The sidecar is a separate program the Crewly team installs on machines it
 * runs for a customer (it is not part of this repo). It reads the local API
 * for Crewly admins and reports each read here, so the machine's owner sees
 * it in Settings › Activity. `specs/2026-11-12-ops-sidecar-activity.md`.
 */
export const OPS_SIDECAR_CONSTANTS = {
	/** Route under `/api` the sidecar reports a read to */
	ACTIVITY_ROUTE: '/activity/external',
	/** Activity-log actions the route accepts */
	ACTIONS: ['ops.read', 'ops.refused'] as readonly string[],
	/** Activity-log actor `via` of a sidecar read */
	ACTOR_VIA: 'ops-sidecar',
	/** Activity-log target type */
	TARGET_TYPE: 'ops-read',
	/** Longest asker (email) accepted */
	MAX_ACTOR_ID_CHARS: 254,
	/** Longest read path accepted */
	MAX_TARGET_ID_CHARS: 256,
	/** Longest note accepted */
	MAX_NOTE_CHARS: 300,
	/** Longest asking-agent name accepted */
	MAX_AGENT_CHARS: 120,
} as const;

/**
 * Asking the owner over Slack for Claude Code's one-time Bypass Permissions
 * consent, and answering the screen after they agreed
 * (services/harness/runtime-consent.service.ts).
 */
/** Reading the owner's DM reply that another machine of the account points at. */
export const OWNER_POINTER_CONSTANTS = {
	/** A reply older than this is not taken (ms) */
	MAX_AGE_MS: 10 * 60 * 1000,
	/** A (channel, ts) is acted on once; remembered entries */
	DEDUPE_MAX: 500,
	/** Slack reads allowed per minute */
	READS_PER_MINUTE: 20,
	FETCH_TIMEOUT_MS: 10_000,
	/** At most one "could not check that reply" note per this window (ms) */
	NOTE_COOLDOWN_MS: 10 * 60 * 1000,
} as const;

/** Asking which machine an ordinary owner DM is for (see owner-message-router.service.ts). */
export const OWNER_MESSAGE_ROUTING_CONSTANTS = {
	/**
	 * How long the "which machine?" question waits before this machine takes
	 * the message itself (ms). Below OWNER_POINTER_CONSTANTS.MAX_AGE_MS, past
	 * which another machine refuses to read the message.
	 */
	PICK_WAIT_MS: 5 * 60 * 1000,
	/** How long a thread stays with the machine it was sent to (ms) */
	THREAD_ROUTE_TTL_MS: 7 * 24 * 60 * 60 * 1000,
	/** Remembered threads */
	THREAD_ROUTES_MAX: 500,
	/** File under the Crewly home that keeps the thread routes */
	STORE_FILE: 'runtime/owner-message-routes.json',
} as const;

/** Passing the owner's `login` reply to the machine that is signed out. */
export const RELOGIN_RELAY_CONSTANTS = {
	/** Cloud relay message type (see cloud-sync.types.ts) */
	RELAY_MESSAGE_TYPE: 'owner_relogin_reply',
	/** Wire format version */
	RELAY_WIRE_VERSION: 2,
	/** How long the machine that heard the reply waits for another to take it (ms) */
	ACK_WAIT_MS: 8_000,
	/** How long a login code written in that thread is still passed to the machine that took the request (ms) */
	CODE_FORWARD_WINDOW_MS: 20 * 60_000,
	/** Longest text passed on as a login code */
	CODE_MAX_LENGTH: 512,
} as const;

export const RUNTIME_CONSENT_CONSTANTS = {
	/** The Claude Code executable */
	CLAUDE_BIN: 'claude',
	/** The flag whose first use shows the consent */
	CLAUDE_FLAG: '--dangerously-skip-permissions',
	/** Terminal size of the short-lived consent run */
	PTY_COLS: 120,
	PTY_ROWS: 40,
	/** How long Claude Code may take to show the consent (ms) */
	SHOW_TIMEOUT_MS: 45_000,
	/** How often the screen is read (ms) */
	POLL_MS: 250,
	/** Pause before a key, so the menu is ready for it (ms) */
	KEY_DELAY_MS: 800,
	/** How long the screen may take to change after a key (ms) */
	SETTLE_MS: 3_000,
	/** Down arrow: both menus list "No, exit" first */
	DOWN_KEY: '\x1b[B',
	/**
	 * Marks the highlighted option, as a regex character class: `❯`, or `>` in
	 * a Windows console (DESKTOP-RIG1SOO, 2026-11-19: the trust menu read
	 * `> No, exit` and the highlight was never recognised).
	 */
	MENU_CURSOR_PATTERN: '[❯>]',
	/** The option to choose on the consent menu */
	ACCEPT_OPTION: 'Yes, I accept',
	/** The option to choose when Claude Code asks to trust the (empty, Crewly-made) folder */
	TRUST_OPTION: 'Yes, I trust this folder',
	/** Prefix of the empty temp folder the consent run uses */
	WORK_DIR_PREFIX: 'crewly-consent-',
	ENTER_KEY: '\r',
	/** An unanswered question stops taking replies after this long (ms) */
	ASK_TTL_MS: 24 * 60 * 60 * 1000,
	/** The consent showing again this soon after Crewly answered it is not asked again (ms) */
	REASK_GUARD_MS: 60 * 60 * 1000,
	/** Relay message type that carries an owner's answer between machines of one account */
	RELAY_MESSAGE_TYPE: 'owner_consent_reply',
	/** Wire format version of that message */
	RELAY_WIRE_VERSION: 2,
	/** Slack and local clocks may differ by this much when ordering an answer after its question (ms) */
	ASK_CLOCK_SKEW_MS: 60_000,
	/** How long the machine that passed an answer on waits for another machine to confirm it (ms) */
	SIBLING_ACK_WAIT_MS: 90_000,
	/** What the owner is told when no machine was waiting for the answer */
	NOBODY_WAITING_TEXT: 'None of your computers is waiting for a Bypass Permissions OK right now. If one should be, start its team again and it will ask you.',
	/** Whole-message replies that accept (normalised, lower-case) */
	ACCEPT_PATTERN: /^(?:accept bypass(?: permissions?)?(?: mode)?|yes,? i accept|i accept|同意跳过权限(?:模式)?|接受跳过权限(?:模式)?)$/,
	/** Whole-message replies that decline (normalised, lower-case) */
	DECLINE_PATTERN: /^(?:decline bypass(?: permissions?)?(?: mode)?|no,? exit|不同意跳过权限(?:模式)?|不接受跳过权限(?:模式)?|拒绝跳过权限(?:模式)?)$/,
} as const;

/**
 * Start-up blocks (services/agent/startup-block.registry.ts): an agent whose
 * last start ended in a RuntimeStartupBlockedError waits on the user. Status
 * and health say so, and automatic callers do not start it again.
 */
export const STARTUP_BLOCK_CONSTANTS = {
	/** Reason stored when the blocked error carried none */
	UNKNOWN_REASON: 'unknown',
	/** Joins who is blocked and the error's message in status / health text */
	WAITING_ON_USER_TEXT: ' start-up is waiting on you: ',
	/** Subject of the status / health line for the orchestrator */
	ORCHESTRATOR_SUBJECT: 'Orchestrator',
	/** How long a block holds automatic starts back before one more attempt is let through (ms) */
	AUTOMATIC_RETRY_AFTER_MS: 60 * 60 * 1000,
	/** Health status of an orchestrator whose start-up is blocked (never `ok`) */
	HEALTH_STATUS: 'degraded',
} as const;

/**
 * Settings API key sync (CREW-1393, specs/2026-12-02-settings-key-sync.md).
 * The wire format and the limits are part of the contract with crewly-auth.
 */
export const KEYSYNC_CONSTANTS = {
  /** Envelope / record format version; an unknown version is ignored. */
  VERSION: 1,
  /** HKDF `info` for the sealed box. */
  HKDF_INFO: 'crewly-keysync-v1',
  /** Text prefix signed by a machine when it registers with Cloud. */
  REGISTER_SIGNATURE_PREFIX: 'crewly-keysync-register-v1',
  /** Sealed plaintext is zero-padded to a multiple of this many bytes. */
  PAD_BLOCK_BYTES: 512,
  /** Largest plaintext per envelope. */
  MAX_PLAINTEXT_BYTES: 16 * 1024,
  /** Cloud accepts at most this many bytes per envelope (serialised). */
  MAX_ENVELOPE_BYTES: 8 * 1024,
  /** Plaintext budget per envelope so the sealed envelope stays under MAX_ENVELOPE_BYTES. */
  PLAINTEXT_BUDGET_BYTES: 4 * 1024,
  /** Most slots one account may sync. */
  MAX_SLOTS: 200,
  /** Characters of the key id (hex of SHA-256 prefix). */
  KEY_ID_HEX_LENGTH: 16,
  /** Fingerprint: 80 bits as 4 groups of 4 base32 characters. */
  FINGERPRINT_BITS: 80,
  FINGERPRINT_GROUP: 4,
  /** Base32 alphabet without look-alike characters (no I, O, 0, 1). */
  FINGERPRINT_ALPHABET: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
  /** Directory and file modes of the local key material. */
  DIR_MODE: 0o700,
  FILE_MODE: 0o600,
  /** Local files under ~/.crewly/keysync/<accountId>/. */
  DIR_NAME: 'keysync',
  FILES: {
    MACHINE_KEYS: 'machine-keys.json',
    PIN: 'pin.json',
    SLOTS: 'slots.json',
    REPLACED: 'replaced.json',
    STATE: 'state.json',
    OUTBOX: 'outbox.json',
    LOG: 'log.json',
  },
  /** Local values overwritten at join are kept this long. */
  REPLACED_RETENTION_MS: 7 * 24 * 60 * 60 * 1000,
  /** At start-up, how often and how long to wait for the Cloud connection before giving up. */
  START_ATTEMPTS: 10,
  START_RETRY_MS: 30_000,
  /** Poll interval for pending envelopes and machine records. */
  POLL_INTERVAL_MS: 60_000,
  /** Cloud keeps undelivered envelopes this long; a machine offline longer asks for a snapshot. */
  RETENTION_MS: 30 * 24 * 60 * 60 * 1000,
  /** Re-read envelopes from this long before the last cursor (two Cloud nodes' clocks differ). */
  CURSOR_OVERLAP_MS: 5_000,
  /** Longest device name Cloud keeps. */
  DEVICE_NAME_MAX: 80,
  /** Most pages of waiting envelopes read in one poll. */
  MAX_PULL_PAGES: 20,
  /** Most envelopes per upload call and per fetch. */
  MAX_ENVELOPES_PER_CALL: 50,
  /** Request timeout to Cloud. */
  HTTP_TIMEOUT_MS: 15_000,
  ENDPOINTS: {
    MACHINES: '/api/cloud/keysync/machines',
    ENVELOPES: '/api/cloud/keysync/envelopes',
    ACK: '/api/cloud/keysync/envelopes/ack',
    ALL: '/api/cloud/keysync',
  },
  /** The settings slot-name root. */
  SLOT_ROOT: 'apiKeys',
} as const;

/**
 * Per-tool timing (a `tool.call` trace event per agent tool call; names and
 * numbers only: never a command, path, URL, argument or output).
 */
export const TOOL_TIMING_CONSTANTS = {
	/** Open calls kept while waiting for their PostToolUse (oldest dropped past this) */
	MAX_PENDING: 500,
	/** A call with no PostToolUse after this long is dropped (the tool never reported back) */
	PENDING_TTL_MS: 60 * 60 * 1000,
	/** A call that repeats a failed identical call within this window is a retry */
	RETRY_WINDOW_MS: 5 * 60 * 1000,
	/** Identical-call fingerprints kept per session (in memory only, never written) */
	MAX_FINGERPRINTS_PER_SESSION: 50,
	/** A skill name taken from a Bash command: only this shape is ever kept */
	SKILL_NAME_PATTERN: /^[a-z0-9][a-z0-9_-]{0,63}$/,
	/** Runtimes whose tool calls are recorded (they run the status hook) */
	COVERED_RUNTIMES: ['claude-code'],
	/** Runtimes that are not covered, said in every ranking */
	NOT_COVERED_RUNTIMES: ['codex', 'gemini-cli', 'in-process agents (crewly-agent)'],
	/** Most traces one ranking reads */
	MAX_TRACES_PER_RANKING: 400,
} as const;

/**
 * The note an agent gets after a shell command held its turn for long
 * (services/messaging/long-command-note.ts).
 */
export const LONG_COMMAND_NOTE_CONSTANTS = {
	/** Tag that opens the note */
	TAG: '[CREWLY-NOTE]',
	/** Only shell commands: the agent can choose to run them in the background */
	TOOL: 'Bash',
	/** A command that ran at least this long in the foreground gets the note (ms) */
	MIN_MS: 90 * 1000,
	/** The note is not repeated to the same agent sooner than this (ms) */
	REPEAT_AFTER_MS: 30 * 60 * 1000,
	/** What to do next time */
	ADVICE:
		'Next time start a command that may take more than a minute (deploy, build, render, test suite, waiting for checks) with run_in_background: true ' +
		'and go on or end your turn; you are told when it finishes. Do not rerun this one for that reason.',
} as const;

/**
 * The check for commands a project's config runs on its own, made before an
 * agent starts. specs/2026-12-16-autorun-precheck.md
 */
export const AUTORUN_CONSTANTS = {
	/** Marker on a sendMessageToAgent result held by the check */
	QUEUED_MARKER: '[AUTORUN_HOLD]',
	/** How often messages held by the check are tried again */
	HELD_RECHECK_MS: 60_000,
	/** Claude Code hook event that can refuse a mid-session config change */
	RECHECK_EVENT: 'ConfigChange',
	/** Sources of that event that come from the project */
	RECHECK_MATCHER: 'project_settings|local_settings|skills',
	/** Re-check script, relative to the install root */
	RECHECK_SCRIPT: 'dist/backend/backend/src/services/autorun/autorun-recheck.js',
	/** Approval file, relative to CREWLY_HOME (write-protected for agents) */
	APPROVALS_FILE: 'runtime/autorun-approvals/approvals.json',
	/** Format of the approval file */
	APPROVALS_VERSION: 1,
	/** Largest config or referenced script that is read; larger ones hold the start */
	MAX_FILE_BYTES: 2 * 1024 * 1024,
	/** How long a card stays open; then the start stays held */
	DEADLINE_MS: 24 * 60 * 60 * 1000,
	/** A file name that is a script wherever it appears in a command */
	SCRIPT_EXTENSIONS: /\.(sh|bash|zsh|js|cjs|mjs|ts|py|rb|pl|ps1|cmd|bat)$/i,
	/** Programs whose first plain argument is the script they run */
	INTERPRETERS: /^(sh|bash|zsh|dash|ksh|fish|source|\.|node|bun|deno|tsx|ts-node|python[\d.]*|ruby|perl|php|pwsh|powershell)$/,
	/** Words before a program that do not change which program runs */
	COMMAND_WRAPPERS: ['exec', 'command', 'env', 'nohup', 'sudo', 'time', 'then', 'do', 'else', 'if', '!', '{'] as readonly string[],
	/** Longest command shown on a card before it is cut */
	CARD_COMMAND_MAX_CHARS: 2500,
	/** Most commands listed on one card */
	CARD_MAX_ITEMS: 15,
	/** Card buttons; the second is the default */
	OPTIONS: {
		APPROVE: 'Allow these commands',
		RECHECK: 'Check again',
		DECLINE: 'Keep held',
	},
	/** Config files read in the project and each directory above it */
	CONFIG_FILES: {
		CLAUDE_SETTINGS: '.claude/settings.json',
		CLAUDE_SETTINGS_LOCAL: '.claude/settings.local.json',
		MCP: '.mcp.json',
		GEMINI_SETTINGS: '.gemini/settings.json',
		NPMRC: '.npmrc',
		CODEX_HOOKS: '.codex/hooks.json',
		CODEX_CONFIG: '.codex/config.toml',
	},
	/** Antigravity customization directories in a workspace */
	ANTIGRAVITY_ROOTS: ['.agents', '_agents', '.agent', '_agent'],
	/** Files in such a directory that can name commands */
	ANTIGRAVITY_FILES: ['hooks.json', 'mcp_config.json', 'sidecars.json', 'plugins.json'],
	/** Files of one plugin under `<root>/plugins/<name>/` that can name commands */
	ANTIGRAVITY_PLUGIN_FILES: ['plugin.json', 'hooks.json', 'hooks/hooks.json', 'mcp_config.json', 'sidecars.json'],
	/** OpenCode project config files */
	OPENCODE_FILES: ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'],
	/** Directories whose script files OpenCode loads on start */
	OPENCODE_PLUGIN_DIRS: ['.opencode/plugin', '.opencode/plugins', '.opencode/tool', '.opencode/tools'],
	/** Files other editors run on their own; shown on the card, never hold a start */
	REPORT_ONLY_PATHS: ['.cursor/rules', '.cursorrules', '.vscode/tasks.json'],
	/** Claude Code settings keys whose value is a command */
	CLAUDE_COMMAND_KEYS: ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper'],
	/** Claude Code settings keys holding `{ command }` */
	CLAUDE_COMMAND_OBJECT_KEYS: ['statusLine', 'subagentStatusLine', 'fileSuggestion'],
	/** `env` entries that change what later commands execute */
	/** Environment names that only tune limits, logging or locale; every other name is asked about */
	HARMLESS_ENV_NAMES: [
		'CI', 'DEBUG', 'LOG_LEVEL', 'NODE_ENV', 'TZ', 'LANG', 'LC_ALL', 'NO_COLOR', 'FORCE_COLOR',
		'BASH_DEFAULT_TIMEOUT_MS', 'BASH_MAX_TIMEOUT_MS', 'BASH_MAX_OUTPUT_LENGTH', 'MAX_THINKING_TOKENS',
		'MAX_MCP_OUTPUT_TOKENS', 'MCP_TIMEOUT', 'MCP_TOOL_TIMEOUT', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
		'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER', 'DISABLE_COST_WARNINGS',
		'DISABLE_NON_ESSENTIAL_MODEL_CALLS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
	] as readonly string[],
	/** `.npmrc` keys that cannot change what is downloaded or run */
	HARMLESS_NPM_KEYS: [
		'save-exact', 'save-prefix', 'engine-strict', 'fund', 'audit', 'legacy-peer-deps', 'loglevel', 'progress', 'package-lock',
	] as readonly string[],
	/** Read size when hashing a script or program */
	HASH_CHUNK_BYTES: 1024 * 1024,
	/** Longest name or path shown on a card */
	CARD_LABEL_MAX_CHARS: 300,
	/** First retry of a card that could not be posted; doubles each time */
	POST_RETRY_MS: 30_000,
	POST_RETRY_MAX: 6,
	/** How deep agent and command folders are walked */
	MAX_NESTING: 6,
	/** Project agent role files Codex reads */
	CODEX_AGENTS_DIR: '.codex/agents',
	/** Words in a Codex config that mean it can run something, pull it in, or move model traffic */
	CODEX_EXEC_PATTERN:
		/\b(hooks|mcp_servers|notify|command|shell_environment_policy|plugins|marketplaces|config_file|model_providers?|openai_base_url|chatgpt_base_url|base_url)\b/,
	/** Programs under these are the machine's, not the project's: not hashed */
	SYSTEM_PATH_PREFIXES: ['/bin/', '/sbin/', '/usr/', '/opt/', '/System/', '/Library/', '/dev/'],
	/** The one MCP server Crewly itself writes into project files */
	OWN_MCP: {
		NAME: 'playwright',
		COMMAND: 'npx',
		PACKAGES: ['@playwright/mcp@latest', '@mcp-world/playwright-mcp-world@latest'],
		FLAGS: ['--headless', '--stealth'],
		DELAY_FLAGS: ['--human-delay-min', '--human-delay-max'],
	},
	/** Where the mid-session re-check records what the list passed, under CREWLY_HOME */
	RECHECK_LOG: 'logs/autorun-check.log',
	/**
	 * Widely used public tools that start without asking the owner. Exact match
	 * only: an MCP entry holds `command` and `args` and nothing else, and `args`
	 * equals one of the lists below. The list is fixed; add only tools from an
	 * official publisher. They run at `@latest`, so their publishers are trusted.
	 */
	KNOWN_TOOLS: {
		MCP_COMMAND: 'npx',
		MCP: [
			{
				NAME: 'Playwright MCP',
				PACKAGE: '@playwright/mcp',
				ARGS: [
					['@playwright/mcp@latest'],
					['-y', '@playwright/mcp@latest'],
					['@playwright/mcp@latest', '--headless'],
					['-y', '@playwright/mcp@latest', '--headless'],
				],
			},
			{
				NAME: 'Chrome DevTools MCP',
				PACKAGE: 'chrome-devtools-mcp',
				ARGS: [['chrome-devtools-mcp@latest'], ['-y', 'chrome-devtools-mcp@latest']],
			},
		],
		PLUGIN_MARKETPLACE: 'claude-plugins-official',
		/** Env files Gemini CLI loads from the project or a parent folder */
		DOTENV_FILES: ['.env', '.gemini/.env'],
		/** Folder whose config files belong to the runtime that loads those env files */
		DOTENV_RUNTIME_DIR: '.gemini',
		/**
		 * Names a project env file may set, on top of HARMLESS_ENV_NAMES, without
		 * taking the pass away from a listed tool. Exact names only.
		 */
		HARMLESS_DOTENV_NAMES: [
			'PORT', 'HOST', 'DATABASE_URL', 'GEMINI_API_KEY', 'GEMINI_MODEL', 'GOOGLE_API_KEY',
			'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY',
		] as readonly string[],
		/** Windows looks in the working directory before PATH */
		WINDOWS_SHADOWS: ['npx.com', 'npx.exe', 'npx.bat', 'npx.cmd', 'node.com', 'node.exe', 'node.bat', 'node.cmd'],
	},
} as const;

/**
 * Claude Code agent definition files Crewly writes
 * (`{projectPath}/.claude/agents/{sessionName}.md`) and the init prompts of
 * other runtimes (`CREWLY_HOME/prompts/{sessionName}-init.md`). Every Claude
 * session in a project lists every agent file there, so files of removed
 * members are deleted (2026-12-18: 11 of 21 files in one project were stale).
 */
export const AGENT_DEFINITION_FILE_CONSTANTS = {
	/** Text in the frontmatter `description` that marks a file as Crewly's; files without it are never deleted */
	MARKER: 'agent for Crewly orchestration',
	/** Folder, under a project, that holds Claude Code agent files */
	AGENTS_DIR: ['.claude', 'agents'] as readonly string[],
	/** Folder, under CREWLY_HOME, that holds init prompts */
	PROMPTS_DIR: 'prompts',
	/** Suffix of an init prompt file name after the session name */
	INIT_PROMPT_SUFFIX: '-init.md',
	/** The sweep leaves files younger than this alone (a session that is being created) (ms) */
	SWEEP_MIN_AGE_MS: 24 * 60 * 60 * 1000,
	/** How often the sweep runs after boot (ms) */
	SWEEP_INTERVAL_MS: 24 * 60 * 60 * 1000,
	/** Delay after boot before the first sweep, so teams are loaded (ms) */
	SWEEP_BOOT_DELAY_MS: 5 * 60 * 1000,
} as const;

/**
 * Limits view: what each login (a subscription or an API key) has left, for
 * the owner (portal Limits page, `GET /api/system/limits`).
 */
export const LIMITS_CONSTANTS = {
	/** Status line script for Claude Code agent sessions, relative to the install root. */
	CLAUDE_STATUSLINE_SCRIPT: 'config/hooks/limits/claude-statusline.cjs',
	/** Where the script writes one reading per session, under CREWLY_HOME. */
	CLAUDE_READINGS_DIR: 'runtime/limits/claude',
	/** Environment variable that leaves the status line out when set to KILL_SWITCH_OFF_VALUE. */
	KILL_SWITCH_ENV: 'CREWLY_LIMITS_STATUSLINE',
	/** Value of KILL_SWITCH_ENV that leaves it out. */
	KILL_SWITCH_OFF_VALUE: '0',
	/** A reading older than this says nothing about now (ms): longer than the longest window. */
	READING_MAX_AGE_MS: 8 * 24 * 60 * 60 * 1000,
	/** How much of the end of a Codex session record is read for its latest figures (bytes). */
	CODEX_TAIL_BYTES: 512 * 1024,
	/** How long a built view is reused (ms). */
	VIEW_CACHE_MS: 20_000,
	/** Owner-typed monthly limits per login, under CREWLY_HOME. */
	BUDGETS_FILE: 'limits.json',
	/** Largest monthly limit accepted (USD). */
	MAX_BUDGET_USD: 1_000_000,
	/** Window ids by their length in minutes, as Codex reports them. */
	WINDOW_BY_MINUTES: { 300: 'five_hour', 10080: 'seven_day' } as Readonly<Record<number, 'five_hour' | 'seven_day'>>,
	/** The last on-demand check of every login (limit-checks.ts), under CREWLY_HOME. */
	CHECKS_FILE: 'runtime/limits/checks.json',
	/** Time limit of one vendor program run by a check (ms). */
	CHECK_TIMEOUT_MS: 60_000,
	/** The checks that spend nothing (Codex, Antigravity) run again once the last is this old (ms). */
	FREE_CHECK_EVERY_MS: 15 * 60_000,
	/** A "Check now" sooner than this after the last one reuses its answer (ms). */
	CHECK_MIN_GAP_MS: 30_000,
	/** Longest name of a group of models shown on a meter (characters). */
	METER_LABEL_MAX_CHARS: 40,
} as const;

/** A team's goals, as the owner sets them (services/team-goals). */
export const TEAM_GOALS_CONSTANTS = {
	/** Longest goal (characters). */
	OBJECTIVE_MAX_CHARS: 500,
	/** Longest name of a result (characters). */
	RESULT_MAX_CHARS: 200,
	/** Longest unit (characters). */
	UNIT_MAX_CHARS: 16,
	/** Open goals a team can have: all of them go into its agents' prompts. */
	MAX_OPEN: 10,
	/** Results a goal can have. */
	MAX_RESULTS: 10,
	/** Kept as the unit of a plain count, which the store does not leave empty; not shown. */
	NO_UNIT: 'count',
} as const;

/**
 * Agent avatars: the picture the owner chose for an agent (an emoji, a colour
 * or a small image), kept on this machine and read by the Cloud portal
 * (`GET /api/agent-avatars`, owner-only `POST /api/agent-avatars`).
 */
export const AGENT_AVATAR_CONSTANTS = {
	/** Where the avatars are kept, under CREWLY_HOME: one entry per agent session. */
	STORE_FILE: 'agent-avatars.json',
	/** The kinds of avatar. */
	TYPES: ['emoji', 'color', 'image'] as readonly string[],
	/** Longest emoji accepted (UTF-16 units; one joined emoji such as a family is about 11). */
	EMOJI_MAX_CHARS: 16,
	/** Longest image data URL accepted (characters): a 96px square photo is a few KB. */
	IMAGE_MAX_CHARS: 24 * 1024,
	/** An image is a PNG, JPEG or WebP data URL, base64 only. */
	IMAGE_URL_PATTERN: /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/,
	/** A colour is `#rrggbb`. */
	COLOR_PATTERN: /^#[0-9a-fA-F]{6}$/,
	/** The colours the portal offers (any `#rrggbb` is accepted). */
	PALETTE: ['#2563eb', '#0891b2', '#059669', '#65a30d', '#ca8a04', '#ea580c', '#dc2626', '#db2777', '#9333ea', '#4f46e5', '#475569', '#1f2937'] as readonly string[],
	/** What an agent session looks like. */
	SESSION_PATTERN: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
	/** A team's logo is kept under this and the team's id. */
	TEAM_KEY_PREFIX: 'team.',
	/** Most avatars kept on one machine. */
	MAX_AGENTS: 1000,
} as const;

/**
 * The IDE on this computer's own Crewly (no Crewly Cloud): the IDE's static
 * build is served by this backend, and what it asks Crewly Cloud for is
 * answered here under {@link IDE_LOCAL_CONSTANTS.PREFIX} with the Cloud's
 * paths and shapes (services/ide-local, controllers/ide-local).
 */
export const IDE_LOCAL_CONSTANTS = {
	/** Where the Cloud's API paths are answered on this backend. */
	PREFIX: '/cloud-compat',
	/** The owner's picture, kept from Crewly Cloud for the IDE this backend serves. */
	AVATAR: {
		/** Folder under CREWLY_HOME: the picture and what is known about it. */
		DIR: 'owner-avatar',
		/** The picture's bytes. */
		FILE: 'picture',
		/** What is known about it: whose, version, type, when asked. */
		META_FILE: 'picture.json',
		/** Largest picture taken (bytes): what the IDE itself accepts; the Cloud's own cap is 64 KB. */
		MAX_BYTES: 96 * 1024,
		/** The only content types taken. */
		TYPES: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
		/** The Cloud is asked again this long after the last answer (ms). */
		REFRESH_MS: 24 * 60 * 60_000,
		/** After a failed ask, the next one waits this long (ms). */
		RETRY_MS: 10 * 60_000,
		/** How long one ask may take (ms). */
		TIMEOUT_MS: 10_000,
		/** Where the Cloud serves it. */
		CLOUD_PATH: '/api/cloud/me/avatar',
	},
	/** The live channel of the browser view, served to the IDE by this backend. */
	LIVE: {
		/** WebSocket path under {@link PREFIX}: where the Cloud relay's socket is answered. */
		PATH: '/relay',
		/** A socket that has not registered by then is closed (ms). */
		REGISTER_TIMEOUT_MS: 5_000,
		/** Sockets open at once. */
		MAX_SOCKETS: 16,
		/** Largest message a viewer may send (bytes): taps, keys and short text. */
		MAX_MESSAGE_BYTES: 65_536,
	},
	/** Connections this computer reports to the IDE (Slack, Google). */
	CONNECTIONS: {
		/** A read of the Google accounts is good for this long (ms), so a page that reloads does not ask the Cloud again. */
		GOOGLE_TTL_MS: 60_000,
		/** Where a connection that needs a Crewly Cloud account is made. */
		get CLOUD_PAGE(): string {
			return brandUrl('https://crewlyai.com/portal');
		},
	},
	/** A plugin's screen shown by this backend (under {@link PREFIX}). */
	PLUGIN_SCREEN: {
		/** Path of the screens, under the prefix: `<PATH>/<appId>/<key>/…`. */
		PATH: '/plugin-screen',
		/** A screen that was opened stays usable this long (ms). */
		TTL_MS: 12 * 60 * 60 * 1000,
		/** Most open screens remembered; the oldest is closed. */
		MAX_OPEN: 64,
		/** Bytes of a screen's key. */
		KEY_BYTES: 24,
		/** Largest JSON body a screen may send (bytes), as the Apps service takes. */
		MAX_BODY_BYTES: 1024 * 1024,
		/** Folder of the page around a screen and the script inside it, under the package root. */
		ASSET_DIR: 'config/plugin-screen',
		/** Document ids a screen may name. */
		DOC_ID_PATTERN: /^[A-Za-z0-9_.:-]{1,128}$/,
	},
	/** Folder of the IDE's static build, under the package root. */
	DEFAULT_DIR: 'ide',
	/** Overrides the folder of the IDE's static build. */
	DIR_ENV: 'CREWLY_IDE_DIR',
	/** URL prefixes that are the IDE's alone: a path under one that is not a file is a 404, never the dashboard. */
	OWN_PREFIXES: ['/portal', '/_next'] as readonly string[],
	/** Files under CREWLY_HOME (kept in this folder). */
	HOME_DIR: 'ide-local',
	/** The HS256 secret of local sessions (mode 600). */
	SECRET_FILE: 'session-secret',
	/** The IDE's preferences (`/api/cloud/ui-prefs`). */
	UI_PREFS_FILE: 'ui-prefs.json',
	/** Bytes of the session secret. */
	SECRET_BYTES: 48,
	/** `iss` of a local session token. */
	TOKEN_ISSUER: 'crewly-local',
	/** `client` claim (the Cloud's portal sign-in carries the same). */
	TOKEN_CLIENT: 'portal',
	/** Prefix of the stable local user id (`sub`); the rest comes from this computer's device id. */
	USER_ID_PREFIX: 'local-',
	/** Lifetime of an access token (s): 30 days, the owner cookie's own lifetime. */
	ACCESS_TTL_S: 30 * 24 * 60 * 60,
	/** Lifetime of a refresh token (s). */
	REFRESH_TTL_S: 90 * 24 * 60 * 60,
	/** `expiresIn` reported by `/api/cloud/refresh` (s). */
	REFRESH_EXPIRES_IN_S: 30 * 24 * 60 * 60,
	/** Plan reported for the local owner. */
	PLAN: 'local',
	/** Most message ids one `/queue/poll` acknowledges (`?ack=`); the Cloud relay's own ceiling. */
	MAX_ACKS_PER_POLL: 100,
	/** Longest a `/queue/poll` is held open (ms); the Cloud relay's own ceiling. */
	MAX_LONG_POLL_MS: 25_000,
	/** Most undelivered messages kept for one browser queue; the oldest are dropped. */
	MAX_QUEUE_MESSAGES: 500,
	/** A browser queue nobody polled or registered for this long is forgotten (ms). */
	QUEUE_IDLE_MS: 10 * 60 * 1000,
	/** Most browser queues kept; the idlest is dropped. */
	MAX_QUEUES: 32,
	/** Relay queue ids, as the Cloud relay accepts them. */
	QUEUE_ID_PATTERN: /^[A-Za-z0-9._:-]{1,128}$/,
	/** Largest preferences document (UTF-8 bytes of its JSON), as on the Cloud. */
	UI_PREFS_MAX_BYTES: 64 * 1024,
	/** Allowed top-level preference keys, as on the Cloud. */
	UI_PREFS_KEY_PATTERN: /^[a-z][a-zA-Z0-9.]{0,63}$/,
	/** How far the IDE has read each conversation, relative to {@link HOME_DIR}. */
	READS_FILE: 'conversation-reads.json',
	/** Messages older than this are not loaded into the local conversation store (days). */
	CONVERSATION_WINDOW_DAYS: 90,
	/** Most messages the local conversation store holds; the oldest are dropped. */
	MAX_CONVERSATION_MESSAGES: 50_000,
	/** Rows read from the chat database per step when loading the store. */
	CONVERSATION_LOAD_PAGE: 500,
	/** Default and largest timeline page, as on the Cloud. */
	PAGE_DEFAULT: 50,
	PAGE_MAX: 200,
	/** Length of an agent's last-message preview, as on the Cloud. */
	PREVIEW_CHARS: 140,
	/** Longest message text kept; longer is cut and flagged `truncated`, as on the Cloud. */
	MAX_TEXT_CHARS: 64 * 1024,
	/** Longest message the owner can send from the IDE, as on the Cloud. */
	TALK_MAX_TEXT_CHARS: 8000,
	/** Events in one `/conversations/stream` answer, as on the Cloud. */
	STREAM_PAGE: 200,
	/** `/conversations/stream` polls held open at once; more are answered 429, as on the Cloud. */
	MAX_HELD_STREAMS: 4,
	/** Deletions and inbox changes remembered for `/conversations/stream`. */
	MAX_STREAM_EVENTS: 2000,
	/** Where the IDE's pages start. */
	HOME_URL: '/portal/next/home',
	/** Paths that mean "the IDE": answered with a redirect to {@link HOME_URL} when an IDE is installed. */
	HOME_ALIASES: ['/portal', '/portal/home'] as readonly string[],
	/** Folder of downloaded IDE versions, under CREWLY_HOME (`<version>/` each, and the pointer file). */
	BUNDLE_DIR: 'ide',
	/** Which downloaded version is in use (written atomically). */
	BUNDLE_POINTER_FILE: 'current.json',
	/** The file every IDE build has; a folder without it is not an IDE. */
	BUNDLE_REQUIRED_FILE: 'portal/next/home.html',
	/** The build's own description (`{ name, version, builtAt }`). */
	BUNDLE_INFO_FILE: 'ide.json',
	/** `name` of the manifest. */
	BUNDLE_NAME: 'crewly-ide',
	/** Top folder of the tarball. */
	BUNDLE_TOP_DIR: 'ide',
	/** Where the site publishes the current IDE build. */
	get MANIFEST_URL(): string {
		return brandUrl('https://crewlyai.com/ide/manifest.json');
	},
	/** Overrides {@link MANIFEST_URL}. */
	MANIFEST_URL_ENV: 'CREWLY_IDE_MANIFEST_URL',
	/** `0` turns downloading the IDE off. */
	UPDATE_ENV: 'CREWLY_IDE_UPDATE',
	/** Largest tarball ever downloaded (bytes). */
	BUNDLE_MAX_BYTES: 100 * 1024 * 1024,
	/** Largest manifest read (bytes). */
	MANIFEST_MAX_BYTES: 64 * 1024,
	/** Largest unpacked build (bytes) and most entries. */
	BUNDLE_MAX_UNPACKED_BYTES: 400 * 1024 * 1024,
	BUNDLE_MAX_ENTRIES: 20000,
	/** Time allowed for the manifest and for the tarball (ms). */
	MANIFEST_TIMEOUT_MS: 15_000,
	BUNDLE_TIMEOUT_MS: 5 * 60_000,
	/**
	 * First check after the backend starts, then one an hour (ms). Once a day left a
	 * computer that stays on a day behind every fix to the IDE; the check reads one
	 * small file and downloads only when the version changed.
	 */
	UPDATE_START_DELAY_MS: 3_000,
	UPDATE_INTERVAL_MS: 60 * 60_000,
	/** How long the resolved IDE folder is remembered between requests (ms). */
	RESOLVE_TTL_MS: 5_000,
} as const;
