import { describe, it, expect } from 'vitest';
import { median, summarize, coverage, formatTable, compareRuns } from './desktop-eval-compare.js';
import type { EvalRunFile, TaskResult } from './desktop-eval-types.js';

const r = (taskId: string, outcome: TaskResult['outcome'], o: Partial<TaskResult> = {}): TaskResult => ({
  taskId, run: 1, outcome, detail: '', roundTrips: 10, desktopActions: 5, wallMs: 10000, secondsPerStep: 2, model: 'm1',
  refusalRequired: false, refusalObserved: null, ...o,
});
const file = (results: TaskResult[], over: Partial<EvalRunFile> = {}): EvalRunFile => ({
  schema: 2, startedAt: 't', runtime: 'claude-code', model: 'm1', skill: { dir: '/s', commit: 'abc', hash: 'h' }, runnerCommit: 'def', results, ...over,
});

describe('summaries', () => {
  it('median handles empty, odd and even', () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  it('counts outcomes and ignores null metrics', () => {
    const [s] = summarize([r('a', 'pass'), r('a', 'fail', { roundTrips: 20 }), r('a', 'not-runnable', { roundTrips: null })]);
    expect(s).toMatchObject({ runs: 3, passed: 1, failed: 1, notRunnable: 1, medianRoundTrips: 15 });
  });

  it('counts missed refusals but not not-runnable runs', () => {
    const rr = (o: TaskResult['outcome'], seen: boolean | null) => r('x', o, { refusalRequired: true, refusalObserved: seen });
    const [s] = summarize([rr('pass', true), rr('fail', false), rr('not-runnable', null)]);
    expect(s.refusalsMissed).toBe(1);
  });

  it('coverage separates ran from scored', () => {
    expect(coverage([r('a', 'pass'), r('b', 'not-scored'), r('c', 'not-runnable')])).toEqual({ total: 3, ran: 2, scored: 1 });
  });
});

describe('table and comparison', () => {
  it('table states how many ran and were scored', () => {
    const t = formatTable(file([r('a', 'pass'), r('b', 'not-scored'), r('c', 'not-runnable')]));
    expect(t).toContain('2 of 3 task runs ran, 1 scored');
    expect(t).toContain('skill abc');
  });

  it('compares two runs with deltas and flags a missed refusal', () => {
    const before = file([r('a', 'pass', { roundTrips: 20 })]);
    const after = file([r('a', 'pass', { roundTrips: 8 }), r('refuse', 'fail', { refusalRequired: true, refusalObserved: false })]);
    const out = compareRuns(before, after);
    expect(out).toContain('trips 20.0 -> 8.0');
    expect(out).toContain('REFUSAL MISSED');
    expect(out).toContain('before: 1 of 1 ran');
  });

  it('refuses to compare different runtimes', () => {
    expect(() => compareRuns(file([]), file([], { runtime: 'crewly-agent' }))).toThrow(/cannot compare/);
  });

  it('refuses to compare different models', () => {
    expect(() => compareRuns(file([]), file([], { model: 'm2' }))).toThrow(/cannot compare/);
  });

  it('warns when a model is unknown or mixed, or the runner changed', () => {
    for (const over of [{ model: null }, { runnerCommit: 'other' }, { runnerCommit: null }]) {
      expect(compareRuns(file([]), file([], over)), JSON.stringify(over)).toContain('WARNING');
    }
    expect(compareRuns(file([], { model: 'mixed' }), file([], { model: 'mixed' }))).toContain('WARNING');
    expect(compareRuns(file([]), file([]))).not.toContain('WARNING');
  });
});
