/**
 * The live channel of the browser view: the owner's portal, connected to the
 * relay over a WebSocket, is pushed frames of a browser session and sends its
 * taps and keys back the same way (specs/2026-12-14-live-browser-stream.md).
 *
 * Before this the portal polled for a picture and posted every input through
 * the relay's HTTP queue: about 2.5 s from a page change to the owner seeing
 * it, and 2–3.5 s per tap.
 *
 * Nothing here is stored. A frame goes to a viewer or is replaced by the next
 * one; typed text passes through to the input handler, which never logs it.
 */

import { LoggerService, ComponentLogger } from '../core/logger.service.js';
import { BROWSER_LIVE_CONSTANTS } from '../../constants.js';
import { getBrowserSessions, type BrowserFrame, type BrowserSession } from './browser-session.service.js';

/** The answer to an owner input or control action: an HTTP-style status and an error to show. */
export interface LiveActionOutcome {
	status: number;
	body: { success: boolean; code?: string; error?: string };
}

/** What the channel needs from the rest of the backend. */
export interface BrowserLiveDeps {
	/**
	 * Deliver a payload to one viewer.
	 *
	 * @param viewerId - The viewer's relay session id
	 * @param payload - JSON string
	 * @returns False when it could not be sent (the relay connection is down)
	 */
	send: (viewerId: string, payload: string) => boolean;
	/** Carry out an owner input on a session the owner holds. */
	input: (sessionId: string, input: unknown) => Promise<LiveActionOutcome>;
	/** Take control, hand it back, or stop the session. */
	control: (sessionId: string, action: 'take' | 'release' | 'stop') => Promise<LiveActionOutcome>;
}

/** One connected viewer and what it is watching. */
interface Viewer {
	/** Session being watched, if any */
	session: string | null;
	/** When the viewer last sent anything (epoch ms) */
	seenAt: number;
	/** Sequence number of the last frame sent */
	sentSeq: number;
	/** When that frame was sent (epoch ms) */
	sentAt: number;
	/** Highest sequence number the viewer said it drew */
	ackedSeq: number;
	/** Capture time of the last frame sent, so a frame is never sent twice */
	sentCapturedAt: number;
	/** The session summary last sent, serialised, to send only changes */
	sentState: string | null;
}

/**
 * Whether a parsed relay payload belongs to the live channel.
 *
 * @param payload - Parsed JSON
 * @returns True for `{ ch: 'live', op: string }`
 */
export function isLivePayload(payload: unknown): payload is { ch: 'live'; op: string } & Record<string, unknown> {
	const p = payload as { ch?: unknown; op?: unknown } | null;
	return typeof p === 'object' && p !== null && p.ch === BROWSER_LIVE_CONSTANTS.CHANNEL && typeof p.op === 'string';
}

/**
 * Serves live viewers of browser sessions.
 */
export class BrowserLiveService {
	private static instance: BrowserLiveService | null = null;

	private readonly logger: ComponentLogger;
	private readonly viewers: Map<string, Viewer> = new Map();
	private deps: BrowserLiveDeps | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private unsubscribe: (() => void) | null = null;

	private constructor() {
		this.logger = LoggerService.getInstance().createComponentLogger('BrowserLive');
	}

	/**
	 * Get the shared instance.
	 *
	 * @returns The singleton service
	 */
	static getInstance(): BrowserLiveService {
		if (!BrowserLiveService.instance) BrowserLiveService.instance = new BrowserLiveService();
		return BrowserLiveService.instance;
	}

	/** Drops the singleton and stops its timer (tests). */
	static resetInstance(): void {
		BrowserLiveService.instance?.stop();
		BrowserLiveService.instance = null;
	}

	/**
	 * Start serving viewers.
	 *
	 * @param deps - Transport and action handlers
	 */
	start(deps: BrowserLiveDeps): void {
		this.stop();
		this.deps = deps;
		this.unsubscribe = getBrowserSessions().onFrame((id) => this.offerFrame(id));
		this.timer = setInterval(() => this.tick(), BROWSER_LIVE_CONSTANTS.TICK_MS);
		this.timer.unref?.();
	}

	/** Stop serving and forget every viewer. */
	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.viewers.clear();
		this.deps = null;
	}

	/**
	 * How many viewers are connected (status and tests).
	 *
	 * @returns Viewer count
	 */
	viewerCount(): number {
		return this.viewers.size;
	}

	/**
	 * Handle one message from a viewer.
	 *
	 * @param viewerId - The viewer's relay session id
	 * @param msg - Parsed live payload
	 */
	handle(viewerId: string, msg: { op: string } & Record<string, unknown>): void {
		if (!this.deps) return;
		const now = Date.now();
		let viewer = this.viewers.get(viewerId);
		if (!viewer) {
			if (this.viewers.size >= BROWSER_LIVE_CONSTANTS.MAX_VIEWERS) {
				this.logger.warn('Too many live viewers; ignoring a new one', { viewers: this.viewers.size });
				return;
			}
			viewer = { session: null, seenAt: now, sentSeq: 0, sentAt: 0, ackedSeq: 0, sentCapturedAt: 0, sentState: null };
			this.viewers.set(viewerId, viewer);
			this.logger.info('Live viewer connected', { viewers: this.viewers.size });
		}
		viewer.seenAt = now;

		switch (msg.op) {
			case 'hello':
				this.send(viewerId, { op: 'hello', v: BROWSER_LIVE_CONSTANTS.VERSION });
				break;
			case 'watch': {
				const session = typeof msg.session === 'string' && msg.session ? msg.session : null;
				viewer.session = session;
				viewer.sentCapturedAt = 0;
				viewer.sentState = null;
				// Whatever was in flight belonged to the previous watch.
				viewer.ackedSeq = viewer.sentSeq;
				if (session) {
					getBrowserSessions().markWatched(session);
					this.sendState(viewerId, viewer);
					this.offerFrameTo(viewerId, viewer);
				}
				break;
			}
			case 'ack':
				if (typeof msg.seq === 'number' && msg.seq > viewer.ackedSeq) viewer.ackedSeq = msg.seq;
				this.offerFrameTo(viewerId, viewer);
				break;
			case 'unwatch':
				viewer.session = null;
				break;
			case 'input':
				void this.runAction(viewerId, msg, (deps, session) => deps.input(session, msg.input));
				break;
			case 'control': {
				const action = msg.action;
				if (action !== 'take' && action !== 'release' && action !== 'stop') {
					this.sendResult(viewerId, msg.id, { status: 400, body: { success: false, code: 'invalid_action', error: 'Unknown control action' } });
					break;
				}
				void this.runAction(viewerId, msg, (deps, session) => deps.control(session, action));
				break;
			}
			default:
				this.logger.debug('Unknown live op ignored', { op: msg.op });
		}
	}

	/**
	 * Run an input or control action for a viewer and answer it.
	 *
	 * @param viewerId - The viewer
	 * @param msg - Its message (`id`, `session`)
	 * @param run - The action
	 */
	private async runAction(
		viewerId: string,
		msg: Record<string, unknown>,
		run: (deps: BrowserLiveDeps, session: string) => Promise<LiveActionOutcome>,
	): Promise<void> {
		const deps = this.deps;
		const session = typeof msg.session === 'string' ? msg.session : '';
		if (!deps) return;
		if (!session) {
			this.sendResult(viewerId, msg.id, { status: 400, body: { success: false, code: 'invalid_input', error: 'No session named' } });
			return;
		}
		let outcome: LiveActionOutcome;
		try {
			outcome = await run(deps, session);
		} catch (err) {
			outcome = { status: 500, body: { success: false, error: err instanceof Error ? err.message : String(err) } };
		}
		this.sendResult(viewerId, msg.id, outcome);
		const viewer = this.viewers.get(viewerId);
		if (viewer) this.sendState(viewerId, viewer);
	}

	/**
	 * A session has a new frame: offer it to everyone watching that session.
	 *
	 * @param sessionId - The session
	 */
	private offerFrame(sessionId: string): void {
		for (const [viewerId, viewer] of this.viewers) {
			if (viewer.session === sessionId) this.offerFrameTo(viewerId, viewer);
		}
	}

	/**
	 * Send a viewer the newest frame of its session, if it has not had it and
	 * is ready for one. Only the newest frame is ever sent: one that arrives
	 * while the viewer is still drawing replaces the one before it.
	 *
	 * @param viewerId - The viewer
	 * @param viewer - Its record
	 */
	private offerFrameTo(viewerId: string, viewer: Viewer): void {
		if (!viewer.session) return;
		const frame: BrowserFrame | undefined = getBrowserSessions().peekFrame(viewer.session);
		if (!frame || frame.capturedAt <= viewer.sentCapturedAt) return;

		const now = Date.now();
		const waiting = viewer.ackedSeq < viewer.sentSeq;
		if (waiting && now - viewer.sentAt < BROWSER_LIVE_CONSTANTS.ACK_TIMEOUT_MS) return;

		const seq = viewer.sentSeq + 1;
		const sent = this.send(viewerId, {
			op: 'frame',
			session: viewer.session,
			seq,
			base64: frame.base64,
			mime: frame.mimeType,
			capturedAt: frame.capturedAt,
		});
		if (!sent) return;
		viewer.sentSeq = seq;
		viewer.sentAt = now;
		viewer.sentCapturedAt = frame.capturedAt;
	}

	/**
	 * Send a viewer its session's summary when it differs from the last one sent.
	 *
	 * @param viewerId - The viewer
	 * @param viewer - Its record
	 */
	private sendState(viewerId: string, viewer: Viewer): void {
		if (!viewer.session) return;
		const summary: BrowserSession | undefined = getBrowserSessions().getSession(viewer.session);
		// `frameAt` moves with every frame; the viewer learns that from the frames.
		const { frameAt: _frameAt, ...stable } = summary ?? ({} as Partial<BrowserSession>);
		const serialised = summary ? JSON.stringify(stable) : 'null';
		if (serialised === viewer.sentState) return;
		if (this.send(viewerId, { op: 'state', session: viewer.session, summary: summary ?? null })) {
			viewer.sentState = serialised;
		}
	}

	/**
	 * Periodic upkeep: drop viewers that went quiet, keep watched sessions
	 * counted as watched, resend a frame whose ack never came, send state
	 * changes.
	 */
	private tick(): void {
		const now = Date.now();
		const sessions = getBrowserSessions();
		for (const [viewerId, viewer] of this.viewers) {
			if (now - viewer.seenAt > BROWSER_LIVE_CONSTANTS.VIEWER_TIMEOUT_MS) {
				this.viewers.delete(viewerId);
				this.logger.info('Live viewer gone', { viewers: this.viewers.size });
				continue;
			}
			if (!viewer.session) continue;
			sessions.markWatched(viewer.session);
			this.sendState(viewerId, viewer);
			this.offerFrameTo(viewerId, viewer);
		}
	}

	/**
	 * Answer an `input` or `control` message.
	 *
	 * @param viewerId - The viewer
	 * @param id - The id the viewer sent with its request
	 * @param outcome - What happened
	 */
	private sendResult(viewerId: string, id: unknown, outcome: LiveActionOutcome): void {
		this.send(viewerId, {
			op: 'result',
			id: typeof id === 'string' || typeof id === 'number' ? id : null,
			ok: outcome.status === 200,
			status: outcome.status,
			...(outcome.body.code ? { code: outcome.body.code } : {}),
			...(outcome.body.error ? { error: outcome.body.error } : {}),
		});
	}

	/**
	 * Send one live payload to a viewer.
	 *
	 * @param viewerId - The viewer
	 * @param payload - Payload without the channel tag
	 * @returns False when it could not be sent
	 */
	private send(viewerId: string, payload: Record<string, unknown>): boolean {
		if (!this.deps) return false;
		try {
			return this.deps.send(viewerId, JSON.stringify({ ch: BROWSER_LIVE_CONSTANTS.CHANNEL, ...payload }));
		} catch (err) {
			this.logger.debug('Could not send to a live viewer', { error: err instanceof Error ? err.message : String(err) });
			return false;
		}
	}
}

/**
 * Convenience accessor for the shared live service.
 *
 * @returns The singleton instance
 */
export function getBrowserLive(): BrowserLiveService {
	return BrowserLiveService.getInstance();
}
