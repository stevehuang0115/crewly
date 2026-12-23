/**
 * Team-lead delegation: the execution nudge, its counts, and "no member
 * fits" records (crewly#1083, specs/2026-10-04-tl-delegation.md §2, §4).
 *
 * The nudge rides on the Claude Code agent-status hook: each `PostToolUse`
 * reports the tool name, and a lead that edited files
 * {@link TL_DELEGATION_CONSTANTS.EDIT_THRESHOLD} times within
 * {@link TL_DELEGATION_CONSTANTS.WINDOW_MS} gets one note back as hook
 * `additionalContext` — at most once per
 * {@link TL_DELEGATION_CONSTANTS.NUDGE_COOLDOWN_MS}. It never blocks: the
 * tool already ran, and any failure means no note. Shell commands (`Bash`)
 * are counted the same way with their own, much higher threshold
 * ({@link TL_DELEGATION_CONSTANTS.SHELL_THRESHOLD}), so a lead rendering or
 * converting files through the shell is nudged too (§7).
 *
 * Owner work delivered to a lead also carries a one-line roster of the
 * members that are free to take it ({@link buildRosterBlock}, §8).
 *
 * A lead with members is also a dispatcher in two more places: an owner
 * message handed to it mid-turn tells it to stop and answer now, naming the
 * free members ({@link buildLeadOwnerNote}), and a scheduled job delivered
 * to it asks it to hand the work to a member ({@link buildScheduledWorkNote}).
 *
 * @module services/tl-delegation/tl-delegation.service
 */

import * as fs from 'fs';
import * as path from 'path';
import { TL_DELEGATION_CONSTANTS } from '../../constants.js';
import type { Team, TeamMember } from '../../types/index.js';
import { getTeamLeads } from '../../utils/team.utils.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { memberLedgerKeys } from './lead-share.js';

/** A member as the nudge names it. */
export interface NudgeMember {
  name: string;
  role: string;
  /** idle: free now; stopped: starts when assigned; working: busy */
  availability: 'idle' | 'stopped' | 'working';
  /** The member's session keys (session name, agent id), to match its work items */
  sessions?: string[];
}

/** The lead's team, for the nudge. */
export interface LeadContext {
  teamId: string;
  teamName: string;
  /** Members other than the lead(s) */
  members: NudgeMember[];
}

/** Work a lead kept because no member fits. */
export interface KeptWorkRecord {
  at: string;
  /** Lead session */
  session: string;
  teamId?: string;
  reason: string;
  work: string;
  workItemId?: string;
  ticket?: string;
}

/** Per-lead nudge counts. */
export interface NudgeCounts {
  /** Nudges sent */
  count: number;
  /** Nudges followed by a delegation within the follow window */
  followed: number;
  /** Last nudge (epoch ms) */
  lastAt?: number;
  /** A nudge not yet followed (epoch ms), cleared on delegation or when the window passes */
  pendingSince?: number;
  /** Per local day: day key → { count, followed } */
  days?: Record<string, { count: number; followed: number }>;
}

/** Persisted state. */
interface DelegationState {
  version: 1;
  nudges: Record<string, NudgeCounts>;
  records: KeptWorkRecord[];
}

/** Collaborators. */
export interface TlDelegationDeps {
  /** The lead's team, or null when the session is not a team lead (or has nobody to delegate to) */
  leadContext: (session: string) => Promise<LeadContext | null>;
  /**
   * Sessions that hold a live work item (queued / accepted / running /
   * blocked). Default: read from the task pool.
   */
  liveWorkTargets?: () => Promise<ReadonlySet<string>>;
  /** State file (default: CREWLY_HOME/tl-delegation.json) */
  statePath?: string;
  /** Clock (epoch ms) */
  now?: () => number;
  logger?: ComponentLogger;
}

const AVAILABILITY_ORDER: Record<NudgeMember['availability'], number> = { idle: 0, stopped: 1, working: 2 };
const AVAILABILITY_WORDS: Record<NudgeMember['availability'], string> = {
  idle: 'idle',
  stopped: 'stopped — starts when assigned',
  working: 'working',
};

/**
 * Members best placed to take hands-on work: idle first, then stopped, then
 * working; at most {@link TL_DELEGATION_CONSTANTS.NUDGE_MAX_MEMBERS}.
 *
 * @param members - The lead's members
 * @returns Ranked, capped list
 */
export function rankMembersForNudge(members: readonly NudgeMember[]): NudgeMember[] {
  return [...members]
    .sort((a, b) => AVAILABILITY_ORDER[a.availability] - AVAILABILITY_ORDER[b.availability])
    .slice(0, TL_DELEGATION_CONSTANTS.NUDGE_MAX_MEMBERS);
}

/**
 * A member as a note names it: `Dex (developer, stopped — starts when assigned)`.
 *
 * @param m - Member
 * @returns Phrase
 */
function memberPhrase(m: NudgeMember): string {
  return `${m.name} (${m.role}, ${AVAILABILITY_WORDS[m.availability]})`;
}

/**
 * What every execution nudge says after its opening sentence: who to hand
 * the work to, and how.
 *
 * @param members - The lead's members
 * @returns Advice
 */
function nudgeAdvice(members: readonly NudgeMember[]): string {
  const named = rankMembersForNudge(members).map(memberPhrase).join(', ');
  return (
    `As team lead, hand hands-on work to a member: ${named}. ` +
    'Any member can do any work that needs no special account, tool or permission — role is a preference, not a limit. ' +
    'Delegate with delegate-task (pass --thread <key> for an owner request, so the member answers the owner in that thread; without it the result comes back to you). ' +
    'Keep it only if the change is tiny, every member is busy, or it needs your own judgment — then record why: ' +
    'delegate-task --no-member-fits "<what is missing>" --task "<the work>".'
  );
}

/**
 * The nudge text (English harness text).
 *
 * @param edits - Edits counted in the window
 * @param members - The lead's members
 * @returns Note
 */
export function buildNudgeText(edits: number, members: readonly NudgeMember[]): string {
  const minutes = Math.round(TL_DELEGATION_CONSTANTS.WINDOW_MS / 60000);
  return `${TL_DELEGATION_CONSTANTS.NUDGE_TAG} You have edited files ${edits} times in the last ${minutes} minutes. ${nudgeAdvice(members)}`;
}

/**
 * The nudge text for shell work (English harness text): the same members
 * and advice as {@link buildNudgeText}, opened with the command count.
 *
 * @param commands - Shell commands counted in the window
 * @param members - The lead's members
 * @returns Note
 */
export function buildShellNudgeText(commands: number, members: readonly NudgeMember[]): string {
  const minutes = Math.round(TL_DELEGATION_CONSTANTS.WINDOW_MS / 60000);
  return `${TL_DELEGATION_CONSTANTS.NUDGE_TAG} You have run ${commands} commands in the last ${minutes} minutes. ${nudgeAdvice(members)}`;
}

/**
 * The members that can take work right now: idle or stopped, and holding no
 * live work item. Idle first, then stopped; at most
 * {@link TL_DELEGATION_CONSTANTS.NUDGE_MAX_MEMBERS}.
 *
 * @param members - The lead's members
 * @param liveWorkTargets - Sessions that hold a live work item
 * @returns Free members, ranked and capped
 */
export function freeMembers(members: readonly NudgeMember[], liveWorkTargets: ReadonlySet<string>): NudgeMember[] {
  return rankMembersForNudge(
    members.filter((m) => m.availability !== 'working' && !(m.sessions ?? []).some((s) => liveWorkTargets.has(s))),
  );
}

/**
 * The roster block appended to owner work delivered to a team lead
 * (English harness text): who is free now and how to hand the work over.
 *
 * @param members - The lead's members
 * @param liveWorkTargets - Sessions that hold a live work item
 * @returns The block, or null when no member is free
 *
 * @example
 * ```typescript
 * buildRosterBlock([{ name: 'Dex', role: 'developer', availability: 'stopped' }], new Set());
 * // '[TEAM] Free now: Dex (developer, stopped — starts when assigned). Hand hands-on work to …'
 * ```
 */
export function buildRosterBlock(members: readonly NudgeMember[], liveWorkTargets: ReadonlySet<string>): string | null {
  const free = freeMembers(members, liveWorkTargets);
  if (free.length === 0) return null;
  return (
    `${TL_DELEGATION_CONSTANTS.ROSTER_TAG} Free now: ${free.map(memberPhrase).join(', ')}. ` +
    'Hand hands-on work to a member with delegate-task --thread <key>; keep it only for lead-level work, and then record why: ' +
    'delegate-task --no-member-fits "<what is missing>" --task "<the work>".'
  );
}

/**
 * What an owner message handed to a busy team lead at a tool boundary says
 * (English harness text, without the note's tag): stop and answer the owner
 * now — a real answer, or "X is on it" after handing the request to a named
 * free member — before going back to the other work. The reminder (shown
 * once, when the first hand-over went unanswered) is firmer and says how
 * long the owner has waited.
 *
 * @param free - Members free to take the request (may be empty)
 * @param opts - `reminder`: the message was already shown once; `waitedMinutes`: since the owner wrote
 * @returns The text
 *
 * @example
 * ```typescript
 * buildLeadOwnerNote([{ name: 'Mia', role: 'developer', availability: 'idle' }], { reminder: false, waitedMinutes: 0 });
 * // 'The owner wrote to you while you were working. You are the team lead: stop and answer the owner now, …'
 * ```
 */
export function buildLeadOwnerNote(free: readonly NudgeMember[], opts: { reminder: boolean; waitedMinutes: number }): string {
  const names = free.map(memberPhrase).join(', ');
  const example = free.length > 0 ? `"${free[0].name} is on it"` : '';
  if (opts.reminder) {
    const waited = opts.waitedMinutes === 1 ? '1 minute' : `${opts.waitedMinutes} minutes`;
    return (
      `Second notice. The owner has waited ${waited} and you have not answered this message. ` +
      'Stop your other work now. Your next step must be a reply to the owner, in the conversation the message came from. ' +
      (free.length > 0
        ? `Say what you know in one or two sentences. Or hand the request to a free member with delegate-task --thread <key> and tell the owner who has it, for example ${example}. Free now: ${names}. `
        : 'Say what you know in one or two sentences. ') +
      'Do nothing else first.'
    );
  }
  return (
    'The owner wrote to you while you were working. ' +
    'You are the team lead: stop and answer the owner now, in the conversation the message came from, before you go back to your other work. ' +
    (free.length > 0
      ? `Give a real answer. Or hand the request to a free member with delegate-task --thread <key>, then tell the owner who has it, for example ${example}. Free now: ${names}.`
      : 'Give a real answer, even a short one.')
  );
}

/**
 * The note added to a scheduled job (cron task or trigger) delivered to a
 * team lead (English harness text): it is routine work, so a member does it
 * and the lead reviews.
 *
 * @param free - Members free to take the job (at least one)
 * @returns The note
 *
 * @example
 * ```typescript
 * buildScheduledWorkNote([{ name: 'Mia', role: 'developer', availability: 'idle' }]);
 * // '[TEAM] This is a routine scheduled job, and you are the team lead. Claim it, then hand the work to a member …'
 * ```
 */
export function buildScheduledWorkNote(free: readonly NudgeMember[]): string {
  return (
    `${TL_DELEGATION_CONSTANTS.ROSTER_TAG} This is a routine scheduled job, and you are the team lead. ` +
    'Claim it, then hand the work to a member with delegate-task and review the result. ' +
    `Free now: ${free.map(memberPhrase).join(', ')}. ` +
    'Do it yourself only if it takes a few minutes or truly needs you.'
  );
}

/**
 * Local date key (YYYY-MM-DD).
 *
 * @param ms - Epoch ms
 * @returns Day key
 */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Trim a free-text field to one line within the cap.
 *
 * @param text - Any text
 * @returns One line, capped
 */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const max = TL_DELEGATION_CONSTANTS.MAX_TEXT_CHARS;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Nudge bookkeeping and kept-work records.
 */
export class TlDelegationService {
  private static instance: TlDelegationService | null = null;

  private readonly deps: TlDelegationDeps;
  private readonly statePath: string;
  private readonly now: () => number;
  private readonly logger: ComponentLogger;
  /** session → recent edit times (epoch ms), in-memory only */
  private readonly edits = new Map<string, number[]>();
  /** session → recent shell command times (epoch ms), in-memory only */
  private readonly shells = new Map<string, number[]>();
  /** lead session → when its last roster block was built (epoch ms), in-memory only */
  private readonly rosterAt = new Map<string, number>();
  private state: DelegationState | null = null;
  private writing: Promise<void> = Promise.resolve();

  /**
   * @param deps - Collaborators
   */
  constructor(deps: TlDelegationDeps) {
    this.deps = deps;
    this.statePath = deps.statePath ?? path.join(getCrewlyHomePath(), TL_DELEGATION_CONSTANTS.STATE_FILENAME);
    this.now = deps.now ?? (() => Date.now());
    this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('TlDelegation');
  }

  /**
   * The process instance (built from the team store on first use).
   *
   * @returns Service
   */
  static getInstance(): TlDelegationService {
    if (!TlDelegationService.instance) {
      TlDelegationService.instance = new TlDelegationService({ leadContext: cachedLeadContext() });
    }
    return TlDelegationService.instance;
  }

  /**
   * Replace (tests) or clear the process instance.
   *
   * @param service - New instance, or null
   */
  static setInstance(service: TlDelegationService | null): void {
    TlDelegationService.instance = service;
  }

  /**
   * A tool call finished in `session`. Returns the nudge to show the agent,
   * or null. Never throws.
   *
   * @param session - Agent session
   * @param toolName - Claude Code tool name
   * @returns Nudge text, or null
   */
  async observeToolUse(session: string, toolName: string): Promise<string | null> {
    try {
      const isEdit = TL_DELEGATION_CONSTANTS.EDIT_TOOLS.includes(toolName);
      const isShell = !isEdit && TL_DELEGATION_CONSTANTS.SHELL_TOOLS.includes(toolName);
      if (!isEdit && !isShell) return null;
      const log = isEdit ? this.edits : this.shells;
      const now = this.now();
      const recent = (log.get(session) ?? []).filter((t) => now - t < TL_DELEGATION_CONSTANTS.WINDOW_MS);
      recent.push(now);
      log.set(session, recent);
      if (recent.length < (isEdit ? TL_DELEGATION_CONSTANTS.EDIT_THRESHOLD : TL_DELEGATION_CONSTANTS.SHELL_THRESHOLD)) return null;
      const state = this.load();
      const counts = state.nudges[session];
      if (counts?.lastAt !== undefined && now - counts.lastAt < TL_DELEGATION_CONSTANTS.NUDGE_COOLDOWN_MS) return null;
      const lead = await this.deps.leadContext(session);
      if (!lead || lead.members.length === 0) {
        // Not a lead: stop counting for it until the window passes.
        log.set(session, []);
        return null;
      }
      // Shell work is nudged only when somebody could take it right now: a
      // lead's own skills are shell commands too, so the count alone says less.
      if (isShell && !lead.members.some((m) => m.availability !== 'working')) return null;
      const text = isEdit ? buildNudgeText(recent.length, lead.members) : buildShellNudgeText(recent.length, lead.members);
      // One nudge covers both kinds of work (they share the cooldown).
      this.edits.set(session, []);
      this.shells.set(session, []);
      const next: NudgeCounts = { ...(counts ?? { count: 0, followed: 0 }) };
      next.count += 1;
      next.lastAt = now;
      next.pendingSince = now;
      const day = localDayKey(now);
      const days = { ...(next.days ?? {}) };
      days[day] = { count: (days[day]?.count ?? 0) + 1, followed: days[day]?.followed ?? 0 };
      next.days = pruneDays(days, now);
      state.nudges[session] = next;
      this.save();
      this.logger.info('Team lead nudged to delegate', { session, teamId: lead.teamId, ...(isEdit ? { edits: recent.length } : { commands: recent.length }) });
      return text;
    } catch (err) {
      this.logger.debug('Nudge check failed — no nudge', { session, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * A work item was delegated. Counts as following a nudge when the
   * delegator was nudged within {@link TL_DELEGATION_CONSTANTS.FOLLOW_WINDOW_MS}.
   * The delegator's shell-command count starts over: it is handing work out.
   *
   * @param delegator - Delegating session
   * @param target - Target session
   * @returns True when it followed a nudge
   */
  recordDelegation(delegator: string | undefined, target: string | undefined): boolean {
    try {
      if (!delegator || !target || delegator === target) return false;
      this.shells.delete(delegator);
      const state = this.load();
      const counts = state.nudges[delegator];
      if (!counts?.pendingSince) return false;
      const now = this.now();
      if (now - counts.pendingSince > TL_DELEGATION_CONSTANTS.FOLLOW_WINDOW_MS) {
        delete counts.pendingSince;
        this.save();
        return false;
      }
      counts.followed += 1;
      const day = localDayKey(counts.pendingSince);
      if (counts.days?.[day]) counts.days[day].followed += 1;
      delete counts.pendingSince;
      this.save();
      this.logger.info('Team lead delegated after a nudge', { delegator, target });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The roster block for owner work about to be delivered to `session`:
   * only for a team lead with at least one member free right now (idle or
   * stopped, no live work item), at most once per lead per
   * {@link TL_DELEGATION_CONSTANTS.ROSTER_COOLDOWN_MS}. Never throws and
   * never holds the delivery up: any failure, or a lookup slower than
   * {@link TL_DELEGATION_CONSTANTS.ROSTER_TIMEOUT_MS}, means no block.
   *
   * @param session - Receiving agent session
   * @returns The block, or null
   */
  async rosterBlockFor(session: string): Promise<string | null> {
    try {
      const now = this.now();
      const last = this.rosterAt.get(session);
      if (last !== undefined && now - last < TL_DELEGATION_CONSTANTS.ROSTER_COOLDOWN_MS) return null;
      const lead = await this.leadWithFreeMembers(session);
      const block = lead ? buildRosterBlock(lead.free, new Set()) : null;
      if (!block) return null;
      this.rosterAt.set(session, now);
      this.logger.info('Team roster added to owner work for a lead', { session });
      return block;
    } catch (err) {
      this.logger.debug('Roster block failed — delivering without it', { session, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * What to tell `session` about an owner message handed to it at a tool
   * boundary while it works: only for a team lead with at least one member.
   * The first hand-over says to stop and answer now (a real answer, or
   * "X is on it" after handing it to a named free member); the reminder —
   * the queue shows an unanswered message once more after
   * `OWNER_HOOK_MESSAGE_CONSTANTS.RESURFACE_AFTER_MS`, at most
   * `OWNER_HOOK_MESSAGE_CONSTANTS.MAX_SURFACES` times in all — is firmer
   * and is logged. Never throws; any failure or a slow lookup means null,
   * and the note keeps its usual wording.
   *
   * @param session - The agent the owner message is handed to
   * @param message - Times it was shown (1 = first) and when the owner's message was queued (epoch ms)
   * @returns The text (no tag), or null for anyone who is not a lead with members
   */
  async ownerAnswerNoteFor(session: string, message: { surfaceCount: number; queuedAt: number }): Promise<string | null> {
    try {
      const lead = await this.leadWithFreeMembers(session);
      if (!lead) return null;
      const reminder = message.surfaceCount > 1;
      const waitedMinutes = Math.max(1, Math.round((this.now() - message.queuedAt) / 60000));
      const text = buildLeadOwnerNote(lead.free, { reminder, waitedMinutes });
      if (reminder) {
        this.logger.info('Team lead reminded: owner message still unanswered', { session, teamId: lead.teamId, waitedMinutes, surfaceCount: message.surfaceCount, free: lead.free.length });
      } else {
        this.logger.info('Team lead told to answer the owner now', { session, teamId: lead.teamId, free: lead.free.length });
      }
      return text;
    } catch (err) {
      this.logger.debug('Lead owner note failed — the usual note goes', { session, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * The note for a scheduled job (cron task or trigger) about to be
   * delivered to `session`: only for a team lead with at least one member
   * free right now. The job stays with the lead; the note asks it to hand
   * the work on. Never throws; any failure or a slow lookup means null.
   *
   * @param session - Receiving agent session
   * @param workItemId - The scheduled work item (for the log)
   * @returns The note, or null
   */
  async scheduledWorkNoteFor(session: string, workItemId?: string): Promise<string | null> {
    try {
      const lead = await this.leadWithFreeMembers(session);
      if (!lead || lead.free.length === 0) return null;
      this.logger.info('Scheduled job for a lead: delegation note added', { session, teamId: lead.teamId, ...(workItemId ? { workItemId } : {}), free: lead.free.length });
      return buildScheduledWorkNote(lead.free);
    } catch (err) {
      this.logger.debug('Scheduled-job note failed — delivering without it', { session, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * The team `session` leads and its members free right now (idle or
   * stopped, no live work item). Null when it is not a lead with members,
   * or when the lookup takes longer than
   * {@link TL_DELEGATION_CONSTANTS.ROSTER_TIMEOUT_MS} (a delivery never
   * waits for it).
   *
   * @param session - Agent session
   * @returns Team id and free members (ranked, capped), or null
   */
  private async leadWithFreeMembers(session: string): Promise<{ teamId: string; free: NudgeMember[] } | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), TL_DELEGATION_CONSTANTS.ROSTER_TIMEOUT_MS);
        timer.unref?.();
      });
      const build = (async (): Promise<{ teamId: string; free: NudgeMember[] } | null> => {
        const lead = await this.deps.leadContext(session);
        if (!lead || lead.members.length === 0) return null;
        const live = await (this.deps.liveWorkTargets ?? liveWorkTargetsFromPool)();
        return { teamId: lead.teamId, free: freeMembers(lead.members, live) };
      })();
      // A lookup that loses the race may still reject later: swallow it.
      build.catch(() => undefined);
      return await Promise.race([build, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Record work a lead keeps because no member fits.
   *
   * @param input - Lead session, team, reason, work, optional work item / ticket
   * @returns The stored record
   */
  recordKeptWork(input: { session: string; teamId?: string; reason: string; work: string; workItemId?: string; ticket?: string }): KeptWorkRecord {
    const record: KeptWorkRecord = {
      at: new Date(this.now()).toISOString(),
      session: input.session,
      ...(input.teamId ? { teamId: input.teamId } : {}),
      reason: oneLine(input.reason),
      work: oneLine(input.work),
      ...(input.workItemId ? { workItemId: input.workItemId } : {}),
      ...(input.ticket ? { ticket: input.ticket } : {}),
    };
    const state = this.load();
    state.records.push(record);
    if (state.records.length > TL_DELEGATION_CONSTANTS.MAX_RECORDS) {
      state.records.splice(0, state.records.length - TL_DELEGATION_CONSTANTS.MAX_RECORDS);
    }
    this.save();
    this.logger.info('Team lead kept work: no member fits', { session: input.session, teamId: input.teamId });
    return record;
  }

  /**
   * Kept-work records since a time, optionally for one team or set of sessions.
   *
   * @param sinceMs - Lower bound (epoch ms)
   * @param filter - Team id and/or lead sessions (either matches)
   * @returns Records, oldest first
   */
  keptWorkSince(sinceMs: number, filter?: { teamId?: string; sessions?: readonly string[] }): KeptWorkRecord[] {
    const sessions = new Set(filter?.sessions ?? []);
    return this.load().records.filter((r) => {
      if ((Date.parse(r.at) || 0) < sinceMs) return false;
      if (!filter) return true;
      return (filter.teamId !== undefined && r.teamId === filter.teamId) || sessions.has(r.session);
    });
  }

  /**
   * Nudge counts of some sessions: all-time, and for one local day.
   *
   * @param sessions - Lead sessions
   * @param dayMs - A time on the day to report (default: now)
   * @returns Totals and that day's numbers
   */
  nudgeCounts(sessions: readonly string[], dayMs?: number): { total: { count: number; followed: number }; day: { count: number; followed: number } } {
    const state = this.load();
    const day = localDayKey(dayMs ?? this.now());
    const out = { total: { count: 0, followed: 0 }, day: { count: 0, followed: 0 } };
    for (const s of new Set(sessions)) {
      const c = state.nudges[s];
      if (!c) continue;
      out.total.count += c.count;
      out.total.followed += c.followed;
      out.day.count += c.days?.[day]?.count ?? 0;
      out.day.followed += c.days?.[day]?.followed ?? 0;
    }
    return out;
  }

  /** Wait for pending writes (tests, shutdown). */
  async flush(): Promise<void> {
    await this.writing;
  }

  /**
   * Load the state once (a missing or broken file starts empty).
   *
   * @returns State
   */
  private load(): DelegationState {
    if (this.state) return this.state;
    let parsed: Partial<DelegationState> | null = null;
    try {
      parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as Partial<DelegationState>;
    } catch {
      parsed = null;
    }
    this.state = {
      version: 1,
      nudges: parsed && typeof parsed.nudges === 'object' && parsed.nudges ? parsed.nudges : {},
      records: Array.isArray(parsed?.records) ? parsed.records : [],
    };
    return this.state;
  }

  /** Write the state (serialized, best-effort). */
  private save(): void {
    const snapshot = JSON.stringify(this.state, null, 2);
    this.writing = this.writing
      .then(async () => {
        await fs.promises.mkdir(path.dirname(this.statePath), { recursive: true });
        const tmp = `${this.statePath}.tmp`;
        await fs.promises.writeFile(tmp, snapshot, 'utf8');
        await fs.promises.rename(tmp, this.statePath);
      })
      .catch((err) => {
        this.logger.warn('Could not save team-lead delegation state', { error: err instanceof Error ? err.message : String(err) });
      });
  }
}

/**
 * Keep only the last 14 days of per-day counts.
 *
 * @param days - Day key → counts
 * @param now - Clock
 * @returns Pruned map
 */
function pruneDays(days: Record<string, { count: number; followed: number }>, now: number): Record<string, { count: number; followed: number }> {
  const oldest = localDayKey(now - 14 * 24 * 60 * 60 * 1000);
  return Object.fromEntries(Object.entries(days).filter(([k]) => k >= oldest));
}

/**
 * The availability of a member, as the nudge words it.
 *
 * @param m - Member
 * @returns Availability
 */
export function memberAvailability(m: Pick<TeamMember, 'agentStatus' | 'workingStatus'>): NudgeMember['availability'] {
  if (m.agentStatus === 'inactive' || m.agentStatus === 'suspended') return 'stopped';
  return m.workingStatus === 'in_progress' ? 'working' : 'idle';
}

/**
 * The lead context of a session among teams: the team it leads, with its
 * other members. Null when it leads no team with other members.
 *
 * @param teams - Teams
 * @param session - Agent session
 * @returns Context, or null
 */
export function leadContextFromTeams(teams: readonly Team[], session: string): LeadContext | null {
  for (const team of teams) {
    if ((team as Team & { archived?: boolean }).archived) continue;
    const leads = getTeamLeads(team);
    if (!leads.some((l) => memberLedgerKeys(l).includes(session))) continue;
    const leadIds = new Set(leads.map((l) => l.id));
    const members = (team.members ?? [])
      .filter((m) => !leadIds.has(m.id) && m.role !== 'orchestrator')
      .map((m) => ({ name: m.name, role: String(m.role), availability: memberAvailability(m), sessions: memberLedgerKeys(m) }));
    if (members.length === 0) continue;
    return { teamId: team.id, teamName: team.name, members };
  }
  return null;
}

/**
 * Lead context from the team store, cached per session for a minute (the
 * hook calls this on every file edit).
 *
 * @returns Lookup
 */
function cachedLeadContext(): (session: string) => Promise<LeadContext | null> {
  const cache = new Map<string, { at: number; value: LeadContext | null }>();
  const TTL = 60 * 1000;
  return async (session) => {
    const hit = cache.get(session);
    if (hit && Date.now() - hit.at < TTL) return hit.value;
    const { StorageService } = await import('../core/storage.service.js');
    const teams = await StorageService.getInstance().getTeams().catch(() => [] as Team[]);
    const value = leadContextFromTeams(teams, session);
    cache.set(session, { at: Date.now(), value });
    return value;
  };
}

/**
 * Sessions that hold a live work item, from the task pool.
 *
 * @returns Target sessions of queued / accepted / running / blocked items
 */
async function liveWorkTargetsFromPool(): Promise<ReadonlySet<string>> {
  const { TaskPoolService } = await import('../task-pool/task-pool.service.js');
  const items = await TaskPoolService.getInstance().getAllItems();
  const live = new Set<string>();
  for (const item of items) {
    if (item.target && TL_DELEGATION_CONSTANTS.LIVE_WORK_STATUSES.includes(item.status)) live.add(item.target);
  }
  return live;
}
