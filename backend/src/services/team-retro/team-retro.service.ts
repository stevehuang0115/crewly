/**
 * Nightly team retro for team leads.
 *
 * Nothing made a lead look back at its team's day: wiki upkeep ran on the
 * orchestrator, the model-tier review was weekly and opt-in, recorded
 * failures were never reviewed, and no one asked whether repeated work
 * should be an SOP. This service does it once a night per team:
 *
 * 1. **When.** Each team has one slot a night (local time, from
 *    {@link C.NIGHT_START_HOUR}, spread by a hash of its id). Only a team
 *    that used at least {@link C.MIN_TOKENS_24H} tokens in the last 24 hours
 *    is reviewed; an idle team costs nothing. A slot missed by more than
 *    {@link C.MAX_LATE_MS} is skipped.
 * 2. **Digest.** The backend writes a digest file without any model call:
 *    member usage and send-back rates, work sent back or failed in the last
 *    24 hours, repeated work with no SOP, the team's SOPs, and the paths of
 *    the failure logs.
 * 3. **Message.** The lead gets one `[TEAM RETRO]` message: have a helper on
 *    the cheapest model draft from the digest, then decide six things (wiki,
 *    lessons, tiers, SOPs, skills, verdicts on its own earlier changes), write the decisions down, and tell the owner one
 *    line only when something changed.
 *
 * State is persisted, so a restart neither repeats nor skips a night. A
 * failed delivery is retried on the next tick.
 *
 * @module services/team-retro/team-retro.service
 */

import { brand, brandText } from '../../../../config/brand.js';
import { createHash } from 'crypto';
import { TEAM_RETRO_CONSTANTS as C } from '../../constants.js';
import type { Team } from '../../types/index.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import { getTeamLeads } from '../../utils/team.utils.js';
import { isSentBack, settledAtMs } from '../model-tiers/tier-quality.js';
import { renderTierReport, type TeamTierReport } from '../model-tiers/tier-usage-report.js';
import { memberLedgerKeys } from '../tl-delegation/lead-share.js';
import { teamChangeLines, type TeamChangesInput } from './team-change-ledger.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Persisted state of one team. */
export interface RetroTeamState {
	/** When this service first saw the team (ms): its first slot comes after this */
	firstSeenAt: number;
	/** The last nightly slot handled (sent, or skipped) (ms) */
	slotAt?: number;
	/** When the last retro was delivered (ms) */
	lastSentAt?: number;
}

/** Persisted state. */
export interface RetroState {
	teams: Record<string, RetroTeamState>;
}

/** One SOP file of a team. */
export interface RetroSopFile {
	/** Path relative to the team's sops folder */
	name: string;
	/** Last modified (ms) */
	modifiedAt: number;
}

/** Where one night's files are. */
export interface RetroPaths {
	digest: string;
	draft: string;
	decisions: string;
}

/** A skill added on this machine (made by the team, or installed) and its recorded use. */
export interface RetroSkillRow {
	id: string;
	/** `made here` or `installed` */
	origin: 'made here' | 'installed';
	/** Last recorded run by anyone (ms), or null when none was ever recorded */
	lastUsedAt: number | null;
	/** False when the skill has no script that calls the Crewly API, so its use cannot be recorded */
	tracked: boolean;
}

/** What the digest says about skills. */
export interface RetroSkillsInput {
	/** Skills this team's members ran in the last {@link C.SKILL_USE_WINDOW_DAYS} days */
	used: Array<{ skill: string; runs: number; members: string[] }>;
	/** Skills added on this machine */
	added: RetroSkillRow[];
	/** When skill use started being recorded on this machine (ms) */
	recordingSince: number;
}

/** Everything the digest is built from. */
export interface RetroDigestInput {
	team: Team;
	/** Local date of the night (YYYY-MM-DD) */
	night: string;
	nowMs: number;
	/** Member usage over {@link C.USAGE_WINDOW_DAYS} days */
	report: TeamTierReport;
	workItems: readonly WorkItem[];
	sops: readonly RetroSopFile[];
	/** The team's SOP folder */
	sopsDir: string;
	/** Failure / success logs of the team's projects that exist */
	learningFiles: readonly string[];
	/** Skill use (absent when usage is not recorded) */
	skills?: RetroSkillsInput;
	/** The team's own changes to its SOPs and norms (absent when they could not be read) */
	changes?: TeamChangesInput;
}

/** Collaborators (tests inject fakes). */
export interface TeamRetroDeps {
	teams: () => Promise<Team[]>;
	/** Tokens per team id in the last 24 hours */
	tokens24h: (nowMs: number) => Promise<Map<string, number>>;
	/** Build the digest input for a team (usage report, work items, SOPs, logs) */
	gather: (team: Team, night: string, nowMs: number) => Promise<RetroDigestInput>;
	/** Write the digest of a night; returns the night's paths */
	writeDigest: (team: Team, night: string, markdown: string) => Promise<RetroPaths>;
	/** Deliver to a lead; `supersedeKey` replaces an older queued one. True when delivered or queued. */
	deliver: (session: string, text: string, supersedeKey: string) => Promise<boolean>;
	readState: () => Promise<RetroState>;
	writeState: (state: RetroState) => Promise<void>;
	/** The on/off setting (checked every tick) */
	enabled: () => Promise<boolean>;
	/** Skills paths (for the commands in the message) */
	tlSkillsPath: string;
	agentSkillsPath: string;
	now?: () => number;
	logger?: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
}

/**
 * A team's offset inside the night: a stable hash of its id, so teams do not
 * all start at once.
 *
 * @param teamId - Team id
 * @returns Offset in ms, 0 ≤ offset < NIGHT_SPREAD_MS
 */
export function nightOffset(teamId: string): number {
	const n = parseInt(createHash('sha1').update(teamId).digest('hex').slice(0, 12), 16);
	return n % C.NIGHT_SPREAD_MS;
}

/**
 * The team's slot on the local day of `day`.
 *
 * @param teamId - Team id
 * @param day - Any time on that local day
 * @returns Slot time (ms)
 */
function slotOn(teamId: string, day: Date): number {
	const d = new Date(day.getTime());
	d.setHours(C.NIGHT_START_HOUR, 0, 0, 0);
	return d.getTime() + nightOffset(teamId);
}

/**
 * The team's most recent nightly slot at or before `nowMs` (local time).
 *
 * @param teamId - Team id
 * @param nowMs - Now
 * @returns Slot time (ms)
 */
export function currentNightSlot(teamId: string, nowMs: number): number {
	const today = slotOn(teamId, new Date(nowMs));
	if (today <= nowMs) return today;
	const y = new Date(nowMs);
	y.setDate(y.getDate() - 1);
	return slotOn(teamId, y);
}

/**
 * Local date of a time, as YYYY-MM-DD.
 *
 * @param ms - Time
 * @returns Date label
 */
export function nightLabel(ms: number): string {
	const d = new Date(ms);
	const p = (n: number): string => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * The kind of a piece of work, from its title: lower case, with numbers,
 * dates, ids and punctuation removed, so "Daily report 12/07" and
 * "Daily report 12/08" are the same kind.
 *
 * @param title - Work item title
 * @returns The kind, or '' when nothing is left
 */
export function workKind(title: string): string {
	return (title || '')
		.toLowerCase()
		.replace(/\b[0-9a-f]{8,}\b/g, ' ')
		.replace(/[#@]?[a-z]*-?\d[\d\-/:.]*/g, ' ')
		.replace(/[^\p{L}\s]/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** A kind of work that repeated. */
export interface RecurringWork {
	kind: string;
	count: number;
	/** A recent title of that kind */
	example: string;
	/** Members that did it */
	members: string[];
}

/**
 * Work the team did {@link C.RECURRING_MIN_COUNT} or more times in the
 * window, most frequent first.
 *
 * @param team - Team
 * @param workItems - All work items
 * @param nowMs - Now
 * @returns Repeated kinds of work
 */
export function recurringWork(team: Team, workItems: readonly WorkItem[], nowMs: number): RecurringWork[] {
	const nameOf = memberNames(team);
	const since = nowMs - C.RECURRING_WINDOW_DAYS * DAY_MS;
	const groups = new Map<string, { count: number; example: string; at: number; members: Set<string> }>();
	for (const wi of workItems) {
		const who = wi.target ? nameOf.get(wi.target) : undefined;
		const at = Date.parse(wi.createdAt) || 0;
		if (!who || at < since || at > nowMs) continue;
		const kind = workKind(wi.title);
		if (kind.length < 4) continue;
		const g = groups.get(kind) ?? { count: 0, example: wi.title, at: 0, members: new Set<string>() };
		g.count += 1;
		g.members.add(who);
		if (at >= g.at) {
			g.at = at;
			g.example = wi.title;
		}
		groups.set(kind, g);
	}
	return [...groups.entries()]
		.filter(([, g]) => g.count >= C.RECURRING_MIN_COUNT)
		.sort((a, b) => b[1].count - a[1].count)
		.slice(0, C.MAX_LIST_ROWS)
		.map(([kind, g]) => ({ kind, count: g.count, example: oneLine(g.example), members: [...g.members] }));
}

/**
 * Work of the team that was sent back or failed in the last 24 hours.
 *
 * @param team - Team
 * @param workItems - All work items
 * @param nowMs - Now
 * @returns One line per item, newest first
 */
export function sentBackLines(team: Team, workItems: readonly WorkItem[], nowMs: number): string[] {
	const nameOf = memberNames(team);
	return workItems
		.filter((wi) => !!wi.target && nameOf.has(wi.target) && isSentBack(wi))
		.map((wi) => ({ wi, at: Date.parse(wi.statusChangedAt ?? '') || settledAtMs(wi) }))
		.filter(({ at }) => at > nowMs - DAY_MS && at <= nowMs)
		.sort((a, b) => b.at - a.at)
		.slice(0, C.MAX_LIST_ROWS)
		.map(({ wi }) => {
			const retries = (wi.retryCount ?? 0) > 0 ? `, retried ${wi.retryCount}x` : '';
			const why = wi.error ? ` Reason: ${oneLine(wi.error, 200)}` : '';
			return `- ${nameOf.get(wi.target as string)}: "${oneLine(wi.title)}" (${wi.status}${retries}).${why}`;
		});
}

/**
 * The digest of one night, as Markdown. No model is involved.
 *
 * @param input - Team, usage report, work items, SOPs, logs
 * @returns Markdown
 */
export function buildRetroDigest(input: RetroDigestInput): string {
	const { team, nowMs } = input;
	const lines: string[] = [`# Team retro digest: ${team.name}, night of ${input.night}`, ''];
	lines.push(brandText('Built by Crewly from its own records, without a model. It is the input of the draft, not a conclusion.'), '');

	lines.push('## Members', '', renderTierReport(input.report), '');

	const back = sentBackLines(team, input.workItems, nowMs);
	lines.push('## Sent back or failed in the last 24 hours', '');
	lines.push(...(back.length ? back : ['None.']), '');

	const repeated = recurringWork(team, input.workItems, nowMs);
	lines.push(`## Repeated work in the last ${C.RECURRING_WINDOW_DAYS} days (${C.RECURRING_MIN_COUNT} times or more)`, '');
	lines.push(...(repeated.length ? repeated.map((r) => `- ${r.count}x "${r.example}" (${r.members.join(', ')})`) : ['None.']), '');

	lines.push(`## SOPs the team has (${input.sopsDir})`, '');
	lines.push(...(input.sops.length ? [...input.sops].sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, C.MAX_LIST_ROWS * 2).map((s) => `- ${s.name} (changed ${nightLabel(s.modifiedAt)})`) : ['None yet.']), '');

	if (input.changes) lines.push(...teamChangeLines(input.changes, C.MAX_LIST_ROWS, nightLabel));

	if (input.skills) {
		const { used, added } = input.skills;
		lines.push(`## Skills your team ran in the last ${C.SKILL_USE_WINDOW_DAYS} days`, '');
		lines.push(...(used.length ? used.slice(0, C.MAX_LIST_ROWS).map((u) => `- ${u.skill}: ${u.runs} run(s) (${u.members.join(', ')})`) : ['None recorded.']), '');
		const idle = added.filter((a) => a.tracked && (a.lastUsedAt === null || nowMs - a.lastUsedAt > C.SKILL_IDLE_DAYS * DAY_MS));
		const untracked = added.filter((a) => !a.tracked);
		lines.push(`## Skills added on this machine with no recorded run in ${C.SKILL_IDLE_DAYS} days (merge or retire candidates)`, '');
		const knownFrom = input.skills.recordingSince + C.SKILL_IDLE_DAYS * DAY_MS;
		if (knownFrom > nowMs) {
			// Recording is younger than the idle window: "no run" would list every skill.
			lines.push(`Not known yet: skill use has only been recorded since ${nightLabel(input.skills.recordingSince)}. This list starts on ${nightLabel(knownFrom)}; do not retire a skill for lack of use before then.`, '');
		} else {
			lines.push(...(idle.length ? idle.slice(0, C.MAX_LIST_ROWS).map((a) => `- ${a.id} (${a.origin}; ${a.lastUsedAt === null ? 'never run' : `last run ${nightLabel(a.lastUsedAt)}`})`) : ['None.']), '');
		}
		if (untracked.length) {
			lines.push(brandText('Use is unknown for these (instructions only, or a script that does not call Crewly), so do not judge them by this list:'), '');
			lines.push(...untracked.slice(0, C.MAX_LIST_ROWS).map((a) => `- ${a.id} (${a.origin})`), '');
		}
	}

	lines.push('## Logs to read', '');
	lines.push(...(input.learningFiles.length ? input.learningFiles.map((f) => `- ${f} (read the entries of the last day at the end)`) : ['No failure or success log exists for this team\'s projects.']), '');
	return lines.join('\n');
}

/**
 * The retro message for the lead.
 *
 * @param team - Team
 * @param night - Local date of the night
 * @param paths - The night's files
 * @param tlSkillsPath - Team-leader skills path
 * @param agentSkillsPath - Agent core skills path
 * @returns Message
 */
export function retroMessage(team: Team, night: string, paths: RetroPaths, tlSkillsPath: string, agentSkillsPath: string): string {
	const tier = `bash ${tlSkillsPath}/propose-tier-change/execute.sh`;
	const tiers = team.optimizeUsage
		? `   - Tiers: a member whose table row shows a week of routine work on a strong tier, or work often sent back on a weak one: ${tier} --member "<name>" --tier <strong|mid|weak> --reason "<evidence>", then ${tier} --submit. Never on one day's evidence.`
		: '   - Tiers: "Optimize usage" is off for this team, so you cannot change tiers. If a member is clearly on the wrong tier (a week of evidence in the table), say so in your line to the owner.';
	return [
		`${C.MESSAGE_PREFIX} Nightly retro for team ${team.name} (${night}). Keep it short: a few minutes, no long analysis. "Nothing to change" is a normal result.`,
		brand`Digest (built by Crewly, no model): ${paths.digest}`,
		'1. Draft with a cheap helper, not yourself. Start a subagent on the cheapest model your runtime has (Claude Code: the Agent tool with model "haiku") and give it only this task: read the digest and the logs it lists, then write ' +
			`${paths.draft} with four short sections: (a) wiki pages to merge, correct or add; (b) lessons: for each thing that was sent back or failed, one line with what went wrong and the rule that would prevent it; (c) members whose tier looks too high or too low, with the evidence; (d) repeated work that has no SOP, and SOPs that no longer match how the work is done. It writes "none" for an empty section and invents nothing. If your runtime cannot start a subagent, read the digest yourself; do not read raw transcripts.`,
		'2. Decide from the draft. Check any claim you act on against the digest first.',
		`   - Wiki: bash ${tlSkillsPath}/wiki-review-proposals/execute.sh for pages your members proposed; fix or add only what the draft showed is wrong or missing.`,
		`   - Lessons: a rule the whole team must follow from now on: bash ${agentSkillsPath}/update-team-norm/execute.sh (it needs "reason", the evidence, and "watch", what to look at in a week). A one-off: bash ${agentSkillsPath}/record-learning/execute.sh. Skip a lesson that is already a norm or already recorded; when a norm exists and was not followed, find out why and change that norm instead of adding one.`,
		tiers,
		`   - SOPs: work done ${C.RECURRING_MIN_COUNT} times or more the same way with no SOP: write one with bash ${agentSkillsPath}/update-sop/execute.sh (the steps as they were really done, the checks, who does what; it needs "reason" and "watch" too). An SOP whose steps were skipped or kept failing: revise it. Do not write an SOP for work that happened once.`,
		`   - Skills: fewer, better. For repeated work, first extend a skill the team already has; write a new one (bash ${agentSkillsPath}/create-skill/execute.sh) only when none can absorb it. A skill listed with no run in ${C.SKILL_IDLE_DAYS} days: fold what is still useful into another skill, and name it in your line to the owner as one to switch off (switching off and uninstalling are the owner's).`,
		`   - Your own changes: the digest lists each change to SOPs and norms that has no verdict, with why it was made and what to watch. For each one marked DUE, look at its "watch" in the digest and the logs, then record a verdict: bash ${agentSkillsPath}/team-changes/execute.sh '{"action":"keep","changeId":"<id>","reason":"<the number, before and after>"}' when it worked, or "action":"revert" when it did not or you cannot tell that it helped. You do not need the owner for either. Leave a change that is not due yet.`,
		`3. Write what you decided to ${paths.decisions}: one line per change, or "no change".`,
		'4. If you changed anything, send the owner ONE short line with `reply` (what changed, in plain words). If nothing changed, send nothing.',
	].join('\n');
}

/**
 * Runs the nightly retro.
 */
export class TeamRetroService {
	private timer: ReturnType<typeof setInterval> | null = null;
	private bootTimer: ReturnType<typeof setTimeout> | null = null;
	private ticking = false;

	constructor(private readonly deps: TeamRetroDeps) {}

	/** Start ticking (first tick after {@link C.BOOT_DELAY_MS}). */
	start(): void {
		if (this.timer || this.bootTimer) return;
		const run = (): void => void this.tick().catch((err) => this.deps.logger?.warn('Team retro tick failed', { error: String(err) }));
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
	 * One pass: send the retro of every team whose nightly slot is due.
	 * Never throws for one team's failure.
	 *
	 * @returns Team ids that got a retro
	 */
	async tick(): Promise<string[]> {
		const sent: string[] = [];
		if (this.ticking) return sent;
		this.ticking = true;
		try {
			if (!(await this.deps.enabled().catch(() => false))) return sent;
			const now = this.deps.now?.() ?? Date.now();
			const state = await this.deps.readState();
			state.teams ??= {};
			const teams = (await this.deps.teams()).filter((t) => !t.archived && !t.paused);
			let tokens: Map<string, number> | null = null;
			for (const team of teams) {
				const lead = getTeamLeads(team).find((m) => m.sessionName);
				if (!lead) continue;
				const s: RetroTeamState = (state.teams[team.id] ??= { firstSeenAt: now });
				const slot = currentNightSlot(team.id, now);
				if (slot <= s.firstSeenAt || slot <= (s.slotAt ?? -Infinity)) continue;
				try {
					if (now - slot > C.MAX_LATE_MS) {
						s.slotAt = slot; // the machine was off or asleep through the night
						continue;
					}
					tokens ??= await this.deps.tokens24h(now);
					if ((tokens.get(team.id) ?? 0) < C.MIN_TOKENS_24H) {
						s.slotAt = slot; // the team did not work: nothing to review
						continue;
					}
					const night = nightLabel(slot);
					const paths = await this.deps.writeDigest(team, night, buildRetroDigest(await this.deps.gather(team, night, now)));
					const text = retroMessage(team, night, paths, this.deps.tlSkillsPath, this.deps.agentSkillsPath);
					const ok = await this.deps.deliver(lead.sessionName, text, `${C.SUPERSEDE_KEY_PREFIX}${team.id}`).catch(() => false);
					this.deps.logger?.info('Team retro for a team lead', { teamId: team.id, lead: lead.sessionName, night, delivered: ok });
					if (ok) {
						s.slotAt = slot;
						s.lastSentAt = now;
						sent.push(team.id);
					}
				} catch (err) {
					this.deps.logger?.warn('Team retro failed for a team', { teamId: team.id, error: err instanceof Error ? err.message : String(err) });
				}
			}
			const live = new Set(teams.map((t) => t.id));
			for (const id of Object.keys(state.teams)) if (!live.has(id)) delete state.teams[id];
			await this.deps.writeState(state);
			return sent;
		} finally {
			this.ticking = false;
		}
	}
}

/** Ledger key (session or agent id) → member name, the orchestrator excluded. */
function memberNames(team: Team): Map<string, string> {
	const out = new Map<string, string>();
	for (const m of team.members ?? []) {
		if (m.role === 'orchestrator') continue;
		for (const k of memberLedgerKeys(m)) out.set(k, m.name);
	}
	return out;
}

function oneLine(text: string, max = 100): string {
	const t = (text || '').replace(/\s+/g, ' ').trim();
	return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}
