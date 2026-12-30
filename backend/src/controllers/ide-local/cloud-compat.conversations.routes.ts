/**
 * The Cloud's conversation API (`/api/cloud/conversations/...`) answered
 * from this computer's own messages: same paths, statuses and shapes as
 * `services/auth/src/conversations/conversations.routes.ts`.
 *
 * @module controllers/ide-local/cloud-compat.conversations.routes
 */

import type { Request, RequestHandler, Response, Router } from 'express';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { LoggerService } from '../../services/core/logger.service.js';
import { CONVERSATION_SOURCES } from '../../services/cloud/conversation-ingest.contract.js';
import { LocalTalkError, validateTalkSend, type ConversationsLocalService } from '../../services/ide-local/conversations-local.service.js';
import { LocalWaitingError, validateWaitingAction, type WaitingLocalService } from '../../services/ide-local/waiting-local.service.js';
import type { WaitingActionKind } from '../../services/cloud/waiting-items.contract.js';

const logger = LoggerService.getInstance().createComponentLogger('CloudCompatConversations');

const BASE = '/api/cloud/conversations';

/** First value of a query parameter. */
function one(v: unknown): string | undefined {
  return typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined;
}

/** `sources=a,b` as the Cloud reads it: unknown names dropped, none left means no filter. */
function parseSources(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => (CONVERSATION_SOURCES as readonly string[]).includes(s));
  return list.length > 0 ? list : undefined;
}

function sendError(err: unknown, res: Response): void {
  if (err instanceof LocalTalkError || err instanceof LocalWaitingError) {
    res.status(err.status).json({ success: false, error: err.message, code: err.code });
    return;
  }
  logger.error('Conversation request failed', { error: err instanceof Error ? err.message : String(err) });
  res.status(500).json({ success: false, error: 'Internal server error', code: 'internal' });
}

/**
 * Build the conversation routes for the `/cloud-compat` router.
 *
 * @param conversations - The service, or null while the chat service is not up yet
 * @param waiting - The "waiting on you" service, or null while it is not up yet
 * @returns A function that adds the routes
 *
 * @example
 * createCloudCompatRouter({ ...deps, extend: [conversationRoutes(getIdeLocalConversations, getIdeLocalWaiting)] });
 */
export function conversationRoutes(
  conversations: () => ConversationsLocalService | null,
  waiting: () => WaitingLocalService | null = () => null,
): (router: Router, auth: RequestHandler) => void {
  return (router, auth) => {
    const notReady = (res: Response): void => {
      res.setHeader('Retry-After', '2');
      res.status(503).json({ success: false, error: 'Conversations are still starting on this computer', code: 'not_ready' });
    };
    /** Run a handler with the waiting service, or answer that it is not ready yet. */
    const withWaiting =
      (handler: (service: WaitingLocalService, req: Request, res: Response) => Promise<void>): RequestHandler =>
      (req, res) => {
        const service = waiting();
        if (!service) {
          notReady(res);
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        handler(service, req, res).catch((err) => {
          if (!res.headersSent) sendError(err, res);
        });
      };

    router.get(
      `${BASE}/waiting`,
      auth,
      withWaiting(async (service, _req, res) => {
        res.json({ success: true, data: await service.list() });
      }),
    );

    const act = (kind: WaitingActionKind): RequestHandler =>
      withWaiting(async (service, req, res) => {
        const body = validateWaitingAction(kind, req.body);
        if (!body.ok) {
          res.status(400).json({ success: false, error: body.error, code: 'invalid_request' });
          return;
        }
        res.status(202).json({ success: true, data: await service.act(req.params['itemId'] ?? '', body) });
      });
    router.post(`${BASE}/waiting/:itemId/accept`, auth, act('accept'));
    router.post(`${BASE}/waiting/:itemId/send-back`, auth, act('send_back'));

    /** Run a handler with the service, or answer that it is not ready yet. */
    const withService =
      (handler: (service: ConversationsLocalService, req: Request, res: Response) => Promise<void> | void): RequestHandler =>
      (req, res) => {
        const service = conversations();
        if (!service) {
          notReady(res);
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        Promise.resolve()
          .then(() => handler(service, req, res))
          .catch((err) => {
            if (!res.headersSent) sendError(err, res);
          });
      };

    router.get(
      `${BASE}/agents`,
      auth,
      withService(async (service, _req, res) => {
        res.json({ success: true, data: await service.listAgents() });
      }),
    );

    router.get(
      `${BASE}/agents/:agentKey/timeline`,
      auth,
      withService((service, req, res) => {
        const limit = one(req.query['limit']);
        const data = service.store.timeline(req.params['agentKey'] ?? '', {
          before: one(req.query['before']),
          beforeId: one(req.query['beforeId']),
          limit: limit ? Number(limit) : undefined,
          sources: parseSources(one(req.query['sources'])),
        });
        res.json({ success: true, data });
      }),
    );

    router.get(
      `${BASE}/channels/:instanceId/:channelLocalId/messages`,
      auth,
      withService((service, req, res) => {
        const limit = one(req.query['limit']);
        const data = service.store.channelMessages(req.params['instanceId'] ?? '', req.params['channelLocalId'] ?? '', {
          before: one(req.query['before']),
          beforeId: one(req.query['beforeId']),
          limit: limit ? Number(limit) : undefined,
        });
        res.json({ success: true, data });
      }),
    );

    router.post(
      `${BASE}/agents/:agentKey/messages`,
      auth,
      withService(async (service, req, res) => {
        const body = validateTalkSend(req.body);
        if (!body.ok) {
          res.status(400).json({ success: false, error: body.error, code: 'invalid_request' });
          return;
        }
        const data = await service.send(req.params['agentKey'] ?? '', body);
        res.status(201).json({ success: true, data });
      }),
    );

    router.post(
      `${BASE}/agents/:agentKey/read`,
      auth,
      withService(async (service, req, res) => {
        const at = (req.body as { at?: unknown } | undefined)?.at;
        const agentKey = req.params['agentKey'];
        if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0 || !agentKey || agentKey.length > 300) {
          res.status(400).json({ success: false, error: 'at (ms) is required', code: 'invalid_request' });
          return;
        }
        res.json({ success: true, data: await service.markRead(agentKey, at) });
      }),
    );

    router.get(
      `${BASE}/stream`,
      auth,
      withService(async (service, req, res) => {
        const sinceRaw = one(req.query['since']);
        const since = sinceRaw !== undefined && /^\d+$/.test(sinceRaw) ? parseInt(sinceRaw, 10) : undefined;
        const waitRaw = Number(one(req.query['wait']) ?? 0);
        const wait = Number.isFinite(waitRaw) ? Math.min(Math.max(0, waitRaw), IDE_LOCAL_CONSTANTS.MAX_LONG_POLL_MS) : 0;
        const release = wait > 0 && since !== undefined ? service.store.acquire() : () => undefined;
        if (!release) {
          res.setHeader('Retry-After', '2');
          res.status(429).json({ success: false, error: 'Too many open streams for this account', code: 'too_many_polls' });
          return;
        }
        // The browser dropped the request: stop holding it.
        const gone = new AbortController();
        const onClose = (): void => {
          if (!res.writableEnded) gone.abort();
        };
        res.on('close', onClose);
        try {
          const data = await service.store.stream(since, wait, gone.signal);
          if (!res.headersSent && !gone.signal.aborted) res.json({ success: true, data });
        } finally {
          res.off('close', onClose);
          release();
        }
      }),
    );
  };
}
