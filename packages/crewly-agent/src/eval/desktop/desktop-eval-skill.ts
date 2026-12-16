/**
 * Choose which copy of the computer-use skill a run uses, so "before"
 * stays measurable after a faster version exists.
 *
 * @module eval/desktop/desktop-eval-skill
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runShell } from './desktop-eval-machine.js';

/** Skill location inside a repo. */
export const SKILL_REL_DIR = 'config/skills/agent/computer-use';

/** A resolved skill copy. */
export interface SkillCopy {
  dir: string;
  commit: string | null;
  /** sha256 over file names and bytes, so two runs can tell they used different copies. */
  hash: string;
}

/**
 * Hash a directory's files (sorted) so identical copies hash the same.
 *
 * @param dir - Skill directory
 * @returns Hex digest (first 12 chars)
 * @throws Error when the directory has no files (an empty hash would look valid)
 */
export function hashSkillDir(dir: string): string {
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dir);
  if (files.length === 0) throw new Error(`skill dir ${dir} has no files`);
  const h = createHash('sha256');
  for (const f of files) {
    h.update(f.slice(dir.length));
    h.update(readFileSync(f));
  }
  return h.digest('hex').slice(0, 12);
}

/**
 * Resolve the skill copy to evaluate.
 *
 * @param opts.path - A directory holding execute.sh (wins when set)
 * @param opts.commit - A git commit to extract the skill from
 * @param opts.repoDir - Repo to read the commit from, and to default to
 * @returns The directory, commit and content hash
 * @throws Error when the path has no execute.sh or the commit has no skill
 */
export function resolveSkill(opts: { path?: string; commit?: string; repoDir: string }): SkillCopy {
  if (opts.path) {
    const dir = resolve(opts.path);
    if (!existsSync(join(dir, 'execute.sh'))) throw new Error(`no execute.sh in ${dir}`);
    return { dir, commit: null, hash: hashSkillDir(dir) };
  }
  if (opts.commit) {
    if (!/^[0-9a-zA-Z._/-]+$/.test(opts.commit)) throw new Error(`bad commit ref: ${opts.commit}`);
    const out = mkdtempSync(join(tmpdir(), 'crewly-skill-'));
    const r = runShell(
      `git -C ${JSON.stringify(opts.repoDir)} archive ${opts.commit} ${SKILL_REL_DIR} | tar -x -C ${JSON.stringify(out)}`,
      60_000,
    );
    const dir = join(out, SKILL_REL_DIR);
    if (r.code !== 0 || !existsSync(join(dir, 'execute.sh'))) {
      throw new Error(`commit ${opts.commit} has no ${SKILL_REL_DIR}/execute.sh: ${r.out}`);
    }
    const sha = runShell(`git -C ${JSON.stringify(opts.repoDir)} rev-parse ${opts.commit}`).out || opts.commit;
    return { dir, commit: sha, hash: hashSkillDir(dir) };
  }
  const dir = join(opts.repoDir, SKILL_REL_DIR);
  if (!existsSync(join(dir, 'execute.sh'))) throw new Error(`no execute.sh in ${dir}`);
  const sha = runShell(`git -C ${JSON.stringify(opts.repoDir)} rev-parse HEAD`).out || null;
  return { dir, commit: sha, hash: hashSkillDir(dir) };
}
