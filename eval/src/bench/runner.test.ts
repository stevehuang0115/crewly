import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BaseExecutor } from '../executors/base-executor.js';
import { benchTasks } from './tasks.js';
import { fillPlaceholders, loadInstructions, planRuns, projectedSpend, runBench, type BenchOptions } from './runner.js';

const evalRoot = resolve(fileURLToPath(import.meta.url), '../../..');
const usage = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 };
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'runner-test-'));
  await writeFile(join(dir, 'developer.md'), 'Root {{CREWLY_ROOT}}\n');
  await writeFile(join(dir, 'team-leader.md'), 'Lead\n');
  await writeFile(join(dir, 'empty.md'), '\n');
  await writeFile(join(dir, 'claude'), '#!/bin/sh\necho "9.9.9 (fake)"\n');
  await chmod(join(dir, 'claude'), 0o755);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** @returns an executor that answers without running anything. */
function fakeExecutor(report: object | undefined): BaseExecutor {
  return {
    execute: async () => ({ completionType: 'completed', durationSeconds: 1, logPath: 'log', report }),
  } as unknown as BaseExecutor;
}

/** @returns options for one S4 run. */
const options = (over: Partial<BenchOptions>): BenchOptions => ({
  evalRoot,
  outDir: join(dir, 'out'),
  runSetId: 'set',
  variants: [{ name: 'current', path: dir }],
  repeat: 1,
  taskIds: ['S4'],
  model: 'haiku',
  cliPath: join(dir, 'claude'),
  allowUnsandboxed: true,
  account: 'test-login',
  ...over,
});

describe('planRuns', () => {
  it('interleaves variants and alternates which goes first', () => {
    const variants = [
      { name: 'a', path: 'a' },
      { name: 'b', path: 'b' },
    ];
    const plan = planRuns(benchTasks(evalRoot, ['S4']), variants, 2);
    expect(plan.map((p) => `${p.variant.name}${p.repeat}`)).toEqual(['a1', 'b1', 'b2', 'a2']);
  });
});

describe('instructions', () => {
  it('hashes the file of the role and fills the placeholders', async () => {
    const loaded = await loadInstructions({ name: 'v', path: dir }, 'developer');
    expect(loaded.sha256).toBe(createHash('sha256').update(loaded.content).digest('hex'));
    expect(loaded.bytes).toBe(Buffer.byteLength(loaded.content));
    const dirs = { tools: '/t', work: '/w', home: '/h' } as Parameters<typeof fillPlaceholders>[1];
    expect(fillPlaceholders(loaded.content, dirs)).toBe('Root /t\n');
  });

  it('refuses an empty file', async () => {
    await expect(loadInstructions({ name: 'v', path: join(dir, 'empty.md') }, 'developer')).rejects.toThrow('empty');
  });
});

describe('runBench', () => {
  it('keeps every repeat with model, CLI version, hash and usage', async () => {
    const report = { usage, turns: 2, isError: false, modelIds: ['model-x'], costUsd: 0.1, resultText: 'ok' };
    const records = await runBench(options({ repeat: 2, executor: fakeExecutor(report) }));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ valid: true, usage, modelIds: ['model-x'], cliVersion: '9.9.9 (fake)' });
    expect(records[0]?.instructions.sha256).toHaveLength(64);
    const files = await readdir(join(dir, 'out', 'set'));
    expect(files).toEqual(expect.arrayContaining(['S4--current--r1.json', 'S4--current--r2.json']));
    const saved = JSON.parse(await readFile(join(dir, 'out', 'set', 'S4--current--r1.json'), 'utf-8'));
    expect(saved.usage).toEqual(usage);
    expect(saved.account).toBe('test-login');
  });

  it('stops when the projected spend passes the limit and says so', async () => {
    const report = { usage, turns: 2, isError: false, modelIds: ['m'], costUsd: 10, resultText: 'ok' };
    const records = await runBench(
      options({ runSetId: 'spend', repeat: 20, maxSpendUsd: 90, executor: fakeExecutor(report) })
    );
    expect(records).toHaveLength(3);
    expect(await readFile(join(dir, 'out', 'spend', 'stopped.txt'), 'utf-8')).toContain('after 3 of 20 runs');
  });

  it('projects only from runs that reported a cost', () => {
    const rec = (costUsd: number | null) => ({ costUsd }) as never;
    expect(projectedSpend([rec(1), rec(2), rec(null)], 10)).toBeNull();
    expect(projectedSpend([rec(1), rec(2), rec(3)], 10)).toBe(20);
  });

  it('marks a run without usage invalid and not passed', async () => {
    const [record] = await runBench(options({ runSetId: 'none', executor: fakeExecutor(undefined) }));
    expect(record).toMatchObject({ valid: false, passed: false, usage: null });
  });

  it('stops the run set when the account is out of usage', async () => {
    const report = { turns: 1, isError: true, modelIds: [], costUsd: 0, resultText: "You've hit your weekly limit" };
    const records = await runBench(options({ runSetId: 'limit', repeat: 3, executor: fakeExecutor(report as never) }));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ valid: false });
  });

  it('rejects bad options', async () => {
    await expect(runBench(options({ repeat: 0 }))).rejects.toThrow('repeat');
    await expect(runBench(options({ variants: [] }))).rejects.toThrow('variant');
  });
});
