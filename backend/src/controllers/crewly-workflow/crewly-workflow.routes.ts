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
 * - GET  /:id/standard?teamId=        where the team's standard stands
 * - PUT  /:id/standard                `{ teamId, pack }` save the team's standard pack
 * - POST /:id/standard/research       `{ teamId }` ask the workflow's research agent for the pack
 * - POST /:id/standard/confirm        `{ teamId }` the owner's yes (owner only)
 * - POST /runs/:runId/owner-verdict   `{ verdict, item?, title?, ref?, note?, keep? }` what the owner decided about the work
 *
 * @module controllers/crewly-workflow/crewly-workflow.routes
 */

import { Router, type Request, type RequestHandler, type Response } from 'express';
import { isOwnerCaller, requireOwnerToken } from '../../middleware/caller-identity.middleware.js';
import { WorkflowStandardError, type WorkflowStandardStore } from '../../services/crewly-workflow/workflow-standard.store.js';
import { describeWorkflowRules } from '../../services/crewly-workflow/workflow-brief.js';
import { getWorkflow, listWorkflows } from '../../services/crewly-workflow/workflow-loader.service.js';
import { WorkflowRunError, runScoreOf, type WorkflowRunService } from '../../services/crewly-workflow/workflow-run.service.js';
import { readOwnerVerdict } from '../../services/crewly-workflow/workflow-standard-feedback.js';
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
  /** The standard packs. Without it the standard routes answer 501. */
  standards?: WorkflowStandardStore;
  /** Guards the owner's confirmation (default: the owner gate; tests pass their own). */
  ownerOnly?: RequestHandler;
  /**
   * Ask the owner to confirm a pack that has just become complete (one card
   * per pack version). Absent = the owner confirms with the CLI.
   */
  askOwnerToConfirm?(input: StandardConfirmAsk): Promise<void>;
  /** Who is calling: an agent's session, `owner`, or undefined when unknown */
  callerOf?(req: Request): string | undefined;
  /** Whether the caller is the owner (default: the caller's identity; tests pass their own). */
  isOwner?(req: Request): boolean;
}

/** What the owner is shown when asked to confirm a team's standard pack. */
export interface StandardConfirmAsk {
  workflowId: string;
  workflowName: string;
  teamId: string;
  version: number;
  by: string;
  criteria: string[];
  exemplars: number;
  anchors: number;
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
        const standard = await Promise.resolve().then(() => deps.runs.standardOf(def, teamId)).catch(() => null);
        workflows.push({
          id: workflow.id,
          name: def.name,
          description: def.description ?? '',
          ready: fit.ready,
          inputs: def.inputs ?? [],
          steps: def.steps.map((s) => ({ id: s.id, agent: s.agent, does: s.does })),
          ...(standard
            ? {
                standard: {
                  state: standard.state,
                  canRun: standard.canRun,
                  problems: standard.problems,
                  ...(standard.pack ? { version: standard.pack.version, criteria: standard.pack.criteria.length, exemplars: standard.pack.exemplars.length, anchors: standard.pack.anchors.length } : {}),
                  ...(standard.feedback ? { accepted: standard.feedback.accepted, rejected: standard.feedback.rejected, drift: standard.feedback.drift } : {}),
                },
              }
            : {}),
        });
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
   * POST /runs/:runId/verdict — a verifier hands in its score of a run's
   * work `{ score, item?, note? }`. Who judges comes from the caller.
   */
  router.post('/runs/:runId/verdict', async (req, res) => {
    try {
      const run = (await deps.runs.listRuns()).find((r) => r.runId === req.params.runId);
      const workflow = run ? await get(run.workflowId) : undefined;
      if (!run || !workflow?.definition) {
        res.status(404).json({ success: false, error: run ? `The workflow "${run.workflowId}" of this run can no longer be read` : `There is no workflow run "${req.params.runId}"` });
        return;
      }
      const body = req.body as { by?: unknown };
      const by = (deps.callerOf ? deps.callerOf(req) : undefined) ?? (typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 120) : 'unknown');
      const { run: updated, score } = await deps.runs.recordVerdict(run.runId, workflow.definition, req.body, by);
      res.json({ success: true, data: { runId: updated.runId, score, verdicts: updated.verdicts ?? [] } });
    } catch (error) {
      if (error instanceof WorkflowRunError) {
        const status = error.code === 'run-not-found' ? 404 : error.code === 'not-calibrated' || error.code === 'run-closed' ? 409 : 400;
        res.status(status).json({ success: false, error: error.message, code: error.code });
        return;
      }
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  });

  /** Who calls: the caller's own identity, else what the body says, else unknown. */
  const whoCalls = (req: Request): string => {
    const body = (req.body ?? {}) as { by?: unknown };
    return (deps.callerOf ? deps.callerOf(req) : undefined) ?? (typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 120) : 'unknown');
  };
  /** Answers an error of the step routes with the status its code calls for. */
  const stepFailed = (res: Response, error: unknown): void => {
    if (error instanceof WorkflowRunError) {
      const status = error.code === 'run-not-found' || error.code === 'team-not-found' ? 404 : error.code === 'bad-input' ? 400 : 409;
      res.status(status).json({ success: false, error: error.message, code: error.code });
      return;
    }
    res.status(500).json({ success: false, error: (error as Error).message });
  };
  /** The run and its workflow as it is now, or null once it has answered 404. */
  const runAndWorkflow = async (req: Request, res: Response) => {
    const run = (await deps.runs.listRuns()).find((r) => r.runId === req.params.runId);
    const workflow = run ? await get(run.workflowId) : undefined;
    if (!run || !workflow?.definition) {
      res.status(404).json({ success: false, error: run ? `The workflow "${run.workflowId}" of this run can no longer be read` : `There is no workflow run "${req.params.runId}"` });
      return null;
    }
    return { run, workflow, def: workflow.definition };
  };

  /**
   * POST /runs/:runId/steps/:stepId/hand-in — a member hands in a step of a
   * run whose steps Crewly keeps: `{ outputs?: { name: where }, score?, note? }`.
   * Answers whether it counted, why not, the checks that ran and the steps it opened.
   */
  router.post('/runs/:runId/steps/:stepId/hand-in', async (req, res) => {
    try {
      const at = await runAndWorkflow(req, res);
      if (!at) return;
      const isOwner = deps.isOwner ? deps.isOwner(req) : false;
      const result = await deps.runs.handIn(at.run.runId, at.def, req.params.stepId, req.body, isOwner ? 'owner' : whoCalls(req), { runChecks: at.workflow.source !== 'plugin' });
      res.json({ success: true, data: { runId: result.run.runId, accepted: result.accepted, message: result.message, checks: result.checks, opened: result.opened } });
    } catch (error) {
      stepFailed(res, error);
    }
  });

  /**
   * POST /runs/:runId/owner-answer — the owner lets a waiting run go on
   * (`{ answer: "yes" }`) or ends it (`{ answer: "no" }`), with their words in `note`.
   */
  router.post('/runs/:runId/owner-answer', deps.ownerOnly ?? requireOwnerToken, async (req, res) => {
    try {
      const at = await runAndWorkflow(req, res);
      if (!at) return;
      const body = (req.body ?? {}) as { answer?: unknown; note?: unknown };
      if (body.answer !== 'yes' && body.answer !== 'no') {
        res.status(400).json({ success: false, error: 'answer must be yes or no' });
        return;
      }
      const result = await deps.runs.answerOwner(at.run.runId, at.def, body.answer, typeof body.note === 'string' ? body.note : undefined);
      res.json({ success: true, data: { runId: result.run.runId, opened: result.opened, closed: Boolean(result.run.closedAt) } });
    } catch (error) {
      stepFailed(res, error);
    }
  });

  /**
   * POST /runs/:runId/steps/:stepId/report — the program of a run it walks
   * itself says where a step stands: `{ state, note?, score?, spendUsd? }`.
   */
  router.post('/runs/:runId/steps/:stepId/report', async (req, res) => {
    try {
      const run = await deps.runs.reportStep(req.params.runId, req.params.stepId, req.body, whoCalls(req));
      res.json({ success: true, data: { runId: run.runId, step: req.params.stepId, progress: run.progress?.[req.params.stepId] } });
    } catch (error) {
      stepFailed(res, error);
    }
  });

  /** POST /runs/:runId/finish — the program of a run it walks itself says it is over: `{ outcome: done | failed, note? }`. */
  router.post('/runs/:runId/finish', async (req, res) => {
    try {
      const run = await deps.runs.finishRun(req.params.runId, req.body);
      res.json({ success: true, data: { runId: run.runId, outcome: run.outcome, closedAt: run.closedAt } });
    } catch (error) {
      stepFailed(res, error);
    }
  });

  /**
   * POST /:id/program-run — opens a run of a workflow that its own program
   * walks: `{ teamId, title?, program?, folder? }`. Answers the run id the
   * program reports under.
   */
  router.post('/:id/program-run', async (req, res) => {
    try {
      const teamId = teamIdOf(req);
      if (!teamId) {
        res.status(400).json({ success: false, error: 'teamId is required' });
        return;
      }
      const workflow = await runnable(req, res);
      if (!workflow?.definition) return;
      const run = await deps.runs.openProgramRun(workflow.definition, teamId, req.body, whoCalls(req));
      res.status(201).json({ success: true, data: { runId: run.runId, steps: (run.steps ?? []).map((s) => s.id) } });
    } catch (error) {
      stepFailed(res, error);
    }
  });

  /**
   * POST /runs/:runId/owner-verdict — what the owner decided about a run's
   * work: `{ verdict: accepted | rejected, item?, title?, ref?, note?, keep? }`.
   * It is kept with the run and, when the workflow's standard is a pack,
   * beside the pack, where every later run is briefed with it. An agent may
   * pass the owner's words on (it must quote them in `note`); that is shown
   * as passed on and proves nothing by itself.
   */
  router.post('/runs/:runId/owner-verdict', async (req, res) => {
    try {
      const run = (await deps.runs.listRuns()).find((r) => r.runId === req.params.runId);
      if (!run) {
        res.status(404).json({ success: false, error: `There is no workflow run "${req.params.runId}"` });
        return;
      }
      const read = readOwnerVerdict(req.body);
      if ('error' in read) {
        res.status(400).json({ success: false, error: read.error });
        return;
      }
      const owner = deps.isOwner ? deps.isOwner(req) : isOwnerCaller(req);
      const session = deps.callerOf ? deps.callerOf(req) : undefined;
      if (!owner && !read.value.note) {
        res.status(400).json({ success: false, error: "note is required: quote what the owner said, so the decision can be checked against the owner's own words" });
        return;
      }
      if (!owner && read.value.keep) {
        res.status(403).json({ success: false, error: 'Only the owner adds a piece to the good examples of a standard pack' });
        return;
      }
      const { keep, title, ref, ...decision } = read.value;
      const by = owner ? 'owner' : session ?? 'unknown';
      const updated = await deps.runs.recordOwnerVerdict(run.runId, { ...decision, by, ...(owner ? {} : { relayed: true }) });
      const workflow = await get(run.workflowId).catch(() => undefined);
      const def = workflow?.definition;
      let kept = false;
      let standard: unknown;
      if (def && deps.standards && def.schemaVersion === 2 && def.standard?.kind === 'exemplars') {
        const score = runScoreOf(run.verdicts);
        const saved = await deps.standards
          .addFeedback(def, run.teamId, { runId: run.runId, ...decision, by, ...(owner ? {} : { relayed: true }), ...(title ? { title } : {}), ...(ref ? { ref } : {}), ...(score !== undefined ? { score } : {}), keep })
          .catch(() => null);
        if (saved) {
          kept = saved.kept;
          standard = { state: saved.state.state, ...(saved.state.feedback ? { feedback: saved.state.feedback } : {}) };
        }
      }
      res.json({ success: true, data: { runId: updated.runId, ownerVerdicts: updated.ownerVerdicts ?? [], kept, ...(standard ? { standard } : {}) } });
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
        const status = error.code === 'team-not-found' ? 404 : error.code === 'not-ready' || error.code === 'standard-not-ready' ? 409 : 400;
        const data = { ...(error.fit ? { fit: error.fit } : {}), ...(error.standard ? { standard: error.standard } : {}) };
        res.status(status).json({ success: false, error: error.message, code: error.code, ...(Object.keys(data).length ? { data } : {}) });
        return;
      }
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  });

  // ----- the standard: what good is, per team -----

  /** Answers a standard route's error with the status its code calls for. */
  const standardFailed = (res: Response, error: unknown): void => {
    if (error instanceof WorkflowStandardError) {
      const status = error.code === 'nothing-to-confirm' ? 404 : error.code === 'not-complete' || error.code === 'not-confirmed' || error.code === 'out-of-tries' ? 409 : 400;
      res.status(status).json({ success: false, error: error.message, code: error.code, ...(error.state ? { data: error.state } : {}) });
      return;
    }
    if (error instanceof WorkflowRunError) {
      const status = error.code === 'team-not-found' ? 404 : error.code === 'not-ready' ? 409 : 400;
      res.status(status).json({ success: false, error: error.message, code: error.code });
      return;
    }
    res.status(500).json({ success: false, error: (error as Error).message });
  };

  /** The workflow, the team id and the store of a standard route, or null once it has answered. */
  const standardOf = async (req: Request, res: Response, teamId: string | null) => {
    if (!deps.standards) {
      res.status(501).json({ success: false, error: 'Standard packs are not available here' });
      return null;
    }
    if (!teamId) {
      res.status(400).json({ success: false, error: 'teamId is required' });
      return null;
    }
    const workflow = await runnable(req, res);
    if (!workflow?.definition) return null;
    return { workflow, def: workflow.definition, teamId, store: deps.standards };
  };

  router.get('/:id/standard', async (req, res) => {
    try {
      const teamId = typeof req.query.teamId === 'string' && req.query.teamId.trim() ? req.query.teamId.trim() : null;
      const at = await standardOf(req, res, teamId);
      if (!at) return;
      const [state, calibration] = await Promise.all([at.store.state(at.def, at.teamId), at.store.calibrationOf(at.def, at.teamId)]);
      res.json({ success: true, data: { ...state, calibration } });
    } catch (error) {
      standardFailed(res, error);
    }
  });

  // A verifier hands in its scores of the examples with a known score.
  // Crewly compares and keeps the record; who scored comes from the caller.
  router.post('/:id/standard/calibrate', async (req, res) => {
    try {
      const at = await standardOf(req, res, teamIdOf(req));
      if (!at) return;
      const body = req.body as { scores?: unknown; by?: unknown };
      // The caller's own identity when the request carries one; what the command line says otherwise.
      const by = (deps.callerOf ? deps.callerOf(req) : undefined) ?? (typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 120) : 'unknown');
      res.json({ success: true, data: await at.store.calibrate(at.def, at.teamId, body.scores, by) });
    } catch (error) {
      standardFailed(res, error);
    }
  });

  // Anyone on the machine may put a pack together, an agent included: that is
  // the research. Only the owner's confirmation makes it count.
  router.put('/:id/standard', async (req, res) => {
    try {
      const at = await standardOf(req, res, teamIdOf(req));
      if (!at) return;
      const body = req.body as { pack?: unknown; by?: unknown };
      const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 120) : 'unknown';
      const saved = await at.store.save(at.def, at.teamId, body.pack, by);
      // Complete and waiting only for the owner: one card (best-effort; the CLI still confirms).
      let ownerAsked = false;
      if (saved.state === 'draft' && saved.pack && deps.askOwnerToConfirm) {
        ownerAsked = await deps
          .askOwnerToConfirm({
            workflowId: at.def.id,
            workflowName: at.def.name,
            teamId: at.teamId,
            version: saved.pack.version,
            by,
            criteria: saved.pack.criteria.map((c) => `${c.name} (${c.weight})`),
            exemplars: saved.pack.exemplars.length,
            anchors: saved.pack.anchors.length,
          })
          .then(() => true)
          .catch(() => false);
      }
      res.json({ success: true, data: { ...saved, ownerAsked } });
    } catch (error) {
      standardFailed(res, error);
    }
  });

  router.post('/:id/standard/research', async (req, res) => {
    try {
      const at = await standardOf(req, res, teamIdOf(req));
      if (!at) return;
      const folder = await at.store.folderOf(at.def.id, at.teamId);
      res.json({ success: true, data: await deps.runs.requestStandard(at.def, at.teamId, folder, at.workflow.bundledSkills) });
    } catch (error) {
      standardFailed(res, error);
    }
  });

  router.post('/:id/standard/confirm', deps.ownerOnly ?? requireOwnerToken, async (req, res) => {
    try {
      const at = await standardOf(req, res, teamIdOf(req));
      if (!at) return;
      const by = typeof res.locals.ownerTokenFingerprint === 'string' ? res.locals.ownerTokenFingerprint : 'owner';
      res.json({ success: true, data: await at.store.confirm(at.def, at.teamId, by) });
    } catch (error) {
      standardFailed(res, error);
    }
  });

  return router;
}
