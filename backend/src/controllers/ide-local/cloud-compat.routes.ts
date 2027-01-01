/**
 * `/cloud-compat`: Crewly Cloud's API paths, answered by this computer.
 *
 * The IDE's local build sends everything it would ask `api.crewlyai.com` to
 * `/cloud-compat/<same path>` on this backend. This router answers the paths
 * the IDE uses with the Cloud's request and response shapes:
 *
 * - sign-in: `POST /api/cloud/local-session` (owner cookie + CSRF only) mints
 *   the token pair; every other route wants `Authorization: Bearer <token>`;
 * - the relay to "the computer": queues, long-poll, owner requests — handled
 *   in-process by the same handlers as the real relay path;
 * - this computer as the account's only instance, and the IDE's preferences.
 *
 * Anything not answered here is a JSON 404 — never the dashboard's HTML.
 *
 * @module controllers/ide-local/cloud-compat.routes
 */

import { brandText } from '../../../../config/brand.js';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { LoggerService } from '../../services/core/logger.service.js';
import type { PeerVerdict } from '../../services/core/peer-process.service.js';
import type { OwnerAvatarPicture } from '../../services/ide-local/owner-avatar-local.service.js';
import type { LocalSessionService, LocalTokenClaims } from '../../services/ide-local/local-session.service.js';
import { RelayLoopbackError, type RelayLoopbackService } from '../../services/ide-local/relay-loopback.service.js';
import { UiPrefsError, type UiPrefsStore } from '../../services/ide-local/ui-prefs.store.js';

const logger = LoggerService.getInstance().createComponentLogger('CloudCompat');

/** Dependencies of the router. */
export interface CloudCompatDeps {
  sessions: LocalSessionService;
  relay: RelayLoopbackService;
  prefs: UiPrefsStore;
  /** This computer as the Cloud lists an instance (`SlackInstanceView`) */
  instance: () => Promise<Record<string, unknown>>;
  /**
   * What makes a request the owner's on `/api` (API-token gate, caller
   * identity, `requireOwner`), in order — put in front of the sign-in route.
   */
  ownerGate: RequestHandler[];
  /** The owner's picture kept from Crewly Cloud (absent: there is never one) */
  avatar?: { read(): OwnerAvatarPicture | null };
  /** Tells which local process sent a request; an agent's is refused even with a token. */
  peers?: { classify(socket: Request['socket']): Promise<PeerVerdict> };
  /** More routes (mounted after the built-in ones, before the 404), given the token check. */
  extend?: Array<(router: Router, auth: RequestHandler) => void>;
}

/**
 * The token a request presents: the `Authorization` header, or `?token=` on a
 * read (a stream the browser cannot give headers to), as on the Cloud.
 *
 * @param req - Request
 * @returns The token, or null
 */
export function presentedToken(req: Pick<Request, 'headers' | 'query' | 'method'>): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ') && header.length > 7) return header.slice(7);
  const query = req.query?.['token'];
  if (req.method === 'GET' && typeof query === 'string' && query) return query;
  return null;
}

/**
 * The signed-in local owner of a request that passed {@link createLocalSessionAuth}.
 *
 * @param res - Response
 * @returns The token's claims
 */
export function localOwner(res: Response): LocalTokenClaims {
  return res.locals['localOwner'] as LocalTokenClaims;
}

/**
 * Middleware: the request carries a valid local access token, and was not
 * sent by an agent's process.
 *
 * The signing secret is a file in CREWLY_HOME, which an agent running as the
 * same OS user could read; so, as with the owner API token, a request from an
 * agent's process tree is not the owner's whatever it presents.
 *
 * @param sessions - Token service
 * @param peers - Process classifier (optional)
 * @returns Express middleware
 */
export function createLocalSessionAuth(sessions: LocalSessionService, peers?: CloudCompatDeps['peers']): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = presentedToken(req);
    const claims = sessions.verify(token, 'access');
    if (!claims) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(401).json({ success: false, code: 'unauthenticated', error: token ? 'Invalid or expired token' : 'Authentication required.' });
      return;
    }
    const accept = (): void => {
      res.locals['localOwner'] = claims;
      next();
    };
    if (!peers) {
      accept();
      return;
    }
    peers
      .classify(req.socket)
      .then((verdict) => {
        if (verdict.kind === 'agent') {
          logger.warn('Refused a local IDE token presented by an agent process', { session: verdict.session, signal: verdict.signal, path: req.path });
          res.status(403).json({ success: false, code: 'forbidden', error: brandText('Only the owner, from the Crewly IDE.') });
          return;
        }
        accept();
      })
      .catch(() => accept());
  };
}

function sendRelayError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof RelayLoopbackError) {
    res.status(err.status).json({ success: false, ...(err.code ? { code: err.code } : {}), error: err.error });
    return;
  }
  next(err);
}

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
}

/**
 * Build the `/cloud-compat` router.
 *
 * @param deps - Services and gates
 * @returns Router to mount at {@link IDE_LOCAL_CONSTANTS.PREFIX}
 */
export function createCloudCompatRouter(deps: CloudCompatDeps): Router {
  const router = Router();
  const auth = createLocalSessionAuth(deps.sessions, deps.peers);
  const { sessions, relay, prefs } = deps;

  // Nothing here is a document to cache or to index.
  router.use((_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex');
    next();
  });

  // -------------------------------------------------------------------
  // Sign-in
  // -------------------------------------------------------------------

  router.post('/api/cloud/local-session', ...deps.ownerGate, (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    sessions
      .mint()
      .then((pair) => res.json(pair))
      .catch(next);
  });

  router.get('/api/cloud/health', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok', service: 'crewly-local', timestamp: new Date().toISOString() });
  });

  router.post('/api/cloud/validate', auth, (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    sessions
      .user()
      .then((user) => {
        if (user.id !== localOwner(res).sub) {
          res.status(401).json({ success: false, error: 'User not found' });
          return;
        }
        res.json({ success: true, data: user });
      })
      .catch(next);
  });

  router.post('/api/cloud/refresh', (req: Request, res: Response, next: NextFunction) => {
    const { refreshToken, rotate } = bodyOf(req);
    if (typeof refreshToken !== 'string' || !refreshToken) {
      res.status(400).json({ success: false, error: 'Missing refreshToken' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    sessions
      .refresh(refreshToken, rotate === true)
      .then((result) => {
        if (!result) {
          res.status(401).json({ success: false, error: 'Invalid or expired refresh token' });
          return;
        }
        res.json({
          success: true,
          accessToken: result.accessToken,
          relayToken: result.accessToken,
          expiresIn: IDE_LOCAL_CONSTANTS.REFRESH_EXPIRES_IN_S,
          ...(result.refreshToken ? { refreshToken: result.refreshToken, refreshExpiresIn: IDE_LOCAL_CONSTANTS.REFRESH_TTL_S } : {}),
        });
      })
      .catch(next);
  });

  // The owner's picture as kept from Crewly Cloud; without one the IDE shows the initial.
  router.get('/api/cloud/me/avatar', auth, (_req: Request, res: Response) => {
    res.setHeader('Vary', 'Authorization');
    res.setHeader('Cache-Control', 'no-store');
    let picture: OwnerAvatarPicture | null = null;
    try {
      picture = deps.avatar?.read() ?? null;
    } catch {
      /* no picture */
    }
    if (picture) {
      res.setHeader('Content-Type', picture.type);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('ETag', `"${picture.version}"`);
      res.status(200).end(picture.bytes);
      return;
    }
    res.status(404).json({ success: false, code: 'no_avatar', error: 'This account has no profile picture.' });
  });

  // -------------------------------------------------------------------
  // Relay
  // -------------------------------------------------------------------

  router.post('/api/v1/relay/queue/register', auth, (req: Request, res: Response, next: NextFunction) => {
    relay
      .register(bodyOf(req))
      .then((r) => res.json({ success: true, ...r }))
      .catch((err) => sendRelayError(err, res, next));
  });

  router.get('/api/v1/relay/queue/poll', auth, (req: Request, res: Response, next: NextFunction) => {
    const q = req.query;
    const queueId = typeof q['queueId'] === 'string' ? q['queueId'] : null;
    const since = typeof q['since'] === 'string' && q['since'] ? q['since'] : undefined;
    const waitMs = typeof q['wait'] === 'string' ? Number.parseInt(q['wait'], 10) || 0 : 0;
    // The browser dropped the request (page closed, poll replaced): stop holding it.
    const gone = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) gone.abort();
    });
    res.setHeader('Cache-Control', 'no-store');
    // What the last poll brought is acknowledged on this one (`?ack=id,id`), as on the Cloud
    // relay: every answer the IDE read cost a third request of its own. A bad or stale id
    // is not this poll's failure.
    const acked = typeof q['ack'] === 'string' ? q['ack'].split(',').filter(Boolean).slice(0, IDE_LOCAL_CONSTANTS.MAX_ACKS_PER_POLL) : [];
    if (queueId && acked.length > 0) {
      try {
        relay.ack({ queueId, messageIds: acked });
      } catch {
        // An unknown queue is answered by the poll itself, just below.
      }
    }
    relay
      .poll(queueId, since, waitMs, gone.signal)
      .then((r) => {
        if (!gone.signal.aborted) res.json({ success: true, messages: r.messages, peerQueueId: r.peerQueueId, ackInPoll: true });
      })
      .catch((err) => sendRelayError(err, res, next));
  });

  router.post('/api/v1/relay/queue/ack', auth, (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ success: true, acknowledged: relay.ack(bodyOf(req)) });
    } catch (err) {
      sendRelayError(err, res, next);
    }
  });

  router.post('/api/v1/relay/queue/send', auth, (req: Request, res: Response, next: NextFunction) => {
    relay
      .send(bodyOf(req))
      .then((messageId) => res.json({ success: true, messageId }))
      .catch((err) => sendRelayError(err, res, next));
  });

  const listDevices = (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'no-store');
    relay
      .devices()
      .then((devices) => res.json({ success: true, devices }))
      .catch(next);
  };
  router.get('/api/v1/relay/devices', auth, listDevices);

  router.post('/api/cloud/relay/owner-request', auth, (req: Request, res: Response, next: NextFunction) => {
    relay
      .ownerRequest(bodyOf(req))
      .then((messageId) => res.json({ success: true, messageId }))
      .catch((err) => sendRelayError(err, res, next));
  });

  // -------------------------------------------------------------------
  // This computer, and the IDE's preferences
  // -------------------------------------------------------------------

  router.get('/api/cloud/slack/instances', auth, (_req: Request, res: Response, next: NextFunction) => {
    deps
      .instance()
      .then((view) => res.json({ success: true, data: [view] }))
      .catch(next);
  });

  const sendPrefsError = (err: unknown, res: Response, next: NextFunction): void => {
    if (err instanceof UiPrefsError) {
      res.status(err.status).json({ success: false, error: err.message, code: err.code, ...(err.current ? { data: err.current } : {}) });
      return;
    }
    next(err);
  };
  router.get('/api/cloud/ui-prefs', auth, (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    prefs
      .get()
      .then((data) => res.json({ success: true, data }))
      .catch((err) => sendPrefsError(err, res, next));
  });
  router.put('/api/cloud/ui-prefs', auth, (req: Request, res: Response, next: NextFunction) => {
    const body = bodyOf(req);
    prefs
      .put(body['prefs'], body['baseVersion'])
      .then((data) => res.json({ success: true, data }))
      .catch((err) => sendPrefsError(err, res, next));
  });

  for (const extend of deps.extend ?? []) extend(router, auth);

  // -------------------------------------------------------------------
  // Everything else: not on this computer. JSON, never a page.
  // -------------------------------------------------------------------

  router.use((req: Request, res: Response) => {
    res.status(404).json({ success: false, code: 'not_available_locally', error: `Not available on this computer: ${req.method} ${req.path}` });
  });

  router.use((err: Error & { status?: number; type?: string }, req: Request, res: Response, _next: NextFunction) => {
    if (err.type === 'entity.parse.failed' || err.status === 400) {
      res.status(400).json({ success: false, code: 'invalid_request', error: 'Body is not valid JSON' });
      return;
    }
    logger.error('Cloud-compat request failed', { path: req.path, error: err.message });
    if (!res.headersSent) res.status(500).json({ success: false, code: 'internal', error: 'Internal server error' });
  });

  return router;
}
