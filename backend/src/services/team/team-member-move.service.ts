/**
 * Move an existing agent from one team to another
 * (specs/2026-11-27-move-team-member.md).
 *
 * The member keeps its identity: id, agent id / session name, name, role and
 * runtime/model settings. Memory and agent directories are keyed by session
 * name and are not touched. Records that belong to the member follow it;
 * records that belong to a team stay with that team.
 *
 * Not to be confused with `services/team-move`, which moves a whole team to
 * another machine.
 *
 * @module services/team/team-member-move
 */

import { ORCHESTRATOR_SESSION_NAME } from '../../constants.js';
import type { Team, TeamMember } from '../../types/index.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import { isSpecManaged, type Trigger } from '../../types/v2/trigger.types.js';
import { memberAgentId, resolveMemberSessionName } from '../../utils/member-session-name.utils.js';
import { getTeamLeadIds, getTeamLeads } from '../../utils/team.utils.js';
import { isOpenWorkItem } from '../team-move/team-move-select.js';

/** Team id of the built-in orchestrator team, which nobody moves in or out of. */
const ORCHESTRATOR_TEAM_ID = 'orchestrator';

/** Times the two team configs are re-checked after the move. */
const SETTLE_ATTEMPTS = 3;

/** What the member's session is doing right now. */
export type MemberRunState = 'stopped' | 'idle' | 'busy' | 'starting';

/** Why a move was refused; nothing was changed. */
export type MoveRefusalCode =
  | 'source_not_found'
  | 'target_not_found'
  | 'member_not_found'
  | 'same_team'
  | 'already_in_target'
  | 'target_archived'
  | 'orchestrator'
  | 'member_is_lead'
  | 'member_is_temporary'
  | 'member_busy'
  | 'invalid_parent';

/** A move that must not happen. */
export class MoveRefusedError extends Error {
  /**
   * @param code - Machine-readable reason
   * @param message - What to tell the caller
   * @param status - HTTP status
   */
  constructor(readonly code: MoveRefusalCode, message: string, readonly status: number = 409) {
    super(message);
    this.name = 'MoveRefusedError';
  }
}

/** The stores a move reads and writes. */
export interface MoveMemberDeps {
  storage: {
    getTeams(): Promise<Team[]>;
    /**
     * Change one team on a copy read under the team's lock (`StorageService.updateTeam`).
     * Every write of the move goes through it, so none is made from a copy
     * that was read before somebody else changed the team.
     */
    updateTeam(teamId: string, mutate: (team: Team) => void | boolean | Promise<void | boolean>): Promise<Team | null>;
    getMemberPrompt(teamId: string, memberId: string): Promise<string | null>;
    removeMemberPrompt(teamId: string, memberId: string): Promise<void>;
  };
  /** What the member's session is doing */
  runState(member: TeamMember, sessionName: string): Promise<MemberRunState>;
  workItems: {
    getAllItems(): Promise<WorkItem[]>;
    patchMetadata(workItemId: string, key: string, value: unknown): Promise<WorkItem | null>;
  };
  /**
   * Make the member a lead of a team that holds it (the set-team-lead path):
   * `set` = THE lead, `add` = one more lead.
   */
  makeLead(team: Team, memberId: string, mode: MoveLeadMode): Promise<unknown>;
  /** Absent when the trigger engine is not running */
  triggers?: {
    list(): Trigger[];
    moveToTeam(id: string, teamId: string): Promise<boolean>;
  };
  cron: { moveMemberTasks(session: string, fromTeamId: string, toTeamId: string): Promise<string[]> };
  /** Absent when owner decisions are not set up */
  decisions?: { reassignTeam(sessions: ReadonlySet<string>, fromTeamId: string, toTeamId: string): Promise<string[]> };
  sessionState: { setTeamId(sessionName: string, teamId: string): boolean };
  /** Project tickets. Absent when the ticket service is not set up */
  tickets?: {
    projects(): Promise<Array<{ id: string; name: string; path: string }>>;
    list(projectPath: string): Promise<Array<{ id: string; status: string; assignee?: string | null; team?: string | null }>>;
    setTeam(projectPath: string, ticketId: string, teamId: string, note: string): Promise<unknown>;
  };
}

/** How `asLead` changes the target's leads: replace them, or join them. */
export type MoveLeadMode = 'set' | 'add';

/** Ticket statuses that no longer need a team to work them. */
const CLOSED_TICKET_STATUSES: ReadonlySet<string> = new Set(['done', 'cancelled']);

/** What to move. */
export interface MoveMemberInput {
  fromTeamId: string;
  memberId: string;
  toTeamId: string;
  /** Move the source team's lead anyway */
  allowLead?: boolean;
  /**
   * Make the member the lead of the target team after the move. A source lead
   * then needs no `allowLead` as long as the source keeps another lead.
   */
  asLead?: boolean;
  /**
   * With `asLead`: `set` (default) makes the member THE lead, replacing the
   * target's leads; `add` makes it one more lead and keeps them.
   */
  leadMode?: MoveLeadMode;
  /**
   * Who the member reports to in the target. Must be a member of the target.
   * Without it the member reports to the lead of a hierarchical target and to
   * nobody elsewhere. Not combined with `asLead`.
   */
  parentMemberId?: string;
}

/** What a move did. */
export interface MoveMemberResult {
  member: { id: string; name: string; role: string; sessionName: string };
  from: { id: string; name: string };
  to: { id: string; name: string };
  /** True when `asLead` was asked and the member now leads the target */
  leadOfTarget: boolean;
  /** The running session still has the old team's context until it restarts */
  restartRequired: boolean;
  /**
   * True when the member was already listed in the target (an earlier move
   * that did not finish, or a stale write that put it back into the source):
   * this call took it out of the source and brought its records over.
   */
  resumed: boolean;
  updated: {
    workItems: string[];
    triggers: string[];
    cronTasks: string[];
    decisions: string[];
    /** Open tickets assigned to the member whose team is now the target */
    tickets: string[];
    sessionState: boolean;
  };
  /** Things the caller should look at */
  warnings: string[];
}

/** One move at a time: two interleaved moves could each undo the other. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Move a member to another team.
 *
 * The target config is written first, then the source; if the second write
 * fails, the first is undone, so the member is never lost and does not stay in
 * both. Each write changes the team as stored at that moment
 * (`storage.updateTeam`), never a copy read earlier. Record updates run after
 * the move; one that fails becomes a warning.
 *
 * A member that is already listed in the target under the same id and session
 * is not refused: the call finishes that move (out of the source, records
 * brought over), so a member in two teams is repaired by moving it again.
 *
 * @param deps - Stores
 * @param input - Member, source and target
 * @returns What moved and what changed
 * @throws {MoveRefusedError} when the move must not happen (nothing changed)
 * @throws {Error} when a team config could not be written
 *
 * @example
 * ```typescript
 * await moveTeamMember(deps, { fromTeamId: 'a', memberId: 'm1', toTeamId: 'b' });
 * ```
 */
export function moveTeamMember(deps: MoveMemberDeps, input: MoveMemberInput): Promise<MoveMemberResult> {
  const run = queue.then(() => performMove(deps, input));
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Read one team fresh from storage.
 *
 * @param deps - Stores
 * @param teamId - Team id
 * @returns The team, or undefined
 */
async function readTeam(deps: MoveMemberDeps, teamId: string): Promise<Team | undefined> {
  return (await deps.storage.getTeams()).find((t) => t.id === teamId);
}

/**
 * The checks that need no I/O beyond the two teams.
 *
 * @param source - Source team
 * @param target - Target team
 * @param member - Member in the source
 * @param sessionName - Its permanent session name
 * @param intent - `allowLead` / `asLead` from the request
 * @returns True when the target already lists this same agent: the move is resumed
 * @throws {MoveRefusedError}
 */
function assertMovable(source: Team, target: Team, member: TeamMember, sessionName: string, intent: Pick<MoveMemberInput, 'allowLead' | 'asLead' | 'parentMemberId'>): boolean {
  if (sessionName === ORCHESTRATOR_SESSION_NAME) {
    throw new MoveRefusedError('orchestrator', 'The orchestrator cannot be moved.');
  }
  if (target.archived) {
    throw new MoveRefusedError('target_archived', `Team "${target.name}" is archived. Restore it first.`);
  }
  const sameId = target.members.find((m) => m.id === member.id);
  const sameSession = target.members.find((m) => resolveMemberSessionName(target.name, m) === sessionName);
  if (sameId && sameId === sameSession) {
    // The same agent, listed in both teams: finish the move. None of the
    // checks below may stand in the way of taking it out of the source.
    return true;
  }
  if (sameId || sameSession) {
    const other = (sameId ?? sameSession) as TeamMember;
    throw new MoveRefusedError(
      'already_in_target',
      `"${target.name}" already has a different entry (${other.name}) with the same ${sameId ? 'member id' : 'session name'} as ${member.name} of "${source.name}". ` +
        'Nothing was changed. Do not delete either one: deleting a member stops its session and removes its agent files. Compare the two entries in the team configs and correct the wrong one.',
    );
  }
  if (member.temporary) {
    throw new MoveRefusedError('member_is_temporary', `${member.name} is a temporary member of "${source.name}". Remove it, or have the owner make it permanent first.`);
  }
  const targetNamesItLead = Boolean(target.leaderIds?.includes(member.id) || target.leaderId === member.id);
  const leads = getTeamLeadIds(source);
  // A co-lead leaving to lead the target: the source is not left without one.
  const leavesALead = intent.asLead === true && leads.some((id) => id !== member.id);
  if (leads.includes(member.id) && !targetNamesItLead && !leavesALead && intent.allowLead !== true) {
    throw new MoveRefusedError(
      'member_is_lead',
      `${member.name} leads "${source.name}". Give the team another lead first (set-team-lead), or pass allowLead to move the lead anyway.`,
    );
  }
  const parentId = intent.parentMemberId;
  if (parentId !== undefined) {
    if (intent.asLead === true) {
      throw new MoveRefusedError('invalid_parent', 'A member that moves in as lead reports to nobody; leave out parentMemberId or asLead.', 400);
    }
    if (parentId === member.id || !target.members.some((m) => m.id === parentId)) {
      throw new MoveRefusedError('invalid_parent', `"${target.name}" has no member "${parentId}" for ${member.name} to report to.`, 400);
    }
  }
  return false;
}

/**
 * Take a member out of a team, including the references other members hold.
 *
 * @param team - Team (mutated)
 * @param memberId - Member id
 * @returns Names of members that reported to it
 */
function detach(team: Team, memberId: string): string[] {
  const orphaned: string[] = [];
  team.members = team.members.filter((m) => m.id !== memberId);
  for (const m of team.members) {
    if (m.subordinateIds?.includes(memberId)) m.subordinateIds = m.subordinateIds.filter((id) => id !== memberId);
    if (m.parentMemberId === memberId) {
      delete m.parentMemberId;
      orphaned.push(m.name);
    }
  }
  if (team.leaderIds) team.leaderIds = team.leaderIds.filter((id) => id !== memberId);
  if (team.leaderId === memberId) team.leaderId = team.leaderIds?.[0];
  // No explicit lead left: drop both fields so the role rule decides again,
  // instead of an empty list next to a stale single id.
  if (team.leaderIds && team.leaderIds.length === 0) delete team.leaderIds;
  if (team.leaderId === undefined) delete team.leaderId;
  team.updatedAt = new Date().toISOString();
  return orphaned;
}

/**
 * The member entry as the target stores it: the same entry, with the fields
 * that pointed into the source team replaced.
 *
 * @param member - Entry from the source
 * @param source - Source team
 * @param target - Target team
 * @param prompt - The member's stored prompt
 * @returns New entry
 */
function entryForTarget(member: TeamMember, source: Team, target: Team, prompt: string): TeamMember {
  const entry: TeamMember = {
    ...member,
    // Pin the permanent id from the SOURCE team's name. Saved without it, the
    // target would derive a new one from its own name and the agent would lose
    // its memory.
    agentId: memberAgentId(source.name, member),
    // Only the generated sentence names the team; a custom prompt is kept as written.
    systemPrompt: prompt.replace(
      `You are ${member.name}, a ${member.role} on the ${source.name} team.`,
      `You are ${member.name}, a ${member.role} on the ${target.name} team.`,
    ),
    updatedAt: new Date().toISOString(),
  };
  const hadHierarchy = entry.parentMemberId !== undefined || entry.hierarchyLevel !== undefined || entry.canDelegate !== undefined || entry.subordinateIds !== undefined;
  delete entry.parentMemberId;
  delete entry.subordinateIds;
  const namedLead = Boolean(target.leaderIds?.includes(entry.id) || target.leaderId === entry.id);
  if (!namedLead && hadHierarchy) {
    delete entry.hierarchyLevel;
    delete entry.canDelegate;
  }
  return entry;
}

/**
 * Put the member into the target: under `parentId` when one is given, else,
 * on a hierarchical team, under its lead.
 *
 * @param target - Target team (mutated)
 * @param entry - Member entry (mutated)
 * @param parentId - Member of the target it reports to
 */
function attach(target: Team, entry: TeamMember, parentId?: string): void {
  const namedLead = Boolean(target.leaderIds?.includes(entry.id) || target.leaderId === entry.id);
  const asked = parentId ? target.members.find((m) => m.id === parentId && m.id !== entry.id) : undefined;
  const parent = asked ?? (target.hierarchical && !namedLead ? getTeamLeads(target)[0] : undefined);
  if (parent) {
    entry.parentMemberId = parent.id;
    if (target.hierarchical) {
      entry.hierarchyLevel = (parent.hierarchyLevel ?? 1) + 1;
      entry.canDelegate = false;
    }
    parent.subordinateIds = [...new Set([...(parent.subordinateIds ?? []), entry.id])];
  } else {
    // Whatever the entry carried pointed into another team.
    delete entry.parentMemberId;
  }
  target.members.push(entry);
  target.updatedAt = new Date().toISOString();
}

/**
 * Make sure the member is in the target and not in the source, on fresh reads.
 * (A save that carries an out-of-date member list no longer undoes a move —
 * `StorageService.saveTeam` merges membership — so this is a last check.)
 *
 * @param deps - Stores
 * @param input - Move
 * @param entry - Entry as stored in the target
 * @returns True when both configs are right
 */
async function settle(deps: MoveMemberDeps, input: MoveMemberInput, entry: TeamMember): Promise<boolean> {
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
    const source = await readTeam(deps, input.fromTeamId);
    const target = await readTeam(deps, input.toTeamId);
    const inSource = Boolean(source?.members.some((m) => m.id === entry.id));
    const inTarget = Boolean(target?.members.some((m) => m.id === entry.id));
    if (!inSource && inTarget) return true;
    if (target && !inTarget) {
      await deps.storage.updateTeam(input.toTeamId, (fresh) => {
        if (fresh.members.some((m) => m.id === entry.id)) return false;
        attach(fresh, { ...entry }, input.parentMemberId);
        return true;
      });
    }
    if (source && inSource) {
      await deps.storage.updateTeam(input.fromTeamId, (fresh) => {
        if (!fresh.members.some((m) => m.id === entry.id)) return false;
        detach(fresh, entry.id);
        return true;
      });
    }
  }
  return false;
}

/** What to say when the member may be left in both teams. */
const FINISH_BY_MOVING_AGAIN =
  'Run the same move again to finish it. Do not delete the member from either team: that stops its session and removes its agent files.';

/**
 * Take the member out of the source, on the source as stored right now.
 *
 * @param deps - Stores
 * @param input - Move
 * @param memberId - Member id
 * @returns Names of source members that reported to the moved one
 * @throws {Error} when the source is gone or could not be written
 */
async function detachFromSource(deps: MoveMemberDeps, input: MoveMemberInput, memberId: string): Promise<string[]> {
  let orphaned: string[] = [];
  const source = await deps.storage.updateTeam(input.fromTeamId, (fresh) => {
    if (!fresh.members.some((m) => m.id === memberId)) return false;
    orphaned = detach(fresh, memberId);
    return true;
  });
  if (!source) throw new Error('The source team disappeared during the move');
  return orphaned;
}

/**
 * Write both team configs: target first, then source, undoing the first write
 * if the second fails. Each write changes the team as stored at that moment.
 *
 * @param deps - Stores
 * @param input - Move
 * @param targetName - Target team name, for messages
 * @param entry - Entry for the target
 * @param resume - The target already lists the member: only the source is written
 * @returns Names of source members that reported to the moved one
 * @throws {Error} when a config could not be written
 */
async function writeTeams(deps: MoveMemberDeps, input: MoveMemberInput, targetName: string, entry: TeamMember, resume: boolean): Promise<string[]> {
  if (resume) {
    try {
      return await detachFromSource(deps, input, entry.id);
    } catch (error) {
      throw new Error(`${entry.name} is still listed in both teams (${error instanceof Error ? error.message : String(error)}). ${FINISH_BY_MOVING_AGAIN}`);
    }
  }
  let attached = false;
  const written = await deps.storage.updateTeam(input.toTeamId, (fresh) => {
    // Somebody put it there since the checks ran: leave that entry as it is.
    if (fresh.members.some((m) => m.id === entry.id)) return false;
    attach(fresh, entry, input.parentMemberId);
    attached = true;
    return true;
  });
  if (!written) throw new Error('Move failed, nothing changed: the target team disappeared');
  try {
    return await detachFromSource(deps, input, entry.id);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    try {
      if (attached) {
        await deps.storage.updateTeam(input.toTeamId, (fresh) => {
          if (!fresh.members.some((m) => m.id === entry.id)) return false;
          detach(fresh, entry.id);
          return true;
        });
      }
    } catch (undoError) {
      throw new Error(`Move failed (${reason}) and could not be undone (${undoError instanceof Error ? undoError.message : String(undoError)}): ${entry.name} may be listed in both "${targetName}" and the team it came from. ${FINISH_BY_MOVING_AGAIN}`);
    }
    throw new Error(`Move failed, nothing changed: ${reason}`);
  }
}

/** A member that more than one team lists. */
export interface MemberInTwoTeams {
  memberId: string;
  name: string;
  sessionName: string;
  teams: Array<{ id: string; name: string }>;
}

/**
 * Members listed in more than one team, by member id or by session name. An
 * agent belongs to one team; two entries mean a move that did not finish (or a
 * save that put a moved member back). Reading only: nothing is changed.
 *
 * Repair: move the member again, from the team it should leave to the team it
 * should be in. Never delete one of the entries.
 *
 * @param teams - All teams
 * @returns One row per member that is listed twice
 */
export function findMembersInTwoTeams(teams: readonly Team[]): MemberInTwoTeams[] {
  const byKey = new Map<string, MemberInTwoTeams>();
  const rows: MemberInTwoTeams[] = [];
  for (const team of teams) {
    if (team.id === ORCHESTRATOR_TEAM_ID) continue;
    for (const m of team.members ?? []) {
      const sessionName = resolveMemberSessionName(team.name, m);
      const row = byKey.get(`id:${m.id}`) ?? byKey.get(`session:${sessionName}`);
      if (row) {
        if (!row.teams.some((t) => t.id === team.id)) row.teams.push({ id: team.id, name: team.name });
        byKey.set(`id:${m.id}`, row);
        byKey.set(`session:${sessionName}`, row);
        continue;
      }
      const fresh: MemberInTwoTeams = { memberId: m.id, name: m.name, sessionName, teams: [{ id: team.id, name: team.name }] };
      byKey.set(`id:${m.id}`, fresh);
      byKey.set(`session:${sessionName}`, fresh);
      rows.push(fresh);
    }
  }
  return rows.filter((row) => row.teams.length > 1);
}

/**
 * The move itself (see {@link moveTeamMember}).
 *
 * @param deps - Stores
 * @param input - Move
 * @returns Result
 */
async function performMove(deps: MoveMemberDeps, input: MoveMemberInput): Promise<MoveMemberResult> {
  const { fromTeamId, memberId, toTeamId } = input;
  if (fromTeamId === ORCHESTRATOR_TEAM_ID || toTeamId === ORCHESTRATOR_TEAM_ID) {
    throw new MoveRefusedError('orchestrator', 'The orchestrator team cannot gain or lose members.');
  }
  const source = await readTeam(deps, fromTeamId);
  if (!source) throw new MoveRefusedError('source_not_found', `No team "${fromTeamId}".`, 404);
  if (fromTeamId === toTeamId) {
    throw new MoveRefusedError('same_team', `The member is already on "${source.name}"; nothing to move.`);
  }
  const target = await readTeam(deps, toTeamId);
  if (!target) throw new MoveRefusedError('target_not_found', `No team "${toTeamId}".`, 404);
  const member = source.members.find((m) => m.id === memberId);
  if (!member) {
    if (target.members.some((m) => m.id === memberId)) {
      throw new MoveRefusedError('same_team', `The member is already on "${target.name}"; nothing to move.`);
    }
    throw new MoveRefusedError('member_not_found', `Team "${source.name}" has no member "${memberId}".`, 404);
  }
  const sessionName = resolveMemberSessionName(source.name, member);
  const resume = assertMovable(source, target, member, sessionName, input);

  const state = await deps.runState(member, sessionName);
  // A member in two teams is repaired whatever it is doing: it is already in
  // the target, and waiting only keeps both entries around.
  if (!resume && (state === 'busy' || state === 'starting')) {
    throw new MoveRefusedError(
      'member_busy',
      `${member.name} is ${state === 'busy' ? 'working right now' : 'starting up'}. Move it when it is idle, or stop it first.`,
    );
  }

  const warnings: string[] = [];
  const wasLead = getTeamLeadIds(source).includes(member.id);
  const prompt = (await deps.storage.getMemberPrompt(fromTeamId, memberId)) ?? member.systemPrompt ?? '';
  // Resumed: the entry the target already stores is the member's; it is not rewritten.
  const entry = resume ? (target.members.find((m) => m.id === member.id) as TeamMember) : entryForTarget(member, source, target, prompt);
  if (!entry.agentId) entry.agentId = memberAgentId(source.name, member);
  if (resume) {
    warnings.push(`${member.name} was listed in both "${source.name}" and "${target.name}"; it is now in "${target.name}" only, and its records were brought over.`);
  } else if (target.members.some((m) => m.name.trim().toLowerCase() === member.name.trim().toLowerCase())) {
    warnings.push(`"${target.name}" already has another member called ${member.name}.`);
  }

  const orphaned = await writeTeams(deps, input, target.name, entry, resume);
  if (!(await settle(deps, input, entry))) {
    warnings.push('The team configs kept changing during the move; check both teams list the member once, in the target only.');
  }

  let leadOfTarget = false;
  if (input.asLead === true) {
    try {
      const current = await readTeam(deps, toTeamId);
      if (!current) throw new Error('the team disappeared');
      const mode: MoveLeadMode = input.leadMode === 'add' ? 'add' : 'set';
      const others = getTeamLeads(current).filter((m) => m.id !== member.id).map((m) => m.name);
      await deps.makeLead(current, member.id, mode);
      leadOfTarget = true;
      if (others.length > 0) {
        warnings.push(mode === 'add'
          ? `${member.name} now leads "${target.name}" together with ${others.join(', ')}.`
          : `${member.name} replaced ${others.join(', ')} as lead of "${target.name}".`);
      }
    } catch (error) {
      warnings.push(`${member.name} moved but was NOT made lead of "${target.name}" (${error instanceof Error ? error.message : String(error)}). Run set-team-lead.`);
    }
  }

  const ids: ReadonlySet<string> = new Set([sessionName, entry.agentId as string, member.id]);
  const updated: MoveMemberResult['updated'] = { workItems: [], triggers: [], cronTasks: [], decisions: [], tickets: [], sessionState: false };
  /** Run one record update; a failure must not hide that the member moved. */
  const step = async (what: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      warnings.push(`Could not update ${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  await step('saved prompt of the old team', () => deps.storage.removeMemberPrompt(fromTeamId, memberId));
  await step('work items', async () => {
    for (const wi of await deps.workItems.getAllItems()) {
      if (!isOpenWorkItem(wi) || !wi.target || !ids.has(wi.target) || wi.metadata?.['teamId'] !== fromTeamId) continue;
      if (await deps.workItems.patchMetadata(wi.id, 'teamId', toTeamId)) updated.workItems.push(wi.id);
    }
  });
  await step('followups and watchers', async () => {
    if (!deps.triggers) {
      warnings.push('The trigger engine is not running; followups were not checked.');
      return;
    }
    // A row saved before triggers were marked counts as the team's own while
    // the team's spec names it: the reconciler adopts exactly those.
    const specNames = new Set((source.triggers ?? []).map((spec) => spec.name));
    for (const trigger of deps.triggers.list()) {
      if (trigger.teamId !== fromTeamId) continue;
      const aimedAt = trigger.action.createWorkItem?.target ?? trigger.action.sendMessage?.target;
      const aimsAtMember = typeof aimedAt === 'string' && ids.has(aimedAt);
      const teamOwned = isSpecManaged(trigger) || (trigger.managedBy === undefined && trigger.name !== undefined && specNames.has(trigger.name));
      if (teamOwned) {
        // The team's own schedule: it stays, but it still names the agent that left.
        if (aimsAtMember) warnings.push(`"${source.name}" has a team schedule "${trigger.name ?? trigger.id}" aimed at ${member.name}; edit the team's triggers.`);
        continue;
      }
      const madeByMemberForItself = !aimedAt && trigger.createdBySession !== undefined && ids.has(trigger.createdBySession);
      // A wake of, or a recheck for, one of the work items that just moved.
      const wakesMemberWork = [trigger.action.wakeWorkItemId, trigger.forWorkItemId].some((id) => id !== undefined && updated.workItems.includes(id));
      if (!aimsAtMember && !madeByMemberForItself && !wakesMemberWork) continue;
      if (await deps.triggers.moveToTeam(trigger.id, toTeamId)) updated.triggers.push(trigger.id);
    }
  });
  await step('cron tasks', async () => {
    updated.cronTasks = await deps.cron.moveMemberTasks(sessionName, fromTeamId, toTeamId);
  });
  await step('open owner decisions', async () => {
    if (deps.decisions) updated.decisions = await deps.decisions.reassignTeam(ids, fromTeamId, toTeamId);
  });
  await step('tickets', async () => {
    if (!deps.tickets) return;
    const kept: string[] = [];
    for (const project of await deps.tickets.projects()) {
      // A ticket names a team that works on its project, so only the source's projects can hold one.
      if (!(source.projectIds ?? []).includes(project.id)) continue;
      const targetWorksHere = (target.projectIds ?? []).includes(project.id);
      for (const ticket of await deps.tickets.list(project.path)) {
        if (ticket.team !== fromTeamId || !ticket.assignee || !ids.has(ticket.assignee) || CLOSED_TICKET_STATUSES.has(ticket.status)) continue;
        if (!targetWorksHere) {
          kept.push(ticket.id);
          continue;
        }
        await deps.tickets.setTeam(project.path, ticket.id, toTeamId, `${member.name} moved from ${source.name} to ${target.name}; the ticket follows.`);
        updated.tickets.push(ticket.id);
      }
    }
    if (kept.length > 0) {
      warnings.push(`${kept.join(', ')} ${kept.length === 1 ? 'is' : 'are'} assigned to ${member.name} but still filed under "${source.name}": "${target.name}" does not work on that project. Add the project to "${target.name}" or reassign.`);
    }
  });
  await step('session restore state', async () => {
    updated.sessionState = deps.sessionState.setTeamId(sessionName, toTeamId);
  });

  if (orphaned.length > 0) warnings.push(`In "${source.name}", ${orphaned.join(', ')} reported to ${member.name} and now have no manager.`);
  const after = await readTeam(deps, fromTeamId);
  if (wasLead) {
    const leads = after ? getTeamLeads(after).map((m) => m.name) : [];
    warnings.push(leads.length > 0 ? `"${source.name}" is now led by ${leads.join(', ')}.` : `"${source.name}" has no lead now; set one with set-team-lead.`);
  }
  if (after && after.members.length === 0) {
    warnings.push(`"${source.name}" has no members left; remove ${member.name} from its team channel by hand.`);
  }
  const sourceProject = source.projectIds?.[0];
  const targetProject = target.projectIds?.[0];
  if (targetProject && targetProject !== sourceProject) {
    warnings.push(`"${target.name}" works in another project: the next start uses that project's folder, so the previous conversation may not resume (memory is unaffected).`);
  }

  return {
    member: { id: member.id, name: member.name, role: member.role, sessionName },
    from: { id: source.id, name: source.name },
    to: { id: target.id, name: target.name },
    leadOfTarget,
    restartRequired: state !== 'stopped',
    resumed: resume,
    updated,
    warnings,
  };
}
