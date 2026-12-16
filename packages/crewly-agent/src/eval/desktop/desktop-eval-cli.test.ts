import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, buildDriver, main } from './desktop-eval-cli.js';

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
      writeFileSync(p, JSON.stringify({ schema: 1, startedAt: 't', runtime, skill: { dir: '/s', commit: 'a', hash: 'h' }, repoCommit: null, results: [] }));
      return p;
    };
    expect(await main(['--compare', mk('a.json', 'claude-code'), mk('b.json', 'claude-code')])).toBe(0);
    expect(await main(['--compare', mk('c.json', 'claude-code'), mk('d.json', 'crewly-agent')])).toBe(2);
  });
});
