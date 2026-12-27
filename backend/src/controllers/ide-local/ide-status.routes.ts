/**
 * `GET /api/ide/status`: whether this computer has the IDE, its version and
 * where it opens. The dashboard's link and `crewly start` ask it. Nothing
 * here is secret; it sits under `/api` like the dashboard's other reads.
 *
 * @module controllers/ide-local/ide-status.routes
 */

import { Router, type Request, type Response } from 'express';
import type { IdeStatus } from '../../services/ide-local/ide-bundle.service.js';

/** What the route asks. */
export interface IdeStatusSource {
  status(): IdeStatus;
}

/**
 * Build the status route.
 *
 * @param bundle - The IDE's files on this computer (null: this install serves no IDE)
 * @returns A router for `/api`
 *
 * @example
 * app.use('/api', createIdeStatusRouter(getIdeBundle));
 */
export function createIdeStatusRouter(bundle: () => IdeStatusSource | null): Router {
  const router = Router();
  router.get('/ide/status', (_req: Request, res: Response) => {
    let status: IdeStatus = { available: false, version: null, url: null, arriving: false };
    try {
      status = bundle()?.status() ?? status;
    } catch {
      // No IDE is the answer when it cannot be worked out.
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(status);
  });
  return router;
}
