/**
 * Automatic `[USAGE AUDIT]` reminders for team leads.
 *
 * The usage-audit skill relied on each lead setting its own weekly reminder;
 * none ever did, so no lead ever ran it. This service sends the reminder:
 *
 * - **Weekly.** Every team on this machine whose lead has a session and whose
 *   team used tokens in the last 7 days gets one `[USAGE AUDIT]` message a
 *   week asking the lead to run `usage-audit --since 7d` and act per the
 *   skill. Each team has its own slot in the week (a hash of its id), so
 *   teams do not all fire at once. A newly seen team waits for its first slot.
 * - **Jump.** Every {@link C.JUMP_CHECK_INTERVAL_MS}, a team whose last-24h
 *   tokens are above {@link C.JUMP_RATIO} x its 7-day daily average (and at
 *   least {@link C.JUMP_MIN_TOKENS}) gets a `[USAGE AUDIT] jump` message with
 *   the numbers, at most once per {@link C.JUMP_COOLDOWN_MS}.
 *
 * State (first seen, last weekly slot handled, last jump, last jump check) is
 * persisted, so a restart neither repeats nor skips a reminder; a slot missed
 * while the backend was down is caught up on the next tick. A failed delivery
 * is not recorded and is retried on the next tick. How the message reaches a
 * lead that is not running is the delivery's business (the wiring queues it
 * for the lead's next start; it does not start the lead).
 *
 * @module services/usage-audit/usage-audit-reminder.service
 */

import { createHash } from 'crypto';
import { USAGE_AUDIT_TRIGGER_CONSTANTS as C } from '../../constants.js';
import type { Team } from '../../types/index.js';
import { getTeamLeads } from '../../utils/team.utils.js';
import { formatTokens } from './usage-audit.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A team's tokens: the last 24 hours, and the {@link C.JUMP_BASELINE_DAYS} days before them. */
export interface TeamUsageWindow {
	last24h: number;
	prevDays: number;
}

/** Persisted state of one team. */
export interface ReminderTeamState {
	/** When this service first saw the team (ms) — its first weekly slot comes after this */
	firstSeenAt: number;
	/** The last weekly slot handled (sent, or skipped for no usage) (ms) */
	weeklySlotAt?: number;
	/** When the last weekly reminder was delivered (ms) */
	lastWeeklyAt?: number;
	/** When the last jump reminder was delivered (ms) */
	lastJumpAt?: number;
}

/** Persisted state. */
export interface ReminderState {
	teams: Record<string, ReminderTeamState>;
	/** When the jump check last ran (ms) */
	lastJumpCheckAt?: number;
}

/** Collaborators (tests inject fakes). */
export interface UsageAuditReminderDeps {
	teams: () => Promise<Team[]>;
	/** Tokens per team id over the last 24h and the days before */
	usage: (nowMs: number) => Promise<Map<string, TeamUsageWindow>>;
	/** Deliver a reminder to a lead; `supersedeKey` replaces an older queued one. True when delivered or queued. */
	deliver: (session: string, text: string, supersedeKey: string) => Promise<boolean>;
	readState: () => Promise<ReminderState>;
	writeState: (state: ReminderState) => Promise<void>;
	/** The on/off setting (checked every tick) */
	enabled: () => Promise<boolean>;
	/** Path of the team-leader skills (for the commands in the message) */
	tlSkillsPath: string;
	now?: () => number;
	logger?: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
}

/** What one tick did. */
export interface ReminderTickResult {
	weekly: string[];
	jumps: string[];
}

/**
 * A team's offset inside the week: a stable hash of its id, so each team has
 * its own slot and the slots spread over the week.
 *
 * @param teamId - Team id
 * @returns Offset in ms, 0 ≤ offset < WEEKLY_INTERVAL_MS
 */
export function weeklyOffset(teamId: string): number {
	const n = parseInt(createHash('sha1').update(teamId).digest('hex').slice(0, 12), 16);
	return n % C.WEEKLY_INTERVAL_MS;
}

/**
 * The team's most recent weekly slot at or before `nowMs`.
 *
 * @param teamId - Team id
 * @param nowMs - Now
 * @returns Slot time (ms)
 */
export function currentWeeklySlot(teamId: string, nowMs: number): number {
	const offset = weeklyOffset(teamId);
	return nowMs - ((((nowMs - offset) % C.WEEKLY_INTERVAL_MS) + C.WEEKLY_INTERVAL_MS) % C.WEEKLY_INTERVAL_MS);
}

/**
 * Whether the team's last 24 hours are a jump: above the floor, and above
 * JUMP_RATIO x the daily average of the days before (which must be > 0).
 *
 * @param u - Usage window
 * @returns The ratio when it is a jump, else null
 */
export function jumpRatio(u: TeamUsageWindow): number | null {
	const avg = u.prevDays / C.JUMP_BASELINE_DAYS;
	if (u.last24h < C.JUMP_MIN_TOKENS || avg <= 0) return null;
	const ratio = u.last24h / avg;
	return ratio > C.JUMP_RATIO ? Math.round(ratio * 10) / 10 : null;
}

/**
 * Tokens per team from the token ledger's events: each session counts for
 * the first team it is a member of.
 *
 * @param teams - Teams
 * @param forEachEvent - Visits each event since a time (session, timestamp, tokens)
 * @param nowMs - Now
 * @returns Usage per team id (teams with no events are absent)
 */
export function teamUsageFromEvents(
	teams: readonly Team[],
	forEachEvent: (visit: (session: string, atMs: number, tokens: number) => void, since: Date) => void,
	nowMs: number,
): Map<string, TeamUsageWindow> {
	const teamOf = new Map<string, string>();
	for (const t of teams) for (const m of t.members ?? []) if (m.sessionName && !teamOf.has(m.sessionName)) teamOf.set(m.sessionName, t.id);
	const out = new Map<string, TeamUsageWindow>();
	const since = nowMs - (C.JUMP_BASELINE_DAYS + 1) * DAY_MS;
	forEachEvent((session, atMs, tokens) => {
		const teamId = teamOf.get(session);
		if (!teamId || atMs > nowMs || atMs < since) return;
		const u = out.get(teamId) ?? { last24h: 0, prevDays: 0 };
		if (nowMs - atMs < DAY_MS) u.last24h += tokens;
		else u.prevDays += tokens;
		out.set(teamId, u);
	}, new Date(since));
	return out;
}

/**
 * The weekly reminder text.
 *
 * @param team - Team name
 * @param weekTokens - Tokens of the last 7 days
 * @param tlSkillsPath - Team-leader skills path
 * @returns Message
 */
export function weeklyMessage(team: string, weekTokens: number, tlSkillsPath: string): string {
	const audit = `bash ${tlSkillsPath}/usage-audit/execute.sh`;
	return [
		`${C.MESSAGE_PREFIX} Weekly usage audit for team ${team} (${formatTokens(weekTokens)} tokens in the last 7 days). Do this now, in a few minutes:`,
		`1. Run: ${audit} --since 7d --text`,
		'2. Act per the usage-audit skill. For each "You can change" proposal you agree with: write it as a team norm (update-team-norm with its normId; "reason": the evidence of the proposal, "watch": the number it should move), tell the team once, then record it: ' +
			`${audit} --adopt <proposal id>. Ask the owner (ask-owner) only about changing which stages exist; how stages hand off is yours.`,
		`3. Read "Adopted changes": revert or revise a norm marked WORSE, then ${audit} --unadopt <id>.`,
		'4. If you changed or adopted anything, send the owner ONE short line with `reply` (what you changed and its measured effect from "Adopted changes", in plain words). If nothing changed, send nothing.',
	].join('\n');
}

/**
 * The jump reminder text.
 *
 * @param team - Team name
 * @param u - Usage window
 * @param ratio - last 24h / daily average
 * @param tlSkillsPath - Team-leader skills path
 * @returns Message
 */
export function jumpMessage(team: string, u: TeamUsageWindow, ratio: number, tlSkillsPath: string): string {
	const audit = `bash ${tlSkillsPath}/usage-audit/execute.sh`;
	return [
		`${C.MESSAGE_PREFIX} jump: team ${team} used ${formatTokens(u.last24h)} tokens in the last 24h, ${ratio}x its ${C.JUMP_BASELINE_DAYS}-day daily average (${formatTokens(u.prevDays / C.JUMP_BASELINE_DAYS)}).`,
		`Run ${audit} --since 24h --text and ${audit} --since 7d --text, compare what grew, and act per the usage-audit skill (team norms you adopt: record them with --adopt).`,
		'Send the owner ONE short line with `reply` only if you changed something (what, and why it jumped); otherwise send nothing.',
	].join('\n');
}

/**
 * Sends the reminders.
 */
export class UsageAuditReminderService {
	private timer: ReturnType<typeof setInterval> | null = null;
	private bootTimer: ReturnType<typeof setTimeout> | null = null;
	private ticking = false;

	constructor(private readonly deps: UsageAuditReminderDeps) {}

	/** Start ticking (first tick after {@link C.BOOT_DELAY_MS}). */
	start(): void {
		if (this.timer || this.bootTimer) return;
		const run = (): void => void this.tick().catch((err) => this.deps.logger?.warn('Usage audit reminder tick failed', { error: String(err) }));
		this.bootTimer = setTimeout(() => {
			this.bootTimer = null;
			run();
			this.timer = setInterval(run, C.TICK_MS);
			this.timer.unref?.();
		}, C.BOOT_DELAY_MS);
		this.bootTimer.unref?.();
	}

	/** Stop ticking. */
	stop(): void {
		if (this.bootTimer) clearTimeout(this.bootTimer);
		if (this.timer) clearInterval(this.timer);
		this.bootTimer = null;
		this.timer = null;
	}

	/**
	 * One pass: send due weekly reminders and, when the jump check is due,
	 * jump reminders. Never throws for one team's failure.
	 *
	 * @returns Team ids reminded
	 */
	async tick(): Promise<ReminderTickResult> {
		const out: ReminderTickResult = { weekly: [], jumps: [] };
		if (this.ticking) return out;
		this.ticking = true;
		try {
			if (!(await this.deps.enabled().catch(() => false))) return out;
			const now = this.deps.now?.() ?? Date.now();
			const state = await this.deps.readState();
			state.teams ??= {};
			const teams = (await this.deps.teams()).filter((t) => !t.archived && !t.paused);
			const usage = await this.deps.usage(now);
			const jumpDue = state.lastJumpCheckAt === undefined || now - state.lastJumpCheckAt >= C.JUMP_CHECK_INTERVAL_MS;
			for (const team of teams) {
				const lead = getTeamLeads(team).find((m) => m.sessionName);
				if (!lead) continue;
				const s: ReminderTeamState = (state.teams[team.id] ??= { firstSeenAt: now });
				const u = usage.get(team.id) ?? { last24h: 0, prevDays: 0 };
				try {
					const slot = currentWeeklySlot(team.id, now);
					if (slot > s.firstSeenAt && slot > (s.weeklySlotAt ?? -Infinity)) {
						const weekTokens = u.last24h + (u.prevDays * (C.JUMP_BASELINE_DAYS - 1)) / C.JUMP_BASELINE_DAYS;
						if (weekTokens <= 0) {
							s.weeklySlotAt = slot; // nothing used: skip this week
						} else if (await this.send(lead.sessionName, team, weeklyMessage(team.name, weekTokens, this.deps.tlSkillsPath))) {
							s.weeklySlotAt = slot;
							s.lastWeeklyAt = now;
							out.weekly.push(team.id);
						}
					}
					if (jumpDue && (s.lastJumpAt === undefined || now - s.lastJumpAt >= C.JUMP_COOLDOWN_MS)) {
						const ratio = jumpRatio(u);
						if (ratio !== null && (await this.send(lead.sessionName, team, jumpMessage(team.name, u, ratio, this.deps.tlSkillsPath)))) {
							s.lastJumpAt = now;
							out.jumps.push(team.id);
						}
					}
				} catch (err) {
					this.deps.logger?.warn('Usage audit reminder failed for a team', { teamId: team.id, error: err instanceof Error ? err.message : String(err) });
				}
			}
			if (jumpDue) state.lastJumpCheckAt = now;
			const live = new Set(teams.map((t) => t.id));
			for (const id of Object.keys(state.teams)) if (!live.has(id)) delete state.teams[id];
			await this.deps.writeState(state);
			return out;
		} finally {
			this.ticking = false;
		}
	}

	/**
	 * Deliver one reminder.
	 *
	 * @param session - Lead session
	 * @param team - Team
	 * @param text - Message
	 * @returns True when delivered or queued
	 */
	private async send(session: string, team: Team, text: string): Promise<boolean> {
		const ok = await this.deps.deliver(session, text, `${C.SUPERSEDE_KEY_PREFIX}${team.id}`).catch(() => false);
		this.deps.logger?.info('Usage audit reminder for a team lead', { teamId: team.id, lead: session, delivered: ok, kind: text.startsWith(`${C.MESSAGE_PREFIX} jump`) ? 'jump' : 'weekly' });
		return ok;
	}
}
