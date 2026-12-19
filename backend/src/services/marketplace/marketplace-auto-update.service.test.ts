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
    }));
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

  it('updates a plugin as a unit through the plugin installer', async () => {
    mockListItems.mockResolvedValue([{ id: 'video-studio', type: 'plugin', version: '1.1.0', installStatus: 'update_available' }]);
    mockInstalled.mockResolvedValue([{ id: 'video-studio', type: 'plugin' }]);
    const { checkAndApplyUpdates: run } = await import('./marketplace-auto-update.service.js');

    const result = await run();

    expect(mockInstallPlugin).toHaveBeenCalledTimes(1);
    expect(mockUpdateItem).not.toHaveBeenCalled();
    expect(result.updated).toEqual(['video-studio@1.1.0']);
  });
});
