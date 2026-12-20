import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { syncSidecars, withPluginLock, publishSidecar } from './plugin-sidecar.service.js';
import { uninstallPlugin } from './plugin-installer.service.js';
const M = { id: 'v', name: 'V', version: '1.0.0', ui: { entry: 'ui/index.html', title: 'B', icon: 'film', placement: ['dashboard'] } };
async function dir() { const d = await mkdtemp(path.join(tmpdir(), 'zz-')); await mkdir(path.join(d, 'ui')); await writeFile(path.join(d, 'plugin.json'), JSON.stringify(M)); await writeFile(path.join(d, 'ui/index.html'), '<html></html>'); return d; }
function setup(rec: any, teams: any[]) {
  const st: any = { items: [rec], fail: true, owners: [], pubs: 0, teams };
  const deps: any = { apps: { publish: async (i: any) => { st.pubs++; if (st.onPublish) await st.onPublish(); return { appId: i.appId ?? 'a' + st.pubs }; }, setOwner: async (_a: string, s: string) => { if (st.fail) throw new Error('network'); st.owners.push(s); }, deleteApp: async () => ({}) }, listTeams: async () => st.teams, fallbackTeam: async () => st.teams[0]?.name ?? null, isSignedIn: () => true };
  const store: any = { loadManifest: async () => ({ schemaVersion: 1, items: st.items.map((r: any) => ({ ...r })) }), saveManifest: async (m: any) => { st.items = m.items.map((r: any) => ({ ...r })); } };
  return { st, deps, store };
}
const base = async (x: any) => ({ id: 'v', type: 'plugin', name: 'V', version: '1.0.0', installedAt: 'n', installPath: await dir(), ...x });
describe('sidecar sync (owner retry, fresh writes, per-plugin lock)', () => {
  it('C1a owner kept and retried after transient setOwner failure on publish', async () => {
    const { st, deps, store } = setup(await base({ publishPending: true, ownerTeam: 'Video' }), [{ name: 'Other' }, { name: 'Video' }]);
    await syncSidecars(deps, store); const after1 = { ...st.items[0] }; st.fail = false; await syncSidecars(deps, store);
    expect({ after1: after1.ownerTeam, owners: st.owners, nobody: st.items[0].nobodyHandlesChanges }).toEqual({ after1: 'Video', owners: ['team:Video'], nobody: false });
  });
  it('C1b repoint retried after transient failure', async () => {
    const { st, deps, store } = setup(await base({ pluginAppId: 'a', ownerTeam: 'Gone' }), [{ name: 'Other' }]);
    await syncSidecars(deps, store); st.fail = false; await syncSidecars(deps, store);
    expect(st.owners).toEqual(['team:Other']);
  });
  it('C1c team created later gets picked up', async () => {
    const { st, deps, store } = setup(await base({ publishPending: true }), []); st.fail = false;
    await syncSidecars(deps, store); st.teams = [{ name: 'New' }]; await syncSidecars(deps, store);
    expect(st.owners).toEqual(['team:New']);
  });
  it('C3 update during publish is not overwritten', async () => {
    const { st, deps, store } = setup(await base({ publishPending: true, ownerTeam: 'Video' }), [{ name: 'Video' }]); st.fail = false;
    st.onPublish = async () => { st.items = [{ ...st.items[0], version: '2.0.0', installPath: '/new' }]; };
    await syncSidecars(deps, store);
    expect({ v: st.items[0].version, p: st.items[0].installPath }).toEqual({ v: '2.0.0', p: '/new' });
  });
  it('C1a: a failed setOwner keeps the requested team, and the retry sets only the owner (no second publish)', async () => {
    const { st, deps, store } = setup(await base({ publishPending: true, ownerTeam: 'Video' }), [{ name: 'Other' }, { name: 'Video' }]);
    await syncSidecars(deps, store);
    expect(st.items[0]).toMatchObject({ pluginAppId: 'a1', ownerTeam: 'Video', ownerPending: true, nobodyHandlesChanges: true });
    st.fail = false; await syncSidecars(deps, store);
    expect(st.pubs).toBe(1);
    expect(st.items[0].ownerPending).toBeUndefined();
    expect(st.items[0].nobodyHandlesChanges).toBe(false);
  });
  it('C3b: the newer version is published again under the same app id and the record keeps the update', async () => {
    const { st, deps, store } = setup(await base({ publishPending: true, ownerTeam: 'Video' }), [{ name: 'Video' }]); st.fail = false;
    const ids: any[] = [];
    const newDir = await dir();
    deps.apps.publish = async (i: any) => { st.pubs++; ids.push(i.appId); if (st.pubs === 1) st.items = [{ ...st.items[0], version: '2.0.0', installPath: newDir }]; return { appId: i.appId ?? 'a1' }; };
    await syncSidecars(deps, store);
    expect(ids).toEqual([undefined, 'a1']);
    expect(st.items[0]).toMatchObject({ version: '2.0.0', installPath: newDir, pluginAppId: 'a1' });
    expect(st.items[0].publishPending).toBeFalsy();
  });
  it('lock: two tasks for one plugin never overlap, other plugins are not blocked', async () => {
    const order: string[] = [];
    const a = withPluginLock('p', async () => { order.push('a1'); await new Promise((r) => setTimeout(r, 20)); order.push('a2'); });
    const b = withPluginLock('p', async () => { order.push('b1'); });
    const c = withPluginLock('q', async () => { order.push('c1'); });
    await Promise.all([a, b, c]);
    expect(order.indexOf('a2')).toBeLessThan(order.indexOf('b1'));
    expect(order.indexOf('c1')).toBeLessThan(order.indexOf('a2'));
  });
  it('a record whose update lands mid-sync never gets rolled back to the old version', async () => {
    const { st, deps, store } = setup(await base({ pluginAppId: 'a1', ownerTeam: 'Gone' }), [{ name: 'Other' }]); st.fail = false;
    const real = store.saveManifest; let once = true;
    store.saveManifest = async (m: any) => { if (once) { once = false; st.items = [{ ...st.items[0], version: '3.0.0' }]; } return real({ ...m, items: m.items.map((r: any) => ({ ...r, version: st.items[0].version })) }); };
    await syncSidecars(deps, store);
    expect(st.items[0].version).toBe('3.0.0');
  });
});

describe('publishSidecar: app deleted in Cloud', () => {
  it('publishes a new app when the existing id answers 404', async () => {
    const calls: any[] = [];
    const apps: any = { publish: async (i: any) => { calls.push(i.appId); if (i.appId) throw Object.assign(new Error('not found'), { status: 404 }); return { appId: 'new1' }; } };
    const r: any = await publishSidecar({ apps, isSignedIn: () => true } as any, { id: 'v', name: 'V', version: '1.0.0', ui: { entry: 'ui/index.html', title: 'B', icon: 'film', placement: ['dashboard'] } } as any, await dir(), { existingAppId: 'gone' });
    expect(calls).toEqual(['gone', undefined]);
    expect(JSON.stringify(r)).toContain('new1');
  });
  it('does not create a new app for other errors (500)', async () => {
    const calls: any[] = [];
    const apps: any = { publish: async (i: any) => { calls.push(i.appId); throw Object.assign(new Error('boom'), { status: 500 }); } };
    const r: any = await publishSidecar({ apps, isSignedIn: () => true } as any, { id: 'v', name: 'V', version: '1.0.0', ui: { entry: 'ui/index.html', title: 'B', icon: 'film', placement: ['dashboard'] } } as any, await dir(), { existingAppId: 'gone' });
    expect(calls).toEqual(['gone']);
    expect(JSON.stringify(r)).not.toContain('new1');
  });
});

const UM = { id: 'v', name: 'V', version: '1.0.0', ui: { entry: 'ui/index.html', title: 'B', icon: 'film', placement: ['dashboard'] } };
it('uninstall while the first publish is running leaves no app online and no record', async () => {
  const d = await mkdtemp(path.join(tmpdir(), 'zz-')); await mkdir(path.join(d, 'ui')); await writeFile(path.join(d, 'plugin.json'), JSON.stringify(UM)); await writeFile(path.join(d, 'ui/index.html'), '<html></html>');
  let items: any[] = [{ id: 'v', type: 'plugin', name: 'V', version: '1.0.0', installedAt: 'n', installPath: d, publishPending: true }];
  const online = new Set<string>();
  const loadManifest = async () => ({ schemaVersion: 1, items: items.map((r) => ({ ...r })) }) as any;
  const saveManifest = async (m: any) => { items = m.items; };
  let started!: () => void; const begun = new Promise<void>((r) => { started = r; });
  let go!: () => void; const gate = new Promise<void>((r) => { go = r; });
  const apps: any = { publish: async () => { started(); await gate; online.add('a1'); return { appId: 'a1' }; }, setOwner: async () => {}, deleteApp: async (a: string) => { online.delete(a); } };
  const deps: any = { apps, listTeams: async () => [{ name: 'T' }], fallbackTeam: async () => 'T', isSignedIn: () => true };
  const s = syncSidecars(deps, { loadManifest, saveManifest } as any);
  await begun;
  const u = uninstallPlugin('v', { loadManifest, saveManifest, dataDir: d, refresh: async () => {}, uninstallSkill: async () => ({ success: true }), unpublishSidecar: async (a: string) => { await apps.deleteApp(a); return { ok: true }; } } as any);
  await new Promise((r) => setTimeout(r, 100)); go();
  const synced = await s; const res = await u;
  // The lock makes uninstall wait for the publish, so the app id is recorded and uninstall itself takes the app down.
  expect({ published: synced.published, errors: synced.errors }).toEqual({ published: ['v'], errors: [] });
  expect({ ok: res.success, left: items.length, online: [...online] }).toEqual({ ok: true, left: 0, online: [] });
});

it('when the plugin vanished mid-publish and the app cannot be taken down, the sync reports the app that is still online', async () => {
  const d = await mkdtemp(path.join(tmpdir(), 'gone-')); await mkdir(path.join(d, 'ui')); await writeFile(path.join(d, 'plugin.json'), JSON.stringify(UM)); await writeFile(path.join(d, 'ui/index.html'), '<html></html>');
  let items: any[] = [{ id: 'v', type: 'plugin', name: 'V', version: '1.0.0', installedAt: 'n', installPath: d, publishPending: true }];
  const loadManifest = async () => ({ schemaVersion: 1, items: items.map((r) => ({ ...r })) }) as any;
  const saveManifest = async (m: any) => { items = m.items; };
  const apps: any = { publish: async () => { items = []; return { appId: 'a9' }; }, setOwner: async () => {}, deleteApp: async () => { throw new Error('boom'); } };
  const deps: any = { apps, listTeams: async () => [{ name: 'T' }], fallbackTeam: async () => 'T', isSignedIn: () => true };
  const res = await syncSidecars(deps, { loadManifest, saveManifest } as any);
  expect(res.published).toEqual([]);
  expect(res.errors.join('\n')).toContain('the plugin was removed while it was publishing');
  expect(res.errors.join('\n')).toContain('the board app a9 is still online');
  expect(res.errors.join('\n')).toContain('boom');
});
