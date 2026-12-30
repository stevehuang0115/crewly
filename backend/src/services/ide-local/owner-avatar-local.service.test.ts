import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { OwnerAvatarLocalService, type OwnerAvatarCloud } from './owner-avatar-local.service.js';

const A = IDE_LOCAL_CONSTANTS.AVATAR;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

describe('OwnerAvatarLocalService', () => {
  let home: string;
  let now: number;
  let cloud: OwnerAvatarCloud | null;
  let answer: (req: { url: string; headers: Record<string, string> }) => Response | Promise<Response>;
  let asked: Array<{ url: string; headers: Record<string, string> }>;

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const req = { url: String(url), headers: (init?.headers ?? {}) as Record<string, string> };
    asked.push(req);
    return answer(req);
  }) as typeof fetch;
  const service = (): OwnerAvatarLocalService => new OwnerAvatarLocalService({ home, cloud: () => cloud, fetchImpl, now: () => now });
  const image = (bytes: Buffer = PNG, headers: Record<string, string> = {}): Response =>
    new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'image/png', etag: '"v1"', ...headers } });
  /** Let a background ask finish. */
  const settle = async (s: OwnerAvatarLocalService): Promise<void> => {
    await (s as unknown as { inflight: Promise<unknown> | null }).inflight;
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-avatar-'));
    now = Date.parse('2026-12-26T12:00:00.000Z');
    cloud = { url: 'https://cloud.test/', token: 'tok', account: 'owner@example.test' };
    asked = [];
    answer = () => image();
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('answers at once with nothing, fetches in the background, then serves the kept picture', async () => {
    const s = service();
    let release: (r: Response) => void = () => undefined;
    answer = () => new Promise<Response>((resolve) => { release = resolve; });
    // The session answer is not held up by the network
    expect(s.version()).toBeNull();
    expect(s.read()).toBeNull();
    expect(asked).toHaveLength(1);
    expect(asked[0].url).toBe('https://cloud.test/api/cloud/me/avatar');
    expect(asked[0].headers.Authorization).toBe('Bearer tok');
    release(image());
    await settle(s);
    expect(s.version()).toBe('v1');
    expect(s.read()).toEqual({ bytes: PNG, type: 'image/png', version: 'v1' });
    expect(asked).toHaveLength(1);
  });

  it('serves a kept picture from disk without asking (cached hit, also after a restart)', async () => {
    expect(await service().refresh()).toBe('kept');
    const again = service();
    expect(again.version()).toBe('v1');
    expect(again.read()?.bytes.equals(PNG)).toBe(true);
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(fs.readFileSync(path.join(home, A.DIR, A.META_FILE), 'utf8'))).not.toContain('owner@example.test');
  });

  it('asks again only after a day, with the kept version, and keeps an unchanged picture', async () => {
    const s = service();
    await s.refresh();
    now += A.REFRESH_MS - 1;
    s.version();
    expect(asked).toHaveLength(1);
    now += 2;
    answer = () => new Response(null, { status: 304 });
    s.version();
    await settle(s);
    expect(asked).toHaveLength(2);
    expect(asked[1].headers['If-None-Match']).toBe('"v1"');
    expect(s.version()).toBe('v1');
    expect(asked).toHaveLength(2);
    // A new picture a day later replaces the kept one
    now += A.REFRESH_MS + 1;
    const other = Buffer.concat([PNG, Buffer.from([0])]);
    answer = () => image(other, { etag: 'W/"v2"' });
    s.version();
    await settle(s);
    expect(s.read()).toEqual({ bytes: other, type: 'image/png', version: 'v2' });
  });

  it('refuses what is not an image and keeps what it had', async () => {
    const s = service();
    await s.refresh();
    now += A.REFRESH_MS + 1;
    answer = () => new Response('<svg onload=alert(1)>', { status: 200, headers: { 'content-type': 'image/svg+xml' } });
    expect(await s.refresh()).toBe('refused');
    answer = () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } });
    now += A.RETRY_MS + 1;
    expect(await s.refresh()).toBe('refused');
    expect(s.read()?.version).toBe('v1');
    // Nothing kept before: still nothing
    fs.rmSync(path.join(home, A.DIR), { recursive: true, force: true });
    const fresh = service();
    expect(await fresh.refresh()).toBe('refused');
    expect(fresh.version()).toBeNull();
    expect(fs.existsSync(path.join(home, A.DIR, A.FILE))).toBe(false);
  });

  it('refuses a picture that is too large, declared or not', async () => {
    const big = Buffer.alloc(A.MAX_BYTES + 1, 1);
    const s = service();
    answer = () => image(big, { 'content-length': String(big.byteLength) });
    expect(await s.refresh()).toBe('refused');
    answer = () => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(big)); c.close(); } }), { status: 200, headers: { 'content-type': 'image/png' } });
    now += A.RETRY_MS + 1;
    expect(await s.refresh()).toBe('refused');
    answer = () => image(Buffer.alloc(0));
    now += A.RETRY_MS + 1;
    expect(await s.refresh()).toBe('refused');
    expect(s.read()).toBeNull();
    expect(fs.existsSync(path.join(home, A.DIR, A.FILE))).toBe(false);
  });

  it('offline: keeps what it had, and does not ask again for a few minutes', async () => {
    const s = service();
    await s.refresh();
    now += A.REFRESH_MS + 1;
    answer = () => { throw new TypeError('fetch failed'); };
    s.version();
    await settle(s);
    expect(asked).toHaveLength(2);
    expect(s.read()?.version).toBe('v1');
    s.version();
    s.read();
    expect(asked).toHaveLength(2);
    now += A.RETRY_MS + 1;
    answer = () => new Response('nope', { status: 503 });
    s.version();
    await settle(s);
    expect(asked).toHaveLength(3);
    expect(s.read()?.version).toBe('v1');
  });

  it('never asks and serves nothing when this computer is not signed in', () => {
    cloud = null;
    const s = service();
    expect(s.version()).toBeNull();
    expect(s.read()).toBeNull();
    expect(asked).toHaveLength(0);
  });

  it('remembers for a day that the account has no picture', async () => {
    const s = service();
    answer = () => new Response('{}', { status: 404 });
    expect(await s.refresh()).toBe('none');
    expect(s.version()).toBeNull();
    expect(s.read()).toBeNull();
    expect(asked).toHaveLength(1);
    // A picture that is taken away on the Cloud goes here too
    now += A.REFRESH_MS + 1;
    answer = () => image();
    await s.refresh();
    now += A.REFRESH_MS + 1;
    answer = () => new Response('{}', { status: 404 });
    await s.refresh();
    expect(s.read()).toBeNull();
    expect(fs.existsSync(path.join(home, A.DIR, A.FILE))).toBe(false);
  });

  it("never serves one account's picture to another, and asks for the new account at once", async () => {
    const s = service();
    await s.refresh();
    cloud = { url: 'https://cloud.test', token: 'tok2', account: 'other@example.test' };
    answer = () => new Response('{}', { status: 404 });
    expect(s.read()).toBeNull();
    expect(s.version()).toBeNull();
    await settle(s);
    expect(asked).toHaveLength(2);
    expect(asked[1].headers['If-None-Match']).toBeUndefined();
    expect(asked[1].headers.Authorization).toBe('Bearer tok2');
  });

  it('gives the version a safe name when the Cloud sends none', async () => {
    const s = service();
    answer = () => new Response(new Uint8Array(PNG), { status: 200, headers: { 'content-type': 'image/png; charset=binary', etag: '"../x y"' } });
    expect(await s.refresh()).toBe('kept');
    expect(s.version()).toMatch(/^[0-9a-f]{16}$/);
  });
});
