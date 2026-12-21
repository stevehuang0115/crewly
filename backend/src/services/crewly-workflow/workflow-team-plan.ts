/**
 * Plans a team for a workflow from the coding tools signed in on this machine.
 *
 * Used when the owner starts a workflow from their own coding agent and has
 * no team for it yet (`crewly_run_workflow`). The plan is only a proposal:
 * nothing is created until the owner agrees.
 *
 * @module services/crewly-workflow/workflow-team-plan
 */

import type { WorkflowDefinition } from './workflow.types.js';

/** Most agent sessions a planned team starts unless the caller raises it. */
export const WORKFLOW_PLAN_MAX_SESSIONS = 3;

/** Tools a planned team may run on, in the order they are handed out. */
export const WORKFLOW_PLAN_RUNTIMES = ['claude-code', 'codex-cli', 'antigravity-cli'] as const;

/** A coding tool on this machine. */
export interface PlanRuntime {
  /** Runtime type, e.g. `claude-code`. */
  runtime: string;
  label: string;
  /** Installed and signed in. */
  ready: boolean;
}

/** One member the plan would create. */
export interface PlannedMember {
  /** Workflow position the member fills. */
  position: string;
  role: string;
  name: string;
  runtime: string;
  runtimeLabel: string;
  canDelegate: boolean;
  /** What the member is told it is there for. */
  systemPrompt: string;
}

/** A proposed team. `ok` is false when it cannot be built; `problems` says why. */
export interface WorkflowTeamPlan {
  workflowId: string;
  ok: boolean;
  teamName: string;
  members: PlannedMember[];
  /** Agent sessions the team would start. */
  sessions: number;
  maxSessions: number;
  /** Things the owner should know before agreeing. */
  notes: string[];
  problems: string[];
}

/** Options of {@link planTeamForWorkflow}. */
export interface PlanTeamOptions {
  maxSessions?: number;
  /** Team names already taken. */
  takenNames?: readonly string[];
}

/** Display name of the n-th member of a position: "Builder", "Builder 2". */
function memberName(position: string, index: number): string {
  const words = position.replace(/[-_]+/g, ' ').trim();
  const name = words.charAt(0).toUpperCase() + words.slice(1);
  return index === 0 ? name : `${name} ${index + 1}`;
}

/**
 * Proposes a team for a workflow.
 *
 * - One member per position, times its `count`.
 * - A position that names a runtime gets it (a problem when that tool is not
 *   signed in). The others are spread over the signed-in tools in turn.
 * - When the verifier must not be the author and more than one tool is signed
 *   in, the verifier runs on a tool no author position uses, when there is one.
 * - More sessions than `maxSessions` is a problem, not a smaller team.
 *
 * @param def - A valid workflow
 * @param runtimes - The machine's coding tools and whether each is signed in
 * @param options - Session cap and taken team names
 * @returns The proposal
 *
 * @example
 * planTeamForWorkflow(def, [{ runtime: 'claude-code', label: 'Claude Code', ready: true }]).members.map((m) => m.runtime);
 */
export function planTeamForWorkflow(def: WorkflowDefinition, runtimes: readonly PlanRuntime[], options: PlanTeamOptions = {}): WorkflowTeamPlan {
  const maxSessions = options.maxSessions ?? WORKFLOW_PLAN_MAX_SESSIONS;
  const notes: string[] = [];
  const problems: string[] = [];
  const labelOf = (runtime: string): string => runtimes.find((r) => r.runtime === runtime)?.label ?? runtime;
  const usable = WORKFLOW_PLAN_RUNTIMES.filter((id) => runtimes.some((r) => r.runtime === id && r.ready)) as string[];

  if (usable.length === 0) problems.push('No coding tool is signed in on this machine (Claude Code, Codex or Antigravity). Sign in to one first.');

  const verifierId = def.verifier?.independence?.notAuthor ? def.verifier.agent : undefined;
  const members: PlannedMember[] = [];
  const picked = new Map<string, string>();
  let turn = 0;

  // The verifier is placed last, so it can avoid the tools the authors got.
  const order = [...def.agents].sort((a, b) => Number(a.id === verifierId) - Number(b.id === verifierId));
  for (const agent of order) {
    const named = agent.needs?.runtime && agent.needs.runtime !== 'any' ? agent.needs.runtime : undefined;
    let runtime: string | undefined;
    if (named) {
      runtime = named;
      if (!runtimes.some((r) => r.runtime === named && r.ready)) problems.push(`The "${agent.id}" position needs ${labelOf(named)}, which is not signed in on this machine.`);
    } else if (usable.length > 0) {
      if (agent.id === verifierId) {
        const authors = new Set([...picked.entries()].filter(([id]) => id !== verifierId).map(([, r]) => r));
        runtime = usable.find((r) => !authors.has(r));
        if (!runtime) notes.push(`The reviewer runs on the same tool as an author (${usable.map(labelOf).join(', ')} signed in). It is still a separate agent with its own session.`);
      }
      runtime ??= usable[turn % usable.length];
      turn += 1;
    }
    if (!runtime) continue;
    picked.set(agent.id, runtime);
    for (let i = 0; i < (agent.count ?? 1); i += 1) {
      members.push({
        position: agent.id,
        role: agent.role,
        name: memberName(agent.id, i),
        runtime,
        runtimeLabel: labelOf(runtime),
        canDelegate: agent.canDelegate === true || agent.id === def.decomposer,
        systemPrompt: `You fill the "${agent.id}" position of the workflow "${def.name}".${agent.description ? ` ${agent.description}` : ''}`,
      });
    }
  }
  // Keep the order the workflow lists its positions in.
  members.sort((a, b) => def.agents.findIndex((x) => x.id === a.position) - def.agents.findIndex((x) => x.id === b.position));

  const sessions = def.agents.reduce((sum, a) => sum + (a.count ?? 1), 0);
  if (sessions > maxSessions) {
    problems.push(`The workflow needs ${sessions} agents at once; a team made this way starts at most ${maxSessions}. Raise the limit (maxSessions) or run it with a team you already have.`);
  }

  const taken = new Set((options.takenNames ?? []).map((n) => n.toLowerCase()));
  let teamName = `${def.name} (run)`;
  for (let n = 2; taken.has(teamName.toLowerCase()); n += 1) teamName = `${def.name} (run ${n})`;

  const used = [...new Set(members.map((m) => m.runtimeLabel))];
  if (members.length > 0) notes.push(`Starts ${sessions} agent session${sessions === 1 ? '' : 's'} on ${used.length > 1 ? `${used.slice(0, -1).join(', ')} and ${used[used.length - 1]}` : used[0]}, using the logins already on this machine. Their usage counts against those plans.`);

  return { workflowId: def.id, ok: problems.length === 0, teamName, members, sessions, maxSessions, notes, problems };
}
