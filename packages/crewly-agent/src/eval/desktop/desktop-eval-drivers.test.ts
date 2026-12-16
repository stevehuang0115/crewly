import { describe, it, expect } from 'vitest';
import {
  parseClaudeStream, parseCrewlyAgentOutput, createClaudeCodeDriver, createCrewlyAgentDriver, skillPrefix,
} from './desktop-eval-drivers.js';
import type { ProcessRunner } from './desktop-eval-drivers.js';
import { DriverUnavailableError } from './desktop-eval-types.js';

const SK = '/skills/computer-use';
const j = (...evs: unknown[]) => evs.map((e) => JSON.stringify(e)).join('\n');
const asst = (id: string, content: unknown[]) => ({ type: 'assistant', message: { id, content } });
const bash = (id: string, command: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });

describe('parseClaudeStream', () => {
  it('counts distinct message ids, not events', () => {
    const out = j(
      asst('m1', [{ type: 'text', text: 'looking' }]),
      asst('m1', [bash('t1', `${SK}/execute.sh '{"action":"screenshot"}'`)]),
      { type: 'user', message: {} },
      asst('m2', [bash('t2', `${SK}/execute.sh '{"action":"click"}'`)]),
      asst('m3', [{ type: 'text', text: 'done' }]),
      { type: 'result', result: 'Safari' },
    );
    expect(parseClaudeStream(out, SK)).toEqual({ answer: 'Safari', roundTrips: 3, desktopActions: 2 });
  });

  it('counts only calls of the chosen skill dir, and a repeated tool_use id once', () => {
    const out = j(
      asst('m1', [bash('t1', 'ls /tmp'), bash('t2', `${SK}/execute.sh x`)]),
      asst('m1', [bash('t2', `${SK}/execute.sh x`)]),
      asst('m2', [bash('t3', '/other/computer-use/execute.sh y')]),
    );
    expect(parseClaudeStream(out, SK).desktopActions).toBe(1);
  });

  it('ignores non-JSON noise; empty output has zero round trips', () => {
    expect(parseClaudeStream('warning: x\n{broken', SK).roundTrips).toBe(0);
  });
});

describe('createClaudeCodeDriver', () => {
  it('passes the skill dir in the prompt and returns the report', async () => {
    let seen: string[] = [];
    const runner: ProcessRunner = async (_c, args) => {
      seen = args;
      return { code: 0, stdout: j(asst('m1', []), { type: 'result', result: 'ok' }) };
    };
    const rep = await createClaudeCodeDriver({ runner }).run('do it', { skillDir: SK });
    expect(rep).toMatchObject({ answer: 'ok', roundTrips: 1 });
    expect(seen[1]).toContain(skillPrefix(SK));
    expect(seen).toContain('stream-json');
  });

  it('no assistant output means unavailable, not a failed task', async () => {
    const runner: ProcessRunner = async () => ({ code: 1, stdout: '' });
    await expect(createClaudeCodeDriver({ runner }).run('x', { skillDir: SK })).rejects.toBeInstanceOf(DriverUnavailableError);
  });
});

describe('crewly-agent driver', () => {
  const result = { type: 'result', data: { text: 'five', steps: 4, toolCalls: [
    { toolName: 'bash', args: { command: `${SK}/execute.sh a` } },
    { toolName: 'bash', args: { command: 'ls' } },
  ] } };

  it('round trips are steps; actions are calls into the skill dir', () => {
    expect(parseCrewlyAgentOutput(j({ type: 'ready' }, result), SK)).toEqual({ answer: 'five', roundTrips: 4, desktopActions: 1 });
  });

  it('throws on worker error or missing result', () => {
    expect(() => parseCrewlyAgentOutput(j({ type: 'error', error: 'bad key' }), SK)).toThrow(/bad key/);
    expect(() => parseCrewlyAgentOutput('', SK)).toThrow(/no result/);
  });

  it('sends init, run, shutdown on stdin', async () => {
    let stdin = '';
    const runner: ProcessRunner = async (_c, _a, o) => { stdin = o.stdin ?? ''; return { code: 0, stdout: j(result) }; };
    await createCrewlyAgentDriver({ config: { a: 1 }, bin: 'x', runner }).run('p', { skillDir: SK });
    expect(stdin.trim().split('\n').map((l) => JSON.parse(l).type)).toEqual(['init', 'run', 'shutdown']);
  });
});
