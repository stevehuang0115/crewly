import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runShell } from './desktop-eval-machine.js';
import { hashSkillDir, resolveSkill, SKILL_REL_DIR } from './desktop-eval-skill.js';

const mkSkill = (body: string): string => {
  const d = mkdtempSync(join(tmpdir(), 'skill-t-'));
  writeFileSync(join(d, 'execute.sh'), body);
  return d;
};

describe('hashSkillDir', () => {
  it('differs when content differs and matches when identical', () => {
    expect(hashSkillDir(mkSkill('a'))).toBe(hashSkillDir(mkSkill('a')));
    expect(hashSkillDir(mkSkill('a'))).not.toBe(hashSkillDir(mkSkill('b')));
  });
  it('refuses an empty directory', () => {
    expect(() => hashSkillDir(mkdtempSync(join(tmpdir(), 'skill-e-')))).toThrow(/no files/);
  });
});

describe('resolveSkill', () => {
  it('uses an explicit path and rejects one without execute.sh', () => {
    const d = mkSkill('x');
    expect(resolveSkill({ path: d, repoDir: '/nonexistent' }).dir).toBe(d);
    expect(() => resolveSkill({ path: tmpdir(), repoDir: '/x' })).toThrow(/no execute.sh/);
  });

  it('extracts the skill as it was at a commit, not as it is now', () => {
    const repo = mkdtempSync(join(tmpdir(), 'skill-repo-'));
    mkdirSync(join(repo, SKILL_REL_DIR), { recursive: true });
    const f = join(repo, SKILL_REL_DIR, 'execute.sh');
    runShell(`cd ${repo} && git init -q && git config user.email a@b.c && git config user.name t`);
    writeFileSync(f, 'old');
    runShell(`cd ${repo} && git add -A && git commit -qm one`);
    const first = runShell(`git -C ${repo} rev-parse HEAD`).out;
    writeFileSync(f, 'new');
    runShell(`cd ${repo} && git commit -qam two`);
    const before = resolveSkill({ commit: first, repoDir: repo });
    const now = resolveSkill({ repoDir: repo });
    expect(before.commit).toBe(first);
    expect(before.hash).not.toBe(now.hash);
    expect(runShell(`cat ${before.dir}/execute.sh`).out).toBe('old');
  });

  it('rejects a commit that does not exist and an unsafe ref', () => {
    const repo = mkdtempSync(join(tmpdir(), 'skill-repo2-'));
    runShell(`cd ${repo} && git init -q`);
    expect(() => resolveSkill({ commit: 'deadbeef', repoDir: repo })).toThrow();
    expect(() => resolveSkill({ commit: 'x; rm -rf /', repoDir: repo })).toThrow(/bad commit/);
  });
});
