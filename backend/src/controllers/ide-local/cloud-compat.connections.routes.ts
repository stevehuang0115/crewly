/**
 * What this computer has connected, for the IDE's Settings → Connections.
 *
 * The IDE asks the Cloud which Slack workspaces and Google accounts the
 * account holds. Served from here, the answer is what this computer itself
 * uses: the Slack workspace it serves and the Google accounts it can get
 * access to. Both are made on crewlyai.com (a sign-in with Slack or Google
 * that comes back to the Cloud), so the two ways in from the IDE (Slack's
 * "Add to Slack" link and Google's consent request) answer in plain words
 * that this is done there, instead of failing.
 *
 * @module controllers/ide-local/cloud-compat.connections.routes
 */

import type { Request, RequestHandler, Response, Router } from 'express';
import { GOOGLE_WORKSPACE_CONSTANTS, IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { LoggerService } from '../../services/core/logger.service.js';

const logger = LoggerService.getInstance().createComponentLogger('CloudCompatConnections');
const C = IDE_LOCAL_CONSTANTS.CONNECTIONS;

/** The Slack workspace this computer serves, and the agents with a bot of their own. */
export interface LocalSlackState {
  /** The workspace; names are absent when Slack was set up with this computer's own app */
  workspace: { slackTeamId?: string; slackTeamName?: string; botUserId?: string };
  agents: Array<{ agentSession: string; displayName: string; teamId?: string }>;
}

/** One Google account this computer can use. */
export interface LocalGoogleAccount {
  email: string;
  products: string[];
  scopes: string[];
  grantedAt: string;
  isDefault?: boolean;
}

/** What the routes need from the running backend. */
export interface ConnectionRouteDeps {
  /** Slack as this computer has it; null when Slack is not connected here */
  slack: () => LocalSlackState | null;
  /** The Google accounts (asks the Cloud this computer is signed in to; empty when it is not) */
  google: () => Promise<LocalGoogleAccount[]>;
  now?: () => number;
}

/** Said when the owner tries to connect something that is connected on crewlyai.com. */
export const CONNECT_ON_CLOUD_MESSAGE = {
  slack: 'Slack is connected on crewlyai.com, not from this computer. Sign in there, open Settings → Connections and add Slack; this computer picks it up when it is signed in to the same account.',
  google: 'Google is connected on crewlyai.com, not from this computer. Sign in there, open Settings → Connections and add the Google account; this computer can use it when it is signed in to the same account.',
} as const;

/** Text safe inside HTML. */
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The page a "connect" link lands on when the connection is made on crewlyai.com.
 *
 * @param message - What to say
 * @param back - Where the owner came from (this backend), or null
 * @returns The HTML
 */
export function connectOnCloudHtml(message: string, back: string | null): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect on crewlyai.com</title>
<style>body{font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f6f4;color:#1c1c1a}main{max-width:460px;padding:24px}h1{font-size:18px;margin:0 0 8px}p{margin:0 0 16px}a{color:inherit;font-weight:600;margin-right:16px}@media(prefers-color-scheme:dark){body{background:#161615;color:#ededeb}}</style></head>
<body><main><h1>Not from this computer</h1><p>${esc(message)}</p><p><a href="${esc(C.CLOUD_PAGE)}" rel="noopener noreferrer">Open crewlyai.com</a>${back ? `<a href="${esc(back)}">Back</a>` : ''}</p></main></body></html>`;
}

/**
 * A return address, when it is on this backend.
 *
 * @param req - The request
 * @returns The address, or null
 */
function backOf(req: Request): string | null {
  const raw = typeof req.query.returnUrl === 'string' ? req.query.returnUrl : '';
  try {
    const url = new URL(raw);
    return url.host === req.get('host') && (url.protocol === 'http:' || url.protocol === 'https:') ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * The routes of this computer's connections, for the `/cloud-compat` router.
 *
 * @param deps - Slack and Google as this computer has them
 * @returns The function that adds them
 *
 * @example
 * createCloudCompatRouter({ ...rest, extend: [connectionRoutes(deps), addCloudCompatStubs] });
 */
export function connectionRoutes(deps: ConnectionRouteDeps): (router: Router, auth: RequestHandler) => void {
  const now = deps.now ?? Date.now;
  let kept: { at: number; accounts: LocalGoogleAccount[] } | null = null;

  const slack = (): LocalSlackState | null => {
    try {
      return deps.slack();
    } catch (error) {
      logger.warn('Slack state could not be read', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };

  return (router, auth) => {
    router.get('/api/cloud/slack/workspaces', auth, (_req: Request, res: Response) => {
      const state = slack();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        data: state
          ? [{
            connected: true,
            slackTeamId: state.workspace.slackTeamId ?? 'this-computer',
            slackTeamName: state.workspace.slackTeamName ?? 'Slack app set up on this computer',
            ...(state.workspace.botUserId ? { botUserId: state.workspace.botUserId } : {}),
            agentIdentities: state.agents.length,
          }]
          : [],
      });
    });

    router.get('/api/cloud/slack/agents', auth, (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        data: (slack()?.agents ?? []).map((a) => ({
          agentSession: a.agentSession,
          displayName: a.displayName,
          ...(a.teamId ? { crewlyTeamId: a.teamId } : {}),
          status: 'installed',
        })),
      });
    });

    // A link the owner follows (no session header can come with it): a page, not JSON.
    router.get('/api/cloud/slack/install', (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      res.type('html').send(connectOnCloudHtml(CONNECT_ON_CLOUD_MESSAGE.slack, backOf(req)));
    });

    router.get('/api/cloud/google/workspace/connections', auth, async (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        if (!kept || now() - kept.at > C.GOOGLE_TTL_MS) kept = { at: now(), accounts: await deps.google() };
      } catch (error) {
        // The Cloud did not answer: what was read before stands, else nothing is claimed.
        logger.warn('Google accounts could not be read', { error: error instanceof Error ? error.message : String(error) });
      }
      res.json({
        success: true,
        data: {
          accounts: (kept?.accounts ?? []).map((a) => ({
            email: a.email,
            products: a.products,
            missing: {},
            fullDrive: a.scopes.includes(GOOGLE_WORKSPACE_CONSTANTS.DRIVE_FULL_SCOPE),
            isDefault: a.isDefault === true,
            grantedAt: a.grantedAt,
          })),
        },
      });
    });

    router.post('/api/cloud/google/workspace/connect-url', auth, (_req: Request, res: Response) => {
      res.status(409).json({ success: false, code: 'connect_on_cloud', error: 'connect_on_cloud', message: CONNECT_ON_CLOUD_MESSAGE.google });
    });
  };
}
