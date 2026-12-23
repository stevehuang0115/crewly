/**
 * Router factory for Phase 1 Chat endpoints.
 *
 * Wires `requireAuth` + controller handlers onto Express routes under
 * `/channels/*`. The parent `/api/chat/*` prefix is mounted by
 * `routes/api.routes.ts`, so paths defined here are relative.
 *
 * @module controllers/chat-v2/chat-v2.routes
 */

import { Router } from 'express';
import { requireAuth } from '../../middleware/require-auth.middleware.js';
import { requireOwner } from '../../middleware/caller-identity.middleware.js';
import { OpenFileError, type MessageFileOpener } from '../../services/chat-v2/message-file-open.js';
import { getMessageFileOpener } from '../../services/chat-v2/message-file-open.wiring.js';
import type { ChatV2Service } from '../../services/chat-v2/chat-v2.service.js';
import type { NextFunction, Request, Response } from 'express';
import {
  createChatV2Controller,
  rejectUnidentifiedChatWriter,
  type ChatV2ControllerDeps,
} from './chat-v2.controller.js';

/**
 * Every chat write needs an owner credential or an identified agent
 * (#1012): an anonymous post used to be stored as the owner's own words.
 *
 * @param req - Request
 * @param res - Response
 * @param next - Next
 */
function requireChatWriter(req: Request, res: Response, next: NextFunction): void {
  if (rejectUnidentifiedChatWriter(req, res)) return;
  next();
}

/**
 * `POST /chat/messages/:id/files/open` `{ name }` → `{ success, data: { handoffId, fileName, mimeType, sizeBytes, expiresAt } }`,
 * or `{ success: false, code, error }` (`message_not_found`, `file_not_found`,
 * `file_missing`, `too_large` (with `maxBytes`), `refused`, `upload_failed`, `cloud_full`, `busy`).
 *
 * With `{ name, progress: true }` the upload is followed instead of waited
 * for, so a file of up to 2 GB can be opened: the answer is the same 200 when
 * the file is in Cloud, or `202 { success, data: { status: 'uploading',
 * fileName, mimeType, sizeBytes, sentBytes } }` while it is on its way; the
 * portal asks again until it is 200. A machine from before this ignores
 * `progress` and answers the old way.
 *
 * @param opener - The opener (lazy, so tests and older callers need no Cloud)
 * @returns The handler
 */
export function openMessageFile(opener: () => Pick<MessageFileOpener, 'open'> & Partial<Pick<MessageFileOpener, 'openTracked'>>) {
  return async (req: Request, res: Response): Promise<void> => {
    const id = req.params['id'];
    const name = (req.body as { name?: unknown } | undefined)?.name;
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name || name.length > 512) {
      res.status(400).json({ success: false, code: 'validation', error: 'A message id and a file name are required.' });
      return;
    }
    const follow = (req.body as { progress?: unknown }).progress === true;
    try {
      const o = opener();
      if (follow && o.openTracked) {
        const state = await o.openTracked(id, name);
        if ('ready' in state) res.json({ success: true, data: state.ready });
        else res.status(202).json({ success: true, data: state.uploading });
        return;
      }
      res.json({ success: true, data: await o.open(id, name) });
    } catch (err) {
      if (err instanceof OpenFileError) {
        res.status(err.status).json({ success: false, code: err.code, error: err.message, ...(err.maxBytes ? { maxBytes: err.maxBytes } : {}) });
        return;
      }
      res.status(500).json({ success: false, code: 'internal', error: 'Could not open the file.' });
    }
  };
}

/**
 * Build the router for chat-v2 endpoints.
 *
 * Routes (mounted under `/api/chat`):
 * - `GET    /channels`
 * - `POST   /channels`
 * - `POST   /channels/dm/ensure` — find-or-create DM channel for an agent
 * - `POST   /channels/team/ensure` — find-or-create the canonical team channel
 * - `POST   /channels/huddle` — create an ad-hoc multi-agent group chat
 * - `GET    /channels/:id`
 * - `DELETE /channels/:id`
 * - `POST   /channels/:id/read` — mark read (forward-only), body `{seq?}`
 * - `POST   /channels/:id/unread` — mark a message unread, body `{seq}`
 * - `GET    /unread` — total + per-channel unread
 * - `GET    /channels/:id/messages`
 * - `POST   /channels/:id/messages`
 * - `GET    /search` — keyword search over the chat history the caller can see
 * - `GET    /agents` — directory of agents across all teams
 * - `GET    /presence/:agentId` — live presence for one agent
 * - `GET    /agents/:session/timeline` — one agent's messages across every surface
 *
 * @param service - Configured ChatV2Service
 * @param deps    - Optional gateway + dispatcher for realtime wiring; `fileOpener` for tests
 * @returns Express router
 */
export function createChatV2Router(
  service: ChatV2Service,
  deps: ChatV2ControllerDeps & { fileOpener?: Pick<MessageFileOpener, 'open'> & Partial<Pick<MessageFileOpener, 'openTracked'>> } = {},
): Router {
  const router = Router();
  const handlers = createChatV2Controller(service, deps);

  router.get('/channels', requireAuth, handlers.listChannels);
  router.post('/channels', requireAuth, requireChatWriter, handlers.createChannel);
  // `/channels/dm/ensure` and `/channels/team/ensure` must precede the
  // `/channels/:id` matchers so Express doesn't bind `:id = 'dm'`/`'team'`.
  router.post('/channels/dm/ensure', requireAuth, requireChatWriter, handlers.ensureDmChannel);
  router.post('/channels/team/ensure', requireAuth, requireChatWriter, handlers.ensureTeamChannel);
  router.post('/channels/huddle', requireAuth, requireChatWriter, handlers.createHuddle);
  router.get('/channels/:id', requireAuth, handlers.getChannel);
  router.patch('/channels/:id', requireAuth, requireChatWriter, handlers.renameChannel);
  router.put('/channels/:id/members', requireAuth, requireChatWriter, handlers.setHuddleMembers);
  router.delete('/channels/:id', requireAuth, requireChatWriter, handlers.archiveChannel);

  router.post('/channels/:id/read', requireAuth, requireChatWriter, handlers.markChannelRead);
  router.post('/channels/:id/unread', requireAuth, requireChatWriter, handlers.markChannelUnread);
  router.get('/unread', requireAuth, handlers.getUnread);

  router.get('/channels/:id/messages', requireAuth, handlers.listMessages);
  router.post('/channels/:id/messages', requireAuth, requireChatWriter, handlers.sendMessage);

  router.get('/search', requireAuth, handlers.searchMessages);

  router.get('/agents', requireAuth, handlers.listAgents);
  router.get('/agents/:session/timeline', requireAuth, handlers.getAgentTimeline);
  router.get('/presence/:agentId', requireAuth, handlers.getAgentPresence);

  // The portal opens a message's file: this machine uploads that one file as a
  // short-lived Cloud handoff. Owner only; the file is found through the message.
  router.post('/messages/:id/files/open', requireAuth, requireOwner, openMessageFile(() => deps.fileOpener ?? getMessageFileOpener(service)));

  return router;
}
