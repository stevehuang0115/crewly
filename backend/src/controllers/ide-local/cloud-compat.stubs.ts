/**
 * What the IDE asks the Cloud for on first load that one computer has no
 * data for: each answered as the Cloud answers an account with nothing there,
 * so the page shows its empty state rather than an error.
 *
 * Nothing here reads or stores anything. A feature that gets real local data
 * moves out of this table into its own route.
 *
 * @module controllers/ide-local/cloud-compat.stubs
 */

import type { Request, RequestHandler, Response, Router } from 'express';

/** One "nothing here" answer: a Cloud GET path and the `data` it carries. */
export interface CloudCompatStub {
  /** Cloud path, as the IDE requests it */
  path: string;
  /** The `data` of `{ success: true, data }` */
  data: unknown;
  /** The Cloud takes this one without a token */
  open?: boolean;
}

/**
 * Every stubbed read, in the Cloud's own shapes.
 */
export const CLOUD_COMPAT_STUBS: readonly CloudCompatStub[] = [
  // Apps published to the account (Toolbox, the menu's app list).
  { path: '/api/apps/v1/portal/apps', data: { apps: [] } },
  { path: '/api/apps/v1/portal/apps/usage', data: { apps: [] } },
  { path: '/api/apps/v1/templates', data: { templates: [], total: 0 }, open: true },
  { path: '/api/apps/v1/portal/templates', data: { templates: [] } },
  // Account-level features that only exist with a Cloud account.
  { path: '/api/cloud/ops/me', data: { admin: false } },
  { path: '/api/cloud/connections', data: { connections: [] } },
  { path: '/api/cloud/links', data: { links: [] } },
  { path: '/api/cloud/meetings', data: { meetings: [] } },
  { path: '/api/cloud/meetings/participants', data: { agents: [], teams: [] } },
  { path: '/api/cloud/team-moves', data: [] },
  { path: '/api/cloud/backup', data: { backups: [] } },
  { path: '/api/cloud/push/config', data: { enabled: false, publicKey: null }, open: true },
];

/** A part of the Cloud that one computer does not have, and what to tell the owner who asks for it. */
export interface CloudOnlyArea {
  /** Cloud path prefix */
  prefix: string;
  /** Shown by the IDE where it shows the Cloud's own error */
  message: string;
}

/**
 * What only runs on Crewly Cloud: asked for from the local IDE, each answers
 * in words the owner can act on (same status and code as everything else that
 * is not on this computer).
 */
export const CLOUD_ONLY_AREAS: readonly CloudOnlyArea[] = [
  // A meeting's voice is made by the Cloud's live voice service; this computer only answers its questions.
  { prefix: '/api/cloud/talk', message: 'Meetings and voice run on Crewly Cloud and are not available from this computer yet. Sign in on crewlyai.com to hold one.' },
];

/**
 * Add the stubbed reads to the `/cloud-compat` router.
 *
 * @param router - The router
 * @param auth - The local-session gate
 *
 * @example
 * createCloudCompatRouter({ ...deps, extend: [addCloudCompatStubs] });
 */
export function addCloudCompatStubs(router: Router, auth: RequestHandler): void {
  for (const stub of CLOUD_COMPAT_STUBS) {
    const answer = (_req: Request, res: Response): void => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, data: stub.data });
    };
    if (stub.open) router.get(stub.path, answer);
    else router.get(stub.path, auth, answer);
  }
  for (const area of CLOUD_ONLY_AREAS) {
    router.use(area.prefix, (_req: Request, res: Response) => {
      res.status(404).json({ success: false, code: 'not_available_locally', error: area.message, message: area.message });
    });
  }
}
