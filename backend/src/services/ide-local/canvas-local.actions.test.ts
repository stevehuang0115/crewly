import { CANVAS_CONSTANTS } from '../../constants.js';
import { CanvasLocalActions, LocalCanvasActionError, type CanvasLocalActionsDeps } from './canvas-local.actions.js';

/** Let the pending promises of a tick settle. */
/**
 * Let everything already started finish. A frame of each open terminal takes
 * several awaited steps, and how many differs by Node version and by how many
 * terminals are open: counting microtasks was enough on one machine and not on
 * CI. The service's own timers are the test's, so real turns of the loop are free.
 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('CanvasLocalActions', () => {
  let now: number;
  let timers: Array<{ fn: () => void; at: number }>;
  let screen: string | null;
  let sessions: Set<string>;
  const stopAgent = jest.fn();
  const build = (over: Partial<CanvasLocalActionsDeps> = {}): CanvasLocalActions =>
    new CanvasLocalActions({
      agentExists: async (s) => s === 'dev-ella' || s === 'crewly-orc' || s.startsWith('dev-'),
      stopAgent,
      capture: () => screen,
      exists: (s) => sessions.has(s),
      secrets: () => [{ name: 'MY_KEY', value: 'hunter2-very-secret' }] as never,
      identity: async () => ({ instanceId: 'inst', deviceName: 'My Mac' }),
      now: () => now,
      setTimeout: ((fn: () => void, ms: number) => {
        const t = { fn, at: now + ms };
        timers.push(t);
        return t as never;
      }) as never,
      clearTimeout: ((h: unknown) => {
        timers = timers.filter((t) => t !== h);
      }) as never,
      ...over,
    });
  /** Run the timers that are due. */
  const run = async (): Promise<void> => {
    const due = timers.filter((t) => t.at <= now);
    timers = timers.filter((t) => t.at > now);
    for (const t of due) t.fn();
    await settle();
  };

  beforeEach(() => {
    now = Date.parse('2026-12-26T12:00:00.000Z');
    timers = [];
    screen = 'line one\nexport MY_KEY=hunter2-very-secret\nline three';
    sessions = new Set(['dev-ella']);
    stopAgent.mockReset().mockResolvedValue({ ok: true });
  });

  it('stops an agent with the dashboard stop', async () => {
    await expect(build().stop('dev-ella')).resolves.toEqual({ requested: true, delivered: true });
    expect(stopAgent).toHaveBeenCalledWith('dev-ella');
  });

  it('refuses to stop the orchestrator or an agent this computer does not have, and says why a stop failed', async () => {
    const a = build();
    await expect(a.stop('crewly-orc')).rejects.toMatchObject({ status: 403, code: 'not_allowed' });
    await expect(a.stop('nobody')).rejects.toMatchObject({ status: 404, code: 'no_agent', message: 'No agent named "nobody" on My Mac' });
    expect(stopAgent).not.toHaveBeenCalled();
    stopAgent.mockResolvedValue({ ok: false, error: 'Member is not running' });
    const err = await a.stop('dev-ella').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalCanvasActionError);
    expect(err).toMatchObject({ status: 502, code: 'stop_failed', message: 'Member is not running' });
  });

  it('opens a terminal, keeps the masked tail and answers unchanged for the same frame', async () => {
    const a = build();
    const opened = await a.terminalOpen('dev-ella');
    expect(opened).toEqual({ open: true, expiresAt: new Date(now + CANVAS_CONSTANTS.TERMINAL_LEASE_MS).toISOString(), delivered: true });
    expect(a.terminalIsOpen('dev-ella')).toBe(true);
    expect(a.terminalRead('dev-ella')).toEqual({ open: true, seq: 0, lines: [] });
    await run();
    const first = a.terminalRead('dev-ella');
    expect(first.seq).toBe(1);
    expect(first.lines?.[0]).toBe('line one');
    expect(first.lines?.join('\n')).not.toContain('hunter2-very-secret');
    expect(a.terminalRead('dev-ella', 1)).toEqual({ open: true, seq: 1, unchanged: true });

    // Nothing changed on screen: no new frame. Then it does.
    now += CANVAS_CONSTANTS.TERMINAL_FRAME_INTERVAL_MS;
    await run();
    expect(a.terminalRead('dev-ella').seq).toBe(1);
    screen = 'line one\nline two';
    now += CANVAS_CONSTANTS.TERMINAL_FRAME_INTERVAL_MS;
    await run();
    expect(a.terminalRead('dev-ella', 1)).toEqual({ open: true, seq: 2, lines: ['line one', 'line two'] });
  });

  it('closes on request and forgets the frames', async () => {
    const a = build();
    await a.terminalOpen('dev-ella');
    await run();
    expect(a.terminalClose('dev-ella')).toEqual({ open: false });
    await settle();
    expect(a.terminalIsOpen('dev-ella')).toBe(false);
    expect(a.terminalRead('dev-ella')).toEqual({ open: false, seq: 0, lines: [] });
    expect(timers).toHaveLength(0);
  });

  it('closes by itself when the viewer stops renewing, and stays open while it renews', async () => {
    const a = build();
    await a.terminalOpen('dev-ella');
    await run();
    now += 60_000;
    await a.terminalOpen('dev-ella');
    now += 90_000;
    expect(a.terminalIsOpen('dev-ella')).toBe(true);
    now += 40_000;
    expect(a.terminalIsOpen('dev-ella')).toBe(false);
    await run();
    expect(a.terminalRead('dev-ella')).toEqual({ open: false, seq: 0, lines: [] });
    expect(timers).toHaveLength(0);
  });

  it('says so when the agent has no terminal, when too many are open, and when the session ends', async () => {
    const a = build();
    await expect(a.terminalOpen('dev-off')).rejects.toMatchObject({ status: 409, code: 'no_session' });
    expect(a.terminalIsOpen('dev-off')).toBe(false);
    await expect(a.terminalOpen('nobody')).rejects.toMatchObject({ status: 404, code: 'no_agent' });

    for (let i = 0; i < CANVAS_CONSTANTS.TERMINAL_MAX_STREAMS; i += 1) {
      sessions.add(`dev-${i}`);
      await a.terminalOpen(`dev-${i}`);
    }
    await expect(a.terminalOpen('dev-ella')).rejects.toMatchObject({ status: 429, code: 'too_many_streams' });

    await run();
    sessions.delete('dev-0');
    now += CANVAS_CONSTANTS.TERMINAL_FRAME_INTERVAL_MS;
    await run();
    expect(a.terminalIsOpen('dev-0')).toBe(false);
    expect(a.terminalRead('dev-0')).toEqual({ open: false, seq: 0, lines: [] });
    a.stopAll();
    await settle();
    expect(timers).toHaveLength(0);
  });
});
