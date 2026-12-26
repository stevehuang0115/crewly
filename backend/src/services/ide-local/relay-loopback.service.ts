/**
 * The Cloud relay, for one computer, inside this backend.
 *
 * The IDE reaches a computer through Crewly Cloud's relay: it registers a
 * queue, is paired with the computer's queue, hands requests to the computer
 * and long-polls its own queue for the answers. Here the browser's queues
 * live in memory, the only other device is this computer, and a request is
 * given straight to the handlers the real relay path uses
 * (`MobileApiRelayService`, `ChatV2RelayAdapter`): this service is their
 * `cloudSync` — it emits `message` for what the browser sends and takes their
 * replies and pushed events back into the browser's queue.
 *
 * @module services/ide-local/relay-loopback.service
 */

import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import type { IncomingMessage, MessageType } from '../cloud/cloud-sync.types.js';

/** One message waiting in a browser queue (the Cloud relay's poll shape). */
export interface LoopbackQueueMessage {
  id: string;
  /** JSON text of `{ type, data, encrypted, fromDeviceName }` */
  payload: string;
  /** ISO time; strictly increasing within a queue (it is the poll cursor) */
  createdAt: string;
}

/** A device as `GET /api/v1/relay/devices` lists it. */
export interface LoopbackDevice {
  sessionId: string;
  role: 'orchestrator' | 'agent';
  state: 'waiting' | 'paired';
  pairedWith: string | null;
  registeredAt: string;
  lastHeartbeatAt: string;
  deviceName?: string;
  deviceId?: string;
}

/** A failure with the Cloud relay's status and error text. */
export class RelayLoopbackError extends Error {
  /**
   * @param status - HTTP status
   * @param error - The relay's `error` text
   * @param code - Machine-readable code, where the Cloud sends one
   */
  constructor(
    readonly status: number,
    readonly error: string,
    readonly code?: string,
  ) {
    super(error);
  }
}

/** Request types the browser may hand to this computer. */
export const LOOPBACK_REQUEST_TYPES = ['api_request', 'chat_request'] as const;
/** One of {@link LOOPBACK_REQUEST_TYPES}. */
export type LoopbackRequestType = (typeof LOOPBACK_REQUEST_TYPES)[number];

/** Dependencies (injectable for tests). */
export interface RelayLoopbackDeps {
  /** This computer: its relay queue id and name */
  machine: () => Promise<{ queueId: string; deviceName: string }>;
  now?: () => number;
  /** Timer functions (tests) */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface BrowserQueue {
  queueId: string;
  role: 'orchestrator' | 'agent';
  registeredAt: string;
  lastActivityAt: number;
  lastStamp: number;
  messages: LoopbackQueueMessage[];
  waiters: Set<() => void>;
}

/** What a poll answers. */
export interface LoopbackPollResult {
  messages: LoopbackQueueMessage[];
  peerQueueId: string;
}

/** The relay between the IDE in the owner's browser and this computer. */
export class RelayLoopbackService extends EventEmitter {
  private readonly queues = new Map<string, BrowserQueue>();
  private readonly now: () => number;
  private readonly startedAt: string;

  /** @param deps - This computer's identity, clock */
  constructor(private readonly deps: RelayLoopbackDeps) {
    super();
    this.now = deps.now ?? Date.now;
    this.startedAt = new Date(this.now()).toISOString();
    // One listener per handler (chat, REST) and room for more without a warning.
    this.setMaxListeners(32);
  }

  // ---------------------------------------------------------------------
  // Browser side (the Cloud relay's HTTP surface)
  // ---------------------------------------------------------------------

  /**
   * `POST /api/v1/relay/queue/register`: the browser's queue, paired with this computer.
   *
   * @param body - `{ role, pairingCode, deviceId? }`
   * @returns `{ queueId, peerQueueId, state }`
   * @throws RelayLoopbackError 400 on a bad body
   */
  async register(body: { role?: unknown; pairingCode?: unknown; deviceId?: unknown }): Promise<{ queueId: string; peerQueueId: string; state: 'paired' }> {
    if (typeof body.pairingCode !== 'string' || !body.pairingCode) throw new RelayLoopbackError(400, 'Missing pairingCode');
    if (body.role !== 'orchestrator' && body.role !== 'agent') throw new RelayLoopbackError(400, 'Invalid role — must be orchestrator or agent');
    const machine = await this.deps.machine();
    let queueId: string;
    if (body.deviceId !== undefined && body.deviceId !== null && body.deviceId !== '') {
      if (typeof body.deviceId !== 'string' || !IDE_LOCAL_CONSTANTS.QUEUE_ID_PATTERN.test(body.deviceId)) {
        throw new RelayLoopbackError(400, 'invalid_device_id');
      }
      queueId = body.deviceId;
    } else {
      queueId = randomUUID();
    }
    // The computer's own queue is not the browser's to take.
    if (queueId === machine.queueId) throw new RelayLoopbackError(403, 'Not authorized to access this queue');
    this.touch(queueId, body.role);
    return { queueId, peerQueueId: machine.queueId, state: 'paired' };
  }

  /**
   * `GET /api/v1/relay/queue/poll`: what waits in a browser queue, held open
   * until something arrives when `waitMs` is given.
   *
   * @param queueId - The browser's queue
   * @param since - Cursor: only messages created after this ISO time
   * @param waitMs - Longest time to hold the request (clamped); 0 answers at once
   * @param signal - Aborts the wait when the browser went away
   * @returns The messages and the paired computer
   * @throws RelayLoopbackError 400 without a queue id, 404 for an unknown queue
   */
  async poll(queueId: string | null | undefined, since: string | undefined, waitMs: number, signal?: AbortSignal): Promise<LoopbackPollResult> {
    if (!queueId) throw new RelayLoopbackError(400, 'Missing queueId parameter');
    const queue = this.queues.get(queueId);
    if (!queue) throw new RelayLoopbackError(404, 'Queue not found');
    const machine = await this.deps.machine();
    queue.lastActivityAt = this.now();
    const pending = (): LoopbackQueueMessage[] => (since ? queue.messages.filter((m) => m.createdAt > since) : [...queue.messages]);
    let messages = pending();
    const hold = Math.min(Math.max(Number.isFinite(waitMs) ? waitMs : 0, 0), IDE_LOCAL_CONSTANTS.MAX_LONG_POLL_MS);
    if (messages.length === 0 && hold > 0 && !signal?.aborted) {
      await this.waitFor(queue, hold, signal);
      queue.lastActivityAt = this.now();
      messages = pending();
    }
    return { messages, peerQueueId: machine.queueId };
  }

  /**
   * `POST /api/v1/relay/queue/ack`: drop delivered messages.
   *
   * @param body - `{ queueId, messageIds }`
   * @returns How many ids were acknowledged
   * @throws RelayLoopbackError 400 on a bad body, 404 for an unknown queue
   */
  ack(body: { queueId?: unknown; messageIds?: unknown }): number {
    if (typeof body.queueId !== 'string' || !body.queueId) throw new RelayLoopbackError(400, 'Missing queueId');
    if (!Array.isArray(body.messageIds) || body.messageIds.length === 0) throw new RelayLoopbackError(400, 'Missing or empty messageIds');
    const queue = this.queues.get(body.queueId);
    if (!queue) throw new RelayLoopbackError(404, 'Queue not found');
    const ids = new Set(body.messageIds.filter((id): id is string => typeof id === 'string'));
    queue.messages = queue.messages.filter((m) => !ids.has(m.id));
    queue.lastActivityAt = this.now();
    return body.messageIds.length;
  }

  /**
   * `GET /api/v1/relay/devices`: this computer, and the browser's queues.
   *
   * @returns The devices
   */
  async devices(): Promise<LoopbackDevice[]> {
    this.evictIdle();
    const machine = await this.deps.machine();
    const nowIso = new Date(this.now()).toISOString();
    const browsers = [...this.queues.values()];
    const newest = browsers.reduce<BrowserQueue | null>((a, b) => (!a || b.lastActivityAt > a.lastActivityAt ? b : a), null);
    return [
      {
        sessionId: machine.queueId,
        role: 'orchestrator',
        state: newest ? 'paired' : 'waiting',
        pairedWith: newest?.queueId ?? null,
        registeredAt: this.startedAt,
        // This backend is the computer: it is here whenever it answers.
        lastHeartbeatAt: nowIso,
        deviceName: machine.deviceName,
        deviceId: machine.queueId,
      },
      ...browsers.map<LoopbackDevice>((q) => ({
        sessionId: q.queueId,
        role: q.role,
        state: 'paired',
        pairedWith: machine.queueId,
        registeredAt: q.registeredAt,
        lastHeartbeatAt: new Date(q.lastActivityAt).toISOString(),
      })),
    ];
  }

  /**
   * `POST /api/cloud/relay/owner-request`: hand one request to this computer.
   * The answer arrives in the `replyTo` queue.
   *
   * @param body - `{ targetQueueId, replyTo, type, payload }`
   * @returns The id of the delivered message
   * @throws RelayLoopbackError 400 on a bad body, 404 when the target is not this computer
   */
  async ownerRequest(body: { targetQueueId?: unknown; replyTo?: unknown; type?: unknown; payload?: unknown }): Promise<string> {
    const { targetQueueId, replyTo, type, payload } = body;
    const valid = (v: unknown): v is string => typeof v === 'string' && IDE_LOCAL_CONSTANTS.QUEUE_ID_PATTERN.test(v);
    if (!valid(targetQueueId) || !valid(replyTo)) throw new RelayLoopbackError(400, 'targetQueueId and replyTo are required', 'validation');
    const kind = LOOPBACK_REQUEST_TYPES.find((t) => t === type);
    if (!kind) throw new RelayLoopbackError(400, `type must be one of ${LOOPBACK_REQUEST_TYPES.join(', ')}`, 'validation');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new RelayLoopbackError(400, 'payload must be an object', 'validation');
    const machine = await this.deps.machine();
    if (targetQueueId !== machine.queueId) throw new RelayLoopbackError(404, 'Could not reach that machine.', 'machine_not_found');
    if (replyTo === machine.queueId) throw new RelayLoopbackError(400, 'targetQueueId and replyTo are required', 'validation');
    // A request may name a queue this backend has not seen yet (it restarted
    // since the page registered): the answer must still have somewhere to land.
    this.touch(replyTo, 'agent');
    return this.deliver(kind, payload, replyTo);
  }

  /**
   * `POST /api/v1/relay/queue/send`: a wrapped message from the browser to
   * this computer.
   *
   * @param body - `{ peerQueueId, payload }` — payload is the JSON text of `{ type, data, fromDeviceName }`
   * @returns The id of the message
   * @throws RelayLoopbackError 400 on a bad body, 404 when the peer is not this computer
   */
  async send(body: { peerQueueId?: unknown; toDeviceId?: unknown; payload?: unknown }): Promise<string> {
    const target = typeof body.peerQueueId === 'string' && body.peerQueueId ? body.peerQueueId : body.toDeviceId;
    if (typeof target !== 'string' || !target) throw new RelayLoopbackError(400, 'Missing peerQueueId or toDeviceId');
    if (typeof body.payload !== 'string' || !body.payload) throw new RelayLoopbackError(400, 'Missing payload');
    const machine = await this.deps.machine();
    if (target !== machine.queueId) throw new RelayLoopbackError(404, 'Peer queue not found');
    const wrapper = ((): { type?: unknown; data?: unknown; fromDeviceName?: unknown } => {
      try {
        const parsed: unknown = JSON.parse(body.payload as string);
        return parsed && typeof parsed === 'object' ? (parsed as { type?: unknown; data?: unknown; fromDeviceName?: unknown }) : {};
      } catch {
        return {};
      }
    })();
    const kind = LOOPBACK_REQUEST_TYPES.find((t) => t === wrapper.type);
    const replyTo = wrapper.fromDeviceName;
    // Anything else has no handler on this computer; it is accepted and goes nowhere, as on the relay.
    if (!kind || typeof replyTo !== 'string' || !this.queues.has(replyTo)) return randomUUID();
    return this.deliver(kind, wrapper.data, replyTo);
  }

  // ---------------------------------------------------------------------
  // Computer side (the `cloudSync` of the relay handlers)
  // ---------------------------------------------------------------------

  /**
   * Put a reply or a pushed event into a browser queue.
   *
   * @param peerQueueId - The browser's queue
   * @param type - Message type (`api_response`, `chat_response`, `chat_event`…)
   * @param payload - Its data
   * @throws Error when no such queue is registered
   */
  async sendToPeerQueueId(peerQueueId: string, type: MessageType | string, payload: unknown): Promise<void> {
    const queue = this.queues.get(peerQueueId);
    if (!queue) {
      // A pushed event for a browser that left is nobody's loss; a reply with nowhere to go is the caller's to know.
      if (type === 'chat_event') return;
      throw new Error(`Peer queue not found: ${peerQueueId}`);
    }
    const machine = await this.deps.machine();
    // The poll cursor is `createdAt`: two messages of one millisecond must not share it.
    const stamp = Math.max(this.now(), queue.lastStamp + 1);
    queue.lastStamp = stamp;
    queue.messages.push({
      id: randomUUID(),
      payload: JSON.stringify({ type, data: payload, encrypted: false, fromDeviceName: machine.deviceName }),
      createdAt: new Date(stamp).toISOString(),
    });
    if (queue.messages.length > IDE_LOCAL_CONSTANTS.MAX_QUEUE_MESSAGES) {
      queue.messages.splice(0, queue.messages.length - IDE_LOCAL_CONSTANTS.MAX_QUEUE_MESSAGES);
    }
    for (const wake of [...queue.waiters]) wake();
  }

  /**
   * Same as {@link sendToPeerQueueId}: here a device id is a queue id.
   *
   * @param toDeviceId - The browser's queue
   * @param type - Message type
   * @param payload - Its data
   */
  async sendMessage(toDeviceId: string, type: MessageType | string, payload: unknown): Promise<void> {
    await this.sendToPeerQueueId(toDeviceId, type, payload);
  }

  /** @returns How many browser queues are registered */
  queueCount(): number {
    return this.queues.size;
  }

  /** @returns How many polls are being held open */
  waiterCount(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.waiters.size;
    return n;
  }

  // ---------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------

  private deliver(type: LoopbackRequestType, payload: unknown, replyTo: string): string {
    const message: IncomingMessage = {
      id: randomUUID(),
      // As a Cloud-signed owner request arrives: no device, the portal's queue to answer.
      from: '',
      fromDeviceName: replyTo,
      type: type as MessageType,
      payload,
      encrypted: false,
      sentAt: new Date(this.now()).toISOString(),
    };
    this.emit('message', message);
    return message.id;
  }

  private touch(queueId: string, role: 'orchestrator' | 'agent'): BrowserQueue {
    const now = this.now();
    let queue = this.queues.get(queueId);
    if (!queue) {
      this.evictIdle();
      if (this.queues.size >= IDE_LOCAL_CONSTANTS.MAX_QUEUES) {
        const idlest = [...this.queues.values()].sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
        if (idlest) this.drop(idlest);
      }
      queue = { queueId, role, registeredAt: new Date(now).toISOString(), lastActivityAt: now, lastStamp: 0, messages: [], waiters: new Set() };
      this.queues.set(queueId, queue);
    }
    queue.role = role;
    queue.lastActivityAt = now;
    return queue;
  }

  private evictIdle(): void {
    const before = this.now() - IDE_LOCAL_CONSTANTS.QUEUE_IDLE_MS;
    for (const queue of [...this.queues.values()]) {
      if (queue.lastActivityAt < before && queue.waiters.size === 0) this.drop(queue);
    }
  }

  private drop(queue: BrowserQueue): void {
    this.queues.delete(queue.queueId);
    for (const wake of [...queue.waiters]) wake();
  }

  /** Resolves when a message is pushed, the time is up or the browser went away — whichever is first. */
  private waitFor(queue: BrowserQueue, ms: number, signal?: AbortSignal): Promise<void> {
    const setTimer = this.deps.setTimer ?? ((fn: () => void, t: number) => setTimeout(fn, t));
    const clearTimer = this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    return new Promise<void>((resolve) => {
      let timer: unknown = null;
      const done = (): void => {
        queue.waiters.delete(done);
        if (timer !== null) clearTimer(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      queue.waiters.add(done);
      timer = setTimer(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}
