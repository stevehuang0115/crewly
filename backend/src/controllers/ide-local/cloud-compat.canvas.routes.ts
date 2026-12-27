/**
 * The Cloud's org-chart API (`/api/cloud/canvas...`) and an agent's activity
 * timeline (`/api/cloud/board/agents/.../timeline`) answered from this
 * computer's own board: same paths, statuses and shapes as
 * `services/auth/src/board/canvas.routes.ts`.
 *
 * Not answered here (the catch-all says so in JSON): stopping an agent, its
 * terminal and browser frames. The view reports them as not available.
 *
 * @module controllers/ide-local/cloud-compat.canvas.routes
 */

import { randomUUID } from 'crypto';
import type { Request, RequestHandler, Response, Router } from 'express';
import { LoggerService } from '../../services/core/logger.service.js';
import type { BoardSnapshot, BoardTimelineEvent } from '../../services/board/board.types.js';
import type { StepEvent } from '../../services/board/canvas/canvas.types.js';
import { canvasEtag, stepsSince, toLocalBoardView, toLocalCanvasView, CANVAS_VIEW_STEPS } from '../../services/ide-local/canvas-local.view.js';
import { LocalTalkError, type ConversationsLocalService } from '../../services/ide-local/conversations-local.service.js';
import { LocalCanvasActionError, type CanvasLocalActions } from '../../services/ide-local/canvas-local.actions.js';
import { localAgentSession } from '../../services/ide-local/conversation-local.store.js';
import { parseTimelineBound } from '../board/board.controller.js';

const logger = LoggerService.getInstance().createComponentLogger('CloudCompatCanvas');

/** Instance and session ids, as the Cloud accepts them in these addresses. */
const ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;

/** Longest message from the org chart, as on the Cloud. */
const CANVAS_MESSAGE_MAX_CHARS = 4000;

/** What the routes read. */
export interface CanvasRouteDeps {
  /** This computer's board, or null before it is up */
  board: () => {
    getSnapshot(): Promise<BoardSnapshot>;
    timeline(session: string, range?: { since?: number; until?: number }): BoardTimelineEvent[];
  } | null;
  /** An agent's recent steps, oldest first */
  steps: (session: string, limit: number) => StepEvent[];
  /** Where a message to an agent goes, or null before conversations are up */
  conversations: () => Pick<ConversationsLocalService, 'send'> | null;
  /** Stop and terminal on this computer, or null when it cannot run them */
  actions?: () => Pick<CanvasLocalActions, 'stop' | 'terminalOpen' | 'terminalClose' | 'terminalRead' | 'terminalIsOpen'> | null;
  now?: () => number;
}

/** A refusal with the Cloud's status and code. */
class CanvasRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** First value of a header or query parameter. */
function one(v: unknown): string | undefined {
  return typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined;
}

/**
 * Build the canvas routes for the `/cloud-compat` router.
 *
 * @param deps - The board, the steps and the conversations
 * @returns A function that adds the routes
 *
 * @example
 * createCloudCompatRouter({ ...rest, extend: [canvasRoutes({ board: getBoardService, steps, conversations })] });
 */
export function canvasRoutes(deps: CanvasRouteDeps): (router: Router, auth: RequestHandler) => void {
  const now = deps.now ?? Date.now;
  return (router, auth) => {
    /** Answer `{ success, data }`, or the refusal in the Cloud's shape. */
    const wrap =
      (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
      (req, res) => {
        handler(req, res)
          .then((data) => {
            if (data !== undefined && !res.headersSent) res.status(200).json({ success: true, data });
          })
          .catch((err: unknown) => {
            if (res.headersSent) return;
            if (err instanceof CanvasRefusal || err instanceof LocalTalkError || err instanceof LocalCanvasActionError) {
              res.status(err.status).json({ success: false, code: err.code, error: err.message });
              return;
            }
            logger.error('Canvas request failed', { path: req.path, error: err instanceof Error ? err.message : String(err) });
            res.status(500).json({ success: false, code: 'internal', error: 'Internal server error' });
          });
      };
    const board = (res: Response): NonNullable<ReturnType<CanvasRouteDeps['board']>> => {
      const service = deps.board();
      if (!service) {
        res.setHeader('Retry-After', '2');
        throw new CanvasRefusal(503, 'not_ready', 'The board is still starting on this computer');
      }
      return service;
    };
    /** The agent named in the address, which must be on this computer. */
    const target = async (req: Request, res: Response): Promise<{ instanceId: string; session: string }> => {
      const instanceId = req.params['instanceId'] ?? '';
      const session = req.params['session'] ?? '';
      if (!ID_PATTERN.test(instanceId) || !ID_PATTERN.test(session)) throw new CanvasRefusal(400, 'invalid_request', 'Bad instanceId or session');
      const snapshot = await board(res).getSnapshot();
      if (snapshot.instanceId !== instanceId) throw new CanvasRefusal(404, 'machine_not_found', 'No such machine on this account');
      return { instanceId, session: localAgentSession(session) };
    };

    router.get(
      '/api/cloud/canvas',
      auth,
      wrap(async (req, res) => {
        const snapshot = await board(res).getSnapshot();
        const view = toLocalCanvasView(snapshot, (session) => deps.steps(session, CANVAS_VIEW_STEPS), now(), deps.actions?.() ?? null);
        const etag = canvasEtag(view);
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', 'no-cache');
        if (one(req.headers['if-none-match']) === etag) {
          res.status(304).end();
          return undefined;
        }
        return view;
      }),
    );

    router.get(
      '/api/cloud/board',
      auth,
      wrap(async (req, res) => {
        const view = toLocalBoardView(await board(res).getSnapshot(), now());
        const etag = canvasEtag(view);
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', 'no-cache');
        if (one(req.headers['if-none-match']) === etag) {
          res.status(304).end();
          return undefined;
        }
        return view;
      }),
    );

    router.get(
      '/api/cloud/canvas/agents/:instanceId/:session/steps',
      auth,
      wrap(async (req, res) => {
        const t = await target(req, res);
        res.setHeader('Cache-Control', 'no-store');
        return stepsSince(deps.steps(t.session, CANVAS_VIEW_STEPS), one(req.query['since']));
      }),
    );

    router.post(
      '/api/cloud/canvas/agents/:instanceId/:session/message',
      auth,
      wrap(async (req, res) => {
        const t = await target(req, res);
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
        if (!body) throw new CanvasRefusal(400, 'invalid_request', 'Body must be a JSON object');
        const text = typeof body['text'] === 'string' ? body['text'].trim() : '';
        if (!text) throw new CanvasRefusal(400, 'invalid_request', 'text is required');
        if (text.length > CANVAS_MESSAGE_MAX_CHARS) throw new CanvasRefusal(400, 'invalid_request', `text must be at most ${CANVAS_MESSAGE_MAX_CHARS} characters`);
        const cm = body['clientMessageId'];
        if (cm !== undefined && (typeof cm !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(cm))) {
          throw new CanvasRefusal(400, 'invalid_request', 'clientMessageId is invalid');
        }
        const conversations = deps.conversations();
        if (!conversations) {
          res.setHeader('Retry-After', '2');
          throw new CanvasRefusal(503, 'not_ready', 'Conversations are still starting on this computer');
        }
        const clientMessageId = typeof cm === 'string' ? cm : `canvas-${randomUUID()}`;
        // The same send as the conversation view's: recorded, then handed to the agent.
        const sent = await conversations.send(`${t.instanceId}:${t.session}`, { text, clientMessageId });
        return { status: sent.status, messageId: clientMessageId };
      }),
    );

    /** Stop and terminal, or an honest refusal when this computer cannot run them. */
    const actions = (): NonNullable<ReturnType<NonNullable<CanvasRouteDeps['actions']>>> => {
      const a = deps.actions?.() ?? null;
      if (!a) throw new CanvasRefusal(409, 'machine_unsupported', 'This computer cannot do that from here');
      return a;
    };

    router.post(
      '/api/cloud/canvas/agents/:instanceId/:session/stop',
      auth,
      wrap(async (req, res) => actions().stop((await target(req, res)).session)),
    );

    router.post(
      '/api/cloud/canvas/agents/:instanceId/:session/terminal/open',
      auth,
      wrap(async (req, res) => actions().terminalOpen((await target(req, res)).session)),
    );

    router.post(
      '/api/cloud/canvas/agents/:instanceId/:session/terminal/close',
      auth,
      wrap(async (req, res) => actions().terminalClose((await target(req, res)).session)),
    );

    router.get(
      '/api/cloud/canvas/agents/:instanceId/:session/terminal',
      auth,
      wrap(async (req, res) => {
        const t = await target(req, res);
        res.setHeader('Cache-Control', 'no-store');
        const raw = one(req.query['since']);
        const since = raw !== undefined && /^\d{1,12}$/.test(raw) ? Number(raw) : undefined;
        return actions().terminalRead(t.session, since);
      }),
    );

    // Pictures of a headless browser are a Cloud-side stream no computer sends yet
    // (the view never reports a headless browser here): "none yet", as Cloud answers.
    router.get(
      '/api/cloud/canvas/agents/:instanceId/:session/browser/frame',
      auth,
      wrap(async (req, res) => {
        await target(req, res);
        res.setHeader('Cache-Control', 'no-store');
        res.status(204).end();
        return undefined;
      }),
    );

    router.get(
      '/api/cloud/board/agents/:instanceId/:session/timeline',
      auth,
      wrap(async (req, res) => {
        const t = await target(req, res);
        const since = parseTimelineBound(req.query['since']);
        if (since === null) throw new CanvasRefusal(400, 'invalid_request', 'since must be an ISO 8601 time or epoch milliseconds');
        res.setHeader('Cache-Control', 'no-store');
        return { events: board(res).timeline(t.session, since !== undefined ? { since } : {}) };
      }),
    );
  };
}
