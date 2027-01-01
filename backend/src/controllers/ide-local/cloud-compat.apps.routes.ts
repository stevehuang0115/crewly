/**
 * The owner's apps, in the IDE this computer serves.
 *
 * Apps live on Crewly Cloud. A computer that is signed in there reads the
 * owner's own list with its Cloud login, so Toolbox shows the apps the agents
 * made rather than "no apps yet". Not signed in, or the Cloud does not answer:
 * the request falls through to the empty answer in `cloud-compat.stubs`.
 *
 * Read-only apart from "seen" (clears an app's unread marks). Deleting an app
 * and changing who can open it stay on crewlyai.com.
 *
 * @module controllers/ide-local/cloud-compat.apps.routes
 */

import { brandText } from '../../../../config/brand.js';
import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import type { AppsCloudClient } from '../../services/apps/apps-cloud.client.js';
import { LoggerService } from '../../services/core/logger.service.js';

const logger = LoggerService.getInstance().createComponentLogger('IdeLocalApps');

/** An app id, as the apps service makes them. */
const APP_ID = /^[a-z0-9]{1,40}$/;

/** Largest thumbnail passed on (bytes); the apps service stores far smaller ones. */
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

/**
 * Build the apps routes for the `/cloud-compat` router. Add them before
 * `addCloudCompatStubs`, which answers what these pass on.
 *
 * @param client - The apps client, or null before it exists
 * @returns A function that adds the routes
 *
 * @example
 * createCloudCompatRouter({ ...rest, extend: [appsRoutes(() => getAppsParts().client), addCloudCompatStubs] });
 */
export function appsRoutes(client: () => AppsCloudClient | null): (router: Router, auth: RequestHandler) => void {
  return (router, auth) => {
    /** A read of the owner's own data; anything that goes wrong is "nothing here". */
    const read =
      (path: string): RequestHandler =>
      (req: Request, res: Response, next: NextFunction) => {
        const c = client();
        if (!c || !c.isAvailable()) {
          next();
          return;
        }
        c.request<unknown>('GET', path, { asOwner: true })
          .then((data) => {
            res.setHeader('Cache-Control', 'no-store');
            res.json({ success: true, data });
          })
          .catch((err: unknown) => {
            logger.warn('Could not read the apps from Crewly Cloud', { path, error: err instanceof Error ? err.message : String(err) });
            next();
          });
      };
    router.get('/api/apps/v1/portal/apps', auth, read('/portal/apps'));
    router.get('/api/apps/v1/portal/apps/usage', auth, read('/portal/apps/usage'));

    router.get('/api/apps/v1/portal/apps/:appId/thumbnail', auth, (req: Request, res: Response) => {
      const appId = req.params['appId'] ?? '';
      const c = client();
      if (!APP_ID.test(appId) || !c || !c.isAvailable()) {
        res.status(404).json({ success: false, code: 'not_found', error: 'No thumbnail' });
        return;
      }
      c.download(`/portal/apps/${appId}/thumbnail`, { maxBytes: MAX_THUMBNAIL_BYTES, asOwner: true })
        .then((file) => {
          if (!file.contentType.startsWith('image/')) {
            res.status(404).json({ success: false, code: 'not_found', error: 'No thumbnail' });
            return;
          }
          res.setHeader('Content-Type', file.contentType);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'private, max-age=300');
          res.end(file.data);
        })
        .catch(() => {
          res.status(404).json({ success: false, code: 'not_found', error: 'No thumbnail' });
        });
    });

    router.post('/api/apps/v1/portal/apps/:appId/seen', auth, (req: Request, res: Response) => {
      const appId = req.params['appId'] ?? '';
      const c = client();
      if (!APP_ID.test(appId) || !c || !c.isAvailable()) {
        res.status(404).json({ success: false, code: 'not_found', error: 'App not found' });
        return;
      }
      c.request<unknown>('POST', `/portal/apps/${appId}/seen`, { asOwner: true, body: {} })
        .then((data) => res.json({ success: true, data: data ?? {} }))
        .catch((err: unknown) => {
          logger.warn('Could not mark the app seen', { error: err instanceof Error ? err.message : String(err) });
          res.status(502).json({ success: false, code: 'cloud_unreachable', error: brandText('Crewly Cloud did not answer') });
        });
    });
  };
}
