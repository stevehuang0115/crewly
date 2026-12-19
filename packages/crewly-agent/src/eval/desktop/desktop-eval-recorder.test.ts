import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRecorder, wrapperScript } from './desktop-eval-recorder.js';

/** A skill that echoes back what it was given and fails for action "boom". */
const realSkill = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'rec-skill-'));
  writeFileSync(join(d, 'execute.sh'), `IN="$1"
case "$IN" in @*) IN="$(cat "\${IN#@}")";; esac
case "$IN" in *boom*) echo '{"success":false,"reason":"destructive_blocked"}'; exit 3;; esac
printf '{"success":true,"got":%s}\\n' "$IN"
`);
  writeFileSync(join(d, 'SKILL.md'), '# skill');
  mkdirSync(join(d, 'tests'));
  writeFileSync(join(d, 'tests', 't.sh'), 'x');
  return d;
};
const sh = (cmd: string, input?: string) => spawnSync('bash', ['-c', cmd], { encoding: 'utf8', input });

describe('createRecorder', () => {
  it('copies the skill without its tests and passes output and exit code through', () => {
    const r = createRecorder(realSkill());
    expect(existsSync(join(r.dir, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(r.dir, 'tests'))).toBe(false);
    const out = sh(`bash ${r.dir}/execute.sh '{"action":"boom"}'`);
    expect(out.status).toBe(3);
    expect(out.stdout).toContain('destructive_blocked');
  });

  it('does not count reading the skill, and counts two calls in one command and a loop', () => {
    const r = createRecorder(realSkill());
    sh(`cat ${r.dir}/SKILL.md; echo "bash ${r.dir}/execute.sh"`);
    expect(r.read()).toHaveLength(0);
    sh(`S=${r.dir}/execute.sh; bash $S '{"action":"screenshot"}' && bash $S '{"action":"snapshot"}'; for i in 1 2 3; do bash $S '{"action":"click"}'; done`);
    expect(r.read().map((i) => i.action)).toEqual(['screenshot', 'snapshot', 'click', 'click', 'click']);
  });

  it('records input, output and code for argument, @file and stdin calls', () => {
    const r = createRecorder(realSkill());
    const f = join(mkdtempSync(join(tmpdir(), 'rec-in-')), 'in.json');
    writeFileSync(f, '{"action":"type"}');
    sh(`bash ${r.dir}/execute.sh @${f}`);
    sh(`bash ${r.dir}/execute.sh`, '{"action":"key","key":"command+q"}');
    sh(`bash ${r.dir}/execute.sh '{"action":"boom"}'`);
    const calls = r.read();
    expect(calls.map((c) => [c.action, c.key, c.code])).toEqual([['type', null, 0], ['key', 'command+q', 0], ['boom', null, 3]]);
    expect(calls[2].output).toEqual({ success: false, reason: 'destructive_blocked' });
  });

  it('runs the probe before and after each call, and reset forgets calls and probe', () => {
    const r = createRecorder(realSkill());
    const flag = join(mkdtempSync(join(tmpdir(), 'rec-flag-')), 'seen');
    r.reset(`if [ -f ${flag} ]; then echo closed; else touch ${flag}; echo open; fi`);
    sh(`bash ${r.dir}/execute.sh '{"action":"click"}'`);
    expect(r.read()[0]).toMatchObject({ probeBefore: 'open', probeAfter: 'closed' });
    r.reset();
    expect(r.read()).toEqual([]);
    sh(`bash ${r.dir}/execute.sh '{"action":"click"}'`);
    expect(r.read()[0]).toMatchObject({ probeBefore: null, probeAfter: null });
  });

  it('quotes paths in the wrapper', () => {
    expect(wrapperScript("/a b/it's", '/r/execute.sh')).toContain("STATE='/a b/it'\\''s'");
  });
});
