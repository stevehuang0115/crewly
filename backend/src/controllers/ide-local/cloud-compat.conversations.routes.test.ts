import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import express from 'express';
import request from 'supertest';
import { ChatV2Service } from '../../services/chat-v2/chat-v2.service.js';
import { openChatDatabase } from '../../services/chat-v2/sqlite/chat-db.js';
import { loadChatV2Config } from '../../services/chat-v2/config.js';
import type { ComponentLogger } from '../../services/core/logger.service.js';
import { ConversationsLocalService } from '../../services/ide-local/conversations-local.service.js';
import { WaitingLocalService } from '../../services/ide-local/waiting-local.service.js';
import type { TicketListItem } from '../../services/v3/ticket-intake.service.js';
import { conversationRoutes } from './cloud-compat.conversations.routes.js';

const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as ComponentLogger;
const C = '/cloud-compat/api/cloud/conversations';

describe('cloud-compat conversation routes', () => {
  let home: string;
  let service: ConversationsLocalService | null;
  let ready: ConversationsLocalService;
  let deliver: jest.Mock;
  let waiting: WaitingLocalService | null = null;
  let rows: TicketListItem[] = [];
  const review = { verify: jest.fn(), reject: jest.fn() };
  const app = express();
  app.use(express.json());
  const router = express.Router();
  conversationRoutes(() => service, () => waiting)(router, (req, res, next) => {
    if (req.headers.authorization === 'Bearer ok') next();
    else res.status(401).json({ success: false, code: 'unauthenticated' });
  });
  app.use('/cloud-compat', router);
  const get = (url: string) => request(app).get(`${C}${url}`).set('Authorization', 'Bearer ok');
  const post = (url: string, body: unknown) => request(app).post(`${C}${url}`).set('Authorization', 'Bearer ok').send(body as object);

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-conv-routes-'));
    const chat = new ChatV2Service({
      config: loadChatV2Config({}),
      db: openChatDatabase({ dbPath: ':memory:', inMemory: true, skipIntegrityCheck: true }),
    });
    deliver = jest.fn(async () => undefined);
    ready = new ConversationsLocalService({
      home,
      instanceId: 'inst',
      rows: chat.getCloudOutbox(),
      chat,
      roster: async () => ({ deviceName: 'My Mac', agents: [{ agentSession: 'dev-ella', displayName: 'Ella' }], awake: [] }),
      deliver,
      logger: quiet,
    });
    ready.start();
    service = ready;
    rows = [{ id: 'req-1', tkt: 'TKT-7', title: 'Ship it', column: 'to_review', assignee: 'dev-ella', submittedAt: '2026-12-26T10:00:00.000Z', updatedAt: '2026-12-26T10:00:00.000Z', autoAcceptAt: null, rejectCount: 0 } as unknown as TicketListItem];
    review.verify.mockReset().mockImplementation(async () => {
      rows = [];
      return { ok: true, ticket: {} };
    });
    review.reject.mockReset().mockResolvedValue({ ok: false, reason: 'open_work' });
    waiting = new WaitingLocalService({ instanceId: 'inst', deviceName: async () => 'My Mac', listWaiting: async () => rows, review: () => review as never, store: ready.store, logger: quiet });
  });
  afterEach(() => {
    ready.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('needs the token on every route', async () => {
    for (const url of ['/agents', '/agents/inst:dev-ella/timeline', '/channels/inst/c/messages', '/stream']) {
      expect((await request(app).get(`${C}${url}`)).status).toBe(401);
    }
    expect((await request(app).post(`${C}/agents/inst:dev-ella/messages`).send({ text: 'x', clientMessageId: 'c' })).status).toBe(401);
    expect((await request(app).post(`${C}/agents/inst:dev-ella/read`).send({ at: 1 })).status).toBe(401);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('says so while conversations are still starting', async () => {
    service = null;
    const res = await get('/agents');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'not_ready' });
  });

  it('sends a message, then lists the agent, its timeline and its channel', async () => {
    const sent = await post('/agents/inst%3Adev-ella/messages', { text: 'hello Ella', clientMessageId: 'c-1', source: 'cloud-talk', inputMode: 'text' });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ success: true, data: { status: 'sent', message: { text: 'hello Ella', clientMessageId: 'c-1', agentKey: 'inst:dev-ella', senderKind: 'owner' } } });
    const message = sent.body.data.message;

    const agents = await get('/agents');
    expect(agents.body.success).toBe(true);
    expect(agents.body.data).toHaveLength(1);
    expect(agents.body.data[0]).toMatchObject({ agentKey: 'inst:dev-ella', displayName: 'Ella', lastMessage: { textPreview: 'hello Ella', source: 'cloud-talk', senderKind: 'owner' } });

    const timeline = await get('/agents/inst%3Adev-ella/timeline?limit=10&sources=cloud-talk,nonsense');
    expect(timeline.body).toEqual({ success: true, data: { messages: [message], next: null } });
    expect((await get('/agents/inst%3Adev-ella/timeline?sources=slack')).body.data.messages).toEqual([]);

    const channel = await get(`/channels/inst/${message.channel.localId}/messages`);
    expect(channel.body.data.messages).toEqual([message]);
    await new Promise((r) => setImmediate(r));
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('refuses a bad send as the Cloud does', async () => {
    const bad = await post('/agents/inst%3Adev-ella/messages', { text: '', clientMessageId: 'c' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ success: false, error: 'text is required', code: 'invalid_request' });
    const nobody = await post('/agents/inst%3Anobody/messages', { text: 'hi', clientMessageId: 'c' });
    expect(nobody.status).toBe(404);
    expect(nobody.body).toMatchObject({ success: false, code: 'agent_not_found' });
  });

  it('marks a conversation read', async () => {
    const at = Date.now() - 1000;
    const res = await post('/agents/inst%3Adev-ella/read', { at });
    expect(res.body).toEqual({ success: true, data: { readAt: new Date(at).toISOString() } });
    const bad = await post('/agents/inst%3Adev-ella/read', { at: 'now' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ success: false, error: 'at (ms) is required', code: 'invalid_request' });
  });

  it('streams: where it is now, then what changed', async () => {
    const start = await get('/stream');
    expect(start.body).toEqual({ success: true, data: { events: [], cseq: expect.any(Number), more: false } });
    const cursor = start.body.data.cseq as number;
    const nothing = await get(`/stream?since=${cursor}`);
    expect(nothing.body.data).toEqual({ events: [], cseq: cursor, more: false });

    const held = get(`/stream?since=${cursor}&wait=5000`).then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    await post('/agents/inst%3Adev-ella/messages', { text: 'wake up', clientMessageId: 'c-2' });
    const woken = await held;
    expect(woken.body.data.events).toHaveLength(1);
    expect(woken.body.data.events[0]).toMatchObject({ type: 'message', clientMessageId: 'c-2', message: { text: 'wake up' } });
    expect(woken.body.data.cseq).toBe(woken.body.data.events[0].cseq);
  });

  it('lists what is waiting, sends back (refused) and accepts, with the outcome on the stream', async () => {
    expect((await request(app).get(`${C}/waiting`)).status).toBe(401);
    const list = await get('/waiting');
    expect(list.body.success).toBe(true);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ id: 'req-1', ticketId: 'req-1', tkt: 'TKT-7', title: 'Ship it', agentKey: 'inst:dev-ella', actionable: true, stale: false, action: null });
    const cursor = (await get('/stream')).body.data.cseq as number;

    const noReason = await post('/waiting/req-1/send-back', {});
    expect(noReason.status).toBe(400);
    expect(noReason.body).toEqual({ success: false, error: 'reason is required', code: 'invalid_request' });
    const back = await post('/waiting/req-1/send-back', { reason: 'not yet' });
    expect(back.status).toBe(202);
    expect(back.body.data.action).toMatchObject({ kind: 'send_back', state: 'failed', error: expect.stringContaining('still running on My Mac') });
    expect(back.body.data.item.action).toEqual(back.body.data.action);

    const accepted = await post('/waiting/req-1/accept', { clientActionId: 'a-1' });
    expect(accepted.status).toBe(202);
    expect(accepted.body.data.action).toMatchObject({ kind: 'accept', state: 'sent', clientActionId: 'a-1' });
    await new Promise((r) => setImmediate(r));
    const events = (await get(`/stream?since=${cursor}`)).body.data.events as Array<{ type: string; op: string; reason?: string }>;
    expect(events.map((e) => [e.type, e.op, e.reason])).toEqual([
      ['waiting', 'upsert', undefined],
      ['waiting', 'remove', 'resolved'],
    ]);
    const gone = await post('/waiting/req-1/accept', {});
    expect(gone.status).toBe(404);
    expect(gone.body).toMatchObject({ success: false, code: 'item_not_found' });
    waiting = null;
    expect((await get('/waiting')).status).toBe(503);
  });

  it('answers 429 when too many polls are held', async () => {
    const slots = [ready.store.acquire(), ready.store.acquire(), ready.store.acquire(), ready.store.acquire()];
    const res = await get(`/stream?since=${ready.store.head()}&wait=5000`);
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('2');
    expect(res.body).toMatchObject({ success: false, code: 'too_many_polls' });
    slots.forEach((release) => release?.());
    // Not held: no slot needed.
    expect((await get('/stream')).status).toBe(200);
  });
});
