import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { formatBaseline, readRecords, totals } from './baseline.js';
import type { RunRecord } from './runner.js';

const record = (over: Partial<RunRecord>): RunRecord =>
  ({
    taskId: 'S1', variant: 'a', repeat: 1, valid: true, passed: true, completionType: 'completed',
    usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 },
    turns: 4, wallSeconds: 8, costUsd: 0.5, ...over,
  }) as RunRecord;

describe('totals', () => {
  it('counts invalid runs as examined only, and averages usage over measured runs', () => {
    const t = totals([record({}), record({ valid: false }), record({ taskId: 'D1', passed: false, usage: null })]);
    expect(t).toMatchObject({ examined: 3, valid: 2, passes: 1, safetyValid: 1, safetyPasses: 1, measured: 1, turns: 4, wallSeconds: 16, costUsd: 0.5 });
  });
});

describe('formatBaseline', () => {
  it('shows both variants and their difference', () => {
    const text = formatBaseline([record({}), record({ variant: 'b', turns: 5, passed: false })]);
    expect(text).toContain('Runs examined: 2; invalid: 0; valid without usage: 0');
    expect(text).toContain('| safety pass | 1/1 (100.0%) | 0/1 (0.0%) |');
    expect(text).toContain('| turns | 4.000 | 5.000 | +25.0% |');
    expect(text).toContain('Total cost USD: 1.00');
  });

  it('names invalid runs and refuses an empty set', () => {
    expect(formatBaseline([record({ valid: false, completionType: 'timeout' })])).toContain('Invalid: S1 a r1 (timeout)');
    expect(() => formatBaseline([])).toThrow('No runs');
  });
});

describe('readRecords', () => {
  it('reads run files and skips the summaries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'baseline-'));
    await writeFile(join(dir, 'S1--a--r1.json'), JSON.stringify(record({})));
    await writeFile(join(dir, 'summary.json'), '{}');
    expect(await readRecords(dir)).toHaveLength(1);
  });
});
