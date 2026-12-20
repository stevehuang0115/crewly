/**
 * Starting a workflow run, and the one limit Crewly itself keeps on it.
 *
 * There is no workflow engine. A run is:
 * 1. the fit check passes for the chosen team,
 * 2. one Request is created and assigned to the decomposer's agent,
 * 3. the decomposer receives the workflow brief as a message,
 * 4. from there the team's ordinary delegate, verify and rework paths carry it.
 *
 * Crewly keeps the run's time limit: when `stop.maxMinutes` is over and the
 * Request is still open, the decomposer is told to stop and report. Everything
 * else in the file is an instruction in the brief.
 *
 * @module services/crewly-workflow/workflow-run.service
 */

import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'fs/promises';
import path from 'path';
import type { Team, TeamMember } from '../../types/index.js';
import type { CreateRequestInput, Request as CrewlyRequest } from '../../types/v2/request.types.js';
import { MARKETPLACE_CONSTANTS } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { findPackageRoot } from '../../utils/package-root.js';
import { renderWorkflowBrief } from './workflow-brief.js';
import { checkWorkflowFit, type WorkflowFitDeps } from './workflow-fit.js';
import type { WorkflowDefinition, WorkflowFit } from './workflow.types.js';

/** File under the Crewly home that lists workflow runs. */
export const WORKFLOW_RUNS_FILE = 'workflow-runs.json';
/** How often the time limit of open runs is checked. */
export const WORKFLOW_DEADLINE_CHECK_MS = 60_000;
/** Runs kept in the file; older finished ones are dropped. */
export const WORKFLOW_RUNS_KEPT = 200;
/** Longest value accepted for one input, in characters. */
export const WORKFLOW_INPUT_MAX_CHARS = 20_000;
/** How deep the package's skill folders are searched for a skill id. */
const SKILL_SEARCH_DEPTH = 3;

/** One started run. */
export interface WorkflowRun {
  runId: string;
  workflowId: string;
  workflowVersion: string;
  teamId: string;
  requestId: string;
  /** Session of the decomposer's agent. */
  decomposerSession: string;
  startedAt: string;
  /** When `stop.maxMinutes` is over. */
  deadline: string;
  /** Whether the brief reached the decomposer when the run started. */
  briefDelivered: boolean;
  /** Set when the time-up message was sent. */
  timeUpSentAt?: string;
  /** Set when the Request was found closed. */
  closedAt?: string;
}

/** What the run service needs from the rest of Crewly. */
export interface WorkflowRunDeps {
  getTeam(teamId: string): Promise<Team | undefined>;
  createRequest(input: CreateRequestInput): Promise<CrewlyRequest>;
  getRequest(id: string): Promise<CrewlyRequest | null>;
  sendToAgent(sessionName: string, message: string): Promise<{ success: boolean; error?: string }>;
  fit: WorkflowFitDeps;
  /** Folder of the runs file (default: the Crewly home). */
  homeDir?: string;
  now?: () => Date;
}

/** A run could not start; `code` says why. */
export class WorkflowRunError extends Error {
  constructor(
    public readonly code: 'team-not-found' | 'not-ready' | 'bad-input',
    message: string,
    public readonly fit?: WorkflowFit,
  ) {
    super(message);
    this.name = 'WorkflowRunError';
  }
}

/**
 * Checks the values a person filled in against the workflow's inputs.
 *
 * @param def - The workflow
 * @param raw - Values by input id
 * @returns Clean values
 * @throws WorkflowRunError when a required value is missing or a choice is not an option
 */
export function checkWorkflowInputs(def: WorkflowDefinition, raw: unknown): Record<string, string> {
  const given = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const known = new Set((def.inputs ?? []).map((i) => i.id));
  for (const key of Object.keys(given)) if (!known.has(key)) throw new WorkflowRunError('bad-input', `"${key}" is not an input of this workflow`);
  const out: Record<string, string> = {};
  for (const input of def.inputs ?? []) {
    const value = given[input.id];
    const text = typeof value === 'string' ? value.trim() : '';
    if (value !== undefined && typeof value !== 'string') throw new WorkflowRunError('bad-input', `"${input.id}" must be text`);
    if (!text) {
      if (input.required) throw new WorkflowRunError('bad-input', `"${input.label ?? input.id}" is required`);
      continue;
    }
    if (text.length > WORKFLOW_INPUT_MAX_CHARS) throw new WorkflowRunError('bad-input', `"${input.id}" is longer than ${WORKFLOW_INPUT_MAX_CHARS} characters`);
    if (input.type === 'choice' && !(input.options ?? []).includes(text)) {
      throw new WorkflowRunError('bad-input', `"${input.id}" must be one of: ${(input.options ?? []).join(', ')}`);
    }
    out[input.id] = text;
  }
  return out;
}

/** Starts runs, remembers them, and keeps their time limit. */
export class WorkflowRunService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: WorkflowRunDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private runsFile(): string {
    return path.join(this.deps.homeDir ?? getCrewlyHomePath(), WORKFLOW_RUNS_FILE);
  }

  /**
   * Lists remembered runs, newest first.
   *
   * @returns Runs
   */
  async listRuns(): Promise<WorkflowRun[]> {
    try {
      const parsed = JSON.parse(await readFile(this.runsFile(), 'utf8')) as { runs?: WorkflowRun[] };
      return Array.isArray(parsed.runs) ? parsed.runs : [];
    } catch {
      return [];
    }
  }

  private async update(change: (runs: WorkflowRun[]) => WorkflowRun[]): Promise<void> {
    const next = this.writing.then(async () => {
      const runs = change(await this.listRuns()).slice(0, WORKFLOW_RUNS_KEPT);
      const file = this.runsFile();
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify({ runs }, null, 2)}\n`, 'utf8');
      await rename(tmp, file);
    });
    this.writing = next.catch(() => undefined);
    await next;
  }

  /**
   * Compares a workflow with a team.
   *
   * @param def - A valid workflow
   * @param teamId - The team
   * @returns The fit
   * @throws WorkflowRunError when the team does not exist
   */
  async fit(def: WorkflowDefinition, teamId: string): Promise<WorkflowFit> {
    const team = await this.deps.getTeam(teamId);
    if (!team) throw new WorkflowRunError('team-not-found', `There is no team "${teamId}"`);
    return checkWorkflowFit(def, team, this.deps.fit);
  }

  /**
   * Starts a run: one Request for the decomposer, and the brief as a message.
   *
   * @param def - A valid workflow
   * @param teamId - The team that runs it
   * @param rawInputs - Values the person filled in
   * @returns The run and the brief that was sent
   * @throws WorkflowRunError when the team is missing, does not fit, or an input is wrong
   */
  async start(def: WorkflowDefinition, teamId: string, rawInputs: unknown): Promise<{ run: WorkflowRun; brief: string; fit: WorkflowFit }> {
    const inputs = checkWorkflowInputs(def, rawInputs);
    const team = await this.deps.getTeam(teamId);
    if (!team) throw new WorkflowRunError('team-not-found', `There is no team "${teamId}"`);
    const fit = await checkWorkflowFit(def, team, this.deps.fit);
    if (!fit.ready) throw new WorkflowRunError('not-ready', `The team "${team.name}" is not ready for this workflow`, fit);

    const decomposerFit = fit.agents.find((a) => a.agentId === def.decomposer);
    const decomposer = (team.members ?? []).find((m) => decomposerFit?.members.some((f) => f.id === m.id) && (m.canDelegate === true || team.leaderId === m.id || (team.leaderIds ?? []).includes(m.id)))
      ?? (team.members ?? []).find((m) => decomposerFit?.members[0]?.id === m.id);
    if (!decomposer) throw new WorkflowRunError('not-ready', 'No member fills the decomposer position', fit);

    const runId = randomUUID();
    const started = this.now();
    const deadline = new Date(started.getTime() + def.stop.maxMinutes * 60_000).toISOString();
    const firstInput = Object.values(inputs)[0];
    const subject = firstInput ? firstInput.replace(/\s+/g, ' ').slice(0, 80) : '';

    const request = await this.deps.createRequest({
      sourceConversationItemId: `workflow-run:${runId}`,
      title: `${def.name}${subject ? `: ${subject}` : ''}`,
      description: renderWorkflowBrief(def, { inputs, fit, deadline }),
      assignee: decomposer.sessionName,
      // The decomposer breaks the job down; this keeps the automatic planner off it.
      intentLevel: 'L1',
      intentCategory: 'planning',
      tags: ['workflow', `workflow:${def.id}`],
    });
    const brief = renderWorkflowBrief(def, { inputs, fit, deadline, requestId: request.id });
    const sent = await this.deps.sendToAgent(decomposer.sessionName, brief).catch((error: Error) => ({ success: false, error: error.message }));

    const run: WorkflowRun = {
      runId,
      workflowId: def.id,
      workflowVersion: def.version,
      teamId,
      requestId: request.id,
      decomposerSession: decomposer.sessionName,
      startedAt: started.toISOString(),
      deadline,
      briefDelivered: sent.success,
    };
    await this.update((runs) => [run, ...runs]);
    return { run, brief, fit };
  }

  /**
   * Tells the decomposer of every run whose time is up, and whose Request is
   * still open, to stop and report. Each run is told once.
   *
   * @returns How many runs were examined, told, and found closed
   */
  async checkDeadlines(): Promise<{ examined: number; told: number; closed: number }> {
    const now = this.now();
    const open = (await this.listRuns()).filter((r) => !r.timeUpSentAt && !r.closedAt);
    const told: string[] = [];
    const closed: string[] = [];
    for (const run of open) {
      const request = await this.deps.getRequest(run.requestId).catch(() => null);
      if (!request || request.status === 'done' || request.status === 'cancelled') {
        closed.push(run.runId);
        continue;
      }
      if (new Date(run.deadline).getTime() > now.getTime()) continue;
      const result = await this.deps
        .sendToAgent(
          run.decomposerSession,
          `Workflow run time is up. The run of "${run.workflowId}" (request ${run.requestId}) started at ${run.startedAt} and its time limit ended at ${run.deadline}. Stop handing out new work for it now. Report to the owner what is finished, what is not, and what is waiting for their answer; then close the request.`,
        )
        .catch(() => ({ success: false }));
      if (result.success) told.push(run.runId);
    }
    if (told.length > 0 || closed.length > 0) {
      const at = now.toISOString();
      await this.update((runs) =>
        runs.map((r) => (told.includes(r.runId) ? { ...r, timeUpSentAt: at } : closed.includes(r.runId) ? { ...r, closedAt: at } : r)),
      );
    }
    return { examined: open.length, told: told.length, closed: closed.length };
  }

  /** Starts the periodic time-limit check. Safe to call more than once. */
  startDeadlineWatch(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.checkDeadlines().catch(() => undefined), WORKFLOW_DEADLINE_CHECK_MS);
    this.timer.unref?.();
  }

  /** Stops the periodic check. */
  stopDeadlineWatch(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

async function skillIdsUnder(root: string, depth: number, into: Set<string>): Promise<void> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const dir = path.join(root, entry.name);
    if (existsSync(path.join(dir, 'SKILL.md')) || existsSync(path.join(dir, 'execute.sh')) || existsSync(path.join(dir, 'skill.json'))) into.add(entry.name);
    if (depth > 1) await skillIdsUnder(dir, depth - 1, into);
  }
}

async function roleSkills(role: string, packageRoot: string, home: string): Promise<string[]> {
  for (const file of [path.join(packageRoot, 'config', 'roles', role, 'role.json'), path.join(home, 'roles', role, 'role.json')]) {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { assignedSkills?: unknown };
      if (Array.isArray(parsed.assignedSkills)) return parsed.assignedSkills.filter((s): s is string => typeof s === 'string');
    } catch {
      // Try the next place.
    }
  }
  return [];
}

/**
 * Fit lookups for this machine. A member can use a skill when it is assigned
 * to them (role skills plus their own, minus the excluded ones), or when a
 * skill folder with that id is installed: in the package, in the Crewly home,
 * or in a project of the team.
 *
 * @param projectPathsOf - The project folders of a team
 * @returns Fit lookups; the installed-skill index is built once per instance
 */
export function createMachineFitDeps(projectPathsOf: (team: Team) => Promise<string[]>): WorkflowFitDeps {
  const home = getCrewlyHomePath();
  let packageRoot: string;
  try {
    packageRoot = findPackageRoot(__dirname);
  } catch {
    packageRoot = findPackageRoot(process.cwd());
  }
  let shared: Promise<Set<string>> | null = null;
  const perTeam = new Map<string, Promise<Set<string>>>();

  const sharedIndex = (): Promise<Set<string>> => {
    shared ??= (async () => {
      const ids = new Set<string>();
      await skillIdsUnder(path.join(packageRoot, 'config', 'skills'), SKILL_SEARCH_DEPTH, ids);
      await skillIdsUnder(path.join(home, 'skills'), 2, ids);
      await skillIdsUnder(path.join(home, MARKETPLACE_CONSTANTS.DIR_NAME, 'skills'), 2, ids);
      return ids;
    })();
    return shared;
  };
  const teamIndex = (team: Team): Promise<Set<string>> => {
    let index = perTeam.get(team.id);
    if (!index) {
      index = (async () => {
        const ids = new Set<string>();
        for (const project of await projectPathsOf(team).catch(() => [] as string[])) {
          for (const sub of ['skills', path.join('.claude', 'skills'), path.join('.crewly', 'skills')]) await skillIdsUnder(path.join(project, sub), 1, ids);
        }
        return ids;
      })();
      perTeam.set(team.id, index);
    }
    return index;
  };

  return {
    async hasSkill(skillId: string, member: TeamMember, team: Team): Promise<boolean> {
      const excluded = new Set(member.excludedRoleSkills ?? []);
      if ((member.skillOverrides ?? []).includes(skillId)) return true;
      if (!excluded.has(skillId) && (await roleSkills(member.role, packageRoot, home)).includes(skillId)) return true;
      if ((await sharedIndex()).has(skillId)) return true;
      return (await teamIndex(team)).has(skillId);
    },
  };
}
