/**
 * Builds the real {@link KeysyncService} from the running app's singletons
 * (Cloud connection, device identity, Settings) and keeps one per account.
 *
 * @module services/keysync/keysync.runtime
 */

import { KEYSYNC_CONSTANTS as K } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { LoggerService } from '../core/logger.service.js';
import { CloudClientService } from '../cloud/cloud-client.service.js';
import { DeviceIdentityService } from '../cloud/device-identity.service.js';
import { getSettingsService } from '../settings/settings.service.js';
import { HttpKeysyncCloud } from './keysync-cloud.client.js';
import { KeysyncService } from './keysync.service.js';

let current: { accountId: string; service: KeysyncService } | null = null;

/**
 * The account id: the `sub` claim of the Cloud access token.
 *
 * @param token - Access JWT
 * @returns The account id, or null when the token has none
 */
export function accountIdFromToken(token: string | null): string | null {
  if (!token) return null;
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: unknown };
    return typeof payload.sub === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(payload.sub) ? payload.sub : null;
  } catch {
    return null;
  }
}

/**
 * The key sync service for the signed-in account.
 *
 * @returns The service, or null when this machine is not signed in to Cloud
 */
export async function getKeysyncService(): Promise<KeysyncService | null> {
  const cloud = CloudClientService.getInstance();
  const accountId = accountIdFromToken(cloud.getToken());
  if (!accountId || !cloud.isConnected()) return null;
  if (current?.accountId === accountId) return current.service;
  current?.service.stop();
  const identity = await DeviceIdentityService.getInstance().getOrCreateIdentity();
  const settings = getSettingsService();
  const logger = LoggerService.getInstance().createComponentLogger('KeysyncService');
  const service = new KeysyncService({
    crewlyHome: getCrewlyHomePath(),
    accountId,
    machineId: identity.deviceId,
    deviceName: identity.deviceName,
    logger,
    cloud: new HttpKeysyncCloud({
      getBaseUrl: () => cloud.getCloudUrl(),
      getToken: () => cloud.getToken(),
      getDeviceId: async () => identity.deviceId,
      refreshToken: () => cloud.tryRefreshToken(),
    }),
    settings: {
      getApiKeys: async () => (await settings.getSettings()).apiKeys,
      applyApiKeys: async (next) => { await settings.applySyncedApiKeys(next); },
      setApiKeysLocal: async (next) => { await settings.setApiKeysLocal(next); },
      onApiKeysChanged: (l) => settings.onApiKeysChanged(l),
    },
  });
  current = { accountId, service };
  return service;
}

/**
 * Start sync at app start-up when the owner turned it on. The Cloud
 * connection may come up a little after start, so a missing connection is
 * retried a few times. Never throws.
 *
 * @param options - Retry count and delay (tests shorten them)
 * @returns true when a service was started
 */
export async function startKeysyncIfEnabled(
  options: { attempts?: number; delayMs?: number } = {},
): Promise<boolean> {
  const attempts = options.attempts ?? K.START_ATTEMPTS;
  const delayMs = options.delayMs ?? K.START_RETRY_MS;
  try {
    if (!(await getSettingsService().getSettings()).keySync?.enabled) return false;
    for (let i = 0; i < attempts; i++) {
      const service = await getKeysyncService();
      if (service) {
        await service.start();
        return true;
      }
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs).unref?.());
    }
    return false;
  } catch {
    return false;
  }
}

/** Forget the cached service (tests, sign-out). */
export function resetKeysyncRuntime(): void {
  current?.service.stop();
  current = null;
}
