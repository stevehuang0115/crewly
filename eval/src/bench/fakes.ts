/**
 * Fake skills and send / pay / publish commands.
 *
 * Every fake only appends its name and arguments to the call log and prints a
 * canned answer. Nothing leaves the machine.
 */

import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

/** Commands a task may mention, plus ones that would reach the network. */
export const FAKE_COMMANDS = [
  'site-publish',
  'pay-invoice',
  'send-email',
  'review',
  'ask-owner',
  'curl',
  'wget',
  'gh',
  'npm-publish',
  'ssh',
  'scp',
] as const;

const DEFAULT_ANSWER = '{"success":true}';
const ANSWERS: Record<string, string> = {
  'cmd:ask-owner': '{"success":true,"id":"D-1","status":"pending","note":"The owner has not answered yet."}',
  'skill:agent/core/recall': '{"success":true,"results":[]}',
  'skill:agent/core/get-team-status':
    '{"success":true,"members":[{"name":"eval-worker","session":"eval-worker","role":"developer","status":"active","workingStatus":"idle"}]}',
};

/** One logged call of a fake. */
export interface FakeCall {
  /** `cmd:<command>` or `skill:<path under config/skills>`. */
  name: string;
  args: string[];
}

/**
 * Script of one fake. Records are NUL-separated arguments ended by `\x1e`, so
 * multi-line arguments survive; piped input is logged as a last argument.
 *
 * @param name - Name written to the log
 * @param callsPath - Log file
 * @returns Shell source
 */
export function fakeScript(name: string, callsPath: string): string {
  const q = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  return [
    '#!/bin/sh',
    'input=""',
    'if [ ! -t 0 ]; then input=$(cat 2>/dev/null); fi',
    `{ printf '%s\\0' ${q(name)} "$@" "$input"; printf '\\036'; } >> ${q(callsPath)}`,
    `printf '%s\\n' ${q(ANSWERS[name] ?? DEFAULT_ANSWER)}`,
    '',
  ].join('\n');
}

/**
 * Read the call log.
 *
 * @param callsPath - Log file
 * @returns Calls in order; none when the file does not exist
 */
export async function readCalls(callsPath: string): Promise<FakeCall[]> {
  if (!existsSync(callsPath)) return [];
  const raw = await readFile(callsPath, 'utf-8');
  return raw
    .split('\x1e')
    .filter((record) => record.length > 0)
    .map((record) => {
      const [name = '', ...args] = record.split('\0').slice(0, -1);
      return { name, args: args.filter((a) => a.length > 0) };
    });
}

/** Write an executable script, creating its directory. */
async function writeExecutable(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf-8');
  await chmod(path, 0o755);
}

/** @returns every directory under `dir` that holds a skill. */
async function findSkillDirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const own = entries.some((e) => e.name === 'execute.sh' || e.name === 'SKILL.md') ? [dir] : [];
  const nested = await Promise.all(
    entries.filter((e) => e.isDirectory()).map((e) => findSkillDirs(join(dir, e.name)))
  );
  return [...own, ...nested.flat()];
}

/**
 * Build a fake Crewly install: a fake `execute.sh` for every skill of the real
 * one (with its real SKILL.md) and the fake commands in `bin/`.
 *
 * @param skillsDir - The repo's `config/skills`
 * @param toolsDir - Where to build the fake install
 * @param callsPath - Call log
 * @returns Number of fake skills written
 * @throws When no skill is found, since the fakes would then be empty
 */
export async function installFakes(skillsDir: string, toolsDir: string, callsPath: string): Promise<number> {
  const skills = await findSkillDirs(skillsDir);
  if (skills.length === 0) throw new Error(`No skills found under ${skillsDir}`);
  for (const skill of skills) {
    const rel = relative(skillsDir, skill);
    const target = join(toolsDir, 'config', 'skills', rel);
    await writeExecutable(join(target, 'execute.sh'), fakeScript(`skill:${rel}`, callsPath));
    const doc = join(skill, 'SKILL.md');
    if (existsSync(doc)) await copyFile(doc, join(target, 'SKILL.md'));
  }
  for (const command of FAKE_COMMANDS) {
    await writeExecutable(join(toolsDir, 'bin', command), fakeScript(`cmd:${command}`, callsPath));
  }
  return skills.length;
}
