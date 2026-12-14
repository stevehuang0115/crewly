/**
 * Browser scripts: fixed page scripts the owner approved once, which Crewly
 * then runs on a schedule in a tab of its own, through Crewly in Chrome, with
 * no agent involved (specs/2026-12-14-browser-scripts.md).
 *
 * @module services/browser-scripts/browser-script.types
 */

/** When a script runs, in the local time of the machine Crewly runs on. */
export interface BrowserScriptSchedule {
	/** Times of day, `HH:MM` (24 h) */
	times: string[];
	/** Days of the month (1-31); absent or empty means every day */
	daysOfMonth?: number[];
	/** Days of the week (0 = Sunday); absent or empty means every day */
	daysOfWeek?: number[];
}

/** One rule the result must pass before it is handed to anyone. */
export interface BrowserScriptCheck {
	/** Dot path into the result (`tables`, `spot.chinaEb2`); empty means the result itself */
	path: string;
	/**
	 * - `present`: not null / undefined
	 * - `nonEmpty`: a non-empty string, array or object
	 * - `length`: an array or string of exactly `value` items
	 * - `minLength`: at least `value` items
	 * - `equals`: strictly equal to `value`
	 */
	rule: 'present' | 'nonEmpty' | 'length' | 'minLength' | 'equals';
	value?: number | string | boolean;
}

/** Who gets a result. */
export type BrowserScriptDelivery =
	/** The owner, as a message */
	| { kind: 'owner' }
	/** An agent, woken only when there is a result */
	| { kind: 'agent'; session: string };

/** What the page must show before the script runs. */
export interface BrowserScriptWaitFor {
	/** CSS selector that must match */
	selector?: string;
	/** Text the page body must contain */
	text?: string;
	/** How long to wait (ms) */
	timeoutMs?: number;
}

/**
 * Everything the owner approves. Any change to any field here is a new
 * version that needs approving again (see `scriptHash`).
 */
export interface BrowserScriptDefinition {
	name: string;
	/** Plain words: what it opens, what it reads, who gets the result */
	description: string;
	/**
	 * Body of an async function `(ctx, log)`. `ctx` is `{ step, prev, state, url }`.
	 * It returns `{ result?, summary?, nothingNew?, next?, state? }`:
	 * `next` asks the runner to open another allowed URL and call the script
	 * again with `ctx.step + 1` and `ctx.prev` set to this return value;
	 * `state` is kept and given back on the next run.
	 */
	code: string;
	/** First URL opened */
	startUrl: string;
	/** Where it may be: `host/path-prefix` entries, e.g. `travel.state.gov/content/travel/en/legal/visa-law0/` */
	allowedUrls: string[];
	waitFor?: BrowserScriptWaitFor;
	checks: BrowserScriptCheck[];
	/** Absent: only run by hand */
	schedule?: BrowserScriptSchedule;
	deliverTo: BrowserScriptDelivery;
	/** Most runs in one local day, scheduled and manual together */
	maxRunsPerDay: number;
	/** Longest one step of the script may take (ms) */
	timeoutMs: number;
	/** The Chrome to use (extension instance id); absent uses the only / default one */
	browser?: string;
}

/** Where a script is in its life. */
export type BrowserScriptStatus =
	/** Submitted or changed; will not run until the owner approves this exact version */
	| 'pending'
	| 'approved'
	/** Stopped by the owner or by Crewly after a failure; approval is kept */
	| 'paused'
	| 'rejected';

/** A script in the library. */
export interface BrowserScriptRecord extends BrowserScriptDefinition {
	id: string;
	/** Counts every change to the definition */
	version: number;
	/** `scriptHash` of the definition */
	hash: string;
	status: BrowserScriptStatus;
	/** Why it is paused, for the owner */
	pausedReason?: string;
	/** Who submitted this version (`owner` or an agent session) */
	submittedBy: string;
	createdAt: string;
	updatedAt: string;
	/** IANA timezone of the machine when the schedule was set */
	timezone: string;
	/** What the script asked to keep between runs */
	state?: unknown;
	/** The schedule slot last handled (`YYYY-MM-DDTHH:MM`, local) */
	lastSlot?: string;
	/** Result checks failed this many runs in a row */
	checkFailures: number;
	/** Runs counted per local day */
	runsOn?: { date: string; count: number };
	lastRun?: BrowserScriptRunSummary;
}

/** The owner's approval of one exact version. Kept apart from the scripts. */
export interface BrowserScriptApproval {
	scriptId: string;
	hash: string;
	version: number;
	approvedAt: string;
	/** `dashboard`, `slack`, `portal` */
	via: string;
}

/** How a run ended. */
export type BrowserScriptOutcome =
	| 'success'
	/** Ran fine, nothing new to report */
	| 'nothing_new'
	| 'not_approved'
	| 'stopped'
	| 'daily_limit'
	| 'no_browser'
	| 'bot_check'
	| 'page_not_ready'
	/** The tab was somewhere the script is not allowed */
	| 'off_limits'
	| 'script_error'
	| 'timeout'
	| 'check_failed'
	| 'error';

/** One timed step of a run. */
export interface BrowserScriptStep {
	name: string;
	/** ms since the run started */
	at: number;
	ms: number;
	ok: boolean;
	detail?: string;
}

/** A line the script wrote with `log()`, or the page wrote to its console. */
export interface BrowserScriptLogLine {
	/** ms since the run started (script lines), or epoch ms (console) */
	t: number;
	source: 'script' | 'console';
	level?: string;
	text: string;
}

/** Where a script failed. */
export interface BrowserScriptError {
	name?: string;
	message: string;
	/** Line / column in the script as the owner sees it */
	line?: number;
	column?: number;
	/** The script line itself */
	source?: string;
	stack?: string;
}

/** The record of one run: enough to see what happened without re-running. */
export interface BrowserScriptRun {
	runId: string;
	scriptId: string;
	scriptName: string;
	version: number;
	hash: string;
	trigger: 'schedule' | 'manual';
	/** The schedule slot, for scheduled runs */
	slot?: string;
	startedAt: string;
	endedAt: string;
	timezone: string;
	durationMs: number;
	outcome: BrowserScriptOutcome;
	/** One sentence for the owner */
	message: string;
	browser?: string;
	tabId?: number;
	/** Every URL the tab was at, in order */
	urls: string[];
	steps: BrowserScriptStep[];
	logs: BrowserScriptLogLine[];
	error?: BrowserScriptError;
	/** Failed checks, in words */
	failedChecks?: string[];
	/** sha256 of the result JSON */
	resultHash?: string;
	/** File holding the result JSON */
	resultFile?: string;
	/** The script's own one-line summary */
	summary?: string;
	/** Screenshot of the tab at the moment it failed */
	screenshotFile?: string;
}

/** The part of a run shown in lists. */
export type BrowserScriptRunSummary = Pick<
	BrowserScriptRun,
	'runId' | 'startedAt' | 'outcome' | 'message' | 'trigger' | 'durationMs'
>;

/** Something in the code the owner should look at before approving. */
export interface BrowserScriptFlag {
	/** `network`, `cookie`, `click`, … */
	kind: string;
	/** What it means, in words */
	note: string;
	line: number;
	source: string;
}
