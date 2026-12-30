/**
 * This computer's conversations as the Cloud's conversation API serves them.
 *
 * The Cloud keeps what each computer uploads (`POST /conversations/ingest`)
 * and reads it back as `ConversationMessageDTO`s. Here the same upload rows
 * ({@link IngestUpsert}, built by the same `toIngestUpsert`) are kept in
 * memory and read back in the same shapes, so the IDE needs no Cloud: one
 * instance, every message this computer would have uploaded.
 *
 * `cseq` (the stream cursor) is taken from the clock so that a cursor a
 * browser kept across a restart of this backend still works.
 *
 * @module services/ide-local/conversation-local.store
 */

import { EventEmitter } from 'events';
import { IDE_LOCAL_CONSTANTS, ORCHESTRATOR_SESSION_NAME } from '../../constants.js';
import type { IngestExt, IngestUpsert } from '../cloud/conversation-ingest.contract.js';

/** One message, as `ConversationMessageDTO` of the Cloud's read API. */
export interface LocalConversationMessage {
  id: string;
  agentKey: string;
  agentKeys: string[];
  instanceId: string;
  localId: string;
  localSeq: number;
  channel: { localId: string; kind: string; name: string };
  threadLocalId?: string;
  source: string;
  direction: string;
  senderKind: string;
  sender: { id: string; name: string };
  ext?: IngestExt;
  text: string;
  truncated?: true;
  contentType: string;
  attachments: Array<{ kind: string; mime: string; size: number; name: string }>;
  clientMessageId?: string;
  delivery?: { state: 'delivered'; at: string };
  createdAt: string;
  receivedAt: string;
  cseq: number;
}

/** `ConversationPageDTO`: newest first, with the cursor for older messages. */
export interface LocalConversationPage {
  messages: LocalConversationMessage[];
  next: { before: string; beforeId: string } | null;
}

/** One `/stream` event that is not a message upsert (inbox changes are passed through as built). */
export type LocalStreamExtraEvent = { type: string; cseq: number } & Record<string, unknown>;

/** One `/stream` event. */
export type LocalStreamEvent =
  | { type: 'message'; cseq: number; message: LocalConversationMessage; clientMessageId?: string }
  | LocalStreamExtraEvent;

/** `ConversationStreamDTO`. */
export interface LocalConversationStream {
  events: LocalStreamEvent[];
  cseq: number;
  more: boolean;
}

/** Paging options of the timeline routes. */
export interface LocalPageOptions {
  before?: string;
  beforeId?: string;
  limit?: number;
  sources?: string[];
}

interface Entry {
  message: LocalConversationMessage;
  createdAtMs: number;
  /** Position among messages of the same millisecond (the chat database's row id). */
  order: number;
}

/**
 * A registry name of the orchestrator (`crewly-orc@<instanceId>`) as its local session name.
 *
 * @param agentSession - Session name, possibly in registry form
 * @returns The local session name
 */
export function localAgentSession(agentSession: string): string {
  return agentSession.startsWith(`${ORCHESTRATOR_SESSION_NAME}@`) ? ORCHESTRATOR_SESSION_NAME : agentSession;
}

/**
 * Parse a `before` cursor as the Cloud does (ms or ISO).
 *
 * @param v - Query value
 * @returns Epoch ms, or undefined
 */
export function parseBefore(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const ms = /^\d+$/.test(v) ? parseInt(v, 10) : Date.parse(v);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Build the read-API message from an upload row, as the Cloud's ingest
 * followed by its read mapping would.
 *
 * @param up - The row this computer would upload
 * @param instanceId - This computer
 * @param cseq - Stream position
 * @param receivedAtMs - When it reached the store
 * @returns The message
 */
export function toLocalMessage(up: IngestUpsert, instanceId: string, cseq: number, receivedAtMs: number): LocalConversationMessage {
  const agentKey = `${instanceId}:${up.agentSession}`;
  const mentions = Array.from(new Set((up.mentions ?? []).filter((m) => m && m !== up.agentSession)));
  const truncated = up.text.length > IDE_LOCAL_CONSTANTS.MAX_TEXT_CHARS;
  const createdAt = new Date(up.createdAt).toISOString();
  // The owner's message from the IDE reached the agent's computer by being recorded here.
  const delivered = up.source === 'cloud-talk' && up.senderKind === 'owner' && !!up.clientMessageId;
  return {
    id: up.localId,
    agentKey,
    agentKeys: [agentKey, ...mentions.map((s) => `${instanceId}:${s}`)],
    instanceId,
    localId: up.localId,
    localSeq: up.localSeq,
    channel: { localId: up.channel.localId, kind: up.channel.kind, name: up.channel.name ?? '' },
    ...(up.threadLocalId ? { threadLocalId: up.threadLocalId } : {}),
    source: up.source,
    direction: up.direction,
    senderKind: up.senderKind,
    sender: { id: up.sender.id, name: up.sender.name ?? '' },
    ...(up.ext && Object.keys(up.ext).length > 0 ? { ext: up.ext } : {}),
    text: truncated ? up.text.slice(0, IDE_LOCAL_CONSTANTS.MAX_TEXT_CHARS) : up.text,
    ...(truncated ? { truncated: true as const } : {}),
    contentType: up.contentType || 'text',
    attachments: (up.attachments ?? []).map((a) => ({ kind: a.kind || 'file', mime: a.mime ?? '', size: a.size ?? 0, name: a.name ?? '' })),
    ...(up.clientMessageId ? { clientMessageId: up.clientMessageId } : {}),
    ...(delivered ? { delivery: { state: 'delivered' as const, at: createdAt } } : {}),
    createdAt,
    receivedAt: new Date(receivedAtMs).toISOString(),
    cseq,
  };
}

/** Newest first: by time, then by position. */
function newestFirst(a: Entry, b: Entry): number {
  return b.createdAtMs - a.createdAtMs || b.order - a.order;
}

/**
 * The in-memory store. One per backend.
 */
export class LocalConversationStore extends EventEmitter {
  private readonly entries = new Map<string, Entry>();
  private readonly extras: LocalStreamExtraEvent[] = [];
  private lastCseq = 0;
  private held = 0;

  /**
   * @param instanceId - This computer's instance id
   * @param now - Clock (injectable for tests)
   */
  constructor(
    private readonly instanceId: string,
    private readonly now: () => number = Date.now,
  ) {
    super();
    this.setMaxListeners(0);
  }

  /** Next stream position: the clock, never going back. */
  private nextCseq(): number {
    this.lastCseq = Math.max(this.lastCseq + 1, this.now());
    return this.lastCseq;
  }

  /**
   * The newest stream position handed out. Before any, the clock, which then
   * counts as handed out so that the next change lands after it.
   *
   * @returns The position a new stream starts from
   */
  head(): number {
    if (this.lastCseq === 0) this.lastCseq = this.now();
    return this.lastCseq;
  }

  /** How many messages are held. */
  size(): number {
    return this.entries.size;
  }

  /**
   * Add or replace a message.
   *
   * @param up - The row this computer would upload
   * @param order - Position among rows of the same millisecond
   * @param quiet - Loading history: no stream event (the position predates every live cursor)
   * @returns The stored message
   */
  upsert(up: IngestUpsert, order: number, quiet = false): LocalConversationMessage {
    const receivedAtMs = this.now();
    const message = toLocalMessage(up, this.instanceId, quiet ? up.createdAt : this.nextCseq(), receivedAtMs);
    // History sits at its own time, so a cursor kept from before a restart still catches up on it.
    if (quiet) this.lastCseq = Math.max(this.lastCseq, up.createdAt);
    this.entries.set(up.localId, { message, createdAtMs: up.createdAt, order });
    if (!quiet) {
      this.trim();
      this.emit('change');
    }
    return message;
  }

  /**
   * Forget a message and tell open streams.
   *
   * @param localId - Its id
   * @returns Whether it was held
   */
  remove(localId: string): boolean {
    const entry = this.entries.get(localId);
    if (!entry) return false;
    this.entries.delete(localId);
    this.pushEvent({ type: 'delete', instanceId: this.instanceId, localId, agentKeys: entry.message.agentKeys });
    return true;
  }

  /**
   * Add an event that is not a message (a deletion, an inbox change) to the stream.
   *
   * @param event - The event without its position
   * @returns Its position
   */
  pushEvent(event: { type: string } & Record<string, unknown>): number {
    const cseq = this.nextCseq();
    this.extras.push({ ...event, cseq });
    if (this.extras.length > IDE_LOCAL_CONSTANTS.MAX_STREAM_EVENTS) this.extras.splice(0, this.extras.length - IDE_LOCAL_CONSTANTS.MAX_STREAM_EVENTS);
    this.emit('change');
    return cseq;
  }

  /** Drop the oldest messages beyond the cap. */
  trim(): void {
    const over = this.entries.size - IDE_LOCAL_CONSTANTS.MAX_CONVERSATION_MESSAGES;
    if (over <= 0) return;
    const oldest = [...this.entries.values()].sort(newestFirst).slice(-over);
    for (const e of oldest) this.entries.delete(e.message.localId);
  }

  /**
   * A message by id.
   *
   * @param localId - Its id
   * @returns The message, or undefined
   */
  get(localId: string): LocalConversationMessage | undefined {
    return this.entries.get(localId)?.message;
  }

  /**
   * The message the owner sent with this client id, if any.
   *
   * @param clientMessageId - The IDE's id of the send
   * @returns The message, or undefined
   */
  findByClientMessageId(clientMessageId: string): LocalConversationMessage | undefined {
    for (const e of this.entries.values()) if (e.message.clientMessageId === clientMessageId) return e.message;
    return undefined;
  }

  private page(match: (m: LocalConversationMessage) => boolean, opts: LocalPageOptions): LocalConversationPage {
    const C = IDE_LOCAL_CONSTANTS;
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? C.PAGE_DEFAULT) || C.PAGE_DEFAULT), C.PAGE_MAX);
    const before = parseBefore(opts.before);
    const beforeOrder = opts.beforeId ? this.entries.get(opts.beforeId)?.order : undefined;
    const sources = opts.sources && opts.sources.length > 0 ? new Set(opts.sources) : null;
    const rows = [...this.entries.values()]
      .filter((e) => {
        if (!match(e.message)) return false;
        if (sources && !sources.has(e.message.source)) return false;
        if (before === undefined) return true;
        return e.createdAtMs < before || (beforeOrder !== undefined && e.createdAtMs === before && e.order < beforeOrder);
      })
      .sort(newestFirst);
    const pageRows = rows.slice(0, limit);
    const last = pageRows[pageRows.length - 1];
    return {
      messages: pageRows.map((e) => e.message),
      next: rows.length > limit && last ? { before: last.message.createdAt, beforeId: last.message.id } : null,
    };
  }

  /**
   * One agent's conversation, newest first (`GET /agents/:agentKey/timeline`).
   *
   * @param agentKey - `<instanceId>:<agentSession>`
   * @param opts - Paging
   * @returns The page
   */
  timeline(agentKey: string, opts: LocalPageOptions = {}): LocalConversationPage {
    return this.page((m) => m.agentKeys.includes(agentKey), opts);
  }

  /**
   * One channel's messages, newest first (`GET /channels/:instanceId/:channelLocalId/messages`).
   *
   * @param instanceId - The computer named in the address
   * @param channelLocalId - The channel's id on that computer
   * @param opts - Paging (no source filter on this route)
   * @returns The page
   */
  channelMessages(instanceId: string, channelLocalId: string, opts: LocalPageOptions = {}): LocalConversationPage {
    return this.page((m) => instanceId === this.instanceId && m.channel.localId === channelLocalId, { ...opts, sources: undefined });
  }

  /**
   * The newest message of each agent's conversation, and every agent that has one.
   *
   * @returns Newest message by agent key
   */
  latestByAgent(): Map<string, LocalConversationMessage> {
    const latest = new Map<string, Entry>();
    for (const e of this.entries.values()) {
      for (const key of e.message.agentKeys) {
        const have = latest.get(key);
        if (!have || newestFirst(e, have) < 0) latest.set(key, e);
      }
    }
    return new Map([...latest].map(([k, e]) => [k, e.message]));
  }

  /** Events after a position, oldest first, one page. */
  private read(since: number): { events: LocalStreamEvent[]; more: boolean } {
    if (this.lastCseq <= since) return { events: [], more: false };
    const events: LocalStreamEvent[] = [];
    for (const e of this.entries.values()) {
      const m = e.message;
      if (m.cseq > since) events.push({ type: 'message', cseq: m.cseq, message: m, ...(m.clientMessageId ? { clientMessageId: m.clientMessageId } : {}) });
    }
    for (const x of this.extras) if (x.cseq > since) events.push(x);
    events.sort((a, b) => a.cseq - b.cseq);
    return { events: events.slice(0, IDE_LOCAL_CONSTANTS.STREAM_PAGE), more: events.length > IDE_LOCAL_CONSTANTS.STREAM_PAGE };
  }

  /**
   * Take a slot for a held stream poll.
   *
   * @returns The release function, or null when too many are held
   */
  acquire(): (() => void) | null {
    if (this.held >= IDE_LOCAL_CONSTANTS.MAX_HELD_STREAMS) return null;
    this.held += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held -= 1;
    };
  }

  /**
   * `GET /stream`: what changed after a position, held open until something does.
   *
   * @param since - The caller's position; undefined asks only where the stream is now
   * @param waitMs - How long to hold when nothing changed
   * @param signal - Aborts the hold (the browser went away)
   * @returns Events and the next position
   */
  async stream(since: number | undefined, waitMs: number, signal?: AbortSignal): Promise<LocalConversationStream> {
    if (since === undefined) return { events: [], cseq: this.head(), more: false };
    const first = this.read(since);
    if (first.events.length > 0) return { events: first.events, cseq: first.events[first.events.length - 1]!.cseq, more: first.more };
    const wait = Math.min(Math.max(0, waitMs), IDE_LOCAL_CONSTANTS.MAX_LONG_POLL_MS);
    if (wait <= 0 || signal?.aborted) return { events: [], cseq: since, more: false };
    // Hold on an event, not a loop: woken by a change, the deadline or the browser leaving.
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.off('change', onChange);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const onChange = (): void => {
        if (this.lastCseq > since) done();
      };
      const timer = setTimeout(done, wait);
      this.on('change', onChange);
      signal?.addEventListener('abort', done, { once: true });
    });
    const r = this.read(since);
    // A position beyond the head is handed back unchanged; the caller keeps polling.
    return r.events.length > 0 ? { events: r.events, cseq: r.events[r.events.length - 1]!.cseq, more: r.more } : { events: [], cseq: since, more: false };
  }
}
