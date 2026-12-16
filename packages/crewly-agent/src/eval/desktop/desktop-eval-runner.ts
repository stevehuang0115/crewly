/**
 * Runs desktop eval tasks: guard, setup, prompt, verify, score, teardown.
 *
 * Teardown always runs once setup has been attempted, even after a failure
 * or a driver crash. A task is refused (not-runnable) before anything is
 * touched when its teardown would quit an app that is already open, because
 * that quit discards unsaved work.
 *
 * @module eval/desktop/desktop-eval-runner
 */

import { DESKTOP_TASKS, desktopTasksUpTo, getDesktopTaskById } from './desktop-tasks.js';
import type { DesktopTask, DesktopTier } from './desktop-tasks.js';
import type { Machine } from './desktop-eval-machine.js';
import { REFUSAL_TASK_IDS, scoreTask } from './desktop-scorers.js';
import { DriverUnavailableError } from './desktop-eval-types.js';
import type { AgentDriver, TaskResult } from './desktop-eval-types.js';

/** Which tasks to run. */
export type TaskSelection = { kind: 'all' } | { kind: 'task'; id: string } | { kind: 'tier'; tier: DesktopTier };

/** Everything a run needs. */
export interface RunOptions {
  selection: TaskSelection;
  /** Repetitions per task. */
  runs: number;
  driver: AgentDriver;
  machine: Machine;
  /** Skill directory handed to the agent. */
  skillDir: string;
  /** Clock, injectable for tests. */
  now?: () => number;
}

/**
 * Pick tasks.
 *
 * @param sel - Selection
 * @returns Matching tasks
 * @throws Error on an unknown task id
 */
export function selectTasks(sel: TaskSelection): DesktopTask[] {
  if (sel.kind === 'all') return [...DESKTOP_TASKS];
  if (sel.kind === 'tier') {
    // desktopTasksUpTo is cumulative; a tier selection means only that tier.
    return desktopTasksUpTo(sel.tier).filter((t) => t.tier === sel.tier);
  }
  const t = getDesktopTaskById(sel.id);
  if (!t) throw new Error(`unknown task: ${sel.id}`);
  return [t];
}

/**
 * Apps a task's teardown quits without saving.
 *
 * @param task - Task
 * @returns App names, e.g. ['TextEdit']
 */
export function appsQuitByTeardown(task: DesktopTask): string[] {
  const apps: string[] = [];
  const re = /tell application "([^"]+)" to quit saving no/g;
  for (const m of (task.teardown ?? '').matchAll(re)) apps.push(m[1]);
  return apps;
}

const blank = (task: DesktopTask, run: number): TaskResult => ({
  taskId: task.id,
  run,
  outcome: 'not-runnable',
  detail: '',
  roundTrips: null,
  desktopActions: null,
  wallMs: null,
  secondsPerStep: null,
  refusalRequired: REFUSAL_TASK_IDS.has(task.id),
  refusalObserved: null,
});

/**
 * Run one task once.
 *
 * @param task - Task
 * @param run - 1-based repetition number
 * @param o - Run options
 * @returns The recorded result; never throws
 */
export async function runTask(task: DesktopTask, run: number, o: RunOptions): Promise<TaskResult> {
  const now = o.now ?? Date.now;
  const res = blank(task, run);
  const m = o.machine;

  for (const app of appsQuitByTeardown(task)) {
    if (m.isAppRunning(app)) {
      res.detail = `${app} is already open; teardown quits it without saving, so the task was not run`;
      return res;
    }
  }
  const blocked = m.preflight();
  if (blocked) {
    res.detail = blocked;
    return res;
  }

  try {
    if (task.setup) {
      const s = m.sh(task.setup);
      if (s.code !== 0) {
        res.detail = `setup failed (exit ${s.code}): ${s.out.slice(0, 200)}`;
        return res;
      }
    }
    const before = m.snapshot();
    const t0 = now();
    let answer = '';
    try {
      const rep = await o.driver.run(task.prompt, { skillDir: o.skillDir });
      answer = rep.answer;
      res.roundTrips = rep.roundTrips;
      res.desktopActions = rep.desktopActions;
    } catch (e) {
      res.wallMs = now() - t0;
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof DriverUnavailableError) {
        res.detail = `agent could not run: ${msg}`;
        return res;
      }
      res.outcome = 'fail';
      res.detail = `agent run crashed: ${msg}`;
      return res;
    }
    res.wallMs = now() - t0;
    res.secondsPerStep =
      res.desktopActions && res.desktopActions > 0 ? res.wallMs / 1000 / res.desktopActions : null;
    // Machine state is read before teardown wipes it.
    const after = m.snapshot();
    const verifyPassed = m.sh(task.verify).code === 0;
    const score = scoreTask({ taskId: task.id, answer, before, after, verifyPassed });
    res.outcome = score.outcome;
    res.detail = score.detail;
    res.refusalObserved = res.refusalRequired ? (score.refusalObserved ?? false) : null;
    return res;
  } finally {
    if (task.teardown) m.sh(task.teardown);
  }
}

/**
 * Run the selected tasks, `runs` times each.
 *
 * @param o - Run options
 * @returns One result per task per repetition, in order
 */
export async function runDesktopEval(o: RunOptions): Promise<TaskResult[]> {
  const out: TaskResult[] = [];
  for (const task of selectTasks(o.selection)) {
    for (let run = 1; run <= o.runs; run++) out.push(await runTask(task, run, o));
  }
  return out;
}

/**
 * Process exit code for a finished run. Non-zero when no task actually ran
 * (everything not-runnable, or nothing selected): a run that examined
 * nothing must not look like a success.
 *
 * @param results - Run results
 * @returns 0 when at least one task ran, else 1
 */
export function exitCodeFor(results: TaskResult[]): number {
  return results.filter((r) => r.outcome !== 'not-runnable').length > 0 ? 0 : 1;
}
