/**
 * Keeping a workflow's steps in code.
 *
 * A workflow says who keeps its flow:
 *
 * - `brief` (the default, and every workflow written before this): the
 *   decomposer reads the steps and is trusted to follow them.
 * - `kept`: Crewly walks the steps. A step opens only when the one before it
 *   passed, a hand-in counts only after the step's checks ran clean, a judged
 *   step moves on only at its score, and rework rounds are counted here.
 * - `program`: the workflow's own program walks the steps and reports each one;
 *   Crewly records what it is told and shows the run like any other.
 *
 * This module is the rules only: no files, no network, no agents. The run
 * service applies what it decides.
 *
 * @module services/crewly-workflow/workflow-keeper
 */

import { spawn } from 'node:child_process';

import type { WorkflowDefinition, WorkflowStep, WorkflowStepCheck } from './workflow.types.js';

/** Who keeps a workflow's flow. */
export type WorkflowFlow = 'brief' | 'kept' | 'program';

/** Where one step of a kept or reported run stands. */
export type StepProgressState = 'not-started' | 'working' | 'done' | 'stuck';

/** The outcome of one check Crewly ran on a hand-in. */
export interface StepCheckResult {
  id: string;
  ok: boolean;
  /** What the check is for, in the workflow's words */
  says?: string;
  /** The end of what the command printed (failures only) */
  tail?: string;
  seconds?: number;
}

/** What a run remembers about one step. */
export interface StepProgress {
  state: StepProgressState;
  /** Hand-ins so far, counted also when they were sent back */
  attempts: number;
  /** Times the step was sent back (by its checks, or from a later judged step) */
  sentBack: number;
  startedAt?: string;
  endedAt?: string;
  /** Who handed it in or reported it */
  by?: string;
  note?: string;
  score?: number;
  /** Checks of the latest hand-in */
  checks?: StepCheckResult[];
  /** Why it was sent back last, in one line */
  lastProblem?: string;
  /** Money the step cost, when its program says so */
  spendUsd?: number;
}

/** Most checks one step may name. */
export const STEP_CHECKS_MAX = 12;
/** Default and longest time one check may run (seconds). */
export const STEP_CHECK_DEFAULT_SECONDS = 300;
export const STEP_CHECK_MAX_SECONDS = 3600;
/** Characters kept from the end of a failing check's output. */
export const STEP_CHECK_TAIL_CHARS = 1200;

/**
 * Who keeps a workflow's flow.
 *
 * @param def - The workflow
 * @returns Its flow; `brief` when the file does not say
 */
export function flowOf(def: Pick<WorkflowDefinition, 'flow'>): WorkflowFlow {
  return def.flow === 'kept' || def.flow === 'program' ? def.flow : 'brief';
}

/**
 * The steps a step hands to.
 *
 * @param def - The workflow
 * @param stepId - The step that passed
 * @returns Ids of the next steps: its `next`, else the step written after it; empty after the last
 */
export function nextStepsOf(def: Pick<WorkflowDefinition, 'steps'>, stepId: string): string[] {
  const index = def.steps.findIndex((s) => s.id === stepId);
  if (index < 0) return [];
  const step = def.steps[index];
  if (step.next && step.next.length > 0) return [...step.next];
  return index + 1 < def.steps.length ? [def.steps[index + 1].id] : [];
}

/**
 * The score a step needs to move on.
 *
 * @param def - The workflow
 * @param step - The step
 * @returns The score, or undefined when the step is not judged by score
 */
export function passScoreOf(def: Pick<WorkflowDefinition, 'verifier'>, step: WorkflowStep): number | undefined {
  if (typeof step.gate?.minScore === 'number') return step.gate.minScore;
  if (def.verifier.step !== step.id || def.verifier.method !== 'scored') return undefined;
  const accepting = (def.verifier.tiers ?? []).filter((t) => t.action === 'accept').map((t) => t.from ?? def.verifier.scale?.min ?? 0);
  return accepting.length ? Math.min(...accepting) : undefined;
}

/**
 * The step a failed judged step sends the work back to.
 *
 * @param def - The workflow
 * @param step - The judged step
 * @returns Its `backTo`, else the latest earlier step that produces what it consumes, else the step before it
 */
export function backStepOf(def: Pick<WorkflowDefinition, 'steps'>, step: WorkflowStep): string | undefined {
  if (step.backTo) return step.backTo;
  const index = def.steps.findIndex((s) => s.id === step.id);
  const judged = new Set(step.consumes ?? []);
  for (let i = index - 1; i >= 0; i--) if ((def.steps[i].produces ?? []).some((p) => judged.has(p))) return def.steps[i].id;
  return index > 0 ? def.steps[index - 1].id : undefined;
}

/** What Crewly does with a hand-in. */
export type HandInDecision =
  | { kind: 'refuse'; reason: string }
  | { kind: 'send-back'; reason: string }
  | { kind: 'rework'; backTo: string; round: number; reason: string }
  | { kind: 'exhausted'; outcome: 'escalate' | 'accept-best' | 'fail'; reason: string }
  | { kind: 'pass' };

/**
 * Decides a hand-in. The order is the cheap things first: is the step open,
 * is everything it produces named, did the checks pass, and only then the
 * score.
 *
 * @param input - The workflow, the step, the run's progress and what was handed in
 * @returns What to do with it
 */
export function decideHandIn(input: {
  def: WorkflowDefinition;
  stepId: string;
  progress: Readonly<Record<string, StepProgress>>;
  outputs: Readonly<Record<string, string>>;
  checks: readonly StepCheckResult[];
  score?: number;
  /** The verifier says the work is not in order (a step judged by a checklist or by a person has no score) */
  rejected?: boolean;
  /** Rework rounds already used by the run */
  roundsUsed: number;
  waitingOwner?: string;
}): HandInDecision {
  const { def, stepId, progress } = input;
  const step = def.steps.find((s) => s.id === stepId);
  if (!step) return { kind: 'refuse', reason: `"${stepId}" is not a step of this workflow` };
  if (input.waitingOwner) return { kind: 'refuse', reason: `The run waits for the owner after the ${input.waitingOwner} step; nothing is handed in until they answer` };
  const state = progress[stepId]?.state ?? 'not-started';
  if (state !== 'working') {
    const open = def.steps.filter((s) => progress[s.id]?.state === 'working').map((s) => s.id);
    const where = open.length ? `the open step is ${open.join(', ')}` : 'no step is open';
    return { kind: 'refuse', reason: state === 'done' ? `The ${stepId} step already passed; ${where}` : `The ${stepId} step is not open yet: ${where}` };
  }
  const missing = (step.produces ?? []).filter((name) => !(input.outputs[name] ?? '').trim());
  if (missing.length) return { kind: 'send-back', reason: `The step produces ${missing.join(', ')}, and the hand-in does not say where ${missing.length === 1 ? 'it is' : 'they are'}` };
  const failed = input.checks.filter((c) => !c.ok);
  if (failed.length) return { kind: 'send-back', reason: `${failed.length === 1 ? 'A check' : `${failed.length} checks`} did not pass: ${failed.map((c) => c.says ?? c.id).join('; ')}` };

  const need = passScoreOf(def, step);
  const verdict = def.verifier.step === step.id;
  if (input.rejected && !verdict) return { kind: 'send-back', reason: 'Only the step that judges the work can send it back' };
  if (need === undefined && !input.rejected) return { kind: 'pass' };
  if (need !== undefined && typeof input.score !== 'number') return { kind: 'send-back', reason: `This step is judged: hand it in with a score (${need} or more moves on)` };
  if (need !== undefined && (input.score as number) >= need && !input.rejected) return { kind: 'pass' };
  const reason = input.rejected ? 'The work was judged not in order' : `Scored ${input.score}, below the ${need} it needs`;
  if (input.roundsUsed >= def.rework.maxRounds) return { kind: 'exhausted', outcome: def.rework.onExhausted, reason: `${reason}, and the ${def.rework.maxRounds} rework round${def.rework.maxRounds === 1 ? '' : 's'} are used up` };
  const backTo = backStepOf(def, step);
  if (!backTo) return { kind: 'exhausted', outcome: def.rework.onExhausted, reason: `${reason}, and there is no earlier step to send it back to` };
  return { kind: 'rework', backTo, round: input.roundsUsed + 1, reason };
}

/** Runs one command; resolves with its exit code and the end of its output. */
export type CheckRunner = (command: string, options: { cwd: string; env: Record<string, string>; timeoutSeconds: number }) => Promise<{ code: number | null; tail: string; timedOut: boolean }>;

/** The runner used outside tests: the command goes through the shell, in the run's folder. */
export const runCheckCommand: CheckRunner = (command, options) =>
  new Promise((resolve) => {
    let tail = '';
    let timedOut = false;
    const child = spawn(command, { cwd: options.cwd, env: { ...process.env, ...options.env }, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = (chunk: Buffer): void => {
      tail = (tail + chunk.toString('utf8')).slice(-STEP_CHECK_TAIL_CHARS);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutSeconds * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, tail: error.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, tail, timedOut });
    });
  });

/**
 * Runs a step's checks in the order written and stops at the first that
 * fails, so a cheap check spares the dear one after it.
 *
 * @param checks - The step's checks
 * @param options - The folder, what the commands can read from the environment, and the runner
 * @returns One result per check that ran
 */
export async function runStepChecks(
  checks: readonly WorkflowStepCheck[],
  options: { cwd: string; env: Record<string, string>; run?: CheckRunner; now?: () => number },
): Promise<StepCheckResult[]> {
  const run = options.run ?? runCheckCommand;
  const now = options.now ?? Date.now;
  const results: StepCheckResult[] = [];
  for (const check of checks.slice(0, STEP_CHECKS_MAX)) {
    const began = now();
    const timeoutSeconds = Math.min(check.timeout ?? STEP_CHECK_DEFAULT_SECONDS, STEP_CHECK_MAX_SECONDS);
    const out = await run(check.run, { cwd: options.cwd, env: options.env, timeoutSeconds });
    const ok = out.code === 0 && !out.timedOut;
    const seconds = Math.round((now() - began) / 1000);
    results.push({
      id: check.id,
      ok,
      ...(check.says ? { says: check.says } : {}),
      seconds,
      ...(ok ? {} : { tail: out.timedOut ? `stopped after ${timeoutSeconds} seconds\n${out.tail}`.trim() : out.tail.trim() }),
    });
    if (!ok) break;
  }
  return results;
}

/**
 * What a check command can read from its environment.
 *
 * @param input - The run, the step and what was handed in
 * @returns Variables: `CREWLY_WORKFLOW_RUN`, `CREWLY_WORKFLOW_STEP`, and one `CREWLY_OUTPUT_<NAME>` per output
 */
export function checkEnvOf(input: { runId: string; stepId: string; outputs: Readonly<Record<string, string>> }): Record<string, string> {
  const env: Record<string, string> = { CREWLY_WORKFLOW_RUN: input.runId, CREWLY_WORKFLOW_STEP: input.stepId };
  for (const [name, value] of Object.entries(input.outputs)) env[`CREWLY_OUTPUT_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] = value;
  return env;
}

/**
 * The message a member gets when Crewly opens a step for them.
 *
 * @param input - The workflow, the step, the run and why it is opened again (rework)
 * @returns The message
 */
export function stepMessage(input: { def: WorkflowDefinition; step: WorkflowStep; runId: string; command: string; again?: string; carried?: Readonly<Record<string, string>> }): string {
  const { def, step } = input;
  const lines = [`[workflow ${def.id} · step ${step.id}] ${input.again ? 'This step is open again' : 'This step is yours now'}.`, '', step.does];
  if (input.again) lines.push('', `Why it came back: ${input.again}`);
  const given = Object.entries(input.carried ?? {}).filter(([name]) => (step.consumes ?? []).includes(name));
  if (given.length) lines.push('', 'What you work from:', ...given.map(([name, value]) => `- ${name}: ${value}`));
  if (step.checks?.length) lines.push('', 'Before it counts, these are run on what you hand in (in this order, stopping at the first that fails):', ...step.checks.map((c) => `- ${c.says ?? c.id}: \`${c.run}\``));
  const outputs = (step.produces ?? []).map((name) => ` --output ${name}=<where it is>`).join('');
  const score = passScoreOf(def, step);
  lines.push('', `When it is done, hand it in (nothing else moves the run on):`, `\`${input.command} workflow hand-in ${input.runId} --step ${step.id}${outputs}${score === undefined ? '' : ' --score <number>'} --note "<one line>"\``);
  if (score !== undefined) lines.push(`A score of ${score} or more moves the run on; below that the work goes back.`);
  else if (def.verifier.step === step.id) lines.push('If the work is not in order, add `--rejected` and say what is wrong in the note: it goes back to its author.');
  return lines.join('\n');
}
