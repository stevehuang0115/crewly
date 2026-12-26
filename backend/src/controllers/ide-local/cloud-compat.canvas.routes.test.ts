import express from 'express';
import request from 'supertest';
import type { BoardSnapshot } from '../../services/board/board.types.js';
import type { StepEvent } from '../../services/board/canvas/canvas.types.js';
import { LocalTalkError } from '../../services/ide-local/conversations-local.service.js';
import { LocalCanvasActionError } from '../../services/ide-local/canvas-local.actions.js';
import { canvasRoutes, type CanvasRouteDeps } from './cloud-compat.canvas.routes.js';

const snapshot = {
  v: 1,
  instanceId: 'inst',
  machineName: 'My Mac',
  crewlyVersion: '1.2.3',
  generatedAt: '2026-12-26T11:59:58.000Z',
  outcomes: { doneToday: [], doneTodaySummary: [], waitingOnOwner: [], stuck: [], spend: { todayUsd: 0, weekUsd: 0, todayTokens: 0, weekTokens: 0 } },
  teams: [{ teamId: 't1', name: 'Web', agents: [{ session: 'dev-ella', name: 'Ella', role: 'developer', state: 'working' }] }],
} as unknown as BoardSnapshot;
const steps: StepEvent[] = [
  { session: 'dev-ella', id: 'a', at: '2026-12-26T11:58:00.000Z', kind: 'read', label: 'Read', status: 'done' } as StepEvent,
  { session: 'dev-ella', id: 'b', at: '2026-12-26T11:59:00.000Z', kind: 'edit', label: 'Edit', status: 'running' } as StepEvent,
];

describe('cloud-compat canvas routes', () => {
  let up: boolean;
  let talking: boolean;
  const send = jest.fn();
  const timeline = jest.fn(() => [{ at: '2026-12-26T11:00:00.000Z', type: 'working' }]);
  let acting: boolean;
  const actions = {
    stop: jest.fn(),
    terminalOpen: jest.fn(),
    terminalClose: jest.fn(),
    terminalRead: jest.fn(),
    terminalIsOpen: jest.fn(() => false),
  };
  const deps: CanvasRouteDeps = {
    actions: () => (acting ? actions : null),
    board: () => (up ? { getSnapshot: async () => snapshot, timeline: timeline as never } : null),
    steps: (session) => (session === 'dev-ella' ? steps : []),
    conversations: () => (talking ? { send } : null),
    now: () => Date.parse('2026-12-26T12:00:00.000Z'),
  };
  const app = express();
  app.use(express.json());
  const router = express.Router();
  canvasRoutes(deps)(router, (req, res, next) => {
    if (req.headers.authorization === 'Bearer ok') next();
    else res.status(401).json({ success: false, code: 'unauthenticated' });
  });
  app.use('/cloud-compat', router);
  const get = (url: string) => request(app).get(`/cloud-compat${url}`).set('Authorization', 'Bearer ok');
  const post = (url: string, body?: unknown) => request(app).post(`/cloud-compat${url}`).set('Authorization', 'Bearer ok').send(body as object);

  beforeEach(() => {
    up = true;
    talking = true;
    acting = false;
    actions.stop.mockReset().mockResolvedValue({ requested: true, delivered: true });
    actions.terminalOpen.mockReset().mockResolvedValue({ open: true, expiresAt: '2026-12-26T12:02:00.000Z', delivered: true });
    actions.terminalClose.mockReset().mockReturnValue({ open: false });
    actions.terminalRead.mockReset().mockReturnValue({ open: true, seq: 3, lines: ['$ ls'] });
    send.mockReset().mockResolvedValue({ status: 'sent', message: {} });
    timeline.mockClear();
  });

  it('needs the token', async () => {
    expect((await request(app).get('/cloud-compat/api/cloud/canvas')).status).toBe(401);
    expect((await request(app).post('/cloud-compat/api/cloud/canvas/agents/inst/dev-ella/message').send({ text: 'x' })).status).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });

  it('serves the view with an ETag and answers 304 when nothing changed', async () => {
    const res = await get('/api/cloud/canvas');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.body.success).toBe(true);
    expect(res.body.data.machines).toEqual([{ instanceId: 'inst', machineName: 'My Mac', crewlyVersion: '1.2.3', supported: true, online: true, lastSeenAt: '2026-12-26T12:00:00.000Z' }]);
    expect(res.body.data.teams[0]).toMatchObject({ teamId: 't1', instanceId: 'inst', machineName: 'My Mac', offline: false });
    expect(res.body.data.teams[0].agents[0]).toMatchObject({
      session: 'dev-ella',
      steps,
      capabilities: { hasBrowser: false, hasTerminal: false, canMessage: true, canStop: false },
      terminalOpen: false,
    });
    const etag = res.headers['etag'] as string;
    expect(etag).toMatch(/^"[0-9a-f]{20}"$/);
    const again = await get('/api/cloud/canvas').set('If-None-Match', etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
  });

  it('serves the board: the same machines, teams and outcomes with the snapshot\'s own agent rows', async () => {
    const res = await get('/api/cloud/board');
    expect(res.status).toBe(200);
    expect(res.body.data.machines[0]).toMatchObject({ instanceId: 'inst', online: true, supported: true });
    expect(res.body.data.teams[0]).toMatchObject({ teamId: 't1', instanceId: 'inst', machineName: 'My Mac', offline: false });
    expect(res.body.data.teams[0].agents).toEqual([{ session: 'dev-ella', name: 'Ella', role: 'developer', state: 'working' }]);
    expect(res.body.data.outcomes.spend).toEqual({ todayUsd: 0, weekUsd: 0, todayTokens: 0, weekTokens: 0 });
    const again = await get('/api/cloud/board').set('If-None-Match', res.headers['etag'] as string);
    expect(again.status).toBe(304);
    up = false;
    expect((await get('/api/cloud/board')).status).toBe(503);
  });

  it('says so while the board is still starting', async () => {
    up = false;
    const res = await get('/api/cloud/canvas');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'not_ready' });
  });

  it('pages an agent\'s steps', async () => {
    expect((await get('/api/cloud/canvas/agents/inst/dev-ella/steps')).body).toEqual({ success: true, data: { steps, cursor: 'b' } });
    expect((await get('/api/cloud/canvas/agents/inst/dev-ella/steps?since=a')).body.data).toEqual({ steps: [steps[1]], cursor: 'b' });
    const other = await get('/api/cloud/canvas/agents/elsewhere/dev-ella/steps');
    expect(other.status).toBe(404);
    expect(other.body).toMatchObject({ success: false, code: 'machine_not_found' });
    expect((await get('/api/cloud/canvas/agents/inst/bad%20name/steps')).status).toBe(400);
  });

  it('sends a message to an agent the way the conversation view does', async () => {
    const res = await post('/api/cloud/canvas/agents/inst/crewly-orc@inst/message', { text: '  hello  ', clientMessageId: 'c-1' });
    expect(res.body).toEqual({ success: true, data: { status: 'sent', messageId: 'c-1' } });
    expect(send).toHaveBeenCalledWith('inst:crewly-orc', { text: 'hello', clientMessageId: 'c-1' });
    const made = await post('/api/cloud/canvas/agents/inst/dev-ella/message', { text: 'hi' });
    expect(made.body.data.messageId).toMatch(/^canvas-[0-9a-f-]{36}$/);
  });

  it('refuses a bad message, an unknown agent, and a send before conversations are up', async () => {
    expect((await post('/api/cloud/canvas/agents/inst/dev-ella/message', { text: ' ' })).body).toEqual({ success: false, code: 'invalid_request', error: 'text is required' });
    expect((await post('/api/cloud/canvas/agents/inst/dev-ella/message', { text: 'x'.repeat(4001) })).status).toBe(400);
    expect((await post('/api/cloud/canvas/agents/inst/dev-ella/message', { text: 'x', clientMessageId: 'bad id' })).status).toBe(400);
    send.mockRejectedValueOnce(new LocalTalkError(404, 'agent_not_found', 'No agent with that key on this account'));
    const nobody = await post('/api/cloud/canvas/agents/inst/nobody/message', { text: 'x' });
    expect(nobody.status).toBe(404);
    expect(nobody.body).toMatchObject({ success: false, code: 'agent_not_found' });
    talking = false;
    expect((await post('/api/cloud/canvas/agents/inst/dev-ella/message', { text: 'x' })).status).toBe(503);
    send.mockRejectedValueOnce(new Error('boom'));
    talking = true;
    const broken = await post('/api/cloud/canvas/agents/inst/dev-ella/message', { text: 'x' });
    expect(broken.status).toBe(500);
    expect(broken.headers['content-type']).toContain('application/json');
  });

  it('stops an agent and drives its terminal on this computer', async () => {
    acting = true;
    const base = '/api/cloud/canvas/agents/inst/dev-ella';
    expect((await post(`${base}/stop`)).body).toEqual({ success: true, data: { requested: true, delivered: true } });
    expect(actions.stop).toHaveBeenCalledWith('dev-ella');
    expect((await post(`${base}/terminal/open`)).body.data).toEqual({ open: true, expiresAt: '2026-12-26T12:02:00.000Z', delivered: true });
    const read = await get(`${base}/terminal?since=2`);
    expect(read.headers['cache-control']).toBe('no-store');
    expect(read.body.data).toEqual({ open: true, seq: 3, lines: ['$ ls'] });
    expect(actions.terminalRead).toHaveBeenCalledWith('dev-ella', 2);
    await get(`${base}/terminal?since=abc`);
    expect(actions.terminalRead).toHaveBeenLastCalledWith('dev-ella', undefined);
    expect((await post(`${base}/terminal/close`)).body.data).toEqual({ open: false });
    // The orchestrator is named per computer in the IDE.
    await post('/api/cloud/canvas/agents/inst/crewly-orc@inst/stop');
    expect(actions.stop).toHaveBeenLastCalledWith('crewly-orc');
  });

  it('answers a refusal of an action in the Cloud\'s shape, and refuses every action for another machine or without the token', async () => {
    acting = true;
    actions.stop.mockRejectedValue(new LocalCanvasActionError(403, 'not_allowed', 'The orchestrator is stopped on the machine itself'));
    const res = await post('/api/cloud/canvas/agents/inst/dev-ella/stop');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, code: 'not_allowed', error: 'The orchestrator is stopped on the machine itself' });
    expect((await post('/api/cloud/canvas/agents/other/dev-ella/terminal/open')).status).toBe(404);
    expect(actions.terminalOpen).not.toHaveBeenCalled();
    expect((await request(app).post('/cloud-compat/api/cloud/canvas/agents/inst/dev-ella/stop')).status).toBe(401);
    expect((await request(app).get('/cloud-compat/api/cloud/canvas/agents/inst/dev-ella/terminal')).status).toBe(401);
  });

  it('says a computer that does not run the actions cannot do them', async () => {
    for (const path of ['stop', 'terminal/open', 'terminal/close']) {
      const res = await post(`/api/cloud/canvas/agents/inst/dev-ella/${path}`);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('machine_unsupported');
    }
    expect((await get('/api/cloud/canvas/agents/inst/dev-ella/terminal')).status).toBe(409);
  });

  it('has no headless browser picture', async () => {
    const res = await get('/api/cloud/canvas/agents/inst/dev-ella/browser/frame');
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
  });

  it('reads an agent\'s activity timeline', async () => {
    const res = await get('/api/cloud/board/agents/inst/dev-ella/timeline?since=2026-12-26T00:00:00.000Z');
    expect(res.body).toEqual({ success: true, data: { events: [{ at: '2026-12-26T11:00:00.000Z', type: 'working' }] } });
    expect(timeline).toHaveBeenCalledWith('dev-ella', { since: Date.parse('2026-12-26T00:00:00.000Z') });
    expect((await get('/api/cloud/board/agents/inst/dev-ella/timeline?since=yesterday')).status).toBe(400);
  });
});
