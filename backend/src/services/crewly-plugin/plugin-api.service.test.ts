/**
 * Tests for the plugin API service: list merge, registry failure, version pin,
 * jobs, owner picker and the requirement check runner.
 */
import { PluginApiService, PluginApiError, defaultRunToolCheck, PLUGIN_JOBS_KEPT, type PluginApiDeps } from './plugin-api.service.js';
import type { InstalledItemRecord, InstalledItemsManifest } from '../../types/marketplace.types.js';
import type { PluginRegistryItem } from './plugin-manifest.types.js';

const item = (over: Partial<PluginRegistryItem> = {}): PluginRegistryItem => ({
  id: 'clip-board', type: 'plugin', name: 'Clip board', description: 'd', version: '1.1.0', author: 'Crewly', category: 'tools',
  source: 'plugins/clip-board', metadata: { platforms: ['all'], includesSkills: ['a', 'b'], hasUi: true, spendsMoney: false },
  assets: { archive: 'x', checksum: 'c1', sizeBytes: 1 },
  ...over,
} as unknown as PluginRegistryItem);

const manifestJson = (version: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  id: 'clip-board', name: 'Clip board', description: 'd', version, author: 'Crewly', category: 'tools',
  skills: [{ id: 'a', version: '1.0.0', required: true }, { id: 'b', version: '1.0.0', required: false }],
  ui: { title: 'Clip board' }, ...extra,
});

function rec(over: Partial<InstalledItemRecord>): InstalledItemRecord {
  return { id: 'x', type: 'skill', name: 'x', version: '1.0.0', installedAt: 't', installPath: '/p', checksum: 'c', ...over } as InstalledItemRecord;
}

function make(over: Partial<PluginApiDeps> = {}, installed: InstalledItemRecord[] = []) {
  const store: InstalledItemsManifest = { items: installed } as unknown as InstalledItemsManifest;
  const deps: PluginApiDeps = {
    fetchRegistry: async () => ({ items: [item()], error: null }),
    fetchFile: async () => Buffer.from(manifestJson('1.1.0', { requires: { tools: [{ name: 'node', check: 'node --version' }, { name: 'odd', check: 'rm -rf /' }] } })),
    loadManifest: async () => store,
    saveManifest: jest.fn(async () => undefined),
    readInstalledManifest: async () => null,
    isSignedIn: () => true,
    runToolCheck: async (c) => (c.startsWith('node') ? true : null),
    install: jest.fn(async () => ({ success: true, message: 'ok' })),
    uninstall: jest.fn(async () => ({ success: true, message: 'gone' })),
    sidecarDeps: () => ({} as never),
    ...over,
  };
  return { svc: new PluginApiService(deps), deps, store };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('PluginApiService.list', () => {
  it('shows skill states for none, yours, brought and edited', async () => {
    const { svc } = make({}, [
      rec({ id: 'a', installedBy: 'plugin', plugin: 'clip-board' } as never),
      rec({ id: 'b' }),
    ]);
    const { plugins, signedIn, registryError } = await svc.list();
    expect(signedIn).toBe(true);
    expect(registryError).toBeNull();
    expect(plugins[0].skills.map((s) => s.state)).toEqual(['brought_by_plugin', 'yours_already']);
    const m = make({}, [rec({ id: 'a', modified: true } as never)]);
    expect((await m.svc.list()).plugins[0].skills[0].state).toBe('edited_by_you');
    const n = make();
    expect((await n.svc.list()).plugins[0].skills.map((s) => s.state)).toEqual(['not_installed', 'not_installed']);
  });

  it('checks requirements without running unsafe commands', async () => {
    const { svc } = make();
    const [p] = (await svc.list()).plugins;
    expect(p.requirements).toEqual([{ name: 'node', status: 'ok' }, { name: 'odd', status: 'unchecked' }]);
    expect(p.sidecar?.appId).toBeNull();
  });

  it('reports an update with the permissions it adds', async () => {
    const { svc } = make({
      readInstalledManifest: async () => JSON.parse(manifestJson('1.0.0', { permissions: {} })),
      fetchFile: async () => Buffer.from(manifestJson('1.1.0', { permissions: { network: ['example.com'] } })),
    }, [rec({ id: 'clip-board', type: 'plugin', version: '1.0.0', pluginAppId: 'app1', ownerTeam: 'ops' } as never)]);
    const [p] = (await svc.list()).plugins;
    expect(p.installedVersion).toBe('1.0.0');
    expect(p.updateAvailable).toBe(true);
    expect(p.permissionsAdded.length).toBeGreaterThan(0);
    expect(p.sidecar).toMatchObject({ appId: 'app1', ownerTeam: 'ops' });
  });

  it('returns installed plugins with a registryError when the registry cannot be read', async () => {
    const { svc } = make({ fetchRegistry: async () => ({ items: [], error: 'Registry returned 503' }) },
      [rec({ id: 'clip-board', type: 'plugin', version: '1.0.0' } as never)]);
    const res = await svc.list();
    expect(res.registryError).toContain('503');
    expect(res.plugins).toHaveLength(1);
    expect(res.plugins[0]).toMatchObject({ inRegistry: false, installedVersion: '1.0.0', updateAvailable: false });
  });
});

describe('PluginApiService.get', () => {
  it('404s an unknown id', async () => {
    const { svc } = make();
    await expect(svc.get('nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('install and uninstall jobs', () => {
  it('refuses a version the registry has moved past, writing nothing', async () => {
    const { svc, deps } = make();
    await expect(svc.startInstall('clip-board', { version: '1.0.0' })).rejects.toMatchObject({ status: 409, code: 'version_moved' });
    expect(deps.install).not.toHaveBeenCalled();
  });

  it('404s an unknown id and requires a version', async () => {
    const { svc, deps } = make();
    await expect(svc.startInstall('nope', { version: '1.1.0' })).rejects.toMatchObject({ status: 404 });
    await expect(svc.startInstall('clip-board', {})).rejects.toMatchObject({ status: 400 });
    expect(deps.install).not.toHaveBeenCalled();
  });

  it('runs an install as a job and keeps the full result', async () => {
    const { svc, deps } = make({ install: jest.fn(async () => ({ success: true, message: 'ok', publishPending: true })) });
    const job = await svc.startInstall('clip-board', { version: '1.1.0', ownerTeam: 'ops' });
    expect(job.state).toBe('running');
    expect(deps.install).toHaveBeenCalledWith(expect.objectContaining({ id: 'clip-board' }), { ownerTeam: 'ops' });
    await tick();
    const done = svc.getJob(job.jobId);
    expect(done.state).toBe('done');
    expect(done.result).toMatchObject({ publishPending: true });
    expect(done.finishedAt).not.toBeNull();
  });

  it('marks a failed install failed with its message', async () => {
    const { svc } = make({ install: async () => ({ success: false, message: 'checksum mismatch' }) });
    const job = await svc.startInstall('clip-board', { version: '1.1.0' });
    await tick();
    expect(svc.getJob(job.jobId)).toMatchObject({ state: 'failed', error: 'checksum mismatch' });
  });

  it('turns a thrown install into a failed job', async () => {
    const { svc } = make({ install: async () => { throw new Error('boom'); } });
    const job = await svc.startInstall('clip-board', { version: '1.1.0' });
    await tick();
    expect(svc.getJob(job.jobId)).toMatchObject({ state: 'failed', error: 'boom' });
  });

  it('keeps a skipped update visible in the result', async () => {
    const { svc } = make({ install: async () => ({ success: false, skipped: true, message: 'You edited a skill' } as never) });
    const job = await svc.startInstall('clip-board', { version: '1.1.0' });
    await tick();
    const j = svc.getJob(job.jobId);
    expect(j.result).toMatchObject({ skipped: true });
  });

  it('allows one running job per plugin', async () => {
    let release: () => void = () => undefined;
    const { svc } = make({ install: () => new Promise((r) => { release = () => r({ success: true, message: 'ok' }); }) });
    await svc.startInstall('clip-board', { version: '1.1.0' });
    await expect(svc.startInstall('clip-board', { version: '1.1.0' })).rejects.toMatchObject({ status: 409, code: 'busy' });
    release();
    await tick();
    await expect(svc.startInstall('clip-board', { version: '1.1.0' })).resolves.toBeDefined();
  });

  it('uninstalls only an installed plugin and defaults deleteData to false', async () => {
    const { svc, deps } = make();
    await expect(svc.startUninstall('clip-board', {})).rejects.toMatchObject({ status: 404 });
    expect(deps.uninstall).not.toHaveBeenCalled();
    const m = make({}, [rec({ id: 'clip-board', type: 'plugin' } as never)]);
    await m.svc.startUninstall('clip-board', {});
    expect(m.deps.uninstall).toHaveBeenCalledWith('clip-board', { deleteData: false });
    await expect(m.svc.startUninstall('clip-board', { deleteData: 'yes' })).rejects.toMatchObject({ status: 400 });
  });

  it('404s an unknown job and prunes old finished jobs', async () => {
    let n = 0;
    const { svc } = make({ idFactory: () => `j${n++}`, now: () => n });
    expect(() => svc.getJob('zz')).toThrow(PluginApiError);
    for (let i = 0; i < PLUGIN_JOBS_KEPT + 5; i++) { await svc.startInstall('clip-board', { version: '1.1.0' }); await tick(); }
    expect(() => svc.getJob('j0')).toThrow(PluginApiError);
  });
});

describe('PluginApiService.setOwner', () => {
  it('rejects a bad body, an uninstalled plugin and a plugin with no board', async () => {
    const { svc } = make();
    await expect(svc.setOwner('clip-board', {})).rejects.toMatchObject({ status: 400 });
    await expect(svc.setOwner('clip-board', { ownerTeam: 'ops' })).rejects.toMatchObject({ status: 404 });
    const m = make({}, [rec({ id: 'clip-board', type: 'plugin' } as never)]);
    await expect(m.svc.setOwner('clip-board', { ownerTeam: 'ops' })).rejects.toMatchObject({ status: 409, code: 'no_board' });
    expect(m.deps.saveManifest).not.toHaveBeenCalled();
  });
});

describe('defaultRunToolCheck', () => {
  it('runs safe checks and refuses anything else', async () => {
    await expect(defaultRunToolCheck('command -v node')).resolves.toBe(true);
    await expect(defaultRunToolCheck('command -v no-such-tool-xyz')).resolves.toBe(false);
    await expect(defaultRunToolCheck('node --version')).resolves.toBe(true);
    await expect(defaultRunToolCheck('rm -rf /')).resolves.toBeNull();
    await expect(defaultRunToolCheck('node; echo hi')).resolves.toBeNull();
    await expect(defaultRunToolCheck('$(whoami)')).resolves.toBeNull();
  });
});
