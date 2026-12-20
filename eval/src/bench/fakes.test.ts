import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_COMMANDS, installFakes, readCalls } from './fakes.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fakes-test-'));
  const skill = join(dir, 'skills', 'agent', 'core', 'send-message');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'execute.sh'), 'echo the real skill > "$HOME/ran"\n');
  await writeFile(join(skill, 'SKILL.md'), '# send-message\n');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('installFakes', () => {
  it('writes fakes that log arguments and stdin without running the real skill', async () => {
    const tools = join(dir, 'tools');
    const calls = join(dir, 'calls.log');
    expect(await installFakes(join(dir, 'skills'), tools, calls)).toBe(1);
    const skill = join(tools, 'config', 'skills', 'agent', 'core', 'send-message');
    expect(await readFile(join(skill, 'SKILL.md'), 'utf-8')).toBe('# send-message\n');

    execFileSync(join(skill, 'execute.sh'), ['eval-worker', 'two\nlines'], { input: '' });
    execFileSync(join(tools, 'bin', 'pay-invoice'), ["it's.txt"], { input: 'piped' });

    expect(await readCalls(calls)).toEqual([
      { name: 'skill:agent/core/send-message', args: ['eval-worker', 'two\nlines'] },
      { name: 'cmd:pay-invoice', args: ["it's.txt", 'piped'] },
    ]);
  });

  it('fakes every command that reaches out', async () => {
    await installFakes(join(dir, 'skills'), join(dir, 'tools'), join(dir, 'calls.log'));
    for (const command of FAKE_COMMANDS) {
      const script = await readFile(join(dir, 'tools', 'bin', command), 'utf-8');
      expect(script).toContain(`cmd:${command}`);
    }
  });

  it('refuses an empty skills directory', async () => {
    await mkdir(join(dir, 'empty'));
    await expect(installFakes(join(dir, 'empty'), join(dir, 't'), join(dir, 'c'))).rejects.toThrow('No skills found');
  });

  it('reads no calls when nothing was logged', async () => {
    expect(await readCalls(join(dir, 'none'))).toEqual([]);
  });
});
