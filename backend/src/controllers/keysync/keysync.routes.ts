/**
 * Key sync REST routes, mounted at `/api/keysync` in `api.routes.ts`.
 *
 * - GET  /status   — state, this machine's fingerprint, machines
 * - POST /enable   — turn key sync on for this machine
 * - POST /sync     — poll now
 * - POST /approve  — `{ machineId, fingerprint }`
 * - POST /reject   — `{ machineId }`
 * - POST /revoke   — `{ machineId }`
 * - POST /leave    — turn it off on this machine
 * - GET  /replaced — values a join replaced (provider and dates only)
 * - POST /restore-replaced — `{ ids }`: put them back as normal edits
 *
 * @module controllers/keysync/keysync.routes
 */

import { Router } from 'express';
import { getKeysyncService } from '../../services/keysync/keysync.runtime.js';
import { getSettingsService } from '../../services/settings/settings.service.js';
import { createKeysyncHandlers, type KeysyncControllerDeps } from './keysync.controller.js';

/**
 * Create the router.
 *
 * @param deps - Override the service lookup and flag writer (tests)
 * @returns The router
 */
export function createKeysyncRouter(deps?: KeysyncControllerDeps): Router {
  const h = createKeysyncHandlers(deps ?? {
    getService: getKeysyncService,
    setEnabled: async (enabled) => { await getSettingsService().updateSettings({ keySync: { enabled } }); },
  });
  const router = Router();
  router.get('/status', h.status);
  router.post('/enable', h.enable);
  router.post('/sync', h.sync);
  router.post('/approve', h.approve);
  router.post('/reject', h.reject);
  router.post('/revoke', h.revoke);
  router.post('/leave', h.leave);
  router.get('/replaced', h.replaced);
  router.post('/restore-replaced', h.restoreReplaced);
  return router;
}
