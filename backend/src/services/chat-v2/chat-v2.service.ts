/**
 * ChatV2Service — orchestrator for the Agent-First Chat MVP.
 *
 * Wires ChannelStore + MessageStore, enforces the authorization rules
 * laid out in the tech spec §7.2, and maps DB rows to wire-format DTOs.
 *
 * WebSocket push, offline queuing, and attachment durability land in
 * later passes of Phase 1 — see §18 rollout plan.
 *
 * @module services/chat-v2/chat-v2.service
 */

import { brandText } from '../../../../config/brand.js';
import type { ChatV2Config } from './config.js';
import { ChannelStore } from './sqlite/channel.store.js';
import { EventEmitter } from 'events';
import { MessageStore } from './sqlite/message.store.js';
import { ReadStateStore } from './sqlite/read-state.store.js';
import { redactOpenLinkTokens } from '../apps/app-open-link.js';
import { CHAT_SEARCH_CONSTANTS, SHARED_CHANNEL_CONSTANTS, TURN_TRIGGER_CONSTANTS } from '../../constants.js';
import { externalChannelIdOf } from '../shared-channel/shared-channel.types.js';
import { openChatDatabase, type ChatDatabase } from './sqlite/chat-db.js';
import { CloudOutboxStore } from './sqlite/cloud-outbox.store.js';
import { reclassifyOwnerSlackRows, type OwnerIdentity } from './sqlite/unified-log.js';
import {
  ALSO_IN_CHANNEL_METADATA_KEY,
  CONVERSATION_LOG_CONSTANTS,
  OWNER_EVIDENCE_METADATA,
  SLACK_THREAD_KEY_CONSTANTS,
  SLACK_TYPING_CONSTANTS,
} from '../../constants.js';
import { formatSlackThreadKey, parseSlackThreadKey } from '../slack/slack-thread-key.js';
import { ownerVisibleContent } from './ticket-line.utils.js';
import {
  CHAT_CHANNEL_TYPES,
  CHAT_CONTENT_TYPES,
  CHAT_ERROR_CODES,
  CHAT_SENDER_TYPES,
  ChatError,
  type ChatAttachmentDTO,
  type ChatChannelDTO,
  type ChatChannelRow,
  type ChatChannelType,
  type ChatContentType,
  type ChatHuddleMember,
  type ChatMessageDTO,
  type ChatMessageListResult,
  type ChatMessageRow,
  type ChatPrincipal,
  type ChatReadStateDTO,
  type ChatUnreadSummaryDTO,
  type ChatSenderType,
  type ChatTimelineItemDTO,
  type ChatTimelineResult,
} from './types.js';

// ---------------------------------------------------------------------------
// Service options
// ---------------------------------------------------------------------------

/** Constructor options for `ChatV2Service`. */
export interface ChatV2ServiceOptions {
  config: ChatV2Config;
  /** Optional pre-opened DB (tests pass an in-memory handle). */
  db?: ChatDatabase;
  /** Presence lookup — wired to `AgentRegistrationService` in wiring; tests pass a stub. */
  getPresence?: (agentSession: string) => {
    status: ChatChannelDTO['agentPresence']['status'];
    lastSeenAt: number | null;
  };
  /**
   * F2b (#333) — outer-ring tenant defense. Called when creating a
   * `type='channel'` channel; if the principal cannot bind a channel
   * to `teamId`, return false → `createChannel` throws
   * `forbidden_team` (HTTP 403). Sync only, since `createChannel` runs
   * inside the synchronous `runHandler` wrapper (an async refactor is
   * a Phase E concern, not a F2b requirement).
   *
   * In OSS production, wire to a check that confirms `teamId` exists
   * in `StorageService.getTeams()` — single-user OSS treats existence
   * as membership. Cloud Portal Phase E swaps in a real user-tenant
   * binding check.
   *
   * When omitted (legacy tests, REST-only fixtures) `createChannel`
   * preserves pre-F2b behavior: only validates teamId is non-empty.
   * The composition root in `backend/src/index.ts` MUST inject this
   * to close the leak in production.
   */
  validateTeamMembership?: (
    principal: ChatPrincipal,
    teamId: string,
  ) => boolean;
  /** Clock override for tests. */
  now?: () => number;
}

/** Minimal interface the service needs from a presence provider. */
export interface ChatPresenceProvider {
  getPresence(agentSession: string): {
    status: ChatChannelDTO['agentPresence']['status'];
    lastSeenAt: number | null;
  };
}

// ---------------------------------------------------------------------------
// Public input shapes
// ---------------------------------------------------------------------------

/** Arguments for `createChannel`. */
export interface CreateChannelArgs {
  /**
   * Wire-level session binding. Required when `type='dm'` (default);
   * for `type='channel'`, callers may omit it (server stores '').
   */
  agentSession?: string;
  name: string;
  purpose?: string;
  principal: ChatPrincipal;
  /**
   * Phase A (SEALED §3.1) — channel kind. Defaults to `'dm'` to preserve
   * the Phase 1 contract for callers that omit this field.
   */
  type?: ChatChannelType;
  /** Phase A — required when `type='channel'`. */
  teamId?: string;
  /** Phase A — optional even when `type='channel'`. */
  projectId?: string;
  /** Phase A — optional when `type='dm'`. */
  targetMemberId?: string;
}

/** Arguments for `createHuddle` (Phase B-2). */
export interface CreateHuddleArgs {
  /** Display name shown in the channel list (e.g. "Q4 planning"). */
  name: string;
  /** Optional one-liner — purpose of the huddle. */
  purpose?: string;
  /**
   * Agent session names (matches `DirectoryAgent.agentSession`) for
   * every member of the huddle. Must contain at least one entry; the
   * service rejects empty arrays so the dispatcher never has zero
   * recipients to fan out to. Order is not significant — the store
   * dedupes on insert.
   */
  memberSessions: string[];
  principal: ChatPrincipal;
}

/** Arguments for `listChannels`. */
export interface ListChannelsArgs {
  principal: ChatPrincipal;
  includeArchived?: boolean;
  limit?: number;
  /**
   * Phase C — filter to a single channel type. The controller validates
   * the wire value against {@link CHAT_CHANNEL_TYPES} before reaching
   * this layer; an unknown value is rejected as `validation_error`.
   */
  type?: ChatChannelType;
  /**
   * Phase C — filter to channels with this `team_id`. Empty string is
   * treated the same as `undefined` (no filter) so callers don't have
   * to pre-normalize blank query strings. The store-level filter still
   * uses an exact-match against the column, so DMs (which have null
   * team_id) drop out of the result.
   */
  teamId?: string;
  /**
   * Include "bridged" channels (Slack inbound, owned by `'system'`) in the
   * result. Defaults to true. Only applies to the unfiltered list (no
   * `type`/`teamId` filter) — bridged threads are surfaced alongside the
   * user's own DMs/channels in the consolidated chat list.
   */
  includeBridged?: boolean;
}

/** Arguments for `sendMessage`. */
export interface SendMessageArgs {
  /** True only for a request authenticated as the owner. Ignored for agent writes. */
  ownerVerified?: boolean;
  channelId: string;
  principal: ChatPrincipal;
  content: string;
  /**
   * An agent's interim note (plan / "got it") before the real answer. Only
   * honoured for agent senders; stored as `metadata.interim`.
   */
  interim?: boolean;
  /** The owner's reply in a thread is shown in the channel too (`metadata.alsoInChannel`). Ignored outside a thread and for agents. */
  alsoInChannel?: boolean;
  contentType?: ChatContentType;
  clientMessageId?: string;
  /**
   * Surface the message came through when it is not Crewly Chat. Only
   * `'cloud-talk'` (the portal's Talk page via the relay) is accepted today;
   * stored as `metadata.source` so the unified log can tell Talk apart
   * (spec §A.3 G3).
   */
  origin?: 'cloud-talk';
  /** Attachment hooks — the store is added in a later step, so pre-resolved DTOs are accepted. */
  attachments?: ChatAttachmentDTO[];
  /**
   * Phase A (SEALED §3.2) — array of mention IDs referenced inline in
   * `content`. Persisted as JSON; emitted on the outbound message DTO.
   * Empty / omitted → no mentions.
   *
   * **Wire-shape varies by channel type — callers must pass the right
   * one for the channel they're posting to:**
   *
   * - `type='channel'`: each entry is a **member id** or **team id**.
   *   The dispatcher routes these through `ChatV2MentionResolver` to
   *   look up the matching session name(s).
   *
   * - `type='huddle'`: each entry is an **agent session name** (the
   *   same shape that goes into `chat_channel_members.member_session`).
   *   The dispatcher does NOT run them through the resolver — they're
   *   matched directly against the huddle roster to set per-recipient
   *   `responseMode` (`'required'` for mentioned members, `'optional'`
   *   otherwise).
   *
   * - `type='dm'`: mentions are advisory only — DMs have a single
   *   recipient already, and the dispatcher doesn't re-route based on
   *   mentions.
   */
  mentions?: string[];
  /**
   * Phase A (SEALED §3.2) — Slack-style thread reply root. When set,
   * the new message is a reply within the thread rooted at this id;
   * the service validates that the thread root lives in the same
   * channel before persisting.
   */
  threadId?: string;
  /**
   * Why an agent posted ("Triggered by" provenance, turn-trigger.ts). Only
   * honoured for agent senders; stored as `metadata.triggeredBy`.
   */
  triggeredBy?: Record<string, unknown>;
}

/**
 * Allowed values for `RecordTurnInput.metadata.source` — the audit-trail
 * discriminator that identifies which subsystem produced the message.
 *
 * Per spec `2026-05-14-unified-chat-message-store.md`, every {@link
 * ChatV2Service.recordTurn} caller MUST set `metadata.source` to one of
 * these values. The set is intentionally closed so future audits can
 * `GROUP BY metadata->>'$.source'` without surprise values.
 */
export const RECORD_TURN_SOURCES = [
  'web',
  'slack',
  'pty-runtime',
  'in-process-runtime',
  'reply-tool',
  'system',
  // Owner messages from the messenger bridges (#730) — recorded so an
  // approval given on these surfaces is visible to the commitment gate.
  'telegram',
  'google-chat',
  // Unified conversation log (specs/unified-conversations-cloud-store.md
  // §A.3 G2/G3): WhatsApp assistant-mode turns (were mis-tagged `slack`) and
  // Crewly Cloud's Talk page.
  'whatsapp',
  'cloud-talk',
  // Crewly App comments posted into the room (team / channel) that owns the
  // app (crewly-services apps/SPEC.md §15), and agents' replies to them.
  'app-comment',
] as const;

/** Union type of the values in {@link RECORD_TURN_SOURCES}. */
export type RecordTurnSource = (typeof RECORD_TURN_SOURCES)[number];

/** Server-internal write input for {@link ChatV2Service.recordTurn}. */
export interface RecordTurnInput {
  /** True only when the channel proved this `user` row was sent by the owner. */
  ownerVerified?: boolean;
  channelId: string;
  /** Server resolved — runtime/controller already knows who's sending. */
  senderType: ChatSenderType;
  /** User id, agent session name, or `'system'`. */
  senderId: string;
  content: string;
  contentType?: ChatContentType;
  /** Stable idempotency key — dedup keyed on `(channel_id, clientMessageId)`. */
  clientMessageId?: string;
  /** Optional thread-root reference; validated to live in the same channel. */
  threadId?: string;
  /** Optional inline mention ids (member or team). */
  mentions?: string[];
  /** Required audit metadata. Caller MUST set `source`. */
  metadata: {
    source: RecordTurnSource;
    /** Which agent runtime emitted the message, when applicable. */
    runtime?: 'claude-code' | 'gemini-cli' | 'crewly-agent';
    /** Slack correlation fields for cross-store reconciliation. */
    slackChannelId?: string;
    slackThreadTs?: string;
    /** Free-form additional context — not parsed by the store. */
    [key: string]: unknown;
  };
}

/** Result of {@link ChatV2Service.recordTurn}. */
export interface RecordTurnResult {
  /** The persisted (or pre-existing, when deduped) message DTO. */
  message: ChatMessageDTO;
  /** True when `clientMessageId` matched an existing row. */
  deduped: boolean;
}

/** Arguments for `listMessages`. */
export interface ListMessagesArgs {
  channelId: string;
  principal: ChatPrincipal;
  cursor?: string | null;
  limit?: number;
  direction?: 'backward' | 'forward';
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** One message of a shared channel ({@link ChatV2Service.recordExternalMessage}). */
export interface ExternalMessageInput {
  linkId: string;
  counterpart: string;
  messageId: string;
  senderName: string;
  direction: 'sent' | 'received';
  text: string;
  createdAtMs?: number;
  replyTo?: string;
}

/** True for the channel of a shared link with another company (`external-<linkId>`, crewly#1543). */
export function isExternalChannelId(id: string): boolean {
  return id.startsWith(SHARED_CHANNEL_CONSTANTS.CHAT_CHANNEL_PREFIX);
}

/**
 * The Cloud message id stored on a shared-channel row's metadata.
 *
 * @param metadata - The row's metadata JSON, or null
 * @returns `externalMessageId`, or null when absent or unparsable
 */
export function parseExternalMeta(metadata: string | null): string | null {
  if (!metadata) return null;
  try {
    const m = JSON.parse(metadata) as { externalMessageId?: unknown };
    return typeof m.externalMessageId === 'string' && m.externalMessageId ? m.externalMessageId : null;
  } catch {
    return null;
  }
}

/** Default presence provider used until AgentRegistrationService is wired. */
const DEFAULT_PRESENCE = () => ({
  status: 'offline' as const,
  lastSeenAt: null,
});

/**
 * Orchestrator for chat domain operations.
 *
 * Responsibilities:
 * - Owns the DB handle + stores.
 * - Enforces authorization per §7.2.
 * - Maps rows → DTOs.
 * - Fans out to WebSocket / adapters in later phases.
 */
/**
 * Defensive upper bound on a huddle roster — a 200-member huddle would tax
 * both the dispatcher fan-out and downstream rate limits.
 */
const MAX_HUDDLE_MEMBERS = 50;

/** A Slack message ts (`<epoch seconds>.<micros>`), as in a `[SLACK-THREAD:<channel>:<ts>]` tag */
const SLACK_TS_RE = /^\d{9,11}\.\d{4,8}$/;

/** One hit of a chat search (`GET /api/chat/search`): a compact, owner-visible snippet. */
export interface ChatSearchHit {
  id: string;
  /** ISO timestamp */
  time: string;
  channelId: string;
  /** Channel name as stored (channels may carry a leading `#`) */
  channel: string;
  channelType: ChatChannelType;
  sender: string;
  /** `user` | `agent` (system rows are never returned) */
  senderType: string;
  /** Flattened, redacted snippet, at most `CHAT_SEARCH_CONSTANTS.SNIPPET_CHARS` characters */
  text: string;
  threadId: string | null;
}

export class ChatV2Service extends EventEmitter {
  /** Phase A spec §3.2: max mention count per message. */
  static readonly MAX_MENTIONS_PER_MESSAGE = 50;
  /** Phase A spec §3.2: max JSON-encoded byte size of the mentions array. */
  static readonly MAX_MENTIONS_JSON_BYTES = 1024;

  readonly config: ChatV2Config;
  private readonly db: ChatDatabase;
  private readonly channels: ChannelStore;
  private readonly messages: MessageStore;
  private readonly readState: ReadStateStore;
  private readonly outbox: CloudOutboxStore;
  private presence: ChatV2ServiceOptions['getPresence'];
  private readonly validateTeamMembership: ChatV2ServiceOptions['validateTeamMembership'];
  private readonly now: () => number;
  /** Which system-owned huddles the owner may read and post in (Crewly channels). */
  private sharedChannel: ((channelId: string) => boolean) | null = null;

  constructor(options: ChatV2ServiceOptions) {
    super();
    this.config = options.config;
    this.db = options.db ?? openChatDatabase({ dbPath: options.config.storage.dbPath });
    this.channels = new ChannelStore(this.db);
    this.messages = new MessageStore(this.db);
    this.readState = new ReadStateStore(this.db);
    this.outbox = new CloudOutboxStore(this.db);
    this.presence = options.getPresence ?? DEFAULT_PRESENCE;
    this.validateTeamMembership = options.validateTeamMembership;
    this.now = options.now ?? Date.now;
  }

  /**
   * Wire (or replace) the synchronous presence provider used by the channel
   * DTO mapper — i.e. what drives the DM presence dots in the conversation
   * list. Settable POST-construction because the singleton is first-constructed
   * by whichever caller wins the race (slack bridge, ws gateway, replay, …),
   * usually with no presence wired; the composition root then calls this once
   * so the dots reflect real agent liveness regardless of construction order.
   *
   * @param getPresence - Sync presence lookup (e.g. `createOssSyncPresence()`)
   */
  setPresenceProvider(getPresence: ChatV2ServiceOptions['getPresence']): void {
    this.presence = getPresence;
  }

  /**
   * Wire which huddles are shared with the owner even though a bridge created
   * them under the synthetic `'system'` owner: Crewly channels, including
   * ones found in Slack. The owner (a principal without an agent session) may
   * then open, read and post in them like in their own channels; agents still
   * need to be members.
   *
   * @param isShared - True for a channel id that is a Crewly channel; null to unwire
   */
  setSharedChannelResolver(isShared: ((channelId: string) => boolean) | null): void {
    this.sharedChannel = isShared;
  }

  /**
   * Wire who the owner is on shared surfaces (their Slack user id and the
   * workspace this machine serves). Feeds each new row's `sender_kind`,
   * `ext_ref.slackTeamId` and — in shared Slack channels — whether it may be
   * synced to Cloud (owner decision O3).
   *
   * Also upgrades rows recorded before the owner was known (legacy backfill,
   * early boot) from `human` to `owner`.
   *
   * @param provider - Returns the owner's identity, or null when unknown
   */
  setOwnerIdentityProvider(provider: () => OwnerIdentity | null): void {
    this.messages.setOwnerIdentityProvider(provider);
    this.reclassifyOwnerRows(provider);
  }

  /**
   * Mark the owner's Slack rows as the owner's (see {@link setOwnerIdentityProvider}).
   * Safe to call repeatedly; never throws.
   *
   * @param provider - Owner identity lookup
   * @returns Rows reclassified
   */
  reclassifyOwnerRows(provider: () => OwnerIdentity | null): number {
    try {
      const slackUserId = provider()?.slackUserId;
      return slackUserId ? reclassifyOwnerSlackRows(this.db, slackUserId) : 0;
    } catch {
      return 0;
    }
  }

  /**
   * The durable Cloud outbox + sync state on this database (the uploader's
   * only way in; see `ConversationCloudSyncService`).
   *
   * @returns The outbox store
   */
  getCloudOutbox(): CloudOutboxStore {
    return this.outbox;
  }

  /**
   * Surface of the owner's latest message on a channel — `slack`,
   * `crewly-chat`, `cloud-talk`, … — or null when the owner never spoke
   * there. Server-internal read used by the Slack reply-affinity rule (G6).
   *
   * @param channelId - chat-v2 channel id
   * @returns The source, or null
   */
  getLatestOwnerTurnSource(channelId: string): string | null {
    return this.messages.latestOwnerTurnSource(channelId);
  }

  /**
   * When the owner last spoke on a channel (any surface), epoch ms.
   *
   * @param channelId - chat-v2 channel id
   * @returns Epoch ms, or null when the owner never spoke there
   */
  getLatestOwnerTurnAt(channelId: string): number | null {
    return this.messages.latestOwnerTurnAt(channelId);
  }

  /**
   * An agent's merged timeline across every surface — its DMs, Slack
   * threads, messenger conversations and the huddles it belongs to —
   * newest first (spec §A.5). Replaces the client-side fan-out over
   * channels.
   *
   * Server-internal read with no per-channel owner check (the OSS backend
   * serves one owner). An agent principal may read only its own timeline.
   *
   * @param args.agentSession - Agent session name
   * @param args.principal - Caller
   * @param args.before - Only messages created strictly before this (ms)
   * @param args.cursor - `nextCursor` of a previous page (wins over `before`)
   * @param args.limit - Page size (default 50, max 200)
   * @param args.sources - Only these surfaces
   * @returns The page and the cursor of the next one
   * @throws {ChatError} `validation_error` (400) on a bad session / cursor / source
   * @throws {ChatError} `forbidden` (403) when an agent reads another agent's timeline
   */
  getAgentTimeline(args: {
    agentSession: string;
    principal: ChatPrincipal;
    before?: number;
    cursor?: string | null;
    limit?: number;
    sources?: string[];
  }): ChatTimelineResult {
    const agentSession = (args.agentSession ?? '').trim();
    if (!agentSession) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'agent session is required');
    }
    if (args.principal.agentSession && args.principal.agentSession !== agentSession) {
      throw new ChatError(CHAT_ERROR_CODES.FORBIDDEN, 403, 'An agent can only read its own timeline');
    }
    const sources = (args.sources ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
    const unknown = sources.filter((s) => !(CONVERSATION_LOG_CONSTANTS.SOURCES as readonly string[]).includes(s));
    if (unknown.length > 0) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, `unknown source: ${unknown.join(', ')}`, {
        allowed: CONVERSATION_LOG_CONSTANTS.SOURCES,
      });
    }
    const requested = typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0
      ? Math.floor(args.limit)
      : CONVERSATION_LOG_CONSTANTS.TIMELINE_DEFAULT_LIMIT;
    const limit = Math.max(1, Math.min(requested, CONVERSATION_LOG_CONSTANTS.TIMELINE_MAX_LIMIT));
    let before: { createdAt: number; rowid?: number } | undefined;
    if (args.cursor) {
      before = decodeTimelineCursor(args.cursor);
    } else if (typeof args.before === 'number' && Number.isFinite(args.before)) {
      before = { createdAt: args.before };
    }

    const rows = this.messages.listAgentTimeline(agentSession, { before, limit, sources });
    const items: ChatTimelineItemDTO[] = rows.map((r) => ({
      ...this.toMessageDTO(r, []),
      source: r.source ?? 'crewly-chat',
      direction: r.direction ?? (r.sender_type === 'agent' ? 'out' : r.sender_type === 'system' ? 'internal' : 'in'),
      senderKind: r.sender_kind ?? (r.sender_type === 'user' ? 'owner' : r.sender_type),
      agentSession: r.agent_session,
      extRef: parseExtRef(r.ext_ref),
      channelName: r.channel_name,
      channelType: r.channel_type,
    }));
    const last = rows[rows.length - 1];
    return {
      agentSession,
      items,
      nextCursor: rows.length === limit && last ? encodeTimelineCursor(last.created_at, last.rowid) : null,
    };
  }

  /**
   * Search the chat messages one agent can see (its DMs, the channels and
   * rooms it is in, and messages that @-mention it) and return compact hits.
   * An agent principal may only search as itself. The owner (a principal
   * without an agent badge) may leave `agentSession` empty to search every
   * conversation on this machine — the `/team-chat` cross-conversation
   * search (#1400).
   *
   * @param args.agentSession - Whose view is searched; empty = the owner's view of everything
   * @param args.principal - Caller
   * @param args.query - Keywords (whitespace separated, all must appear)
   * @param args.channel - Channel id or name
   * @param args.from - Start (inclusive), epoch ms
   * @param args.to - End (exclusive), epoch ms
   * @param args.limit - Most hits
   * @returns Hits, newest first
   * @throws {ChatError} `validation_error` (400) without a keyword, or without a session for an agent caller; `forbidden` (403) for another agent's view
   */
  searchMessagesForAgent(args: {
    agentSession?: string;
    principal: ChatPrincipal;
    query: string;
    channel?: string;
    from?: number;
    to?: number;
    limit?: number;
  }): ChatSearchHit[] {
    const agentSession = (args.agentSession ?? '').trim();
    const callerSession = (args.principal.agentSession ?? '').trim();
    if (!agentSession && callerSession) throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'agent session is required');
    if (callerSession && callerSession !== agentSession) {
      throw new ChatError(CHAT_ERROR_CODES.FORBIDDEN, 403, 'An agent can only search its own chat history');
    }
    const terms = (args.query ?? '')
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0)
      .slice(0, CHAT_SEARCH_CONSTANTS.MAX_TERMS);
    if (terms.length === 0) throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'query is required');
    const requested = typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : CHAT_SEARCH_CONSTANTS.DEFAULT_LIMIT;
    const limit = Math.min(requested, CHAT_SEARCH_CONSTANTS.MAX_LIMIT);
    const searchOpts = {
      terms,
      ...(args.channel ? { channel: args.channel.trim() } : {}),
      ...(args.from !== undefined && Number.isFinite(args.from) ? { fromMs: args.from } : {}),
      ...(args.to !== undefined && Number.isFinite(args.to) ? { toMs: args.to } : {}),
      limit,
    };
    const rows = agentSession ? this.messages.searchForAgent(agentSession, searchOpts) : this.messages.searchAll(searchOpts);
    return rows.map((r) => {
      const flat = redactOpenLinkTokens(ownerVisibleContent(r.sender_type, r.content)).replace(/\s+/g, ' ').trim();
      return {
        id: r.id,
        time: new Date(r.created_at).toISOString(),
        channelId: r.channel_id,
        channel: r.channel_name,
        channelType: r.channel_type,
        sender: r.sender_id,
        senderType: r.sender_type,
        text: flat.length > CHAT_SEARCH_CONSTANTS.SNIPPET_CHARS ? `${flat.slice(0, CHAT_SEARCH_CONSTANTS.SNIPPET_CHARS)}…` : flat,
        threadId: r.thread_id,
      };
    });
  }

  /**
   * The owner's conversations since a time (Drive mode recall,
   * specs/2026-10-08-drive-mode.md §7): every message in a live channel
   * (oldest first, capped) plus when the owner last spoke in each
   * conversation, all time. Server-internal (one owner per OSS backend).
   *
   * @param args.sinceMs - Window start (epoch ms)
   * @param args.limit - Most messages returned (newest kept)
   * @returns Messages and owner turn marks
   */
  getOwnerFeed(args: { sinceMs: number; limit: number }): {
    messages: ChatTimelineItemDTO[];
    ownerTurns: Array<{ channelId: string; root: string; lastAt: number }>;
  } {
    const rows = this.messages.listOwnerFeedRows(args.sinceMs, args.limit);
    const messages: ChatTimelineItemDTO[] = rows.map((r) => ({
      ...this.toMessageDTO(r, []),
      source: r.source ?? 'crewly-chat',
      direction: r.direction ?? (r.sender_type === 'agent' ? 'out' : r.sender_type === 'system' ? 'internal' : 'in'),
      senderKind: r.sender_kind ?? (r.sender_type === 'user' ? 'owner' : r.sender_type),
      agentSession: r.agent_session,
      extRef: parseExtRef(r.ext_ref),
      channelName: r.channel_name,
      channelType: r.channel_type,
    }));
    return { messages, ownerTurns: this.messages.listOwnerTurnMarks() };
  }

  /**
   * When the owner last wrote in each conversation (per DM channel, per
   * channel thread), all time. Server-internal.
   *
   * @returns One mark per conversation
   */
  getOwnerTurnMarks(): Array<{ channelId: string; root: string; lastAt: number }> {
    return this.messages.listOwnerTurnMarks();
  }

  /** Release the DB handle. Safe to call during graceful shutdown / in tests. */
  close(): void {
    try {
      this.db.close();
    } catch {
      // swallow — nothing to do if already closed
    }
  }

  /**
   * Count every persisted chat message across every channel.
   *
   * Onboarding v3 (B1) — surfaced for the cold-start detector. Defers to
   * `MessageStore.countAll()`. Intentionally bypasses the principal /
   * authorization layer because the caller is the orchestrator bootstrap,
   * which runs without an HTTP-request principal context. The detector
   * only needs an unsigned "is the store empty" answer; no row contents
   * are exposed.
   *
   * @returns Total message count across all channels (0 on a fresh install)
   */
  countAllMessages(): number {
    return this.messages.countAll();
  }

  /**
   * The messages of one room since a time (channel pages: recent threads and
   * the nightly brief). Server-internal, no principal check.
   *
   * @param channelId - The room
   * @param sinceMs - Epoch ms lower bound
   * @param limit - Most rows returned (newest kept)
   * @returns Rows oldest first
   */
  listRoomRows(channelId: string, sinceMs: number, limit: number): ReturnType<MessageStore['listRoomRows']> {
    return this.messages.listRoomRows(channelId, sinceMs, limit);
  }

  /**
   * Rooms in which someone wrote since a time, busiest first (the nightly
   * channel-page pass). Server-internal, no principal check.
   *
   * @param sinceMs - Epoch ms lower bound
   * @param limit - Most rooms returned
   * @returns Room ids with their message counts
   */
  listRoomsActiveSince(sinceMs: number, limit: number): Array<{ channelId: string; messages: number }> {
    return this.messages.listRoomsActiveSince(sinceMs, limit);
  }

  /**
   * Slack channels with stored inbound messages since `sinceMs` (backfill scope).
   *
   * @param sinceMs - Epoch ms lower bound
   * @param limit - Most channels returned
   * @returns Slack channel ids
   */
  listSlackInboundChannels(sinceMs: number, limit: number): string[] {
    return this.messages.listSlackInboundChannels(sinceMs, limit);
  }

  /**
   * Whether a person has said anything since `sinceMs`. Agent and system
   * rows do not count (an agent's own echo must not re-arm the nudge that
   * produced it). Bypasses principal scoping on purpose — this is a global
   * "is there new conversation to reflect on" probe.
   *
   * @param sinceMs - Epoch ms lower bound (exclusive)
   * @returns True when at least one user/agent message is newer
   */
  hasConversationSince(sinceMs: number): boolean {
    return this.messages.countConversationSince(sinceMs) > 0;
  }

  /**
   * Edit a SYSTEM row's content (and optionally merge metadata), then emit
   * `chat_message_updated` so live views can refresh it. Only rows with
   * `senderType === 'system'` can be edited — the owner's and agents' words
   * are never rewritten.
   *
   * @param messageId - Message id
   * @param content - New content
   * @param metadataPatch - Optional shallow metadata patch
   * @returns The updated message, or null when missing or not a system row
   */
  updateSystemMessage(
    messageId: string,
    content: string,
    metadataPatch?: Record<string, unknown>,
  ): ChatMessageDTO | null {
    const existing = this.messages.getById(messageId);
    if (!existing || existing.sender_type !== 'system') return null;
    const updated = this.messages.updateContent(messageId, content);
    if (!updated) return null;
    const row = metadataPatch ? this.messages.updateMetadata(messageId, metadataPatch) ?? updated : updated;
    const dto = this.toMessageDTO(row, []);
    this.emit('chat_message_updated', dto);
    return dto;
  }

  /**
   * Phase 6.0 of unified-chat-message-store spec — replacement for the
   * legacy `ChatService.updateMessageMetadata`. Merges a partial
   * metadata object into the stored row's `metadata` JSON column using
   * SQLite's `json_patch` (atomic, server-side).
   *
   * No principal check — this is a server-internal mutation path used
   * by reconciliation jobs (Slack delivery status updates) and never
   * exposed directly to user HTTP traffic. Phase 6c will retire the
   * legacy method that called this; until then it is the only callable
   * write-through for the existing reconciliation code.
   *
   * @param messageId - Message id to update
   * @param patch - Shallow metadata patch to merge
   * @returns The updated message DTO, or null if no such message exists
   */
  updateMessageMetadata(
    messageId: string,
    patch: Record<string, unknown>,
  ): ChatMessageDTO | null {
    const row = this.messages.updateMetadata(messageId, patch);
    if (!row) return null;
    return this.toMessageDTO(row, []);
  }

  /**
   * Phase 6.0 — replacement for the legacy
   * `ChatService.getMessagesWithPendingSlackDelivery`. Returns the
   * messages still marked `slackDeliveryStatus='pending'` within the
   * caller-supplied lookback window, used by NotifyReconciliationService
   * to retry stuck Slack deliveries.
   *
   * @param maxAgeMs - Lookback window in milliseconds
   * @returns Pending-delivery messages, newest first, capped at MAX_LIMIT
   */
  findMessagesWithPendingSlackDelivery(maxAgeMs: number): ChatMessageDTO[] {
    // Use the service clock (the same one that stamps `created_at`) so the
    // lookback window is measured on the same timeline as the rows.
    const rows = this.messages.findPendingSlackDelivery(maxAgeMs, this.now());
    return rows.map((r) => this.toMessageDTO(r, []));
  }

  /**
   * Phase 6.0 — replacement for the legacy `ChatService.getStatistics`.
   * Aggregate counts used by the boot-time telemetry and the
   * admin/audit dashboards.
   *
   * @returns Active/archived channel counts plus total message count
   */
  getStatistics(): {
    totalChannels: number;
    activeChannels: number;
    archivedChannels: number;
    totalMessages: number;
  } {
    const activeChannels = (this.db
      .prepare(`SELECT COUNT(*) AS n FROM chat_channels WHERE archived_at IS NULL`)
      .get() as { n: number }).n;
    const archivedChannels = (this.db
      .prepare(`SELECT COUNT(*) AS n FROM chat_channels WHERE archived_at IS NOT NULL`)
      .get() as { n: number }).n;
    return {
      totalChannels: activeChannels + archivedChannels,
      activeChannels,
      archivedChannels,
      totalMessages: this.messages.countAll(),
    };
  }

  // -------------------------------------------------------------------------
  // Channel operations
  // -------------------------------------------------------------------------

  /**
   * Create a channel for an agent session (an agent may hold N concurrent
   * channels — the 1:1 binding was dropped, unified-chat-message-store
   * spec Option B). Server always assigns
   * `owner_user_id = principal.userId` — the body's owner fields are ignored.
   *
   * F2b (#333): when `type='channel'` and a `validateTeamMembership` provider
   * is wired into the service, the principal must be authorized for the
   * requested `teamId`. Failures throw `forbidden_team` (403) — distinct
   * from generic `forbidden` so the FE can surface a tenant-specific
   * message.
   *
   * @param args - Channel creation args
   * @returns The created channel as a DTO
   * @throws {ChatError} `validation_error` (400) / `forbidden_team` (403)
   */
  createChannel(args: CreateChannelArgs): ChatChannelDTO {
    const name = (args.name ?? '').trim();
    if (name.length === 0) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'name is required');
    }
    if (name.length > this.config.maxChannelNameChars) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `name exceeds ${this.config.maxChannelNameChars} characters`,
      );
    }

    // Phase A: validate channel type (defaults to 'dm' for backwards compat).
    const channelType: ChatChannelType = args.type ?? 'dm';
    if (!CHAT_CHANNEL_TYPES.includes(channelType)) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `unknown channel type: ${channelType}`,
      );
    }

    // agentSession requirement is type-dependent:
    //   - 'dm'      → required (existing Phase 1 contract).
    //   - 'channel' → not 1:1-bound; server stores '' even if caller passed
    //                 something. Keep this strict so the wire shape matches
    //                 the design and we don't accidentally bind a team
    //                 channel to a single agent.
    const rawAgentSession = (args.agentSession ?? '').trim();
    let agentSession: string;
    if (channelType === 'dm') {
      if (rawAgentSession.length === 0) {
        throw new ChatError(
          CHAT_ERROR_CODES.VALIDATION,
          400,
          "agentSession is required when type='dm'",
        );
      }
      agentSession = rawAgentSession;
    } else {
      // channel: discard any caller-supplied agentSession.
      agentSession = '';
    }

    // Phase A: type='channel' must specify a teamId; type='dm' may
    // optionally carry a targetMemberId. Reject the contradicting cases.
    const teamId = args.teamId?.trim() || undefined;
    const projectId = args.projectId?.trim() || undefined;
    const targetMemberId = args.targetMemberId?.trim() || undefined;

    if (channelType === 'channel' && !teamId) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        "teamId is required when type='channel'",
      );
    }
    if (channelType === 'dm' && teamId) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        "teamId must be omitted when type='dm'",
      );
    }
    if (channelType === 'channel' && targetMemberId) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        "targetMemberId must be omitted when type='channel'",
      );
    }

    // F2b (#333) — outer-ring tenant defense. type='channel' bindings
    // must pass the membership check when one is wired. Pre-checks
    // already confirmed `teamId` is present and non-empty by here.
    if (channelType === 'channel' && teamId && this.validateTeamMembership) {
      const isMember = this.validateTeamMembership(args.principal, teamId);
      if (!isMember) {
        throw new ChatError(
          CHAT_ERROR_CODES.FORBIDDEN_TEAM,
          403,
          'caller is not a member of the requested team',
          { teamId, userId: args.principal.userId },
        );
      }
    }

    const purpose = args.purpose?.trim();
    if (purpose && purpose.length > this.config.maxPurposeChars) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `purpose exceeds ${this.config.maxPurposeChars} characters`,
      );
    }

    const row = this.channels.create({
      agentSession,
      ownerUserId: args.principal.userId,
      name,
      purpose: purpose || null,
      type: channelType,
      teamId: teamId ?? null,
      projectId: projectId ?? null,
      targetMemberId: targetMemberId ?? null,
      nowMs: this.now(),
    });
    return this.toChannelDTO(row);
  }

  /**
   * Phase B-2 (2026-05-17) — create a huddle (ad-hoc multi-agent group
   * channel). Creates a `type='huddle'` channel row with no team
   * binding, then inserts one row per member into
   * `chat_channel_members`. The dispatcher uses that roster to fan out
   * subsequent user messages to every member; agents whose session is
   * in the outgoing message's `mentions[]` get a "must respond"
   * prompt, others get an "optional" one.
   *
   * @param args - name, optional purpose, member roster, owning principal
   * @returns The created huddle channel as a DTO, with `members` populated
   * @throws {ChatError} `validation_error` (400) when name is empty/too long,
   *   purpose too long, or memberSessions is empty / has too many entries.
   */
  createHuddle(args: CreateHuddleArgs): ChatChannelDTO {
    const name = (args.name ?? '').trim();
    if (name.length === 0) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'name is required');
    }
    if (name.length > this.config.maxChannelNameChars) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `name exceeds ${this.config.maxChannelNameChars} characters`,
      );
    }
    const purpose = args.purpose?.trim();
    if (purpose && purpose.length > this.config.maxPurposeChars) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `purpose exceeds ${this.config.maxPurposeChars} characters`,
      );
    }

    const members = this.normalizeHuddleRoster(args.memberSessions ?? []);

    const nowMs = this.now();
    const row = this.channels.create({
      // Huddle isn't 1:1-bound — keep agent_session empty (same convention
      // as type='channel'). No team_id either: huddles are ad-hoc groups,
      // not team-scoped surfaces.
      agentSession: '',
      ownerUserId: args.principal.userId,
      name,
      purpose: purpose || null,
      type: 'huddle',
      teamId: null,
      projectId: null,
      targetMemberId: null,
      nowMs,
    });

    // Insert membership rows. INSERT OR IGNORE is defensive against the
    // dedupe above getting bypassed (e.g., when callers reuse this
    // method via the relay adapter with raw input).
    const memberStmt = this.db.prepare(
      `INSERT OR IGNORE INTO chat_channel_members
         (channel_id, member_session, joined_at)
       VALUES (?, ?, ?)`,
    );
    const insertMany = this.db.transaction((rows: string[]) => {
      for (const s of rows) memberStmt.run(row.id, s, nowMs);
    });
    insertMany(members);

    return this.toChannelDTO(row);
  }

  /**
   * Dedupe + trim a huddle roster and enforce its bounds. Agent existence
   * is not checked here — the dispatcher validates sessions at fan-out.
   *
   * @param raw - Session names as supplied by the caller
   * @returns The cleaned roster, in input order
   * @throws {ChatError} `validation_error` (400) when the roster is empty or
   *   over {@link MAX_HUDDLE_MEMBERS}
   */
  private normalizeHuddleRoster(raw: readonly (string | null | undefined)[]): string[] {
    const seen = new Set<string>();
    const members: string[] = [];
    for (const r of raw) {
      const s = (r ?? '').trim();
      if (!s) continue;
      if (seen.has(s)) continue;
      seen.add(s);
      members.push(s);
    }
    if (members.length === 0) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        'memberSessions must include at least one agent session',
      );
    }
    if (members.length > MAX_HUDDLE_MEMBERS) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `huddle exceeds the ${MAX_HUDDLE_MEMBERS}-member cap`,
      );
    }
    return members;
  }

  /**
   * Replace the roster of a group chat the owner holds (#1400 private
   * channels): invite or remove agents after the fact. Crewly channels are
   * edited through `/api/channels` (their Slack bots follow) and refused here.
   *
   * @param channelId - The huddle
   * @param memberSessions - The complete desired roster
   * @param principal - The owner
   * @returns The channel with its new `members`
   * @throws {ChatError} `channel_not_found` (404) when unknown or not owned;
   *   `validation_error` (400) for a non-huddle, a Crewly channel, an empty
   *   roster or one over the member cap
   */
  setHuddleRoster(
    channelId: string,
    memberSessions: readonly string[],
    principal: ChatPrincipal,
  ): ChatChannelDTO {
    const row = this.requireOwnedChannel(channelId, principal);
    if (row.type !== 'huddle') {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'only a group chat has an explicit roster');
    }
    this.requireNotCrewlyChannel(row);
    const members = this.normalizeHuddleRoster(memberSessions);
    this.setHuddleMembers(row.id, members);
    return this.toChannelDTO(row);
  }

  /** Internal: refuse owner edits on a Crewly channel, which `/api/channels` owns. */
  private requireNotCrewlyChannel(row: ChatChannelRow): void {
    if (row.type === 'huddle' && this.sharedChannel?.(row.id)) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        brandText('this is a Crewly channel; rename it or change its members through /api/channels'),
      );
    }
  }

  /**
   * Phase B-2 — list the members of a huddle channel. Returns an empty
   * array (not an error) for non-huddle channels so consumers can call
   * this unconditionally during channel rendering.
   *
   * @param channelId - The channel to enumerate
   * @param principal - The caller; used to verify ownership
   * @returns Array of `{ sessionName, joinedAt }` rows
   * @throws {ChatError} `not_found` (404) when the channel doesn't exist or
   *   isn't owned by `principal`.
   */
  listHuddleMembers(channelId: string, principal: ChatPrincipal): ChatHuddleMember[] {
    const row = this.requireOwnedChannel(channelId, principal);
    if (row.type !== 'huddle') return [];
    return this.queryHuddleMembers(channelId);
  }

  /**
   * Phase B-2 — dispatcher-facing roster lookup. Returns the session
   * names of every member in a huddle, in `joined_at ASC` order.
   * Unlike {@link listHuddleMembers} this is NOT principal-scoped:
   * the dispatcher runs server-side and already holds the channel
   * (it just persisted a message into it). Returns an empty array for
   * non-huddle channels or unknown ids so the dispatcher's
   * `members.length === 0` skip path stays clean.
   *
   * @param channelId - The huddle channel id
   * @returns Array of agent session names
   */
  /**
   * Whether two agents are both on the roster of an open (not archived)
   * channel. Used to let one agent wake another it works with in a room.
   *
   * @param a - One agent session
   * @param b - The other agent session
   * @returns True when an open channel lists both
   */
  sessionsShareOpenChannel(a: string, b: string): boolean {
    if (!a || !b || a === b) return false;
    const row = this.db
      .prepare(
        `SELECT 1
           FROM chat_channel_members m1
           JOIN chat_channel_members m2 ON m2.channel_id = m1.channel_id
           JOIN chat_channels c ON c.id = m1.channel_id
          WHERE m1.member_session = ? AND m2.member_session = ? AND c.archived_at IS NULL
          LIMIT 1`,
      )
      .get(a, b);
    return row !== undefined;
  }

  queryHuddleMembersForDispatch(channelId: string): string[] {
    return this.queryHuddleMembers(channelId).map((m) => m.sessionName);
  }

  /**
   * Agents already engaged in a thread (posted in it or @-mentioned in it),
   * so a human's follow-up in the thread reaches them without another @.
   *
   * @param channelId - The channel id
   * @param threadId - The thread root message id
   * @returns Session names, first-seen order
   */
  queryThreadParticipantsForDispatch(channelId: string, threadId: string): string[] {
    return this.messages.threadParticipants(channelId, threadId);
  }

  /**
   * What was said before, for the prompt an agent is about to receive.
   *
   * Excludes the newest message: that is the one being dispatched, and the
   * prompt shows it in full directly below. Repeating it as context reads as
   * if the agent were being asked about it twice.
   *
   * @param channelId - The channel id
   * @param threadId - Thread root to scope to, or undefined for the channel
   * @param limit - Maximum messages to gather before the newest is dropped
   * @returns Turns oldest first
   */
  queryRecentTurnsForDispatch(
    channelId: string,
    threadId: string | undefined,
    limit: number,
  ): Array<{ senderId: string; content: string; createdAt: string; inThread: boolean }> {
    const rows = this.messages.recentTurns(channelId, threadId, limit + 1);
    return rows.slice(0, Math.max(0, rows.length - 1)).map((r) => ({
      senderId: r.senderId,
      content: r.content,
      createdAt: new Date(r.createdAt).toISOString(),
      inThread: Boolean(r.threadId),
    }));
  }

  /**
   * The agent that spoke last in a thread — the one a bare follow-up is
   * addressed to.
   *
   * @param channelId - The channel id
   * @param threadId - The thread root message id
   * @returns The session name, or null when no agent has posted in it
   */
  queryLastThreadSpeakerForDispatch(channelId: string, threadId: string): string | null {
    return this.messages.lastThreadSpeaker(channelId, threadId);
  }

  /**
   * Replace a huddle's roster with exactly `memberSessions` (insert the
   * missing ones, delete the rest). Used by Slack team channels to keep
   * the huddle in step with the Crewly team's members. No-op on non-huddle
   * channels.
   *
   * @param channelId - The huddle channel id
   * @param memberSessions - The complete desired roster (deduped here)
   * @returns Sessions added and removed, for logging
   */
  setHuddleMembers(
    channelId: string,
    memberSessions: string[],
  ): { added: string[]; removed: string[] } {
    const row = this.channels.getById(channelId);
    if (!row || row.type !== 'huddle') return { added: [], removed: [] };
    const wanted = new Set(memberSessions.map((s) => s.trim()).filter(Boolean));
    const current = new Set(this.queryHuddleMembers(channelId).map((m) => m.sessionName));
    const added = [...wanted].filter((s) => !current.has(s));
    const removed = [...current].filter((s) => !wanted.has(s));
    const nowMs = this.now();
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO chat_channel_members (channel_id, member_session, joined_at)
       VALUES (?, ?, ?)`,
    );
    const del = this.db.prepare(
      `DELETE FROM chat_channel_members WHERE channel_id = ? AND member_session = ?`,
    );
    const apply = this.db.transaction(() => {
      for (const s of added) insert.run(channelId, s, nowMs);
      for (const s of removed) del.run(channelId, s);
    });
    apply();
    return { added, removed };
  }

  /**
   * Server-internal channel lookup with no principal check — for bridges
   * (Slack team channels) that hold a channel id they created themselves.
   * Archived channels are returned too; the caller decides.
   *
   * @param channelId - The channel id
   * @returns The DTO, or null when the id is unknown
   */
  getChannelForBridge(channelId: string): ChatChannelDTO | null {
    const row = this.channels.getById(channelId);
    return row ? this.toChannelDTO(row) : null;
  }

  /**
   * A room by its name (`#necina` or `necina`), server-internal, no
   * principal check — for the channel-notes API, which agents call by name.
   *
   * @param name - Room name
   * @returns The DTO, or null when no live room has that name
   */
  findRoomByNameForBridge(name: string): ChatChannelDTO | null {
    const row = this.channels.findRoomByName(name);
    return row ? this.toChannelDTO(row) : null;
  }

  /**
   * Rename a channel server-side (no principal) — keeps a Crewly channel's
   * huddle in step with its Slack name. No-op for an unknown id or a blank name.
   *
   * @param channelId - The channel id
   * @param name - The new name, as shown in the chat list
   * @returns True when the row exists and was renamed
   */
  renameChannelForBridge(channelId: string, name: string): boolean {
    const trimmed = (name ?? '').trim().slice(0, this.config.maxChannelNameChars);
    if (!trimmed) return false;
    return this.channels.rename(channelId, trimmed);
  }

  /**
   * Archive a channel server-side (no principal). Idempotent.
   *
   * @param channelId - The channel id
   * @returns True when a row was archived by this call
   */
  archiveChannelForBridge(channelId: string): boolean {
    const row = this.channels.getById(channelId);
    if (!row || row.archived_at) return false;
    return this.channels.archive(channelId, this.now());
  }

  /**
   * Resolve the chat-v2 root message for a Slack thread. See
   * {@link MessageStore.findThreadRootBySlackTs}.
   *
   * @param channelId - The huddle channel id
   * @param slackThreadTs - Slack `thread_ts`
   * @returns The root message DTO, or null
   */
  findSlackThreadRoot(channelId: string, slackThreadTs: string): ChatMessageDTO | null {
    const row = this.messages.findThreadRootBySlackTs(channelId, slackThreadTs);
    return row ? this.toMessageDTO(row, []) : null;
  }

  /**
   * Whether this machine recorded a Slack message (any chat channel). See
   * {@link MessageStore.hasSlackMessage}. Server-side readers only.
   *
   * @param slackChannelId - Slack channel id
   * @param slackTs - The message's own ts
   * @returns True when recorded
   */
  hasSlackMessageForBridge(slackChannelId: string, slackTs: string): boolean {
    return this.messages.hasSlackMessage(slackChannelId, slackTs);
  }

  /**
   * The latest Slack-origin thread root in a channel. See
   * {@link MessageStore.findLatestSlackRoot}.
   *
   * @param channelId - The huddle channel id
   * @returns The root message DTO, or null
   */
  findLatestSlackRoot(channelId: string): ChatMessageDTO | null {
    const row = this.messages.findLatestSlackRoot(channelId);
    return row ? this.toMessageDTO(row, []) : null;
  }

  /**
   * The newest user message in a channel that @-mentioned an agent since a
   * given time, server-side (no principal). See
   * {@link MessageStore.findLatestUserMessageMentioning}.
   *
   * @param channelId - The channel id
   * @param agentSession - The agent's session name
   * @param sinceMs - Oldest creation time (epoch ms) to consider
   * @returns The message DTO, or null
   */
  findLatestUserMessageMentioning(channelId: string, agentSession: string, sinceMs: number): ChatMessageDTO | null {
    const row = this.messages.findLatestUserMessageMentioning(channelId, agentSession, sinceMs);
    return row ? this.toMessageDTO(row, []) : null;
  }

  /**
   * Bridge lookup: every message of a thread (root + replies), oldest
   * first, without an auth check (server-side readers only).
   *
   * @param channelId - The channel id
   * @param rootId - The thread root message id
   * @returns Messages
   */
  listThreadForBridge(channelId: string, rootId: string): ChatMessageDTO[] {
    return this.messages.listThread(channelId, rootId).map((r) => this.toMessageDTO(r, []));
  }

  /**
   * Whether an agent already answered in a conversation itself: it posted
   * there (with a reply skill or tool) after the last message anyone else
   * wrote. The closing text of its turn is then a note to itself, not an
   * answer that still has to be delivered.
   *
   * @param channelId - The conversation
   * @param agentSession - The agent
   * @returns True when its own post is the newest thing said by a person or an agent
   */
  agentHasAnswered(channelId: string, agentSession: string): boolean {
    const row = this.db
      .prepare(
        `SELECT
           MAX(CASE WHEN sender_id = @agent AND COALESCE(metadata, '') NOT LIKE '%"source":"in-process-runtime"%' THEN seq END) AS own,
           MAX(CASE WHEN sender_id <> @agent AND sender_type IN ('user', 'agent') THEN seq END) AS other
         FROM chat_messages WHERE channel_id = @channel`,
      )
      .get({ agent: agentSession, channel: channelId }) as { own: number | null; other: number | null } | undefined;
    return row?.own != null && row.own > (row.other ?? -1);
  }

  /**
   * What a message says about its files, for opening one from the portal:
   * the text (with `[Slack File: …]` markers), the metadata (an agent's
   * shared files) and the uploaded attachments with their local paths.
   *
   * @param messageId - The message id
   * @returns The sources, or null when there is no such message
   */
  getMessageFileSources(messageId: string): {
    content: string;
    metadata: Record<string, unknown> | null;
    attachments: Array<{ name: string | null; mimeType: string; path: string }>;
  } | null {
    const row = this.messages.getById(messageId);
    if (!row) return null;
    let metadata: Record<string, unknown> | null = null;
    try {
      const parsed = row.metadata ? (JSON.parse(row.metadata) as unknown) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch {
      metadata = null;
    }
    const attachments = (
      this.db
        .prepare('SELECT mime_type, local_path, original_name FROM chat_attachments WHERE message_id = ?')
        .all(messageId) as Array<{ mime_type: string; local_path: string; original_name: string | null }>
    ).map((a) => ({ name: a.original_name, mimeType: a.mime_type, path: a.local_path }));
    return { content: row.content, metadata, attachments };
  }

  /**
   * Read a single message by id, server-side (no principal). Used by the
   * outbound Slack mirror to recover a reply's thread root metadata.
   *
   * @param messageId - The message id
   * @returns The DTO, or null
   */
  getMessageForBridge(messageId: string): ChatMessageDTO | null {
    const row = this.messages.getById(messageId);
    return row ? this.toMessageDTO(row, []) : null;
  }

  /**
   * Internal: a Crewly channel (see {@link setSharedChannelResolver}) opened
   * by the owner — a principal acting as no agent.
   */
  private isSharedWithOwner(row: ChatChannelRow, principal: ChatPrincipal): boolean {
    return !principal.agentSession && row.type === 'huddle' && !!this.sharedChannel?.(row.id);
  }

  /** Internal: is `sessionName` on the huddle's roster? */
  private isHuddleMember(channelId: string, sessionName: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM chat_channel_members WHERE channel_id = ? AND member_session = ? LIMIT 1`,
      )
      .get(channelId, sessionName);
    return row !== undefined;
  }

  /** Internal: read members straight from the DB (no ownership check). */
  private queryHuddleMembers(channelId: string): ChatHuddleMember[] {
    const rows = this.db
      .prepare(
        `SELECT member_session AS sessionName, joined_at AS joinedAt
           FROM chat_channel_members
          WHERE channel_id = ?
          ORDER BY joined_at ASC`,
      )
      .all(channelId) as Array<{ sessionName: string; joinedAt: number }>;
    return rows.map((r) => ({ sessionName: r.sessionName, joinedAt: r.joinedAt }));
  }

  /**
   * Idempotent DM channel lookup-or-create for the /agents page.
   *
   * Returns the most-recent active DM channel owned by `principal.userId`
   * and bound to `agentSession`; creates a new one when none exists. The
   * caller is the human owner (auth principal), unlike
   * {@link ensureChannelForLegacyConversation} which runs as `'system'`
   * for server-internal bridge paths.
   *
   * Used by `POST /api/chat/channels/dm/ensure` so the /agents page can
   * map "user clicked an agent in the directory" → "send/receive messages
   * on this channel" without leaking duplicate DMs every time the page
   * is reloaded.
   *
   * @param args - Lookup-or-create args
   * @returns The channel DTO plus a `created` flag (true when a new row
   *   was inserted; false when an existing row was reused).
   * @throws {ChatError} `validation_error` (400) on empty `agentSession`
   *   or oversize `name` / `purpose`.
   */
  ensureDmChannel(args: {
    agentSession: string;
    name?: string;
    purpose?: string;
    principal: ChatPrincipal;
  }): { channel: ChatChannelDTO; created: boolean } {
    const agentSession = (args.agentSession ?? '').trim();
    if (agentSession.length === 0) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        'agentSession is required',
      );
    }
    const existing = this.channels.findActiveDmByOwnerAndAgent(
      args.principal.userId,
      agentSession,
    );
    if (existing) {
      return { channel: this.toChannelDTO(existing), created: false };
    }
    // Fall through to createChannel so the full validation + tenant
    // checks (purpose length, name length, etc.) run consistently with
    // the public POST /channels endpoint.
    const channel = this.createChannel({
      agentSession,
      name: (args.name ?? agentSession).trim(),
      purpose: args.purpose,
      principal: args.principal,
      type: 'dm',
    });
    return { channel, created: true };
  }

  /**
   * Find-or-create the canonical `type='channel'` channel for a team.
   *
   * Backs the consolidated team-chat surface: opening a team's workspace
   * deep-link must always land on a real channel, but nothing else
   * auto-creates one. This is idempotent — if the team already has any
   * active channel it is returned untouched; otherwise a single default
   * channel (e.g. `#general`) is created. The same tenant/validation rules
   * as the public {@link createChannel} apply (the caller must pass team
   * membership when a `validateTeamMembership` check is wired).
   *
   * @param args - Ensure args
   * @param args.teamId - The team to ensure a channel for (required)
   * @param args.name - Display name for a freshly created channel; defaults to `#general`
   * @param args.purpose - Optional channel purpose
   * @param args.principal - The authenticated caller
   * @returns The existing or freshly created channel, with `created` flag
   * @throws {ChatError} `validation_error` (400) when `teamId` is blank
   * @throws {ChatError} `forbidden_team` (403) when the caller fails the membership check
   */
  ensureTeamChannel(args: {
    teamId: string;
    name?: string;
    purpose?: string;
    principal: ChatPrincipal;
  }): { channel: ChatChannelDTO; created: boolean } {
    const teamId = (args.teamId ?? '').trim();
    if (teamId.length === 0) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        'teamId is required',
      );
    }
    const existing = this.channels.findActiveChannelByTeam(teamId);
    if (existing) {
      return { channel: this.toChannelDTO(existing), created: false };
    }
    const channel = this.createChannel({
      name: (args.name ?? '#general').trim(),
      purpose: args.purpose,
      principal: args.principal,
      type: 'channel',
      teamId,
    });
    return { channel, created: true };
  }

  /**
   * Server-internal idempotent helper used by migration / bridge code to
   * map a legacy conversationId (e.g. `slack-D0AC7-1234`, `web-conv-abc`)
   * onto a chat-v2 channel row with the conversationId as the primary key.
   *
   * Unlike {@link createChannel}, this method:
   *   - Returns the existing channel when one already lives at the given
   *     id — idempotent for runtimes that call it before every recordTurn.
   *   - Accepts a synthetic owner (`'system'`) for paths where no human
   *     principal is on the call stack (PTY finish hooks, Slack inbound
   *     bridge, in-process runtime auto-route).
   *   - Sets `type='dm'` so the channel matches the conversation-per-thread
   *     legacy model the user approved (spec Option B).
   *
   * The `agent_already_bound` failure mode that existed in chat-v2 Phase A
   * does not apply — the `uq_channel_agent_dm_active` index was dropped
   * per the unified-chat-message-store spec exactly so this helper can
   * lazy-create N concurrent DM channels for a single agent.
   *
   * @param args - Legacy bridge args
   * @returns The existing or freshly created channel DTO
   * @throws {ChatError} `validation_error` on missing id / agentSession
   *
   * @example
   * ```typescript
   * // Called from `routeInProcessResponseToChat` before `recordTurn`:
   * const channel = chatV2.ensureChannelForLegacyConversation({
   *   conversationId: 'slack-D0AC7-1700000000.000111',
   *   agentSession: 'crewly-orc',
   * });
   * chatV2.recordTurn({ channelId: channel.id, ... });
   * ```
   */
  ensureChannelForLegacyConversation(args: {
    conversationId: string;
    agentSession: string;
    /** Display name; defaults to the conversationId. */
    name?: string;
    /** Owner id; defaults to `'system'` for server-internal callers. */
    ownerUserId?: string;
  }): ChatChannelDTO {
    const conversationId = (args.conversationId ?? '').trim();
    if (conversationId.length === 0) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'conversationId is required');
    }
    const agentSession = (args.agentSession ?? '').trim();
    if (agentSession.length === 0) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'agentSession is required');
    }

    const existing = this.channels.getById(conversationId);
    if (existing) {
      return this.toChannelDTO(existing);
    }

    const name = (args.name ?? conversationId).trim();
    const ownerUserId = (args.ownerUserId ?? 'system').trim();

    const row = this.channels.create({
      id: conversationId,
      agentSession,
      ownerUserId,
      name,
      purpose: null,
      type: 'dm',
      teamId: null,
      projectId: null,
      targetMemberId: null,
      nowMs: this.now(),
    });
    return this.toChannelDTO(row);
  }

  /**
   * Phase 5 of unified-chat-message-store spec — idempotent import of one
   * legacy conversation file (`~/.crewly/chat/<conversationId>.json`)
   * into the chat-v2 SQLite store. Each legacy message becomes one
   * `chat_messages` row keyed by a deterministic `clientMessageId` so
   * re-running the import is safe — the underlying `MessageStore`
   * dedups on `(channel_id, clientMessageId)`.
   *
   * Designed as a service method (not a free function) so the CLI
   * migration script can call it per file and so callers can unit-test
   * the mapping in isolation.
   *
   * The mapping:
   *   - `conversation.id` → `chat_channels.id` (via
   *     {@link ensureChannelForLegacyConversation}). `agentSession`
   *     defaults to `'crewly-orc'` because every legacy conversation was
   *     a DM between the user and the orchestrator.
   *   - `messages[].from.type === 'user'` → `senderType: 'user'`
   *   - `messages[].from.type === 'orchestrator'` (or 'agent') →
   *     `senderType: 'agent'`, `senderId: 'crewly-orc'`
   *   - Anything else → `senderType: 'system'`, `senderId: 'system'`
   *   - `messages[].id` → `clientMessageId = 'legacy-' + msg.id` for
   *     stable idempotency across re-runs.
   *   - `messages[].metadata.source` (legacy slack/web) → carried
   *     through; `recordTurn`'s required outer `metadata.source` is set
   *     to `'system'` to identify the migration as the writer.
   *
   * @param input - Parsed legacy JSON (the entire file body)
   * @returns Per-message outcome (imported vs deduped) + the channel id
   *
   * @example
   * ```typescript
   * const json = JSON.parse(await readFile(filePath, 'utf-8'));
   * const result = chatV2.importLegacyConversation(json);
   * console.log(`Imported ${result.imported} new, ${result.deduped} dedup`);
   * ```
   */
  importLegacyConversation(input: {
    conversation: { id: string };
    messages: Array<{
      id: string;
      from: { type: string; name?: string };
      content: string;
      contentType?: string;
      timestamp?: string;
      metadata?: Record<string, unknown>;
    }>;
  }): { channelId: string; imported: number; deduped: number; skipped: number } {
    if (!input?.conversation?.id) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        'legacy conversation.id is required',
      );
    }
    if (!Array.isArray(input.messages)) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        'legacy messages must be an array',
      );
    }

    const channel = this.ensureChannelForLegacyConversation({
      conversationId: input.conversation.id,
      agentSession: 'crewly-orc',
      name: input.conversation.id,
    });

    let imported = 0;
    let deduped = 0;
    let skipped = 0;
    const skippedReasons: Array<{ index: number; reason: string; id?: unknown }> = [];
    for (let i = 0; i < input.messages.length; i++) {
      const msg = input.messages[i];
      if (!msg?.id) {
        skipped++;
        skippedReasons.push({ index: i, reason: 'missing-id', id: msg?.id });
        continue;
      }
      if (typeof msg.content !== 'string' || msg.content.length === 0) {
        skipped++;
        skippedReasons.push({ index: i, reason: 'empty-content', id: msg.id });
        continue;
      }

      const fromType = (msg.from?.type ?? '').toLowerCase();
      let senderType: ChatSenderType;
      let senderId: string;
      if (fromType === 'user') {
        senderType = 'user';
        senderId =
          (typeof msg.metadata?.userId === 'string' && msg.metadata.userId) ||
          msg.from?.name ||
          'legacy-user';
      } else if (fromType === 'agent' || fromType === 'orchestrator') {
        senderType = 'agent';
        senderId = 'crewly-orc';
      } else {
        senderType = 'system';
        senderId = 'system';
      }

      const result = this.recordTurn({
        channelId: channel.id,
        senderType,
        senderId,
        content: msg.content,
        clientMessageId: `legacy-${msg.id}`,
        metadata: {
          source: 'system',
          // Carry through legacy metadata for forensic completeness —
          // future audits can still see "this row was originally a slack
          // inbound" via metadata.legacySource etc.
          legacySource: typeof msg.metadata?.source === 'string' ? msg.metadata.source : undefined,
          legacyMessageId: msg.id,
          legacyTimestamp: msg.timestamp,
        },
      });
      if (result.deduped) {
        deduped++;
      } else {
        imported++;
      }
    }

    if (skipped > 0) {
      // Surface malformed legacy rows so the migration operator can
      // decide whether to repair the source JSON before re-running, or
      // accept that some history is unrecoverable. Without this log the
      // earlier silent-skip behavior turned data-loss into a counter
      // mismatch that nobody noticed. ChatV2Service has no injected
      // logger; the migration runs as a CLI script so console output
      // is the right sink.
      // eslint-disable-next-line no-console
      console.warn(
        `[chat-v2] importLegacyConversation: skipped ${skipped}/${input.messages.length} malformed row(s) in ${input.conversation.id}`,
        {
          channelId: channel.id,
          skipped,
          totalRows: input.messages.length,
          reasons: skippedReasons.slice(0, 10),
          truncated: skippedReasons.length > 10,
        },
      );
    }

    return { channelId: channel.id, imported, deduped, skipped };
  }

  /**
   * List channels owned by the caller.
   *
   * Phase C: extended with optional `type` + `teamId` filters so the
   * channel-rail can request a focused slice (e.g. "channels in this
   * workspace only") without paging the full owner-scoped list. An
   * unknown `type` value is rejected as `validation_error`. Blank
   * `teamId` is normalized to "no filter" so callers don't need to
   * sanitize empty query strings.
   *
   * @param args - List args (principal + optional filters)
   * @returns DTO-mapped channels
   * @throws {ChatError} `validation_error` (400) when `type` is set
   *   to a value outside {@link CHAT_CHANNEL_TYPES}.
   */
  listChannels(args: ListChannelsArgs): ChatChannelDTO[] {
    if (args.type !== undefined && !CHAT_CHANNEL_TYPES.includes(args.type)) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `unknown channel type: ${args.type}`,
      );
    }
    // Treat blank teamId the same as omitted — saves the channel-rail FE
    // from having to strip empty query strings before issuing the GET.
    const teamIdFilter =
      args.teamId !== undefined && args.teamId.trim().length > 0
        ? args.teamId
        : undefined;

    const rows = this.channels.listByOwner(args.principal.userId, {
      includeArchived: args.includeArchived,
      limit: args.limit,
      type: args.type,
      teamId: teamIdFilter,
    });

    // Surface bridged (Slack) threads alongside the user's own channels on
    // the unfiltered list. They are owned by `'system'`, so listByOwner
    // never returns them; merge + dedupe by id (the user's own row wins).
    const includeBridged =
      (args.includeBridged ?? true) && args.type === undefined && teamIdFilter === undefined;
    if (includeBridged) {
      const seen = new Set(rows.map((r) => r.id));
      const bridged = this.channels
        .listBridged({ includeArchived: args.includeArchived, limit: args.limit })
        .filter((r) => !seen.has(r.id));
      return [...rows, ...bridged].map((r) => this.toChannelDTO(r));
    }
    return rows.map((r) => this.toChannelDTO(r));
  }

  /**
   * Look up a single channel the caller owns.
   *
   * @param channelId - Channel id
   * @param principal - Auth principal
   * @returns DTO shape
   * @throws {ChatError} `channel_not_found` (404) if the caller doesn't own it
   */
  getChannel(channelId: string, principal: ChatPrincipal): ChatChannelDTO {
    const shared = this.channels.getById(channelId);
    if (shared && this.isSharedWithOwner(shared, principal)) return this.toChannelDTO(shared);
    const row = this.requireOwnedChannel(channelId, principal);
    return this.toChannelDTO(row);
  }

  /**
   * Archive a channel. Returns true if a row was modified.
   *
   * @param channelId - Channel id
   * @param principal - Auth principal
   * @returns True if newly archived, false if already archived
   * @throws {ChatError} `channel_not_found` (404)
   */
  archiveChannel(channelId: string, principal: ChatPrincipal): boolean {
    this.requireOwnedChannel(channelId, principal);
    return this.channels.archive(channelId, this.now());
  }

  /**
   * Phase 6.0b — clear the `archived_at` flag on a channel. Inverse of
   * {@link archiveChannel}; required to retire the legacy
   * `unarchiveConversation` route.
   *
   * @param channelId - The channel to unarchive
   * @param principal - Auth principal (must own the channel)
   * @returns True if newly unarchived, false if already active
   * @throws {ChatError} `channel_not_found` (404)
   */
  unarchiveChannel(channelId: string, principal: ChatPrincipal): boolean {
    this.requireOwnedChannel(channelId, principal);
    return this.channels.unarchive(channelId);
  }

  /**
   * Phase 6.0b — rename a channel. Replaces the legacy
   * `updateConversationTitle` route. Server validates the same name
   * constraints as `createChannel`. Exposed as `PATCH /channels/:id` and the
   * `renameChannel` relay RPC for group chats (#1400 private channels).
   *
   * @param channelId - The channel to rename
   * @param name - New name (trimmed, ≤ maxChannelNameChars)
   * @param principal - Auth principal (must own the channel)
   * @returns The renamed channel DTO
   * @throws {ChatError} `validation_error` (400) on empty / oversize name,
   *                    `channel_not_found` (404)
   */
  renameChannel(channelId: string, name: string, principal: ChatPrincipal): ChatChannelDTO {
    const trimmed = (name ?? '').trim();
    if (trimmed.length === 0) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'name is required');
    }
    if (trimmed.length > this.config.maxChannelNameChars) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `name exceeds ${this.config.maxChannelNameChars} characters`,
      );
    }
    const row = this.requireOwnedChannel(channelId, principal);
    // #1400 private channels: a Crewly channel is renamed through /api/channels
    // so its Slack channel follows.
    this.requireNotCrewlyChannel(row);
    this.channels.rename(channelId, trimmed);
    return this.toChannelDTO({ ...row, name: trimmed });
  }

  /**
   * Phase 6.0b — hard-delete a channel and all its messages. Distinct
   * from {@link archiveChannel} (soft delete). Replaces the legacy
   * `deleteConversation` route. Uses SQLite FK cascade so the row
   * deletion atomically removes child messages.
   *
   * @param channelId - The channel to delete
   * @param principal - Auth principal (must own the channel)
   * @returns True if removed, false if the channel didn't exist
   * @throws {ChatError} `channel_not_found` (404)
   */
  deleteChannel(channelId: string, principal: ChatPrincipal): boolean {
    this.requireOwnedChannel(channelId, principal);
    return this.channels.hardDelete(channelId);
  }

  /**
   * Phase 6.0b — delete all messages in a channel while keeping the
   * channel row. Replaces the legacy `clearConversation` route. Useful
   * when the user wants a "fresh start" without losing the channel
   * itself (and its bookkeeping like `agent_session` binding).
   *
   * @param channelId - The channel to clear
   * @param principal - Auth principal (must own the channel)
   * @returns Number of messages deleted
   * @throws {ChatError} `channel_not_found` (404)
   */
  clearChannel(channelId: string, principal: ChatPrincipal): number {
    this.requireOwnedChannel(channelId, principal);
    return this.messages.deleteAllByChannel(channelId);
  }

  /**
   * Phase 6.0b — count messages in a single channel. Replaces the
   * legacy `getMessageCount` filtered to one conversation.
   *
   * @param channelId - The channel to count
   * @param principal - Auth principal (must own the channel)
   * @returns Message count (0 for empty channels)
   * @throws {ChatError} `channel_not_found` (404)
   */
  countChannelMessages(channelId: string, principal: ChatPrincipal): number {
    this.requireOwnedChannel(channelId, principal);
    return this.messages.count(channelId);
  }

  /**
   * Returns the text of recent OWNER-authored messages (`sender_type='user'`)
   * across ALL channels, newest first, created at or after `sinceMs`.
   *
   * Purpose: the Commitment Approval Guard (2026-06-02 autonomy incident) needs
   * an UNFAKEABLE signal of owner approval — the orchestrator can fabricate a
   * WorkItem title claiming "owner approved", but it cannot fabricate the
   * owner's actual chat history. This is a deliberate cross-channel read (no
   * per-channel authorization) used only server-side by the guard; it returns
   * message TEXT only, never agent/system messages.
   *
   * Channel-agnostic on purpose (#730): every surface that carries the owner's
   * words to the orchestrator — Chat UI, Slack DM / thread / team channel,
   * WhatsApp, Telegram, Google Chat, portal/mobile relay — records a `user`
   * row, so an approval given on any of them counts. What it filters on is
   * AUTHORSHIP, from the row's source metadata: a `user` row an agent wrote
   * (a colleague's Slack post, an agent-session API write, an agent-reply
   * source tag — see {@link OWNER_EVIDENCE_METADATA}) is excluded, as is a
   * row whose metadata cannot be parsed. Filtering happens in SQL so agent
   * chatter cannot push the owner's approval past `limit`.
   *
   * @param sinceMs - Unix epoch ms; only messages created at/after this are returned.
   * @param limit - Max messages to return (default 100, capped at 500).
   * @param options.includeUnverified - Also return rows without the verified-owner
   *   mark. For things like picking a reply language, never for approvals.
   * @returns Owner message contents, newest first.
   */
  getRecentOwnerMessageContents(sinceMs: number, limit = 100, options: { includeUnverified?: boolean } = {}): string[] {
    // Approval checks take only rows whose channel proved the sender. Reading
    // unverified rows has to be asked for, and is never for an approval.
    const verified = options.includeUnverified
      ? ''
      : `AND json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.${OWNER_EVIDENCE_METADATA.OWNER_VERIFIED}') = 1`;
    const capped = Math.min(Math.max(1, Math.floor(limit)), 500);
    const replySources = OWNER_EVIDENCE_METADATA.AGENT_REPLY_SOURCES;
    const replySourcePlaceholders = replySources.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT content FROM chat_messages
         WHERE sender_type = 'user' AND created_at >= ?
           AND (
             metadata IS NULL
             OR (
               json_valid(metadata)
               AND json_extract(metadata, '$.${OWNER_EVIDENCE_METADATA.AUTHOR_AGENT_SESSION}') IS NULL
               AND json_extract(metadata, '$.${OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION}') IS NULL
               AND COALESCE(json_extract(metadata, '$.source'), '') NOT IN (${replySourcePlaceholders})
             )
           )
           ${verified}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(sinceMs, ...replySources, capped) as Array<{ content: string }>;
    return rows.map((r) => r.content);
  }

  /**
   * When the owner wrote, as epoch ms, newest first. Same owner filter as
   * {@link getRecentOwnerMessageContents} (agents quoting the owner or posting
   * through the reply tool are not the owner), but reads only the time, never
   * the text: for the owner active-minutes estimate (#1387).
   *
   * With `bucketMs`, returns one time per bucket the owner wrote in (the
   * bucket's start), so a busy fortnight is a few thousand rows, never cut off.
   *
   * @param sinceMs - Only messages created at/after this
   * @param limit - Max times returned (default 100, capped at 100000)
   * @param bucketMs - Optional bucket size: one time per bucket the owner wrote in
   * @returns Message times (or bucket starts), newest first
   */
  getOwnerMessageTimes(sinceMs: number, limit = 100, bucketMs?: number): number[] {
    const capped = Math.min(Math.max(1, Math.floor(limit)), 100_000);
    const bucket = bucketMs && bucketMs > 0 ? Math.floor(bucketMs) : 0;
    const replySources = OWNER_EVIDENCE_METADATA.AGENT_REPLY_SOURCES;
    const replySourcePlaceholders = replySources.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT ${bucket ? 'DISTINCT (CAST(created_at AS INTEGER) / CAST(? AS INTEGER)) * CAST(? AS INTEGER)' : 'created_at'} AS created_at FROM chat_messages
         WHERE sender_type = 'user' AND created_at >= ?
           AND (
             metadata IS NULL
             OR (
               json_valid(metadata)
               AND json_extract(metadata, '$.${OWNER_EVIDENCE_METADATA.AUTHOR_AGENT_SESSION}') IS NULL
               AND json_extract(metadata, '$.${OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION}') IS NULL
               AND COALESCE(json_extract(metadata, '$.source'), '') NOT IN (${replySourcePlaceholders})
             )
           )
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...(bucket ? [bucket, bucket] : []), sinceMs, ...replySources, capped) as Array<{ created_at: number }>;
    return rows.map((r) => r.created_at);
  }

  /**
   * Returns when the owner last spoke on a channel and when it was last
   * replied to by anyone else (agent/orc/system), as epoch ms.
   *
   * Purpose: the OrcDeliveryEnforcer (issue #731) must not demand a
   * deliverable in a Slack thread the owner abandoned long ago, and must stop
   * nagging once a reply has landed on the thread through ANY path — every
   * outbound Slack reply is mirrored here, so this is the single place that
   * knows. Server-internal read; no per-channel authorization.
   *
   * @param channelId - chat-v2 channel id (for Slack threads this is the
   *   synthesized `slack-<channel>-<ts>` conversation id).
   * @returns Both timestamps (`null` when no such row), or `null` when the
   *   channel itself does not exist.
   */
  getChannelActivity(channelId: string): { lastOwnerMessageAt: number | null; lastReplyAt: number | null } | null {
    if (!this.channels.getById(channelId)) return null;
    const row = this.db
      .prepare(
        `SELECT
           MAX(CASE WHEN sender_type = 'user' THEN created_at END) AS last_owner_at,
           MAX(CASE WHEN sender_type <> 'user' THEN created_at END) AS last_reply_at
         FROM chat_messages
         WHERE channel_id = ?`,
      )
      .get(channelId) as { last_owner_at: number | null; last_reply_at: number | null } | undefined;
    return {
      lastOwnerMessageAt: row?.last_owner_at ?? null,
      lastReplyAt: row?.last_reply_at ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // Message operations
  // -------------------------------------------------------------------------

  /**
   * Check that the caller may post to a shared channel with another company
   * (crewly#1543 slice 5) and find the Cloud message a reply answers. Only the
   * owner posts here (his own words, no hold); agents use the shared-channel
   * send endpoint, which classifies and holds. A revoked link is read-only.
   *
   * @param channelId - `external-<linkId>` channel id
   * @param principal - Caller
   * @param threadId - Local message the post answers, if any
   * @returns The Cloud message id the post replies to, if any
   * @throws {ChatError} `channel_not_found` (404) for an unknown or unreadable
   *   channel, `forbidden` (403) for a non-external channel, an agent caller or
   *   a revoked link, `not_found` (404) for an unknown `threadId`
   */
  prepareExternalPost(channelId: string, principal: ChatPrincipal, threadId?: string): { replyTo?: string } {
    const row = this.requireReadableChannel(channelId, principal);
    if (!isExternalChannelId(row.id)) {
      throw new ChatError(CHAT_ERROR_CODES.FORBIDDEN, 403, 'Not a channel with an external team');
    }
    if (principal.agentSession) {
      throw new ChatError(CHAT_ERROR_CODES.FORBIDDEN, 403, 'Agents write to an external team with the post-shared-channel skill, not a chat post');
    }
    if (row.purpose === SHARED_CHANNEL_CONSTANTS.REVOKED_PURPOSE) {
      throw new ChatError(CHAT_ERROR_CODES.FORBIDDEN, 403, 'This link was revoked; the channel is read-only');
    }
    if (!threadId) return {};
    const parent = this.messages.getById(threadId);
    if (!parent || parent.channel_id !== row.id) {
      throw new ChatError(CHAT_ERROR_CODES.NOT_FOUND, 404, 'The message this answers was not found in the channel');
    }
    const meta = parseExternalMeta(parent.metadata);
    return meta ? { replyTo: meta } : {};
  }

  /**
   * Persist a message sent by the caller. The server decides `sender_type`
   * and `sender_id` from the auth principal; client fields are ignored.
   *
   * @param args - Send args
   * @returns The persisted message as a DTO (fresh or deduped)
   * @throws {ChatError} on validation, authorization, or size limit
   */
  sendMessage(args: SendMessageArgs): ChatMessageDTO {
    const row = this.requireReadableChannel(args.channelId, args.principal);
    // External shared channels take no posts here: replies to another company go
    // through the shared-channel send path (crewly#1543 slice 5), never a chat post
    // that could fan out to agents or Slack.
    if (isExternalChannelId(row.id)) {
      throw new ChatError(CHAT_ERROR_CODES.FORBIDDEN, 403, 'This is a channel with an external team: the owner posts from Team Chat, agents with the post-shared-channel skill');
    }

    const content = args.content ?? '';
    if (content.length === 0) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'content is required');
    }
    const byteLen = Buffer.byteLength(content, 'utf-8');
    if (byteLen > this.config.maxMessageBytes) {
      throw new ChatError(
        CHAT_ERROR_CODES.PAYLOAD_TOO_LARGE,
        413,
        `content exceeds max bytes (${this.config.maxMessageBytes})`,
        { maxBytes: this.config.maxMessageBytes, yourBytes: byteLen },
      );
    }

    const contentType: ChatContentType = args.contentType ?? 'markdown';
    if (!CHAT_CONTENT_TYPES.includes(contentType)) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, `unknown contentType: ${contentType}`);
    }
    // Agents/users cannot self-tag as system.
    if (contentType === 'system_note' && this.resolveSender(row, args.principal).type !== 'system') {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        'system_note can only be emitted server-side',
      );
    }

    const { type: senderType, id: senderId } = this.resolveSender(row, args.principal);

    // Phase A: validate mentions array. Bounded count + JSON-byte cap so
    // a misbehaving client cannot blow past the spec §3.2 1KB ceiling.
    const mentions = this.validateMentions(args.mentions);

    // Phase A: validate threadId — must reference an existing message in
    // this channel; refusing dangling thread refs prevents orphan replies
    // and contains UX confusion if the FE composes against a stale id.
    // `reply-channel --thread <slack thread key>`: the agent named the Slack
    // thread it answers rather than a chat-v2 root message. Kept on the row
    // for the Slack bridge (which posts into exactly that thread); it is not
    // a chat-v2 message id, so it must not be validated as one.
    const slackKey = senderType === 'agent' ? parseSlackThreadKey(args.threadId) : null;
    const threadId = slackKey ? undefined : this.validateThreadId(args.threadId, args.channelId);

    // An agent principal writing into a channel it is not bound to resolves
    // to the channel owner's `user` identity (resolveSender). Keep that, but
    // record who really wrote it so the row can never pass as the owner
    // speaking — the commitment-approval gate reads `user` rows (#730).
    const agentAuthoredAsUser = senderType === 'user' && !!args.principal.agentSession;

    // Cloud Talk (G3): only an owner-authored turn may carry the tag — an
    // agent's own write never passes as a Talk message.
    const isTalk = args.origin === 'cloud-talk' && senderType === 'user' && !agentAuthoredAsUser;

    const { row: persisted } = this.messages.insert({
      channelId: args.channelId,
      senderType,
      senderId,
      content,
      contentType,
      clientMessageId: args.clientMessageId,
      mentions,
      threadId,
      nowMs: this.now(),
      ownerVerified: args.ownerVerified === true && !args.principal.agentSession,
      ...(agentAuthoredAsUser
        ? { metadata: { [OWNER_EVIDENCE_METADATA.AUTHOR_AGENT_SESSION]: args.principal.agentSession } }
        : senderType === 'agent' && (args.interim || slackKey || args.triggeredBy)
          ? {
              metadata: {
                ...(args.interim ? { [SLACK_TYPING_CONSTANTS.INTERIM_METADATA_KEY]: true } : {}),
                ...(args.triggeredBy ? { [TURN_TRIGGER_CONSTANTS.METADATA_KEY]: args.triggeredBy } : {}),
                ...(slackKey
                  ? { [SLACK_THREAD_KEY_CONSTANTS.METADATA_KEY]: formatSlackThreadKey(slackKey.slackChannelId, slackKey.threadTs) }
                  : {}),
              },
            }
          : isTalk
            ? { metadata: { source: 'cloud-talk' } }
            : senderType === 'user' && threadId && args.alsoInChannel
              ? { metadata: { [ALSO_IN_CHANNEL_METADATA_KEY]: true } }
              : {}),
    });

    const dto = this.toMessageDTO(persisted, args.attachments ?? []);
    // Phase 6c: broadcast so the WebSocket gateway (and any other
    // in-process subscribers) can fan the new message out to connected
    // clients. The legacy ChatService.EventEmitter contract is now
    // owned by chat-v2 directly.
    this.emit('chat_message', dto);
    this.syncReadStateAfterMessage(dto, senderType === 'user' && !agentAuthoredAsUser);
    return dto;
  }

  /**
   * Canonical server-internal write entry for chat messages.
   *
   * Unlike {@link sendMessage}, which derives `sender_type` / `sender_id`
   * from an authenticated request principal, `recordTurn` is the path
   * used by runtimes, controllers, and bridges that have already
   * resolved exactly who the sender is — e.g.:
   *
   *   - In-process agent runtime finishing a turn
   *   - PTY runtime emitting a complete reply
   *   - Slack inbound bridge persisting a user DM
   *   - `/slack/send` controller persisting the agent's outbound reply
   *
   * Per spec `2026-05-14-unified-chat-message-store.md`, every chat
   * write in the system funnels through this method. No caller should
   * write to {@link MessageStore} directly; no caller should reach
   * into legacy {@link ChatService} (Phase 6 retires it).
   *
   * Idempotent via `clientMessageId` — the underlying store dedups by
   * `(channel_id, clientMessageId)` and returns the existing row with
   * `deduped=true` instead of inserting a duplicate.
   *
   * @param input - Turn payload (channel, sender, content, metadata)
   * @returns The persisted message DTO + dedupe flag
   * @throws {ChatError} `channel_not_found` (404) if the channel is missing
   * @throws {ChatError} `validation_error` (400) on empty content or invalid contentType
   * @throws {ChatError} `payload_too_large` (413) if content exceeds maxMessageBytes
   *
   * @example
   * ```typescript
   * const { message, deduped } = chatV2.recordTurn({
   *   channelId: 'slack-D0AC7-1234',
   *   senderType: 'agent',
   *   senderId: 'crewly-orc',
   *   content: 'Hello!',
   *   clientMessageId: 'agent-finish-2026-05-14T22:30:00Z',
   *   metadata: {
   *     source: 'in-process-runtime',
   *     runtime: 'crewly-agent',
   *     slackChannelId: 'D0AC7',
   *     slackThreadTs: '1234',
   *   },
   * });
   * ```
   */
  recordTurn(input: RecordTurnInput): RecordTurnResult {
    const content = input.content ?? '';
    if (content.length === 0) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'content is required');
    }
    const byteLen = Buffer.byteLength(content, 'utf-8');
    if (byteLen > this.config.maxMessageBytes) {
      throw new ChatError(
        CHAT_ERROR_CODES.PAYLOAD_TOO_LARGE,
        413,
        `content exceeds max bytes (${this.config.maxMessageBytes})`,
        { maxBytes: this.config.maxMessageBytes, yourBytes: byteLen },
      );
    }

    const contentType: ChatContentType = input.contentType ?? 'markdown';
    if (!CHAT_CONTENT_TYPES.includes(contentType)) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `unknown contentType: ${contentType}`,
      );
    }

    if (!CHAT_SENDER_TYPES.includes(input.senderType)) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `unknown senderType: ${input.senderType}`,
      );
    }
    if (!input.senderId || input.senderId.length === 0) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'senderId is required');
    }

    const mentions = this.validateMentions(input.mentions);
    const threadId = this.validateThreadId(input.threadId, input.channelId);

    // `metadata.source` is the audit-trail discriminator that lets
    // future tooling tell "this message came from PTY" vs "from
    // in-process runtime" vs "from /slack/send" without parsing
    // content. Spec success criterion #4 depends on this tag being
    // present for every recordTurn caller.
    const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
    if (!metadata.source) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        'metadata.source is required for recordTurn (audit trail)',
      );
    }
    if (!RECORD_TURN_SOURCES.includes(metadata.source as RecordTurnSource)) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `unknown metadata.source: ${String(metadata.source)}`,
        { allowed: RECORD_TURN_SOURCES },
      );
    }

    const { row: persisted, deduped } = this.messages.insert({
      channelId: input.channelId,
      senderType: input.senderType,
      senderId: input.senderId,
      content,
      contentType,
      clientMessageId: input.clientMessageId,
      mentions,
      threadId,
      metadata,
      ownerVerified: input.ownerVerified === true,
      nowMs: this.now(),
    });

    const dto = this.toMessageDTO(persisted, []);
    // Phase 6c: emit only for freshly inserted rows. Skipping dedup hits
    // prevents replay-loop subscribers from seeing the same message twice
    // on idempotent retries.
    if (!deduped) {
      this.emit('chat_message', dto);
      this.syncReadStateAfterMessage(dto, input.senderType === 'user');
    }
    return { message: dto, deduped };
  }

  /**
   * File an agent's post that already went to Slack by another route
   * (`reply --work-item` / `--new-thread` / `--ticket`) so the chat history
   * and `search-chat` can find it (CREW-877).
   *
   * Unlike {@link recordTurn} this is a QUIET write: it inserts the row and
   * emits nothing. Every consumer of `chat_message` (the dispatcher that wakes
   * agents, the Slack mirrors that post a room row to Slack, the live gateway,
   * owner-message and delivery trackers) hangs off that event, and the post is
   * already in Slack, so an emit would re-deliver it or echo it as a second
   * Slack post. The row is the agent's own (`sender_id` = the poster), an
   * `agent` / `out` row, never an owner message. Syncs to Cloud like any other
   * agent row. Skipped when a row for the same Slack message exists already.
   *
   * @param input.channelId - The chat channel the Slack channel maps to
   * @param input.agentSession - The posting agent (becomes `sender_id`)
   * @param input.content - What was posted
   * @param input.slackChannelId - Slack channel the post is in
   * @param input.slackTs - The post's own Slack ts
   * @param input.slackThreadTs - Slack thread the post is in, when threaded
   * @returns The stored message id, or null when a row for that Slack message already existed
   * @throws {ChatError} `channel_not_found` (404) / `channel_archived` (404) / `validation_error` (400)
   */
  recordSlackOnlyAgentPost(input: {
    channelId: string;
    agentSession: string;
    content: string;
    slackChannelId: string;
    slackTs: string;
    slackThreadTs?: string;
  }): string | null {
    if (!input.content || input.content.length === 0) throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'content is required');
    if (!input.agentSession) throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'agentSession is required');
    if (!input.slackChannelId || !input.slackTs) throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'slackChannelId and slackTs are required');
    const content = Buffer.byteLength(input.content, 'utf-8') > this.config.maxMessageBytes
      ? input.content.slice(0, this.config.maxMessageBytes)
      : input.content;
    // Another path (a mirror) already filed this Slack message: no second row.
    if (this.messages.hasSlackMessage(input.slackChannelId, input.slackTs)) return null;
    // A thread whose root has a chat row is filed under it; otherwise the row
    // carries the thread key only (like a reply-tool row), never `slackThreadTs`
    // with no root, which would make it look like the thread's root.
    const root = input.slackThreadTs ? this.messages.findThreadRootBySlackTs(input.channelId, input.slackThreadTs) : null;
    const threadKey = input.slackThreadTs && !root ? formatSlackThreadKey(input.slackChannelId, input.slackThreadTs) : undefined;
    const { row, deduped } = this.messages.insert({
      channelId: input.channelId,
      senderType: 'agent',
      senderId: input.agentSession,
      content,
      clientMessageId: `slack-only:${input.slackChannelId}:${input.slackTs}`,
      ...(root ? { threadId: root.id } : {}),
      metadata: {
        source: 'slack',
        slackOnly: true,
        slackChannelId: input.slackChannelId,
        slackTs: input.slackTs,
        // A top-level post is its own thread root for the replies that follow.
        ...(!input.slackThreadTs ? { slackThreadTs: input.slackTs } : {}),
        ...(root ? { slackThreadTs: input.slackThreadTs } : {}),
        ...(threadKey ? { [SLACK_THREAD_KEY_CONSTANTS.METADATA_KEY]: threadKey } : {}),
      },
      nowMs: this.now(),
    });
    return deduped ? null : row.id;
  }

  /**
   * File what the owner picked on a decision card in the conversation the card
   * belongs to, as the owner's own words: the thread then reads whole in the
   * portal. A QUIET write, like {@link recordSlackOnlyAgentPost}: the asker
   * gets the answer as its [DECISION] message and the card in Slack shows it
   * already, so an emit would deliver and post it a second time.
   *
   * @param input.decisionId - The decision (one row per decision, however often this is called)
   * @param input.channelId - The chat channel the card sits in
   * @param input.threadId - The thread's first message, when the card is in one
   * @param input.asker - The agent that asked: the row counts as said to it
   * @param input.ownerId - The owner's user id
   * @param input.content - The answer, with the question it answers
   * @returns The stored message id, or null when it was filed before
   * @throws {ChatError} `channel_not_found` / `validation_error`
   */
  recordOwnerDecisionAnswer(input: { decisionId: string; channelId: string; threadId?: string; asker: string; ownerId: string; content: string }): string | null {
    if (!input.content || !input.ownerId || !input.decisionId) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'content, ownerId and decisionId are required');
    }
    const { row, deduped } = this.messages.insert({
      channelId: input.channelId,
      senderType: 'user',
      senderId: input.ownerId,
      content: input.content,
      clientMessageId: `decision-answer:${input.decisionId}`,
      mentions: [input.asker],
      ...(input.threadId ? { threadId: this.validateThreadId(input.threadId, input.channelId) } : {}),
      metadata: { source: 'web', decisionAnswer: input.decisionId },
      ownerVerified: true,
      nowMs: this.now(),
    });
    return deduped ? null : row.id;
  }

  /**
   * File one message of a colleague exchange (`message-colleague`) in the
   * history of the local agent it concerns. A QUIET write, like
   * {@link recordSlackOnlyAgentPost}: it inserts the row and emits nothing, so
   * no dispatcher wakes an agent for it, no Slack mirror posts it and no owner
   * thread gains a line. The exchange lives in its own channel per (agent,
   * colleague) pair; a redelivery of the same message id is a no-op.
   *
   * @param input.agentSession - The local agent the exchange belongs to
   * @param input.peerKey - Stable key of the colleague (instance + session)
   * @param input.peerLabel - Display name for the channel, e.g. `Fern (SteamFun, iriss-air.lan)`
   * @param input.direction - `out` = this agent wrote it, `in` = the colleague did
   * @param input.messageId - Colleague message id (idempotency key)
   * @param input.content - The text as sent or received (not the delivery framing)
   * @param input.extra - Extra metadata (reply-to id, delivery outcome)
   * @returns The stored message id, or null for a redelivery
   * @throws {ChatError} `validation_error` (400) on empty content / ids
   */
  recordColleagueMessage(input: {
    agentSession: string;
    peerKey: string;
    peerLabel: string;
    direction: 'in' | 'out';
    messageId: string;
    content: string;
    extra?: Record<string, unknown>;
  }): string | null {
    if (!input.content) throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'content is required');
    if (!input.agentSession || !input.peerKey || !input.messageId) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'agentSession, peerKey and messageId are required');
    }
    const safe = (v: string): string => v.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 120);
    const channelId = `colleague-${safe(input.agentSession)}-${safe(input.peerKey)}`;
    if (!this.channels.getById(channelId)) {
      this.channels.create({
        id: channelId,
        agentSession: input.agentSession,
        ownerUserId: 'system',
        name: `Colleague: ${input.peerLabel}`.slice(0, 120),
        purpose: null,
        type: 'dm',
        teamId: null,
        projectId: null,
        targetMemberId: null,
        nowMs: this.now(),
      });
    }
    const content = Buffer.byteLength(input.content, 'utf-8') > this.config.maxMessageBytes
      ? input.content.slice(0, this.config.maxMessageBytes)
      : input.content;
    const out = input.direction === 'out';
    const { row, deduped } = this.messages.insert({
      channelId,
      senderType: out ? 'agent' : 'system',
      senderId: out ? input.agentSession : 'colleague',
      content,
      clientMessageId: `colleague:${input.direction}:${input.messageId}`,
      metadata: {
        source: 'colleague',
        colleagueMessage: true,
        direction: input.direction,
        colleague: input.peerLabel,
        // Already delivered by its own route: no outbound mirror may post it.
        slackAlreadyPosted: true,
        ...(input.extra ?? {}),
      },
      nowMs: this.now(),
    });
    return deduped ? null : row.id;
  }

  /**
   * File one message of a shared channel with another company's Crewly account
   * (crewly#1543) in its `external-<linkId>` channel, created on first use.
   * Like {@link recordColleagueMessage} it emits no `chat_message`: nothing is
   * dispatched to an agent, mirrored to Slack or counted as an owner turn. The
   * row is an `agent` row (so it counts as unread) whose sender name carries
   * the other company; it is never an owner or user row.
   *
   * @param input.linkId - Cloud link id (channel key)
   * @param input.counterpart - Other company's display name or email (channel title)
   * @param input.messageId - Cloud message id (idempotency key)
   * @param input.senderName - Name shown on the row
   * @param input.direction - `received` = the other company wrote it, `sent` = this account did
   * @param input.text - Message text
   * @param input.createdAtMs - When it was written
   * @param input.replyTo - Message id it answers
   * @returns The new row id, or null for a redelivery
   * @throws {ChatError} `validation_error` (400) on empty text or ids
   */
  recordExternalMessage(input: ExternalMessageInput): string | null {
    const { id, deduped } = this.recordExternalMessageRow(input);
    return deduped ? null : id;
  }

  /**
   * Like {@link recordExternalMessage}, but always answers the row: the new
   * one, or the one already filed under the same Cloud message id. The send
   * path uses it to answer the owner's post with its row.
   *
   * @param input - See {@link recordExternalMessage}
   * @returns The row id and whether it pre-existed
   * @throws {ChatError} `validation_error` (400) on empty text or ids
   */
  recordExternalMessageRow(input: ExternalMessageInput): { id: string; deduped: boolean } {
    if (!input.text) throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'text is required');
    if (!input.linkId || !input.messageId) throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'linkId and messageId are required');
    const channelId = this.ensureExternalChannel(input.linkId, input.counterpart);
    const content = Buffer.byteLength(input.text, 'utf-8') > this.config.maxMessageBytes
      ? input.text.slice(0, this.config.maxMessageBytes)
      : input.text;
    const { row, deduped } = this.messages.insert({
      channelId,
      senderType: 'agent',
      senderId: input.senderName,
      content,
      clientMessageId: `external:${input.messageId}`,
      metadata: {
        source: 'shared-channel',
        externalMessage: true,
        externalMessageId: input.messageId,
        direction: input.direction,
        counterpart: input.counterpart,
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        // Not an owner turn and already delivered by its own route: no mirror may post it.
        slackAlreadyPosted: true,
      },
      nowMs: input.createdAtMs ?? this.now(),
    });
    if (!deduped) this.emit('read_state', this.readState.get(channelId));
    return { id: row.id, deduped };
  }

  /**
   * Make a shared channel read-only after its link was revoked. History stays
   * visible; one system note says why. No-op when the channel does not exist
   * (a link with no messages) or is already marked.
   *
   * @param linkId - Cloud link id
   * @param counterpart - Other company's display name or email
   * @returns True when the channel was newly marked
   */
  markExternalChannelRevoked(linkId: string, counterpart: string): boolean {
    const channelId = externalChannelIdOf(linkId);
    const row = this.channels.getById(channelId);
    if (!row || row.purpose === SHARED_CHANNEL_CONSTANTS.REVOKED_PURPOSE) return false;
    this.channels.setPurpose(channelId, SHARED_CHANNEL_CONSTANTS.REVOKED_PURPOSE);
    this.messages.insert({
      channelId,
      senderType: 'system',
      senderId: 'shared-channel',
      content: `The link with ${counterpart} was revoked. This channel is read-only; its history stays here.`,
      contentType: 'system_note',
      clientMessageId: `external:revoked:${linkId}`,
      metadata: { source: 'shared-channel', externalRevoked: true, slackAlreadyPosted: true },
      nowMs: this.now(),
    });
    this.emit('read_state', this.readState.get(channelId));
    return true;
  }

  /** The `external-<linkId>` channel, created when absent; the title follows the counterpart's name. */
  private ensureExternalChannel(linkId: string, counterpart: string): string {
    const channelId = externalChannelIdOf(linkId);
    const title = counterpart.trim().slice(0, 120) || 'External team';
    const existing = this.channels.getById(channelId);
    if (!existing) {
      this.channels.create({
        id: channelId,
        agentSession: '',
        ownerUserId: 'system',
        name: title,
        purpose: null,
        type: 'channel',
        teamId: null,
        projectId: null,
        targetMemberId: null,
        nowMs: this.now(),
      });
    } else if (existing.name !== title) {
      this.channels.rename(channelId, title);
    }
    return channelId;
  }

  /**
   * Phase A — validate the mentions array passed to sendMessage.
   * Returns the cleaned array (or undefined when input is empty/missing).
   *
   * @param raw - The raw `mentions` field from the request body
   * @returns Validated mention IDs (caller passes to messageStore)
   * @throws {ChatError} `validation_error` (400) on type / size / count violation
   */
  private validateMentions(raw: unknown): string[] | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (!Array.isArray(raw)) {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'mentions must be an array');
    }
    if (raw.length === 0) return undefined;
    if (raw.length > ChatV2Service.MAX_MENTIONS_PER_MESSAGE) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `mentions exceeds max count (${ChatV2Service.MAX_MENTIONS_PER_MESSAGE})`,
      );
    }
    const cleaned: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') {
        throw new ChatError(
          CHAT_ERROR_CODES.VALIDATION,
          400,
          'mentions entries must be strings',
        );
      }
      const trimmed = item.trim();
      if (trimmed.length === 0) {
        throw new ChatError(
          CHAT_ERROR_CODES.VALIDATION,
          400,
          'mentions entries must be non-empty',
        );
      }
      cleaned.push(trimmed);
    }
    // Bound the JSON size — spec §3.2 caps mentions JSON at 1KB.
    const jsonByteLen = Buffer.byteLength(JSON.stringify(cleaned), 'utf-8');
    if (jsonByteLen > ChatV2Service.MAX_MENTIONS_JSON_BYTES) {
      throw new ChatError(
        CHAT_ERROR_CODES.PAYLOAD_TOO_LARGE,
        413,
        `mentions JSON exceeds max bytes (${ChatV2Service.MAX_MENTIONS_JSON_BYTES})`,
      );
    }
    return cleaned;
  }

  /**
   * Phase A — validate the threadId passed to sendMessage.
   *
   * Returns the original threadId if it's a valid reference to a message
   * in the same channel, or undefined when input is empty/missing.
   * Refuses dangling references and cross-channel thread roots.
   *
   * @param raw - The raw `threadId` field from the request body
   * @param channelId - The channel this message will be inserted into
   * @returns Validated thread root id (caller passes to messageStore)
   * @throws {ChatError} `validation_error` (400) when invalid
   */
  private validateThreadId(raw: unknown, channelId: string): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string') {
      throw new ChatError(CHAT_ERROR_CODES.VALIDATION, 400, 'threadId must be a string');
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;

    let root = this.messages.getById(trimmed);
    // A Slack ts (`1793621773.519539`) from a `[SLACK-THREAD:<channel>:<ts>]`
    // tag names the same thread as the Crewly root message (CREW-957): resolve
    // it instead of refusing, so a member that copied the tag still posts there.
    if (!root && SLACK_TS_RE.test(trimmed)) {
      const bySlack = this.messages.findThreadRootBySlackTs(channelId, trimmed);
      if (bySlack) return bySlack.id;
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        brandText(`threadId is a Slack ts, and no thread of this channel carries it. Use the Crewly thread id from your brief (a message id), or run reply --work-item <your WorkItem id> "<message>"`),
        { threadId: trimmed },
      );
    }
    if (!root) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `threadId references a non-existent message`,
        { threadId: trimmed },
      );
    }
    if (root.channel_id !== channelId) {
      // Returning validation_error (not channel_not_found) because the
      // caller's intent IS valid — they're just pointing at the wrong
      // channel's thread root. Distinct error helps debugging.
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `threadId belongs to a different channel`,
        { threadId: trimmed, expectedChannelId: channelId },
      );
    }
    return trimmed;
  }

  /**
   * Page messages for a channel the caller may read.
   *
   * @param args - List args
   * @returns A pagination envelope
   * @throws {ChatError} on auth or invalid cursor
   */
  listMessages(args: ListMessagesArgs): ChatMessageListResult {
    this.requireReadableChannel(args.channelId, args.principal);

    const page = this.messages.listByChannel(args.channelId, {
      cursor: args.cursor ?? null,
      limit: args.limit,
      direction: args.direction,
    });

    // Slack-style thread reply counts: one aggregate query for the whole
    // channel, then attach `replyCount`/`lastReplyAt` to the root-message
    // DTOs on this page. Root messages are those whose own `threadId` is
    // unset; replies never carry a count.
    const threadSummary = this.messages.threadReplySummary(args.channelId);
    const messages = page.rows.map((r) => {
      const dto = this.toMessageDTO(r, []);
      if (dto.threadId === undefined) {
        const summary = threadSummary.get(dto.id);
        if (summary) {
          dto.replyCount = summary.replyCount;
          dto.lastReplyAt = new Date(summary.lastReplyAtMs).toISOString();
        }
      }
      return dto;
    });

    return {
      channelId: args.channelId,
      messages,
      nextCursor: page.nextCursor,
      prevCursor: page.prevCursor,
    };
  }

  // -------------------------------------------------------------------------
  // Authorization helpers (§7.2)
  // -------------------------------------------------------------------------

  /** Fetch the channel and enforce caller = owner. */
  private requireOwnedChannel(channelId: string, principal: ChatPrincipal): ChatChannelRow {
    const row = this.channels.getById(channelId);
    if (!row) {
      throw new ChatError(CHAT_ERROR_CODES.CHANNEL_NOT_FOUND, 404, 'Channel not found');
    }
    if (row.owner_user_id !== principal.userId) {
      throw new ChatError(CHAT_ERROR_CODES.CHANNEL_NOT_FOUND, 404, 'Channel not found');
    }
    return row;
  }

  /**
   * Fetch the channel and allow if the caller is the owner OR the bound agent
   * OR the channel is a shared bridged Slack conversation.
   *
   * Slack-bridged channels (`slack-…`, persisted under the synthetic `'system'`
   * owner by the inbound bridge) belong to no single Crewly user — exactly like
   * {@link ChannelStore.listBridged} surfaces them in the consolidated list
   * regardless of owner, this lets the web user READ them (e.g. the team-chat
   * surface merges them inline into the Orchestrator timeline). Writes are still
   * gated downstream by {@link resolveSender}, which throws `forbidden` unless
   * the caller is the owner or bound agent — so this read allowance does not let
   * a user post into a bridged channel.
   *
   * Used for read + send; agents must always be acting from their own session.
   */
  private requireReadableChannel(channelId: string, principal: ChatPrincipal): ChatChannelRow {
    const row = this.channels.getById(channelId);
    if (!row) {
      throw new ChatError(CHAT_ERROR_CODES.CHANNEL_NOT_FOUND, 404, 'Channel not found');
    }
    const isOwner = row.owner_user_id === principal.userId;
    const isBoundAgent =
      !!principal.agentSession && principal.agentSession === row.agent_session;
    const isSharedBridged = row.id.startsWith('slack-') || isExternalChannelId(row.id);
    const isHuddleMember =
      !!principal.agentSession &&
      row.type === 'huddle' &&
      this.isHuddleMember(row.id, principal.agentSession);
    if (!isOwner && !isBoundAgent && !isSharedBridged && !isHuddleMember && !this.isSharedWithOwner(row, principal)) {
      throw new ChatError(CHAT_ERROR_CODES.CHANNEL_NOT_FOUND, 404, 'Channel not found');
    }
    if (row.archived_at) {
      throw new ChatError(CHAT_ERROR_CODES.CHANNEL_ARCHIVED, 404, 'Channel is archived');
    }
    return row;
  }

  /** Decide sender_type + sender_id for a message based on principal + channel. */
  private resolveSender(
    channel: ChatChannelRow,
    principal: ChatPrincipal,
  ): { type: ChatSenderType; id: string } {
    if (principal.agentSession && principal.agentSession === channel.agent_session) {
      return { type: 'agent', id: principal.agentSession };
    }
    // Huddle members reply as themselves. A huddle has no single bound
    // agent (`agent_session` is empty), so membership in
    // `chat_channel_members` is the write grant — otherwise every
    // `reply-channel` from a fanned-out member would be refused and the
    // huddle could only ever be read.
    if (
      principal.agentSession &&
      channel.type === 'huddle' &&
      this.isHuddleMember(channel.id, principal.agentSession)
    ) {
      return { type: 'agent', id: principal.agentSession };
    }
    if (principal.userId === channel.owner_user_id || this.isSharedWithOwner(channel, principal)) {
      return { type: 'user', id: principal.userId };
    }
    // Server-minted system messages go through an internal path, not this one.
    throw new ChatError(CHAT_ERROR_CODES.FORBIDDEN, 403, 'Principal cannot send in this channel');
  }

  // -------------------------------------------------------------------------
  // Read state (#1400) — the owner's per-message unread, synced to all clients
  // -------------------------------------------------------------------------

  /**
   * Mark a channel read up to `seq` (default: everything). Forward-only.
   * Emits `read_state` so every connected client converges.
   *
   * @param channelId - Channel id
   * @param principal - Auth principal (must be able to read the channel)
   * @param seq - Read up to this seq; omit for the channel's last message
   * @returns The new marker and unread count
   * @throws {ChatError} `validation_error` (400) on a non-integer / negative seq,
   *   `channel_not_found` (404)
   */
  markChannelRead(channelId: string, principal: ChatPrincipal, seq?: number): ChatReadStateDTO {
    this.requireReadableChannel(channelId, principal);
    if (seq !== undefined) this.assertSeq(seq, 0);
    const state = this.readState.markRead(channelId, seq, new Date(this.now()).toISOString());
    this.emit('read_state', state);
    return state;
  }

  /**
   * Mark the message at `seq` unread (marker = `seq - 1`, may move backward) so
   * the owner can keep it for later, even after replying.
   *
   * @param channelId - Channel id
   * @param principal - Auth principal (must be able to read the channel)
   * @param seq - `seq` of the message to mark unread (>= 1)
   * @returns The new marker and unread count
   * @throws {ChatError} `validation_error` (400) on a missing / invalid seq,
   *   `channel_not_found` (404)
   */
  markChannelUnread(channelId: string, principal: ChatPrincipal, seq: number): ChatReadStateDTO {
    this.requireReadableChannel(channelId, principal);
    this.assertSeq(seq, 1);
    const state = this.readState.markUnread(channelId, seq, new Date(this.now()).toISOString());
    this.emit('read_state', state);
    return state;
  }

  /**
   * Unread summary across every channel the caller sees in the conversation
   * list (own + bridged, not archived). Only channels with unread are listed.
   *
   * @param principal - Auth principal
   * @returns Total unread and the per-channel breakdown
   */
  getUnreadSummary(principal: ChatPrincipal): ChatUnreadSummaryDTO {
    const ids = [
      ...this.channels.listByOwner(principal.userId, { limit: 100 }),
      ...this.channels.listBridged({ limit: 200 }),
    ].map((r) => r.id);
    const channels = this.readState.listUnread([...new Set(ids)]);
    return { total: channels.reduce((n, c) => n + c.unreadCount, 0), channels };
  }

  /**
   * The rooms people talked in lately, newest message first
   * ({@link ChannelStore.listRecentRooms}).
   *
   * @param since - Epoch ms
   * @param limit - Max rooms
   * @returns Rooms
   */
  listRecentRooms(since: number, limit: number): Array<{ id: string; name: string; lastMessageAt: number }> {
    return this.channels.listRecentRooms(since, limit);
  }

  /** Validate a seq argument: integer, >= `min`. */
  private assertSeq(seq: unknown, min: number): asserts seq is number {
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < min) {
      throw new ChatError(
        CHAT_ERROR_CODES.VALIDATION,
        400,
        `seq must be an integer >= ${min}`,
      );
    }
  }

  /**
   * Keep the read marker in step with a freshly persisted message: the owner's
   * own message advances it (forward-only); a message that counts as unread
   * announces the raised count. Both emit `read_state`. Never throws — read
   * state must not fail a message write.
   *
   * @param dto - The persisted message
   * @param ownerAuthored - True when the owner (not an agent writing as the owner) sent it
   */
  private syncReadStateAfterMessage(dto: ChatMessageDTO, ownerAuthored: boolean): void {
    try {
      if (ownerAuthored) {
        this.emit('read_state', this.readState.markRead(dto.channelId, dto.seq));
      } else if (dto.senderType !== 'user' && dto.contentType !== 'system_note') {
        this.emit('read_state', this.readState.get(dto.channelId));
      }
    } catch {
      /* best-effort: the badge self-heals on the next list/unread fetch */
    }
  }

  // -------------------------------------------------------------------------
  // DTO mappers
  // -------------------------------------------------------------------------

  /** Map a channel row + live presence into the wire DTO. */
  private toChannelDTO(row: ChatChannelRow): ChatChannelDTO {
    // Phase B backwards-compat: legacy rows (pre-migration) lack `type` /
    // team scope fields. The migration backfills `type='dm'` for existing
    // rows; here we defend the in-memory path against rows that may not
    // yet have the column populated (e.g. mid-migration test runs).
    const channelType = row.type ?? 'dm';
    const presenceSource = channelType === 'dm' ? row.agent_session : '';
    const presence = (this.presence ?? DEFAULT_PRESENCE)(presenceSource);
    const readState = this.readState.get(row.id);
    return {
      id: row.id,
      agentSession: row.agent_session,
      name: row.name,
      purpose: row.purpose ?? undefined,
      createdAt: row.created_at,
      archivedAt: row.archived_at ?? null,
      lastMessageAt: row.last_message_at ?? null,
      agentPresence: {
        status: presence.status,
        lastSeenAt: presence.lastSeenAt,
      },
      type: channelType,
      teamId: row.team_id ?? undefined,
      projectId: row.project_id ?? undefined,
      targetMemberId: row.target_member_id ?? undefined,
      lastReadSeq: readState.lastReadSeq,
      unreadCount: readState.unreadCount,
      ...(isExternalChannelId(row.id)
        ? {
            external: true,
            counterpartName: row.name,
            ...(row.purpose === SHARED_CHANNEL_CONSTANTS.REVOKED_PURPOSE ? { readOnly: true } : {}),
          }
        : {}),
      // Phase B-2: huddle channels surface their roster inline so the
      // Portal can render member avatars without a second round-trip.
      // Non-huddle rows leave this undefined.
      ...(channelType === 'huddle'
        ? { members: this.queryHuddleMembers(row.id) }
        : {}),
    };
  }

  /** Map a message row to the wire DTO. Attachments passed in by the caller. */
  private toMessageDTO(row: ChatMessageRow, attachments: ChatAttachmentDTO[]): ChatMessageDTO {
    let metadata: Record<string, unknown> | undefined;
    if (row.metadata) {
      try {
        metadata = JSON.parse(row.metadata) as Record<string, unknown>;
      } catch {
        metadata = undefined;
      }
    }
    // Phase B backwards-compat: parse mentions from JSON-encoded array
    // column. Legacy rows (pre-migration) have null; we surface as
    // empty array so the wire contract `mentions: string[]` is never
    // violated. A malformed JSON column also falls back to `[]` rather
    // than throwing — the wire contract is the priority.
    let mentions: string[] = [];
    if (row.mentions) {
      try {
        const parsed = JSON.parse(row.mentions) as unknown;
        if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
          mentions = parsed as string[];
        }
      } catch {
        mentions = [];
      }
    }
    return {
      id: row.id,
      channelId: row.channel_id,
      seq: row.seq,
      senderType: row.sender_type,
      senderId: row.sender_id,
      // Legacy rows may carry the harness ticket line (see ticket-line.utils).
      content: ownerVisibleContent(row.sender_type, row.content),
      contentType: row.content_type,
      createdAt: row.created_at,
      attachments,
      metadata,
      mentions,
      threadId: row.thread_id ?? undefined,
    };
  }
}

/**
 * Encode a timeline position (created_at + rowid) as an opaque cursor.
 *
 * @param createdAt - Message created_at (ms)
 * @param rowid - Message rowid (tie-breaker)
 * @returns base64url cursor
 */
export function encodeTimelineCursor(createdAt: number, rowid: number): string {
  return Buffer.from(JSON.stringify({ c: createdAt, r: rowid }), 'utf-8').toString('base64url');
}

/**
 * Decode a timeline cursor.
 *
 * @param cursor - Cursor from {@link encodeTimelineCursor}
 * @returns The position
 * @throws {ChatError} `invalid_cursor` (400) when malformed
 */
export function decodeTimelineCursor(cursor: string): { createdAt: number; rowid: number } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8')) as { c?: unknown; r?: unknown };
    if (typeof parsed.c !== 'number' || typeof parsed.r !== 'number' || !Number.isFinite(parsed.c) || !Number.isFinite(parsed.r)) {
      throw new Error('missing fields');
    }
    return { createdAt: parsed.c, rowid: parsed.r };
  } catch (err) {
    throw new ChatError(
      CHAT_ERROR_CODES.INVALID_CURSOR,
      400,
      `Cursor failed to parse: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Parse the `ext_ref` column into a flat string map.
 *
 * @param raw - Column value
 * @returns The ids, or null
 */
function parseExtRef(raw: string | null): Record<string, string> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}
