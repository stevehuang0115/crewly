/**
 * Tests for AppsService — publish create vs reuse vs adopt, deleted app
 * replaced, rollback, notify card, data pass-through and validation.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { AppsCloudError, type AppsCloudClient } from './apps-cloud.client.js';
import { AppsRegistryService } from './apps-registry.service.js';
import {
  AppsService,
  PUBLIC_PAUSED_MESSAGE,
  appCardText,
  blockedPublicNameWord,
  plainAppUrl,
  requireAppId,
  requireCollectionList,
  requireTtlDays,
  threadMentions,
  validatePublicRequest,
  parseOwnerSpec,
  isOwnerMember,
  type OwnerTargets,
} from './apps.service.js';

const ID = '28au74d9cj';
const ID2 = 'xyzabcdefg';
const FILES = [{ path: 'index.html', contentBase64: Buffer.from('<h1>x</h1>').toString('base64') }];

let home: string;
let registry: AppsRegistryService;
let request: jest.Mock;
let cards: { ownerDm: jest.Mock; postToOwnerDm: jest.Mock; postReply: jest.Mock };
let sameTeam: jest.Mock;
let service: AppsService;

const appView = (appId: string, name = 'Groceries', currentVersion = 1) => ({
  appId,
  name,
  slug: null,
  url: `https://apps.crewlyai.com/${appId}`,
  currentVersion,
  latestVersion: currentVersion,
});

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'apps-svc-'));
  registry = new AppsRegistryService(home);
  request = jest.fn(async (method: string, p: string, opts?: { body?: { name?: string; version?: number } }) => {
    if (method === 'POST' && p === '/apps') return appView(ID, opts?.body?.name);
    if (method === 'GET' && /^\/apps\/[a-z0-9]{10}$/.test(p)) return appView(p.slice(6));
    if (method === 'PATCH') return appView(p.slice(6), opts?.body?.name);
    if (method === 'POST' && p.endsWith('/versions')) return { version: 3, entry: 'index.html', files: 1, totalBytes: 10, note: null, createdAt: 't', current: true };
    if (method === 'POST' && p.endsWith('/rollback')) return appView(p.split('/')[2], 'Groceries', opts?.body?.version);
    return { ok: true, method, p, opts };
  });
  // Default: no owner DM, so cards carry the plain URL (the P2 behaviour).
  cards = { ownerDm: jest.fn().mockResolvedValue(null), postToOwnerDm: jest.fn().mockResolvedValue({ ok: true }), postReply: jest.fn().mockResolvedValue({ ok: true }) };
  sameTeam = jest.fn(async (a: string, b: string) => [a, b].every((x) => x.startsWith('team-a-')));
  service = new AppsService({ client: { request } as unknown as AppsCloudClient, registry, cards, sameTeam });
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

describe('AppsService thumbnails', () => {
  it('schedules a thumbnail after a publish and after a rollback, and a failing scheduler never fails the publish', async () => {
    const schedule = jest.fn();
    const svc = new AppsService({ client: { request } as unknown as AppsCloudClient, registry, cards, thumbnails: { schedule } });
    await svc.publish({ files: FILES, name: 'Groceries', source: '/w/g' }, { agentSession: 'dev-ella' });
    expect(schedule).toHaveBeenCalledWith(ID, 'dev-ella');
    await svc.rollback(ID, 1, {});
    expect(schedule).toHaveBeenLastCalledWith(ID, undefined);
    schedule.mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(svc.publish({ files: FILES, source: '/w/g' }, { agentSession: 'dev-ella' })).resolves.toMatchObject({ appId: ID });
  });
});

describe('AppsService.publish', () => {
  it('creates an app the first time and records it for the agent, cursor at 0', async () => {
    const out = await service.publish({ files: FILES, name: 'Groceries', source: '/w/groceries', note: 'first' }, { agentSession: 'dev-ella' });

    expect(out).toEqual({ appId: ID, name: 'Groceries', url: `https://apps.crewlyai.com/${ID}`, version: 3, created: true, notified: false });
    expect(request).toHaveBeenCalledWith('POST', '/apps', { body: { name: 'Groceries' }, agent: 'dev-ella' });
    expect(request).toHaveBeenCalledWith('POST', `/apps/${ID}/versions`, { body: { files: FILES, note: 'first' }, agent: 'dev-ella' });
    expect(await registry.get(ID)).toMatchObject({ agentSession: 'dev-ella', source: '/w/groceries', currentVersion: 3, cursor: 0 });
  });

  it('names a new app after the source when no name is given', async () => {
    await service.publish({ files: FILES, source: '/w/timer.html' }, { agentSession: 'dev-ella' });
    expect(request).toHaveBeenCalledWith('POST', '/apps', { body: { name: 'timer' }, agent: 'dev-ella' });
  });

  it('republishes the same source to the same app without creating one', async () => {
    await registry.upsert(ID, { name: 'Groceries', agentSession: 'dev-ella', source: '/w/groceries', cursor: 12 });

    const out = await service.publish({ files: FILES, source: '/w/groceries' }, { agentSession: 'dev-ella' });

    expect(out.created).toBe(false);
    expect(out.appId).toBe(ID);
    expect(request.mock.calls.filter(([m, p]) => m === 'POST' && p === '/apps')).toHaveLength(0);
    expect((await registry.get(ID))?.cursor).toBe(12);
  });

  it("does not reuse another agent's app by name", async () => {
    await registry.upsert(ID2, { name: 'Groceries', agentSession: 'dev-bob', source: '/w/bob' });
    const out = await service.publish({ files: FILES, name: 'Groceries' }, { agentSession: 'dev-ella' });
    expect(out.created).toBe(true);
  });

  it('renames an existing app when a different name is given', async () => {
    await registry.upsert(ID, { name: 'Groceries', agentSession: 'dev-ella', source: '/w/g' });
    const out = await service.publish({ files: FILES, source: '/w/g', name: 'Weekly shop' }, { agentSession: 'dev-ella' });
    expect(request).toHaveBeenCalledWith('PATCH', `/apps/${ID}`, { body: { name: 'Weekly shop' }, agent: 'dev-ella' });
    expect(out.name).toBe('Weekly shop');
  });

  it('lets the owner adopt an app made elsewhere; the poller starts from the head', async () => {
    const out = await service.publish({ files: FILES, appId: ID2 }, {});
    expect(out).toMatchObject({ appId: ID2, created: false });
    expect(await registry.get(ID2)).toMatchObject({ agentSession: null, cursor: null });
  });

  it("refuses an agent publishing to an app it did not publish (unknown or another agent's)", async () => {
    await expect(service.publish({ files: FILES, appId: ID2 }, { agentSession: 'dev-ella' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    await registry.upsert(ID2, { name: 'Bob', agentSession: 'dev-bob' });
    await expect(service.publish({ files: FILES, appId: ID2 }, { agentSession: 'dev-ella' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    // Only the owner lookup for the unknown app (a team moved here would be named there); nothing published.
    expect(request.mock.calls.map((c) => `${c[0]} ${c[1]}`)).toEqual([`GET /apps/${ID2}/owner`]);
  });

  it('lets the publisher republish by explicit id', async () => {
    await registry.upsert(ID2, { name: 'G', agentSession: 'dev-ella' });
    await expect(service.publish({ files: FILES, appId: ID2 }, { agentSession: 'dev-ella' })).resolves.toMatchObject({ appId: ID2 });
  });

  it('publishes a new app when the recorded one was deleted in Cloud', async () => {
    await registry.upsert(ID2, { name: 'Old', agentSession: 'dev-ella', source: '/w/g' });
    request.mockImplementationOnce(async () => {
      throw new AppsCloudError(404, 'not_found', 'App not found.');
    });
    const out = await service.publish({ files: FILES, source: '/w/g', name: 'Old' }, { agentSession: 'dev-ella' });
    expect(out).toMatchObject({ appId: ID, created: true });
    expect((await registry.get(ID2))?.deleted).toBe(true);
  });

  it('an owner publish keeps the recorded agent', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    await service.publish({ files: FILES, appId: ID }, {});
    expect((await registry.get(ID))?.agentSession).toBe('dev-ella');
    expect(request).toHaveBeenCalledWith('POST', `/apps/${ID}/versions`, expect.objectContaining({ agent: undefined }));
  });

  it('without an owner DM, posts the plain Open-app card where the agent talks with the owner', async () => {
    const out = await service.publish({ files: FILES, name: 'Groceries', notify: true }, { agentSession: 'dev-ella' });
    expect(cards.postReply).toHaveBeenCalledWith('dev-ella', `📱 Groceries · [Open app](https://apps.crewlyai.com/${ID})`);
    expect(cards.postToOwnerDm).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([, p]) => String(p).includes('open-links'))).toBe(false);
    expect(out).toMatchObject({ notified: true, card: 'plain', cardPlace: 'conversation', linkError: expect.stringMatching(/No DM with the owner/) });
  });

  it('reports a card that could not be delivered without failing the publish', async () => {
    cards.postReply.mockResolvedValueOnce({ ok: false, error: 'no conversation' });
    const out = await service.publish({ files: FILES, name: 'G', notify: true }, { agentSession: 'dev-ella' });
    expect(out).toMatchObject({ notified: false, notifyError: 'no conversation', version: 3 });

    cards.postReply.mockRejectedValueOnce(new Error('slack down'));
    const out2 = await service.publish({ files: FILES, name: 'G', notify: true }, { agentSession: 'dev-ella' });
    expect(out2).toMatchObject({ notified: false, notifyError: 'slack down' });

    // An owner publish of an app no agent published: nobody to post as.
    const owner = await service.publish({ files: FILES, appId: ID2, notify: true }, {});
    expect(owner.notified).toBe(false);
    expect(owner.notifyError).toMatch(/Only an agent/);
  });

  it.each([
    [{ files: FILES, publicRequest: { publicRead: ['bad/name'] } }, /not a collection name/],
    [{ files: FILES, publicRequest: {} }, /at least one collection/],
    [{ files: [] }, /non-empty array/],
    [{ files: [{ path: '../x', contentBase64: '' }] }, /relative path/],
    [{ files: [{ path: '/etc/passwd', contentBase64: '' }] }, /relative path/],
    [{ files: [{ path: 'a.html' }] }, /contentBase64/],
    [{ files: FILES, appId: 'NOT-AN-ID' }, /10-character/],
    [{ files: FILES, name: 'x'.repeat(81) }, /80 characters/],
  ])('rejects a bad request %#', async (input, msg) => {
    await expect(service.publish(input, { agentSession: 'dev-ella' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(msg) });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('AppsService other operations', () => {
  it('rolls back and records the current version', async () => {
    await registry.upsert(ID, { name: 'G', currentVersion: 3, agentSession: 'dev-ella' });
    const app = await service.rollback(ID, '2', { agentSession: 'dev-ella' });
    expect(request).toHaveBeenCalledWith('POST', `/apps/${ID}/rollback`, { body: { version: 2 }, agent: 'dev-ella' });
    expect(app.currentVersion).toBe(2);
    expect((await registry.get(ID))?.currentVersion).toBe(2);
    await expect(service.rollback(ID, 0, {})).rejects.toMatchObject({ status: 400 });
    await expect(service.rollback(ID, 1, { agentSession: 'dev-bob' })).rejects.toMatchObject({ code: 'not_your_app' });
    await expect(service.versions(ID, { agentSession: 'dev-bob' })).rejects.toMatchObject({ code: 'not_your_app' });
    await expect(service.rollback(ID, 1, {})).resolves.toBeTruthy();
  });

  it('data: publisher and its team yes, other agents no, owner always', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'team-a-ella' });
    await expect(service.getDoc(ID, 'items', 'x', { agentSession: 'team-a-ella' })).resolves.toBeTruthy();
    await expect(service.getDoc(ID, 'items', 'x', { agentSession: 'team-a-bob' })).resolves.toBeTruthy();
    await expect(service.setDoc(ID, 'items', 'x', {}, { agentSession: 'team-b-eve' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    await expect(service.getDoc(ID, 'items', 'x', {})).resolves.toBeTruthy();
    await expect(service.getDoc(ID2, 'items', 'x', { agentSession: 'team-a-ella' })).rejects.toMatchObject({ code: 'not_your_app' });
    // A teammate may also manage the app (owner 2026-10-05).
    await expect(service.versions(ID, { agentSession: 'team-a-bob' })).resolves.toBeTruthy();
    await expect(service.versions(ID2, { agentSession: 'team-a-ella' })).rejects.toMatchObject({ code: 'not_your_app' });
  });

  it("lists the caller's own apps (owner: all) without poller state", async () => {
    await registry.upsert(ID, { name: 'G', cursor: 9, agentSession: 'dev-ella' });
    await registry.upsert(ID2, { name: 'B', agentSession: 'dev-bob' });
    const all = await service.list();
    expect(all.map((a) => a.appId).sort()).toEqual([ID, ID2].sort());
    expect(all[0]).not.toHaveProperty('cursor');
    expect((await service.list({ agentSession: 'dev-ella' })).map((a) => a.appId)).toEqual([ID]);
  });

  it('passes data calls through with the agent attribution', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    const who = { agentSession: 'dev-ella' };
    await service.listDocs(ID, 'items', { limit: '50', after: 'abc' }, who);
    expect(request).toHaveBeenLastCalledWith('GET', `/apps/${ID}/data/items`, { query: { limit: 50, after: 'abc' }, agent: 'dev-ella' });
    await service.getDoc(ID, 'items', 'a:b', who);
    expect(request).toHaveBeenLastCalledWith('GET', `/apps/${ID}/data/items/a%3Ab`, { agent: 'dev-ella' });
    await service.setDoc(ID, 'items', 'milk', { done: true }, who);
    expect(request).toHaveBeenLastCalledWith('PUT', `/apps/${ID}/data/items/milk`, { body: { data: { done: true } }, agent: 'dev-ella' });
    await service.updateDoc(ID, 'items', 'milk', { done: false }, 4, who);
    expect(request).toHaveBeenLastCalledWith('PATCH', `/apps/${ID}/data/items/milk`, { body: { data: { done: false }, ifRev: 4 }, agent: 'dev-ella' });
    await service.updateDoc(ID, 'items', 'milk', { done: false }, undefined, who);
    expect(request).toHaveBeenLastCalledWith('PATCH', `/apps/${ID}/data/items/milk`, { body: { data: { done: false } }, agent: 'dev-ella' });
    await service.addDoc(ID, 'items', { name: 'eggs' }, who);
    expect(request).toHaveBeenLastCalledWith('POST', `/apps/${ID}/data/items`, { body: { data: { name: 'eggs' } }, agent: 'dev-ella' });
    await service.deleteDoc(ID, 'items', 'milk', who);
    expect(request).toHaveBeenLastCalledWith('DELETE', `/apps/${ID}/data/items/milk`, { agent: 'dev-ella' });
    await service.versions(ID, who);
    expect(request).toHaveBeenLastCalledWith('GET', `/apps/${ID}/versions`, { agent: 'dev-ella' });
  });

  it('validates ids, collections and data before calling Cloud', async () => {
    await expect(service.getDoc(ID, 'bad/coll', 'x', {})).rejects.toThrow(/collection/);
    await expect(service.getDoc(ID, 'items', 'bad id', {})).rejects.toThrow(/docId/);
    await expect(service.getDoc(ID, 'items', '..', {})).rejects.toThrow(/docId/);
    await expect(service.deleteDoc(ID, 'items', '.', {})).rejects.toThrow(/docId/);
    await expect(service.listDocs(ID, '..', {}, {})).rejects.toThrow(/collection/);
    await expect(service.listDocs(ID, '.', {}, {})).rejects.toThrow(/collection/);
    await expect(service.setDoc(ID, 'items', 'x', [1], {})).rejects.toThrow(/JSON object/);
    await expect(service.updateDoc(ID, 'items', 'x', {}, 'abc', {})).rejects.toThrow(/ifRev/);
    await expect(service.listDocs(ID, 'items', { limit: 9999 }, {})).rejects.toThrow(/limit/);
    await expect(service.addDoc('nope', 'items', {}, {})).rejects.toThrow(/appId/);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('helpers', () => {
  it('appCardText cleans the name of link syntax', () => {
    expect(appCardText('My [app](evil)\n', plainAppUrl(ID))).toBe(`📱 My app evil · [Open app](https://apps.crewlyai.com/${ID})`);
    expect(appCardText('', plainAppUrl(ID))).toBe(`📱 App · [Open app](https://apps.crewlyai.com/${ID})`);
  });

  it('requireAppId accepts only P1-shaped ids', () => {
    expect(requireAppId(ID)).toBe(ID);
    expect(() => requireAppId('28au74d9c1')).toThrow();
    expect(() => requireAppId(undefined)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// P3 (specs/2026-10-04-crewly-apps-p3.md)
// ---------------------------------------------------------------------------

const TOKEN = 'tok_SECRET_abc123';
const signed = (appId = ID) => `https://apps.crewlyai.com/${appId}?k=${TOKEN}`;

describe('P3: signed open-link card', () => {
  beforeEach(() => {
    cards.ownerDm.mockResolvedValue('dm-ella');
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) => {
      if (method === 'POST' && /\/open-links$/.test(p)) return { linkId: 'lnk_1', url: signed(p.split('/')[2]), expiresAt: '2026-10-11T00:00:00.000Z' };
      if (method === 'DELETE' && /\/open-links/.test(p)) return { revoked: true };
      return base(method, p, opts);
    });
  });

  it('mints a fresh link and posts the signed card to the owner DM only; the result never carries the token', async () => {
    const out = await service.publish({ files: FILES, name: 'Groceries', notify: true }, { agentSession: 'dev-ella' });

    expect(request).toHaveBeenCalledWith('POST', `/apps/${ID}/open-links`, { body: {}, agent: 'dev-ella' });
    expect(cards.postToOwnerDm).toHaveBeenCalledWith('dev-ella', 'dm-ella', `📱 Groceries · [Open app](${signed()})`);
    expect(cards.postReply).not.toHaveBeenCalled();
    expect(out).toEqual({
      appId: ID,
      name: 'Groceries',
      url: `https://apps.crewlyai.com/${ID}`,
      version: 3,
      created: true,
      notified: true,
      card: 'signed',
      cardPlace: 'owner-dm',
      linkId: 'lnk_1',
      linkExpiresAt: '2026-10-11T00:00:00.000Z',
    });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it('falls back to the plain card when minting fails (old Cloud, error)', async () => {
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) => {
      if (/\/open-links$/.test(p)) throw new AppsCloudError(404, 'http_404', 'Crewly Apps request failed (404).');
      return base(method, p, opts);
    });
    const out = await service.publish({ files: FILES, name: 'G', notify: true }, { agentSession: 'dev-ella' });
    expect(cards.postToOwnerDm).not.toHaveBeenCalled();
    expect(cards.postReply).toHaveBeenCalledWith('dev-ella', `📱 G · [Open app](https://apps.crewlyai.com/${ID})`);
    expect(out).toMatchObject({ notified: true, card: 'plain', linkError: expect.stringMatching(/Could not mint a signed link/) });
  });

  it.each([
    [{ linkId: 'l1', url: 'https://evil.example/28au74d9cj?k=x' }],
    [{ linkId: 'l1', url: 'https://apps.crewlyai.com/xyzabcdefg?k=x' }],
    [{ linkId: 'l1', url: 'https://apps.crewlyai.com/28au74d9cj' }],
    [{ linkId: 'l 1', url: signed() }],
    [null],
  ])('treats an unusable minted link as a failed mint %#', async (minted) => {
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) => (/\/open-links$/.test(p) && method === 'POST' ? minted : base(method, p, opts)));
    const out = await service.publish({ files: FILES, name: 'G', notify: true }, { agentSession: 'dev-ella' });
    expect(cards.postToOwnerDm).not.toHaveBeenCalled();
    expect(out).toMatchObject({ card: 'plain', linkError: expect.stringMatching(/usable open-link/) });
  });

  it('revokes the minted link when the DM does not take the card, then posts the plain card', async () => {
    cards.postToOwnerDm.mockResolvedValueOnce({ ok: false, error: 'dm gone' });
    const out = await service.publish({ files: FILES, name: 'G', notify: true }, { agentSession: 'dev-ella' });
    expect(request).toHaveBeenCalledWith('DELETE', `/apps/${ID}/open-links/lnk_1`, { agent: 'dev-ella' });
    expect(cards.postReply).toHaveBeenCalled();
    expect(out).toMatchObject({ notified: true, card: 'plain', linkError: expect.stringMatching(/dm gone/) });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it('share: mints and posts without publishing; agent only for its own apps, owner for any (as the recorded agent)', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    const out = await service.share(ID, { ttlDays: '14' }, { agentSession: 'dev-ella' });
    expect(request).toHaveBeenCalledWith('POST', `/apps/${ID}/open-links`, { body: { ttlDays: 14 }, agent: 'dev-ella' });
    expect(request.mock.calls.some(([m, p]) => m === 'POST' && String(p).endsWith('/versions'))).toBe(false);
    expect(out).toMatchObject({ appId: ID, url: `https://apps.crewlyai.com/${ID}`, notified: true, card: 'signed', visibility: 'private', publicRequestPending: false });
    expect(JSON.stringify(out)).not.toContain(TOKEN);

    await expect(service.share(ID, {}, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    await expect(service.share(ID, { ttlDays: 31 }, { agentSession: 'dev-ella' })).rejects.toMatchObject({ status: 400 });
    await expect(service.share(ID, { ttlDays: 0 }, {})).rejects.toMatchObject({ status: 400 });

    cards.postToOwnerDm.mockClear();
    await service.share(ID, {}, {});
    expect(cards.ownerDm).toHaveBeenLastCalledWith('dev-ella');
    expect(cards.postToOwnerDm).toHaveBeenCalledWith('dev-ella', 'dm-ella', expect.any(String));
  });

  it('share: the card tells the owner about a pending public request', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) =>
      method === 'GET' && p === `/apps/${ID}`
        ? { ...appView(ID), visibility: 'private', publicRequest: { publicRead: ['items'], publicSubmit: ['votes'], note: 'n', requestedBy: 'dev-ella', requestedAt: 't' } }
        : base(method, p, opts),
    );
    const out = await service.share(ID, {}, { agentSession: 'dev-ella' });
    expect(out.publicRequestPending).toBe(true);
    const text = cards.postToOwnerDm.mock.calls[0][2] as string;
    expect(text).toContain('Waiting for you: a request to make this app public');
    expect(text).toContain('read items; submit to votes');
    expect(text).toContain('Open the app to approve or decline it.');
  });

  it('links / revoke: pass through, never a token, ownership enforced', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) => {
      if (method === 'GET' && p.endsWith('/open-links')) {
        return [{ linkId: 'lnk_1', createdAt: 'c', expiresAt: 'e', revokedAt: null, lastUsedAt: null, uses: 2, active: true, createdBy: { kind: 'agent', id: 'dev-ella' }, url: signed(), token: TOKEN }];
      }
      if (method === 'DELETE' && p.endsWith('/open-links')) return { revoked: 3 };
      return base(method, p, opts);
    });
    const who = { agentSession: 'dev-ella' };
    const links = await service.links(ID, who);
    expect(links).toEqual([{ linkId: 'lnk_1', createdAt: 'c', expiresAt: 'e', revokedAt: null, lastUsedAt: null, uses: 2, active: true, createdBy: 'agent:dev-ella' }]);
    expect(JSON.stringify(links)).not.toContain(TOKEN);
    await expect(service.revokeLink(ID, 'lnk_1', who)).resolves.toEqual({ revoked: true });
    expect(request).toHaveBeenLastCalledWith('DELETE', `/apps/${ID}/open-links/lnk_1`, { agent: 'dev-ella' });
    await expect(service.revokeLinks(ID, who)).resolves.toEqual({ revoked: 3 });
    await expect(service.revokeLink(ID, '../x', who)).rejects.toMatchObject({ status: 400 });
    for (const call of [() => service.links(ID, { agentSession: 'team-a-bob' }), () => service.revokeLink(ID, 'lnk_1', { agentSession: 'x' }), () => service.revokeLinks(ID, { agentSession: 'x' })]) {
      await expect(call()).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    }
    await expect(service.links(ID, {})).resolves.toHaveLength(1);
  });
});

describe('P3: public requests', () => {
  const pendingView = { publicRead: ['items', 'stats'], publicSubmit: ['votes'], note: 'poll', requestedBy: 'dev-ella', requestedAt: 't' };

  beforeEach(async () => {
    cards.ownerDm.mockResolvedValue('dm-ella');
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) => {
      if (method === 'POST' && p.endsWith('/visibility-request')) return { visibility: 'private', publicRequest: pendingView };
      if (method === 'DELETE' && p.endsWith('/visibility-request')) return { visibility: 'private', publicRequest: null };
      if (method === 'POST' && p.endsWith('/make-private')) return { visibility: 'private' };
      if (method === 'POST' && p.endsWith('/open-links')) return { linkId: 'lnk_2', url: signed(p.split('/')[2]), expiresAt: 'e' };
      return base(method, p, opts);
    });
  });

  it('records the request, says the owner approves it in the app, and posts the signed card', async () => {
    await registry.upsert(ID, { name: 'Poll', agentSession: 'dev-ella' });
    const out = await service.requestPublic(ID, { publicRead: 'items, stats,items', publicSubmit: ['votes'], note: ' poll ' }, { agentSession: 'dev-ella' });
    expect(request).toHaveBeenCalledWith('POST', `/apps/${ID}/visibility-request`, { body: { publicRead: ['items', 'stats'], publicSubmit: ['votes'], note: 'poll' }, agent: 'dev-ella' });
    expect(out).toMatchObject({ appId: ID, visibility: 'private', publicRequest: pendingView, message: expect.stringMatching(/^Requested: the owner approves it by opening the app\./), notified: true, card: 'signed' });
    expect(cards.postToOwnerDm.mock.calls[0][2]).toContain('read items, stats; submit to votes');
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    // Nothing on the agent API path makes an app public.
    expect(request.mock.calls.every(([, p]) => !/make-public|visibility$/.test(String(p)))).toBe(true);
  });

  it('validates collection names and counts', async () => {
    await registry.upsert(ID, { name: 'Poll', agentSession: 'dev-ella' });
    const who = { agentSession: 'dev-ella' };
    await expect(service.requestPublic(ID, { publicRead: ['ok', 'no.dots'] }, who)).rejects.toMatchObject({ status: 400 });
    await expect(service.requestPublic(ID, { publicSubmit: Array.from({ length: 21 }, (_, i) => `c${i}`) }, who)).rejects.toThrow(/at most 20/);
    await expect(service.requestPublic(ID, {}, who)).rejects.toThrow(/at least one collection/);
    await expect(service.requestPublic(ID, { publicRead: ['a'], note: 'x'.repeat(501) }, who)).rejects.toThrow(/note/);
    await expect(service.requestPublic(ID, { publicRead: [1] }, who)).rejects.toMatchObject({ status: 400 });
    expect(request).not.toHaveBeenCalled();
  });

  it('capability request: validates names, sends them to Cloud, owner approves; cancel; ownership enforced', async () => {
    await registry.upsert(ID, { name: 'Poll', agentSession: 'dev-ella' });
    const who = { agentSession: 'dev-ella' };
    request.mockResolvedValueOnce({ capabilities: [], capabilityRequest: { capabilities: ['microphone'] } });
    const out = await service.requestCapabilities(ID, { capabilities: 'microphone, microphone', note: ' noise meter ' }, who);
    expect(request).toHaveBeenLastCalledWith('POST', `/apps/${ID}/capability-request`, { body: { capabilities: ['microphone'], note: 'noise meter' }, agent: 'dev-ella' });
    expect(out).toMatchObject({ appId: ID, requested: true, message: expect.stringMatching(/^Requested: the owner allows it/) });
    await expect(service.requestCapabilities(ID, { capabilities: ['laser'] }, who)).rejects.toMatchObject({ status: 400 });
    await expect(service.requestCapabilities(ID, {}, who)).rejects.toMatchObject({ status: 400 });
    await expect(service.requestCapabilities(ID, { capabilities: ['microphone'], note: 'x'.repeat(501) }, who)).rejects.toThrow(/note/);
    await expect(service.cancelCapabilityRequest(ID, who)).resolves.toEqual({ appId: ID, cancelled: true });
    expect(request).toHaveBeenLastCalledWith('DELETE', `/apps/${ID}/capability-request`, { agent: 'dev-ella' });
    await expect(service.requestCapabilities(ID, { capabilities: ['microphone'] }, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403 });
  });

  it('cancel and make-private; ownership enforced', async () => {
    await registry.upsert(ID, { name: 'Poll', agentSession: 'dev-ella' });
    const who = { agentSession: 'dev-ella' };
    await expect(service.cancelPublicRequest(ID, who)).resolves.toEqual({ appId: ID, cancelled: true, visibility: 'private' });
    expect(request).toHaveBeenLastCalledWith('DELETE', `/apps/${ID}/visibility-request`, { agent: 'dev-ella' });
    await expect(service.makePrivate(ID, who)).resolves.toEqual({ appId: ID, visibility: 'private' });
    expect(request).toHaveBeenLastCalledWith('POST', `/apps/${ID}/make-private`, { agent: 'dev-ella' });
    await expect(service.requestPublic(ID, { publicRead: ['a'] }, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403 });
    await expect(service.makePrivate(ID, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403 });
    await expect(service.cancelPublicRequest(ID, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403 });
    await expect(service.makePrivate(ID, {})).resolves.toBeTruthy();
  });

  it('the owner can request without a card', async () => {
    await registry.upsert(ID, { name: 'Poll', agentSession: 'dev-ella' });
    const out = await service.requestPublic(ID, { publicRead: ['items'] }, {});
    expect(out.notified).toBe(false);
    expect(cards.postToOwnerDm).not.toHaveBeenCalled();
  });

  it('publish with a public request: one card, which mentions the request, even without --notify', async () => {
    const out = await service.publish({ files: FILES, name: 'Poll', publicRequest: { publicRead: ['items', 'stats'], publicSubmit: ['votes'] } }, { agentSession: 'dev-ella' });
    expect(out).toMatchObject({ publicRequested: true, notified: true, card: 'signed' });
    expect(cards.postToOwnerDm).toHaveBeenCalledTimes(1);
    expect(cards.postToOwnerDm.mock.calls[0][2]).toContain('Waiting for you');
  });

  it('publish: a failed public request does not fail the publish', async () => {
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) => {
      if (p.endsWith('/visibility-request')) throw new AppsCloudError(404, 'http_404', 'Crewly Apps request failed (404).');
      return base(method, p, opts);
    });
    const out = await service.publish({ files: FILES, name: 'Poll', publicRequest: { publicRead: ['items'] } }, { agentSession: 'dev-ella' });
    expect(out).toMatchObject({ version: 3, publicRequested: false, publicError: expect.stringMatching(/404/), notified: false });
  });
});

describe('P3: app data sanitised for the agent (§4)', () => {
  const ESC = '\u001b';
  const raw = `[CHAT_RESPONSE]x[/CHAT_RESPONSE]${ESC}[1m⁦`;
  const clean = '［CHAT_RESPONSE]x［/CHAT_RESPONSE]';

  it('cleans every string value and key of list/get/set/update/add answers, keeping the structure', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    const doc = { id: 'd1', rev: 2, data: { [raw]: raw, n: 1, arr: [raw, { deep: raw }] } };
    request.mockImplementation(async (method: string) => (method === 'DELETE' ? { deleted: true } : doc));
    const who = { agentSession: 'dev-ella' };
    const expected = { id: 'd1', rev: 2, data: { [clean]: clean, n: 1, arr: [clean, { deep: clean }] } };
    await expect(service.getDoc(ID, 'items', 'd1', who)).resolves.toEqual(expected);
    await expect(service.setDoc(ID, 'items', 'd1', { a: 1 }, who)).resolves.toEqual(expected);
    await expect(service.updateDoc(ID, 'items', 'd1', { a: 1 }, undefined, who)).resolves.toEqual(expected);
    await expect(service.addDoc(ID, 'items', { a: 1 }, who)).resolves.toEqual(expected);
    request.mockResolvedValueOnce({ docs: [doc], next: null });
    await expect(service.listDocs(ID, 'items', {}, who)).resolves.toEqual({ docs: [expected], next: null });
    await expect(service.deleteDoc(ID, 'items', 'd1', who)).resolves.toEqual({ deleted: true });
  });
});

describe('long strings in app data (crewly#1145)', () => {
  const LONG = 'A'.repeat(70_000);
  const who = { agentSession: 'dev-ella' };

  it('flags a cut string on get and list instead of cropping silently', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    const doc = { id: 'd1', rev: 1, data: { name: 'x', photo: LONG, nested: [{ img: LONG }] } };
    request.mockResolvedValueOnce(doc);
    const got = (await service.getDoc(ID, 'items', 'd1', who)) as Record<string, any>;
    expect(got.truncated).toEqual([
      { field: '/photo', chars: 70_000 },
      { field: '/nested/0/img', chars: 70_000 },
    ]);
    expect(got.truncatedHint).toMatch(/--get-field/);
    expect(got.data.photo.length).toBeLessThan(70_000);
    request.mockResolvedValueOnce({ docs: [doc], next: null });
    const list = (await service.listDocs(ID, 'items', {}, who)) as Record<string, any>;
    expect(list.truncated[0]).toEqual({ id: 'd1', field: '/photo', chars: 70_000 });
  });

  it('adds no flag when nothing was cut', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    request.mockResolvedValueOnce({ id: 'd1', rev: 1, data: { a: 'short' } });
    expect(await service.getDoc(ID, 'items', 'd1', who)).not.toHaveProperty('truncated');
  });

  it('getDocField returns the whole raw string, and refuses bad or missing pointers', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    request.mockResolvedValue({ id: 'd1', rev: 1, data: { photo: LONG, 'a/b': { 'c~d': ['z'] } } });
    await expect(service.getDocField(ID, 'items', 'd1', '/photo', who)).resolves.toEqual({ field: '/photo', type: 'string', chars: 70_000, value: LONG });
    await expect(service.getDocField(ID, 'items', 'd1', '/a~1b/c~0d/0', who)).resolves.toMatchObject({ value: 'z' });
    await expect(service.getDocField(ID, 'items', 'd1', '/nope', who)).rejects.toMatchObject({ status: 404 });
    await expect(service.getDocField(ID, 'items', 'd1', 'photo', who)).rejects.toMatchObject({ status: 400 });
    await expect(service.getDocField(ID, 'items', 'd1', '/photo', { agentSession: 'dev-bob' })).rejects.toMatchObject({ code: 'not_your_app' });
  });
});

describe('P3: public app names and re-approval (crewly-services #33)', () => {
  const pending = { publicRead: ['items'], publicSubmit: [], note: null, requestedBy: 'system', requestedAt: 't' };

  it('blockedPublicNameWord: case-insensitive substrings; sign in / log in as whole words', () => {
    expect(blockedPublicNameWord('Groceries')).toBeNull();
    expect(blockedPublicNameWord('My CREWLY poll')).toBe('crewly');
    expect(blockedPublicNameWord('Password helper')).toBe('password');
    expect(blockedPublicNameWord('Accounting')).toBe('account');
    expect(blockedPublicNameWord('Please Sign In')).toBe('sign in');
    expect(blockedPublicNameWord('sign-in sheet')).toBe('sign in');
    expect(blockedPublicNameWord('Log in here')).toBe('log in');
    expect(blockedPublicNameWord('Blog index')).toBeNull();
    expect(blockedPublicNameWord('Design index')).toBeNull();
    expect(blockedPublicNameWord('Verify me')).toBe('verify');
    expect(blockedPublicNameWord('Tech Support desk')).toBe('support');
    expect(blockedPublicNameWord('Security')).toBe('security');
  });

  it('refuses a public request or a publish --public whose app name Cloud would refuse, before creating anything', async () => {
    await expect(
      service.publish({ files: FILES, name: 'Crewly Login', publicRequest: { publicRead: ['items'] } }, { agentSession: 'dev-ella' }),
    ).rejects.toMatchObject({ status: 400, code: 'validation', message: expect.stringMatching(/may not contain "crewly"/) });
    await expect(
      service.publish({ files: FILES, source: '/w/password-reset', publicRequest: { publicRead: ['items'] } }, { agentSession: 'dev-ella' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(request).not.toHaveBeenCalled();

    // Without --public the name is fine.
    await expect(service.publish({ files: FILES, name: 'Crewly Login' }, { agentSession: 'dev-ella' })).resolves.toMatchObject({ created: true });

    // requestPublic checks the app's current name in Cloud.
    await registry.upsert(ID2, { name: 'x', agentSession: 'dev-ella' });
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) =>
      method === 'GET' && p === `/apps/${ID2}` ? appView(ID2, 'Account settings') : base(method, p, opts),
    );
    await expect(service.requestPublic(ID2, { publicRead: ['items'] }, { agentSession: 'dev-ella' })).rejects.toThrow(/may not contain "account"/);
    expect(request.mock.calls.some(([m, p]) => m === 'POST' && String(p).endsWith('/visibility-request'))).toBe(false);
  });

  it('publish of a public app reports publicPaused when Cloud took it private pending re-approval', async () => {
    await registry.upsert(ID, { name: 'Poll', agentSession: 'dev-ella', source: '/w/poll' });
    let published = false;
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) => {
      if (method === 'GET' && p === `/apps/${ID}`) {
        return published ? { ...appView(ID, 'Poll'), visibility: 'private', publicRequest: pending } : { ...appView(ID, 'Poll'), visibility: 'public', publicRequest: null };
      }
      if (method === 'POST' && p.endsWith('/versions')) published = true;
      return base(method, p, opts);
    });
    const out = await service.publish({ files: FILES, source: '/w/poll' }, { agentSession: 'dev-ella' });
    expect(out).toMatchObject({ publicPaused: true, publicPausedMessage: PUBLIC_PAUSED_MESSAGE });
    expect(PUBLIC_PAUSED_MESSAGE).toMatch(/re-approves/);
  });

  it('publish of a private app does not re-read it or report publicPaused', async () => {
    await registry.upsert(ID, { name: 'Poll', agentSession: 'dev-ella', source: '/w/poll' });
    const out = await service.publish({ files: FILES, source: '/w/poll' }, { agentSession: 'dev-ella' });
    expect(out).not.toHaveProperty('publicPaused');
    expect(request.mock.calls.filter(([m, p]) => m === 'GET' && p === `/apps/${ID}`)).toHaveLength(1);
  });

  it('rollback of a public app reports publicPaused', async () => {
    await registry.upsert(ID, { name: 'Poll', agentSession: 'dev-ella' });
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, p: string, opts?: unknown) => {
      if (method === 'GET' && p === `/apps/${ID}`) return { ...appView(ID, 'Poll'), visibility: 'public', publicRequest: null };
      if (method === 'POST' && p.endsWith('/rollback')) return { ...appView(ID, 'Poll', 2), visibility: 'private', publicRequest: pending };
      return base(method, p, opts);
    });
    await expect(service.rollback(ID, 2, { agentSession: 'dev-ella' })).resolves.toMatchObject({ currentVersion: 2, publicPaused: true, publicPausedMessage: PUBLIC_PAUSED_MESSAGE });
  });
});

describe('P3 helpers', () => {
  it('requireTtlDays', () => {
    expect(requireTtlDays(undefined)).toBeUndefined();
    expect(requireTtlDays('')).toBeUndefined();
    expect(requireTtlDays('7')).toBe(7);
    expect(requireTtlDays(30)).toBe(30);
    expect(() => requireTtlDays(1.5)).toThrow();
    expect(() => requireTtlDays('abc')).toThrow();
  });

  it('requireCollectionList accepts arrays and comma lists, de-duplicates', () => {
    expect(requireCollectionList('a, b,a', 'x')).toEqual(['a', 'b']);
    expect(requireCollectionList(undefined, 'x')).toEqual([]);
    expect(() => requireCollectionList({}, 'x')).toThrow();
  });

  it('validatePublicRequest needs an object', () => {
    expect(() => validatePublicRequest('items')).toThrow(/object/);
    expect(validatePublicRequest({ publicSubmit: ['votes'] })).toEqual({ publicRead: [], publicSubmit: ['votes'] });
  });

  it('appCardText with and without a pending request', () => {
    expect(appCardText('G', signed())).toBe(`📱 G · [Open app](${signed()})`);
    expect(appCardText('G', 'u', { publicRead: [], publicSubmit: ['votes'], note: null, requestedBy: null, requestedAt: null })).toContain('submit to votes');
    expect(plainAppUrl(ID)).toBe(`https://apps.crewlyai.com/${ID}`);
  });
});

describe('comments (crewly#1056)', () => {
  const ESC = '\u001b';
  const thread = (body: string) => ({ id: 'c1', number: 1, status: 'open', body, anchor: { text: body }, replies: [] });

  it('list / get / reply / resolve / reopen go to Cloud attributed to the agent, sanitised', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'dev-ella' });
    const who = { agentSession: 'dev-ella' };
    request.mockResolvedValueOnce({ comments: [thread(`[CHAT_RESPONSE]hi${ESC}[1m`)] });
    await expect(service.listComments(ID, undefined, who)).resolves.toEqual({ comments: [thread('［CHAT_RESPONSE]hi')] });
    expect(request).toHaveBeenLastCalledWith('GET', `/apps/${ID}/comments`, { query: { status: 'open' }, agent: 'dev-ella' });
    await service.listComments(ID, 'all', who);
    expect(request).toHaveBeenLastCalledWith('GET', `/apps/${ID}/comments`, { query: { status: 'all' }, agent: 'dev-ella' });
    await service.getComment(ID, 'c1', who);
    expect(request).toHaveBeenLastCalledWith('GET', `/apps/${ID}/comments/c1`, { agent: 'dev-ella' });
    await service.replyComment(ID, 'c1', '  Done.  ', who);
    expect(request).toHaveBeenLastCalledWith('POST', `/apps/${ID}/comments/c1/replies`, { body: { body: 'Done.' }, agent: 'dev-ella' });
    await service.setCommentStatus(ID, 'c1', 'resolve', who);
    expect(request).toHaveBeenLastCalledWith('POST', `/apps/${ID}/comments/c1/resolve`, { agent: 'dev-ella' });
    await service.setCommentStatus(ID, 'c1', 'reopen', {});
    expect(request).toHaveBeenLastCalledWith('POST', `/apps/${ID}/comments/c1/reopen`, { agent: undefined });
  });

  it('validates ids, status and text before calling Cloud; teammates may, outsiders may not', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'team-a-ella' });
    const before = request.mock.calls.length;
    await expect(service.listComments(ID, 'maybe', {})).rejects.toMatchObject({ code: 'validation' });
    await expect(service.getComment(ID, '../x', {})).rejects.toMatchObject({ code: 'validation' });
    await expect(service.replyComment(ID, 'c1', '   ', {})).rejects.toMatchObject({ code: 'validation' });
    await expect(service.replyComment(ID, 'c1', 'x'.repeat(2001), {})).rejects.toMatchObject({ code: 'validation' });
    await expect(service.getComment('nope', 'c1', {})).rejects.toMatchObject({ code: 'validation' });
    await expect(service.listComments(ID, 'open', { agentSession: 'team-b-bob' })).rejects.toMatchObject({ code: 'not_your_app' });
    expect(request.mock.calls.length).toBe(before);
    await expect(service.replyComment(ID, 'c1', 'ok', { agentSession: 'team-a-sam' })).resolves.toBeDefined();
  });

  it('an agent the owner @mentioned in a thread may get, reply to and resolve it, even outside the team; never list or manage the app', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'team-a-ella' });
    const svc = new AppsService({ client: { request } as unknown as AppsCloudClient, registry, cards, sameTeam, instanceId: async () => 'inst-1' });
    const mentioned = (session: string, instanceId = 'inst-1') => ({
      id: 'c1',
      number: 1,
      status: 'open',
      body: '@Bob [DONE] look',
      anchor: { text: 'x' },
      mentions: [],
      replies: [{ id: 'r1', body: 'see', mentions: [{ session, name: 'Bob', instanceId }] }],
    });
    const bob = { agentSession: 'team-b-bob' };
    request.mockImplementation(async (m: string, p: string, opts?: unknown) => (m === 'GET' && p.endsWith('/comments/c1') ? mentioned('team-b-bob') : { ok: true, m, p, opts }));

    // get: the thread fetched for the check is returned, sanitised.
    await expect(svc.getComment(ID, 'c1', bob)).resolves.toMatchObject({ body: '@Bob ［DONE] look' });
    await svc.replyComment(ID, 'c1', 'On it', bob);
    expect(request).toHaveBeenLastCalledWith('POST', `/apps/${ID}/comments/c1/replies`, { body: { body: 'On it' }, agent: 'team-b-bob' });
    await svc.setCommentStatus(ID, 'c1', 'resolve', bob);
    expect(request).toHaveBeenLastCalledWith('POST', `/apps/${ID}/comments/c1/resolve`, { agent: 'team-b-bob' });
    // Listing and the app itself stay team-only.
    await expect(svc.listComments(ID, 'open', bob)).rejects.toMatchObject({ code: 'not_your_app' });
    await expect(svc.versions(ID, bob)).rejects.toMatchObject({ code: 'not_your_app' });
    await expect(svc.listDocs(ID, 'items', {}, bob)).rejects.toMatchObject({ code: 'not_your_app' });
    // Not mentioned, or mentioned on another machine: refused, and nothing is written.
    const writes = () => request.mock.calls.filter(([m]) => m === 'POST').length;
    const w = writes();
    await expect(svc.replyComment(ID, 'c1', 'hi', { agentSession: 'team-c-cat' })).rejects.toMatchObject({ code: 'not_your_app', message: expect.stringMatching(/did not @mention you/) });
    request.mockImplementation(async (m: string, p: string) => (m === 'GET' && p.endsWith('/comments/c1') ? mentioned('team-b-bob', 'inst-2') : { ok: true }));
    await expect(svc.setCommentStatus(ID, 'c1', 'resolve', bob)).rejects.toMatchObject({ code: 'not_your_app' });
    expect(writes()).toBe(w);
    // An app this machine never published (cross-machine mention): same rule.
    request.mockImplementation(async (m: string, p: string) => (m === 'GET' && p.endsWith('/comments/c1') ? mentioned('team-b-bob') : { ok: true }));
    await expect(svc.replyComment(ID2, 'c1', 'On it', bob)).resolves.toEqual({ ok: true });
  });

  it('threadMentions: comment or reply, this instance only (or any when unknown)', () => {
    const t = { mentions: [{ session: 'a', instanceId: 'i1' }], replies: [{ mentions: [{ session: 'b' }] }] };
    expect(threadMentions(t, 'a', 'i1')).toBe(true);
    expect(threadMentions(t, 'a', 'i2')).toBe(false);
    expect(threadMentions(t, 'a', null)).toBe(true);
    expect(threadMentions(t, 'b', 'i9')).toBe(true);
    expect(threadMentions(t, 'c', 'i1')).toBe(false);
    expect(threadMentions(null, 'a', 'i1')).toBe(false);
  });

  it('a publish pushes the roster in the background (a failure never fails the publish)', async () => {
    const pushIfChanged = jest.fn().mockRejectedValue(new Error('offline'));
    const svc = new AppsService({ client: { request } as unknown as AppsCloudClient, registry, cards, roster: { pushIfChanged } });
    await expect(svc.publish({ files: FILES, name: 'Groceries', source: '/w/g' }, { agentSession: 'dev-ella' })).resolves.toMatchObject({ appId: ID });
    expect(pushIfChanged).toHaveBeenCalledTimes(1);
  });
});

describe('AppsService.deleteApp (crewly#1081)', () => {
  const who = { agentSession: 'dev-ella' };
  let svc: AppsService;
  let calls: Array<[string, string]>;
  let visibility: string;

  beforeEach(async () => {
    visibility = 'private';
    calls = [];
    const req = jest.fn(async (method: string, p: string) => {
      calls.push([method, p]);
      if (method === 'GET') return { appId: ID, name: 'X', visibility };
      return { deleted: true };
    });
    svc = new AppsService({ client: { request: req } as unknown as AppsCloudClient, registry, cards, sameTeam });
    await registry.upsert(ID, { name: 'X', agentSession: 'dev-ella', source: '/w/x' });
  });

  it('the publisher deletes a private app: Cloud DELETE, then the registry marks it gone', async () => {
    await expect(svc.deleteApp(ID, who)).resolves.toEqual({ appId: ID, deleted: true });
    expect(calls).toContainEqual(['DELETE', `/apps/${ID}`]);
    expect((await registry.get(ID))!.deleted).toBe(true);
  });

  it('an agent cannot delete a public app; the owner can', async () => {
    visibility = 'public';
    await expect(svc.deleteApp(ID, who)).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    expect(calls.some(([m]) => m === 'DELETE')).toBe(false);
    await expect(svc.deleteApp(ID, {})).resolves.toMatchObject({ deleted: true });
  });

  it('an agent of another team cannot delete it', async () => {
    await expect(svc.deleteApp(ID, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    expect(calls).toEqual([]);
  });
});

describe('AppsService: file storage (usage, list, delete, expiry)', () => {
  const who = { agentSession: 'dev-ella' };
  const FID = 'abcdefghij012345';
  let svc: AppsService;
  let calls: Array<{ method: string; path: string; body?: unknown; headers?: Record<string, string> }>;
  let visibility: string;

  beforeEach(async () => {
    visibility = 'private';
    calls = [];
    const req = jest.fn(async (method: string, p: string, opts?: { body?: unknown; headers?: Record<string, string> }) => {
      calls.push({ method, path: p, body: opts?.body, headers: opts?.headers });
      if (method === 'GET' && p === '/apps/usage') return { apps: [{ appId: ID, name: 'X', totalBytes: 5 }, { appId: 'zzzzzzzzzz', name: 'Y', totalBytes: 1 }], examined: { apps: 2, versions: 2, records: 0, files: 1 }, totalBytes: 6 };
      if (method === 'GET' && p === `/apps/${ID}/files`) return { appId: ID, files: [{ fileId: FID, name: 'a.png', size: 5, referenced: false }], totalBytes: 5 };
      if (method === 'GET' && p === `/apps/${ID}/usage`) return { appId: ID, totalBytes: 5 };
      if (method === 'GET') return { appId: ID, name: 'X', visibility };
      if (method === 'DELETE') return { appId: ID, fileId: FID, deleted: true, freedBytes: 5 };
      if (method === 'PUT') return { appId: ID, fileId: FID, expiresAt: '2027-01-01T00:00:00.000Z' };
      return { fileId: FID, name: 'a.png', size: 3, contentType: 'image/png' };
    });
    const directory = { member: jest.fn(async (s: string) => (s === 'dev-ella' ? { session: s, name: 'Ella', team: 'Product' } : null)), leadsTeamOf: jest.fn(async () => false) };
    svc = new AppsService({ client: { request: req } as unknown as AppsCloudClient, registry, cards, sameTeam, directory } as never);
    await registry.upsert(ID, { name: 'X', agentSession: 'dev-ella', source: '/w/x' });
  });

  it('account usage adds the owning team of each app this machine published (null for others)', async () => {
    const out = (await svc.accountUsage(who)) as { apps: Array<{ appId: string; team: string | null }>; examined: { apps: number } };
    expect(out.examined.apps).toBe(2);
    expect(out.apps.find((a) => a.appId === ID)?.team).toBe('Product');
    expect(out.apps.find((a) => a.appId === 'zzzzzzzzzz')?.team).toBeNull();
  });

  it('per-app usage and the file list need access to the app (another team is refused)', async () => {
    await expect(svc.appUsage(ID, who)).resolves.toMatchObject({ totalBytes: 5 });
    await expect(svc.listFiles(ID, who)).resolves.toMatchObject({ files: [{ fileId: FID, referenced: false }] });
    await expect(svc.listFiles(ID, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    await expect(svc.appUsage(ID, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403 });
  });

  it('the publisher deletes a file of a private app and gets freedBytes', async () => {
    await expect(svc.deleteFile(ID, FID, who)).resolves.toMatchObject({ deleted: true, freedBytes: 5 });
    expect(calls).toContainEqual(expect.objectContaining({ method: 'DELETE', path: `/apps/${ID}/files/${FID}` }));
  });

  it('deleteVersion: the publisher deletes one version of a private app through the one Cloud route', async () => {
    await expect(svc.deleteVersion(ID, '4', who)).resolves.toMatchObject({ deleted: true });
    expect(calls).toContainEqual(expect.objectContaining({ method: 'DELETE', path: `/apps/${ID}/versions/4` }));
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

  it('deleteVersion: an agent cannot on a public app (the owner can); another team is refused; a bad version is a validation error and calls nothing', async () => {
    visibility = 'public';
    await expect(svc.deleteVersion(ID, 4, who)).rejects.toMatchObject({ status: 403, code: 'forbidden', message: expect.stringContaining('versions') });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await expect(svc.deleteVersion(ID, 4, {})).resolves.toMatchObject({ deleted: true });
    await expect(svc.deleteVersion(ID, 4, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    calls.length = 0;
    for (const bad of ['abc', '0', '-1', '1.5', '', null, undefined]) await expect(svc.deleteVersion(ID, bad, who)).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  it('an agent cannot delete a file of a public app (the owner can); another team is refused; a bad id is a validation error', async () => {
    visibility = 'public';
    await expect(svc.deleteFile(ID, FID, who)).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await expect(svc.deleteFile(ID, FID, {})).resolves.toMatchObject({ deleted: true });
    await expect(svc.deleteFile(ID, FID, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    await expect(svc.deleteFile(ID, 'nope', who)).rejects.toMatchObject({ status: 400 });
  });

  it('sets and clears an expiry with the same permission rule; bad day counts are refused', async () => {
    await expect(svc.setFileExpiry(ID, FID, 30, who)).resolves.toMatchObject({ expiresAt: expect.any(String) });
    expect(calls).toContainEqual(expect.objectContaining({ method: 'PUT', path: `/apps/${ID}/files/${FID}/expiry`, body: { days: 30 } }));
    await svc.setFileExpiry(ID, FID, null, who);
    expect(calls.filter((c) => c.method === 'PUT').pop()?.body).toEqual({ days: null });
    await expect(svc.setFileExpiry(ID, FID, 0, who)).rejects.toMatchObject({ status: 400 });
    await expect(svc.setFileExpiry(ID, FID, 99999, who)).rejects.toMatchObject({ status: 400 });
    await expect(svc.setFileExpiry(ID, FID, 5, { agentSession: 'dev-bob' })).rejects.toMatchObject({ status: 403 });
    visibility = 'public';
    await expect(svc.setFileExpiry(ID, FID, 5, who)).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });

  it('upload forwards X-Expires-In-Days only when asked; none by default', async () => {
    await svc.uploadFile(ID, { data: Buffer.from('abc'), contentType: 'image/png', name: 'a.png' }, who);
    expect(calls.filter((c) => c.method === 'POST').pop()?.headers).toEqual({ 'X-File-Name': 'a.png' });
    await svc.uploadFile(ID, { data: Buffer.from('abc'), contentType: 'image/png', expiresInDays: '7' }, who);
    expect(calls.filter((c) => c.method === 'POST').pop()?.headers).toEqual({ 'X-Expires-In-Days': '7' });
    await expect(svc.uploadFile(ID, { data: Buffer.from('abc'), contentType: 'image/png', expiresInDays: 'soon' }, who)).rejects.toMatchObject({ status: 400 });
  });
});

describe('AppsService.transfer', () => {
  const MILO = 'edu-game-milo-13e8d3ca';
  const ATLAS = 'think-tank-atlas-b4e166f6';
  let directory: { member: jest.Mock; leadsTeamOf: jest.Mock };
  let notifyAgent: jest.Mock;
  let svc: AppsService;

  beforeEach(async () => {
    directory = {
      member: jest.fn(async (s: string) => (s === MILO || s === ATLAS || s === 'think-tank-lead-aaaaaaaa' ? { session: s, name: s, team: 'T' } : null)),
      leadsTeamOf: jest.fn(async (lead: string) => lead === 'think-tank-lead-aaaaaaaa'),
    };
    notifyAgent = jest.fn().mockResolvedValue(true);
    svc = new AppsService({ client: { request } as unknown as AppsCloudClient, registry, cards, sameTeam, directory, notifyAgent });
    await registry.upsert(ID, { name: 'AZ', agentSession: ATLAS, source: '/w/az' });
  });

  it('the owner transfers: Cloud first, then the registry; both agents are told how to publish', async () => {
    const r = await svc.transfer(ID, MILO, {});
    expect(r).toMatchObject({ appId: ID, publisher: MILO, previous: ATLAS, changed: true, notified: [MILO, ATLAS] });
    expect(request).toHaveBeenCalledWith('PUT', `/apps/${ID}/publisher`, { body: { session: MILO }, agent: undefined });
    expect((await registry.get(ID))!.agentSession).toBe(MILO);
    const [toNew, toOld] = notifyAgent.mock.calls;
    expect(toNew).toEqual([MILO, expect.stringContaining(`publish-app --app ${ID} --dir <your project directory>`), true]);
    expect(toNew[1]).toContain('/w/az');
    expect(toOld).toEqual([ATLAS, expect.stringContaining(`transferred to ${MILO}`), false]);
  });

  it('after a transfer the old team loses manage rights and the new team gains them', async () => {
    await svc.transfer(ID, MILO, {});
    await expect(svc.assertPublisher(ID, { agentSession: ATLAS })).rejects.toMatchObject({ code: 'not_your_app' });
    await expect(svc.assertPublisher(ID, { agentSession: MILO })).resolves.toBeUndefined();
    await expect(svc.assertPublisher(ID, {})).resolves.toBeUndefined();
  });

  it('only the owner and the orchestrator may transfer: not the publisher, not its team lead, not other agents (crewly#1116)', async () => {
    await expect(svc.transfer(ID, MILO, { agentSession: 'edu-game-iva-11111111' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    await expect(svc.transfer(ID, MILO, { agentSession: 'think-tank-lead-aaaaaaaa' })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    await expect(svc.transfer(ID, MILO, { agentSession: ATLAS })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    expect((await registry.get(ID))!.agentSession).toBe(ATLAS);
    expect(request).not.toHaveBeenCalledWith('PUT', expect.anything(), expect.anything());
    await expect(svc.transfer(ID, MILO, { agentSession: 'crewly-orc' })).resolves.toMatchObject({ changed: true });
  });

  it('records every hand-over on the registry entry (audit trail) and never touches Cloud data', async () => {
    await svc.transfer(ID, MILO, { agentSession: 'crewly-orc' });
    await svc.transfer(ID, ATLAS, {});
    const e = (await registry.get(ID))!;
    expect(e.transfers).toEqual([
      { at: expect.any(String), from: ATLAS, to: MILO, by: 'crewly-orc' },
      { at: expect.any(String), from: MILO, to: ATLAS, by: 'owner' },
    ]);
    const writes = request.mock.calls.filter(([m]) => m !== 'GET').map(([m, p]) => `${m} ${p}`);
    expect(writes).toEqual([`PUT /apps/${ID}/publisher`, `PUT /apps/${ID}/publisher`]);
  });

  it('list shows the owning team of each app', async () => {
    const rows = await svc.list({});
    expect(rows).toEqual([expect.objectContaining({ appId: ID, agentSession: ATLAS, team: 'T' })]);
  });

  it('does not tell the agent that made the transfer', async () => {
    await registry.setPublisher(ID, 'crewly-orc');
    const r = await svc.transfer(ID, MILO, { agentSession: 'crewly-orc' });
    expect(r.notified).toEqual([MILO]);
  });

  it('refuses a target that is not a member of an active team (nothing changes)', async () => {
    await expect(svc.transfer(ID, 'nobody-1', {})).rejects.toMatchObject({ code: 'validation' });
    await expect(svc.transfer(ID, 'crewly-orc', {})).rejects.toMatchObject({ code: 'validation' });
    await expect(svc.transfer(ID, 12, {})).rejects.toMatchObject({ code: 'validation' });
    expect((await registry.get(ID))!.agentSession).toBe(ATLAS);
    expect(request).not.toHaveBeenCalledWith('PUT', expect.anything(), expect.anything());
  });

  it('transferring to the current publisher changes and tells no one', async () => {
    const r = await svc.transfer(ID, ATLAS, {});
    expect(r).toMatchObject({ changed: false, notified: [] });
    expect(notifyAgent).not.toHaveBeenCalled();
  });

  it('keeps the registry unchanged when Cloud refuses', async () => {
    request.mockRejectedValueOnce(new AppsCloudError(404, 'not_found', 'App not found.'));
    await expect(svc.transfer(ID, MILO, {})).rejects.toMatchObject({ status: 404 });
    expect((await registry.get(ID))!.agentSession).toBe(ATLAS);
    expect(notifyAgent).not.toHaveBeenCalled();
  });

  it('an unknown or deleted app is 404; a failing notifier does not fail the transfer', async () => {
    await expect(svc.transfer(ID2, MILO, {})).rejects.toMatchObject({ status: 404 });
    notifyAgent.mockRejectedValue(new Error('down'));
    await expect(svc.transfer(ID, MILO, {})).resolves.toMatchObject({ changed: true, notified: [] });
    await registry.markDeleted(ID);
    await expect(svc.transfer(ID, ATLAS, {})).rejects.toMatchObject({ status: 404 });
  });

  it('without a directory every transfer is refused', async () => {
    const bare = new AppsService({ client: { request } as unknown as AppsCloudClient, registry, cards });
    await expect(bare.transfer(ID, MILO, {})).rejects.toMatchObject({ code: 'validation' });
  });
});

describe('AppsService collaborators (the owner let another team work in an app)', () => {
  const ELLA = 'crewly-marketing-ella-e6a6b8ea';
  const BOB = 'crewly-sales-bob-1';
  let list: Array<{ kind: string; who: string; instanceId: string }>;
  let svc: AppsService;

  beforeEach(() => {
    list = [{ kind: 'team', who: 'Marketing', instanceId: 'inst-2' }];
    request.mockImplementation(async (m: string, p: string) => {
      if (m === 'GET' && p === `/apps/${ID}/collaborators`) return { collaborators: list, enforced: true };
      return { docs: [], next: null };
    });
    const teamOf: Record<string, string> = { [ELLA]: 'Marketing', [BOB]: 'Sales' };
    svc = new AppsService({
      client: { request } as unknown as AppsCloudClient,
      registry,
      cards,
      sameTeam: async () => false,
      directory: { member: async (s) => (teamOf[s] ? { session: s, name: s, team: teamOf[s] } : null), leadsTeamOf: async () => false },
      instanceId: async () => 'inst-2',
    });
  });

  it('an agent added by name from another machine (entry = its session on THIS instance) uses the data; the same session listed for another instance does not', async () => {
    expect(await registry.get(ID)).toBeFalsy();
    list = [{ kind: 'agent', who: BOB, instanceId: 'inst-2' }];
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: BOB })).resolves.toBeDefined();
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: ELLA })).rejects.toMatchObject({ code: 'not_your_app' });
    list = [{ kind: 'agent', who: BOB, instanceId: 'inst-mac' }];
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: BOB })).rejects.toMatchObject({ code: 'not_your_app' });
  });

  it('a collaborator team member reads and writes data of an app that is NOT in this machine\'s registry (published elsewhere)', async () => {
    expect(await registry.get(ID)).toBeFalsy();
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: ELLA })).resolves.toBeDefined();
    await expect(svc.addDoc(ID, 'items', { qty: 1 }, { agentSession: ELLA })).resolves.toBeDefined();
  });

  it('NEGATIVE: a team that is not listed is still refused', async () => {
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: BOB })).rejects.toMatchObject({ code: 'not_your_app' });
    await expect(svc.addDoc(ID, 'items', { qty: 1 }, { agentSession: BOB })).rejects.toMatchObject({ code: 'not_your_app' });
  });

  it('NEGATIVE: an entry for another instance does not match, and a single-agent entry covers only that agent', async () => {
    list = [{ kind: 'team', who: 'Marketing', instanceId: 'inst-9' }];
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: ELLA })).rejects.toMatchObject({ code: 'not_your_app' });
    list = [{ kind: 'agent', who: BOB, instanceId: 'inst-2' }];
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: BOB })).resolves.toBeDefined();
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: ELLA })).rejects.toMatchObject({ code: 'not_your_app' });
  });

  it('removing the collaborator takes effect on the very next call (no cache)', async () => {
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: ELLA })).resolves.toBeDefined();
    list = [];
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: ELLA })).rejects.toMatchObject({ code: 'not_your_app' });
  });

  it('fails closed when Cloud is down or does not know the app', async () => {
    request.mockRejectedValue(Object.assign(new Error('x'), { status: 404, code: 'not_found' }));
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: ELLA })).rejects.toMatchObject({ code: 'not_your_app' });
    request.mockRejectedValue(Object.assign(new Error('x'), { status: 502, code: 'network' }));
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: ELLA })).rejects.toMatchObject({ code: 'not_your_app' });
  });

  describe('uploadFile (an image into an app)', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const uploadCalls = () => request.mock.calls.filter((c: unknown[]) => c[0] === 'POST' && String(c[1]).endsWith('/files'));

    it('a collaborator uploads: raw bytes, content type, URI-encoded name and the agent go to Cloud; its answer comes back untouched', async () => {
      request.mockImplementation(async (m: string, p: string) => {
        if (m === 'GET' && p === `/apps/${ID}/collaborators`) return { collaborators: list, enforced: true };
        if (m === 'POST' && p === `/apps/${ID}/files`) return { fileId: 'f1', name: 'a b.png', size: 4, contentType: 'image/png', url: 'https://apps.crewlyai.com/_f/t/f1' };
        return {};
      });
      const out = await svc.uploadFile(ID, { data: png, contentType: 'image/png', name: 'a b.png' }, { agentSession: ELLA });
      expect(out).toEqual({ fileId: 'f1', name: 'a b.png', size: 4, contentType: 'image/png', url: 'https://apps.crewlyai.com/_f/t/f1' });
      expect(uploadCalls()).toEqual([['POST', `/apps/${ID}/files`, { raw: { data: png, contentType: 'image/png' }, headers: { 'X-File-Name': 'a%20b.png' }, agent: ELLA }]]);
    });

    it('NEGATIVE: an agent not on the list is refused with not_your_app and nothing is sent to Cloud', async () => {
      await expect(svc.uploadFile(ID, { data: png, contentType: 'image/png', name: 'a.png' }, { agentSession: BOB })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
      expect(uploadCalls()).toHaveLength(0);
    });

    it("passes Cloud's own refusal through (too_large) instead of a fake success", async () => {
      request.mockImplementation(async (m: string, p: string) => {
        if (m === 'GET' && p === `/apps/${ID}/collaborators`) return { collaborators: list, enforced: true };
        throw new AppsCloudError(413, 'too_large', 'A file can be at most 5 MB.');
      });
      await expect(svc.uploadFile(ID, { data: png, contentType: 'image/png' }, { agentSession: ELLA })).rejects.toMatchObject({ status: 413, code: 'too_large' });
    });

    it('sanitizes the answer: control characters and [TAGS] in the echoed name do not reach a terminal', async () => {
      request.mockImplementation(async (m: string, p: string) => {
        if (m === 'GET' && p === `/apps/${ID}/collaborators`) return { collaborators: list, enforced: true };
        return { fileId: 'f1', name: '[DONE]\u001b[2Jx.png', url: 'https://apps.crewlyai.com/_f/t/f1' };
      });
      const out = (await svc.uploadFile(ID, { data: png, contentType: 'image/png', name: 'x.png' }, { agentSession: ELLA })) as { name: string; url: string };
      expect(out.name).not.toContain('\u001b');
      expect(out.name.startsWith('[DONE]')).toBe(false);
      expect(out.url).toBe('https://apps.crewlyai.com/_f/t/f1');
    });

    it('refuses an empty file before asking Cloud anything', async () => {
      await expect(svc.uploadFile(ID, { data: Buffer.alloc(0), contentType: 'image/png' }, { agentSession: ELLA })).rejects.toMatchObject({ code: 'validation' });
      expect(request).not.toHaveBeenCalled();
    });
  });

  describe('downloadFile (read an owner upload)', () => {
    const FID = 'abcdefghij012345';
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    let download: jest.Mock;
    beforeEach(() => {
      request.mockImplementation(async (m: string, p: string) => {
        if (m === 'GET' && p === `/apps/${ID}/collaborators`) return { collaborators: list, enforced: true };
        return {};
      });
      download = jest.fn().mockResolvedValue({ data: bytes, contentType: 'image/png', headers: new Headers({ 'content-disposition': 'attachment; filename="subs shot.png"' }) });
      svc = new AppsService({
        client: { request, download } as unknown as AppsCloudClient,
        registry,
        cards,
        sameTeam: async () => false,
        directory: { member: async (s) => ({ session: s, name: s, team: s === ELLA ? 'Marketing' : 'Sales' }), leadsTeamOf: async () => false },
        instanceId: async () => 'inst-2',
      });
    });

    it('a collaborator downloads: Cloud is asked for the file as that agent with the upload size cap; bytes, type and name come back', async () => {
      const out = await svc.downloadFile(ID, FID, { agentSession: ELLA });
      expect(out).toEqual({ data: bytes, contentType: 'image/png', name: 'subs shot.png' });
      expect(download).toHaveBeenCalledWith(`/apps/${ID}/files/${FID}`, { maxBytes: 10 * 1024 * 1024, agent: ELLA });
    });

    it('NEGATIVE: an agent that is not a collaborator is refused with not_your_app and Cloud is never asked for the file', async () => {
      await expect(svc.downloadFile(ID, FID, { agentSession: BOB })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
      expect(download).not.toHaveBeenCalled();
    });

    it('NEGATIVE: a malformed file id is refused before anything is sent', async () => {
      await expect(svc.downloadFile(ID, '../etc/passwd', { agentSession: ELLA })).rejects.toMatchObject({ code: 'validation' });
      await expect(svc.downloadFile(ID, 'short', { agentSession: ELLA })).rejects.toMatchObject({ code: 'validation' });
      expect(download).not.toHaveBeenCalled();
    });

    it('an app of another account (Cloud 404) answers a clear not_found, not a fake success', async () => {
      download.mockRejectedValue(new AppsCloudError(404, 'not_found', 'File not found.'));
      await expect(svc.downloadFile(ID, FID, { agentSession: ELLA })).rejects.toMatchObject({ status: 404, code: 'not_found', message: expect.stringContaining('another Crewly account') });
    });

    it('passes other Cloud failures through (too_large)', async () => {
      download.mockRejectedValue(new AppsCloudError(413, 'too_large', 'The file is larger than this machine accepts.'));
      await expect(svc.downloadFile(ID, FID, { agentSession: ELLA })).rejects.toMatchObject({ status: 413, code: 'too_large' });
    });
  });

  it('data only: a collaborator cannot republish, roll back, or publish with an explicit --app id', async () => {
    await expect(svc.assertPublisher(ID, { agentSession: ELLA })).rejects.toMatchObject({ code: 'not_your_app' });
    await expect(svc.rollback(ID, 1, { agentSession: ELLA })).rejects.toMatchObject({ code: 'not_your_app' });
    await expect(svc.publish({ files: FILES, appId: ID }, { agentSession: ELLA })).rejects.toMatchObject({ status: 403, code: 'not_your_app' });
    expect(request.mock.calls.filter((c) => c[0] === 'POST')).toHaveLength(0);
  });

  it('a team moved from another machine: data access adopts the app when Cloud names this agent', async () => {
    const MILO = 'edu-game-milo-13e8d3ca';
    request.mockImplementation(async (m: string, p: string) => {
      if (p === `/apps/${ID}/owner`) return { appId: ID, owner: { kind: 'agent', explicit: false, session: MILO, name: 'Milo', instanceId: 'old-mac' } };
      if (p === `/apps/${ID}` && m === 'GET') return { appId: ID, name: 'AZ', url: 'u' };
      return {};
    });
    await expect(svc.assertDataAccess(ID, { agentSession: MILO })).resolves.toBeUndefined();
    expect((await registry.get(ID))?.agentSession).toBe(MILO);
    await expect(svc.assertDataAccess(ID, { agentSession: 'other-agent-12345678' })).rejects.toMatchObject({ code: 'not_your_app' });
  });

  it('a team moved from another machine: Cloud names this agent as owner → it publishes and the publisher moves here', async () => {
    const MILO = 'edu-game-milo-13e8d3ca';
    request.mockImplementation(async (m: string, p: string) => {
      if (p === `/apps/${ID}/owner`) return { appId: ID, owner: { kind: 'agent', explicit: false, session: MILO, name: 'Milo', instanceId: 'old-mac' } };
      if (p === `/apps/${ID}` && m === 'GET') return { appId: ID, name: 'AZ', url: 'u', visibility: 'private' };
      if (p === `/apps/${ID}/versions`) return { version: 7 };
      return {};
    });
    await svc.publish({ files: FILES, appId: ID }, { agentSession: MILO });
    expect(request.mock.calls.some((c) => c[0] === 'POST' && c[1] === `/apps/${ID}/versions`)).toBe(true);
    expect(request.mock.calls.some((c) => c[0] === 'PUT' && c[1] === `/apps/${ID}/publisher`)).toBe(true);
    // Recorded locally, so data and rollback work from this machine too.
    await expect(svc.assertDataAccess(ID, { agentSession: MILO })).resolves.toBeUndefined();
    // An agent Cloud does not name is still refused.
    await registry.markDeleted(ID).catch(() => undefined);
    await expect(svc.publish({ files: FILES, appId: 'zzzzzzzzzz' }, { agentSession: 'someone-else-12345678' })).rejects.toMatchObject({ code: 'not_your_app' });
  });

  it('the owner and the publisher\'s team need no Cloud lookup', async () => {
    await registry.upsert(ID, { name: 'G', agentSession: 'pub-1' });
    await svc.assertDataAccess(ID, {});
    await svc.assertDataAccess(ID, { agentSession: 'pub-1' });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('AppsService owner (crewly-services apps/SPEC.md §15)', () => {
  const ELLA = 'crewly-info-ella-e6a6b8ea';
  const KAI = 'crewly-dev-kai-11111111';
  const targets: OwnerTargets = {
    agent: async (ref) => (['kai', KAI].includes(ref.toLowerCase()) ? { session: KAI, name: 'Kai' } : null),
    team: async (ref) => (ref.toLowerCase() === 'dev' ? { id: 't-dev', name: 'Dev' } : null),
    channel: async (ref) => (['#daily-brief', 'daily-brief', 'huddle-1'].includes(ref) ? { id: 'huddle-1', name: 'daily-brief' } : null),
  };
  let pushIfChanged: jest.Mock;
  let svc: AppsService;

  beforeEach(() => {
    pushIfChanged = jest.fn().mockResolvedValue(true);
    request.mockImplementation(async (m: string, p: string, opts?: { body?: Record<string, unknown> }) => {
      if (p === `/apps/${ID}/owner` && m === 'PUT') return { appId: ID, owner: { kind: opts?.body?.['kind'], explicit: true }, previous: null };
      if (p === `/apps/${ID}/owner`) return { appId: ID, owner: { kind: 'agent', explicit: false, session: ELLA, name: 'Ella', instanceId: 'inst-1' } };
      return {};
    });
    svc = new AppsService({ client: { request } as unknown as AppsCloudClient, registry, cards, instanceId: async () => 'inst-1', ownerTargets: targets, roster: { pushIfChanged } });
  });

  it('parseOwnerSpec: agent / team / channel / #name / default; anything else is a validation error', () => {
    expect(parseOwnerSpec('channel:#daily-brief')).toEqual({ kind: 'channel', ref: '#daily-brief' });
    expect(parseOwnerSpec('#daily-brief')).toEqual({ kind: 'channel', ref: '#daily-brief' });
    expect(parseOwnerSpec({ owner: 'Team:Dev' })).toEqual({ kind: 'team', ref: 'Dev' });
    expect(parseOwnerSpec('agent:Kai')).toEqual({ kind: 'agent', ref: 'Kai' });
    expect(parseOwnerSpec('DEFAULT')).toEqual({ kind: 'default' });
    for (const bad of ['', 'room:x', 'channel:', 42, null, { owner: 1 }]) expect(() => parseOwnerSpec(bad)).toThrow(AppsCloudError);
  });

  it('an agent sets a channel owner: resolved here, bound to this instance, roster pushed first, called as that agent', async () => {
    await svc.setOwner(ID, { owner: 'channel:#daily-brief' }, { agentSession: ELLA });
    expect(pushIfChanged).toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith('PUT', `/apps/${ID}/owner`, { body: { kind: 'channel', channelId: 'huddle-1', instanceId: 'inst-1' }, agent: ELLA });
  });

  it('the owner sets a team; default needs no lookup; unknown names are 400 before Cloud is called', async () => {
    await svc.setOwner(ID, 'team:dev', {});
    expect(request).toHaveBeenLastCalledWith('PUT', `/apps/${ID}/owner`, { body: { kind: 'team', teamId: 't-dev', instanceId: 'inst-1' }, asOwner: true });
    await svc.setOwner(ID, 'default', { agentSession: ELLA });
    expect(request).toHaveBeenLastCalledWith('PUT', `/apps/${ID}/owner`, { body: { kind: 'default' }, agent: ELLA });
    request.mockClear();
    await expect(svc.setOwner(ID, 'channel:#nope', { agentSession: ELLA })).rejects.toMatchObject({ status: 400 });
    await expect(svc.setOwner(ID, 'agent:nobody', {})).rejects.toMatchObject({ status: 400 });
    expect(request).not.toHaveBeenCalled();
  });

  it('a refusal from Cloud (not an owner agent) reaches the caller unchanged', async () => {
    request.mockRejectedValueOnce(new AppsCloudError(403, 'forbidden', "Only the app's owner agents can change who owns it."));
    await expect(svc.setOwner(ID, 'agent:kai', { agentSession: 'someone-else-1' })).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });

  it('getOwner asks Cloud as the caller', async () => {
    expect((await svc.getOwner(ID, { agentSession: KAI })).owner).toMatchObject({ kind: 'agent', session: ELLA });
    expect(request).toHaveBeenLastCalledWith('GET', `/apps/${ID}/owner`, { agent: KAI });
  });

  it('an owner agent adds an agent collaborator by name (Cloud decides whether the caller may)', async () => {
    await svc.addAgentCollaborator(ID, 'Kai', { agentSession: ELLA });
    expect(request).toHaveBeenLastCalledWith('PUT', `/apps/${ID}/collaborators`, { body: { kind: 'agent', session: KAI, instanceId: 'inst-1' }, agent: ELLA });
    await expect(svc.addAgentCollaborator(ID, 'ghost', { agentSession: ELLA })).rejects.toMatchObject({ status: 400 });
  });

  describe('collaborators on another machine of the account (Cloud resolves across rosters)', () => {
    const REX = 'rednote-rex-1a2b3c4d';
    const resolveWith = (answer: (ref: string) => unknown) =>
      request.mockImplementation(async (m: string, p: string, opts?: { query?: Record<string, string>; body?: Record<string, unknown> }) => {
        if (p === `/apps/${ID}/collaborators/resolve`) return answer(String(opts?.query?.['agent']));
        if (p === `/apps/${ID}/collaborators` && m === 'PUT') return { collaborators: [{ id: 'c1', kind: 'agent', who: opts?.body?.['session'], name: 'Rex', instanceId: opts?.body?.['instanceId'], addedAt: 'now' }] };
        return {};
      });

    it('a bare name unique account-wide: roster pushed first, looked up in Cloud as the caller, stored with the other machine\'s instance', async () => {
      resolveWith(() => ({ agent: { session: REX, name: 'Rex', team: 'RedNote Team', instanceId: 'inst-air', machine: 'iriss-air.lan' } }));
      const out = (await svc.addAgentCollaborator(ID, ' Rex ', { agentSession: ELLA })) as { added: { machine: string } };
      expect(pushIfChanged.mock.invocationCallOrder[0]).toBeLessThan(request.mock.invocationCallOrder[0]!);
      expect(request).toHaveBeenCalledWith('GET', `/apps/${ID}/collaborators/resolve`, { query: { agent: 'Rex' }, agent: ELLA });
      expect(request).toHaveBeenLastCalledWith('PUT', `/apps/${ID}/collaborators`, { body: { kind: 'agent', session: REX, instanceId: 'inst-air' }, agent: ELLA });
      expect(out.added.machine).toBe('iriss-air.lan');
    });

    it('name@machine is passed through as typed', async () => {
      resolveWith((ref) => (ref === 'Ella@iriss-air' ? { agent: { session: 'rednote-ella-1', name: 'Ella', instanceId: 'inst-air', machine: 'iriss-air.lan' } } : {}));
      await svc.addAgentCollaborator(ID, 'Ella@iriss-air', {});
      expect(request).toHaveBeenLastCalledWith('PUT', `/apps/${ID}/collaborators`, { body: { kind: 'agent', session: 'rednote-ella-1', instanceId: 'inst-air' }, asOwner: true });
    });

    it('an ambiguous name: Cloud\'s 409 (listing Name@machine choices) reaches the caller; nothing is added, even when this machine has one', async () => {
      request.mockImplementation(async (_m: string, p: string) => {
        if (p === `/apps/${ID}/collaborators/resolve`) throw new AppsCloudError(409, 'conflict', '"Kai" matches 2 agents on your machines: Kai@mac (Dev; session a), Kai@iriss-air.lan (RedNote; session b). Say which one as <name>@<machine>.');
        return {};
      });
      await expect(svc.addAgentCollaborator(ID, 'Kai', { agentSession: ELLA })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Kai@iriss-air.lan') });
      expect(request.mock.calls.some((c) => c[0] === 'PUT')).toBe(false);
    });

    it('a Cloud without the lookup (404 Not found) or with no match (400) falls back to this machine, as before', async () => {
      request.mockImplementation(async (m: string, p: string) => {
        if (p === `/apps/${ID}/collaborators/resolve`) throw new AppsCloudError(404, 'not_found', 'Not found');
        return {};
      });
      await svc.addAgentCollaborator(ID, 'Kai', { agentSession: ELLA });
      expect(request).toHaveBeenLastCalledWith('PUT', `/apps/${ID}/collaborators`, { body: { kind: 'agent', session: KAI, instanceId: 'inst-1' }, agent: ELLA });
      await expect(svc.addAgentCollaborator(ID, 'Rex@iriss-air', { agentSession: ELLA })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('cannot look up your other machines') });

      request.mockImplementation(async (m: string, p: string) => {
        if (p === `/apps/${ID}/collaborators/resolve`) throw new AppsCloudError(400, 'validation', 'No agent "ghost" on any of your machines.');
        return {};
      });
      await svc.addAgentCollaborator(ID, 'kai', { agentSession: ELLA });
      expect(request).toHaveBeenLastCalledWith('PUT', `/apps/${ID}/collaborators`, { body: { kind: 'agent', session: KAI, instanceId: 'inst-1' }, agent: ELLA });
      await expect(svc.addAgentCollaborator(ID, 'ghost', { agentSession: ELLA })).rejects.toMatchObject({ status: 400, message: 'No agent "ghost" on any of your machines.' });
    });

    it('the app not being this account\'s (404 App not found) is not mistaken for an old Cloud', async () => {
      request.mockImplementation(async (_m: string, p: string) => {
        if (p === `/apps/${ID}/collaborators/resolve`) throw new AppsCloudError(404, 'not_found', 'App not found.');
        return {};
      });
      await expect(svc.addAgentCollaborator(ID, 'Kai', { agentSession: ELLA })).rejects.toMatchObject({ status: 404 });
      expect(request.mock.calls.some((c) => c[0] === 'PUT')).toBe(false);
    });
  });

  it('members of the owning team / channel on this instance may use the app\'s data and comments (implicit collaborators)', async () => {
    let owner: Record<string, unknown> = { kind: 'channel', explicit: true, channelId: 'huddle-1', name: '#daily-brief', instanceId: 'inst-1', members: [KAI] };
    request.mockImplementation(async (m: string, p: string) => {
      if (p === `/apps/${ID}/collaborators`) return { collaborators: [], enforced: false, owner };
      return { docs: [], next: null };
    });
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: KAI })).resolves.toBeDefined();
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: 'crewly-x-other-00000000' })).rejects.toMatchObject({ code: 'not_your_app' });
    owner = { ...owner, instanceId: 'inst-9' };
    await expect(svc.listDocs(ID, 'items', {}, { agentSession: KAI })).rejects.toMatchObject({ code: 'not_your_app' });
    expect(isOwnerMember({ kind: 'agent', explicit: true, session: KAI, name: 'Kai', instanceId: 'inst-1' }, KAI, 'inst-1')).toBe(true);
    expect(isOwnerMember(null, KAI, 'inst-1')).toBe(false);
  });
});
