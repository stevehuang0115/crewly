/**
 * "Fits your team": compares what each workflow position needs with the
 * members of one team (specs/2026-12-20-crewly-workflow-v1.md, section 6).
 *
 * Nothing is changed: no skill is assigned and nobody is hired. The result
 * lists, per position, who fills it and what is missing.
 *
 * @module services/crewly-workflow/workflow-fit
 */

import { brand } from '../../../../config/brand.js';
import type { Team, TeamMember } from '../../types/index.js';
import { skillRefOf, type WorkflowAgent, type WorkflowAgentFit, type WorkflowDefinition, type WorkflowFit, type WorkflowModelTier, type WorkflowBundledSkill, type WorkflowSkillStatus } from './workflow.types.js';

/** Workflow tier name to the tier name stored on a member. */
const MEMBER_TIER: Record<WorkflowModelTier, string> = { fast: 'weak', standard: 'mid', strong: 'strong' };

/** Lookups the fit check needs from the machine. */
export interface WorkflowFitDeps {
  /**
   * Where a skill stands for one member: assigned to them, on this machine
   * where their agent finds it, in the Crewly library, or nowhere.
   */
  skillStatus(ref: { id: string; minVersion?: string }, member: TeamMember, team: Team): Promise<WorkflowSkillStatus>;
}

/**
 * Compares two dotted versions ("1.1" and "1.0.3").
 *
 * @param a - A version
 * @param b - Another version
 * @returns Negative when `a` is older, 0 when equal, positive when newer
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Why a skill that is not usable stops the position, in words. */
function skillGap(status: WorkflowSkillStatus, role: string): string {
  if (status.state === 'installable') {
    return brand`skill "${status.id}" is not installed. It is in the Crewly library${status.version ? ` (version ${status.version})` : ''} and can be installed`;
  }
  if (status.state === 'outdated') {
    return status.version
      ? `skill "${status.id}" is version ${status.version}; this workflow needs ${status.minVersion} or newer`
      : `skill "${status.id}" does not state its version; this workflow needs ${status.minVersion} or newer`;
  }
  const places = status.privatePlaces?.length ? ` If it is your own skill, put its folder at ${status.privatePlaces.join(' or ')}` : '';
  return brand`skill "${status.id}" was not found for any "${role}" member, on this machine or in the Crewly library.${places}`;
}

function isLeader(member: TeamMember, team: Team): boolean {
  return member.canDelegate === true || team.leaderId === member.id || (team.leaderIds ?? []).includes(member.id);
}

/**
 * Checks one team against a workflow.
 *
 * @param def - A valid workflow
 * @param team - The team that would run it
 * @param deps - Machine lookups
 * @param bundled - Skills the workflow comes with; a run uses these copies
 * @returns Fit per position; `ready` when every position is ready
 */
export async function checkWorkflowFit(def: WorkflowDefinition, team: Team, deps: WorkflowFitDeps, bundled: readonly WorkflowBundledSkill[] = []): Promise<WorkflowFit> {
  const agents: WorkflowAgentFit[] = [];
  const members = team.members ?? [];

  for (const agent of def.agents) {
    const count = agent.count ?? 1;
    const pool = members.filter((m) => m.role === agent.role);
    const fit: WorkflowAgentFit = {
      agentId: agent.id,
      role: agent.role,
      count,
      status: 'ready',
      members: pool.map((m) => ({ id: m.id, name: m.name, sessionName: m.sessionName })),
      gaps: [],
      notes: [],
      skills: [],
    };
    agents.push(fit);

    if (pool.length === 0) {
      fit.status = 'no-member';
      fit.gaps.push(`no member with the role "${agent.role}"`);
      continue;
    }
    if (pool.length < count) fit.gaps.push(`needs ${count} members with the role "${agent.role}", the team has ${pool.length}`);
    if (agent.canDelegate && !pool.some((m) => isLeader(m, team))) fit.gaps.push(`no "${agent.role}" member is allowed to delegate`);

    await checkNeeds(agent, pool, team, deps, fit, bundled);
    if (fit.gaps.length > 0) fit.status = 'needs';
  }

  checkIndependence(def, members, agents);
  return { workflowId: def.id, teamId: team.id, teamName: team.name, ready: agents.every((a) => a.status === 'ready'), agents };
}

async function checkNeeds(agent: WorkflowAgent, pool: TeamMember[], team: Team, deps: WorkflowFitDeps, fit: WorkflowAgentFit, bundled: readonly WorkflowBundledSkill[]): Promise<void> {
  const needs = agent.needs;
  if (!needs) return;
  const count = agent.count ?? 1;

  for (const raw of needs.skills ?? []) {
    const ref = skillRefOf(raw);
    // A skill the workflow comes with is the copy a run uses: nothing else on the machine is looked at.
    const own = bundled.find((b) => b.id === ref.id);
    if (own) {
      const newEnough = !ref.minVersion || (own.version !== undefined && compareVersions(own.version, ref.minVersion) >= 0);
      const status: WorkflowSkillStatus = { ...ref, state: newEnough ? 'have' : 'outdated', where: 'workflow', path: own.path, ...(own.version ? { version: own.version } : {}) };
      fit.skills.push(status);
      if (!newEnough) fit.gaps.push(skillGap(status, agent.role));
      continue;
    }
    const statuses: WorkflowSkillStatus[] = [];
    for (const member of pool) statuses.push(await deps.skillStatus(ref, member, team));
    const have = pool.filter((_, i) => statuses[i].state === 'have');
    // The row shown for the position: a usable copy when anyone has one, else the nearest thing to it.
    const order: Array<WorkflowSkillStatus['state']> = ['have', 'outdated', 'installable', 'missing'];
    const shown = [...statuses].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state))[0] ?? { ...ref, state: 'missing' as const };
    fit.skills.push(shown);
    if (have.length === 0) fit.gaps.push(skillGap(shown, agent.role));
    else if (have.length < count) fit.gaps.push(`skill "${ref.id}": ${have.length} of the ${count} members needed have it (${have.map((m) => m.name).join(', ')})`);
  }

  if (needs.runtime && needs.runtime !== 'any') {
    const on = pool.filter((m) => m.runtimeType === needs.runtime);
    if (on.length < count) fit.gaps.push(`needs ${count} member(s) on the ${needs.runtime} runtime, ${on.length} are`);
  }

  const tier = needs.model?.tier;
  if (tier) {
    const other = pool.filter((m) => m.tier !== undefined && m.tier !== MEMBER_TIER[tier]);
    if (other.length > 0) fit.notes.push(`asks for the ${tier} model tier; ${other.map((m) => `${m.name} is set to ${m.tier}`).join(', ')}`);
  }
  for (const connector of needs.connectors ?? []) fit.notes.push(`needs the "${connector}" connection (not checked in this version)`);
  for (const tool of needs.tools ?? []) fit.notes.push(`needs the "${tool.name}" tool (not checked in this version)`);
}

/**
 * When nobody may judge their own work and authors and reviewers come from
 * the same members, every author must still find enough other reviewers.
 */
function checkIndependence(def: WorkflowDefinition, members: TeamMember[], agents: WorkflowAgentFit[]): void {
  const v = def.verifier;
  if (v.method === 'human' || !v.agent || !v.independence?.notAuthor) return;
  const verifier = def.agents.find((a) => a.id === v.agent);
  const verdict = def.steps.find((s) => s.id === v.step);
  const fit = agents.find((a) => a.agentId === v.agent);
  if (!verifier || !verdict || !fit || fit.status === 'no-member') return;

  const judged = new Set(verdict.consumes ?? []);
  const authorRoles = new Set(
    def.steps
      .filter((s) => (s.produces ?? []).some((p) => judged.has(p)))
      .map((s) => def.agents.find((a) => a.id === s.agent)?.role)
      .filter((r): r is string => Boolean(r)),
  );
  if (!authorRoles.has(verifier.role)) return;

  const reviewers = v.independence.reviewers ?? 1;
  const pool = members.filter((m) => m.role === verifier.role).length;
  if (pool < reviewers + 1) {
    fit.gaps.push(
      `authors and reviewers are both "${verifier.role}" members and nobody judges their own work: ${reviewers} reviewer(s) per item needs ${reviewers + 1} such members, the team has ${pool}`,
    );
    fit.status = 'needs';
  }
}
