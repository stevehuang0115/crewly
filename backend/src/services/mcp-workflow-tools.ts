/**
 * The workflow tools of the Crewly MCP server: list workflows, run one (with
 * a team the owner has, or one made for the run), read a run, stop a run.
 *
 * Everything goes through the local Crewly backend's HTTP API, so the MCP
 * process holds no state of its own.
 *
 * @module services/mcp-workflow-tools
 */

import { brand } from '../../../config/brand.js';
import path from 'node:path';

/** Timing of `crewly_run_workflow` while a new team starts. */
export const WORKFLOW_TOOL_TIMING = {
  /** How long to wait for the new team's lead to be ready. */
  READY_TIMEOUT_MS: 150_000,
  /** Pause between two looks at the team. */
  READY_POLL_MS: 3_000,
} as const;

/** Result of one tool call: data for the caller, or an error message. */
export type WorkflowToolOutcome = { ok: true; data: unknown } | { ok: false; error: string };

/** What the tools need from the MCP server. */
export interface WorkflowToolDeps {
  /** Calls the local backend (`/api/...`). Throws when it cannot be reached. */
  fetch(apiPath: string, init?: RequestInit): Promise<Response>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  /** Folder the caller works in (default: the process's). */
  cwd?(): string;
}

interface ApiBody<T> {
  success?: boolean;
  data?: T;
  error?: string;
  code?: string;
}

interface PlannedMember {
  position: string;
  role: string;
  name: string;
  runtime: string;
  runtimeLabel: string;
  canDelegate: boolean;
  systemPrompt: string;
}

interface PlanData {
  plan: { ok: boolean; teamName: string; members: PlannedMember[]; sessions: number; maxSessions: number; notes: string[]; problems: string[] };
  readyTeams: Array<{ teamId: string; teamName: string }>;
  inputs: Array<{ id: string; label?: string; type?: string; required?: boolean; options?: string[] }>;
}

interface TeamData {
  id: string;
  name: string;
  members?: Array<{ id: string; name: string; sessionName?: string; agentStatus?: string; canDelegate?: boolean }>;
}

const fail = (error: string): WorkflowToolOutcome => ({ ok: false, error });
const done = (data: unknown): WorkflowToolOutcome => ({ ok: true, data });
const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/**
 * The workflow tools.
 *
 * @example
 * const tools = new McpWorkflowTools({ fetch: (p, init) => fetch(`http://localhost:8787${p}`, init) });
 * await tools.runWorkflow({ workflow: 'build-and-review', inputs: { change: 'Add a health check' } });
 */
export class McpWorkflowTools {
  constructor(private readonly deps: WorkflowToolDeps) {}

  private async call<T>(apiPath: string, init?: RequestInit): Promise<{ status: number; ok: boolean; body: ApiBody<T> }> {
    const response = await this.deps.fetch(apiPath, init);
    const body = (await response.json().catch(() => ({}))) as ApiBody<T>;
    return { status: response.status, ok: response.ok && body.success !== false, body };
  }

  /**
   * crewly_list_workflows: the workflows on this machine.
   *
   * @returns Id, name, what it does, and the positions it needs
   */
  async listWorkflows(): Promise<WorkflowToolOutcome> {
    const res = await this.call<Array<Record<string, unknown>>>('/api/workflows');
    if (!res.ok) return fail(res.body.error ?? `HTTP ${res.status}`);
    return done({
      workflows: (res.body.data ?? []).map((w) => ({
        id: w.id,
        name: w.name,
        description: w.description,
        valid: w.valid,
        agents: w.agents,
        steps: w.stepCount,
        source: w.source,
      })),
      next: 'Start one with crewly_run_workflow.',
    });
  }

  /**
   * crewly_run_workflow.
   *
   * With `teamId` the workflow runs on that team. Without it, and without
   * `confirm`, nothing is started: the answer lists the teams that could run
   * it and the team Crewly would make. With `confirm: true` that team is
   * made, started in the project folder, and given the workflow.
   *
   * @param args - { workflow, inputs?, teamId?, confirm?, projectPath?, maxSessions? }
   * @returns The run, or the plan to show the owner
   */
  async runWorkflow(args: Record<string, unknown>): Promise<WorkflowToolOutcome> {
    const workflow = typeof args.workflow === 'string' ? args.workflow.trim() : '';
    if (!workflow) return fail('workflow is required (an id from crewly_list_workflows)');
    const inputs = args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs) ? (args.inputs as Record<string, unknown>) : {};
    const id = encodeURIComponent(workflow);

    const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : '';
    if (teamId) return this.startRun(id, teamId, inputs);

    const maxSessions = typeof args.maxSessions === 'number' ? args.maxSessions : undefined;
    const planned = await this.call<PlanData>(`/api/workflows/${id}/plan`, json(maxSessions ? { maxSessions } : {}));
    if (!planned.ok || !planned.body.data) {
      if (planned.status === 404) return fail(`${planned.body.error ?? `There is no workflow "${workflow}"`}. List them with crewly_list_workflows.`);
      return fail(planned.body.error ?? `HTTP ${planned.status}`);
    }
    const { plan, readyTeams, inputs: wanted } = planned.body.data;
    const missing = wanted.filter((i) => i.required && !String(inputs[i.id] ?? '').trim());
    const proposal = {
      teamName: plan.teamName,
      members: plan.members.map((m) => ({ name: m.name, position: m.position, role: m.role, runsOn: m.runtimeLabel })),
      notes: plan.notes,
    };

    if (args.confirm !== true) {
      return done({
        started: false,
        workflow,
        inputs: wanted,
        ...(missing.length > 0 ? { missingInputs: missing.map((i) => i.id) } : {}),
        teamsThatCanRunItNow: readyTeams,
        teamCrewlyWouldMake: plan.ok ? proposal : null,
        ...(plan.problems.length > 0 ? { whyNoNewTeam: plan.problems } : {}),
        next:
          readyTeams.length > 0
            ? 'Ask the owner which to use. Call again with teamId for a team they have, or with confirm: true to make the new team.'
            : plan.ok
              ? 'Nothing is started yet. Show the owner the team and what it starts, and call again with confirm: true when they agree.'
              : 'This workflow cannot be started from here yet; see whyNoNewTeam.',
      });
    }

    if (missing.length > 0) return fail(`Missing input: ${missing.map((i) => `${i.id} (${i.label ?? i.id})`).join(', ')}`);
    if (!plan.ok) return fail(plan.problems.join(' '));

    const projectPath = path.resolve(typeof args.projectPath === 'string' && args.projectPath.trim() ? args.projectPath.trim() : (this.deps.cwd ?? process.cwd)());
    const project = await this.projectFor(projectPath);
    if (typeof project === 'string') return fail(project);

    const created = await this.call<TeamData>(
      '/api/teams',
      json({
        name: plan.teamName,
        description: `Made to run the workflow "${workflow}". Its agents are stopped when the run is over.`,
        hierarchical: true,
        madeForWorkflow: workflow,
        projectIds: [project.id],
        members: plan.members.map((m) => ({ name: m.name, role: m.role, systemPrompt: m.systemPrompt, runtimeType: m.runtime, canDelegate: m.canDelegate })),
      }),
    );
    const team = created.body.data;
    if (!created.ok || !team?.id) return fail(`Could not make the team: ${created.body.error ?? `HTTP ${created.status}`}`);

    const started = await this.call<unknown>(`/api/teams/${encodeURIComponent(team.id)}/start`, json({ projectId: project.id }));
    if (!started.ok) {
      return fail(`The team "${team.name}" was made (${team.id}) but could not be started: ${started.body.error ?? `HTTP ${started.status}`}. Nothing is running.`);
    }

    const ready = await this.waitForLead(team.id);
    if (!ready) {
      return done({
        started: false,
        teamId: team.id,
        teamName: team.name,
        note: `The team is starting but its lead was not ready after ${Math.round(WORKFLOW_TOOL_TIMING.READY_TIMEOUT_MS / 1000)} s. Check it with crewly_get_teams, then call crewly_run_workflow again with this teamId and the same inputs.`,
      });
    }
    const run = await this.startRun(id, team.id, inputs);
    return run.ok ? done({ ...(run.data as object), team: proposal, projectPath: project.path }) : run;
  }

  /** Starts the run on a team and shapes the answer. */
  private async startRun(id: string, teamId: string, inputs: Record<string, unknown>): Promise<WorkflowToolOutcome> {
    const res = await this.call<{ run: Record<string, unknown>; fit?: unknown }>(`/api/workflows/${id}/run`, json({ teamId, inputs }));
    if (!res.ok || !res.body.data) {
      const fit = (res.body.data as { fit?: { agents?: Array<{ agentId: string; gaps?: string[] }> } } | undefined)?.fit;
      const gaps = (fit?.agents ?? []).flatMap((a) => (a.gaps ?? []).map((g) => `${a.agentId}: ${g}`));
      return fail(`${res.body.error ?? `HTTP ${res.status}`}${gaps.length > 0 ? ` — ${gaps.join('; ')}` : ''}`);
    }
    const run = res.body.data.run;
    return done({
      started: true,
      runId: run.runId,
      workflow: run.workflowId,
      teamId: run.teamId,
      teamName: run.teamName,
      lead: run.decomposerName,
      deadline: run.deadline,
      briefDelivered: run.briefDelivered,
      next: 'Follow it with crewly_get_run. Stop it with crewly_stop_run.',
    });
  }

  /** The Crewly project for a folder; it is added when Crewly does not know it. */
  private async projectFor(projectPath: string): Promise<{ id: string; path: string } | string> {
    const listed = await this.call<Array<{ id: string; path: string }>>('/api/projects');
    const known = (listed.body.data ?? []).find((p) => path.resolve(p.path) === projectPath);
    if (known) return known;
    const added = await this.call<{ id: string; path: string }>('/api/projects', json({ path: projectPath }));
    if (!added.ok || !added.body.data?.id) return brand`Could not add the folder ${projectPath} as a Crewly project: ${added.body.error ?? `HTTP ${added.status}`}`;
    return added.body.data;
  }

  /** Waits until the team's lead is ready to take the workflow. */
  private async waitForLead(teamId: string): Promise<boolean> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const now = this.deps.now ?? Date.now;
    const until = now() + WORKFLOW_TOOL_TIMING.READY_TIMEOUT_MS;
    for (;;) {
      const res = await this.call<TeamData>(`/api/teams/${encodeURIComponent(teamId)}`).catch(() => null);
      const members = res?.body.data?.members ?? [];
      const lead = members.find((m) => m.canDelegate) ?? members[0];
      if (lead?.agentStatus === 'active') return true;
      if (now() >= until) return false;
      await sleep(WORKFLOW_TOOL_TIMING.READY_POLL_MS);
    }
  }

  /**
   * crewly_get_run: where a run is. Without `runId`, the latest runs.
   *
   * @param args - { runId? }
   * @returns The run's state, steps and tasks, or the list
   */
  async getRun(args: Record<string, unknown>): Promise<WorkflowToolOutcome> {
    const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
    if (!runId) {
      const res = await this.call<Array<Record<string, unknown>>>('/api/workflows/runs');
      if (!res.ok) return fail(res.body.error ?? `HTTP ${res.status}`);
      return done({
        runs: (res.body.data ?? []).slice(0, 10).map((r) => ({
          runId: r.runId,
          workflow: r.workflowId,
          team: r.teamName,
          startedAt: r.startedAt,
          ...(r.closedAt ? { closedAt: r.closedAt } : {}),
        })),
      });
    }
    const res = await this.call<Record<string, unknown>>(`/api/workflows/runs/${encodeURIComponent(runId)}`);
    if (!res.ok || !res.body.data) return fail(res.body.error ?? `HTTP ${res.status}`);
    return done(res.body.data);
  }

  /**
   * crewly_stop_run: cancel a run. A team made for the run is stopped.
   *
   * @param args - { runId }
   * @returns What was stopped
   */
  async stopRun(args: Record<string, unknown>): Promise<WorkflowToolOutcome> {
    const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
    if (!runId) return fail('runId is required');
    const res = await this.call<{ run: Record<string, unknown>; wasOpen: boolean; teamStopped: boolean }>(`/api/workflows/runs/${encodeURIComponent(runId)}/stop`, json({}));
    if (!res.ok || !res.body.data) return fail(res.body.error ?? `HTTP ${res.status}`);
    const { run, wasOpen, teamStopped } = res.body.data;
    return done({
      runId,
      stopped: wasOpen,
      teamStopped,
      note: `${wasOpen ? 'The run is cancelled.' : 'The run was already over.'} ${
        teamStopped ? `The team "${String(run.teamName ?? '')}" was made for it and its agents are stopped.` : 'Its team is one the owner already had, or still has another run, and is left as it is.'
      }`,
    });
  }
}
