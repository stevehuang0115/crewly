/**
 * Marketplace Auto-Update Service Tests
 *
 * @module services/marketplace/marketplace-auto-update.service.test
 */

import { checkAndApplyUpdates, startAutoUpdate, stopAutoUpdate } from './marketplace-auto-update.service.js';

describe('MarketplaceAutoUpdate', () => {
  afterEach(() => {
    stopAutoUpdate();
  });

  it('should export checkAndApplyUpdates function', () => {
    expect(typeof checkAndApplyUpdates).toBe('function');
  });

  it('should export startAutoUpdate function', () => {
    expect(typeof startAutoUpdate).toBe('function');
  });

  it('should export stopAutoUpdate function', () => {
    expect(typeof stopAutoUpdate).toBe('function');
  });
});

describe('MarketplaceAutoUpdate with plugins', () => {
  const mockListItems = jest.fn();
  const mockInstalled = jest.fn();
  const mockUpdateItem = jest.fn();
  const mockInstallPlugin = jest.fn();
  const mockPluginRegistry = jest.fn();

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('./marketplace.service.js', () => ({
      fetchRegistry: jest.fn(),
      listItems: mockListItems,
      getInstalledItems: mockInstalled,
    }));
    jest.doMock('./marketplace-installer.service.js', () => ({ updateItem: mockUpdateItem }));
    jest.doMock('../crewly-plugin/plugin-installer.service.js', () => ({
      installPlugin: mockInstallPlugin,
      createDefaultDeps: jest.fn().mockResolvedValue({}),
      compareVersions: (a: string, b: string) => {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
        return 0;
      },
    }));
    jest.doMock('../crewly-plugin/plugin-registry.service.js', () => ({ fetchPluginRegistry: mockPluginRegistry }));
    mockPluginRegistry.mockResolvedValue([]);
    mockUpdateItem.mockResolvedValue({ success: true, message: 'ok' });
    mockInstallPlugin.mockResolvedValue({ success: true, message: 'ok' });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('never updates a skill that belongs to a plugin on its own, but updates other skills', async () => {
    mockListItems.mockResolvedValue([
      { id: 'video-brief', type: 'skill', version: '1.1.0', installStatus: 'update_available' },
      { id: 'pdf-tools', type: 'skill', version: '2.0.0', installStatus: 'update_available' },
    ]);
    mockInstalled.mockResolvedValue([
      { id: 'video-brief', type: 'skill', plugin: 'video-studio' },
      { id: 'pdf-tools', type: 'skill' },
    ]);
    const { checkAndApplyUpdates: run } = await import('./marketplace-auto-update.service.js');

    const result = await run();

    expect(mockUpdateItem).toHaveBeenCalledTimes(1);
    expect(mockUpdateItem.mock.calls[0][0].id).toBe('pdf-tools');
    expect(result.skipped).toBe(1);
    expect(result.updated).toEqual(['pdf-tools@2.0.0']);
  });

  it('updates a plugin from the plugin registry, with the skills registry holding no plugin', async () => {
    mockListItems.mockResolvedValue([]);
    mockInstalled.mockResolvedValue([{ id: 'video-studio', type: 'plugin', version: '1.0.0' }]);
    mockPluginRegistry.mockResolvedValue([{ id: 'video-studio', type: 'plugin', version: '1.1.0' }]);
    const { checkAndApplyUpdates: run } = await import('./marketplace-auto-update.service.js');

    const result = await run();

    expect(mockInstallPlugin).toHaveBeenCalledTimes(1);
    expect(mockInstallPlugin.mock.calls[0][2]).toEqual({ blockPermissionGrowth: true });
    expect(mockUpdateItem).not.toHaveBeenCalled();
    expect(result.updated).toEqual(['video-studio@1.1.0']);
  });

  it('does nothing when the plugin registry lists the same version or is unreachable', async () => {
    mockListItems.mockResolvedValue([]);
    mockInstalled.mockResolvedValue([{ id: 'video-studio', type: 'plugin', version: '1.1.0' }]);
    const { checkAndApplyUpdates: run } = await import('./marketplace-auto-update.service.js');
    mockPluginRegistry.mockResolvedValue([{ id: 'video-studio', type: 'plugin', version: '1.1.0' }]);
    expect((await run()).updated).toEqual([]);
    mockPluginRegistry.mockResolvedValue([]);
    expect((await run()).updated).toEqual([]);
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it('counts a plugin update held back for permissions as skipped, not failed', async () => {
    mockListItems.mockResolvedValue([]);
    mockInstalled.mockResolvedValue([{ id: 'video-studio', type: 'plugin', version: '1.0.0' }]);
    mockPluginRegistry.mockResolvedValue([{ id: 'video-studio', type: 'plugin', version: '2.0.0' }]);
    mockInstallPlugin.mockResolvedValue({ success: false, skipped: true, message: 'asks for network' });
    const { checkAndApplyUpdates: run } = await import('./marketplace-auto-update.service.js');

    const result = await run();

    expect(result.skipped).toBe(1);
    expect(result.failed).toEqual([]);
    expect(result.updated).toEqual([]);
  });
});
