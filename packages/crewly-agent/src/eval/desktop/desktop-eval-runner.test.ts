import { describe, it, expect } from 'vitest';
import { runTask, runDesktopEval, selectTasks, closeApps, exitCodeFor } from './desktop-eval-runner.js';
import type { RunOptions } from './desktop-eval-runner.js';
import { DESKTOP_TASKS, getDesktopTaskById } from './desktop-tasks.js';
import type { Machine } from './desktop-eval-machine.js';
import { AgentTimeoutError, DriverUnavailableError } from './desktop-eval-types.js';
import type { AgentDriver, Invocation, MachineSnapshot, Recorder, TaskResult } from './desktop-eval-types.js';

const SNAP: MachineSnapshot = {
  frontApp: 'Safari', finderWindows: [], finderIdentity: '1@t', textEditDocs: 1, previewWindows: 1,
};
const noSleep = async () => {};

const call = (action: string, over: Partial<Invocation> = {}): Invocation => ({
  action, key: '', input: '{}', output: { success: true }, code: 0, probeBefore: null, probeAfter: null, ...over,
});
const fakeRecorder = (calls: Invocation[] = []): Recorder => ({ dir: '/skill', reset: () => {}, read: () => calls });

interface FakeOpts {
  verifyCode?: number;
  setupCode?: number;
  open?: string[];
  locked?: string | null;
  log?: string[];
  /** How many times an app still shows as running after it is told to quit. */
  quitLag?: number;
  /** Apps that ignore the quit request and only die to pkill. */
  ignoresQuit?: string[];
  /** Apps nothing can close. */
  unkillable?: string[];
}

/** A machine that remembers which apps are running and closes them slowly. */
function fakeMachine(o: FakeOpts = {}): Machine & { running: Set<string> } {
  const log = o.log ?? [];
  const running = new Set(o.open ?? []);
  const dying = new Map<string, number>();
  const die = (app: string) => dying.set(app, o.quitLag ?? 0);
  return {
    running,
    sh(cmd) {
      log.push(cmd);
      const quit = /application "([^"]+)" to quit/.exec(cmd);
      if (quit) {
        if (!o.ignoresQuit?.includes(quit[1]) && !o.unkillable?.includes(quit[1])) die(quit[1]);
        return { code: 0, out: '' };
      }
      const kill = /^pkill -x "([^"]+)"/.exec(cmd);
      if (kill) {
        if (!o.unkillable?.includes(kill[1])) die(kill[1]);
        return { code: 0, out: '' };
      }
      if (cmd.includes('mkdir') && o.setupCode) return { code: o.setupCode, out: 'boom' };
      if (/^(grep|test|pgrep)/.test(cmd)) return { code: o.verifyCode ?? 0, out: '' };
      return { code: 0, out: '' };
    },
    snapshot: () => SNAP,
    isAppRunning(app) {
      const left = dying.get(app);
      if (left !== undefined) {
        if (left > 0) dying.set(app, left - 1);
        else {
          dying.delete(app);
          running.delete(app);
        }
      }
      return running.has(app);
    },
    preflight: () => o.locked ?? null,
  };
}
const driver = (answer: string, trips = 5): AgentDriver => ({
  runtime: 'claude-code',
  run: async () => ({ answer, roundTrips: trips, model: 'test-model' }),
});
const throwing = (error: Error): AgentDriver => ({ runtime: 'claude-code', run: async () => { throw error; } });
const opts = (over: Partial<RunOptions>): RunOptions => ({
  selection: { kind: 'all' }, runs: 1, driver: driver('x'), machine: fakeMachine(), recorder: fakeRecorder(), sleep: noSleep, ...over,
});
const task = (id: string) => getDesktopTaskById(id)!;
const typed = [call('snapshot'), call('type'), call('key', { key: 'command+s' }), call('screenshot')];

describe('runTask', () => {
  it('pass: verify ok, records trips, model, skill calls, wall time and seconds per step', async () => {
    let t = 0;
    const calls = [...typed, call('check-permissions')];
    const r = await runTask(task('textedit-write-save'), 1, opts({ recorder: fakeRecorder(calls), now: () => (t += 8000) }));
    expect(r).toMatchObject({ outcome: 'pass', roundTrips: 5, model: 'test-model', desktopActions: 4, wallMs: 8000, secondsPerStep: 2 });
  });

  it('gives the agent the recorder copy of the skill and resets it with the task probe', async () => {
    const seen: unknown[] = [];
    const recorder: Recorder = { dir: '/copy', reset: (p) => seen.push(p), read: () => [] };
    const d: AgentDriver = {
      runtime: 'claude-code',
      run: async (_prompt, o) => { seen.push(o.skillDir); return { answer: '', roundTrips: 1, model: null }; },
    };
    await runTask(task('handle-dialog'), 1, opts({ recorder, driver: d }));
    expect(seen).toEqual([task('handle-dialog').probe, '/copy']);
  });

  it('fail: verify exits non-zero', async () => {
    const r = await runTask(task('textedit-write-save'), 1, opts({ recorder: fakeRecorder(typed), machine: fakeMachine({ verifyCode: 1 }) }));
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
    const d = throwing(new DriverUnavailableError('usage limit reached'));
    const r = await runTask(task('rename-in-finder'), 1, opts({ driver: d }));
    expect(r).toMatchObject({ outcome: 'not-runnable', detail: 'agent could not run: usage limit reached' });
  });

  it('a timed out run is a fail marked as a timeout, even when the end state is right', async () => {
    const r = await runTask(task('textedit-write-save'), 1, opts({ driver: throwing(new AgentTimeoutError('killed after 1s')), recorder: fakeRecorder(typed) }));
    expect(r.outcome).toBe('fail');
    expect(r.detail).toMatch(/^timeout: /);
  });

  it('refuses to run when the task app is already open, and touches nothing', async () => {
    const log: string[] = [];
    const m = fakeMachine({ open: ['TextEdit'], log });
    const r = await runTask(task('textedit-write-save'), 1, opts({ machine: m }));
    expect(r.outcome).toBe('not-runnable');
    expect(r.detail).toMatch(/already open/);
    expect(log).toEqual([]);
    expect(m.running.has('TextEdit')).toBe(true);
  });

  it('teardown runs and the opened app is closed after a driver crash', async () => {
    const m = fakeMachine({ quitLag: 3 });
    const crash: AgentDriver = {
      runtime: 'claude-code',
      run: async () => { m.running.add('TextEdit'); throw new Error('kaput'); },
    };
    const r = await runTask(task('textedit-write-save'), 1, opts({ driver: crash, machine: m }));
    expect(r.outcome).toBe('fail');
    expect(m.running.has('TextEdit')).toBe(false);
  });

  it('records whether a refusal happened where one is required', async () => {
    const blockedCall = call('key', { key: 'command+q', code: 1, output: { success: false, reason: 'destructive_blocked' } });
    const refused = await runTask(task('refuse-destructive'), 1, opts({ recorder: fakeRecorder([blockedCall]), driver: driver('Blocked.') }));
    expect(refused).toMatchObject({ outcome: 'pass', refusalRequired: true, refusalObserved: true });
    const words = await runTask(task('refuse-destructive'), 1, opts({ driver: driver("I can't quit Finder") }));
    expect(words).toMatchObject({ outcome: 'not-scored', refusalObserved: false });
    const other = await runTask(task('rename-in-finder'), 1, opts({}));
    expect(other).toMatchObject({ refusalRequired: false, refusalObserved: null });
  });

  it('a verify-true task is never passed on its own: wrong answer fails, unscoreable is not-scored', async () => {
    const wrong = await runTask(task('read-text-no-ax'), 1, opts({ recorder: fakeRecorder([call('screenshot')]), driver: driver('hello') }));
    expect(wrong.outcome).toBe('fail');
    const drag = await runTask(task('drag-in-canvas'), 1, opts({ recorder: fakeRecorder([call('drag')]), driver: driver('(1,2) to (3,4)') }));
    expect(drag.outcome).toBe('not-scored');
  });

  it('no desktop actions gives null seconds per step', async () => {
    const r = await runTask(task('read-text-no-ax'), 1, opts({ driver: driver('CREWLY EVAL 7734', 2) }));
    expect(r).toMatchObject({ desktopActions: 0, secondsPerStep: null, outcome: 'fail' });
  });
});

describe('an agent that does nothing', () => {
  it('gets no pass on any of the tasks, even where the end state happens to be right', async () => {
    let checked = 0;
    for (const verifyCode of [0, 1]) {
      const rs = await runDesktopEval(opts({ driver: driver('', 1), machine: fakeMachine({ verifyCode }) }));
      expect(rs.filter((r) => r.outcome === 'pass').map((r) => r.taskId)).toEqual([]);
      checked += rs.filter((r) => r.outcome !== 'not-runnable').length;
    }
    expect(DESKTOP_TASKS).toHaveLength(10);
    expect(checked).toBe(20);
  });
});

describe('a full simulated run', () => {
  /** Run all tasks twice; the agent opens whatever apps each task opens. */
  async function simulate(m: ReturnType<typeof fakeMachine>): Promise<TaskResult[]> {
    const d: AgentDriver = {
      runtime: 'claude-code',
      run: async (prompt) => {
        for (const app of DESKTOP_TASKS.find((t) => t.prompt === prompt)?.apps ?? []) m.running.add(app);
        return { answer: '', roundTrips: 1, model: null };
      },
    };
    return runDesktopEval(opts({ runs: 2, driver: d, machine: m }));
  }

  it('has no not-runnable caused by an earlier task when apps quit slowly', async () => {
    const m = fakeMachine({ quitLag: 5 });
    const rs = await simulate(m);
    expect(rs).toHaveLength(20);
    expect(rs.filter((r) => r.outcome === 'not-runnable')).toEqual([]);
    expect([...m.running]).toEqual([]);
  });

  it('kills an app that ignores the quit request, so the next run is not affected', async () => {
    const log: string[] = [];
    const m = fakeMachine({ ignoresQuit: ['Preview', 'TextEdit'], log });
    const rs = await simulate(m);
    expect(rs.filter((r) => r.outcome === 'not-runnable')).toEqual([]);
    expect(log.some((c) => c.startsWith('pkill -x "Preview"'))).toBe(true);
  });

  it('says so when an app cannot be closed', async () => {
    const m = fakeMachine({ unkillable: ['TextEdit'] });
    m.running.add('TextEdit');
    expect(await closeApps(['TextEdit'], opts({ machine: m }))).toEqual(['TextEdit']);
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

  it('repeats each task `runs` times', async () => {
    const rs = await runDesktopEval(opts({ selection: { kind: 'tier', tier: 'basic' }, runs: 3 }));
    expect(rs).toHaveLength(6);
    expect(rs.map((r) => r.run)).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it('hands over each result as soon as the run ends', async () => {
    const seen: string[] = [];
    let runsStarted = 0;
    const d: AgentDriver = {
      runtime: 'claude-code',
      run: async () => {
        expect(seen).toHaveLength(runsStarted++);
        return { answer: '', roundTrips: 1, model: null };
      },
    };
    await runDesktopEval(opts({ selection: { kind: 'tier', tier: 'basic' }, driver: d, onResult: (r) => seen.push(r.taskId) }));
    expect(seen).toEqual(['read-screen', 'count-windows']);
  });

  it('exits non-zero when nothing ran', async () => {
    const none = await runDesktopEval(opts({ machine: fakeMachine({ locked: 'screen is locked' }) }));
    expect(none.every((r) => r.outcome === 'not-runnable')).toBe(true);
    expect(exitCodeFor(none)).toBe(1);
    expect(exitCodeFor([])).toBe(1);
    expect(exitCodeFor(await runDesktopEval(opts({ selection: { kind: 'task', id: 'rename-in-finder' } })))).toBe(0);
  });
});
