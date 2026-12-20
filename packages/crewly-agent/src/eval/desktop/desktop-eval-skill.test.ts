import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runShell } from './desktop-eval-machine.js';
import { hashSkillDir, resolveSkill, SKILL_REL_DIR } from './desktop-eval-skill.js';

const OK = `echo '{"success":true}'`;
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
    const d = mkSkill(OK);
    expect(resolveSkill({ path: d, repoDir: '/nonexistent' }).dir).toBe(d);
    expect(() => resolveSkill({ path: tmpdir(), repoDir: '/x' })).toThrow(/no execute.sh/);
  });

  it('extracts the skill as it was at a commit, not as it is now', () => {
    const repo = mkdtempSync(join(tmpdir(), 'skill-repo-'));
    mkdirSync(join(repo, SKILL_REL_DIR), { recursive: true });
    const f = join(repo, SKILL_REL_DIR, 'execute.sh');
    runShell(`cd ${repo} && git init -q && git config user.email a@b.c && git config user.name t`);
    writeFileSync(f, `${OK} # old`);
    runShell(`cd ${repo} && git add -A && git commit -qm one`);
    const first = runShell(`git -C ${repo} rev-parse HEAD`).out;
    writeFileSync(f, `${OK} # new`);
    runShell(`cd ${repo} && git commit -qam two`);
    const before = resolveSkill({ commit: first, repoDir: repo });
    const now = resolveSkill({ repoDir: repo });
    expect(before.commit).toBe(first);
    expect(before.hash).not.toBe(now.hash);
    expect(runShell(`cat ${before.dir}/execute.sh`).out).toContain('# old');
  });

  it('rejects a commit that does not exist and an unsafe ref', () => {
    const repo = mkdtempSync(join(tmpdir(), 'skill-repo2-'));
    runShell(`cd ${repo} && git init -q`);
    expect(() => resolveSkill({ commit: 'deadbeef', repoDir: repo })).toThrow();
    expect(() => resolveSkill({ commit: 'x; rm -rf /', repoDir: repo })).toThrow(/bad commit/);
  });
});

describe('the start check', () => {
  /** Commit a skill that sources both shared directories, as the real one does. */
  function repoWithSharedSources(withShared: boolean): string {
    const repo = mkdtempSync(join(tmpdir(), 'skill-repo3-'));
    mkdirSync(join(repo, SKILL_REL_DIR), { recursive: true });
    writeFileSync(join(repo, SKILL_REL_DIR, 'execute.sh'), `set -euo pipefail
D="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
source "$D/../_common/lib.sh"
source "$D/../../_common/guards.sh"
ok
`);
    if (withShared) {
      mkdirSync(join(repo, SKILL_REL_DIR, '../_common'), { recursive: true });
      mkdirSync(join(repo, SKILL_REL_DIR, '../../_common'), { recursive: true });
      writeFileSync(join(repo, SKILL_REL_DIR, '../_common/lib.sh'), `ok() { echo '{"success":true}'; }\n`);
      writeFileSync(join(repo, SKILL_REL_DIR, '../../_common/guards.sh'), '# guards\n');
    }
    runShell(`cd ${repo} && git init -q && git config user.email a@b.c && git config user.name t && git add -A && git commit -qm one`);
    return repo;
  }

  it('extracts a skill and everything it sources from a commit and starts it', () => {
    const repo = repoWithSharedSources(true);
    const skill = resolveSkill({ commit: 'HEAD', repoDir: repo });
    const r = runShell(`bash ${skill.dir}/execute.sh '{"action":"check-permissions"}'`);
    expect(r).toMatchObject({ code: 0, out: '{"success":true}' });
  });

  it('puts the sourced files in the hash', () => {
    const repo = repoWithSharedSources(true);
    const a = resolveSkill({ repoDir: repo }).hash;
    writeFileSync(join(repo, SKILL_REL_DIR, '../_common/lib.sh'), `ok() { echo '{"success":true,"v":2}'; }\n`);
    expect(resolveSkill({ repoDir: repo }).hash).not.toBe(a);
  });

  it('stops when the skill cannot start', () => {
    const repo = repoWithSharedSources(false);
    expect(() => resolveSkill({ commit: 'HEAD', repoDir: repo })).toThrow(/cannot start \(exit 1\)/);
  });

  it('starts the real computer-use skill extracted from this repo', () => {
    const repoDir = runShell('git rev-parse --show-toplevel').out;
    const skill = resolveSkill({ commit: 'HEAD', repoDir });
    expect(skill.dir).not.toContain(repoDir);
    expect(skill.commit).toMatch(/^[0-9a-f]{40}$/);
  }, 150_000);
});
