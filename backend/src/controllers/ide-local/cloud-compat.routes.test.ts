import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { LocalSessionService } from '../../services/ide-local/local-session.service.js';
import { RelayLoopbackService } from '../../services/ide-local/relay-loopback.service.js';
import { UiPrefsStore } from '../../services/ide-local/ui-prefs.store.js';
import { MobileApiRelayService } from '../../services/cloud/mobile-api-relay.service.js';
import { createCloudCompatRouter, presentedToken, type CloudCompatDeps } from './cloud-compat.routes.js';

const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never;

describe('cloud-compat routes', () => {
  let home: string;
  let sessions: LocalSessionService;
  let relay: RelayLoopbackService;
  let owner: boolean;
  let token: string;
  let refreshToken: string;

  const ownerGate: RequestHandler = (_req, res, next) => {
    if (owner) next();
    else res.status(401).json({ success: false, error: 'owner_auth_required' });
  };
  const build = (extra: Partial<CloudCompatDeps> = {}) => {
    const app = express();
    app.use(express.json());
    app.use(
      '/cloud-compat',
      createCloudCompatRouter({
        sessions,
        relay,
        prefs: new UiPrefsStore(home),
        instance: async () => ({ instanceId: 'dev-1', deviceName: 'My Mac', relayQueueId: 'dev-1', live: true }),
        ownerGate: [ownerGate],
        ...extra,
      }),
    );
    return app;
  };
  const bearer = () => ({ Authorization: `Bearer ${token}` });

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-compat-'));
    sessions = new LocalSessionService({ home, identity: async () => ({ deviceId: 'dev-1', deviceName: 'My Mac' }), username: () => 'sam' });
    relay = new RelayLoopbackService({ machine: async () => ({ queueId: 'dev-1', deviceName: 'My Mac' }) });
    owner = true;
    ({ accessToken: token, refreshToken } = await sessions.mint());
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  describe('sign-in', () => {
    it('mints a session only for the owner', async () => {
      const ok = await request(build()).post('/cloud-compat/api/cloud/local-session').send({});
      expect(ok.status).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.body.user).toEqual({ id: 'local-dev-1', email: 'sam@My-Mac', displayName: 'sam', plan: 'local', createdAt: '', avatarVersion: null });
      expect(sessions.verify(ok.body.accessToken, 'access')?.sub).toBe('local-dev-1');
      expect(sessions.verify(ok.body.refreshToken, 'refresh')?.sub).toBe('local-dev-1');
      owner = false;
      const refused = await request(build()).post('/cloud-compat/api/cloud/local-session').send({});
      expect(refused.status).toBe(401);
      expect(refused.body.accessToken).toBeUndefined();
    });

    it('validates a token to the profile the IDE stores', async () => {
      const res = await request(build()).post('/cloud-compat/api/cloud/validate').set(bearer());
      expect(res.body).toEqual({ success: true, data: { id: 'local-dev-1', email: 'sam@My-Mac', displayName: 'sam', plan: 'local', createdAt: '', avatarVersion: null } });
    });

    it('refreshes, rotating when asked, and rejects a bad refresh token as the Cloud does', async () => {
      const res = await request(build()).post('/cloud-compat/api/cloud/refresh').send({ refreshToken, rotate: true });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, expiresIn: expect.any(Number) });
      expect(sessions.verify(res.body.accessToken, 'access')).not.toBeNull();
      expect(sessions.verify(res.body.refreshToken, 'refresh')).not.toBeNull();
      const plain = await request(build()).post('/cloud-compat/api/cloud/refresh').send({ refreshToken });
      expect(plain.body.refreshToken).toBeUndefined();
      const bad = await request(build()).post('/cloud-compat/api/cloud/refresh').send({ refreshToken: token });
      expect(bad.status).toBe(401);
      expect(bad.body.success).toBe(false);
      expect((await request(build()).post('/cloud-compat/api/cloud/refresh').send({})).status).toBe(400);
    });

    it('answers health without a token, and no avatar with one', async () => {
      const health = await request(build()).get('/cloud-compat/api/cloud/health');
      expect(health.body).toMatchObject({ status: 'ok' });
      const avatar = await request(build()).get('/cloud-compat/api/cloud/me/avatar').set(bearer());
      expect(avatar.status).toBe(404);
      expect(avatar.body.code).toBe('no_avatar');
    });

    it("serves the owner's kept picture, and 404 quietly when there is none or it cannot be read", async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
      const res = await request(build({ avatar: { read: () => ({ bytes, type: 'image/png', version: 'v7' }) } })).get('/cloud-compat/api/cloud/me/avatar?v=v7').set(bearer()).buffer(true).parse((r, cb) => { const parts: Buffer[] = []; r.on('data', (c: Buffer) => parts.push(c)); r.on('end', () => cb(null, Buffer.concat(parts))); });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(res.headers.etag).toBe('"v7"');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('no-store');
      expect((res.body as Buffer).equals(bytes)).toBe(true);
      expect((await request(build({ avatar: { read: () => ({ bytes, type: 'image/png', version: 'v7' }) } })).get('/cloud-compat/api/cloud/me/avatar')).status).toBe(401);
      expect((await request(build({ avatar: { read: () => null } })).get('/cloud-compat/api/cloud/me/avatar').set(bearer())).status).toBe(404);
      const broken = await request(build({ avatar: { read: () => { throw new Error('disk'); } } })).get('/cloud-compat/api/cloud/me/avatar').set(bearer());
      expect(broken.status).toBe(404);
    });
  });

  describe('token gate', () => {
    const gated: Array<['get' | 'post' | 'put', string]> = [
      ['post', '/api/cloud/validate'],
      ['get', '/api/cloud/me/avatar'],
      ['post', '/api/v1/relay/queue/register'],
      ['get', '/api/v1/relay/queue/poll?queueId=x'],
      ['post', '/api/v1/relay/queue/ack'],
      ['post', '/api/v1/relay/queue/send'],
      ['get', '/api/v1/relay/devices'],
      ['post', '/api/cloud/relay/owner-request'],
      ['get', '/api/cloud/slack/instances'],
      ['get', '/api/cloud/ui-prefs'],
      ['put', '/api/cloud/ui-prefs'],
    ];
    it.each(gated)('%s %s needs a valid access token', async (method, url) => {
      const app = build();
      const none = await request(app)[method](`/cloud-compat${url}`);
      expect(none.status).toBe(401);
      expect(none.body).toMatchObject({ success: false, code: 'unauthenticated' });
      expect((await request(app)[method](`/cloud-compat${url}`).set('Authorization', 'Bearer nope')).status).toBe(401);
      // A refresh token is not an access token.
      expect((await request(app)[method](`/cloud-compat${url}`).set('Authorization', `Bearer ${refreshToken}`)).status).toBe(401);
    });

    it('takes the token from the query on a read only', () => {
      expect(presentedToken({ method: 'GET', headers: {}, query: { token: 't' } })).toBe('t');
      expect(presentedToken({ method: 'POST', headers: {}, query: { token: 't' } })).toBeNull();
      expect(presentedToken({ method: 'POST', headers: { authorization: 'Bearer h' }, query: { token: 't' } })).toBe('h');
      expect(presentedToken({ method: 'GET', headers: { authorization: 'Basic x' }, query: {} })).toBeNull();
    });

    it('refuses a valid token presented by an agent process', async () => {
      const app = build({ peers: { classify: async () => ({ kind: 'agent', pid: 1, signal: 'ancestry', session: 'dev-agent' }) } });
      const res = await request(app).get('/cloud-compat/api/cloud/ui-prefs').set(bearer());
      expect(res.status).toBe(403);
      const browser = build({ peers: { classify: async () => ({ kind: 'not-agent', pid: 2 }) } });
      expect((await request(browser).get('/cloud-compat/api/cloud/ui-prefs').set(bearer())).status).toBe(200);
    });
  });

  describe('relay', () => {
    it('registers, pairs with this computer, and round-trips an api_request through the real handler', async () => {
      const fetchImpl = jest.fn(async () => ({ status: 200, json: async () => ({ success: true, data: [] }) }));
      new MobileApiRelayService({ cloudSync: relay as never, webPort: 1, fetchImpl: fetchImpl as never, logger: quiet }).start();
      const app = build();
      const reg = await request(app).post('/cloud-compat/api/v1/relay/queue/register').set(bearer()).send({ role: 'agent', pairingCode: 'abc123' });
      expect(reg.body).toMatchObject({ success: true, peerQueueId: 'dev-1', state: 'paired' });
      const queueId = reg.body.queueId as string;

      const devices = await request(app).get('/cloud-compat/api/v1/relay/devices').set(bearer());
      expect(devices.body.success).toBe(true);
      expect(devices.body.devices.filter((d: { role: string }) => d.role === 'orchestrator')).toHaveLength(1);

      const sent = await request(app)
        .post('/cloud-compat/api/cloud/relay/owner-request')
        .set(bearer())
        .send({ targetQueueId: 'dev-1', replyTo: queueId, type: 'api_request', payload: { id: 'r1', method: 'GET', path: '/teams' } });
      expect(sent.body).toEqual({ success: true, messageId: expect.any(String) });

      const poll = await request(app).get(`/cloud-compat/api/v1/relay/queue/poll?queueId=${queueId}&wait=2000`).set(bearer());
      expect(poll.body).toMatchObject({ success: true, peerQueueId: 'dev-1' });
      expect(poll.body.messages).toHaveLength(1);
      expect(Object.keys(poll.body.messages[0]).sort()).toEqual(['createdAt', 'id', 'payload']);
      expect(JSON.parse(poll.body.messages[0].payload)).toMatchObject({ type: 'api_response', data: { id: 'r1', status: 200, body: { success: true, data: [] } } });

      const ack = await request(app).post('/cloud-compat/api/v1/relay/queue/ack').set(bearer()).send({ queueId, messageIds: [poll.body.messages[0].id] });
      expect(ack.body).toEqual({ success: true, acknowledged: 1 });
      const empty = await request(app).get(`/cloud-compat/api/v1/relay/queue/poll?queueId=${queueId}`).set(bearer());
      expect(empty.body.messages).toEqual([]);

      // What a poll brought can be acknowledged on the next one: no call of its own.
      expect(empty.body.ackInPoll).toBe(true);
      await request(app)
        .post('/cloud-compat/api/cloud/relay/owner-request')
        .set(bearer())
        .send({ targetQueueId: 'dev-1', replyTo: queueId, type: 'api_request', payload: { id: 'r2', method: 'GET', path: '/teams' } });
      const second = await request(app).get(`/cloud-compat/api/v1/relay/queue/poll?queueId=${queueId}&wait=2000`).set(bearer());
      expect(second.body.messages).toHaveLength(1);
      const riding = await request(app).get(`/cloud-compat/api/v1/relay/queue/poll?queueId=${queueId}&ack=${second.body.messages[0].id},not-a-message`).set(bearer());
      expect(riding.body).toMatchObject({ success: true, messages: [], ackInPoll: true });
    });

    it('answers relay errors in the relay\'s shape', async () => {
      const app = build();
      const poll = await request(app).get('/cloud-compat/api/v1/relay/queue/poll?queueId=nobody').set(bearer());
      expect(poll.status).toBe(404);
      expect(poll.body).toEqual({ success: false, error: 'Queue not found' });
      const other = await request(app)
        .post('/cloud-compat/api/cloud/relay/owner-request')
        .set(bearer())
        .send({ targetQueueId: 'elsewhere', replyTo: 'q1', type: 'api_request', payload: { id: '1' } });
      expect(other.status).toBe(404);
      expect(other.body).toMatchObject({ success: false, code: 'machine_not_found' });
    });
  });

  it('lists this computer as the only instance', async () => {
    const res = await request(build()).get('/cloud-compat/api/cloud/slack/instances').set(bearer());
    expect(res.body).toEqual({ success: true, data: [{ instanceId: 'dev-1', deviceName: 'My Mac', relayQueueId: 'dev-1', live: true }] });
  });

  it('round-trips preferences with the Cloud\'s conflict answer', async () => {
    const app = build();
    expect((await request(app).get('/cloud-compat/api/cloud/ui-prefs').set(bearer())).body).toEqual({ success: true, data: { prefs: {}, version: 0, updatedAt: null } });
    const put = await request(app).put('/cloud-compat/api/cloud/ui-prefs').set(bearer()).send({ prefs: { 'menu.pins': ['home'] }, baseVersion: 0 });
    expect(put.body).toMatchObject({ success: true, data: { prefs: { 'menu.pins': ['home'] }, version: 1 } });
    expect((await request(app).get('/cloud-compat/api/cloud/ui-prefs').set(bearer())).body.data.version).toBe(1);
    const stale = await request(app).put('/cloud-compat/api/cloud/ui-prefs').set(bearer()).send({ prefs: {}, baseVersion: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ success: false, code: 'version_conflict', data: { version: 1, prefs: { 'menu.pins': ['home'] } } });
  });

  it('answers an unknown path with JSON, never a page', async () => {
    const res = await request(build()).get('/cloud-compat/api/cloud/nothing/here').set(bearer());
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toMatchObject({ success: false, code: 'not_available_locally' });
  });
});
