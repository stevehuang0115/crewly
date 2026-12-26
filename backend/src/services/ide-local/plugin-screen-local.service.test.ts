import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import type { InstalledItemRecord } from '../../types/marketplace.types.js';
import { PluginScreenLocalService, PluginScreenError, screenContentCsp, screenShellCsp, withScreenSdk } from './plugin-screen-local.service.js';

const APP = 'abcdefghjk';

describe('PluginScreenLocalService', () => {
  let dir: string;
  let now: number;
  let n: number;
  const apps = jest.fn();
  const ownerWrote = jest.fn();
  let records: InstalledItemRecord[];
  const build = (): PluginScreenLocalService =>
    new PluginScreenLocalService({
      installed: async () => records,
      apps,
      ownerWrote,
      packageRoot: () => path.join(dir, 'pkg'),
      now: () => now,
      random: (bytes) => Buffer.alloc(bytes, ++n),
    });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'plugin-screen-'));
    const install = path.join(dir, 'plugin');
    mkdirSync(path.join(install, 'ui', 'img'), { recursive: true });
    mkdirSync(path.join(dir, 'pkg', 'config', 'plugin-kit'), { recursive: true });
    writeFileSync(path.join(install, 'plugin.json'), JSON.stringify({ id: 'work-queue', ui: { entry: 'ui/index.html', title: 'Work Queue' }, permissions: { ui: { appData: ['items', 'bad name'] } } }));
    writeFileSync(path.join(install, 'ui', 'index.html'), '<!doctype html><html><head><title>x</title></head><body></body></html>');
    writeFileSync(path.join(install, 'ui', 'img', 'a.svg'), '<svg/>');
    writeFileSync(path.join(install, 'ui', 'notes.txt'), 'x');
    writeFileSync(path.join(install, 'secret.json'), '{"k":1}');
    symlinkSync(path.join(install, 'secret.json'), path.join(install, 'ui', 'link.json'));
    writeFileSync(path.join(dir, 'pkg', 'config', 'plugin-kit', 'crewly-kit.js'), '/* kit */');
    records = [{ id: 'work-queue', type: 'plugin', name: 'Work Queue', version: '0.1.0', installedAt: '', installPath: install, pluginAppId: APP } as InstalledItemRecord];
    now = Date.parse('2026-12-26T12:00:00.000Z');
    n = 0;
    apps.mockReset();
    ownerWrote.mockReset();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('opens the screen of an installed plugin and nothing else', async () => {
    const s = build();
    const opened = await s.openScreen(APP);
    expect(opened.expiresAt).toBe('2026-12-27T00:00:00.000Z');
    expect(s.session(APP, opened.key)).toMatchObject({ appId: APP, pluginId: 'work-queue', title: 'Work Queue', entry: 'index.html', collections: ['items'] });
    await expect(s.openScreen('zzzzzzzzzz')).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(s.openScreen('../../etc')).rejects.toMatchObject({ status: 400 });
    expect(() => s.session('zzzzzzzzzz', opened.key)).toThrow(PluginScreenError);
    expect(() => s.session(APP, 'nope')).toThrow(PluginScreenError);
    now += 12 * 60 * 60 * 1000;
    expect(() => s.session(APP, opened.key)).toThrow(/no longer open/);
  });

  it('serves the plugin\'s own files with Crewly\'s script first in a page, the kit beside them, and nothing outside the folder', async () => {
    const s = build();
    const session = s.session(APP, (await s.openScreen(APP)).key);
    const entry = await s.file(session, '');
    expect(entry.contentType).toBe('text/html');
    expect(entry.data.toString()).toContain('<head><script src="_crewly/sdk.js"></script><title>');
    expect((await s.file(session, 'img/a.svg')).contentType).toBe('image/svg+xml');
    expect((await s.file(session, 'crewly-kit/crewly-kit.js')).data.toString()).toBe('/* kit */');
    for (const bad of ['../plugin.json', 'img/../../plugin.json', '/etc/passwd', 'notes.txt', 'link.json', 'missing.js', 'crewly-kit/other.js', 'img//a.svg']) {
      await expect(s.file(session, bad)).rejects.toMatchObject({ status: 404 });
    }
  });

  it('reads and writes only the collections the plugin declares, and notes each write as the owner\'s', async () => {
    const s = build();
    const session = s.session(APP, (await s.openScreen(APP)).key);
    apps.mockResolvedValueOnce({ docs: [] });
    await expect(s.list(session, 'items', { limit: '200' })).resolves.toEqual({ docs: [] });
    expect(apps).toHaveBeenLastCalledWith('GET', `/apps/${APP}/data/items`, { query: { limit: 200, after: undefined } });
    apps.mockResolvedValueOnce({ id: 'a1', rev: 4, data: { answer: 'Ship it' } });
    await s.write(session, 'PATCH', 'items', 'a1', { data: { answer: 'Ship it' }, ifRev: 3 });
    expect(apps).toHaveBeenLastCalledWith('PATCH', `/apps/${APP}/data/items/a1`, { body: { data: { answer: 'Ship it' }, ifRev: 3 } });
    expect(ownerWrote).toHaveBeenLastCalledWith(APP, { collection: 'items', docId: 'a1', rev: 4 });
    apps.mockResolvedValueOnce({ id: 'new1', rev: 1, data: {} });
    await s.write(session, 'POST', 'items', undefined, { data: {} });
    expect(ownerWrote).toHaveBeenLastCalledWith(APP, { collection: 'items', docId: 'new1', rev: 1 });
    apps.mockResolvedValueOnce(undefined);
    await expect(s.write(session, 'DELETE', 'items', 'a1', undefined)).resolves.toEqual({ deleted: true });
    expect(ownerWrote).toHaveBeenLastCalledWith(APP, { collection: 'items', docId: 'a1', deleted: true });

    const calls = apps.mock.calls.length;
    expect(() => s.list(session, 'secrets', {})).toThrow(/does not declare/);
    await expect(s.write(session, 'PUT', 'items', '..', { data: {} })).rejects.toMatchObject({ status: 400 });
    await expect(s.write(session, 'PUT', 'items', 'a1', { data: 'x' })).rejects.toMatchObject({ status: 400 });
    await expect(s.write(session, 'PATCH', 'items', 'a1', { data: {}, ifRev: -1 })).rejects.toMatchObject({ status: 400 });
    expect(apps.mock.calls.length).toBe(calls);
  });

  it('a failed write is not noted as the owner\'s', async () => {
    const s = build();
    const session = s.session(APP, (await s.openScreen(APP)).key);
    apps.mockRejectedValueOnce(new Error('conflict'));
    await expect(s.write(session, 'PUT', 'items', 'a1', { data: {} })).rejects.toThrow('conflict');
    expect(ownerWrote).not.toHaveBeenCalled();
  });

  it('passes on only data changes of the declared collections', async () => {
    const s = build();
    const session = s.session(APP, (await s.openScreen(APP)).key);
    apps.mockResolvedValueOnce({ seq: 9, changes: [] });
    await expect(s.changes(session, undefined)).resolves.toEqual({ changes: [], seq: 9 });
    expect(apps).toHaveBeenLastCalledWith('GET', `/apps/${APP}/changes`, {});
    const mine = { seq: 10, kind: 'data', collection: 'items', docId: 'a1' };
    apps.mockResolvedValueOnce({ seq: 12, changes: [mine, { seq: 11, kind: 'data', collection: 'other' }, { seq: 12, kind: 'comment' }] });
    await expect(s.changes(session, '9')).resolves.toEqual({ changes: [mine], seq: 12 });
    expect(apps).toHaveBeenLastCalledWith('GET', `/apps/${APP}/changes`, { query: { since: 9, wait: 0 } });
  });
});

describe('screen rules', () => {
  it('keeps a screen without an origin and without a network', () => {
    const csp = screenContentCsp('http://localhost:8787');
    expect(csp.startsWith('sandbox allow-scripts;')).toBe(true);
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain('frame-ancestors http://localhost:8787');
    expect(screenShellCsp('http://localhost:8787')).toContain('frame-ancestors http://localhost:8787');
  });

  it('puts the script first wherever the page starts', () => {
    expect(withScreenSdk('<html><head lang="en"><meta></head></html>', 's.js')).toBe('<html><head lang="en"><script src="s.js"></script><meta></head></html>');
    expect(withScreenSdk('<!DOCTYPE html><p>x</p>', 's.js')).toBe('<!DOCTYPE html><script src="s.js"></script><p>x</p>');
    expect(withScreenSdk('<p>x</p>', 's.js')).toBe('<script src="s.js"></script><p>x</p>');
  });
});
