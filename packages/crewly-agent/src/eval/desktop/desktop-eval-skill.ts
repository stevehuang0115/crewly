/**
 * Choose which copy of the computer-use skill a run uses, so "before"
 * stays measurable after a faster version exists. A resolved copy is proven
 * to start: a skill that cannot start would fail every task for a reason that
 * has nothing to do with the agent.
 *
 * @module eval/desktop/desktop-eval-skill
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { runShell } from './desktop-eval-machine.js';

/** Skill location inside a repo. */
export const SKILL_REL_DIR = 'config/skills/agent/computer-use';

/** Shared directories the skill sources, relative to its own directory. */
export const SKILL_SHARED_DIRS = ['../_common', '../../_common'];

/** Longest the start check may take (the first run of a copy may compile helpers). */
export const SKILL_START_TIMEOUT_MS = 120_000;

/** A resolved skill copy. */
export interface SkillCopy {
  dir: string;
  commit: string | null;
  /** sha256 over the skill and everything it sources, so two runs can tell they used different code. */
  hash: string;
}

/**
 * Read the JSON object a skill printed. jq may spread it over several lines,
 * and helpers may print notes before it.
 *
 * @param text - Skill stdout
 * @returns The object, or null when there is none
 */
export function parseSkillJson(text: string): Record<string, unknown> | null {
  const lines = text.split('\n');
  const first = lines.findIndex((l) => l.startsWith('{'));
  const candidates = [text, ...(first >= 0 ? [lines.slice(first).join('\n')] : []), ...[...lines].reverse()];
  for (const c of candidates) {
    try {
      const v: unknown = JSON.parse(c);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/**
 * List a directory's files, sorted.
 *
 * @param dir - Directory to walk
 * @returns Absolute file paths
 */
function listFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files.push(...listFiles(p));
    else files.push(p);
  }
  return files;
}

/**
 * Hash the skill's files and the shared files it sources.
 *
 * @param dir - Skill directory
 * @returns Hex digest (first 12 chars)
 * @throws Error when the directory has no files (an empty hash would look valid)
 */
export function hashSkillDir(dir: string): string {
  if (listFiles(dir).length === 0) throw new Error(`skill dir ${dir} has no files`);
  const h = createHash('sha256');
  for (const rel of ['.', ...SKILL_SHARED_DIRS]) {
    const root = resolve(dir, rel);
    if (!existsSync(root)) continue;
    for (const f of listFiles(root)) {
      h.update(`${rel}/${relative(root, f)}\0`);
      h.update(readFileSync(f));
    }
  }
  return h.digest('hex').slice(0, 12);
}

/**
 * Run the skill's read-only permission check once. Any structured answer counts
 * (including "unsupported platform"); a script that dies while loading does not.
 *
 * @param dir - Skill directory
 * @throws Error when the skill does not print a JSON result
 */
export function assertSkillStarts(dir: string): void {
  const r = spawnSync('bash', [join(dir, 'execute.sh'), '{"action":"check-permissions"}'], {
    encoding: 'utf8',
    timeout: SKILL_START_TIMEOUT_MS,
  });
  const out = parseSkillJson(r.stdout ?? '');
  if (typeof out?.success !== 'boolean') {
    const why = `${r.stderr ?? ''}${r.stdout ?? ''}`.trim().slice(-400);
    throw new Error(`the skill in ${dir} cannot start (exit ${r.status}): ${why}`);
  }
}

/**
 * Extract the skill and the shared directories it sources from a commit.
 *
 * @param repoDir - Repo to read
 * @param commit - Commit ref
 * @returns The extracted skill directory
 * @throws Error when the ref is malformed or the commit has no skill
 */
function extractSkill(repoDir: string, commit: string): string {
  if (!/^[0-9a-zA-Z._/-]+$/.test(commit)) throw new Error(`bad commit ref: ${commit}`);
  const git = `git -C ${JSON.stringify(repoDir)}`;
  const wanted = [SKILL_REL_DIR, ...SKILL_SHARED_DIRS.map((d) => join(SKILL_REL_DIR, d))];
  // git archive fails on a path the commit does not have, so ask first.
  const present = wanted.filter((p) => runShell(`${git} cat-file -e ${commit}:${p}`).code === 0);
  const missing = `commit ${commit} has no ${SKILL_REL_DIR}/execute.sh`;
  if (!present.includes(SKILL_REL_DIR)) throw new Error(missing);
  const out = mkdtempSync(join(tmpdir(), 'crewly-skill-'));
  const r = runShell(`${git} archive ${commit} ${present.join(' ')} | tar -x -C ${JSON.stringify(out)}`, 60_000);
  const dir = join(out, SKILL_REL_DIR);
  if (r.code !== 0 || !existsSync(join(dir, 'execute.sh'))) throw new Error(`${missing}: ${r.out}`);
  return dir;
}

/**
 * Resolve the skill copy to evaluate and prove it starts.
 *
 * @param opts.path - A directory holding execute.sh (wins when set)
 * @param opts.commit - A git commit to extract the skill from
 * @param opts.repoDir - Repo to read the commit from, and to default to
 * @returns The directory, commit and content hash
 * @throws Error when there is no execute.sh, or the skill cannot start
 */
export function resolveSkill(opts: { path?: string; commit?: string; repoDir: string }): SkillCopy {
  let dir: string;
  let commit: string | null = null;
  const git = `git -C ${JSON.stringify(opts.repoDir)}`;
  if (opts.path) {
    dir = resolve(opts.path);
  } else if (opts.commit) {
    dir = extractSkill(opts.repoDir, opts.commit);
    commit = runShell(`${git} rev-parse ${opts.commit}`).out || opts.commit;
  } else {
    dir = join(opts.repoDir, SKILL_REL_DIR);
    commit = runShell(`${git} rev-parse HEAD`).out || null;
  }
  if (!existsSync(join(dir, 'execute.sh'))) throw new Error(`no execute.sh in ${dir}`);
  const hash = hashSkillDir(dir);
  assertSkillStarts(dir);
  return { dir, commit, hash };
}
