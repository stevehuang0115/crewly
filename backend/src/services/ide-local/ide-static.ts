/**
 * Serves the IDE's static build (plain files exported from the web app) from
 * this backend: `/portal/next/toolbox` is `portal/next/toolbox.html`,
 * `/_next/…` and the build's other files are themselves. `/` is not the
 * IDE's: the dashboard keeps it.
 *
 * The pages run inline scripts (the export's data, the theme, the script that
 * points the IDE at this computer), so each page gets its own
 * Content-Security-Policy listing the hashes of exactly the scripts in that
 * file — nothing else inline runs, and no `unsafe-eval`.
 *
 * @module services/ide-local/ide-static
 */

import * as fs from 'fs';
import * as path from 'path';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { inlineScriptHashes } from '../core/dashboard-build.js';

/** URL prefixes this middleware never answers. */
const NOT_IDE = ['/api', IDE_LOCAL_CONSTANTS.PREFIX, '/health', '/socket.io', '/ws', '/h5'] as const;

/**
 * The files of the build a URL path may mean, most likely first.
 *
 * @param urlPath - Request path (not yet decoded)
 * @returns Paths relative to the build folder; [] when the path is not the IDE's
 *
 * @example
 * ideFileCandidates('/portal/next/toolbox') // ['portal/next/toolbox.html', 'portal/next/toolbox/index.html']
 * ideFileCandidates('/_next/static/a.js')   // ['_next/static/a.js']
 * ideFileCandidates('/')                    // []
 */
export function ideFileCandidates(urlPath: string): string[] {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return [];
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return [];
  const parts = decoded.split('/').filter((p) => p.length > 0);
  // `/` stays the dashboard's; no path may climb out of the folder or name a hidden file.
  if (parts.length === 0 || parts.some((p) => p === '..' || p === '.' || p.startsWith('.'))) return [];
  const rel = parts.join('/');
  if (rel === 'index.html' || rel === 'index.txt') return [];
  if (path.posix.extname(rel)) return [rel];
  return [`${rel}.html`, `${rel}/index.html`];
}

/**
 * Whether a path is under a prefix only the IDE uses.
 *
 * @param urlPath - Request path
 * @returns True for `/portal…` and `/_next…`
 */
export function isIdeOwnPath(urlPath: string): boolean {
  return IDE_LOCAL_CONSTANTS.OWN_PREFIXES.some((p) => urlPath === p || urlPath.startsWith(`${p}/`));
}

/**
 * The Content-Security-Policy of one IDE page.
 *
 * @param html - The page as served
 * @returns Header value
 */
export function ideContentSecurityPolicy(html: string): string {
  const hashes = [...new Set(inlineScriptHashes(html))];
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "font-src 'self' data:",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "img-src 'self' data: https: blob:",
    "media-src 'self' data: blob:",
    "object-src 'none'",
    `script-src 'self'${hashes.length ? ` ${hashes.join(' ')}` : ''}`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    // What the IDE asks Crewly Cloud for is rewritten to this origin; nothing else is called.
    "connect-src 'self' ws: wss: blob:",
    "worker-src 'self' blob:",
  ].join('; ');
}

interface CachedPolicy {
  mtimeMs: number;
  size: number;
  policy: string;
}

/**
 * Middleware serving the IDE's files. Goes after the dashboard's own static
 * files (so a file both have stays the dashboard's) and before its catch-all.
 *
 * The folder is asked for on every request, so an IDE that arrives after the
 * backend started (downloaded on first run) or is replaced by a newer one is
 * served without a restart. With no IDE the request is passed on untouched.
 *
 * @param dir - The build folder, or a function giving the one in use now (null: no IDE)
 * @returns Express middleware
 */
export function createIdeStaticMiddleware(dir: string | (() => string | null)): RequestHandler {
  const currentRoot = typeof dir === 'string' ? (): string | null => dir : dir;
  const policies = new Map<string, CachedPolicy>();

  const statFile = async (root: string, rel: string): Promise<{ file: string; stat: fs.Stats } | null> => {
    const file = path.resolve(root, rel);
    if (file !== root && !file.startsWith(root + path.sep)) return null;
    try {
      const stat = await fs.promises.stat(file);
      return stat.isFile() ? { file, stat } : null;
    } catch {
      return null;
    }
  };

  const sendPage = async (res: Response, found: { file: string; stat: fs.Stats }, status: number): Promise<void> => {
    let cached = policies.get(found.file);
    const html = await fs.promises.readFile(found.file, 'utf8');
    if (!cached || cached.mtimeMs !== found.stat.mtimeMs || cached.size !== found.stat.size) {
      cached = { mtimeMs: found.stat.mtimeMs, size: found.stat.size, policy: ideContentSecurityPolicy(html) };
      policies.set(found.file, cached);
    }
    res.status(status);
    res.setHeader('Content-Security-Policy', cached.policy);
    // A page names its scripts by content hash: it must be asked for again after an update.
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(html);
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    const urlPath = req.path;
    if (NOT_IDE.some((p) => urlPath === p || urlPath.startsWith(`${p}/`))) {
      next();
      return;
    }
    const configured = currentRoot();
    if (!configured) {
      next();
      return;
    }
    const root = path.resolve(configured);
    // "The IDE" without a page is its home.
    if (IDE_LOCAL_CONSTANTS.HOME_ALIASES.includes(urlPath.length > 1 ? urlPath.replace(/\/+$/, '') : urlPath)) {
      res.setHeader('Cache-Control', 'no-cache');
      res.redirect(302, IDE_LOCAL_CONSTANTS.HOME_URL);
      return;
    }
    // An address with a language in front (as on Crewly Cloud) is the same page here: this
    // IDE has one address for every language, and the dashboard's page there is blank.
    const bare = urlPath.replace(/^\/(?:en|zh|es)(?=\/portal(?:\/|$))/, '');
    if (bare !== urlPath) {
      const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
      res.setHeader('Cache-Control', 'no-cache');
      res.redirect(302, `${bare}${query}`);
      return;
    }
    void (async () => {
      for (const rel of ideFileCandidates(urlPath)) {
        const found = await statFile(root, rel);
        if (!found) continue;
        if (rel.endsWith('.html')) {
          await sendPage(res, found, 200);
          return;
        }
        // Next's build files carry their content hash in the name.
        res.setHeader('Cache-Control', urlPath.startsWith('/_next/static/') ? 'public, max-age=31536000, immutable' : 'no-cache');
        res.sendFile(found.file, (err) => {
          if (err && !res.headersSent) next(err);
        });
        return;
      }
      if (!isIdeOwnPath(urlPath)) {
        next();
        return;
      }
      // Under the IDE's own prefixes a missing file is missing — not the dashboard's page.
      const notFound = path.posix.extname(urlPath) ? null : await statFile(root, '404.html');
      if (notFound) await sendPage(res, notFound, 404);
      else res.status(404).type('text/plain').send('Not found');
    })().catch(next);
  };
}
