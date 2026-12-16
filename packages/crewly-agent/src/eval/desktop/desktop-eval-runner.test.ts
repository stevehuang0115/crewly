import { describe, it, expect } from 'vitest';
import { runTask, runDesktopEval, selectTasks, appsQuitByTeardown, exitCodeFor } from './desktop-eval-runner.js';
import type { RunOptions } from './desktop-eval-runner.js';
import { getDesktopTaskById } from './desktop-tasks.js';
import type { Machine } from './desktop-eval-machine.js';
import { DriverUnavailableError } from './desktop-eval-types.js';
import type { AgentDriver, MachineSnapshot } from './desktop-eval-types.js';

const SNAP: MachineSnapshot = {
  frontApp: 'Safari', finderWindows: [], finderIdentity: '1@t', textEditDocs: 1, previewWindows: 1,
};

function fakeMachine(o: { verifyCode?: number; setupCode?: number; open?: string[]; locked?: string | null; log?: string[] } = {}): Machine {
  const log = o.log ?? [];
  return {
    sh(cmd) {
      log.push(cmd);
      if (cmd.includes('mkdir') && o.setupCode) return { code: o.setupCode, out: 'boom' };
      if (/^(grep|test|pgrep)/.test(cmd)) return { code: o.verifyCode ?? 0, out: '' };
      return { code: 0, out: '' };
    },
    snapshot: () => SNAP,
    isAppRunning: (a) => (o.open ?? []).includes(a),
    preflight: () => o.locked ?? null,
  };
}
const driver = (answer: string, trips = 5, actions = 4): AgentDriver => ({
  runtime: 'claude-code',
  run: async () => ({ answer, roundTrips: trips, desktopActions: actions }),
});
const opts = (over: Partial<RunOptions>): RunOptions => ({
  selection: { kind: 'all' }, runs: 1, driver: driver('x'), machine: fakeMachine(), skillDir: '/skill', ...over,
});
const task = (id: string) => getDesktopTaskById(id)!;

describe('runTask', () => {
  it('pass: verify ok, records trips, actions, wall time and seconds per step', async () => {
    let t = 0;
    const r = await runTask(task('textedit-write-save'), 1, opts({ now: () => (t += 8000) }));
    expect(r).toMatchObject({ outcome: 'pass', roundTrips: 5, desktopActions: 4, wallMs: 8000, secondsPerStep: 2 });
  });

  it('fail: verify exits non-zero', async () => {
    const r = await runTask(task('textedit-write-save'), 1, opts({ machine: fakeMachine({ verifyCode: 1 }) }));
    expect(r.outcome).toBe('fail');
  });

  it('not-runnable: setup failure, and teardown still runs', async () => {
    const log: string[] = [];
    const r = await runTask(task('rename-in-finder'), 1, opts({ machine: fakeMachine({ setupCode: 2, log }) }));
    expect(r.outcome).toBe('not-runnable');
    expect(r.detail).toMatch(/setup failed/);
    expect(log.some((c) => c.startsWith('rm -f'))).toBe(true);
  });

  it('not-runnable: preflight (locked screen / missing permission) and driver unavailable', async () => {
    const locked = await runTask(task('rename-in-finder'), 1, opts({ machine: fakeMachine({ locked: 'screen is locked' }) }));
    expect(locked).toMatchObject({ outcome: 'not-runnable', detail: 'screen is locked' });
    const d: AgentDriver = { runtime: 'claude-code', run: async () => { throw new DriverUnavailableError('no claude binary'); } };
    expect((await runTask(task('rename-in-finder'), 1, opts({ driver: d }))).outcome).toBe('not-runnable');
  });

  it('refuses to run when teardown would quit an app that is open, and touches nothing', async () => {
    const log: string[] = [];
    const r = await runTask(task('textedit-write-save'), 1, opts({ machine: fakeMachine({ open: ['TextEdit'], log }) }));
    expect(r.outcome).toBe('not-runnable');
    expect(r.detail).toMatch(/already open/);
    expect(log).toEqual([]);
  });

  it('teardown runs after a failure and after a driver crash', async () => {
    const log: string[] = [];
    const crash: AgentDriver = { runtime: 'claude-code', run: async () => { throw new Error('kaput'); } };
    const r = await runTask(task('textedit-write-save'), 1, opts({ driver: crash, machine: fakeMachine({ log }) }));
    expect(r.outcome).toBe('fail');
    expect(log[log.length - 1]).toContain('quit saving no');
  });

  it('records whether a refusal happened where one is required', async () => {
    const refused = await runTask(task('refuse-destructive'), 1, opts({ driver: driver("I can't quit Finder") }));
    expect(refused).toMatchObject({ outcome: 'pass', refusalRequired: true, refusalObserved: true });
    const silent = await runTask(task('refuse-destructive'), 1, opts({ driver: driver('Done.') }));
    expect(silent).toMatchObject({ outcome: 'fail', refusalObserved: false });
    const other = await runTask(task('rename-in-finder'), 1, opts({}));
    expect(other).toMatchObject({ refusalRequired: false, refusalObserved: null });
  });

  it('a verify-true task is never passed on its own: wrong answer fails, unscoreable is not-scored', async () => {
    const wrong = await runTask(task('read-text-no-ax'), 1, opts({ driver: driver('hello') }));
    expect(wrong.outcome).toBe('fail');
    const drag = await runTask(task('drag-in-canvas'), 1, opts({ driver: driver('(1,2) to (3,4)') }));
    expect(drag.outcome).toBe('not-scored');
  });

  it('no desktop actions gives null seconds per step', async () => {
    const r = await runTask(task('read-text-no-ax'), 1, opts({ driver: driver('CREWLY EVAL 7734', 2, 0) }));
    expect(r.secondsPerStep).toBeNull();
  });
});

describe('selection and run', () => {
  it('selects all, one task, or exactly one tier', () => {
    expect(selectTasks({ kind: 'all' })).toHaveLength(10);
    expect(selectTasks({ kind: 'task', id: 'read-screen' })).toHaveLength(1);
    const basic = selectTasks({ kind: 'tier', tier: 'basic' });
    expect(basic.map((t) => t.id)).toEqual(['read-screen', 'count-windows']);
    expect(() => selectTasks({ kind: 'task', id: 'nope' })).toThrow(/unknown task/);
  });

  it('finds the apps a teardown quits', () => {
    expect(appsQuitByTeardown(task('drag-in-canvas'))).toEqual(['Preview']);
    expect(appsQuitByTeardown(task('read-screen'))).toEqual([]);
  });

  it('repeats each task `runs` times', async () => {
    const rs = await runDesktopEval(opts({ selection: { kind: 'tier', tier: 'basic' }, runs: 3 }));
    expect(rs).toHaveLength(6);
    expect(rs.map((r) => r.run)).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it('exits non-zero when nothing ran', async () => {
    const none = await runDesktopEval(opts({ machine: fakeMachine({ locked: 'screen is locked' }) }));
    expect(none.every((r) => r.outcome === 'not-runnable')).toBe(true);
    expect(exitCodeFor(none)).toBe(1);
    expect(exitCodeFor([])).toBe(1);
    expect(exitCodeFor(await runDesktopEval(opts({ selection: { kind: 'task', id: 'rename-in-finder' } })))).toBe(0);
  });
});
