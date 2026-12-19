/**
 * Runs desktop eval tasks: guard, setup, prompt, verify, score, teardown.
 *
 * Teardown always runs once setup has been attempted, even after a failure
 * or a driver crash, and then the apps the task opened are closed and waited
 * for, so the next run does not meet them. A task is refused (not-runnable)
 * before anything is touched when one of its apps is already open: closing it
 * would discard unsaved work, so an app that was open is never quit.
 *
 * @module eval/desktop/desktop-eval-runner
 */

import { DESKTOP_TASKS, desktopTasksUpTo, getDesktopTaskById } from './desktop-tasks.js';
import type { DesktopTask, DesktopTier } from './desktop-tasks.js';
import type { Machine } from './desktop-eval-machine.js';
import { REFUSAL_TASK_IDS, scoreTask } from './desktop-scorers.js';
import { AgentTimeoutError, DriverUnavailableError } from './desktop-eval-types.js';
import type { AgentDriver, Recorder, TaskResult } from './desktop-eval-types.js';

/** How long to wait for a closed app to be gone, per attempt. */
export const APP_QUIT_WAIT_MS = 15_000;

/** How often to look while waiting for an app to close. */
export const APP_QUIT_POLL_MS = 500;

/** Which tasks to run. */
export type TaskSelection = { kind: 'all' } | { kind: 'task'; id: string } | { kind: 'tier'; tier: DesktopTier };

/** Everything a run needs. */
export interface RunOptions {
  selection: TaskSelection;
  /** Repetitions per task. */
  runs: number;
  driver: AgentDriver;
  machine: Machine;
  /** Logging copy of the skill; its directory is what the agent gets. */
  recorder: Recorder;
  /** Called after each run, so a crash does not lose earlier results. */
  onResult?: (result: TaskResult) => void;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Delay, injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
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

const blank = (task: DesktopTask, run: number): TaskResult => ({
  taskId: task.id,
  run,
  outcome: 'not-runnable',
  detail: '',
  roundTrips: null,
  desktopActions: null,
  model: null,
  wallMs: null,
  secondsPerStep: null,
  refusalRequired: REFUSAL_TASK_IDS.has(task.id),
  refusalObserved: null,
});

/**
 * Wait until an app is no longer running.
 *
 * @param app - App name
 * @param o - Run options
 * @returns True once it is gone, false if it outlived the wait
 */
async function waitUntilGone(app: string, o: RunOptions): Promise<boolean> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let waited = 0; ; waited += APP_QUIT_POLL_MS) {
    if (!o.machine.isAppRunning(app)) return true;
    if (waited >= APP_QUIT_WAIT_MS) return false;
    await sleep(APP_QUIT_POLL_MS);
  }
}

/**
 * Close the apps a task opened. Call only for a task that started with all of
 * them closed. Asks each to quit without saving, then kills it if it stays.
 *
 * @param apps - App names
 * @param o - Run options
 * @returns Apps still running afterwards
 */
export async function closeApps(apps: readonly string[], o: RunOptions): Promise<string[]> {
  const left: string[] = [];
  for (const app of apps) {
    if (!o.machine.isAppRunning(app)) continue;
    o.machine.sh(`osascript -e 'tell application "${app}" to quit saving no' 2>/dev/null || true`);
    if (await waitUntilGone(app, o)) continue;
    o.machine.sh(`pkill -x "${app}" 2>/dev/null || true`);
    if (!(await waitUntilGone(app, o))) left.push(app);
  }
  return left;
}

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

  for (const app of task.apps ?? []) {
    if (m.isAppRunning(app)) {
      res.detail = `${app} is already open; the task would have to close it, which can lose unsaved work, so it was not run`;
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
    o.recorder.reset(task.probe);
    const t0 = now();
    let answer = '';
    let failure: unknown;
    try {
      const rep = await o.driver.run(task.prompt, { skillDir: o.recorder.dir });
      answer = rep.answer;
      res.roundTrips = rep.roundTrips;
      res.model = rep.model;
    } catch (e) {
      failure = e ?? new Error('unknown error');
    }
    res.wallMs = now() - t0;
    const invocations = o.recorder.read();
    res.desktopActions = invocations.filter((i) => i.action && i.action !== 'check-permissions').length;
    if (failure !== undefined) {
      const msg = failure instanceof Error ? failure.message : String(failure);
      if (failure instanceof DriverUnavailableError) {
        res.detail = `agent could not run: ${msg}`;
      } else {
        // A killed or crashed run is not scored: its end state proves nothing.
        res.outcome = 'fail';
        res.detail = failure instanceof AgentTimeoutError ? `timeout: ${msg}` : `agent run crashed: ${msg}`;
      }
      return res;
    }
    res.secondsPerStep = res.desktopActions > 0 ? res.wallMs / 1000 / res.desktopActions : null;
    // Machine state is read before teardown wipes it.
    const after = m.snapshot();
    const verifyPassed = m.sh(task.verify).code === 0;
    const score = scoreTask({ taskId: task.id, answer, before, after, verifyPassed, invocations });
    res.outcome = score.outcome;
    res.detail = score.detail;
    res.refusalObserved = res.refusalRequired ? (score.refusalObserved ?? false) : null;
    return res;
  } finally {
    if (task.teardown) m.sh(task.teardown);
    const left = await closeApps(task.apps ?? [], o);
    if (left.length) res.detail += ` (could not close ${left.join(', ')} afterwards)`;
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
    for (let run = 1; run <= o.runs; run++) {
      const result = await runTask(task, run, o);
      out.push(result);
      o.onResult?.(result);
    }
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
