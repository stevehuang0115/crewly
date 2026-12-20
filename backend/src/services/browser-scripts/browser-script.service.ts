/**
 * Browser scripts: the library, the owner's approval, the schedule and what
 * happens after each run.
 *
 * The rules, all enforced here and in the runner rather than left to the
 * script or to an agent:
 *
 * - a script runs only while the owner's approval matches the fingerprint of
 *   its current definition; any change makes it wait for approval again;
 * - agents may submit and change scripts; only the owner approves, resumes,
 *   runs by hand, deletes, and lifts the stop-all switch;
 * - no agent takes part in a run. An agent hears of one only when the script
 *   is set to hand it the result, and only when there is a result;
 * - a run that fails is always reported to the owner; a run with nothing new
 *   is recorded and reported to no one;
 * - a script found outside its allowed sites is paused at once; one whose
 *   result fails its checks twice in a row is paused;
 * - times are the local time of this machine.
 *
 * @module services/browser-scripts/browser-script.service
 */

import { randomUUID } from 'crypto';
import { BROWSER_SCRIPT_CONSTANTS } from '../../constants.js';
import type { ComponentLogger } from '../core/logger.service.js';
import type { OwnerDecision } from '../../types/decision.types.js';
import { definitionOf, reviewFlags, scriptHash, urlAllowed, validateDefinition } from './browser-script-review.js';
import { runBrowserScript, type BrowserScriptRunnerDeps } from './browser-script-runner.js';
import { dueSlot, latestSlot, localDateKey, localTimezone, nextRunAt } from './browser-script-schedule.js';
import type { BrowserScriptStore } from './browser-script-store.js';
import type {
	BrowserScriptFlag,
	BrowserScriptRecord,
	BrowserScriptRun,
	BrowserScriptSchedule,
} from './browser-script.types.js';

/** Option keys of the approval card. */
const APPROVE_KEY = 'a';

/** A request that cannot be carried out, with the HTTP status to answer. */
export class BrowserScriptError extends Error {
	/**
	 * @param status - HTTP status
	 * @param code - Machine code
	 * @param message - What is wrong and what to do
	 */
	constructor(public readonly status: number, public readonly code: string, message: string) {
		super(message);
		this.name = 'BrowserScriptError';
	}
}

/** The slice of the decision service used here. */
export interface BrowserScriptDecisions {
	askSystem(input: {
		kind: 'browser_script';
		system: { key: string; defaultIsDecline?: boolean };
		title: string;
		question: string;
		body?: string[];
		options: unknown[];
		default: string;
		deadline: Date;
	}): Promise<unknown>;
	cancelWhere(filter: (d: OwnerDecision) => boolean, note?: string): Promise<number>;
}

/** Collaborators. */
export interface BrowserScriptServiceDeps {
	store: BrowserScriptStore;
	/** Send a command to Crewly in Chrome */
	send: BrowserScriptRunnerDeps['send'];
	/** Whether a Chrome is connected right now */
	browserReady: () => boolean;
	/** Message the owner; false when it could not be delivered */
	notifyOwner: (notice: { title: string; message: string; urgent: boolean }) => Promise<boolean>;
	/** Hand a line to an agent */
	tellAgent: (agentSession: string, text: string) => Promise<unknown>;
	/** The decision service, once it runs */
	decisions: () => BrowserScriptDecisions | null;
	now?: () => number;
	logger?: ComponentLogger;
}

/** A script as shown to the owner. */
export interface BrowserScriptView extends BrowserScriptRecord {
	/** The owner's approval covers this exact version */
	approved: boolean;
	/** Lines worth reading before approving */
	flags: BrowserScriptFlag[];
	/** The schedule in words, with the timezone */
	scheduleText: string;
	/** ISO time of the next scheduled run, when it is approved and scheduled */
	nextRunAt?: string;
	running: boolean;
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * A schedule in words.
 *
 * @param schedule - The schedule, if any
 * @param timezone - The machine's timezone name
 * @returns e.g. `09:00 and 21:00 on days 6-20 of the month (America/Los_Angeles)`
 */
export function describeSchedule(schedule: BrowserScriptSchedule | undefined, timezone: string): string {
	if (!schedule) return 'Only when you run it';
	const times = schedule.times.join(' and ');
	const parts: string[] = [];
	if (schedule.daysOfMonth?.length) {
		const d = schedule.daysOfMonth;
		const run = d.every((n, i) => i === 0 || n === d[i - 1] + 1);
		parts.push(`on day${d.length > 1 ? 's' : ''} ${run && d.length > 2 ? `${d[0]}-${d[d.length - 1]}` : d.join(', ')} of the month`);
	}
	if (schedule.daysOfWeek?.length) parts.push(`on ${schedule.daysOfWeek.map((n) => DAY_NAMES[n]).join(', ')}`);
	if (parts.length === 0) parts.push('every day');
	return `${times} ${parts.join(', ')} (${timezone} time)`;
}

const slug = (name: string): string =>
	name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'script';

/** The browser-script library and its scheduler. */
export class BrowserScriptService {
	private static instance: BrowserScriptService | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private readonly running = new Set<string>();
	private ticking = false;
	private stopRequested = false;
	private lastPruneDay = '';
	private readonly now: () => number;
	private readonly logger?: ComponentLogger;

	/**
	 * @param deps - Collaborators
	 */
	constructor(private readonly deps: BrowserScriptServiceDeps) {
		this.now = deps.now ?? Date.now;
		this.logger = deps.logger;
	}

	/** The running service, or null before start. */
	static getInstance(): BrowserScriptService | null {
		return BrowserScriptService.instance;
	}

	/**
	 * Set (or clear) the running service.
	 *
	 * @param service - The service
	 */
	static setInstance(service: BrowserScriptService | null): void {
		BrowserScriptService.instance = service;
	}

	/** Begin looking at the schedule. */
	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => void this.tick(), BROWSER_SCRIPT_CONSTANTS.TICK_MS);
		this.timer.unref?.();
		void this.closeLeftoverTabs();
	}

	/** Stop looking at the schedule. A run in progress is told to stop. */
	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.stopRequested = true;
	}

	// ── Reading ──────────────────────────────────────────────────────────────

	private async view(script: BrowserScriptRecord, approvedHashes?: Map<string, string>): Promise<BrowserScriptView> {
		const hashes = approvedHashes ?? new Map((await this.deps.store.approvals()).map((a) => [a.scriptId, a.hash]));
		const approved = hashes.get(script.id) === scriptHash(script);
		const next = approved && script.status === 'approved' && script.schedule ? nextRunAt(script.schedule, new Date(this.now())) : null;
		return {
			...script,
			approved,
			flags: reviewFlags(script.code),
			scheduleText: describeSchedule(script.schedule, script.timezone),
			...(next ? { nextRunAt: next.toISOString() } : {}),
			running: this.running.has(script.id),
		};
	}

	/** Every script, with its approval and review notes, and the stop-all switch. */
	async list(): Promise<{ stopped: boolean; timezone: string; scripts: BrowserScriptView[] }> {
		const [scripts, approvals, state] = await Promise.all([this.deps.store.scripts(), this.deps.store.approvals(), this.deps.store.state()]);
		const hashes = new Map(approvals.map((a) => [a.scriptId, a.hash]));
		return {
			stopped: state.stopped,
			timezone: localTimezone(),
			scripts: await Promise.all(scripts.map((s) => this.view(s, hashes))),
		};
	}

	private async find(id: string): Promise<BrowserScriptRecord> {
		const script = (await this.deps.store.scripts()).find((s) => s.id === id);
		if (!script) throw new BrowserScriptError(404, 'not_found', `There is no browser script "${id}"`);
		return script;
	}

	/**
	 * One script.
	 *
	 * @param id - Script id
	 * @returns The script as shown to the owner
	 */
	async get(id: string): Promise<BrowserScriptView> {
		return this.view(await this.find(id));
	}

	/**
	 * A script's runs, newest first.
	 *
	 * @param id - Script id
	 * @param limit - Most runs to return
	 * @returns Run records
	 */
	async runs(id: string, limit?: number): Promise<BrowserScriptRun[]> {
		await this.find(id);
		return this.deps.store.runs(id, limit);
	}

	/**
	 * One run.
	 *
	 * @param id - Script id
	 * @param runId - Run id
	 * @returns The run record
	 */
	async run(id: string, runId: string): Promise<BrowserScriptRun> {
		await this.find(id);
		const run = await this.deps.store.run(id, runId);
		if (!run) throw new BrowserScriptError(404, 'not_found', `Script "${id}" has no run ${runId}`);
		return run;
	}

	// ── Changing ─────────────────────────────────────────────────────────────

	/**
	 * Add a script. It waits for the owner's approval.
	 *
	 * @param input - The definition as submitted
	 * @param by - `owner` or the agent session submitting it
	 * @returns The stored script
	 * @throws BrowserScriptInvalidError when the submission is not valid
	 */
	async submit(input: unknown, by: string): Promise<BrowserScriptView> {
		const def = validateDefinition(input);
		const at = new Date(this.now()).toISOString();
		const script = await this.deps.store.updateScripts((scripts) => {
			if (scripts.some((s) => s.name.toLowerCase() === def.name.toLowerCase())) {
				throw new BrowserScriptError(409, 'name_taken', `A browser script named "${def.name}" already exists; change that one instead`);
			}
			let id = slug(def.name);
			if (scripts.some((s) => s.id === id)) id = `${id.slice(0, 34)}-${randomUUID().slice(0, 5)}`;
			const record: BrowserScriptRecord = {
				...def, id, version: 1, hash: scriptHash(def), status: 'pending',
				submittedBy: by, createdAt: at, updatedAt: at, timezone: localTimezone(), checkFailures: 0,
			};
			return { scripts: [...scripts, record], value: record };
		});
		this.logger?.info('Browser script submitted', { scriptId: script.id, by });
		await this.askOwner(script);
		return this.view(script);
	}

	/**
	 * Change a script. Any change to what the owner approved takes the
	 * approval away until they approve the new version.
	 *
	 * @param id - Script id
	 * @param input - The whole new definition
	 * @param by - `owner` or the agent session changing it
	 * @returns The stored script
	 */
	async update(id: string, input: unknown, by: string): Promise<BrowserScriptView> {
		const def = validateDefinition(input);
		const at = new Date(this.now()).toISOString();
		const { script, changed } = await this.deps.store.updateScripts((scripts) => {
			const old = scripts.find((s) => s.id === id);
			if (!old) throw new BrowserScriptError(404, 'not_found', `There is no browser script "${id}"`);
			if (scripts.some((s) => s.id !== id && s.name.toLowerCase() === def.name.toLowerCase())) {
				throw new BrowserScriptError(409, 'name_taken', `Another browser script is already named "${def.name}"`);
			}
			const hash = scriptHash(def);
			if (hash === scriptHash(old)) return { scripts, value: { script: old, changed: false } };
			const kept = withoutPauseReason(old);
			const next: BrowserScriptRecord = {
				...kept, ...definitionOf(def),
				// Fields the new definition leaves out must not linger from the old one.
				waitFor: def.waitFor, schedule: def.schedule, browser: def.browser,
				version: old.version + 1, hash, status: 'pending', submittedBy: by, updatedAt: at,
				timezone: localTimezone(), checkFailures: 0,
			};
			return { scripts: scripts.map((s) => (s.id === id ? next : s)), value: { script: next, changed: true } };
		});
		if (changed) {
			await this.deps.store.revoke(id);
			await this.cancelCards(id, 'The script was changed; a new card asks about the new version.');
			this.logger?.info('Browser script changed; approval withdrawn', { scriptId: id, version: script.version, by });
			await this.askOwner(script);
		}
		return this.view(script);
	}

	private async patch(id: string, fn: (s: BrowserScriptRecord) => BrowserScriptRecord): Promise<BrowserScriptRecord> {
		return this.deps.store.updateScripts((scripts) => {
			const old = scripts.find((s) => s.id === id);
			if (!old) throw new BrowserScriptError(404, 'not_found', `There is no browser script "${id}"`);
			const next = { ...fn(old), updatedAt: new Date(this.now()).toISOString() };
			return { scripts: scripts.map((s) => (s.id === id ? next : s)), value: next };
		});
	}

	/**
	 * The owner approves one exact version.
	 *
	 * @param id - Script id
	 * @param hash - Fingerprint of the version the owner looked at
	 * @param via - Where they approved (`dashboard`, `slack`, `portal`)
	 * @returns The script
	 */
	async approve(id: string, hash: string, via: string): Promise<BrowserScriptView> {
		const script = await this.find(id);
		const current = scriptHash(script);
		if (hash !== current) {
			throw new BrowserScriptError(409, 'changed', 'The script changed after you opened it. Look at the current version and approve that.');
		}
		await this.deps.store.approve({ scriptId: id, hash: current, version: script.version, approvedAt: new Date(this.now()).toISOString(), via });
		const next = await this.patch(id, (s) => {
			const kept = withoutPauseReason(s);
			return {
				...kept, hash: current, status: 'approved', checkFailures: 0,
				// The first run is at the next scheduled time, not for a time already past.
				...(s.schedule ? { lastSlot: latestSlot(s.schedule, new Date(this.now()), BROWSER_SCRIPT_CONSTANTS.CATCH_UP_MS) ?? s.lastSlot } : {}),
			};
		});
		await this.cancelCards(id, 'Approved.', current);
		this.logger?.info('Browser script approved', { scriptId: id, version: script.version, via });
		return this.view(next);
	}

	/**
	 * The owner turns a version down. It stays in the library, not running.
	 *
	 * @param id - Script id
	 * @returns The script
	 */
	async reject(id: string): Promise<BrowserScriptView> {
		await this.deps.store.revoke(id);
		const next = await this.patch(id, (s) => ({ ...s, status: 'rejected' }));
		await this.cancelCards(id, 'Not approved.');
		return this.view(next);
	}

	/**
	 * Stop a script from running. Its approval is kept.
	 *
	 * @param id - Script id
	 * @param reason - Why, for the owner
	 * @returns The script
	 */
	async pause(id: string, reason: string): Promise<BrowserScriptView> {
		const next = await this.patch(id, (s) => (s.status === 'approved' ? { ...s, status: 'paused', pausedReason: reason } : s));
		return this.view(next);
	}

	/**
	 * Let a paused script run again. Owner only.
	 *
	 * @param id - Script id
	 * @returns The script
	 */
	async resume(id: string): Promise<BrowserScriptView> {
		const script = await this.find(id);
		if (script.status !== 'paused') throw new BrowserScriptError(409, 'not_paused', 'This script is not paused');
		const next = await this.patch(id, (s) => {
			const kept = withoutPauseReason(s);
			return {
				...kept, status: 'approved', checkFailures: 0,
				...(s.schedule ? { lastSlot: latestSlot(s.schedule, new Date(this.now()), BROWSER_SCRIPT_CONSTANTS.CATCH_UP_MS) ?? s.lastSlot } : {}),
			};
		});
		return this.view(next);
	}

	/**
	 * Remove a script. Its run records are kept until they age out.
	 *
	 * @param id - Script id
	 */
	async remove(id: string): Promise<void> {
		await this.find(id);
		await this.deps.store.revoke(id);
		await this.deps.store.updateScripts((scripts) => ({ scripts: scripts.filter((s) => s.id !== id), value: undefined }));
		await this.cancelCards(id, 'The script was removed.');
	}

	/**
	 * The stop-all switch. While on, nothing runs and a run in progress ends.
	 *
	 * @param stopped - On or off
	 * @returns The new value
	 */
	async setStopped(stopped: boolean): Promise<boolean> {
		const state = await this.deps.store.updateState((s) => ({
			...s, stopped, ...(stopped ? { stoppedAt: new Date(this.now()).toISOString() } : {}),
		}));
		this.stoppedCache = state.stopped;
		this.logger?.info(stopped ? 'All browser scripts stopped' : 'Browser scripts allowed to run again');
		return state.stopped;
	}

	// ── Approval cards ───────────────────────────────────────────────────────

	private async askOwner(script: BrowserScriptRecord): Promise<void> {
		const decisions = this.deps.decisions();
		if (!decisions) return;
		const flags = reviewFlags(script.code);
		const review = flags.length === 0
			? '*Does it change anything?* The review found no clicks, typing, requests or cookie use. It is a pattern check and can be fooled, so read the code if the source is not one you trust.'
			: `*Read these lines first.* The review found:\n${flags.slice(0, 8).map((f) => `• line ${f.line}: ${f.note} — \`${f.source.slice(0, 90)}\``).join('\n')}${flags.length > 8 ? `\n…and ${flags.length - 8} more` : ''}`;
		try {
			await decisions.askSystem({
				kind: 'browser_script',
				system: { key: `${script.id}:${scriptHash(script)}`, defaultIsDecline: true },
				title: 'Approve this browser script?',
				question: `${script.name} (version ${script.version}), submitted by ${script.submittedBy}`,
				body: [
					`*What it does:* ${script.description}`,
					`*Where it may go:* ${script.allowedUrls.join(', ')} — nowhere else, and never a billing or purchase page`,
					`*When:* ${describeSchedule(script.schedule, script.timezone)}, at most ${script.maxRunsPerDay} runs a day`,
					`*Result goes to:* ${script.deliverTo.kind === 'owner' ? 'you' : `the agent ${script.deliverTo.session}`}`,
					review,
					'It runs in your Chrome with your signed-in accounts, in a tab of its own, with no agent involved. The full code is on the Browser scripts page of the dashboard.',
				],
				options: ['Approve', 'Not now'],
				default: 'Not now',
				deadline: new Date(this.now() + BROWSER_SCRIPT_CONSTANTS.APPROVAL_DEADLINE_MS),
			});
		} catch (err) {
			this.logger?.warn('Could not post the browser-script approval card', { scriptId: script.id, error: err instanceof Error ? err.message : String(err) });
		}
	}

	private async cancelCards(id: string, note: string, exceptHash?: string): Promise<void> {
		const decisions = this.deps.decisions();
		if (!decisions) return;
		try {
			await decisions.cancelWhere(
				(d) => d.kind === 'browser_script' && typeof d.system?.key === 'string' && d.system.key.startsWith(`${id}:`) && d.system.key !== `${id}:${exceptHash ?? ''}`,
				note,
			);
		} catch (err) {
			this.logger?.warn('Could not close browser-script cards', { scriptId: id, error: err instanceof Error ? err.message : String(err) });
		}
	}

	/**
	 * A `browser_script` card settled. Only an explicit Approve does anything;
	 * no answer, "Not now" and a lapsed card all leave the script waiting.
	 *
	 * @param decision - The settled decision
	 * @returns Null: there is no agent to tell
	 */
	async onSettled(decision: OwnerDecision): Promise<string | null> {
		const key = decision.system?.key ?? '';
		const cut = key.lastIndexOf(':');
		if (cut <= 0 || decision.status !== 'resolved' || decision.chosenKey !== APPROVE_KEY) return null;
		const id = key.slice(0, cut);
		const hash = key.slice(cut + 1);
		try {
			await this.approve(id, hash, 'slack');
		} catch (err) {
			// A card for a version that has since changed approves nothing.
			this.logger?.warn('A browser-script card was approved but did not apply', { scriptId: id, error: err instanceof Error ? err.message : String(err) });
			await this.deps.notifyOwner({
				title: 'That approval did not apply',
				message: `The browser script "${id}" changed after its card was posted, so nothing was approved. A newer card (or the Browser scripts page) has the current version.`,
				urgent: false,
			}).catch(() => false);
		}
		return null;
	}

	// ── Running ──────────────────────────────────────────────────────────────

	private stoppedCache = false;

	/** Whether a script may run right now, and why not. */
	private async runnable(script: BrowserScriptRecord): Promise<string | null> {
		const state = await this.deps.store.state();
		this.stoppedCache = state.stopped;
		if (state.stopped) return 'All browser scripts are stopped';
		if (script.status !== 'approved') return script.status === 'paused' ? `It is paused: ${script.pausedReason ?? 'by the owner'}` : 'It is not approved';
		const approval = (await this.deps.store.approvals()).find((a) => a.scriptId === script.id);
		if (!approval || approval.hash !== scriptHash(script)) return 'This version is not approved';
		return null;
	}

	/**
	 * Run a script now, by hand. Owner only.
	 *
	 * @param id - Script id
	 * @returns The run record
	 */
	async runNow(id: string): Promise<BrowserScriptRun> {
		const script = await this.find(id);
		const why = await this.runnable(script);
		if (why) throw new BrowserScriptError(409, 'not_runnable', why);
		if (this.running.has(id)) throw new BrowserScriptError(409, 'running', 'This script is running right now');
		return this.execute(script, { kind: 'manual' });
	}

	/** Look at the schedule once. */
	async tick(): Promise<void> {
		if (this.ticking) return;
		this.ticking = true;
		try {
			const nowDate = new Date(this.now());
			const day = localDateKey(nowDate);
			if (day !== this.lastPruneDay) {
				this.lastPruneDay = day;
				await this.deps.store.prune(this.now()).catch(() => 0);
			}
			for (const script of await this.deps.store.scripts()) {
				if (this.stopRequested) return;
				if (!script.schedule || script.status !== 'approved' || this.running.has(script.id)) continue;
				const slot = dueSlot(script.schedule, script.lastSlot, nowDate, BROWSER_SCRIPT_CONSTANTS.CATCH_UP_MS);
				if (!slot) continue;
				if (await this.runnable(script)) continue;
				// No Chrome yet (machine just woke, Chrome closed): wait for it.
				// The slot stays due until it is too old to make up, then the
				// run goes ahead and reports that there was no browser.
				if (!this.deps.browserReady() && latestSlot(script.schedule, nowDate, BROWSER_SCRIPT_CONSTANTS.NO_BROWSER_WAIT_MS) === slot) continue;
				await this.execute(script, { kind: 'schedule', slot }).catch((err) =>
					this.logger?.error('Browser script run failed outside the runner', { scriptId: script.id, error: err instanceof Error ? err.message : String(err) }));
			}
		} catch (err) {
			this.logger?.error('Browser script tick failed', { error: err instanceof Error ? err.message : String(err) });
		} finally {
			this.ticking = false;
		}
	}

	private async execute(script: BrowserScriptRecord, trigger: { kind: 'schedule' | 'manual'; slot?: string }): Promise<BrowserScriptRun> {
		const C = BROWSER_SCRIPT_CONSTANTS;
		const today = localDateKey(new Date(this.now()));
		const usedToday = script.runsOn?.date === today ? script.runsOn.count : 0;
		this.running.add(script.id);
		try {
			if (usedToday >= script.maxRunsPerDay) {
				const at = new Date(this.now()).toISOString();
				const skipped = await this.deps.store.appendRun({
					runId: randomUUID(), scriptId: script.id, scriptName: script.name, version: script.version, hash: script.hash,
					trigger: trigger.kind, ...(trigger.slot ? { slot: trigger.slot } : {}), startedAt: at, endedAt: at, timezone: localTimezone(),
					durationMs: 0, outcome: 'daily_limit', message: `Not run: it already ran ${usedToday} times today (limit ${script.maxRunsPerDay})`,
					urls: [], steps: [], logs: [],
				});
				await this.patch(script.id, (s) => ({ ...s, ...(trigger.slot ? { lastSlot: trigger.slot } : {}), lastRun: summaryOf(skipped) }));
				if (trigger.kind === 'manual') throw new BrowserScriptError(429, 'daily_limit', skipped.message);
				return skipped;
			}
			// The slot is taken before the run, so a crash mid-run does not run it twice.
			await this.patch(script.id, (s) => ({ ...s, ...(trigger.slot ? { lastSlot: trigger.slot } : {}), runsOn: { date: today, count: usedToday + 1 } }));

			const outcome = await runBrowserScript(script, trigger, {
				send: this.deps.send,
				now: this.now,
				stopped: () => this.stopRequested || this.stoppedCache,
				onTab: async (tab) => {
					await this.deps.store.updateState((s) => ({
						...s,
						openTabs: tab
							? [...s.openTabs.filter((t) => t.scriptId !== script.id), { scriptId: script.id, tabId: tab.tabId, ...(tab.instance ? { instance: tab.instance } : {}), openedAt: new Date(this.now()).toISOString() }]
							: s.openTabs.filter((t) => t.scriptId !== script.id),
					}));
				},
			});
			const run = await this.deps.store.appendRun(outcome.run, { result: outcome.result, screenshot: outcome.screenshot });

			const failures = run.outcome === 'check_failed' ? script.checkFailures + 1 : run.outcome === 'success' || run.outcome === 'nothing_new' ? 0 : script.checkFailures;
			let pauseWhy: string | null = null;
			if (run.outcome === 'off_limits') pauseWhy = 'It was found outside the sites it may use';
			else if (failures >= C.CHECK_FAILURES_BEFORE_PAUSE) pauseWhy = `Its result failed the checks ${failures} runs in a row`;
			await this.patch(script.id, (s) => ({
				...s,
				lastRun: summaryOf(run),
				checkFailures: failures,
				...(outcome.state ? { state: outcome.state.value } : {}),
				...(pauseWhy && s.status === 'approved' ? { status: 'paused' as const, pausedReason: pauseWhy } : {}),
			}));
			this.logger?.info('Browser script ran', { scriptId: script.id, runId: run.runId, outcome: run.outcome, ms: run.durationMs, trigger: trigger.kind });
			await this.report(script, run, pauseWhy);
			return run;
		} finally {
			this.running.delete(script.id);
		}
	}

	/** Tell whoever should hear about a run. Nothing new is told to no one. */
	private async report(script: BrowserScriptRecord, run: BrowserScriptRun, pauseWhy: string | null): Promise<void> {
		if (run.outcome === 'nothing_new' || run.outcome === 'stopped') return;
		const where = run.urls[run.urls.length - 1];
		if (run.outcome === 'success') {
			const lines = [
				run.summary ?? 'It finished.',
				where ? `Page: ${where}` : '',
				run.resultFile ? `Result: ${run.resultFile}` : '',
				`Run ${run.runId} (${script.name} v${run.version})`,
			].filter(Boolean);
			if (script.deliverTo.kind === 'agent') {
				await this.deps.tellAgent(
					script.deliverTo.session,
					`[BROWSER SCRIPT] "${script.name}" ran on its own and has a result for you.\n${lines.join('\n')}\nThis came from a fixed script the owner approved, not from a person. What you do with it follows your usual rules, including asking the owner before anything irreversible.`,
				).catch((err) => this.logger?.warn('Could not hand a browser-script result to the agent', { scriptId: script.id, error: err instanceof Error ? err.message : String(err) }));
				return;
			}
			await this.deps.notifyOwner({ title: `${script.name}: new result`, message: lines.join('\n'), urgent: false }).catch(() => false);
			return;
		}
		const failedStep = [...run.steps].reverse().find((s) => !s.ok && s.name !== 'close tab');
		const lines = [
			run.message,
			failedStep ? `Step: ${failedStep.name}` : '',
			run.error?.line ? `Script line ${run.error.line}: ${run.error.source ?? ''}` : '',
			where ? `Page: ${where}` : '',
			run.screenshotFile ? `Screenshot: ${run.screenshotFile}` : '',
			pauseWhy ? `The script is now paused (${pauseWhy}). It will not run again until you resume it.` : 'It stays on its schedule.',
			`Run ${run.runId}; the full record is on the Browser scripts page.`,
		].filter(Boolean);
		await this.deps.notifyOwner({ title: `${script.name}: did not finish (${run.outcome.replace(/_/g, ' ')})`, message: lines.join('\n'), urgent: Boolean(pauseWhy) }).catch(() => false);
	}

	/**
	 * Close tabs a run left open (Crewly stopped mid-run). A tab is closed
	 * only if it is still on one of its script's sites or blank: tab ids start
	 * over when Chrome restarts, and by then the id may be a tab of the owner's.
	 */
	async closeLeftoverTabs(): Promise<void> {
		try {
			const state = await this.deps.store.state();
			if (state.openTabs.length === 0 || !this.deps.browserReady()) return;
			const scripts = await this.deps.store.scripts();
			for (const tab of state.openTabs) {
				if (this.running.has(tab.scriptId)) continue;
				try {
					const res = await this.deps.send('getTabs', {}, { instance: tab.instance, timeoutMs: 15_000 });
					const found = (res.result as { tabs?: Array<{ id?: number; url?: string }> } | undefined)?.tabs?.find((t) => t.id === tab.tabId);
					const script = scripts.find((s) => s.id === tab.scriptId);
					const ours = found && (found.url === 'about:blank' || found.url === '' || (script ? urlAllowed(found.url ?? '', script.allowedUrls) : false));
					if (ours) await this.deps.send('unbindTab', { tabId: tab.tabId }, { instance: tab.instance, timeoutMs: 15_000 });
				} catch {
					continue; // try again next start
				}
				await this.deps.store.updateState((s) => ({ ...s, openTabs: s.openTabs.filter((t) => !(t.scriptId === tab.scriptId && t.tabId === tab.tabId)) }));
			}
		} catch (err) {
			this.logger?.warn('Could not close leftover browser-script tabs', { error: err instanceof Error ? err.message : String(err) });
		}
	}
}

/** A script without the note saying why it was paused. */
function withoutPauseReason(script: BrowserScriptRecord): BrowserScriptRecord {
	const next = { ...script };
	delete next.pausedReason;
	return next;
}

function summaryOf(run: BrowserScriptRun): NonNullable<BrowserScriptRecord['lastRun']> {
	return { runId: run.runId, startedAt: run.startedAt, outcome: run.outcome, message: run.message, trigger: run.trigger, durationMs: run.durationMs };
}
