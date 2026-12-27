/**
 * The Cloud relay's WebSocket, answered by this backend for the IDE it serves.
 *
 * The IDE's Browser page opens a socket to the relay, registers as a viewer
 * and exchanges live-channel messages with the computer through it
 * (`services/browser/browser-live.service`): frames one way, taps and keys the
 * other. Served from here there is no relay in between: the socket's messages
 * go straight to the same live service, and its answers come straight back.
 *
 * Only the viewer's part of the relay protocol is spoken:
 *
 *   → { type: 'register', role: 'viewer', token }      ← { type: 'registered' }
 *   → { type: 'heartbeat' }
 *   → { type: 'relay_peer', payload: '<live JSON>' }   ← { type: 'relay', payload: '<live JSON>' }
 *
 * A socket is taken only from a page of this backend (same host in `Origin`)
 * and only acts after registering with a local IDE session token.
 *
 * @module websocket/ide-relay-local.gateway
 */

import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { IDE_LOCAL_CONSTANTS } from '../constants.js';
import { LoggerService, type ComponentLogger } from '../services/core/logger.service.js';

const L = IDE_LOCAL_CONSTANTS.LIVE;

/** A live-channel message, parsed. */
export type LocalLiveMessage = { ch: 'live'; op: string } & Record<string, unknown>;

/** What the gateway needs. */
export interface IdeRelayLocalGatewayOptions {
  /** This computer's device id (what the IDE addresses the computer by) */
  deviceId: string;
  /** Whether a token is a local IDE session's access token */
  verify: (token: string) => boolean;
  /** A viewer's live-channel message */
  onLive: (viewerId: string, msg: LocalLiveMessage) => void;
  /** WebSocket server override (tests) */
  webSocketServerImpl?: typeof WebSocketServer;
  /** Timer overrides (tests) */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** The request parts an upgrade is judged by. */
interface UpgradeRequest {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Whether an upgrade request is for the local relay socket and comes from a
 * page of this backend.
 *
 * @param req - The upgrade request
 * @returns `other`: not this path; `refuse`: this path from another site; `take`
 */
export function judgeUpgrade(req: UpgradeRequest): 'other' | 'refuse' | 'take' {
  const host = typeof req.headers.host === 'string' ? req.headers.host : '';
  let pathname: string;
  try {
    pathname = new URL(req.url || '', `http://${host || 'localhost'}`).pathname;
  } catch {
    return 'other';
  }
  if (pathname !== `${IDE_LOCAL_CONSTANTS.PREFIX}${L.PATH}`) return 'other';
  const origin = req.headers.origin;
  // A browser always says where the page is from; a program that is not one must still register with a token.
  if (origin === undefined) return 'take';
  try {
    return typeof origin === 'string' && host !== '' && new URL(origin).host === host ? 'take' : 'refuse';
  } catch {
    return 'refuse';
  }
}

/** The local relay socket. */
export class IdeRelayLocalGateway {
  private static instance: IdeRelayLocalGateway | null = null;

  private readonly logger: ComponentLogger = LoggerService.getInstance().createComponentLogger('IdeRelayLocal');
  private readonly viewers = new Map<string, WebSocket>();
  private wss: WebSocketServer | null = null;
  private open = 0;

  /** @param options - Identity, the session check and where live messages go */
  constructor(private readonly options: IdeRelayLocalGatewayOptions) {}

  /**
   * The gateway attached to this backend, if any.
   *
   * @returns The gateway, or null while the local IDE's live channel is off
   */
  static current(): IdeRelayLocalGateway | null {
    return IdeRelayLocalGateway.instance;
  }

  /** Forget the attached gateway (tests). */
  static reset(): void {
    IdeRelayLocalGateway.instance?.close();
    IdeRelayLocalGateway.instance = null;
  }

  /** This computer's device id. */
  get deviceId(): string {
    return this.options.deviceId;
  }

  /**
   * Take the relay path's upgrades on the HTTP server. Idempotent.
   *
   * Same installation as the chat gateway: a listener so the event fires, and
   * the path handled alone so Engine.IO never touches the socket.
   *
   * @param httpServer - The backend's HTTP server
   */
  attach(httpServer: HttpServer): void {
    if (this.wss) return;
    const Impl = this.options.webSocketServerImpl ?? WebSocketServer;
    const wss = new Impl({ noServer: true, perMessageDeflate: false, maxPayload: L.MAX_MESSAGE_BYTES });
    this.wss = wss;
    IdeRelayLocalGateway.instance = this;

    type UpgradeArgs = Parameters<WebSocketServer['handleUpgrade']>;
    const perform = (request: UpgradeArgs[0], socket: UpgradeArgs[1], head: UpgradeArgs[2]): boolean => {
      const verdict = judgeUpgrade(request as unknown as UpgradeRequest);
      if (verdict === 'other') return false;
      if (verdict === 'refuse' || this.open >= L.MAX_SOCKETS) {
        socket.end(`HTTP/1.1 ${verdict === 'refuse' ? '403 Forbidden' : '503 Service Unavailable'}\r\nConnection: close\r\n\r\n`);
        return true;
      }
      wss.handleUpgrade(request, socket, head, (ws) => this.accept(ws));
      return true;
    };
    // With no listener at all Node hands an upgrade to the request handler.
    httpServer.on('upgrade', () => undefined);
    const originalEmit = httpServer.emit.bind(httpServer) as (...args: unknown[]) => boolean;
    (httpServer as unknown as { emit: (...args: unknown[]) => boolean }).emit = (event: unknown, ...args: unknown[]): boolean => {
      if (event === 'upgrade' && perform(args[0] as UpgradeArgs[0], args[1] as UpgradeArgs[1], args[2] as UpgradeArgs[2])) return true;
      return originalEmit(event, ...args);
    };
    wss.on('error', (err) => this.logger.error('Local relay socket server error', { error: err.message }));
    this.logger.info('Local IDE relay socket attached', { path: `${IDE_LOCAL_CONSTANTS.PREFIX}${L.PATH}` });
  }

  /** Close every socket and stop taking new ones. */
  close(): void {
    for (const ws of this.viewers.values()) ws.close();
    this.viewers.clear();
    this.wss?.close();
    this.wss = null;
  }

  /**
   * Whether a viewer is one of this gateway's sockets.
   *
   * @param viewerId - Viewer id
   * @returns True while its socket is registered
   */
  has(viewerId: string): boolean {
    return this.viewers.has(viewerId);
  }

  /**
   * Send a live-channel payload to a viewer.
   *
   * @param viewerId - Viewer id
   * @param payload - JSON string
   * @returns False when the viewer is gone
   */
  send(viewerId: string, payload: string): boolean {
    const ws = this.viewers.get(viewerId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: 'relay', payload }));
    return true;
  }

  /**
   * One accepted socket: nothing is taken from it before it registers.
   *
   * @param ws - The socket
   */
  private accept(ws: WebSocket): void {
    this.open += 1;
    let viewerId: string | null = null;
    const setTimer = this.options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = this.options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    const late = setTimer(() => { if (!viewerId) ws.close(4401, 'register first'); }, L.REGISTER_TIMEOUT_MS);
    const say = (msg: Record<string, unknown>): void => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); };

    ws.on('message', (data) => {
      let msg: { type?: unknown; role?: unknown; token?: unknown; payload?: unknown };
      try {
        msg = JSON.parse(String(data)) as typeof msg;
      } catch {
        return;
      }
      if (!viewerId) {
        if (msg.type !== 'register' || msg.role !== 'viewer' || typeof msg.token !== 'string' || !this.options.verify(msg.token)) {
          say({ type: 'error', code: 'UNAUTHORIZED' });
          ws.close(4401, 'unauthorized');
          return;
        }
        viewerId = `local-ide:${randomUUID()}`;
        this.viewers.set(viewerId, ws);
        say({ type: 'registered', sessionId: viewerId });
        return;
      }
      if (msg.type !== 'relay_peer' || typeof msg.payload !== 'string') return;
      let live: unknown;
      try {
        live = JSON.parse(msg.payload);
      } catch {
        return;
      }
      if (typeof live !== 'object' || live === null) return;
      const m = live as Record<string, unknown>;
      if (m.ch !== 'live' || typeof m.op !== 'string') return;
      try {
        this.options.onLive(viewerId, m as LocalLiveMessage);
      } catch (error) {
        this.logger.warn('Live message failed', { error: error instanceof Error ? error.message : String(error) });
      }
    });
    ws.on('close', () => {
      this.open -= 1;
      clearTimer(late);
      if (viewerId) this.viewers.delete(viewerId);
    });
    ws.on('error', () => ws.close());
  }
}
