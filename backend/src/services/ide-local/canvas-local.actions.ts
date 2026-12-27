/**
 * The owner's org-chart actions on this computer's own IDE: stop an agent,
 * open, renew, close and read its terminal.
 *
 * On Crewly Cloud each of these is stored, pushed to the computer as a
 * `canvas_action`, and run by `CanvasInboundService`; terminal frames travel
 * back to Cloud, which keeps the latest while the viewer's lease lasts. Here
 * the same pieces run with no Cloud in between:
 *
 *  - stop is the same `stopAgent` (the dashboard's stop), with the same
 *    refusals: an agent this computer does not have, and the orchestrator;
 *  - the terminal is a {@link CanvasTerminalService} of its own, so every
 *    frame is masked exactly as one sent to Cloud is, at the same pace, under
 *    the same lease, stream limit and time limit. Its frames are handed to
 *    this module instead of being posted, and kept in memory only while the
 *    viewer's lease lasts (what Cloud does with them).
 *
 * @module services/ide-local/canvas-local.actions
 */

import { gunzipSync } from 'zlib';
import { CANVAS_CONSTANTS, ORCHESTRATOR_SESSION_NAME } from '../../constants.js';
import { LoggerService } from '../core/logger.service.js';
import { CanvasTerminalService, type CanvasTerminalDeps } from '../board/canvas/canvas-terminal.service.js';
import type { TerminalFrame } from '../board/canvas/canvas.types.js';

const logger = LoggerService.getInstance().createComponentLogger('IdeLocalCanvas');

/** Lines of a terminal kept for the viewer, as on Cloud. */
export const LOCAL_TERMINAL_MAX_LINES = 200;

/** Where the terminal service "posts" frames: never contacted, only recognised. */
const LOCAL_SINK = 'http://ide-local.invalid';

/** A refusal with the status and code the IDE is answered. */
export class LocalCanvasActionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What reading a terminal answers (`TerminalAnswer` on Cloud). */
export interface LocalTerminalAnswer {
  open: boolean;
  seq: number;
  /** Absent when `unchanged` */
  lines?: string[];
  unchanged?: true;
}

/** What the actions need from this computer. */
export interface CanvasLocalActionsDeps {
  /** Whether the agent exists on this computer */
  agentExists: (session: string) => Promise<boolean>;
  /** Stop the agent (the dashboard's stop) */
  stopAgent: (session: string) => Promise<{ ok: boolean; error?: string }>;
  /** The raw PTY tail of a session, or null when it has none */
  capture: CanvasTerminalDeps['capture'];
  /** Whether the agent's terminal session exists */
  exists: CanvasTerminalDeps['exists'];
  /** Exact secret values to mask */
  secrets?: CanvasTerminalDeps['secrets'];
  /** This computer */
  identity: () => Promise<{ instanceId: string; deviceName?: string }>;
  now?: () => number;
  /** Timers of the terminal service (tests) */
  setTimeout?: CanvasTerminalDeps['setTimeout'];
  clearTimeout?: CanvasTerminalDeps['clearTimeout'];
}

/** Runs the owner's org-chart actions on this computer — see module docs. */
export class CanvasLocalActions {
  private readonly now: () => number;
  private readonly terminal: CanvasTerminalService;
  /** Viewer leases: session → when the terminal closes by itself (ms) */
  private readonly viewers = new Map<string, number>();
  /** Latest frame per session */
  private readonly frames = new Map<string, { seq: number; lines: string[] }>();

  constructor(private readonly deps: CanvasLocalActionsDeps) {
    this.now = deps.now ?? Date.now;
    this.terminal = new CanvasTerminalService({
      // No Cloud: the frames come back to this module.
      cloud: { getToken: () => 'ide-local', getCloudUrl: () => LOCAL_SINK },
      identity: async () => ({ instanceId: (await deps.identity()).instanceId }),
      capture: deps.capture,
      exists: deps.exists,
      ...(deps.secrets ? { secrets: deps.secrets } : {}),
      fetchImpl: async (_url, init) => this.takeFrame(init),
      now: this.now,
      ...(deps.setTimeout ? { setTimeout: deps.setTimeout } : {}),
      ...(deps.clearTimeout ? { clearTimeout: deps.clearTimeout } : {}),
    });
  }

  /**
   * Whether the owner has this agent's terminal open (the view's `terminalOpen`).
   *
   * @param session - Agent session
   * @returns True while the viewer's lease lasts
   */
  terminalIsOpen(session: string): boolean {
    const until = this.viewers.get(session);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.viewers.delete(session);
    this.frames.delete(session);
    return false;
  }

  /**
   * Stop an agent, as the dashboard's stop does.
   *
   * @param session - Agent session
   * @returns Done (`delivered`: this computer took it)
   * @throws LocalCanvasActionError when this computer refuses or the stop fails
   */
  async stop(session: string): Promise<{ requested: true; delivered: true }> {
    await this.known(session);
    if (session === ORCHESTRATOR_SESSION_NAME) throw new LocalCanvasActionError(403, 'not_allowed', 'The orchestrator is stopped on the machine itself');
    const r = await this.deps.stopAgent(session);
    logger.info('Canvas stop', { session, ok: r.ok });
    if (!r.ok) throw new LocalCanvasActionError(502, 'stop_failed', r.error ?? 'Could not stop the agent');
    return { requested: true, delivered: true };
  }

  /**
   * Open the agent's terminal, or renew it (the viewer repeats this every minute).
   *
   * @param session - Agent session
   * @returns When it closes by itself
   * @throws LocalCanvasActionError when the agent has no terminal or too many are open
   */
  async terminalOpen(session: string): Promise<{ open: true; expiresAt: string; delivered: true }> {
    await this.known(session);
    const renewing = this.terminalIsOpen(session);
    // A renew of a stream that ended opens it again: the viewer is still there.
    if (!(renewing && this.terminal.renew(session))) {
      const r = this.terminal.open(session);
      if (!r.ok) {
        this.viewers.delete(session);
        this.frames.delete(session);
        if (r.code === 'too_many_streams') throw new LocalCanvasActionError(429, r.code, 'Too many terminals are open');
        throw new LocalCanvasActionError(409, 'no_session', 'The agent has no terminal right now');
      }
    }
    const until = this.now() + CANVAS_CONSTANTS.TERMINAL_LEASE_MS;
    this.viewers.set(session, until);
    return { open: true, expiresAt: new Date(until).toISOString(), delivered: true };
  }

  /**
   * Close the agent's terminal and forget its frames.
   *
   * @param session - Agent session
   * @returns Closed
   */
  terminalClose(session: string): { open: false } {
    this.viewers.delete(session);
    this.frames.delete(session);
    this.terminal.close(session, 'closed');
    return { open: false };
  }

  /**
   * The latest terminal tail.
   *
   * @param session - Agent session
   * @param since - `seq` the caller already has
   * @returns The tail, or `unchanged`
   */
  terminalRead(session: string, since?: number): LocalTerminalAnswer {
    const open = this.terminalIsOpen(session);
    const buf = this.frames.get(session);
    if (!buf) return { open, seq: 0, lines: [] };
    if (since !== undefined && since === buf.seq) return { open, seq: buf.seq, unchanged: true };
    return { open, seq: buf.seq, lines: buf.lines };
  }

  /** Close every terminal (shutdown). */
  stopAll(): void {
    this.viewers.clear();
    this.frames.clear();
    this.terminal.closeAll();
  }

  /** The agent must be one this computer has. */
  private async known(session: string): Promise<void> {
    if (await this.deps.agentExists(session)) return;
    const device = (await this.deps.identity().catch(() => null))?.deviceName || 'this machine';
    throw new LocalCanvasActionError(404, 'no_agent', `No agent named "${session}" on ${device}`);
  }

  /**
   * A frame from the terminal service, answered as Cloud answers one: kept
   * only while the viewer's lease lasts; `keep: false` stops the stream.
   */
  private takeFrame(init: RequestInit): Response {
    const answer = (keep: boolean): Response => new Response(JSON.stringify({ success: true, data: { keep } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    let frame: TerminalFrame;
    try {
      frame = JSON.parse(gunzipSync(init.body as Buffer).toString('utf8')) as TerminalFrame;
    } catch {
      return new Response('{}', { status: 400 });
    }
    if (frame.closed) {
      // The stream ended on its own (session gone, 30 minutes, lease): what was shown is no longer live.
      if (frame.reason !== 'closed') this.viewers.delete(frame.session);
      this.frames.delete(frame.session);
      return answer(false);
    }
    if (!this.terminalIsOpen(frame.session)) return answer(false);
    this.frames.set(frame.session, { seq: frame.seq, lines: frame.lines.slice(-LOCAL_TERMINAL_MAX_LINES) });
    return answer(true);
  }
}
