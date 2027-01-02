/**
 * Which dashboard build this backend serves (#1010 review).
 *
 * After an upgrade, a tab that is still open runs the previous bundle. The
 * new bundle can tell when that happens to it in the future: the backend
 * stamps every `/api` response with the build it serves (the hashed entry
 * script of `frontend/dist/index.html`) and sends the same on each
 * socket.io connection. A tab whose own entry script differs shows "Crewly
 * was updated — reload". Bundles from before this change ignore both; for
 * them the owner-auth 401 says "Reload this page" in plain words instead.
 *
 * @module services/core/dashboard-build
 */

import * as fs from 'fs';
import { createHash } from 'crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { OWNER_AUTH_CONSTANTS } from '../../constants.js';

/**
 * The entry script of a built `index.html`.
 *
 * @param html - index.html content
 * @returns e.g. `/assets/index-b91a9801.js`, or null for a dev / unbuilt page
 */
export function parseDashboardEntry(html: string): string | null {
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    if (!/\btype=["']module["']/i.test(tag)) continue;
    const src = /\bsrc=["']([^"']+)["']/i.exec(tag)?.[1];
    if (src && src.includes('/assets/')) return src;
  }
  return null;
}

/**
 * CSP hash sources of the inline scripts of a built `index.html`.
 *
 * The page themes itself before first paint with an inline script
 * (`THEME_INIT_SCRIPT`); the Content-Security-Policy is `script-src 'self'`,
 * which blocks inline scripts unless their hash is listed. The hash is of
 * the script body exactly as served, so it is computed from the file
 * rather than written down (a changed script would silently stop running).
 *
 * @param html - index.html content
 * @returns e.g. `["'sha256-…'"]` — one per inline script, in order
 */
export function inlineScriptHashes(html: string): string[] {
  const out: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (/\bsrc=/i.test(m[1]) || m[2].trim() === '') continue;
    out.push(`'sha256-${createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
  }
  return out;
}

/**
 * Read the inline-script CSP hashes of the dashboard this backend serves.
 *
 * @param indexHtmlPath - Path of `frontend/dist/index.html`
 * @returns The hash sources, [] when there is no built dashboard
 */
export function loadInlineScriptHashes(indexHtmlPath: string): string[] {
  try {
    return inlineScriptHashes(fs.readFileSync(indexHtmlPath, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * Read the entry script of the dashboard this backend serves.
 *
 * @param indexHtmlPath - Path of `frontend/dist/index.html`
 * @returns The entry, or null when there is no built dashboard
 */
export function loadDashboardEntry(indexHtmlPath: string): string | null {
  try {
    return parseDashboardEntry(fs.readFileSync(indexHtmlPath, 'utf8'));
  } catch {
    return null;
  }
}

/** The dashboard page's title as it is built. */
const BUILT_TITLE = '<title>Crewly AI Studio</title>';

/**
 * The dashboard page as it is sent: under the new name its title carries that
 * name. Nothing else in the page is touched, so the hashes of its inline
 * scripts still hold.
 *
 * @param html - `frontend/dist/index.html` as built
 * @param name - The product's name in use
 * @returns The page to send
 */
export function dashboardPageFor(html: string, name: string): string {
  return name === 'Crewly' ? html : html.replace(BUILT_TITLE, `<title>${name}</title>`);
}

/**
 * Where opening this computer's address lands under the new name: the new
 * screens, when this computer has them. The classic dashboard still writes the
 * first name in its own texts, so under the new name it is no longer the
 * front door; it stays one click away ("Classic layout"), and is what opens
 * when the new screens are not here.
 *
 * @param input - The name in use, where the new screens open (null: not here), and the request's query and referer
 * @returns The path to send the browser to, or null to serve the classic dashboard
 */
export function landingRedirect(input: { name: string; ideUrl: string | null; query: Record<string, unknown>; referer: string | undefined }): string | null {
  if (input.name === 'Crewly') return null;
  const to = input.ideUrl;
  // A path on this origin only.
  if (!to || !to.startsWith('/') || to.startsWith('//') || to.includes('\\')) return null;
  // Asked for by name, or arrived from the new screens' own "Classic layout" link.
  if (Object.prototype.hasOwnProperty.call(input.query, 'classic')) return null;
  try {
    if (input.referer && new URL(input.referer).pathname.startsWith('/portal/')) return null;
  } catch {
    // not an address: no exception made
  }
  return to;
}

/**
 * Middleware stamping `/api` responses with the served build.
 *
 * @param entry - The served entry (null: stamps nothing)
 * @returns Express middleware
 */
export function dashboardBuildHeader(entry: string | null): RequestHandler {
  return (_req: Request, res: Response, next: NextFunction): void => {
    if (entry) res.setHeader(OWNER_AUTH_CONSTANTS.BUILD_HEADER, entry);
    next();
  };
}

/**
 * The socket.io message announcing the served build.
 *
 * @param entry - The served entry
 * @returns `{ type, payload: { entry }, timestamp }`, the gateway's message shape
 */
export function dashboardBuildMessage(entry: string): { type: string; payload: { entry: string }; timestamp: string } {
  return { type: OWNER_AUTH_CONSTANTS.BUILD_EVENT, payload: { entry }, timestamp: new Date().toISOString() };
}
