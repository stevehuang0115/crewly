import type { BoardAgent, BoardSnapshot } from '../board/board.types.js';
import type { StepEvent } from '../board/canvas/canvas.types.js';
import { toLocalBoardView, canvasEtag, stepsSince, toLocalCanvasAgent, toLocalCanvasView } from './canvas-local.view.js';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const step = (over: Partial<StepEvent> = {}): StepEvent => ({ session: 'dev-ella', id: 's1', at: '2026-12-26T11:59:00.000Z', kind: 'read', label: 'Read file', status: 'done', ...over }) as StepEvent;
const agent = (over: Partial<BoardAgent> = {}): BoardAgent => ({ session: 'dev-ella', name: 'Ella', role: 'developer', state: 'working', ...over }) as BoardAgent;
const snapshot = (over: Partial<BoardSnapshot> = {}): BoardSnapshot =>
  ({
    v: 1,
    instanceId: 'inst',
    machineName: 'My Mac',
    crewlyVersion: '1.2.3',
    generatedAt: '2026-12-26T11:59:58.000Z',
    outcomes: {
      doneToday: [{ title: 'Shipped', at: '2026-12-26T09:00:00.000Z' }],
      doneTodaySummary: ['Shipped the page'],
      waitingOnOwner: [{ title: 'Review', since: '2026-12-26T10:00:00.000Z' }],
      stuck: [],
      spend: { todayUsd: 1.5, weekUsd: 3, todayTokens: 10, weekTokens: 20 },
    },
    teams: [
      { teamId: 't2', name: 'Web', agents: [agent(), agent({ session: 'qa-sam', name: 'Sam', state: 'idle' })] },
      { teamId: 't1', name: 'Core', agents: [agent({ session: 'crewly-orc', name: 'Orc' })] },
    ],
    ...over,
  }) as unknown as BoardSnapshot;

describe('toLocalCanvasAgent', () => {
  it('adds steps and what the owner can do, with no terminal or stop when this computer cannot run them', () => {
    const a = toLocalCanvasAgent(agent({ capabilities: { hasBrowser: false, hasTerminal: true, canMessage: true, canStop: true } }), [step({ status: 'running' })]);
    expect(a.steps).toEqual([step({ status: 'running' })]);
    expect(a.capabilities).toEqual({ hasBrowser: false, hasTerminal: false, canMessage: true, canStop: false });
    expect(a.terminalOpen).toBe(false);
    expect(a).not.toHaveProperty('browser');
  });

  it('offers stop and the terminal when this computer runs them and the agent\'s row says so', () => {
    const actions = { terminalIsOpen: (session: string) => session === 'dev-ella' };
    const a = toLocalCanvasAgent(agent({ capabilities: { hasBrowser: false, hasTerminal: true, canMessage: true, canStop: true } }), [], actions);
    expect(a.capabilities).toEqual({ hasBrowser: false, hasTerminal: true, canMessage: true, canStop: true });
    expect(a.terminalOpen).toBe(true);
    const stopped = toLocalCanvasAgent(agent({ session: 'dev-sam', capabilities: { hasBrowser: false, hasTerminal: false, canMessage: true, canStop: false } }), [], actions);
    expect(stopped.capabilities).toMatchObject({ hasTerminal: false, canStop: false });
    expect(stopped.terminalOpen).toBe(false);
    // A row that does not say what the agent can do is not guessed at.
    expect(toLocalCanvasAgent(agent(), [], actions).capabilities).toMatchObject({ hasTerminal: false, canStop: false });
  });

  it('shows a running step as finished under an agent that is not working', () => {
    const a = toLocalCanvasAgent(agent({ state: 'idle' }), [step({ status: 'running' })]);
    expect(a.steps[0]!.status).toBe('done');
    expect(a.capabilities.canMessage).toBe(true);
  });

  it('names the browser and its page when the computer says the agent has one', () => {
    const a = toLocalCanvasAgent(
      agent({ capabilities: { hasBrowser: true, browserSessionId: 'b1', hasTerminal: true, canMessage: false, canStop: true } }),
      [step({ kind: 'browse', target: 'https://example.com' } as Partial<StepEvent>)],
    );
    expect(a.capabilities).toEqual({ hasBrowser: true, browserKind: 'chrome', browserSessionId: 'b1', hasTerminal: false, canMessage: false, canStop: false });
    expect(a.browser).toEqual({ kind: 'chrome', page: 'https://example.com', sessionId: 'b1' });
  });
});

describe('toLocalCanvasView', () => {
  it('shows this computer as the one online machine owning every team and outcome', () => {
    const view = toLocalCanvasView(snapshot(), (s) => (s === 'dev-ella' ? [step()] : []), NOW);
    expect(view.generatedAt).toBe('2026-12-26T12:00:00.000Z');
    expect(view.machines).toEqual([{ instanceId: 'inst', machineName: 'My Mac', crewlyVersion: '1.2.3', supported: true, online: true, lastSeenAt: '2026-12-26T12:00:00.000Z' }]);
    expect(view.teams.map((t) => t.name)).toEqual(['Core', 'Web']);
    expect(view.teams[1]).toMatchObject({ teamId: 't2', instanceId: 'inst', machineName: 'My Mac', offline: false });
    expect(view.teams[1]!.agents[0]).toMatchObject({ session: 'dev-ella', steps: [step()], terminalOpen: false });
    expect(view.teams[1]!.agents[1]!.steps).toEqual([]);
    expect(view.outcomes).toEqual({
      doneToday: [{ title: 'Shipped', at: '2026-12-26T09:00:00.000Z', instanceId: 'inst', machineName: 'My Mac', offline: false }],
      doneTodaySummary: ['Shipped the page'],
      waitingOnOwner: [{ title: 'Review', since: '2026-12-26T10:00:00.000Z', instanceId: 'inst', machineName: 'My Mac', offline: false }],
      stuck: [],
      spend: { todayUsd: 1.5, weekUsd: 3, todayTokens: 10, weekTokens: 20 },
    });
    expect(view).not.toHaveProperty('links');
  });

  it('names both ends of a line by computer and keeps only lines between shown agents', () => {
    const links = [
      { from: 'dev-ella', to: 'crewly-orc', kind: 'reports_to', active: true, since: '2026-12-26T08:00:00.000Z' },
      { from: 'qa-sam', to: 'dev-ella', kind: 'same_task', active: true, since: '2026-12-26T08:00:00.000Z' },
      { from: 'dev-ella', to: 'ghost', kind: 'messaging', active: true, since: '2026-12-26T08:00:00.000Z' },
      { from: 'dev-ella', to: 'dev-ella', kind: 'messaging', active: true, since: '2026-12-26T08:00:00.000Z' },
    ];
    const view = toLocalCanvasView(snapshot({ links } as unknown as Partial<BoardSnapshot>), () => [], NOW);
    expect(view.links).toEqual([
      { from: 'dev-ella@inst', to: 'crewly-orc@inst', kind: 'reports_to', active: true, since: '2026-12-26T08:00:00.000Z', seenAt: '2026-12-26T11:59:58.000Z' },
      { from: 'dev-ella@inst', to: 'qa-sam@inst', kind: 'same_task', active: true, since: '2026-12-26T08:00:00.000Z', seenAt: '2026-12-26T11:59:58.000Z' },
    ]);
  });
});

describe('canvasEtag', () => {
  it('does not change with the time of the read, and does with the content', () => {
    const a = toLocalCanvasView(snapshot(), () => [], NOW);
    const b = toLocalCanvasView(snapshot(), () => [], NOW + 60_000);
    const c = toLocalCanvasView(snapshot(), () => [step()], NOW);
    expect(canvasEtag(a)).toMatch(/^"[0-9a-f]{20}"$/);
    expect(canvasEtag(b)).toBe(canvasEtag(a));
    expect(canvasEtag(c)).not.toBe(canvasEtag(a));
  });
});

describe('stepsSince', () => {
  const all = [step({ id: 'a' }), step({ id: 'b' }), step({ id: 'c' })];
  it('returns everything without a cursor, and only newer steps with one', () => {
    expect(stepsSince(all)).toEqual({ steps: all, cursor: 'c' });
    expect(stepsSince(all, 'a')).toEqual({ steps: [all[1], all[2]], cursor: 'c' });
    expect(stepsSince(all, 'c')).toEqual({ steps: [], cursor: 'c' });
    expect(stepsSince(all, 'unknown')).toEqual({ steps: all, cursor: 'c' });
    expect(stepsSince([], 'x')).toEqual({ steps: [], cursor: 'x' });
    expect(stepsSince([])).toEqual({ steps: [], cursor: null });
  });
});

describe('toLocalBoardView', () => {
  it('keeps each agent as the snapshot has it', () => {
    const row = { session: 'dev-ella', name: 'Ella', role: 'developer', runtime: 'claude-code', state: 'idle' };
    const snapshot = {
      v: 1,
      instanceId: 'inst',
      machineName: 'My Mac',
      crewlyVersion: '1.2.3',
      generatedAt: '2026-12-26T11:59:58.000Z',
      outcomes: { doneToday: [], doneTodaySummary: [], waitingOnOwner: [], stuck: [], spend: { todayUsd: 0, weekUsd: 0, todayTokens: 0, weekTokens: 0 } },
      teams: [{ teamId: 't1', name: 'Web', agents: [row] }],
    } as never;
    const view = toLocalBoardView(snapshot, Date.parse('2026-12-26T12:00:00.000Z'));
    expect(view.machines).toHaveLength(1);
    expect(view.teams[0]).toMatchObject({ teamId: 't1', instanceId: 'inst', offline: false });
    expect(view.teams[0]!.agents).toEqual([row]);
  });
});
