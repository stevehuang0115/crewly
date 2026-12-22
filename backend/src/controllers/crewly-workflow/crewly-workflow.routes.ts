/**
 * REST routes for Crewly Workflows (specs/2026-12-20-crewly-workflow-v1.md).
 *
 * Mounted at `/api/workflows`:
 * - GET  /            list the workflows on this machine
 * - GET  /runs        runs started from here (`?workflowId=` keeps one workflow's)
 * - GET  /runs/:runId where one run is: its steps and the tasks under its request
 * - GET  /:id         one workflow: file, validation report, rules in plain words
 * - POST /:id/fit     `{ teamId }` compare with a team
 * - POST /:id/run     `{ teamId, inputs }` start a run
 *
 * @module controllers/crewly-workflow/crewly-workflow.routes
 */

import { Router, type Request, type Response } from 'express';
import { describeWorkflowRules } from '../../services/crewly-workflow/workflow-brief.js';
import { getWorkflow, listWorkflows } from '../../services/crewly-workflow/workflow-loader.service.js';
import { WorkflowRunError, type WorkflowRunService } from '../../services/crewly-workflow/workflow-run.service.js';
import { planTeamForWorkflow, type PlanRuntime } from '../../services/crewly-workflow/workflow-team-plan.js';
import type { LoadedWorkflow } from '../../services/crewly-workflow/workflow.types.js';
import type { Team } from '../../types/index.js';

/** What the routes need. The loader functions are injectable for tests. */
export interface CrewlyWorkflowRouterDeps {
  runs: WorkflowRunService;
  list?: () => Promise<LoadedWorkflow[]>;
  get?: (id: string) => Promise<LoadedWorkflow | undefined>;
  /** The machine's coding tools, for `POST /:id/plan`. Without it the plan finds none. */
  runtimes?: () => Promise<PlanRuntime[]>;
  /** Every team, for `POST /:id/plan`. */
  teams?: () => Promise<Team[]>;
}

/** The part of a workflow shown in a list. */
function summary(workflow: LoadedWorkflow): Record<string, unknown> {
  const def = workflow.definition;
  return {
    id: workflow.id,
    source: workflow.source,
    ...(workflow.pluginId ? { pluginId: workflow.pluginId } : {}),
    ...(workflow.projectPath ? { projectPath: workflow.projectPath } : {}),
    valid: workflow.validation.valid,
    errorCount: workflow.validation.errors.length,
    name: def?.name ?? workflow.id,
    description: def?.description ?? '',
    version: def?.version ?? '',
    category: def?.category ?? '',
    tags: def?.tags ?? [],
    agents: (def?.agents ?? []).map((a) => ({ id: a.id, role: a.role, count: a.count ?? 1 })),
    stepCount: def?.steps.length ?? 0,
    bundledSkillIds: (workflow.bundledSkills ?? []).map((s) => s.id),
  };
}

/** How many of a team's latest runs `GET /teams/:teamId` returns. */
export const TEAM_RUNS_SHOWN = 20;

function teamIdOf(req: Request): string | null {
  const teamId = (req.body as { teamId?: unknown } | undefined)?.teamId;
  return typeof teamId === 'string' && teamId.trim() ? teamId.trim() : null;
}

/**
 * Creates the workflows router.
 *
 * @param deps - The run service, and optional loader overrides
 * @returns Express router
 */
export function createCrewlyWorkflowRouter(deps: CrewlyWorkflowRouterDeps): Router {
  const router = Router();
  const list = deps.list ?? (() => listWorkflows());
  const get = deps.get ?? ((id: string) => getWorkflow(id));

  /** Loads a runnable workflow, or answers 404 / 422 and returns null. */
  const runnable = async (req: Request, res: Response): Promise<LoadedWorkflow | null> => {
    const workflow = await get(req.params.id);
    if (!workflow) {
      res.status(404).json({ success: false, error: `There is no workflow "${req.params.id}"` });
      return null;
    }
    if (!workflow.definition) {
      res.status(422).json({ success: false, error: 'The workflow file is not valid', data: { validation: workflow.validation } });
      return null;
    }
    return workflow;
  };

  router.get('/', async (_req, res) => {
    try {
      res.json({ success: true, data: (await list()).map(summary) });
    } catch (error) {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  });

  // What the owner can start from a conversation with this team: every valid
  // workflow, whether the team is ready for it, the values it asks for, and the
  // team's latest runs. One call, so the portal does not ask once per workflow.
  router.get('/teams/:teamId', async (req, res) => {
    try {
      const teamId = req.params.teamId;
      const workflows: Array<Record<string, unknown>> = [];
      for (const workflow of await list()) {
        const def = workflow.definition;
        if (!def || !workflow.validation.valid) continue;
        const fit = await deps.runs.fit(def, teamId, workflow.bundledSkills);
        workflows.push({ id: workflow.id, name: def.name, description: def.description ?? '', ready: fit.ready, inputs: def.inputs ?? [], steps: def.steps.map((s) => ({ id: s.id, agent: s.agent, does: s.does })) });
      }
      const runs = (await deps.runs.listRuns()).filter((r) => r.teamId === teamId).slice(0, TEAM_RUNS_SHOWN);
      res.json({ success: true, data: { teamId, workflows, runs } });
    } catch (error) {
      const status = error instanceof WorkflowRunError && error.code === 'team-not-found' ? 404 : 500;
      res.status(status).json({ success: false, error: (error as Error).message });
    }
  });

  router.get('/runs', async (req, res) => {
    try {
      const workflowId = typeof req.query.workflowId === 'string' ? req.query.workflowId : '';
      const runs = await deps.runs.listRuns();
      res.json({ success: true, data: workflowId ? runs.filter((r) => r.workflowId === workflowId) : runs });
    } catch (error) {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  });

  router.get('/runs/:runId', async (req, res) => {
    try {
      const run = (await deps.runs.listRuns()).find((r) => r.runId === req.params.runId);
      if (!run) {
        res.status(404).json({ success: false, error: `There is no run "${req.params.runId}"` });
        return;
      }
      // An older run kept no steps of its own: read them from the file as it is now.
      const current = run.steps ? undefined : (await get(run.workflowId).catch(() => undefined))?.definition;
      const view = await deps.runs.view(run.runId, current);
      if (!view) {
        res.status(404).json({ success: false, error: `There is no run "${req.params.runId}"` });
        return;
      }
      res.json({ success: true, data: view });
    } catch (error) {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  });

  router.get('/:id', async (req, res) => {
    try {
      const workflow = await get(req.params.id);
      if (!workflow) {
        res.status(404).json({ success: false, error: `There is no workflow "${req.params.id}"` });
        return;
      }
      res.json({
        success: true,
        data: {
          ...summary(workflow),
          file: workflow.file,
          validation: workflow.validation,
          definition: workflow.definition ?? null,
          rules: workflow.definition ? describeWorkflowRules(workflow.definition) : [],
          readme: workflow.readme ?? null,
          bundledSkills: workflow.bundledSkills ?? [],
        },
      });
    } catch (error) {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  });

  router.post('/:id/fit', async (req, res) => {
    try {
      const teamId = teamIdOf(req);
      if (!teamId) {
        res.status(400).json({ success: false, error: 'teamId is required' });
        return;
      }
      const workflow = await runnable(req, res);
      if (!workflow?.definition) return;
      res.json({ success: true, data: await deps.runs.fit(workflow.definition, teamId, workflow.bundledSkills) });
    } catch (error) {
      const status = error instanceof WorkflowRunError && error.code === 'team-not-found' ? 404 : 500;
      res.status(status).json({ success: false, error: (error as Error).message });
    }
  });

  /**
   * POST /runs/:runId/stop — cancel the run's Request; a team made for the
   * run has its agents stopped.
   */
  router.post('/runs/:runId/stop', async (req, res) => {
    try {
      res.json({ success: true, data: await deps.runs.stop(req.params.runId) });
    } catch (error) {
      const status = error instanceof WorkflowRunError && error.code === 'run-not-found' ? 404 : 500;
      res.status(status).json({ success: false, error: (error as Error).message });
    }
  });

  /**
   * POST /:id/plan — which teams could run the workflow now, and the team
   * Crewly would make for it from the signed-in coding tools. Changes nothing.
   */
  router.post('/:id/plan', async (req, res) => {
    try {
      const workflow = await runnable(req, res);
      if (!workflow?.definition) return;
      const def = workflow.definition;
      const raw = (req.body as { maxSessions?: unknown } | undefined)?.maxSessions;
      const maxSessions = typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 12 ? raw : undefined;
      const teams = deps.teams ? await deps.teams() : [];
      const fits: Array<{ teamId: string; teamName: string; ready: boolean }> = [];
      for (const team of teams.filter((t) => !t.archived)) {
        const fit = await deps.runs.fit(def, team.id, workflow.bundledSkills).catch(() => null);
        if (fit?.ready) fits.push({ teamId: team.id, teamName: team.name, ready: true });
      }
      const plan = planTeamForWorkflow(def, deps.runtimes ? await deps.runtimes() : [], {
        ...(maxSessions ? { maxSessions } : {}),
        takenNames: teams.map((t) => t.name),
      });
      res.json({ success: true, data: { plan, readyTeams: fits, inputs: def.inputs ?? [] } });
    } catch (error) {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  });

  router.post('/:id/run', async (req, res) => {
    try {
      const teamId = teamIdOf(req);
      if (!teamId) {
        res.status(400).json({ success: false, error: 'teamId is required' });
        return;
      }
      const workflow = await runnable(req, res);
      if (!workflow?.definition) return;
      const { run, fit } = await deps.runs.start(workflow.definition, teamId, (req.body as { inputs?: unknown }).inputs, workflow.bundledSkills);
      res.status(201).json({ success: true, data: { run, fit } });
    } catch (error) {
      if (error instanceof WorkflowRunError) {
        const status = error.code === 'team-not-found' ? 404 : error.code === 'not-ready' ? 409 : 400;
        res.status(status).json({ success: false, error: error.message, code: error.code, ...(error.fit ? { data: { fit: error.fit } } : {}) });
        return;
      }
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  });

  return router;
}
