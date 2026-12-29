/**
 * The goals log of a project whose goal is a contract is read-only for
 * agents (specs/2026-12-29-owner-feedback-and-goal-lock.md).
 *
 * Once the owner has confirmed key results, the goal is what they agreed to:
 * an agent that appends a new goal, or marks the goal reached, superseded or
 * cancelled, would move it without the owner. The owner still writes the log.
 *
 * @module services/project-tickets/goal-lock
 */

import * as path from 'path';
import { GoalContractStore } from './goal-contract.store.js';
import type { ContractView } from './ticket-autopilot-contract.js';

/** Why an agent may not write a project's goals log. */
export interface GoalLock {
  projectId: string;
  projectName: string;
  /** Key results the owner confirmed */
  confirmed: number;
  /** Words for the refusal */
  message: string;
}

/** What the lock needs from outside (injectable for tests). */
export interface GoalLockDeps {
  projects(): Promise<Array<{ id: string; name: string; path: string }>>;
  viewOf?(project: { id: string; name: string }): Promise<ContractView>;
}

/**
 * Whether a project's goals log is closed to agents.
 *
 * @param projectPath - The project folder a goal is being written for
 * @param deps - The projects of this machine, and the contract reader
 * @returns The lock, or null when the project has no confirmed key results (or is not a known project)
 */
export async function goalLockOf(projectPath: string, deps: GoalLockDeps): Promise<GoalLock | null> {
  if (typeof projectPath !== 'string' || !projectPath.trim()) return null;
  const wanted = path.resolve(projectPath.trim());
  const project = (await deps.projects().catch(() => [])).find((p) => typeof p.path === 'string' && path.resolve(p.path) === wanted);
  if (!project) return null;
  const viewOf = deps.viewOf ?? ((p: { id: string; name: string }) => new GoalContractStore().viewOf(p));
  const view = await viewOf({ id: project.id, name: project.name }).catch(() => null);
  if (!view || view.confirmed.length === 0) return null;
  const n = view.confirmed.length;
  return {
    projectId: project.id,
    projectName: project.name,
    confirmed: n,
    message:
      `The goal of ${project.name} is a contract: the owner confirmed ${n} key result${n === 1 ? '' : 's'}, and those say when the goal is reached. ` +
      'An agent cannot write the goals log of this project. A goal is reached when its key results are measured at their targets by someone who did not do the work (measure-kr). ' +
      `To change what the goal is measured by, propose key results (project-tickets key-results --project ${project.id}); the owner confirms them. ` +
      'A new goal, or closing this one, is the owner\'s: ask them.',
  };
}
