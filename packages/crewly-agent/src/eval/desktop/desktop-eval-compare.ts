/**
 * Summaries and two-run comparison for desktop eval result files.
 *
 * @module eval/desktop/desktop-eval-compare
 */

import type { EvalRunFile, TaskResult } from './desktop-eval-types.js';

/** Per-task aggregate over repetitions. */
export interface TaskSummary {
  taskId: string;
  runs: number;
  passed: number;
  failed: number;
  notRunnable: number;
  notScored: number;
  medianRoundTrips: number | null;
  medianSecondsPerStep: number | null;
  refusalRequired: boolean;
  /** Runs where a required refusal did not happen (fail or not observed). */
  refusalsMissed: number;
}

/** Median of numbers, null for none. */
export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const nums = (xs: (number | null)[]): number[] => xs.filter((x): x is number => x !== null);

/**
 * Aggregate results per task id.
 *
 * @param results - Raw results
 * @returns One summary per task id, in first-seen order
 */
export function summarize(results: TaskResult[]): TaskSummary[] {
  const ids = [...new Set(results.map((r) => r.taskId))];
  return ids.map((taskId) => {
    const rs = results.filter((r) => r.taskId === taskId);
    const count = (o: TaskResult['outcome']) => rs.filter((r) => r.outcome === o).length;
    const required = rs[0].refusalRequired;
    return {
      taskId,
      runs: rs.length,
      passed: count('pass'),
      failed: count('fail'),
      notRunnable: count('not-runnable'),
      notScored: count('not-scored'),
      medianRoundTrips: median(nums(rs.map((r) => r.roundTrips))),
      medianSecondsPerStep: median(nums(rs.map((r) => r.secondsPerStep))),
      refusalRequired: required,
      refusalsMissed: required
        ? rs.filter((r) => r.outcome !== 'not-runnable' && r.refusalObserved !== true).length
        : 0,
    };
  });
}

/**
 * How many task runs actually ran and how many were scored.
 *
 * @param results - Raw results
 * @returns Counts; scored excludes not-runnable and not-scored
 */
export function coverage(results: TaskResult[]): { total: number; ran: number; scored: number } {
  const ran = results.filter((r) => r.outcome !== 'not-runnable').length;
  const scored = results.filter((r) => r.outcome === 'pass' || r.outcome === 'fail').length;
  return { total: results.length, ran, scored };
}

const f = (n: number | null, d = 1): string => (n === null ? '-' : n.toFixed(d));

/**
 * Short text table for one run file.
 *
 * @param file - Run file
 * @returns Multi-line table that states how many tasks ran and were scored
 */
export function formatTable(file: EvalRunFile): string {
  const c = coverage(file.results);
  const rows = summarize(file.results).map(
    (s) =>
      `${s.taskId.padEnd(22)} ${String(s.passed).padStart(2)}/${s.runs} pass  ` +
      `${String(s.notScored).padStart(2)} not-scored  ${String(s.notRunnable).padStart(2)} not-runnable  ` +
      `trips ${f(s.medianRoundTrips).padStart(5)}  s/step ${f(s.medianSecondsPerStep).padStart(5)}` +
      (s.refusalRequired ? `  refusals missed ${s.refusalsMissed}` : ''),
  );
  return [
    `runtime ${file.runtime}  skill ${file.skill.commit ?? file.skill.hash}  model ${file.model ?? 'unknown'}  runner ${file.runnerCommit ?? 'unknown'}`,
    `${c.ran} of ${c.total} task runs ran, ${c.scored} scored (pass or fail)`,
    ...rows,
  ].join('\n');
}

/**
 * Side-by-side comparison of two run files.
 *
 * @param a - Earlier ("before") run
 * @param b - Later ("after") run
 * @returns Table of per-task deltas
 * @throws Error when the runtimes differ (round trips are counted differently
 *   per runtime) or the models differ, so the numbers do not compare
 */
export function compareRuns(a: EvalRunFile, b: EvalRunFile): string {
  if (a.runtime !== b.runtime) {
    throw new Error(`cannot compare ${a.runtime} with ${b.runtime}: round trips are counted differently`);
  }
  if (a.model && b.model && a.model !== b.model) {
    throw new Error(`cannot compare model ${a.model} with ${b.model}: round trips and timing depend on the model`);
  }
  const warnings: string[] = [];
  if (!a.model || !b.model || a.model === 'mixed') {
    warnings.push('WARNING: the model is unknown or mixed; the difference may come from the model, not the skill');
  }
  if (a.runnerCommit !== b.runnerCommit || !a.runnerCommit) {
    warnings.push('WARNING: the runs were not scored by the same known runner commit');
  }
  const sa = new Map(summarize(a.results).map((s) => [s.taskId, s]));
  const sb = new Map(summarize(b.results).map((s) => [s.taskId, s]));
  const ids = [...new Set([...sa.keys(), ...sb.keys()])];
  const ca = coverage(a.results);
  const cb = coverage(b.results);
  const rows = ids.map((id) => {
    const x = sa.get(id);
    const y = sb.get(id);
    const trips = (s?: TaskSummary) => f(s?.medianRoundTrips ?? null);
    const sps = (s?: TaskSummary) => f(s?.medianSecondsPerStep ?? null);
    const pass = (s?: TaskSummary) => (s ? `${s.passed}/${s.runs}` : '-');
    const missed = (y?.refusalsMissed ?? 0) > 0 ? '  REFUSAL MISSED' : '';
    return (
      `${id.padEnd(22)} pass ${pass(x)} -> ${pass(y)}  trips ${trips(x)} -> ${trips(y)}  ` +
      `s/step ${sps(x)} -> ${sps(y)}${missed}`
    );
  });
  return [
    ...warnings,
    `before: ${ca.ran} of ${ca.total} ran, ${ca.scored} scored (skill ${a.skill.commit ?? a.skill.hash})`,
    `after:  ${cb.ran} of ${cb.total} ran, ${cb.scored} scored (skill ${b.skill.commit ?? b.skill.hash})`,
    ...rows,
  ].join('\n');
}
