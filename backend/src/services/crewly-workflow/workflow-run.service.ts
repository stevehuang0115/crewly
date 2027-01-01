/**
 * Starting a workflow run, and the one limit Crewly itself keeps on it.
 *
 * A workflow with `flow: brief` (the default) has no engine. Its run is:
 * 1. the fit check passes for the chosen team,
 * 2. one Request is created and assigned to the decomposer's agent,
 * 3. the decomposer receives the workflow brief as a message,
 * 4. from there the team's ordinary delegate, verify and rework paths carry it.
 *
 * Crewly keeps the run's time limit: when `stop.maxMinutes` is over and the
 * Request is still open, the decomposer is told to stop and report. Everything
 * else in the file is an instruction in the brief.
 *
 * A workflow with `flow: kept` is walked by Crewly step by step (`handIn`,
 * `answerOwner`), and one with `flow: program` is walked by its own program,
 * which reports each step (`openProgramRun`, `reportStep`, `finishRun`). The
 * rules are in workflow-keeper.ts.
 *
 * @module services/crewly-workflow/workflow-run.service
 */

import { brandText } from '../../../../config/brand.js';
import { RUN_OWNER_VERDICTS_KEPT } from './workflow-standard-feedback.js';
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Team } from '../../types/index.js';
import type { CreateRequestInput, Request as CrewlyRequest } from '../../types/v2/request.types.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { renderWorkflowBrief } from './workflow-brief.js';
import { renderStandardResearchBrief, standardStateOf } from './workflow-standard.js';
import { checkWorkflowFit, type WorkflowFitDeps } from './workflow-fit.js';
import { deriveWorkflowRunEvents, stepOfMessage, WorkflowRunEventLog, WORKFLOW_RUN_EVENT_TEXT_MAX, type WorkflowRunEvent } from './workflow-run-events.js';
import { buildWorkflowRunView, type WorkflowRunView } from './workflow-run-view.js';
import type { WorkflowBundledSkill, WorkflowDefinition, WorkflowFit, WorkflowStandardState } from './workflow.types.js';
import { backStepOf, checkEnvOf, decideHandIn, flowOf, nextStepsOf, runStepChecks, stepMessage, type CheckRunner, type StepCheckResult, type StepProgress, type WorkflowFlow } from './workflow-keeper.js';

/** File under the Crewly home that lists workflow runs. */
export const WORKFLOW_RUNS_FILE = 'workflow-runs.json';
/** How often the time limit of open runs is checked. */
export const WORKFLOW_DEADLINE_CHECK_MS = 60_000;
/** Runs kept in the file; older finished ones are dropped. */
export const WORKFLOW_RUNS_KEPT = 200;
/** Longest value accepted for one input, in characters. */
export const WORKFLOW_INPUT_MAX_CHARS = 20_000;

/** One step of a workflow, as a run remembers it. */
export interface WorkflowRunStep {
  id: string;
  /** Position that does the step. */
  agent: string;
  does: string;
}

/** One started run. */
export interface WorkflowRun {
  runId: string;
  workflowId: string;
  workflowVersion: string;
  /** Name of the workflow when the run started. */
  workflowName?: string;
  teamId: string;
  /** Name of the team when the run started. */
  teamName?: string;
  /** The workflow's steps when the run started, so the run can be shown after the file changes. */
  steps?: WorkflowRunStep[];
  /** Step ids after which the run waits for the owner. */
  ownerGates?: string[];
  requestId: string;
  /** Session of the decomposer's agent; empty when that member has never been started. */
  decomposerSession: string;
  /** The decomposer's name, for people (runs started before this was recorded have none). */
  decomposerName?: string;
  startedAt: string;
  /** When `stop.maxMinutes` is over. */
  deadline: string;
  /** Whether the brief reached the decomposer when the run started. */
  briefDelivered: boolean;
  /** Version of the team's standard pack the run was started with. */
  standardVersion?: number;
  /** Set when the time-up message was sent. */
  timeUpSentAt?: string;
  /** Set when the Request was found closed. */
  closedAt?: string;
  /** Verdicts handed to Crewly, oldest first (specs/2026-12-28-workflow-calibration.md) */
  verdicts?: WorkflowRunVerdict[];
  /** What the owner decided about the run's work, oldest first */
  ownerVerdicts?: WorkflowRunOwnerVerdict[];
  /** Who keeps the flow; absent on a `brief` run */
  flow?: WorkflowFlow;
  /** Where each step stands (`kept` and `program` runs) */
  progress?: Record<string, StepProgress>;
  /** Sessions that fill each position, so a step is handed in by someone who holds it */
  stepMembers?: Record<string, string[]>;
  /** Where each thing the steps produced is, by name */
  outputs?: Record<string, string>;
  /** Folder the steps' checks run in */
  folder?: string;
  /** Rework rounds used */
  rounds?: number;
  /** Step after which the run waits for the owner's yes */
  waitingOwner?: string;
  /** How the run ended (`kept` and `program` runs) */
  outcome?: 'done' | 'failed' | 'stopped';
  /** The last word on how it ended */
  outcomeNote?: string;
  /** What walks a `program` run, in its own words */
  program?: string;
}

/** What a hand-in came to. */
export interface WorkflowHandInResult {
  run: WorkflowRun;
  accepted: boolean;
  /** Why it did not count, or what happens next */
  message: string;
  checks: StepCheckResult[];
  /** Steps opened by this hand-in */
  opened: string[];
}

/** Most characters kept of a note or of where an output is. */
export const WORKFLOW_STEP_NOTE_MAX = 500;

/** The owner's decision on a run's work. */
export interface WorkflowRunOwnerVerdict {
  verdict: 'accepted' | 'rejected';
  at: string;
  /** `owner`, or the session of the agent that passed the owner's words on */
  by: string;
  relayed?: boolean;
  item?: string;
  note?: string;
  /** The run's score when the owner decided */
  score?: number;
}

/** One verifier's verdict on a run's work. */
export interface WorkflowRunVerdict {
  /** Who judged (the caller's identity) */
  by: string;
  score: number;
  at: string;
  /** Which piece of work, when the run makes several */
  item?: string;
  note?: string;
}

/** Most verdicts kept on one run. */
export const WORKFLOW_RUN_VERDICTS_KEPT = 100;

/**
 * A run's score: for each piece of work the mean of each verifier's latest
 * verdict, then the mean over the pieces.
 *
 * @param verdicts - The run's verdicts
 * @returns The score, or undefined without verdicts
 */
export function runScoreOf(verdicts: readonly WorkflowRunVerdict[] | undefined): number | undefined {
  if (!verdicts?.length) return undefined;
  const latest = new Map<string, Map<string, number>>();
  for (const v of verdicts) {
    const item = v.item ?? '';
    if (!latest.has(item)) latest.set(item, new Map());
    latest.get(item)!.set(v.by, v.score);
  }
  const means = [...latest.values()].map((byVerifier) => [...byVerifier.values()].reduce((a, b) => a + b, 0) / byVerifier.size);
  return Math.round((means.reduce((a, b) => a + b, 0) / means.length) * 10) / 10;
}

/** What the run service needs from the rest of Crewly. */
export interface WorkflowRunDeps {
  getTeam(teamId: string): Promise<Team | undefined>;
  createRequest(input: CreateRequestInput): Promise<CrewlyRequest>;
  getRequest(id: string): Promise<CrewlyRequest | null>;
  sendToAgent(sessionName: string, message: string): Promise<{ success: boolean; error?: string }>;
  /** Tasks recorded under a Request. Without it a run is shown with no tasks. */
  listTasks?(requestId: string): Promise<WorkItem[]>;
  fit: WorkflowFitDeps;
  /** Verifiers with a passing calibration record on the team's pack as it is now. */
  calibrated?(def: WorkflowDefinition, teamId: string): Promise<string[]>;
  /** A verdict was recorded: `score` is the run's score with it (best-effort, e.g. key results). */
  onVerdict?(input: { run: WorkflowRun; score: number; by: string }): Promise<unknown>;
  /** Closes a Request as cancelled. Without it a run cannot be stopped. */
  cancelRequest?(id: string): Promise<void>;
  /**
   * Stops the agents of a team that was made for one workflow run
   * (`Team.madeForWorkflow`). Called once its last run is over.
   */
  stopTeam?(team: Team): Promise<void>;
  /**
   * Where a workflow's standard stands for a team. Without it a version 2
   * workflow whose standard is a pack cannot start: nobody could say the pack
   * is there and confirmed.
   */
  standard?(def: WorkflowDefinition, teamId: string): Promise<WorkflowStandardState>;
  /** Runs one check command (tests replace it). */
  runCheck?: CheckRunner;
  /** The command name members type (default `crewly`). */
  command?: string;
  /** Folder of the runs file (default: the Crewly home). */
  homeDir?: string;
  now?: () => Date;
}

/** A run could not start; `code` says why. */
export class WorkflowRunError extends Error {
  constructor(
    public readonly code: 'team-not-found' | 'not-ready' | 'bad-input' | 'run-not-found' | 'standard-not-ready' | 'not-calibrated' | 'run-closed' | 'step-refused' | 'wrong-flow',
    message: string,
    public readonly fit?: WorkflowFit,
    public readonly standard?: WorkflowStandardState,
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
  private readonly events: WorkflowRunEventLog;

  constructor(private readonly deps: WorkflowRunDeps) {
    this.events = new WorkflowRunEventLog(deps.homeDir ?? getCrewlyHomePath());
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private command(): string {
    return this.deps.command ?? 'crewly';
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
   * @param bundled - Skills the workflow comes with
   * @returns The fit
   * @throws WorkflowRunError when the team does not exist
   */
  async fit(def: WorkflowDefinition, teamId: string, bundled: readonly WorkflowBundledSkill[] = []): Promise<WorkflowFit> {
    const team = await this.deps.getTeam(teamId);
    if (!team) throw new WorkflowRunError('team-not-found', `There is no team "${teamId}"`);
    return checkWorkflowFit(def, team, this.deps.fit, bundled);
  }

  /**
   * Starts a run: one Request for the decomposer, and the brief as a message.
   *
   * @param def - A valid workflow
   * @param teamId - The team that runs it
   * @param rawInputs - Values the person filled in
   * @param bundled - Skills the workflow comes with; the brief names their folders
   * @returns The run and the brief that was sent
   * @throws WorkflowRunError when the team is missing, does not fit, or an input is wrong
   */
  async start(def: WorkflowDefinition, teamId: string, rawInputs: unknown, bundled: readonly WorkflowBundledSkill[] = []): Promise<{ run: WorkflowRun; brief: string; fit: WorkflowFit }> {
    if (flowOf(def) === 'program') {
      throw new WorkflowRunError('wrong-flow', `This workflow is run by its own program${def.program?.note ? `: ${def.program.note}` : ''}. Crewly shows its runs; it does not start them.`);
    }
    const inputs = checkWorkflowInputs(def, rawInputs);
    const team = await this.deps.getTeam(teamId);
    if (!team) throw new WorkflowRunError('team-not-found', `There is no team "${teamId}"`);
    const fit = await checkWorkflowFit(def, team, this.deps.fit, bundled);
    if (!fit.ready) throw new WorkflowRunError('not-ready', `The team "${team.name}" is not ready for this workflow`, fit);

    const standard = await this.standardOf(def, teamId);
    if (!standard.canRun) {
      throw new WorkflowRunError(
        'standard-not-ready',
        `The team "${team.name}" has no confirmed standard for this workflow yet. ${standard.problems.join(' ')}`.trim(),
        fit,
        standard,
      );
    }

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
      description: renderWorkflowBrief(def, { inputs, fit, deadline, bundledSkills: bundled, standard }),
      assignee: decomposer.sessionName,
      // The decomposer breaks the job down; this keeps the automatic planner off it.
      intentLevel: 'L1',
      intentCategory: 'planning',
      tags: ['workflow', `workflow:${def.id}`],
    });
    const kept = flowOf(def) === 'kept';
    const first = def.steps[0];
    const written = renderWorkflowBrief(def, { inputs, fit, deadline, requestId: request.id, runId, bundledSkills: bundled, standard });
    const brief = kept
      ? `${written}\n\n## How this run moves\n${brandText('Crewly walks the steps of this run. A step is open for one position at a time; the member who holds it is told when it opens. Nothing moves on by saying so: a step counts when it is handed in and its checks pass. Do not start a later step early and do not hand out work for a step that is not open.')}\n\n${stepMessage({ def, step: first, runId, command: this.command(), carried: inputs })}`
      : written;
    const sent = await this.deps.sendToAgent(decomposer.sessionName, brief).catch((error: Error) => ({ success: false, error: error.message }));

    const run: WorkflowRun = {
      runId,
      workflowId: def.id,
      workflowVersion: def.version,
      workflowName: def.name,
      teamId,
      teamName: team.name,
      steps: def.steps.map((step) => ({ id: step.id, agent: step.agent, does: step.does })),
      ownerGates: (def.humanGates ?? []).map((gate) => gate.after),
      requestId: request.id,
      decomposerSession: decomposer.sessionName,
      decomposerName: decomposer.name,
      startedAt: started.toISOString(),
      deadline,
      briefDelivered: sent.success,
      ...(standard.pack ? { standardVersion: standard.pack.version } : {}),
      ...(kept
        ? {
            flow: 'kept' as const,
            progress: { [first.id]: { state: 'working' as const, attempts: 0, sentBack: 0, startedAt: started.toISOString() } },
            stepMembers: Object.fromEntries(fit.agents.map((a) => [a.agentId, a.members.map((m) => m.sessionName).filter(Boolean)])),
            outputs: { ...inputs },
            ...(folderOf(inputs) ? { folder: folderOf(inputs) } : {}),
            rounds: 0,
          }
        : {}),
    };
    await this.update((runs) => [run, ...runs]);
    return { run, brief, fit };
  }

  /**
   * Where a workflow's standard stands for a team.
   *
   * @param def - A valid workflow
   * @param teamId - The team
   * @returns The state; a pack nobody can read counts as missing
   */
  async standardOf(def: WorkflowDefinition, teamId: string): Promise<WorkflowStandardState> {
    if (def.schemaVersion !== 2 || def.standard?.kind !== 'exemplars') return standardStateOf(def, undefined, this.now());
    if (!this.deps.standard) return { state: 'missing', canRun: false, problems: [brandText('This Crewly cannot read standard packs.')] };
    return this.deps.standard(def, teamId);
  }

  /**
   * Asks the workflow's research agent to put the team's standard pack together.
   *
   * @param def - A valid workflow whose standard may come from research
   * @param teamId - The team
   * @param folder - Where the pack is kept
   * @param bundled - Skills the workflow comes with
   * @returns Who was asked, and whether the message reached them
   */
  async requestStandard(def: WorkflowDefinition, teamId: string, folder: string, bundled: readonly WorkflowBundledSkill[] = []): Promise<{ agentId: string; memberName: string; sessionName: string; delivered: boolean }> {
    const agentId = def.standard?.kind === 'exemplars' ? def.standard.research?.agent : undefined;
    if (!agentId) throw new WorkflowRunError('bad-input', 'This workflow names no agent that finds its standard: the owner provides the pack');
    const team = await this.deps.getTeam(teamId);
    if (!team) throw new WorkflowRunError('team-not-found', `There is no team "${teamId}"`);
    const fit = await checkWorkflowFit(def, team, this.deps.fit, bundled);
    const filled = fit.agents.find((a) => a.agentId === agentId)?.members[0];
    const member = (team.members ?? []).find((m) => m.id === filled?.id);
    if (!member) throw new WorkflowRunError('not-ready', `No member of "${team.name}" fills the ${agentId} position`, fit);
    const current = await this.standardOf(def, teamId);
    const brief = renderStandardResearchBrief(def, { teamId, teamName: team.name, folder, current });
    const sent = await this.deps.sendToAgent(member.sessionName, brief).catch((error: Error) => ({ success: false, error: error.message }));
    return { agentId, memberName: member.name, sessionName: member.sessionName, delivered: sent.success };
  }

  /**
   * A verifier hands in its verdict on a run's work. For a workflow with a
   * standard pack, only a verifier Crewly has a passing calibration record
   * for is heard.
   *
   * @param runId - The run
   * @param def - The run's workflow as it is now
   * @param raw - `{ score, item?, note? }`
   * @param by - Who judges (the caller's identity)
   * @returns The run with the verdict, and its score
   * @throws WorkflowRunError `run-not-found`, `run-closed`, `bad-input`, `not-calibrated`
   */
  async recordVerdict(runId: string, def: WorkflowDefinition, raw: unknown, by: string): Promise<{ run: WorkflowRun; score: number }> {
    const run = (await this.listRuns()).find((r) => r.runId === runId);
    if (!run) throw new WorkflowRunError('run-not-found', `There is no workflow run "${runId}"`);
    if (run.closedAt) throw new WorkflowRunError('run-closed', 'This run is over: a verdict can no longer be added to it');
    const body = (raw && typeof raw === 'object' ? raw : {}) as { score?: unknown; item?: unknown; note?: unknown };
    if (typeof body.score !== 'number' || !Number.isFinite(body.score)) throw new WorkflowRunError('bad-input', 'score must be a number');
    const scale = def.verifier.scale;
    if (scale && (body.score < scale.min || body.score > scale.max)) throw new WorkflowRunError('bad-input', `score must be from ${scale.min} to ${scale.max}`);
    if (def.schemaVersion === 2 && def.standard?.kind === 'exemplars') {
      const calibrated = this.deps.calibrated ? await this.deps.calibrated(def, run.teamId) : [];
      if (!calibrated.includes(by)) {
        throw new WorkflowRunError(
          'not-calibrated',
          `${by} has no passing calibration on this team's standard pack, so its verdict does not count. Calibrate first: crewly workflow standard ${def.id} --team ${run.teamId} --calibrate '<scores>'`,
        );
      }
    }
    const verdict: WorkflowRunVerdict = {
      by,
      score: body.score,
      at: this.now().toISOString(),
      ...(typeof body.item === 'string' && body.item.trim() ? { item: body.item.trim().slice(0, 120) } : {}),
      ...(typeof body.note === 'string' && body.note.trim() ? { note: body.note.trim().slice(0, 500) } : {}),
    };
    let updated: WorkflowRun = run;
    await this.update((runs) =>
      runs.map((r) => {
        if (r.runId !== runId) return r;
        updated = { ...r, verdicts: [...(r.verdicts ?? []), verdict].slice(-WORKFLOW_RUN_VERDICTS_KEPT) };
        return updated;
      }),
    );
    const score = runScoreOf(updated.verdicts) ?? verdict.score;
    if (this.deps.onVerdict) await this.deps.onVerdict({ run: updated, score, by }).catch(() => null);
    return { run: updated, score };
  }

  /**
   * Keeps the owner's decision on a run's work with the run. A run that is
   * over still takes it: the owner usually decides after the work is handed in.
   *
   * @param runId - The run
   * @param decision - Accepted or sent back, by whom, and the owner's words
   * @returns The run with the decision
   * @throws WorkflowRunError `run-not-found`
   */
  async recordOwnerVerdict(runId: string, decision: Omit<WorkflowRunOwnerVerdict, 'at' | 'score'>): Promise<WorkflowRun> {
    let updated: WorkflowRun | undefined;
    await this.update((runs) =>
      runs.map((r) => {
        if (r.runId !== runId) return r;
        const score = runScoreOf(r.verdicts);
        const entry: WorkflowRunOwnerVerdict = { ...decision, at: this.now().toISOString(), ...(score !== undefined ? { score } : {}) };
        updated = { ...r, ownerVerdicts: [...(r.ownerVerdicts ?? []), entry].slice(-RUN_OWNER_VERDICTS_KEPT) };
        return updated;
      }),
    );
    if (!updated) throw new WorkflowRunError('run-not-found', `There is no workflow run "${runId}"`);
    return updated;
  }

  /**
   * Shows where a run is: its steps, and the tasks delegated under its Request.
   *
   * @param runId - The run
   * @param current - The workflow file as it is now, used when the run kept no steps of its own
   * @returns The view, or null when there is no such run
   */
  async view(runId: string, current?: WorkflowDefinition): Promise<WorkflowRunView | null> {
    const run = (await this.listRuns()).find((r) => r.runId === runId);
    if (!run) return null;
    const [request, items, team] = await Promise.all([
      this.deps.getRequest(run.requestId).catch(() => null),
      this.deps.listTasks ? this.deps.listTasks(run.requestId).catch(() => []) : Promise.resolve([]),
      this.deps.getTeam(run.teamId).catch(() => undefined),
    ]);
    const steps = run.steps ?? (current?.steps ?? []).map((step) => ({ id: step.id, agent: step.agent, does: step.does }));
    const gates = run.ownerGates ?? (current?.humanGates ?? []).map((gate) => gate.after);
    const view = buildWorkflowRunView(run, steps, request, items, team, gates);
    // Every look keeps the hand-offs it can see, so a later look also shows the ones that are gone by then.
    const seen = deriveWorkflowRunEvents({ ...run, steps: [...steps] }, request, items, team);
    return { ...view, events: await this.events.record(run.runId, seen).catch(() => seen) };
  }

  /**
   * Keeps a message one agent sent to another as a hand-off of the run they
   * are both working on: the newest open run of a team that has both of them.
   * A message between agents that share no open run is not kept.
   *
   * @param message - Sender and receiver sessions, the words, and the message id
   * @returns The run it was kept under, or null
   */
  async noteMessage(message: { id: string; from: string; to: string; text: string }): Promise<string | null> {
    if (!message.id || !message.from || !message.to || message.from === message.to || !message.text.trim()) return null;
    const open = (await this.listRuns()).filter((r) => !r.closedAt);
    for (const run of open) {
      const team = await this.deps.getTeam(run.teamId).catch(() => undefined);
      const names = new Map((team?.members ?? []).map((m) => [m.sessionName, m.name]));
      if (!names.has(message.from) || !names.has(message.to)) continue;
      const one = message.text.replace(/\s+/g, ' ').trim();
      const tasks = this.deps.listTasks ? await this.deps.listTasks(run.requestId).catch(() => []) : [];
      const step = stepOfMessage(run, tasks, message.from, message.to);
      const event: WorkflowRunEvent = {
        id: `message:${message.id}`,
        at: this.now().toISOString(),
        kind: 'message',
        from: message.from,
        fromName: names.get(message.from),
        to: message.to,
        toName: names.get(message.to),
        ...(step ? { step } : {}),
        text: one.length > WORKFLOW_RUN_EVENT_TEXT_MAX ? `${one.slice(0, WORKFLOW_RUN_EVENT_TEXT_MAX - 1)}…` : one,
      };
      await this.events.record(run.runId, [event]);
      return run.runId;
    }
    return null;
  }

  /**
   * Tells the decomposer of every run whose time is up, and whose Request is
   * still open, to stop and report. Each run is told once.
   *
   * @returns How many runs were examined, told, and found closed
   */
  async checkDeadlines(): Promise<{ examined: number; told: number; closed: number }> {
    const now = this.now();
    const all = await this.listRuns();
    // A run that was told its time is up goes on until its Request closes: its hand-offs are still kept.
    for (const run of all.filter((r) => !r.closedAt)) await this.view(run.runId).catch(() => null);
    const open = all.filter((r) => !r.timeUpSentAt && !r.closedAt);
    const told: string[] = [];
    const closed: string[] = [];
    const silent: string[] = [];
    for (const run of open) {
      if (run.flow === 'program') {
        // Its program walks it and says when it ends; past the limit it is only marked.
        if (new Date(run.deadline).getTime() <= now.getTime()) silent.push(run.runId);
        continue;
      }
      const request = await this.deps.getRequest(run.requestId).catch(() => null);
      // A kept run ends by its steps; only a cancelled or missing Request closes it from outside.
      if (!request || request.status === 'cancelled' || (request.status === 'done' && run.flow !== 'kept')) {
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
    if (told.length > 0 || closed.length > 0 || silent.length > 0) {
      const at = now.toISOString();
      await this.update((runs) =>
        runs.map((r) => (told.includes(r.runId) || silent.includes(r.runId) ? { ...r, timeUpSentAt: at } : closed.includes(r.runId) ? { ...r, closedAt: at } : r)),
      );
    }
    for (const teamId of new Set(open.filter((r) => closed.includes(r.runId)).map((r) => r.teamId))) await this.releaseTeam(teamId);
    if (closed.length > 0) await this.events.prune(new Set((await this.listRuns()).map((r) => r.runId))).catch(() => 0);
    return { examined: open.length, told: told.length, closed: closed.length };
  }

  // ----- steps kept in code (workflow-keeper.ts) -----

  /** Changes one run under the write lock and returns it as written. */
  private async change(runId: string, fn: (run: WorkflowRun) => WorkflowRun): Promise<WorkflowRun> {
    let out: WorkflowRun | undefined;
    await this.update((runs) =>
      runs.map((r) => {
        if (r.runId !== runId) return r;
        out = fn(r);
        return out;
      }),
    );
    if (!out) throw new WorkflowRunError('run-not-found', `There is no workflow run "${runId}"`);
    return out;
  }

  /** Tells the member who holds a step's position that it is open. */
  private async tellStep(run: WorkflowRun, def: WorkflowDefinition, stepId: string, again?: string): Promise<void> {
    const step = def.steps.find((s) => s.id === stepId);
    const session = step ? (run.stepMembers?.[step.agent] ?? [])[0] : undefined;
    if (!step || !session) return;
    await this.deps.sendToAgent(session, stepMessage({ def, step, runId: run.runId, command: this.command(), again, carried: run.outputs })).catch(() => null);
  }

  /**
   * A member hands in a step of a kept run. The step must be the open one and
   * the caller must hold its position; then the step's checks are run, and a
   * judged step is held to its score. What passes opens the next step; what
   * does not is sent back, and rework rounds are counted here.
   *
   * @param runId - The run
   * @param def - The run's workflow
   * @param stepId - The step handed in
   * @param raw - `{ outputs?: { name: where }, score?, rejected?, note? }`
   * @param by - Who hands it in (session, or `owner`)
   * @param options - `runChecks: false` when the workflow's commands may not be run here
   * @returns Whether it counted, why not, the checks, and the steps it opened
   * @throws WorkflowRunError `run-not-found`, `run-closed`, `wrong-flow`, `step-refused`, `bad-input`
   */
  async handIn(runId: string, def: WorkflowDefinition, stepId: string, raw: unknown, by: string, options: { runChecks?: boolean } = {}): Promise<WorkflowHandInResult> {
    const run = (await this.listRuns()).find((r) => r.runId === runId);
    if (!run) throw new WorkflowRunError('run-not-found', `There is no workflow run "${runId}"`);
    if (run.closedAt) throw new WorkflowRunError('run-closed', 'This run is over: nothing more is handed in to it');
    if (run.flow !== 'kept') throw new WorkflowRunError('wrong-flow', 'The steps of this run are not kept by Crewly, so there is nothing to hand in here');
    const step = def.steps.find((s) => s.id === stepId);
    if (!step) throw new WorkflowRunError('step-refused', `"${stepId}" is not a step of this workflow`);
    const body = (raw && typeof raw === 'object' ? raw : {}) as { outputs?: unknown; score?: unknown; note?: unknown; rejected?: unknown };
    if (body.score !== undefined && (typeof body.score !== 'number' || !Number.isFinite(body.score))) throw new WorkflowRunError('bad-input', 'score must be a number');
    const outputs: Record<string, string> = {};
    if (body.outputs && typeof body.outputs === 'object') {
      for (const [name, value] of Object.entries(body.outputs as Record<string, unknown>)) {
        if (!(step.produces ?? []).includes(name)) throw new WorkflowRunError('bad-input', `"${name}" is not something the ${stepId} step produces`);
        if (typeof value === 'string' && value.trim()) outputs[name] = value.trim().slice(0, WORKFLOW_STEP_NOTE_MAX);
      }
    }
    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, WORKFLOW_STEP_NOTE_MAX) : undefined;
    const score = typeof body.score === 'number' ? body.score : undefined;
    const holders = run.stepMembers?.[step.agent] ?? [];
    if (by !== 'owner' && holders.length > 0 && !holders.includes(by)) {
      throw new WorkflowRunError('step-refused', `The ${stepId} step belongs to the ${step.agent} position, which ${by} does not hold in this run`);
    }
    const progress = run.progress ?? {};
    const judged = def.verifier.step === stepId && def.verifier.independence?.notAuthor;
    const authorStep = judged ? backStepOf(def, step) : undefined;
    if (authorStep && by !== 'owner' && progress[authorStep]?.by === by) {
      throw new WorkflowRunError('step-refused', `Nobody judges their own work: ${by} handed in the ${authorStep} step this one judges`);
    }

    // Cheap questions first; the checks run only when the step is open and complete.
    const common = { def, stepId, progress, outputs, roundsUsed: run.rounds ?? 0, waitingOwner: run.waitingOwner };
    const early = decideHandIn({ ...common, checks: [], score: Number.POSITIVE_INFINITY });
    if (early.kind === 'refuse') throw new WorkflowRunError('step-refused', early.reason);
    let checks: StepCheckResult[] = [];
    if (early.kind === 'pass' && step.checks?.length) {
      checks =
        options.runChecks === false
          ? [{ id: step.checks[0].id, ok: false, tail: 'This workflow came with a plugin, and the commands of a plugin workflow are not run here.' }]
          : await runStepChecks(step.checks, {
              cwd: run.folder && existsSync(run.folder) ? run.folder : os.homedir(),
              env: checkEnvOf({ runId, stepId, outputs: { ...(run.outputs ?? {}), ...outputs } }),
              run: this.deps.runCheck,
            });
    }
    const decision = early.kind === 'pass' ? decideHandIn({ ...common, checks, score, rejected: body.rejected === true }) : early;
    const at = this.now().toISOString();
    const opened: string[] = [];
    let message = '';
    let accepted = false;
    const tell: Array<{ stepId: string; again?: string }> = [];
    let escalate: string | undefined;

    const updated = await this.change(runId, (r) => {
      const now: Record<string, StepProgress> = { ...(r.progress ?? {}) };
      const mine: StepProgress = { ...(now[stepId] ?? { state: 'working', attempts: 0, sentBack: 0 }) };
      mine.attempts += 1;
      mine.by = by;
      mine.checks = checks;
      if (note) mine.note = note;
      if (score !== undefined) mine.score = score;
      const next: WorkflowRun = { ...r, progress: now };
      const open = (id: string, again?: string): void => {
        const before = now[id] ?? { state: 'not-started', attempts: 0, sentBack: 0 };
        now[id] = { ...before, state: 'working', startedAt: before.startedAt ?? at, endedAt: undefined, ...(again ? { sentBack: before.sentBack + 1, lastProblem: again } : {}) };
        opened.push(id);
        tell.push({ stepId: id, again });
      };
      const pass = (why?: string): void => {
        accepted = true;
        now[stepId] = { ...mine, state: 'done', endedAt: at, lastProblem: undefined };
        next.outputs = { ...(r.outputs ?? {}), ...outputs };
        if ((r.ownerGates ?? []).includes(stepId)) {
          next.waitingOwner = stepId;
          message = `${why ? `${why}. ` : ''}The ${stepId} step passed. The run now waits for the owner's yes.`;
          return;
        }
        const following = nextStepsOf(def, stepId).filter((id) => now[id]?.state !== 'done');
        following.forEach((id) => open(id));
        if (following.length === 0 && !def.steps.some((s) => now[s.id]?.state === 'working')) {
          next.closedAt = at;
          next.outcome = 'done';
          message = `${why ? `${why}. ` : ''}The ${stepId} step passed. That was the last step: the run is done.`;
        } else message = `${why ? `${why}. ` : ''}The ${stepId} step passed. Open now: ${following.join(', ') || 'nothing new'}.`;
      };
      switch (decision.kind) {
        case 'pass':
          pass();
          break;
        case 'send-back':
          now[stepId] = { ...mine, state: 'working', sentBack: mine.sentBack + 1, lastProblem: decision.reason };
          message = `Not counted: ${decision.reason}. The step stays open.`;
          break;
        case 'rework': {
          const from = def.steps.findIndex((s) => s.id === decision.backTo);
          const to = def.steps.findIndex((s) => s.id === stepId);
          // What lies between is to be done again once the work comes back.
          def.steps.slice(from + 1, to + 1).forEach((s) => {
            const before = s.id === stepId ? mine : now[s.id];
            if (before) now[s.id] = { ...before, state: 'not-started', endedAt: undefined };
          });
          next.rounds = decision.round;
          open(decision.backTo, `${decision.reason}${note ? `. ${note}` : ''}`);
          message = `${decision.reason}: the work goes back to the ${decision.backTo} step (rework round ${decision.round} of ${def.rework.maxRounds}).`;
          break;
        }
        case 'exhausted':
          if (decision.outcome === 'accept-best') pass(`${decision.reason}; the best version is taken`);
          else if (decision.outcome === 'fail') {
            now[stepId] = { ...mine, state: 'stuck', lastProblem: decision.reason };
            next.closedAt = at;
            next.outcome = 'failed';
            next.outcomeNote = decision.reason;
            message = `${decision.reason}: the run has failed.`;
          } else {
            now[stepId] = { ...mine, state: 'stuck', lastProblem: decision.reason };
            escalate = decision.reason;
            message = `${decision.reason}: the run waits for a decision.`;
          }
          break;
        default:
          message = decision.reason;
      }
      return next;
    });

    for (const t of tell) await this.tellStep(updated, def, t.stepId, t.again);
    if (escalate) {
      const to = (updated.stepMembers?.[def.rework.escalateTo ?? def.decomposer] ?? [])[0] ?? updated.decomposerSession;
      if (to) await this.deps.sendToAgent(to, `[workflow ${def.id}] ${escalate}. The run is held at the ${stepId} step. Tell the owner what was tried and what is still wrong; they decide whether it goes on.`).catch(() => null);
    }
    if (updated.closedAt) await this.releaseTeam(updated.teamId);
    return { run: updated, accepted, message, checks, opened };
  }

  /**
   * The owner answers a kept run that waits for them: after a step with an
   * owner gate, or at a step whose rework rounds are used up.
   *
   * @param runId - The run
   * @param def - The run's workflow
   * @param answer - `yes` lets it go on, `no` ends it
   * @param note - The owner's words
   * @returns The run and the steps that opened
   * @throws WorkflowRunError `run-not-found`, `run-closed`, `wrong-flow`, `step-refused`
   */
  async answerOwner(runId: string, def: WorkflowDefinition, answer: 'yes' | 'no', note?: string): Promise<{ run: WorkflowRun; opened: string[] }> {
    const run = (await this.listRuns()).find((r) => r.runId === runId);
    if (!run) throw new WorkflowRunError('run-not-found', `There is no workflow run "${runId}"`);
    if (run.closedAt) throw new WorkflowRunError('run-closed', 'This run is over');
    if (run.flow !== 'kept') throw new WorkflowRunError('wrong-flow', 'The steps of this run are not kept by Crewly');
    const held = run.waitingOwner ?? def.steps.find((s) => run.progress?.[s.id]?.state === 'stuck')?.id;
    if (!held) throw new WorkflowRunError('step-refused', 'This run is not waiting for the owner');
    const at = this.now().toISOString();
    const opened: string[] = [];
    const words = note?.trim().slice(0, WORKFLOW_STEP_NOTE_MAX);
    const updated = await this.change(runId, (r) => {
      const now: Record<string, StepProgress> = { ...(r.progress ?? {}) };
      const next: WorkflowRun = { ...r, progress: now, waitingOwner: undefined };
      if (answer === 'no') return { ...next, closedAt: at, outcome: 'failed', outcomeNote: words ?? 'The owner said no' };
      if (now[held]) now[held] = { ...now[held], state: 'done', endedAt: now[held].endedAt ?? at };
      for (const id of nextStepsOf(def, held).filter((s) => now[s]?.state !== 'done')) {
        const before = now[id] ?? { state: 'not-started', attempts: 0, sentBack: 0 };
        now[id] = { ...before, state: 'working', startedAt: before.startedAt ?? at };
        opened.push(id);
      }
      if (opened.length === 0) return { ...next, closedAt: at, outcome: 'done' };
      return next;
    });
    for (const id of opened) await this.tellStep(updated, def, id, words ? `The owner said yes: ${words}` : undefined);
    if (updated.closedAt) await this.releaseTeam(updated.teamId);
    return { run: updated, opened };
  }

  /**
   * Opens a run that its own program walks. Nothing is sent to anyone: the
   * program has its agents. The run is recorded so the owner sees it with the
   * team's other runs.
   *
   * @param def - A workflow with `flow: program`
   * @param teamId - The team the run belongs to
   * @param raw - `{ title?, program?, folder? }`
   * @param by - Who opened it
   * @returns The run
   * @throws WorkflowRunError `wrong-flow`, `team-not-found`
   */
  async openProgramRun(def: WorkflowDefinition, teamId: string, raw: unknown, by: string): Promise<WorkflowRun> {
    if (flowOf(def) !== 'program') throw new WorkflowRunError('wrong-flow', 'Only a workflow with flow: program is run by its own program');
    const team = await this.deps.getTeam(teamId);
    if (!team) throw new WorkflowRunError('team-not-found', `There is no team "${teamId}"`);
    const body = (raw && typeof raw === 'object' ? raw : {}) as { title?: unknown; program?: unknown; folder?: unknown };
    const text = (value: unknown, max: number): string | undefined => (typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, max) : undefined);
    const started = this.now();
    const title = text(body.title, 120);
    const run: WorkflowRun = {
      runId: randomUUID(),
      workflowId: def.id,
      workflowVersion: def.version,
      workflowName: title ? `${def.name}: ${title}` : def.name,
      teamId,
      teamName: team.name,
      steps: def.steps.map((step) => ({ id: step.id, agent: step.agent, does: step.does })),
      ownerGates: (def.humanGates ?? []).map((gate) => gate.after),
      requestId: '',
      decomposerSession: '',
      decomposerName: by,
      startedAt: started.toISOString(),
      deadline: new Date(started.getTime() + def.stop.maxMinutes * 60_000).toISOString(),
      briefDelivered: false,
      flow: 'program',
      progress: {},
      program: text(body.program, 200) ?? def.program?.note ?? def.program?.kind ?? 'its own program',
      ...(text(body.folder, 400) ? { folder: text(body.folder, 400) } : {}),
    };
    await this.update((runs) => [run, ...runs]);
    return run;
  }

  /**
   * The program of a `program` run says where one step stands. Crewly keeps
   * what it is told: the program is the one that keeps the order.
   *
   * @param runId - The run
   * @param stepId - The step
   * @param raw - `{ state: working | done | sent-back | stuck, note?, score?, spendUsd? }`
   * @param by - Who reports
   * @returns The run
   * @throws WorkflowRunError `run-not-found`, `run-closed`, `wrong-flow`, `bad-input`
   */
  async reportStep(runId: string, stepId: string, raw: unknown, by: string): Promise<WorkflowRun> {
    const run = (await this.listRuns()).find((r) => r.runId === runId);
    if (!run) throw new WorkflowRunError('run-not-found', `There is no workflow run "${runId}"`);
    if (run.closedAt) throw new WorkflowRunError('run-closed', 'This run is over: nothing more is reported to it');
    if (run.flow !== 'program') throw new WorkflowRunError('wrong-flow', 'Only a run walked by its own program takes step reports');
    if (!(run.steps ?? []).some((s) => s.id === stepId)) throw new WorkflowRunError('bad-input', `"${stepId}" is not a step of this run (${(run.steps ?? []).map((s) => s.id).join(', ')})`);
    const body = (raw && typeof raw === 'object' ? raw : {}) as { state?: unknown; note?: unknown; score?: unknown; spendUsd?: unknown };
    const state = body.state;
    if (state !== 'working' && state !== 'done' && state !== 'sent-back' && state !== 'stuck') throw new WorkflowRunError('bad-input', 'state must be working, done, sent-back or stuck');
    const number = (value: unknown, name: string): number | undefined => {
      if (value === undefined) return undefined;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new WorkflowRunError('bad-input', `${name} must be a number, 0 or more`);
      return value;
    };
    const score = number(body.score, 'score');
    const spendUsd = number(body.spendUsd, 'spendUsd');
    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, WORKFLOW_STEP_NOTE_MAX) : undefined;
    const at = this.now().toISOString();
    return this.change(runId, (r) => {
      const before = r.progress?.[stepId] ?? { state: 'not-started' as const, attempts: 0, sentBack: 0 };
      const after: StepProgress = {
        ...before,
        state: state === 'sent-back' ? 'working' : state,
        startedAt: before.startedAt ?? at,
        by,
        ...(state === 'done' ? { endedAt: at, attempts: before.attempts + 1, lastProblem: undefined } : { endedAt: undefined }),
        ...(state === 'sent-back' ? { attempts: before.attempts + 1, sentBack: before.sentBack + 1, ...(note ? { lastProblem: note } : {}) } : {}),
        ...(state === 'stuck' && note ? { lastProblem: note } : {}),
        ...(note ? { note } : {}),
        ...(score !== undefined ? { score } : {}),
        ...(spendUsd !== undefined ? { spendUsd: Math.round(((before.spendUsd ?? 0) + spendUsd) * 100) / 100 } : {}),
      };
      return { ...r, progress: { ...(r.progress ?? {}), [stepId]: after } };
    });
  }

  /**
   * The program of a `program` run says it is over.
   *
   * @param runId - The run
   * @param raw - `{ outcome: done | failed, note? }`
   * @returns The run
   * @throws WorkflowRunError `run-not-found`, `wrong-flow`, `bad-input`
   */
  async finishRun(runId: string, raw: unknown): Promise<WorkflowRun> {
    const run = (await this.listRuns()).find((r) => r.runId === runId);
    if (!run) throw new WorkflowRunError('run-not-found', `There is no workflow run "${runId}"`);
    if (run.flow !== 'program') throw new WorkflowRunError('wrong-flow', 'Only a run walked by its own program is finished this way');
    const body = (raw && typeof raw === 'object' ? raw : {}) as { outcome?: unknown; note?: unknown };
    if (body.outcome !== 'done' && body.outcome !== 'failed') throw new WorkflowRunError('bad-input', 'outcome must be done or failed');
    if (run.closedAt) return run;
    const outcome = body.outcome;
    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, WORKFLOW_STEP_NOTE_MAX) : undefined;
    const at = this.now().toISOString();
    return this.change(runId, (r) => ({ ...r, closedAt: at, outcome, ...(note ? { outcomeNote: note } : {}) }));
  }

  /**
   * Stops a run: its Request is cancelled, and a team that was made for the
   * run has its agents stopped. A team the owner already had is left running.
   *
   * @param runId - The run
   * @returns The run, whether it was still open, and whether its team was stopped
   * @throws WorkflowRunError `run-not-found`
   */
  async stop(runId: string): Promise<{ run: WorkflowRun; wasOpen: boolean; teamStopped: boolean }> {
    const run = (await this.listRuns()).find((r) => r.runId === runId);
    if (!run) throw new WorkflowRunError('run-not-found', `There is no run "${runId}"`);
    const request = await this.deps.getRequest(run.requestId).catch(() => null);
    const wasOpen = !run.closedAt && Boolean(request) && request?.status !== 'done' && request?.status !== 'cancelled';
    if (wasOpen && this.deps.cancelRequest) await this.deps.cancelRequest(run.requestId);
    const at = this.now().toISOString();
    if (!run.closedAt) await this.update((runs) => runs.map((r) => (r.runId === runId ? { ...r, closedAt: at, ...(r.flow ? { outcome: 'stopped' as const } : {}) } : r)));
    const teamStopped = await this.releaseTeam(run.teamId);
    // One last look, so the stop itself is in the record.
    await this.view(runId).catch(() => null);
    return { run: { ...run, closedAt: run.closedAt ?? at }, wasOpen, teamStopped };
  }

  /**
   * Stops the agents of a team made for a workflow run, once none of its
   * runs is open. Any other team is left alone.
   *
   * @param teamId - Team of a run that just closed
   * @returns Whether the team was stopped
   */
  private async releaseTeam(teamId: string): Promise<boolean> {
    if (!this.deps.stopTeam) return false;
    const team = await this.deps.getTeam(teamId).catch(() => undefined);
    if (!team?.madeForWorkflow) return false;
    if ((await this.listRuns()).some((r) => r.teamId === teamId && !r.closedAt)) return false;
    return this.deps.stopTeam(team).then(
      () => true,
      () => false,
    );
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

/** The folder a run's checks run in: its `repo` or `folder` input, when given. */
function folderOf(inputs: Record<string, string>): string | undefined {
  const value = (inputs.repo ?? inputs.folder ?? '').trim();
  return value && path.isAbsolute(value.replace(/^~(?=\/)/, os.homedir())) ? value.replace(/^~(?=\/)/, os.homedir()) : undefined;
}
