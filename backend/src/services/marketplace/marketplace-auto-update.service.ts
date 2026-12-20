/**
 * Marketplace Auto-Update Service
 *
 * Periodically checks the registry for updates to installed marketplace items
 * and automatically applies them. This means pushing new skills/templates to
 * the git repo will propagate to all OSS instances without manual intervention.
 *
 * Runs on a configurable interval (default: 6 hours).
 * Only updates items that are already installed — does not auto-install new items.
 *
 * @module services/marketplace/marketplace-auto-update
 */

import { LoggerService } from '../core/logger.service.js';
import { fetchRegistry, getInstalledItems, listItems } from './marketplace.service.js';
import { updateItem } from './marketplace-installer.service.js';
import { compareVersions, createDefaultDeps, installPlugin } from '../crewly-plugin/plugin-installer.service.js';
import { fetchPluginRegistry } from '../crewly-plugin/plugin-registry.service.js';
import type { PluginRegistryItem } from '../crewly-plugin/plugin-manifest.types.js';
import type { MarketplaceItemWithStatus } from '../../types/marketplace.types.js';

const logger = LoggerService.getInstance().createComponentLogger('MarketplaceAutoUpdate');

/** Default check interval: 6 hours */
const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Minimum interval: 10 minutes (to prevent abuse) */
const MIN_CHECK_INTERVAL_MS = 10 * 60 * 1000;

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let isRunning = false;

/**
 * Checks for updates and applies them.
 *
 * @returns Summary of what was updated
 */
export async function checkAndApplyUpdates(): Promise<{
  checked: number;
  updated: string[];
  failed: string[];
  skipped: number;
}> {
  const result = { checked: 0, updated: [] as string[], failed: [] as string[], skipped: 0 };

  if (isRunning) {
    logger.debug('Auto-update already in progress, skipping');
    return result;
  }

  isRunning = true;
  try {
    // Force-refresh the registry to get latest versions
    await fetchRegistry(true);

    // Find installed items with available updates
    const allItems = await listItems();
    // A skill that belongs to a plugin is never updated alone: the plugin is
    // updated as a unit, after the edit check (spec 4.2).
    const installed = await getInstalledItems();
    const inPlugin = new Set(installed.filter((r) => r.type === 'skill' && r.plugin).map((r) => r.id));
    const candidates = allItems.filter((i) => i.installStatus === 'update_available');
    const updatable = candidates.filter((i) => !(i.type === 'skill' && inPlugin.has(i.id)));
    result.skipped += candidates.length - updatable.length;
    result.checked = allItems.filter((i) => i.installStatus !== 'not_installed').length;

    // Plugins are listed in their own registry (never in the skills registry old
    // clients read), so read it separately and compare with the installed records.
    const installedPlugins = installed.filter((r) => r.type === 'plugin');
    const pluginUpdates: PluginRegistryItem[] = [];
    if (installedPlugins.length > 0) {
      const pluginRegistry = await fetchPluginRegistry();
      result.checked += installedPlugins.length;
      for (const record of installedPlugins) {
        const listed = pluginRegistry.find((p) => p.id === record.id);
        if (listed && compareVersions(listed.version, record.version) > 0) pluginUpdates.push(listed);
      }
    }

    if (updatable.length === 0 && pluginUpdates.length === 0) {
      logger.debug('No marketplace updates available', { checkedItems: result.checked });
      return result;
    }

    logger.info('Marketplace updates available', {
      count: updatable.length,
      items: updatable.map((i) => `${i.id}@${i.version}`),
    });

    // Apply updates sequentially (avoid concurrent file operations)
    for (const item of pluginUpdates) {
      try {
        // An update that asks for more permissions waits for the owner (spec 6.2).
        const r = await installPlugin(item, await createDefaultDeps(), { blockPermissionGrowth: true });
        if (r.success) {
          result.updated.push(`${item.id}@${item.version}`);
        } else if (r.skipped) {
          result.skipped += 1;
          logger.info('Plugin update waits for the owner (permissions grew)', { id: item.id, reason: r.message });
        } else {
          result.failed.push(`${item.id}: ${r.message}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result.failed.push(`${item.id}: ${msg}`);
      }
    }

    for (const item of updatable) {
      try {
        const updateResult = await updateItem(item);
        if (updateResult.success) {
          result.updated.push(`${item.id}@${item.version}`);
          logger.info('Auto-updated marketplace item', {
            id: item.id,
            version: item.version,
          });
        } else {
          result.failed.push(`${item.id}: ${updateResult.message}`);
          logger.warn('Auto-update failed for item', {
            id: item.id,
            error: updateResult.message,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result.failed.push(`${item.id}: ${msg}`);
        logger.warn('Auto-update exception', { id: item.id, error: msg });
      }
    }

    if (result.updated.length > 0) {
      logger.info('Auto-update cycle complete', {
        updated: result.updated.length,
        failed: result.failed.length,
      });
    }

    return result;
  } finally {
    isRunning = false;
  }
}

/**
 * Starts the periodic auto-update loop.
 *
 * @param intervalMs - Check interval in milliseconds (default: 6 hours)
 */
export function startAutoUpdate(intervalMs = DEFAULT_CHECK_INTERVAL_MS): void {
  if (intervalHandle) {
    logger.debug('Auto-update already running');
    return;
  }

  const safeInterval = Math.max(intervalMs, MIN_CHECK_INTERVAL_MS);

  // Run first check after a delay (don't block startup)
  setTimeout(() => {
    checkAndApplyUpdates().catch((err) => {
      logger.debug('Initial auto-update check failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, 60_000); // 1 minute after startup

  // Then run periodically
  intervalHandle = setInterval(() => {
    checkAndApplyUpdates().catch((err) => {
      logger.debug('Periodic auto-update check failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, safeInterval);

  logger.info('Marketplace auto-update started', {
    intervalHours: Math.round(safeInterval / 3600000 * 10) / 10,
  });
}

/**
 * Stops the periodic auto-update loop.
 */
export function stopAutoUpdate(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    logger.info('Marketplace auto-update stopped');
  }
}
