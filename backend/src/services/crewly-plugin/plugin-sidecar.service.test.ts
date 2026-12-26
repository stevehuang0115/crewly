import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import type { InstalledItemRecord, InstalledItemsManifest } from '../../types/marketplace.types.js';
import type { PluginManifest } from './plugin-manifest.types.js';
import {
  applySidecarOutcome,
  isRetryableSidecarError,
  publishSidecar,
  resolveSidecarOwner,
  syncSidecars,
  unpublishSidecar,
  type SidecarDeps,
} from './plugin-sidecar.service.js';

const MANIFEST = {
  id: 'video-studio',
  name: 'Video Studio',
  version: '1.0.0',
  ui: { entry: 'ui/index.html', title: 'Clip board', icon: 'film', placement: ['dashboard'] },
} as unknown as PluginManifest;

interface Calls {
  publish: Array<{ input: any }>;
  setOwner: Array<{ appId: string; spec: string }>;
  deleteApp: string[];
}

function makeDeps(over: { signedIn?: boolean; teams?: Array<{ id?: string; name?: string; archived?: boolean }>; fallback?: string | null; publishError?: unknown; setOwnerError?: Error; deleteError?: Error } = {}) {
  const calls: Calls = { publish: [], setOwner: [], deleteApp: [] };
  const state = { signedIn: over.signedIn ?? true, publishError: over.publishError as unknown };
  let n = 0;
  const deps: SidecarDeps = {
    apps: {
      publish: async (input) => {
        calls.publish.push({ input });
        if (state.publishError) throw state.publishError;
        return { appId: input.appId ?? `app-${++n}` };
      },
      setOwner: async (appId, spec) => {
        calls.setOwner.push({ appId, spec });
        if (over.setOwnerError) throw over.setOwnerError;
        return {};
      },
      deleteApp: async (appId) => {
        calls.deleteApp.push(appId);
        if (over.deleteError) throw over.deleteError;
        return {};
      },
    },
    listTeams: async () => over.teams ?? [{ id: 't1', name: 'Product' }],
    fallbackTeam: async () => (over.fallback === undefined ? 'Product' : over.fallback),
    isSignedIn: () => state.signedIn,
  };
  return { deps, calls, state };
}

async function makeInstall(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sidecar-test-'));
  await mkdir(path.join(dir, 'ui', 'assets'), { recursive: true });
  await writeFile(path.join(dir, 'plugin.json'), JSON.stringify(MANIFEST));
  await writeFile(path.join(dir, 'ui', 'index.html'), '<html>board</html>');
  await writeFile(path.join(dir, 'ui', 'assets', 'app.js'), 'console.log(1)');
  return dir;
}

function store(items: InstalledItemRecord[]) {
  const state = { items };
  return {
    state,
    store: {
      loadManifest: async (): Promise<InstalledItemsManifest> => ({ schemaVersion: 1, items: state.items.map((r) => ({ ...r })) }),
      saveManifest: async (m: InstalledItemsManifest) => {
        state.items = m.items.map((r) => ({ ...r }));
      },
    },
  };
}

describe('publishSidecar', () => {
  it('publishes the ui folder through the Apps service with entry, name and files relative to ui/', async () => {
    const dir = await makeInstall();
    const { deps, calls } = makeDeps();
    const outcome = await publishSidecar(deps, MANIFEST, dir, { ownerTeam: 'Product' });

    expect(calls.publish).toHaveLength(1);
    const input = calls.publish[0].input;
    expect(input.entry).toBe('index.html');
    expect(input.name).toBe('Clip board');
    expect(input.appId).toBeUndefined();
    expect(input.files.map((f: any) => f.path)).toEqual(['assets/app.js', 'index.html']);
    expect(Buffer.from(input.files[1].contentBase64, 'base64').toString()).toBe('<html>board</html>');
    expect(input.files[1].contentType).toBe('text/html');
    expect(outcome).toMatchObject({ status: 'published', appId: 'app-1', owner: { ownerTeam: 'Product', nobodyHandlesChanges: false } });
    expect(calls.setOwner).toEqual([{ appId: 'app-1', spec: 'team:Product' }]);
  });

  it('a screen that links the kit gets the kit published beside it; its own copy wins', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kit-'));
    await mkdir(path.join(dir, 'ui', 'crewly-kit'), { recursive: true });
    await writeFile(path.join(dir, 'ui', 'index.html'), '<link rel="stylesheet" href="crewly-kit/crewly-kit.css"><script src="crewly-kit/crewly-kit.js"></script>');
    await writeFile(path.join(dir, 'ui', 'crewly-kit', 'crewly-kit.css'), 'body{color:red}');
    const { deps, calls } = makeDeps();
    await publishSidecar(deps, MANIFEST, dir, { ownerTeam: "Product" });
    const files = calls.publish[0].input.files as Array<{ path: string; contentBase64: string }>;
    expect(files.map((f) => f.path).sort()).toEqual(['crewly-kit/crewly-kit.css', 'crewly-kit/crewly-kit.js', 'index.html']);
    expect(Buffer.from(files.find((f) => f.path === 'crewly-kit/crewly-kit.css')!.contentBase64, 'base64').toString()).toBe('body{color:red}');
    expect(Buffer.from(files.find((f) => f.path === 'crewly-kit/crewly-kit.js')!.contentBase64, 'base64').toString()).toContain('window.CrewlyKit');
  });

  it('signed out: makes no Apps call and says to sign in', async () => {
    const dir = await makeInstall();
    const { deps, calls } = makeDeps({ signedIn: false });
    const outcome = await publishSidecar(deps, MANIFEST, dir);
    expect(outcome).toEqual({ status: 'pending', reason: 'Sign in to turn on the board', appId: undefined });
    expect(calls.publish).toEqual([]);
    expect(calls.setOwner).toEqual([]);
  });

  it('republish on update sends the existing app id (a new version, not a new app)', async () => {
    const dir = await makeInstall();
    const { deps, calls } = makeDeps();
    const outcome = await publishSidecar(deps, MANIFEST, dir, { existingAppId: 'app-77', ownerTeam: 'Product' });
    expect(calls.publish[0].input.appId).toBe('app-77');
    expect(calls.publish[0].input.note).toBe('Video Studio 1.0.0');
    expect(outcome).toMatchObject({ status: 'published', appId: 'app-77' });
  });

  it('a retryable failure stays pending with the message; a permanent one is failed', async () => {
    const dir = await makeInstall();
    const retry = makeDeps({ publishError: Object.assign(new Error('offline'), { code: 'network' }) });
    expect(await publishSidecar(retry.deps, MANIFEST, dir)).toMatchObject({ status: 'pending', reason: 'offline' });
    const down = makeDeps({ publishError: Object.assign(new Error('bad gateway'), { status: 502 }) });
    expect(await publishSidecar(down.deps, MANIFEST, dir)).toMatchObject({ status: 'pending', reason: 'bad gateway' });
    const permanent = makeDeps({ publishError: Object.assign(new Error('too big'), { status: 413, code: 'too_large' }) });
    expect(await publishSidecar(permanent.deps, MANIFEST, dir)).toMatchObject({ status: 'failed', reason: 'too big' });
  });

  it('an unreadable ui folder is failed with the reason, never published', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sidecar-empty-'));
    const { deps, calls } = makeDeps();
    const outcome = await publishSidecar(deps, MANIFEST, dir);
    expect(outcome.status).toBe('failed');
    expect(calls.publish).toEqual([]);
  });
});

describe('resolveSidecarOwner', () => {
  it('stores the chosen team as team:<ref>', async () => {
    const { deps, calls } = makeDeps({ teams: [{ id: 't9', name: 'Video' }] });
    expect(await resolveSidecarOwner(deps, 'a1', 'Video')).toEqual({ ownerTeam: 'Video', nobodyHandlesChanges: false });
    expect(calls.setOwner).toEqual([{ appId: 'a1', spec: 'team:Video' }]);
  });

  it('a removed or archived owner team falls back to the project team leader with a notice', async () => {
    const { deps, calls } = makeDeps({ teams: [{ name: 'Old', archived: true }, { name: 'Product' }], fallback: 'Product' });
    const state = await resolveSidecarOwner(deps, 'a1', 'Old');
    expect(state).toEqual({ ownerTeam: 'Product', ownerNotice: 'The owner team "Old" no longer exists. Changes now go to "Product".', nobodyHandlesChanges: false });
    expect(calls.setOwner).toEqual([{ appId: 'a1', spec: 'team:Product' }]);
  });

  it('with no recipient the state says nobody handles changes and no owner is set', async () => {
    const { deps, calls } = makeDeps({ teams: [], fallback: null });
    const state = await resolveSidecarOwner(deps, 'a1', 'Old');
    expect(state).toEqual({ nobodyHandlesChanges: true, ownerPending: true, ownerNotice: 'The owner team "Old" no longer exists. Nobody is handling changes here.' });
    expect(calls.setOwner).toEqual([]);
    expect(await resolveSidecarOwner(deps, 'a1')).toEqual({ nobodyHandlesChanges: true, ownerPending: true, ownerNotice: 'Nobody is handling changes here' });
  });

  it('a failing setOwner or unreadable teams show up in the state, not as success', async () => {
    const a = makeDeps({ setOwnerError: new Error('403') });
    expect(await resolveSidecarOwner(a.deps, 'a1', 'Product')).toEqual({ ownerTeam: 'Product', nobodyHandlesChanges: true, ownerPending: true, ownerNotice: 'Nobody is handling changes here: could not set the owner to "Product" (403)' });
    const b = makeDeps();
    b.deps.listTeams = async () => {
      throw new Error('storage down');
    };
    const state = await resolveSidecarOwner(b.deps, 'a1', 'Product');
    expect(state.nobodyHandlesChanges).toBe(true);
    expect(state.ownerPending).toBe(true);
    expect(state.ownerTeam).toBe('Product');
    expect(state.ownerNotice).toContain('could not read the teams (storage down)');
    expect(b.calls.setOwner).toEqual([]);
  });
});

describe('unpublishSidecar', () => {
  it('deletes the app', async () => {
    const { deps, calls } = makeDeps();
    expect(await unpublishSidecar(deps, 'a1')).toEqual({ ok: true });
    expect(calls.deleteApp).toEqual(['a1']);
  });

  it('reports a failure and signed-out instead of pretending', async () => {
    const f = makeDeps({ deleteError: new Error('gone wrong') });
    expect(await unpublishSidecar(f.deps, 'a1')).toEqual({ ok: false, error: 'the board app a1 is still online; delete it from your Apps list once you are signed in (gone wrong)' });
    const s = makeDeps({ signedIn: false });
    const r = await unpublishSidecar(s.deps, 'a1');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('the board app a1 is still online');
    expect(r.error).not.toContain('Sign in to turn on the board');
    expect(s.calls.deleteApp).toEqual([]);
  });
});

describe('applySidecarOutcome and isRetryableSidecarError', () => {
  it('maps outcomes onto the record', () => {
    const rec = { id: 'p', type: 'plugin' } as InstalledItemRecord;
    applySidecarOutcome(rec, { status: 'pending', reason: 'Sign in to turn on the board' });
    expect(rec).toMatchObject({ publishPending: true, publishError: 'Sign in to turn on the board' });
    expect(rec.pluginAppId).toBeUndefined();
    applySidecarOutcome(rec, { status: 'published', appId: 'a1', owner: { ownerTeam: 'P', nobodyHandlesChanges: false } });
    expect(rec).toMatchObject({ pluginAppId: 'a1', ownerTeam: 'P', nobodyHandlesChanges: false });
    expect(rec.publishPending).toBeUndefined();
    expect(rec.publishError).toBeUndefined();
    applySidecarOutcome(rec, { status: 'failed', reason: 'too big', appId: 'a1' });
    expect(rec).toMatchObject({ publishError: 'too big', pluginAppId: 'a1' });
    expect(rec.publishPending).toBeUndefined();
  });

  it('classifies errors', () => {
    expect(isRetryableSidecarError({ code: 'not_logged_in' })).toBe(true);
    expect(isRetryableSidecarError({ status: 503 })).toBe(true);
    expect(isRetryableSidecarError({ status: 400 })).toBe(false);
    expect(isRetryableSidecarError(new Error('x'))).toBe(false);
  });
});

describe('syncSidecars', () => {
  async function pendingRecord(extra: Partial<InstalledItemRecord> = {}): Promise<InstalledItemRecord> {
    const dir = await makeInstall();
    return { id: 'video-studio', type: 'plugin', name: 'Video Studio', version: '1.0.0', installedAt: 'now', installPath: dir, publishPending: true, ownerTeam: 'Product', ...extra } as InstalledItemRecord;
  }

  it('signed out leaves publishPending; after sign-in it publishes exactly once', async () => {
    const { deps, calls, state } = makeDeps({ signedIn: false });
    const s = store([await pendingRecord()]);

    const first = await syncSidecars(deps, s.store);
    expect(first.stillPending).toEqual(['video-studio']);
    expect(calls.publish).toEqual([]);
    expect(s.state.items[0]).toMatchObject({ publishPending: true, publishError: 'Sign in to turn on the board' });

    state.signedIn = true;
    const second = await syncSidecars(deps, s.store);
    expect(second.published).toEqual(['video-studio']);
    expect(calls.publish).toHaveLength(1);
    expect(s.state.items[0]).toMatchObject({ pluginAppId: 'app-1', ownerTeam: 'Product' });
    expect(s.state.items[0].publishPending).toBeUndefined();

    const third = await syncSidecars(deps, s.store);
    expect(third.published).toEqual([]);
    expect(calls.publish).toHaveLength(1);
  });

  it('a screen published with an older kit goes up again by itself, once', async () => {
    const { deps, calls } = makeDeps();
    const rec = await pendingRecord({ publishPending: undefined, pluginAppId: 'app-9' });
    await writeFile(path.join(rec.installPath, 'ui', 'index.html'), '<link rel="stylesheet" href="crewly-kit/crewly-kit.css">');
    const s = store([rec]);

    expect((await syncSidecars(deps, s.store)).published).toEqual(['video-studio']);
    expect(calls.publish).toHaveLength(1);
    expect(calls.publish[0].input.appId).toBe('app-9');
    expect(calls.publish[0].input.files.map((f: { path: string }) => f.path)).toContain('crewly-kit/crewly-kit.css');
    expect(s.state.items[0].kitStamp).toMatch(/^[0-9a-f]{16}$/);

    expect((await syncSidecars(deps, s.store)).published).toEqual([]);
    expect(calls.publish).toHaveLength(1);
  });

  it('two triggers at the same moment share one run (one publish)', async () => {
    const { deps, calls } = makeDeps();
    const s = store([await pendingRecord()]);
    const [a, b] = await Promise.all([syncSidecars(deps, s.store), syncSidecars(deps, s.store)]);
    expect(a).toBe(b);
    expect(calls.publish).toHaveLength(1);
  });

  it('a pending record that already has an app id publishes as a new version of it', async () => {
    const { deps, calls } = makeDeps();
    const s = store([await pendingRecord({ pluginAppId: 'app-5' })]);
    await syncSidecars(deps, s.store);
    expect(calls.publish[0].input.appId).toBe('app-5');
  });

  it('an unreadable installed plugin is recorded as an error, not published', async () => {
    const { deps, calls } = makeDeps();
    const rec = await pendingRecord({ installPath: path.join(tmpdir(), 'does-not-exist-sidecar') });
    const s = store([rec]);
    const result = await syncSidecars(deps, s.store);
    expect(result.errors[0]).toContain('could not read the installed plugin');
    expect(s.state.items[0].publishError).toContain('could not read the installed plugin');
    expect(calls.publish).toEqual([]);
  });

  it('re-points a published sidecar whose owner team was removed', async () => {
    const { deps, calls } = makeDeps({ teams: [{ name: 'Product' }], fallback: 'Product' });
    const rec = await pendingRecord({ publishPending: undefined, pluginAppId: 'app-1', ownerTeam: 'Old' });
    const s = store([rec]);
    const result = await syncSidecars(deps, s.store);
    expect(result.ownerRepointed).toEqual(['video-studio']);
    expect(calls.setOwner).toEqual([{ appId: 'app-1', spec: 'team:Product' }]);
    expect(s.state.items[0]).toMatchObject({ ownerTeam: 'Product', ownerNotice: expect.stringContaining('no longer exists') });
  });

  it('leaves a healthy published sidecar alone, and does nothing when the teams cannot be read', async () => {
    const ok = makeDeps({ teams: [{ name: 'Product' }] });
    const s1 = store([await pendingRecord({ publishPending: undefined, pluginAppId: 'app-1', ownerTeam: 'Product' })]);
    expect((await syncSidecars(ok.deps, s1.store)).ownerRepointed).toEqual([]);
    const bad = makeDeps();
    bad.deps.listTeams = async () => {
      throw new Error('x');
    };
    const s2 = store([await pendingRecord({ publishPending: undefined, pluginAppId: 'app-1', ownerTeam: 'Old' })]);
    expect((await syncSidecars(bad.deps, s2.store)).ownerRepointed).toEqual([]);
    expect(bad.calls.setOwner).toEqual([]);
  });
});
