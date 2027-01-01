/**
 * Key sync REST handlers (`/api/keysync/*`), used by the CLI and, later, the
 * Settings page. Values never appear in a response: only machine names,
 * fingerprints, states and times.
 *
 * @module controllers/keysync/keysync.controller
 */

import { brand, brandText } from '../../../../config/brand.js';
import type { Request, RequestHandler, Response } from 'express';
import { KeysyncCloudError } from '../../services/keysync/keysync-cloud.client.js';
import type { KeysyncService } from '../../services/keysync/keysync.service.js';

/** What the handlers need from the outside. */
export interface KeysyncControllerDeps {
  /** The service for the signed-in account, or null when not signed in to Cloud. */
  getService: () => Promise<KeysyncService | null>;
  /** Persist the `keySync.enabled` flag. */
  setEnabled: (enabled: boolean) => Promise<void>;
}

const MACHINE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Create the handlers.
 *
 * @param deps - Service lookup and flag writer
 * @returns One handler per endpoint
 */
export function createKeysyncHandlers(deps: KeysyncControllerDeps): Record<'status' | 'enable' | 'sync' | 'approve' | 'reject' | 'revoke' | 'leave' | 'replaced' | 'restoreReplaced', RequestHandler> {
  const run = (job: (svc: KeysyncService, req: Request) => Promise<unknown>, needsBody?: 'machine' | 'machine+fingerprint' | 'ids'): RequestHandler =>
    async (req: Request, res: Response) => {
      try {
        const svc = await deps.getService();
        if (!svc) {
          res.status(409).json({ success: false, error: brandText('Sign in to Crewly Cloud first (crewly cloud login).') });
          return;
        }
        if (needsBody === 'ids') {
          const { ids } = (req.body ?? {}) as { ids?: unknown };
          if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || !ids.every((i) => typeof i === 'string' && i.length <= 300)) {
            res.status(400).json({ success: false, error: 'ids must be a list of replaced-entry ids' });
            return;
          }
        } else if (needsBody) {
          const { machineId, fingerprint } = (req.body ?? {}) as { machineId?: unknown; fingerprint?: unknown };
          if (typeof machineId !== 'string' || !MACHINE_ID_RE.test(machineId)) {
            res.status(400).json({ success: false, error: 'machineId is required' });
            return;
          }
          if (needsBody === 'machine+fingerprint' && (typeof fingerprint !== 'string' || fingerprint.trim() === '')) {
            res.status(400).json({ success: false, error: 'fingerprint is required: read it on the other machine\'s screen' });
            return;
          }
        }
        res.json({ success: true, data: await job(svc, req) });
      } catch (err) {
        if (err instanceof KeysyncCloudError) {
          res.status(502).json({ success: false, error: brand`Crewly Cloud refused the request (${err.status} ${err.code})` });
          return;
        }
        const message = err instanceof Error ? err.message : 'Key sync failed';
        res.status(message.startsWith('keysync:') ? 400 : 500).json({ success: false, error: message });
      }
    };

  return {
    status: run((svc) => svc.status()),
    enable: run(async (svc) => {
      const status = await svc.enable();
      await deps.setEnabled(true);
      return status;
    }),
    sync: run((svc) => svc.sync()),
    approve: run((svc, req) => svc.approve(req.body.machineId, req.body.fingerprint), 'machine+fingerprint'),
    reject: run((svc, req) => svc.reject(req.body.machineId), 'machine'),
    revoke: run((svc, req) => svc.revoke(req.body.machineId), 'machine'),
    replaced: run((svc) => svc.listReplaced()),
    restoreReplaced: run(async (svc, req) => ({ restored: await svc.restoreReplaced(req.body.ids) }), 'ids'),
    leave: run(async (svc) => {
      await svc.leave();
      await deps.setEnabled(false);
      return { state: 'off' };
    }),
  };
}
