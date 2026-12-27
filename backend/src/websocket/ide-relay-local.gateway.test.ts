import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { IDE_LOCAL_CONSTANTS } from '../constants.js';
import { IdeRelayLocalGateway, judgeUpgrade, type LocalLiveMessage } from './ide-relay-local.gateway.js';

const PATH = `${IDE_LOCAL_CONSTANTS.PREFIX}${IDE_LOCAL_CONSTANTS.LIVE.PATH}`;

describe('judgeUpgrade', () => {
  it('takes the relay path from a page of this backend only', () => {
    expect(judgeUpgrade({ url: `${PATH}?rk=a`, headers: { host: 'localhost:8787', origin: 'http://localhost:8787' } })).toBe('take');
    expect(judgeUpgrade({ url: PATH, headers: { host: 'localhost:8787', origin: 'https://evil.example' } })).toBe('refuse');
    expect(judgeUpgrade({ url: PATH, headers: { host: 'localhost:8787', origin: 'null' } })).toBe('refuse');
    expect(judgeUpgrade({ url: PATH, headers: { host: 'localhost:8787' } })).toBe('take');
    expect(judgeUpgrade({ url: '/ws/chat', headers: { host: 'localhost:8787', origin: 'http://localhost:8787' } })).toBe('other');
    expect(judgeUpgrade({ url: `${PATH}/x`, headers: { host: 'localhost:8787' } })).toBe('other');
  });
});

describe('IdeRelayLocalGateway', () => {
  let server: Server;
  let gateway: IdeRelayLocalGateway;
  let port = 0;
  const seen: Array<{ viewerId: string; msg: LocalLiveMessage }> = [];
  const sockets: WebSocket[] = [];

  const open = (headers: Record<string, string> = {}): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${PATH}?rk=acct`, { headers });
      sockets.push(ws);
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  const next = (ws: WebSocket): Promise<Record<string, unknown>> =>
    new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(String(d)) as Record<string, unknown>)));
  const closed = (ws: WebSocket): Promise<number> => new Promise((resolve) => ws.once('close', (code) => resolve(code)));
  const live = (payload: Record<string, unknown>): string => JSON.stringify({ type: 'relay_peer', targetDeviceId: 'dev-1', payload: JSON.stringify({ ch: 'live', ...payload }) });

  beforeEach(async () => {
    seen.length = 0;
    server = createServer((_req, res) => { res.statusCode = 404; res.end(); });
    gateway = new IdeRelayLocalGateway({ deviceId: 'dev-1', verify: (t) => t === 'good', onLive: (viewerId, msg) => { seen.push({ viewerId, msg }); } });
    gateway.attach(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    IdeRelayLocalGateway.reset();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('is the gateway the backend reports while attached', () => {
    expect(IdeRelayLocalGateway.current()).toBe(gateway);
    expect(gateway.deviceId).toBe('dev-1');
    IdeRelayLocalGateway.reset();
    expect(IdeRelayLocalGateway.current()).toBeNull();
  });

  it('registers a viewer with a session token and carries live messages both ways', async () => {
    const ws = await open({ Origin: `http://127.0.0.1:${port}` });
    ws.send(JSON.stringify({ type: 'register', role: 'viewer', pairingCode: 'viewer', token: 'good' }));
    const registered = await next(ws);
    expect(registered.type).toBe('registered');
    ws.send(JSON.stringify({ type: 'heartbeat' }));
    ws.send(live({ op: 'hello', v: 1 }));
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toHaveLength(1);
    expect(seen[0].msg).toEqual({ ch: 'live', op: 'hello', v: 1 });
    const { viewerId } = seen[0];
    expect(gateway.has(viewerId)).toBe(true);
    const answer = next(ws);
    expect(gateway.send(viewerId, JSON.stringify({ ch: 'live', op: 'hello', v: 1 }))).toBe(true);
    expect(await answer).toEqual({ type: 'relay', payload: JSON.stringify({ ch: 'live', op: 'hello', v: 1 }) });
    ws.close();
    await closed(ws);
    await new Promise((r) => setTimeout(r, 20));
    expect(gateway.has(viewerId)).toBe(false);
    expect(gateway.send(viewerId, '{}')).toBe(false);
  });

  it('takes nothing before registering, and refuses a wrong token', async () => {
    const ws = await open();
    ws.send(live({ op: 'input', session: 's', input: { type: 'click' } }));
    const refused = await next(ws);
    expect(refused).toEqual({ type: 'error', code: 'UNAUTHORIZED' });
    expect(await closed(ws)).toBe(4401);
    const bad = await open();
    bad.send(JSON.stringify({ type: 'register', role: 'viewer', token: 'bad' }));
    expect(await closed(bad)).toBe(4401);
    expect(seen).toHaveLength(0);
  });

  it('ignores what is not a live message', async () => {
    const ws = await open();
    ws.send(JSON.stringify({ type: 'register', role: 'viewer', token: 'good' }));
    await next(ws);
    ws.send('not json');
    ws.send(JSON.stringify({ type: 'relay_peer', payload: 'not json' }));
    ws.send(JSON.stringify({ type: 'relay_peer', payload: JSON.stringify({ ch: 'other', op: 'x' }) }));
    ws.send(JSON.stringify({ type: 'relay', payload: JSON.stringify({ ch: 'live', op: 'x' }) }));
    ws.send(live({ op: 'ack', seq: 1 }));
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.map((s) => s.msg.op)).toEqual(['ack']);
  });

  it('refuses a socket from another site and leaves other paths alone', async () => {
    await expect(open({ Origin: 'https://evil.example' })).rejects.toThrow(/403/);
    // Another path's upgrade still reaches the server's other listeners (Socket.IO, the chat gateway).
    const others: string[] = [];
    server.on('upgrade', (req, socket) => { others.push(req.url ?? ''); socket.destroy(); });
    const other = new WebSocket(`ws://127.0.0.1:${port}/ws/other`);
    sockets.push(other);
    await new Promise<void>((resolve) => { other.once('error', () => resolve()); other.once('close', () => resolve()); });
    expect(others).toEqual(['/ws/other']);
  });
});
