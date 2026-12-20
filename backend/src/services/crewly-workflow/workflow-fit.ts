/**
 * "Fits your team": compares what each workflow position needs with the
 * members of one team (specs/2026-12-20-crewly-workflow-v1.md, section 6).
 *
 * Nothing is changed: no skill is assigned and nobody is hired. The result
 * lists, per position, who fills it and what is missing.
 *
 * @module services/crewly-workflow/workflow-fit
 */

import type { Team, TeamMember } from '../../types/index.js';
import type { WorkflowAgent, WorkflowAgentFit, WorkflowDefinition, WorkflowFit, WorkflowModelTier } from './workflow.types.js';

/** Workflow tier name to the tier name stored on a member. */
const MEMBER_TIER: Record<WorkflowModelTier, string> = { fast: 'weak', standard: 'mid', strong: 'strong' };

/** Lookups the fit check needs from the machine. */
export interface WorkflowFitDeps {
  /**
   * Whether a member can use a skill: it is assigned to them, or it is
   * installed where their agent finds it.
   */
  hasSkill(skillId: string, member: TeamMember, team: Team): Promise<boolean>;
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
 * @returns Fit per position; `ready` when every position is ready
 */
export async function checkWorkflowFit(def: WorkflowDefinition, team: Team, deps: WorkflowFitDeps): Promise<WorkflowFit> {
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
    };
    agents.push(fit);

    if (pool.length === 0) {
      fit.status = 'no-member';
      fit.gaps.push(`no member with the role "${agent.role}"`);
      continue;
    }
    if (pool.length < count) fit.gaps.push(`needs ${count} members with the role "${agent.role}", the team has ${pool.length}`);
    if (agent.canDelegate && !pool.some((m) => isLeader(m, team))) fit.gaps.push(`no "${agent.role}" member is allowed to delegate`);

    await checkNeeds(agent, pool, team, deps, fit);
    if (fit.gaps.length > 0) fit.status = 'needs';
  }

  checkIndependence(def, members, agents);
  return { workflowId: def.id, teamId: team.id, teamName: team.name, ready: agents.every((a) => a.status === 'ready'), agents };
}

async function checkNeeds(agent: WorkflowAgent, pool: TeamMember[], team: Team, deps: WorkflowFitDeps, fit: WorkflowAgentFit): Promise<void> {
  const needs = agent.needs;
  if (!needs) return;
  const count = agent.count ?? 1;

  for (const skill of needs.skills ?? []) {
    const have: TeamMember[] = [];
    for (const member of pool) if (await deps.hasSkill(skill, member, team)) have.push(member);
    if (have.length === 0) fit.gaps.push(`skill "${skill}" is not installed for any "${agent.role}" member`);
    else if (have.length < count) fit.gaps.push(`skill "${skill}": ${have.length} of the ${count} members needed have it (${have.map((m) => m.name).join(', ')})`);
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
