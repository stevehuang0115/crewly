/**
 * A plugin's own screen for the IDE on this computer
 * (`services/ide-local/plugin-screen-local.service`).
 *
 * The IDE asks for a screen the way it asks the Cloud
 * (`POST /api/apps/v1/login-tickets`) and gets an address on this backend:
 *
 *   <PREFIX>/plugin-screen/<appId>/<key>/            the page around the screen
 *   <PREFIX>/plugin-screen/<appId>/<key>/content/…   the plugin's files, sandboxed
 *   <PREFIX>/plugin-screen/<appId>/<key>/data/…      app data, for the page only
 *   <PREFIX>/plugin-screen/<appId>/<key>/changes     the app's change feed
 *
 * The key is made for one screen of one app when the IDE (with its session)
 * asks; the data paths also want the page's own header, which no other site
 * can send without this backend's leave.
 *
 * @module controllers/ide-local/cloud-compat.plugin-screen.routes
 */

import type { Request, RequestHandler, Response, Router } from 'express';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { LoggerService } from '../../services/core/logger.service.js';
import { AppsCloudError } from '../../services/apps/apps-cloud.client.js';
import {
  PLUGIN_SCREEN_ASSETS,
  PLUGIN_SCREEN_SDK_PATH,
  PluginScreenError,
  screenContentCsp,
  screenShellCsp,
  type PluginScreenLocalService,
  type PluginScreenSession,
} from '../../services/ide-local/plugin-screen-local.service.js';

const logger = LoggerService.getInstance().createComponentLogger('CloudCompatPluginScreen');
const S = IDE_LOCAL_CONSTANTS.PLUGIN_SCREEN;

/** The header the page around a screen sends with every data call. */
export const PLUGIN_SCREEN_HEADER = 'x-crewly-screen';

/** Text safe inside HTML. */
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The page around a screen.
 *
 * @param title - The screen's name
 * @returns The HTML
 */
export function screenShellHtml(title: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style>html,body{margin:0;height:100%;background:transparent}iframe{display:block;width:100%;height:100%;border:0;background:transparent}</style></head>
<body><iframe id="screen" title="${esc(title)}" sandbox="allow-scripts" allow="" src="content/"></iframe><script src="../../_shell.js"></script></body></html>
`;
}

/**
 * Build the plugin-screen routes for the `/cloud-compat` router.
 *
 * @param screens - The screens, or null before they can be shown
 * @returns A function that adds the routes
 *
 * @example
 * createCloudCompatRouter({ ...rest, extend: [pluginScreenRoutes(getIdeLocalPluginScreens)] });
 */
export function pluginScreenRoutes(screens: () => PluginScreenLocalService | null): (router: Router, auth: RequestHandler) => void {
  return (router, auth) => {
    const refuse = (res: Response, err: unknown, req: Request): void => {
      if (res.headersSent) return;
      if (err instanceof PluginScreenError || err instanceof AppsCloudError) {
        res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({ success: false, code: err.code, error: err.message });
        return;
      }
      logger.error('Plugin screen request failed', { path: req.path.replace(/\/[A-Za-z0-9_-]{20,}\//, '/<key>/'), error: err instanceof Error ? err.message : String(err) });
      res.status(500).json({ success: false, code: 'internal', error: 'Internal server error' });
    };
    const service = (): PluginScreenLocalService => {
      const s = screens();
      if (!s) throw new PluginScreenError(503, 'not_ready', 'Plugins are still starting on this computer');
      return s;
    };
    const origin = (req: Request): string => `${req.protocol}://${req.get('host') ?? 'localhost'}`;
    const open = (req: Request): PluginScreenSession => service().session(req.params['appId'] ?? '', req.params['key'] ?? '');
    const wrap =
      (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
      (req, res) => {
        handler(req, res)
          .then((data) => {
            if (data !== undefined && !res.headersSent) res.status(200).json({ success: true, data });
          })
          .catch((err: unknown) => refuse(res, err, req));
      };
    /** Only the page around the screen calls the data paths. */
    const fromPage: RequestHandler = (req, res, next) => {
      if (req.get(PLUGIN_SCREEN_HEADER) !== '1') {
        res.status(403).json({ success: false, code: 'forbidden', error: 'Only the plugin screen page may call this.' });
        return;
      }
      const from = req.get('origin');
      if (from && from !== origin(req)) {
        res.status(403).json({ success: false, code: 'forbidden', error: 'Only the plugin screen page may call this.' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      next();
    };
    const base = `${S.PATH}/:appId/:key`;

    router.post(
      '/api/apps/v1/login-tickets',
      auth,
      wrap(async (req) => {
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
        const opened = await service().openScreen(body['appId']);
        return { url: `${origin(req)}${IDE_LOCAL_CONSTANTS.PREFIX}${S.PATH}/${String(body['appId'])}/${opened.key}/`, expiresAt: opened.expiresAt };
      }),
    );

    router.get(`${S.PATH}/_shell.js`, (req, res) => {
      service()
        .asset(PLUGIN_SCREEN_ASSETS.SHELL)
        .then((data) => {
          res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'no-cache');
          res.status(200).end(data);
        })
        .catch((err: unknown) => refuse(res, err, req));
    });

    router.get(`${base}/`, (req, res) => {
      try {
        const s = open(req);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Security-Policy', screenShellCsp(origin(req)));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).end(screenShellHtml(s.title));
      } catch (err) {
        refuse(res, err, req);
      }
    });

    router.get(`${base}/content/*`, (req, res) => {
      const rel = (req.params as Record<string, string>)['0'] ?? '';
      (async () => {
        const s = open(req);
        const file = rel === PLUGIN_SCREEN_SDK_PATH ? { data: await service().asset(PLUGIN_SCREEN_ASSETS.SDK), contentType: 'text/javascript' } : await service().file(s, rel);
        res.setHeader('Content-Type', /^text\/|javascript|json|svg/.test(file.contentType) ? `${file.contentType}; charset=utf-8` : file.contentType);
        res.setHeader('Content-Security-Policy', screenContentCsp(origin(req)));
        // The sandboxed page has no origin: its own files must be readable from "another" one.
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).end(file.data);
      })().catch((err: unknown) => refuse(res, err, req));
    });

    router.get(
      `${base}/changes`,
      fromPage,
      wrap(async (req) => service().changes(open(req), req.query['since'])),
    );
    router.get(
      `${base}/data/:collection`,
      fromPage,
      wrap(async (req) => service().list(open(req), req.params['collection'] ?? '', { limit: req.query['limit'], after: req.query['after'] })),
    );
    router.get(
      `${base}/data/:collection/:docId`,
      fromPage,
      wrap(async (req) => service().get(open(req), req.params['collection'] ?? '', req.params['docId'] ?? '')),
    );
    router.post(
      `${base}/data/:collection`,
      fromPage,
      wrap(async (req) => service().write(open(req), 'POST', req.params['collection'] ?? '', undefined, req.body)),
    );
    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
      router[method.toLowerCase() as 'put' | 'patch' | 'delete'](
        `${base}/data/:collection/:docId`,
        fromPage,
        wrap(async (req) => service().write(open(req), method, req.params['collection'] ?? '', req.params['docId'] ?? '', req.body)),
      );
    }
  };
}
