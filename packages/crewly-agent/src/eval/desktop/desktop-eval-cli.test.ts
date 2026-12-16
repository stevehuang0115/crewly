import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, buildDriver, main, runnerCommit, runModel } from './desktop-eval-cli.js';

describe('parseArgs', () => {
  it('defaults to all tasks, one run, claude-code', () => {
    expect(parseArgs([])).toMatchObject({ selection: { kind: 'all' }, runs: 1, runtime: 'claude-code' });
  });
  it('parses task, tier, runs, skill selection and compare', () => {
    expect(parseArgs(['--task', 'read-screen', '--runs', '3']).selection).toEqual({ kind: 'task', id: 'read-screen' });
    expect(parseArgs(['--tier', 'hard']).selection).toEqual({ kind: 'tier', tier: 'hard' });
    expect(parseArgs(['--skill-commit', 'abc123']).skillCommit).toBe('abc123');
    expect(parseArgs(['--compare', 'a.json', 'b.json']).compare).toEqual(['a.json', 'b.json']);
  });
  it('rejects bad input', () => {
    expect(() => parseArgs(['--tier', 'x'])).toThrow(/--tier/);
    expect(() => parseArgs(['--runs', '0'])).toThrow(/positive/);
    expect(() => parseArgs(['--runs'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--nope'])).toThrow(/unknown option/);
    expect(() => parseArgs(['--skill-path', 'a', '--skill-commit', 'b'])).toThrow(/not both/);
    expect(() => parseArgs(['--runtime', 'foo'])).toThrow(/--runtime/);
  });
});

describe('buildDriver / main', () => {
  it('picks the runtime and requires a config for crewly-agent', () => {
    expect(buildDriver(parseArgs([]), '/p').runtime).toBe('claude-code');
    expect(() => buildDriver(parseArgs(['--runtime', 'crewly-agent']), '/p')).toThrow(/agent-config/);
  });
  it('returns 2 on usage errors', async () => {
    expect(await main(['--bogus'])).toBe(2);
  });
  it('compares two files, and refuses mixed runtimes with exit 2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-'));
    const mk = (name: string, runtime: string) => {
      const p = join(dir, name);
      writeFileSync(p, JSON.stringify({ schema: 2, startedAt: 't', runtime, model: 'm', skill: { dir: '/s', commit: 'a', hash: 'h' }, runnerCommit: 'c', results: [] }));
      return p;
    };
    expect(await main(['--compare', mk('a.json', 'claude-code'), mk('b.json', 'claude-code')])).toBe(0);
    expect(await main(['--compare', mk('c.json', 'claude-code'), mk('d.json', 'crewly-agent')])).toBe(2);
  });
  it('rejects --model for crewly-agent, whose model is in the config', () => {
    expect(() => parseArgs(['--runtime', 'crewly-agent', '--model', 'm'])).toThrow(/--model/);
  });
  it('names the runner commit, and one model or mixed', () => {
    expect(runnerCommit(process.cwd())).toMatch(/^[0-9a-f]{40}(\+dirty)?$/);
    const m = (model: string | null) => ({ model }) as never;
    expect(runModel([m('a'), m(null), m('a')])).toBe('a');
    expect(runModel([m('a'), m('b')])).toBe('mixed');
    expect(runModel([m(null)])).toBeNull();
  });
});
