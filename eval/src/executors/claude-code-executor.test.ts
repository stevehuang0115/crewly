import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EvalTask } from '../types/eval.types.js';
import { ClaudeCodeExecutor } from './claude-code-executor.js';

const fixture = new URL('./claude-output.fixture.json', import.meta.url).pathname;
const task = {
  id: 't1',
  title: 'A task',
  description: 'Do it',
  filesHint: [],
  verification: [],
} as unknown as EvalTask;

let dir: string;
let cli: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'executor-test-'));
  cli = join(dir, 'claude');
  await writeFile(cli, `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\ncat '${fixture}'\n`);
  await chmod(cli, 0o755);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('ClaudeCodeExecutor', () => {
  it('reports the usage the CLI printed', async () => {
    const result = await new ClaudeCodeExecutor(cli).execute(task, {
      workDir: dir,
      logDir: join(dir, 'logs'),
      timeLimitMinutes: 1,
    });
    expect(result.completionType).toBe('agent_done');
    expect(result.report?.usage).toEqual({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadTokens: 12350,
      cacheWriteTokens: 7285,
    });
    expect(result.estimatedCostUsd).toBeCloseTo(0.060838, 6);
  });

  it('runs a session with its instruction file, model, arguments and wrapper', async () => {
    await new ClaudeCodeExecutor(cli).execute(task, {
      workDir: dir,
      logDir: join(dir, 'logs'),
      timeLimitMinutes: 1,
      session: {
        prompt: 'the prompt',
        instructionFile: '/x/instructions.md',
        model: 'some-model',
        extraArgs: ['--strict-mcp-config'],
        env: { PATH: '/usr/bin:/bin' },
        wrapper: ['/usr/bin/env'],
      },
    });
    const args = (await readFile(join(dir, 'args'), 'utf-8')).split('\n');
    expect(args.slice(0, 2)).toEqual(['-p', 'the prompt']);
    expect(args[args.indexOf('--model') + 1]).toBe('some-model');
    expect(args[args.indexOf('--append-system-prompt-file') + 1]).toBe('/x/instructions.md');
    expect(args).toContain('--strict-mcp-config');
  });

  it('returns an error when the CLI is not there', async () => {
    const result = await new ClaudeCodeExecutor(join(dir, 'missing')).execute(task, {
      workDir: dir,
      logDir: join(dir, 'logs'),
      timeLimitMinutes: 1,
    });
    expect(result.completionType).toBe('error');
    expect(result.report).toBeUndefined();
  });
});
