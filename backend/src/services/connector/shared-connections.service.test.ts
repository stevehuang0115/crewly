import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { gzipSync } from 'zlib';
import { ConnectorAccessService } from './connector-access.service.js';
import { SharedConnectionsService, type SharedConnectionsDeps } from './shared-connections.service.js';

const logs: unknown[][] = [];
jest.mock('../core/logger.service.js', () => {
  const log = (...args: unknown[]): number => logs.push(args);
  return { LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: log, warn: log, debug: log, error: log }) }) } };
});

const zoho = { id: 'zoho', label: 'Zoho', provider: 'zoho', kind: 'remote', host: 'mcp.zoho.com', machines: { mode: 'all' }, roles: ['Developer'], settings: {}, signIn: { mode: 'oauth', status: 'ok' }, rev: 1, createdAt: '2026-12-24T00:00:00Z' };
interface Seen { method: string; url: string; headers: Record<string, string>; body: unknown }

describe('SharedConnectionsService', () => {
  let home: string;
  let access: ConnectorAccessService;
  let token: string | null;
  let now: number;
  let seen: Seen[];
  let answer: (r: Seen) => { status: number; body?: unknown };
  const make = (over: SharedConnectionsDeps = {}): SharedConnectionsService =>
    new SharedConnectionsService({
      crewlyHome: home,
      cloud: { getToken: () => token, getCloudUrl: () => 'https://cloud.test/' },
      instanceId: async () => 'mini',
      access: () => access,
      now: () => now,
      fetchImpl: async (url, init) => {
        const r: Seen = { method: init.method ?? '', url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined };
        seen.push(r);
        const a = answer(r);
        return { status: a.status, ok: a.status >= 200 && a.status < 300, json: async () => a.body ?? {} } as Response;
      },
      ...over,
    });

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-conn-'));
    access = new ConnectorAccessService(home);
    token = 'T';
    now = 1_000_000;
    seen = [];
    logs.length = 0;
    answer = () => ({ status: 200, body: { success: true, data: { version: 'v1', connections: [zoho, { id: 'Bad Id', label: 'x', kind: 'remote' }] } } });
  });
  afterEach(() => fs.rm(home, { recursive: true, force: true }));

  it('reads the list as this computer, writes who may use what, and keeps it for a start without Cloud', async () => {
    await make().sync();
    expect(seen[0]).toMatchObject({ method: 'GET', url: 'https://cloud.test/api/cloud/connections', headers: { Authorization: 'Bearer T', 'X-Device-Id': 'mini' } });
    expect(await access.isAllowed('mcp:zoho', 'developer')).toBe(true);
    expect(await access.isAllowed('mcp:zoho', 'sales')).toBe(false);
    answer = () => { throw new Error('offline'); };
    const later = make();
    await later.sync();
    expect((await later.list()).map((c) => c.id)).toEqual(['zoho']);
  });

  it('asks only for a newer list, and drops everything when it leaves the list or the owner signs out', async () => {
    const s = make();
    await s.sync();
    answer = () => ({ status: 304 });
    await s.sync();
    expect(seen[1].headers['If-None-Match']).toBe('"v1"');
    expect(await s.list()).toHaveLength(1);
    token = null;
    await s.sync();
    expect(await s.list()).toEqual([]);
    expect(await access.isAllowed('mcp:zoho', 'sales')).toBe(true);
  });

  it('a tool installed here keeps its rule when it is no longer shared', async () => {
    const tool = { ...zoho, id: 'footage', kind: 'local', host: '', hostInstanceId: 'mini', relay: true, roles: ['Editor'] };
    answer = () => ({ status: 200, body: { success: true, data: { version: 'v1', connections: [tool] } } });
    const s = make();
    await s.sync();
    answer = () => ({ status: 200, body: { success: true, data: { version: 'v2', connections: [] } } });
    await s.sync();
    expect(await s.list()).toEqual([]);
    expect(await access.isAllowed('mcp:footage', 'sales')).toBe(false);
  });

  it('a Cloud without shared connections means none, without noise', async () => {
    answer = () => ({ status: 404, body: { error: 'Not found' } });
    const s = make();
    await s.sync();
    expect(await s.list()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('holds a credential until shortly before it runs out, asks once for many callers, and never writes it down', async () => {
    const s = make();
    let n = 0;
    answer = () => ({ status: 200, body: { success: true, data: { url: 'https://mcp.zoho.com/SECRETKEY', headers: {}, bearer: `AT-${(n += 1)}`, expiresAt: now + 5 * 60_000, rev: 1 } } });
    const [a, b] = await Promise.all([s.credential('zoho'), s.credential('zoho')]);
    expect([a.bearer, b.bearer]).toEqual(['AT-1', 'AT-1']);
    now += 3 * 60_000;
    expect((await s.credential('zoho')).bearer).toBe('AT-1');
    now += 90_000;
    expect((await s.credential('zoho')).bearer).toBe('AT-2');
    expect((await s.credential('zoho', { force: true, role: 'developer' })).bearer).toBe('AT-3');
    expect(seen[2].body).toEqual({ force: true, role: 'developer' });
    const files = await fs.readdir(home);
    for (const f of files) expect(await fs.readFile(path.join(home, f), 'utf8')).not.toMatch(/AT-|SECRETKEY/);
    expect(JSON.stringify(logs)).not.toMatch(/AT-|SECRETKEY/);
  });

  it('uses what is in hand while Cloud is away, but not after a refusal', async () => {
    const s = make();
    answer = () => ({ status: 200, body: { success: true, data: { url: 'https://x.test', headers: {}, bearer: 'AT', expiresAt: now + 60 * 60_000 } } });
    await s.credential('zoho');
    now += 11 * 60_000;
    answer = () => ({ status: 503 });
    expect((await s.credential('zoho')).bearer).toBe('AT');
    answer = () => ({ status: 409, body: { success: false, code: 'needs_auth', error: 'Sign in', data: { url: 'https://x.test' } } });
    await expect(s.credential('zoho')).rejects.toMatchObject({ code: 'needs_auth', data: { url: 'https://x.test' } });
  });

  it('calls a tool on another computer and takes only the answer to its own call', async () => {
    const s = make();
    answer = () => ({ status: 202, body: { success: true, data: { accepted: true } } });
    const done = s.call('footage', { session: 'remy', role: 'editor' }, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }], false);
    await new Promise((r) => setTimeout(r, 10));
    const sent = seen[0].body as { callId: string };
    expect(seen[0].url).toMatch(/\/footage\/call$/);
    expect(s.onResult({ v: 1, callId: 'f'.repeat(32), status: 200, body: { forged: true } })).toBe(false);
    expect(s.onResult({ v: 1, callId: sent.callId, status: 200, gz: gzipSync(JSON.stringify({ id: 1, result: {} })).toString('base64') })).toBe(true);
    expect(await done).toEqual({ status: 200, body: { id: 1, result: {} } });
    expect(s.onResult({ v: 1, callId: sent.callId, status: 200 })).toBe(false);
  });

  it('says why a tool elsewhere could not be used', async () => {
    const s = make();
    answer = () => ({ status: 409, body: { success: false, code: 'host_offline', error: 'offline' } });
    await expect(s.call('footage', { session: 'a', role: 'r' }, [{}], false)).rejects.toMatchObject({ code: 'host_offline' });
  });
});
