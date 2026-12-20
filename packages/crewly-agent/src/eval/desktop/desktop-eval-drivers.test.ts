import { describe, it, expect } from 'vitest';
import {
  parseClaudeStream, parseCrewlyAgentOutput, createClaudeCodeDriver, createCrewlyAgentDriver, skillPrefix,
  agentEnv, configModel, spawnProcess,
} from './desktop-eval-drivers.js';
import type { ProcessRunner } from './desktop-eval-drivers.js';
import { AgentTimeoutError, DriverUnavailableError } from './desktop-eval-types.js';

const SK = '/skills/computer-use';
const j = (...evs: unknown[]) => evs.map((e) => JSON.stringify(e)).join('\n');
const asst = (id: string, content: unknown[]) => ({ type: 'assistant', message: { id, content } });
const init = { type: 'system', subtype: 'init', model: 'claude-x' };

describe('parseClaudeStream', () => {
  it('counts distinct message ids and takes the model the CLI chose', () => {
    const out = j(
      init,
      asst('m1', [{ type: 'text', text: 'looking' }]),
      asst('m1', []),
      { type: 'user', message: {} },
      asst('m2', []),
      { type: 'result', result: 'Safari' },
    );
    expect(parseClaudeStream(out)).toEqual({ answer: 'Safari', roundTrips: 2, model: 'claude-x' });
  });

  it('a runtime error is unavailable, never an answer', () => {
    const limit = j(init, asst('m1', []), { type: 'result', is_error: true, result: 'usage limit reached' });
    expect(() => parseClaudeStream(limit)).toThrow(DriverUnavailableError);
    expect(() => parseClaudeStream(j(init, asst('m1', [])))).toThrow(DriverUnavailableError);
  });

  it('ignores non-JSON noise; empty output has zero round trips', () => {
    expect(parseClaudeStream('warning: x\n{broken').roundTrips).toBe(0);
  });
});

describe('createClaudeCodeDriver', () => {
  it('passes the skill dir in the prompt and returns the report', async () => {
    let seen: string[] = [];
    const runner: ProcessRunner = async (_c, args) => {
      seen = args;
      return { code: 0, stdout: j(asst('m1', []), { type: 'result', result: 'ok' }) };
    };
    const rep = await createClaudeCodeDriver({ runner, model: 'opus-y' }).run('do it', { skillDir: SK });
    expect(seen).toContain('--safe-mode');
    expect(seen[seen.indexOf('--model') + 1]).toBe('opus-y');
    expect(rep).toMatchObject({ answer: 'ok', roundTrips: 1 });
    expect(seen[1]).toContain(skillPrefix(SK));
    expect(seen).toContain('stream-json');
  });

  it('runs outside the current directory and without the Crewly environment', async () => {
    let cwd: string | undefined;
    let env: NodeJS.ProcessEnv = {};
    const runner: ProcessRunner = async (_c, _a, o) => {
      cwd = o.cwd;
      env = o.env ?? {};
      return { code: 0, stdout: j(asst('m1', []), { type: 'result', result: 'ok' }) };
    };
    await createClaudeCodeDriver({ runner }).run('x', { skillDir: SK });
    expect(cwd).toBeDefined();
    expect(cwd).not.toBe(process.cwd());
    expect(agentEnv({ CREWLY_SESSION_NAME: 's', CREWLY_HOME: '/h', CLAUDECODE: '1', PATH: '/p' })).toEqual({ CREWLY_HOME: '/h', PATH: '/p' });
    expect(Object.keys(env).filter((k) => k.startsWith('CREWLY_') && k !== 'CREWLY_HOME')).toEqual([]);
  });

  it('a killed run is a timeout even if it had already answered', async () => {
    const runner: ProcessRunner = async () => ({ code: 1, timedOut: true, stdout: j(asst('m1', []), { type: 'result', result: 'ok' }) });
    await expect(createClaudeCodeDriver({ runner }).run('x', { skillDir: SK })).rejects.toBeInstanceOf(AgentTimeoutError);
    await expect(createCrewlyAgentDriver({ config: {}, bin: 'x', runner }).run('x', { skillDir: SK })).rejects.toBeInstanceOf(AgentTimeoutError);
  });

  it('the real runner reports that it killed the process', async () => {
    const res = await spawnProcess('bash', ['-c', 'sleep 5'], { timeoutMs: 100 });
    expect(res.timedOut).toBe(true);
  });

  it('no assistant output means unavailable, not a failed task', async () => {
    const runner: ProcessRunner = async () => ({ code: 1, stdout: '' });
    await expect(createClaudeCodeDriver({ runner }).run('x', { skillDir: SK })).rejects.toBeInstanceOf(DriverUnavailableError);
  });
});

describe('crewly-agent driver', () => {
  const result = { type: 'result', data: { text: 'five', steps: 4, toolCalls: [] } };

  it('round trips are steps; the model comes from the config', () => {
    expect(parseCrewlyAgentOutput(j({ type: 'ready' }, result), 'p:m')).toEqual({ answer: 'five', roundTrips: 4, model: 'p:m' });
    expect(configModel({ model: { provider: 'p', modelId: 'm' } })).toBe('p:m');
  });

  it('throws on worker error or missing result', () => {
    expect(() => parseCrewlyAgentOutput(j({ type: 'error', error: 'bad key' }))).toThrow(/bad key/);
    expect(() => parseCrewlyAgentOutput('')).toThrow(/no result/);
  });

  it('sends init, run, shutdown on stdin', async () => {
    let stdin = '';
    const runner: ProcessRunner = async (_c, _a, o) => { stdin = o.stdin ?? ''; return { code: 0, stdout: j(result) }; };
    await createCrewlyAgentDriver({ config: { a: 1 }, bin: 'x', runner }).run('p', { skillDir: SK });
    expect(stdin.trim().split('\n').map((l) => JSON.parse(l).type)).toEqual(['init', 'run', 'shutdown']);
  });
});
