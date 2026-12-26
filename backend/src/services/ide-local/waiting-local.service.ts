/**
 * "Waiting on you" for the IDE on this computer: the tickets handed back for
 * the owner's OK, in the Cloud's `WaitingItemDTO` shape, built from the items
 * this computer would upload (the same `toWaitingIngestItem`). Accept and
 * send-back run the same review calls an action pushed from the Cloud runs,
 * at once; changes reach the IDE on the conversations stream.
 *
 * @module services/ide-local/waiting-local.service
 */

import { randomUUID } from 'crypto';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { toWaitingIngestItem, type WaitingActionKind, type WaitingIngestItem } from '../cloud/waiting-items.contract.js';
import { refusalText, type WaitingActionsReview } from '../cloud/waiting-actions-inbound.service.js';
import type { TicketListItem } from '../v3/ticket-intake.service.js';
import type { LocalConversationStore } from './conversation-local.store.js';

/** Longest send-back reason, as on the Cloud. */
export const WAITING_MAX_REASON_CHARS = 2_000;

/** Client action ids, as the Cloud accepts them. */
export const WAITING_CLIENT_ACTION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** The owner's accept / send-back and where it stands (`WaitingActionDTO`). */
export interface LocalWaitingAction {
  id: string;
  kind: WaitingActionKind;
  state: 'sent' | 'failed';
  error?: string;
  at: string;
  clientActionId?: string;
}

/** One waiting ticket (`WaitingItemDTO`). */
export interface LocalWaitingItem {
  id: string;
  instanceId: string;
  deviceName: string;
  ticketId: string;
  tkt: string | null;
  title: string;
  excerpt: string;
  agentSession: string | null;
  agentName: string | null;
  agentKey: string | null;
  since: string;
  autoAcceptAt: string | null;
  rejectCount: number;
  updatedAt: string;
  threadRef: string | null;
  stale: false;
  actionable: true;
  action: LocalWaitingAction | null;
  cseq: number;
}

/** Refusal of an action, in the Cloud's status and code. */
export class LocalWaitingError extends Error {
  /**
   * @param status - HTTP status
   * @param code - The Cloud's error code
   * @param message - Words for the owner
   */
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'LocalWaitingError';
  }
}

/** What the service needs. */
export interface WaitingLocalDeps {
  instanceId: string;
  deviceName: () => Promise<string>;
  /** Tickets in review, as the upload to the Cloud lists them */
  listWaiting: () => Promise<TicketListItem[]>;
  agentNames?: () => Promise<Map<string, string>>;
  /** The review service, or null while tickets are not wired */
  review: () => WaitingActionsReview | null;
  /** Where stream events go */
  store: Pick<LocalConversationStore, 'pushEvent' | 'head'>;
  /** Subscribe to ticket changes; returns the unsubscribe */
  onTicketChange?: (listener: () => void) => () => void;
  now?: () => number;
  logger?: ComponentLogger;
}

/**
 * Validate an action body as the Cloud does.
 *
 * @param kind - Which route
 * @param body - Request body
 * @returns The fields, or the Cloud's error text
 */
export function validateWaitingAction(
  kind: WaitingActionKind,
  body: unknown,
): { ok: true; kind: WaitingActionKind; reason?: string; clientActionId?: string } | { ok: false; error: string } {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const cid = b['clientActionId'];
  if (cid !== undefined && (typeof cid !== 'string' || !WAITING_CLIENT_ACTION_ID_PATTERN.test(cid))) {
    return { ok: false, error: 'clientActionId must be 1-128 chars of A-Z a-z 0-9 . _ : -' };
  }
  const id = typeof cid === 'string' ? { clientActionId: cid } : {};
  if (kind === 'accept') return { ok: true, kind, ...id };
  const reason = typeof b['reason'] === 'string' ? b['reason'].trim() : '';
  if (!reason) return { ok: false, error: 'reason is required' };
  if (reason.length > WAITING_MAX_REASON_CHARS) return { ok: false, error: `reason must be at most ${WAITING_MAX_REASON_CHARS} characters` };
  return { ok: true, kind, reason, ...id };
}

/** An ISO time, however the ticket wrote it. */
function iso(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

interface Known {
  /** What the item was built from, to see a change */
  key: string;
  item: LocalWaitingItem;
}

/**
 * The service. One per backend.
 */
export class WaitingLocalService {
  private readonly logger: ComponentLogger;
  private readonly now: () => number;
  private readonly known = new Map<string, Known>();
  private loaded = false;
  private refreshing: Promise<void> | null = null;
  private again = false;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly deps: WaitingLocalDeps) {
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('IdeLocalWaiting');
  }

  /** Follow ticket changes, so an open IDE hears of them. Idempotent. */
  start(): void {
    if (this.unsubscribe || !this.deps.onTicketChange) return;
    this.unsubscribe = this.deps.onTicketChange(() => {
      // Nobody has looked yet: the first read lists everything anyway.
      if (this.loaded) void this.refresh().catch(() => undefined);
    });
  }

  /** Stop following ticket changes. */
  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private toItem(row: WaitingIngestItem, deviceName: string, action: LocalWaitingAction | null): LocalWaitingItem {
    return {
      id: row.ticketId,
      instanceId: this.deps.instanceId,
      deviceName,
      ticketId: row.ticketId,
      tkt: row.tkt ?? null,
      title: row.title,
      excerpt: row.excerpt ?? '',
      agentSession: row.agentSession ?? null,
      agentName: row.agentName ?? null,
      agentKey: row.agentSession ? `${this.deps.instanceId}:${row.agentSession}` : null,
      since: iso(row.since),
      autoAcceptAt: row.autoAcceptAt ? iso(row.autoAcceptAt) : null,
      rejectCount: row.rejectCount ?? 0,
      updatedAt: iso(row.updatedAt),
      threadRef: row.threadRef ?? null,
      stale: false,
      actionable: true,
      action,
      cseq: 0,
    };
  }

  /** Tell open streams about an item as it is now. */
  private announce(item: LocalWaitingItem): void {
    // The event carries the item itself, so the position it gets is the item's.
    item.cseq = this.deps.store.pushEvent({ type: 'waiting', op: 'upsert', item });
  }

  /**
   * Read the tickets again and tell open streams what changed. Calls that
   * arrive while one is running are folded into one more pass.
   *
   * @param resolved - Tickets the owner has just answered here (removed as `resolved`, not `gone`)
   */
  async refresh(resolved: ReadonlySet<string> = new Set()): Promise<void> {
    if (this.refreshing) {
      this.again = true;
      await this.refreshing;
      return;
    }
    this.refreshing = this.pass(resolved).finally(() => {
      this.refreshing = null;
    });
    await this.refreshing;
    if (this.again) {
      this.again = false;
      await this.refresh();
    }
  }

  private async pass(resolved: ReadonlySet<string>): Promise<void> {
    const [rows, deviceName, names] = await Promise.all([
      // Tickets not wired yet (early in startup) is "try again", not a failure.
      this.deps.listWaiting().catch((error: unknown) => {
        throw new LocalWaitingError(503, 'not_ready', `Tickets are still starting on this computer (${error instanceof Error ? error.message : String(error)})`);
      }),
      this.deps.deviceName(),
      this.deps.agentNames?.().catch(() => new Map<string, string>()),
    ]);
    const first = !this.loaded;
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.column !== 'to_review') continue;
      const ingest = toWaitingIngestItem(row, (s) => names?.get(s));
      seen.add(ingest.ticketId);
      const key = JSON.stringify([ingest, deviceName]);
      const have = this.known.get(ingest.ticketId);
      if (have && have.key === key) continue;
      // A ticket handed back again starts over: the earlier answer is done with.
      const item = this.toItem(ingest, deviceName, null);
      this.known.set(ingest.ticketId, { key, item });
      if (first) item.cseq = this.deps.store.head();
      else this.announce(item);
    }
    for (const [ticketId, have] of [...this.known]) {
      if (seen.has(ticketId)) continue;
      this.known.delete(ticketId);
      this.deps.store.pushEvent({
        type: 'waiting',
        op: 'remove',
        itemId: have.item.id,
        instanceId: this.deps.instanceId,
        ticketId,
        reason: resolved.has(ticketId) ? 'resolved' : 'gone',
      });
    }
    this.loaded = true;
  }

  /**
   * `GET /conversations/waiting`: what is waiting on the owner, newest first.
   *
   * @returns The items
   */
  async list(): Promise<LocalWaitingItem[]> {
    await this.refresh();
    return [...this.known.values()].map((k) => k.item).sort((a, b) => (a.since < b.since ? 1 : a.since > b.since ? -1 : 0));
  }

  /**
   * `POST /conversations/waiting/:itemId/{accept|send-back}`: answer a ticket.
   * Carried out before this returns; `failed` with the reason when the ticket
   * refuses it.
   *
   * @param itemId - The item's id
   * @param input - Validated action
   * @returns The item and the action
   * @throws LocalWaitingError 404 when it is no longer waiting, 503 when tickets are not ready
   */
  async act(
    itemId: string,
    input: { kind: WaitingActionKind; reason?: string; clientActionId?: string },
  ): Promise<{ item: LocalWaitingItem; action: LocalWaitingAction }> {
    if (!this.loaded) await this.refresh();
    const have = this.known.get(itemId);
    if (!have) throw new LocalWaitingError(404, 'item_not_found', 'This is no longer waiting on you');
    const review = this.deps.review();
    if (!review) throw new LocalWaitingError(503, 'not_ready', 'Tickets are still starting on this computer');

    const device = await this.deps.deviceName();
    const result = input.kind === 'accept' ? await review.verify(have.item.ticketId) : await review.reject(have.item.ticketId, input.reason ?? '', 'board');
    const action: LocalWaitingAction = {
      id: randomUUID(),
      kind: input.kind,
      state: result.ok ? 'sent' : 'failed',
      ...(result.ok ? {} : { error: refusalText(result.reason, device) }),
      at: new Date(this.now()).toISOString(),
      ...(input.clientActionId ? { clientActionId: input.clientActionId } : {}),
    };
    this.logger.info(result.ok ? 'Ticket answered from the local IDE' : 'Ticket action from the local IDE refused', {
      ticketId: have.item.ticketId,
      kind: input.kind,
      ...(result.ok ? {} : { reason: result.reason }),
    });
    const item: LocalWaitingItem = { ...have.item, action };
    if (!result.ok) {
      // Still waiting: show why it was not done.
      this.known.set(itemId, { key: have.key, item });
      this.announce(item);
      return { item, action };
    }
    // Done: the ticket has left review, which the next read confirms to open streams.
    this.known.set(itemId, { key: have.key, item });
    void this.refresh(new Set([have.item.ticketId])).catch(() => undefined);
    return { item, action };
  }
}
