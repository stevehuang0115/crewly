const mockService = { publish: jest.fn(), setOwner: jest.fn(), deleteApp: jest.fn() };
jest.mock('../apps/apps.wiring.js', () => ({ getAppsParts: () => ({ service: mockService }) }));

const mockTeams = jest.fn();
jest.mock('../core/storage.service.js', () => ({ StorageService: { getInstance: () => ({ getTeams: mockTeams }) } }));

const cloud = { isConnected: jest.fn(), onConnected: jest.fn() };
jest.mock('../cloud/cloud-client.service.js', () => ({ CloudClientService: { getInstance: () => cloud } }));

const mockSync = jest.fn();
jest.mock('./plugin-sidecar.service.js', () => ({ syncSidecars: (...a: unknown[]) => mockSync(...a) }));

const mockLoad = jest.fn();
const mockSave = jest.fn();
jest.mock('../marketplace/marketplace.service.js', () => ({ loadManifest: (...a: unknown[]) => mockLoad(...a), saveManifest: (...a: unknown[]) => mockSave(...a) }));

import { getDefaultSidecarDeps, runSidecarSync, startSidecarSync } from './plugin-sidecar.wiring.js';

const log = { warn: jest.fn(), info: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  cloud.onConnected.mockReturnValue(() => undefined);
});

describe('getDefaultSidecarDeps', () => {
  it('routes the Apps calls to the real Apps service object', () => {
    expect(getDefaultSidecarDeps().apps).toBe(mockService);
  });

  it('isSignedIn follows the Cloud connection', () => {
    cloud.isConnected.mockReturnValue(false);
    expect(getDefaultSidecarDeps().isSignedIn()).toBe(false);
    cloud.isConnected.mockReturnValue(true);
    expect(getDefaultSidecarDeps().isSignedIn()).toBe(true);
  });

  it('lists teams with archived flag', async () => {
    mockTeams.mockResolvedValue([{ id: 't1', name: 'Product', archived: true }]);
    expect(await getDefaultSidecarDeps().listTeams()).toEqual([{ id: 't1', name: 'Product', archived: true }]);
  });

  it('fallback is the first non-archived team that has a leader, else null', async () => {
    mockTeams.mockResolvedValue([
      { id: 'a', name: 'Archived', archived: true, members: [{ id: 'm1', role: 'team-leader' }] },
      { id: 'b', name: 'NoLeader', members: [{ id: 'm2', role: 'developer' }] },
      { id: 'c', name: 'Product', members: [{ id: 'm3', role: 'team-leader' }] },
    ]);
    expect(await getDefaultSidecarDeps().fallbackTeam()).toBe('Product');
    mockTeams.mockResolvedValue([{ id: 'b', name: 'NoLeader', members: [{ id: 'm2', role: 'developer' }] }]);
    expect(await getDefaultSidecarDeps().fallbackTeam()).toBeNull();
  });
});

describe('runSidecarSync', () => {
  it('runs the sync with the default deps and the marketplace manifest store', async () => {
    mockSync.mockResolvedValue({ published: [], stillPending: [], ownerRepointed: [], errors: [] });
    await runSidecarSync();
    const [deps, store] = mockSync.mock.calls[0];
    expect(deps.apps).toBe(mockService);
    await store.loadManifest();
    expect(mockLoad).toHaveBeenCalled();
  });
});

describe('startSidecarSync', () => {
  it('registers a sign-in hook and runs it on each sign-in', async () => {
    cloud.isConnected.mockReturnValue(false);
    mockSync.mockResolvedValue({ published: ['p'], stillPending: [], ownerRepointed: [], errors: [] });
    startSidecarSync(log);
    expect(mockSync).not.toHaveBeenCalled();
    const hook = cloud.onConnected.mock.calls[0][0];
    await hook();
    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith('Plugin sidecar sync', expect.objectContaining({ published: ['p'] }));
  });

  it('also runs once at start when already signed in', async () => {
    cloud.isConnected.mockReturnValue(true);
    mockSync.mockResolvedValue({ published: [], stillPending: [], ownerRepointed: [], errors: [] });
    startSidecarSync(log);
    await new Promise((r) => setImmediate(r));
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it('a failing sync is logged as a warning and never thrown', async () => {
    cloud.isConnected.mockReturnValue(false);
    mockSync.mockRejectedValue(new Error('apps down'));
    startSidecarSync(log);
    await expect(cloud.onConnected.mock.calls[0][0]()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith('Plugin sidecar sync failed (non-fatal)', { error: 'apps down' });
  });

  it('returns the unsubscribe function', () => {
    const off = jest.fn();
    cloud.onConnected.mockReturnValue(off);
    cloud.isConnected.mockReturnValue(false);
    expect(startSidecarSync(log)).toBe(off);
  });
});
