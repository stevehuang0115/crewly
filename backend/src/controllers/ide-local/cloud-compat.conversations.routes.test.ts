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
import { conversationRoutes } from './cloud-compat.conversations.routes.js';

const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as ComponentLogger;
const C = '/cloud-compat/api/cloud/conversations';

describe('cloud-compat conversation routes', () => {
  let home: string;
  let service: ConversationsLocalService | null;
  let ready: ConversationsLocalService;
  let deliver: jest.Mock;
  const app = express();
  app.use(express.json());
  const router = express.Router();
  conversationRoutes(() => service)(router, (req, res, next) => {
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
