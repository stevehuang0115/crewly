/**
 * Tests for the plugin API service: list merge, registry failure, version pin,
 * jobs, owner picker and the requirement check runner.
 */
import { mkdtempSync, writeFileSync, chmodSync, existsSync, rmSync, mkdirSync } from 'fs';
import { treeHash } from '../../../../config/plugins/tree-hash.js';
import { tmpdir, homedir } from 'os';
import path from 'path';
import { PluginApiService, PluginApiError, defaultRunToolCheck, realSkillFolderHooks, PLUGIN_JOBS_KEPT, type PluginApiDeps } from './plugin-api.service.js';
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
    expect((p.permissionsAdded as string[]).length).toBeGreaterThan(0);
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

describe('PluginApiService.list board fields', () => {
  it('adds licence, official, openUrl and manifestError without changing the other answers', async () => {
    const { svc } = make({}, [rec({ id: 'clip-board', type: 'plugin', version: '1.0.0', pluginAppId: 'app1' } as never)]);
    const res = await svc.list();
    const p = res.plugins.find((x) => x.id === 'clip-board');
    expect(p).toMatchObject({ official: true, openUrl: 'https://apps.crewlyai.com/app1', manifestError: null });
    expect(typeof p?.license === 'string' || p?.license === null).toBe(true);
  });

  it('says why the manifest could not be read, and has no openUrl before a board exists', async () => {
    const { svc } = make({ fetchFile: async () => { throw new Error('offline'); } }, []);
    const res = await svc.list();
    expect(res.plugins[0].manifestError).toContain('could not');
    expect(res.plugins[0].openUrl).toBeNull();
  });
});

describe('PluginApiService.list with bad data', () => {
  const twoPlugins = (badManifest: string) => {
    const bad = item({ id: 'bad-one', source: 'plugins/bad-one' });
    return make({
      fetchRegistry: async () => ({ items: [item(), bad], error: null }),
      fetchFile: async (rel) => Buffer.from(rel.includes('bad-one') ? badManifest : manifestJson('1.1.0')),
    });
  };
  it.each([
    ['skills:[null]', JSON.stringify({ skills: [null] })],
    ['requires.tools:{}', JSON.stringify({ skills: [], requires: { tools: {} } })],
    ['requires.tools:[null]', JSON.stringify({ skills: [], requires: { tools: [null] } })],
    ['check:5', JSON.stringify({ skills: [], requires: { tools: [{ name: 'x', check: 5 }] } })],
    ['not JSON', 'nope'],
  ])('keeps the good plugin and shows the bad one with an unknown manifest (%s)', async (_n, bad) => {
    const { svc } = twoPlugins(bad);
    const { plugins } = await svc.list();
    expect(plugins).toHaveLength(2);
    expect(plugins[0].requirements).toEqual([]);
    expect(plugins[0].permissions).toEqual({});
    expect(plugins[1]).toMatchObject({ id: 'bad-one', permissions: null, requirements: null });
  });

  it('isolates a plugin whose view throws', async () => {
    let calls = 0;
    const { svc } = make({
      fetchRegistry: async () => ({ items: [item(), item({ id: 'boom' })], error: null }),
      readInstalledManifest: async () => { calls++; throw new Error('disk'); },
    }, [rec({ id: 'boom', type: 'plugin', version: '1.0.0' } as never)]);
    const { plugins } = await svc.list();
    expect(calls).toBeGreaterThan(0);
    expect(plugins.map((p) => p.id).sort()).toEqual(['boom', 'clip-board']);
  });
});

describe('permissionsAdded is unknown, not empty, when it cannot be compared', () => {
  const installedRec = [rec({ id: 'clip-board', type: 'plugin', version: '1.0.0' } as never)];
  it('is null when the installed manifest cannot be read', async () => {
    const { svc } = make({ readInstalledManifest: async () => null }, installedRec);
    const [p] = (await svc.list()).plugins;
    expect(p).toMatchObject({ updateAvailable: true, permissionsAdded: null });
  });
  it('is null when the latest manifest cannot be read', async () => {
    const { svc } = make({ readInstalledManifest: async () => JSON.parse(manifestJson('1.0.0')), fetchFile: async () => { throw new Error('x'); } }, installedRec);
    const [p] = (await svc.list()).plugins;
    expect(p).toMatchObject({ updateAvailable: true, permissionsAdded: null, permissions: null });
  });
  it('is [] when both were compared and nothing grew, or the plugin is not installed', async () => {
    const both = make({ readInstalledManifest: async () => JSON.parse(manifestJson('1.0.0')) }, installedRec);
    expect((await both.svc.list()).plugins[0].permissionsAdded).toEqual([]);
    expect((await make().svc.list()).plugins[0].permissionsAdded).toEqual([]);
  });
  it('shows the installed manifest permissions and requirements when no update exists and the registry manifest is unreadable', async () => {
    const { svc } = make({
      fetchFile: async () => { throw new Error('x'); },
      readInstalledManifest: async () => JSON.parse(manifestJson('1.1.0', { permissions: { network: ['example.com'] }, requires: { tools: [{ name: 'node', check: 'node --version' }] } })),
    }, [rec({ id: 'clip-board', type: 'plugin', version: '1.1.0' } as never)]);
    const [p] = (await svc.list()).plugins;
    expect(p.updateAvailable).toBe(false);
    expect(p.permissions).toEqual({ network: ['example.com'] });
    expect(p.requirements).toEqual([{ name: 'node', status: 'ok' }]);
    expect(p.permissionsAdded).toEqual([]);
  });
});

describe('a skill the owner already had', () => {
  it('reads as yours_already when there is a folder but no record', async () => {
    const { svc } = make({ skillFolderExists: () => true }, []);
    expect((await svc.list()).plugins[0].skills.map((s) => s.state)).toEqual(['yours_already', 'yours_already']);
  });
  it('reads as not_installed when there is no folder either', async () => {
    const { svc } = make({ skillFolderExists: () => false }, []);
    expect((await svc.list()).plugins[0].skills.map((s) => s.state)).toEqual(['not_installed', 'not_installed']);
  });
});

describe('edited_by_you from the live folder', () => {
  it('flags a skill whose folder no longer matches its recorded hash', async () => {
    const recs = [rec({ id: 'a', installedBy: 'plugin', plugin: 'clip-board', contentHash: 'h1' } as never), rec({ id: 'b', installedBy: 'plugin', plugin: 'clip-board', contentHash: 'h2' } as never)];
    const { svc } = make({ skillContentHash: (id) => (id === 'a' ? 'changed' : 'h2') }, recs);
    expect((await svc.list()).plugins[0].skills.map((s) => s.state)).toEqual(['edited_by_you', 'brought_by_plugin']);
  });
  it('does not flag when the folder cannot be read', async () => {
    const { svc } = make({ skillContentHash: () => null }, [rec({ id: 'a', installedBy: 'plugin', plugin: 'clip-board', contentHash: 'h1' } as never)]);
    expect((await svc.list()).plugins[0].skills[0].state).toBe('brought_by_plugin');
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

describe('the team that made an own plugin', () => {
  const sidecar = (teams: string[]) => ({
    listTeams: async () => teams.map((id) => ({ id, name: id })),
    fallbackTeam: async () => 'first-team',
    apps: { setOwner: jest.fn(async () => undefined) },
  }) as never;

  it('gets the screen at install when nobody picked a team and none is recorded', async () => {
    const { svc, deps } = make({ makerTeam: () => 'flopost' });
    await svc.startInstall('clip-board', { version: '1.1.0' });
    expect(deps.install).toHaveBeenCalledWith(expect.anything(), { ownerTeam: 'flopost' });

    // The owner's pick wins, and a team already recorded stays.
    const picked = make({ makerTeam: () => 'flopost' });
    await picked.svc.startInstall('clip-board', { version: '1.1.0', ownerTeam: 'ops' });
    expect(picked.deps.install).toHaveBeenCalledWith(expect.anything(), { ownerTeam: 'ops' });
    const kept = make({ makerTeam: () => 'flopost' }, [rec({ id: 'clip-board', type: 'plugin', ownerTeam: 'ops' } as never)]);
    await kept.svc.startInstall('clip-board', { version: '1.1.0' });
    expect(kept.deps.install).toHaveBeenCalledWith(expect.anything(), {});
  });

  it('tells the team that handles the screen when the owner installs it, and nobody when there is no screen', async () => {
    const tellTeam = jest.fn(async () => true);
    const withScreen = make({ tellTeam }, [rec({ id: 'clip-board', type: 'plugin', pluginAppId: 'app1', ownerTeam: 'flopost' } as never)]);
    await withScreen.svc.startInstall('clip-board', { version: '1.1.0' });
    await new Promise((r) => setImmediate(r));
    expect(tellTeam).toHaveBeenCalledWith('flopost', expect.stringContaining('[PLUGIN UPDATED]'));
    expect((tellTeam.mock.calls[0] as unknown[])[1]).toContain('app1');

    const none = jest.fn(async () => true);
    const bare = make({ tellTeam: none }, [rec({ id: 'clip-board', type: 'plugin' } as never)]);
    await bare.svc.startInstall('clip-board', { version: '1.1.0' });
    await new Promise((r) => setImmediate(r));
    expect(none).not.toHaveBeenCalled();
  });

  it('says the owner team by name, and keeps the reference when the team is gone', async () => {
    const named = () => ({ listTeams: async () => [{ id: 'team-1', name: 'Flopost' }] }) as never;
    const here = make({ sidecarDeps: named }, [rec({ id: 'clip-board', type: 'plugin', pluginAppId: 'app1', ownerTeam: 'team-1' } as never)]);
    expect((await here.svc.list()).plugins[0].sidecar).toMatchObject({ ownerTeam: 'team-1', ownerTeamName: 'Flopost' });
    const gone = make({ sidecarDeps: named }, [rec({ id: 'clip-board', type: 'plugin', pluginAppId: 'app1', ownerTeam: 'team-9' } as never)]);
    expect((await gone.svc.list()).plugins[0].sidecar).toMatchObject({ ownerTeam: 'team-9', ownerTeamName: null });
  });

  it('puts the making team\'s new version to use by itself only when it asks for nothing more', async () => {
    const installed = () => [rec({ id: 'clip-board', type: 'plugin', version: '1.0.0', pluginAppId: 'app1', ownerTeam: 'flopost' } as never)];
    const oldManifest = (extra: Record<string, unknown> = {}) => async () => JSON.parse(manifestJson('1.0.0', { permissions: { network: ['a.com'], ui: { appData: ['board'] } }, ...extra }));
    const offer = (permissions: Record<string, unknown>, extra: Record<string, unknown> = {}) => async () => Buffer.from(manifestJson('1.1.0', { permissions, ...extra }));

    // Only the screen's own data grows: goes in, and the team is told.
    const tellTeam = jest.fn(async () => true);
    const ok = make({ tellTeam, readInstalledManifest: oldManifest(), fetchFile: offer({ network: ['a.com'], ui: { appData: ['board', 'answers'] } }) }, installed());
    await expect(ok.svc.updateFromMaker('clip-board', 'flopost', true)).resolves.toBe('updated');
    await new Promise((r) => setImmediate(r));
    expect(ok.deps.install).toHaveBeenCalledWith(expect.anything(), {});
    expect(tellTeam).toHaveBeenCalledWith('flopost', expect.stringContaining('[PLUGIN UPDATED]'));

    // A new host, a new skill, spending, another team, a team that was not its maker before: the owner decides.
    const asks = [
      make({ readInstalledManifest: oldManifest(), fetchFile: offer({ network: ['a.com', 'b.com'] }) }, installed()),
      make({ readInstalledManifest: oldManifest(), fetchFile: offer({ network: ['a.com'] }, { skills: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }) }, installed()),
      make({ readInstalledManifest: oldManifest(), fetchFile: offer({ network: ['a.com'], spendsMoney: true }) }, installed()),
      make({ readInstalledManifest: async () => null, fetchFile: offer({}) }, installed()),
    ];
    for (const m of asks) {
      await expect(m.svc.updateFromMaker('clip-board', 'flopost', true)).resolves.toBe('needs_owner');
      expect(m.deps.install).not.toHaveBeenCalled();
    }
    const other = make({ readInstalledManifest: oldManifest(), fetchFile: offer({}) }, installed());
    await expect(other.svc.updateFromMaker('clip-board', 'ops', true)).resolves.toBe('needs_owner');
    await expect(other.svc.updateFromMaker('clip-board', 'flopost', false)).resolves.toBe('needs_owner');
    expect(other.deps.install).not.toHaveBeenCalled();

    // Never a first install, and nothing to do for the version already in use.
    await expect(make({ fetchFile: offer({}) }).svc.updateFromMaker('clip-board', 'flopost', true)).resolves.toBe('not_installed');
    const same = make({}, [rec({ id: 'clip-board', type: 'plugin', version: '1.1.0', ownerTeam: 'flopost' } as never)]);
    await expect(same.svc.updateFromMaker('clip-board', 'flopost', true)).resolves.toBe('same');
  });

  it('is handed a screen that went to another team, unless the owner picked that team', async () => {
    const wrong = make({ makerTeam: () => 'flopost', sidecarDeps: () => sidecar(['flopost', 'first-team']) }, [rec({ id: 'clip-board', type: 'plugin', pluginAppId: 'app1', ownerTeam: 'first-team' } as never)]);
    await expect(wrong.svc.adoptMaker('clip-board')).resolves.toBe(true);
    expect(wrong.store.items[0]).toMatchObject({ ownerTeam: 'flopost' });

    const chosen = make({ makerTeam: () => 'flopost', sidecarDeps: () => sidecar(['flopost', 'ops']) }, [rec({ id: 'clip-board', type: 'plugin', pluginAppId: 'app1', ownerTeam: 'ops', ownerChosen: true } as never)]);
    await expect(chosen.svc.adoptMaker('clip-board')).resolves.toBe(false);
    expect(chosen.store.items[0]).toMatchObject({ ownerTeam: 'ops' });

    // A maker team that is gone changes nothing; neither does a plugin nobody is recorded for.
    const gone = make({ makerTeam: () => 'flopost', sidecarDeps: () => sidecar(['first-team']) }, [rec({ id: 'clip-board', type: 'plugin', pluginAppId: 'app1', ownerTeam: 'first-team' } as never)]);
    await expect(gone.svc.adoptMaker('clip-board')).resolves.toBe(false);
    await expect(make().svc.adoptMaker('clip-board')).resolves.toBe(false);
  });
});

describe('defaultRunToolCheck', () => {
  it('runs safe checks and refuses anything else', async () => {
    await expect(defaultRunToolCheck('command -v node')).resolves.toBe(true);
    await expect(defaultRunToolCheck('command -v no-such-tool-xyz')).resolves.toBe(false);
    await expect(defaultRunToolCheck('node --version')).resolves.toBe(true);
    await expect(defaultRunToolCheck('rm -rf /')).resolves.toBeNull();
    await expect(defaultRunToolCheck('node -h')).resolves.toBeNull();
    await expect(defaultRunToolCheck('node')).resolves.toBeNull();
    await expect(defaultRunToolCheck('node; echo hi')).resolves.toBeNull();
    await expect(defaultRunToolCheck('$(whoami)')).resolves.toBeNull();
  });
});

describe('defaultRunToolCheck never runs an arbitrary program', () => {
  it('runs only `<name> --version` / `-version`; a program with any other argument leaves no marker', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'plugin-check-'));
    const marker = path.join(dir, 'ran');
    writeFileSync(path.join(dir, 'fakeprog'), `#!/bin/sh\necho "$@" >> "${marker}"\n`);
    chmodSync(path.join(dir, 'fakeprog'), 0o755);
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
    try {
      for (const cmd of ['fakeprog', 'fakeprog -h', 'fakeprog --erase', 'fakeprog -x', 'fakeprog --version --erase']) {
        await expect(defaultRunToolCheck(cmd, env)).resolves.toBeNull();
      }
      expect(existsSync(marker)).toBe(false);
      await expect(defaultRunToolCheck('fakeprog --version', env)).resolves.toBe(true);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('names, required skills and icon', () => {
  const infos: Record<string, { name: string; description: string }> = {
    a: { name: 'Make a video', description: 'Makes one' },
    chrome: { name: 'Chrome control', description: 'Drives Chrome' },
  };
  const withNames = {
    fetchFile: async () => Buffer.from(manifestJson('1.1.0', { requires: { skills: ['chrome'] }, ui: { title: 'Clip board', icon: 'film' } })),
    skillInfo: async (id: string) => infos[id] ?? null,
  };

  it('gives each skill its own name, and null when none is known', async () => {
    const [p] = (await make(withNames).svc.list()).plugins;
    expect(p.skills.map((s) => [s.id, s.name, s.description])).toEqual([['a', 'Make a video', 'Makes one'], ['b', null, null]]);
  });
  it('lists requires.skills with names, apart from the skills it brings', async () => {
    const [p] = (await make(withNames).svc.list()).plugins;
    expect(p.requiresSkills).toEqual([{ id: 'chrome', name: 'Chrome control', description: 'Drives Chrome' }]);
    expect(p.skills.map((s) => s.id)).toEqual(['a', 'b']);
  });
  it('passes the manifest icon through, null when absent', async () => {
    expect((await make(withNames).svc.list()).plugins[0].icon).toBe('film');
    expect((await make().svc.list()).plugins[0].icon).toBeNull();
  });
  it('still lists the plugin when the name lookup throws', async () => {
    const [p] = (await make({ ...withNames, skillInfo: async () => { throw new Error('x'); } }).svc.list()).plugins;
    expect(p.skills[0].name).toBeNull();
    expect(p.requiresSkills[0].name).toBeNull();
  });
});

describe('real folder wiring (temp HOME, no stubs for the folder checks)', () => {
  let home: string;
  const skill = (id: string, text: string) => {
    const d = path.join(home, '.crewly', 'marketplace', 'skills', id);
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, 'SKILL.md'), text);
    return d;
  };
  // tests/setup.ts already points os.homedir() at a throwaway home for this file; use that real home.
  beforeEach(() => { home = homedir(); rmSync(path.join(home, '.crewly', 'marketplace', 'skills'), { recursive: true, force: true }); });
  afterEach(() => { rmSync(path.join(home, '.crewly', 'marketplace', 'skills'), { recursive: true, force: true }); });

  it('reads edited, brought-by-plugin and the owner\'s own folder from the real skills folder', async () => {
    const dirA = skill('a', 'original');
    const hashA = treeHash(dirA).checksum;
    const dirB = skill('b', 'original b');
    const hashB = treeHash(dirB).checksum;
    writeFileSync(path.join(dirA, 'SKILL.md'), 'edited by me');
    const recs = [
      rec({ id: 'a', installedBy: 'plugin', plugin: 'clip-board', contentHash: hashA } as never),
      rec({ id: 'b', installedBy: 'plugin', plugin: 'clip-board', contentHash: hashB } as never),
    ];
    const { svc } = make({ ...realSkillFolderHooks() }, recs);
    expect((await svc.list()).plugins[0].skills.map((s) => s.state)).toEqual(['edited_by_you', 'brought_by_plugin']);
  });

  it('reads a folder with no record as yours_already and a missing one as not_installed', async () => {
    skill('a', 'mine');
    const { svc } = make({ ...realSkillFolderHooks() }, []);
    expect((await svc.list()).plugins[0].skills.map((s) => s.state)).toEqual(['yours_already', 'not_installed']);
  });
});
