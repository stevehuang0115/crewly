import { describe, expect, it } from 'vitest';
import { formatSummary, project, spread, summarize, totalTokens } from './report.js';
import type { RunRecord } from './runner.js';

const usage = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 };

/** @returns a record with only what the report reads. */
function record(over: Partial<RunRecord>): RunRecord {
  return {
    taskId: 'S4',
    variant: 'current',
    valid: true,
    passed: true,
    usage,
    wallSeconds: 10,
    costUsd: 0.5,
    ...over,
  } as RunRecord;
}

describe('spread', () => {
  it('gives median and range', () => {
    expect(spread([3, 1, 2])).toEqual({ median: 2, min: 1, max: 3 });
    expect(spread([1, 2])?.median).toBe(1.5);
    expect(spread([])).toBeNull();
  });
});

describe('summarize', () => {
  it('counts passes of valid runs and keeps missing usage missing', () => {
    const summary = summarize([record({}), record({ passed: false }), record({ usage: null, passed: false })]);
    expect(summary.runsExamined).toBe(3);
    expect(summary.groups[0]).toMatchObject({ examined: 3, valid: 3, passes: 1, usageMissing: 1 });
    expect(summary.groups[0]?.tokens?.total.median).toBe(totalTokens(usage));
    expect(summary.emptyGroups).toEqual([]);
  });

  it('reports a group without a valid run as an error, not a pass', () => {
    const summary = summarize([record({ valid: false, passed: false, usage: null })]);
    expect(summary.emptyGroups).toEqual(['S4 current']);
    const text = formatSummary(summary);
    expect(text).toContain('Runs examined: 1');
    expect(text).toContain('ERROR: 0 valid of 1');
    expect(text).toContain('missing');
  });

  it('refuses an empty run set', () => {
    expect(() => summarize([])).toThrow('No runs');
  });
});

describe('project', () => {
  it('scales measured runs to repeats and variants, and names unmeasured tasks', () => {
    const projection = project([record({}), record({ taskId: 'S5', usage: null })], 5, 2);
    expect(projection.runs).toBe(20);
    expect(projection.tokens.total).toBe(100);
    expect(projection.costUsd).toBe(5);
    expect(projection.tasksWithoutUsage).toEqual(['S5']);
  });

  it('refuses to project without usage', () => {
    expect(() => project([record({ usage: null })], 5, 2)).toThrow('nothing to project');
  });
});
