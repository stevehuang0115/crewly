/**
 * The IDE's conversations on this computer: fills the local store from the
 * chat database with exactly the rows this computer would upload to the
 * Cloud, keeps it current from the chat service's own events, lists the
 * agents, remembers how far the owner has read, and hands a message the
 * owner sends from the IDE to its agent the way a Cloud Talk message is.
 *
 * @module services/ide-local/conversations-local.service
 */

import * as path from 'path';
import { ownerWords } from '../../utils/owner-words.utils.js';
import { promises as fs } from 'fs';
import { IDE_LOCAL_CONSTANTS, SLACK_AGENT_DM_CONSTANTS } from '../../constants.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { atomicWriteJson } from '../../utils/file-io.utils.js';
import { toIngestUpsert } from '../cloud/conversation-cloud-sync.service.js';
import { TALK_CLIENT_MESSAGE_ID_PATTERN } from '../cloud/conversation-ingest.contract.js';
import { recordCloudTalkTurn, type CloudTalkChat } from '../chat-v2/owner-inbound.utils.js';
import type { BackfillCursor, UploadMessageRow } from '../chat-v2/sqlite/cloud-outbox.store.js';
import type { ChatChannelDTO, ChatMessageDTO, ChatPrincipal } from '../chat-v2/types.js';
import { LocalConversationStore, localAgentSession, type LocalConversationMessage } from './conversation-local.store.js';

/** The chat database's upload reads (`CloudOutboxStore`). */
export interface ConversationRows {
  getMessages(ids: readonly string[]): Map<string, UploadMessageRow>;
  backfillPage(sinceMs: number, after: BackfillCursor | null, limit: number): UploadMessageRow[];
}

/** The chat service, as far as this needs it. */
export interface ConversationsChat extends CloudTalkChat {
  on(event: 'chat_message' | 'chat_message_updated', listener: (message: ChatMessageDTO) => void): unknown;
  off(event: 'chat_message' | 'chat_message_updated', listener: (message: ChatMessageDTO) => void): unknown;
  getChannel(channelId: string, principal: ChatPrincipal): ChatChannelDTO;
}

/** This computer's agents, as it would register them with the Cloud. */
export interface LocalRoster {
  deviceName: string;
  /** Every agent, local session names */
  agents: Array<{ agentSession: string; displayName?: string }>;
  /** Agents running now; undefined when unknown */
  awake?: string[];
}

/** One agent of `GET /conversations/agents` (`ConversationAgentDTO`). */
export interface LocalConversationAgent {
  agentKey: string;
  instanceId: string;
  deviceName: string;
  agentSession: string;
  displayName: string;
  machinePresence: 'online';
  machineOnline: true;
  awake: boolean | null;
  ingest: true;
  talk: true;
  lastMessage: { textPreview: string; at: string; source: string; senderKind: string } | null;
  readAt: string;
}

/** Refusal of a send, in the Cloud's status and code. */
export class LocalTalkError extends Error {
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
    this.name = 'LocalTalkError';
  }
}

/** What the service needs. */
export interface ConversationsLocalDeps {
  /** CREWLY_HOME */
  home: string;
  instanceId: string;
  rows: ConversationRows;
  chat: ConversationsChat;
  roster: () => Promise<LocalRoster>;
  /** Hand a recorded owner message to its agent (ticket intake, then dispatch) */
  deliver: (channel: ChatChannelDTO, message: ChatMessageDTO) => Promise<void>;
  ownerUserId?: string;
  now?: () => number;
  logger?: ComponentLogger;
}

interface ReadMarks {
  since: number;
  reads: Record<string, number>;
}

/**
 * Validate a send body as the Cloud does.
 *
 * @param body - Request body
 * @returns The fields, or the Cloud's error text
 */
export function validateTalkSend(
  body: unknown,
): { ok: true; text: string; clientMessageId: string } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const text = b['text'];
  if (typeof text !== 'string' || text.trim().length === 0) return { ok: false, error: 'text is required' };
  const max = IDE_LOCAL_CONSTANTS.TALK_MAX_TEXT_CHARS;
  if (text.length > max) return { ok: false, error: `text must be at most ${max} characters` };
  const cmid = b['clientMessageId'];
  if (typeof cmid !== 'string' || !TALK_CLIENT_MESSAGE_ID_PATTERN.test(cmid)) {
    return { ok: false, error: 'clientMessageId is required (1-128 chars of A-Z a-z 0-9 . _ : -)' };
  }
  if (b['source'] !== undefined && b['source'] !== 'cloud-talk') return { ok: false, error: "source must be 'cloud-talk'" };
  if (b['inputMode'] !== undefined && b['inputMode'] !== 'voice' && b['inputMode'] !== 'text') {
    return { ok: false, error: "inputMode must be 'voice' or 'text'" };
  }
  return { ok: true, text, clientMessageId: cmid };
}

/**
 * The service. One per backend.
 */
/**
 * The one-line preview of a conversation's last message. An owner's message
 * is cut down to their words first (or the names of the files they sent), so
 * a line Crewly added for the agent is never what the cut leaves showing.
 *
 * @param text - The message's text
 * @param senderKind - Who sent it
 * @returns The preview
 */
export function previewOf(text: string, senderKind: string): string {
  // Other people in Slack send files the same way.
  const said = senderKind === 'owner' || senderKind === 'human' ? ownerWords(text) || text : text;
  const max = IDE_LOCAL_CONSTANTS.PREVIEW_CHARS;
  return said.length > max ? `${said.slice(0, max)}…` : said;
}

export class ConversationsLocalService {
  readonly store: LocalConversationStore;
  private readonly logger: ComponentLogger;
  private readonly now: () => number;
  private readonly ownerUserId: string;
  private readonly readsFile: string;
  private marks: ReadMarks | null = null;
  private started = false;
  private readonly onMessage = (message: ChatMessageDTO): void => {
    this.sync(message.id);
  };

  constructor(private readonly deps: ConversationsLocalDeps) {
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('IdeLocalConversations');
    this.ownerUserId = deps.ownerUserId ?? SLACK_AGENT_DM_CONSTANTS.OWNER_USER_ID;
    this.store = new LocalConversationStore(deps.instanceId, this.now);
    this.readsFile = path.join(deps.home, IDE_LOCAL_CONSTANTS.HOME_DIR, IDE_LOCAL_CONSTANTS.READS_FILE);
  }

  /**
   * Load the recent history and follow the chat service. Idempotent.
   *
   * @returns How many messages were loaded
   */
  start(): number {
    if (this.started) return this.store.size();
    this.started = true;
    // Follow first, so nothing said while loading is missed; loading never overwrites a live row.
    this.deps.chat.on('chat_message', this.onMessage);
    this.deps.chat.on('chat_message_updated', this.onMessage);
    const C = IDE_LOCAL_CONSTANTS;
    const sinceMs = this.now() - C.CONVERSATION_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    let cursor: BackfillCursor | null = null;
    for (;;) {
      const page = this.deps.rows.backfillPage(sinceMs, cursor, C.CONVERSATION_LOAD_PAGE);
      if (page.length === 0) break;
      for (const row of page) {
        const up = this.store.get(row.id) ? null : toIngestUpsert(row, 0);
        if (up) this.store.upsert(up, row.rowid, true);
      }
      const last = page[page.length - 1]!;
      cursor = { createdAt: last.createdAt, rowid: last.rowid };
      if (page.length < C.CONVERSATION_LOAD_PAGE) break;
    }
    this.store.trim();
    this.logger.info('Local IDE conversations loaded', { messages: this.store.size() });
    return this.store.size();
  }

  /** Stop following the chat service. */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.deps.chat.off('chat_message', this.onMessage);
    this.deps.chat.off('chat_message_updated', this.onMessage);
  }

  /**
   * Bring one message into the store from the chat database.
   *
   * @param messageId - Its id
   * @returns The stored message, or undefined when it is not one this computer would upload
   */
  sync(messageId: string): LocalConversationMessage | undefined {
    try {
      const row = this.deps.rows.getMessages([messageId]).get(messageId);
      const up = row ? toIngestUpsert(row, 0) : null;
      return row && up ? this.store.upsert(up, row.rowid) : undefined;
    } catch (error) {
      this.logger.warn('Could not bring a message into the local IDE conversations', {
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private async readMarks(): Promise<ReadMarks> {
    if (this.marks) return this.marks;
    let marks: ReadMarks | null = null;
    try {
      const raw = JSON.parse(await fs.readFile(this.readsFile, 'utf8')) as Partial<ReadMarks>;
      if (typeof raw.since === 'number' && raw.reads && typeof raw.reads === 'object') {
        marks = { since: raw.since, reads: Object.fromEntries(Object.entries(raw.reads).filter(([, v]) => typeof v === 'number')) };
      }
    } catch {
      // first use, or an unreadable file: start counting from now
    }
    if (!marks) {
      // Everything before the IDE was first opened counts as read, as on the Cloud.
      marks = { since: this.now(), reads: {} };
      await this.saveMarks(marks);
    }
    this.marks = marks;
    return marks;
  }

  private async saveMarks(marks: ReadMarks): Promise<void> {
    await fs.mkdir(path.dirname(this.readsFile), { recursive: true });
    await atomicWriteJson(this.readsFile, marks);
  }

  /**
   * `GET /conversations/agents`: every agent on this computer, newest conversation first.
   *
   * @returns The agents
   */
  async listAgents(): Promise<LocalConversationAgent[]> {
    const [roster, marks] = await Promise.all([this.deps.roster(), this.readMarks()]);
    const latest = this.store.latestByAgent();
    const prefix = `${this.deps.instanceId}:`;
    const names = new Map<string, string | undefined>();
    for (const a of roster.agents) {
      const session = localAgentSession(a.agentSession);
      if (session && (!names.has(session) || !names.get(session))) names.set(session, a.displayName);
    }
    // An agent that has left the roster still has its conversation.
    for (const key of latest.keys()) {
      const session = key.slice(prefix.length);
      if (key.startsWith(prefix) && session && !names.has(session)) names.set(session, undefined);
    }
    const awake = roster.awake?.map(localAgentSession);
    const C = IDE_LOCAL_CONSTANTS;
    const out: LocalConversationAgent[] = [...names].map(([agentSession, displayName]) => {
      const agentKey = `${prefix}${agentSession}`;
      const last = latest.get(agentKey);
      return {
        agentKey,
        instanceId: this.deps.instanceId,
        deviceName: roster.deviceName || this.deps.instanceId,
        agentSession,
        displayName: displayName || agentSession,
        machinePresence: 'online',
        machineOnline: true,
        awake: awake ? awake.includes(agentSession) : null,
        ingest: true,
        talk: true,
        lastMessage: last
          ? {
              textPreview: previewOf(last.text, last.senderKind),
              at: last.createdAt,
              source: last.source,
              senderKind: last.senderKind,
            }
          : null,
        readAt: new Date(Math.max(marks.since, marks.reads[agentKey] ?? 0)).toISOString(),
      };
    });
    return out.sort((a, b) => {
      const at = a.lastMessage?.at ?? '';
      const bt = b.lastMessage?.at ?? '';
      if (at !== bt) return at < bt ? 1 : -1;
      return a.displayName.localeCompare(b.displayName);
    });
  }

  /**
   * `POST /conversations/agents/:agentKey/read`: the owner has read up to a time.
   *
   * @param agentKey - The conversation
   * @param at - Epoch ms (never later than now, never moved back)
   * @returns Where the mark is now
   */
  async markRead(agentKey: string, at: number): Promise<{ readAt: string }> {
    const marks = await this.readMarks();
    const upTo = Math.min(Math.floor(at), this.now());
    if (upTo > (marks.reads[agentKey] ?? 0)) {
      marks.reads[agentKey] = upTo;
      await this.saveMarks(marks);
    }
    return { readAt: new Date(marks.reads[agentKey] ?? upTo).toISOString() };
  }

  /**
   * `POST /conversations/agents/:agentKey/messages`: the owner says something
   * to an agent. Recorded and handed over exactly as a Cloud Talk message is
   * once this computer has fetched it.
   *
   * @param agentKey - `<instanceId>:<agentSession>`
   * @param input - Validated send
   * @returns The stored message and `sent`
   * @throws LocalTalkError with the Cloud's status and code when refused
   */
  async send(
    agentKey: string,
    input: { text: string; clientMessageId: string },
  ): Promise<{ message: LocalConversationMessage; status: 'sent' }> {
    const replay = (message: LocalConversationMessage): { message: LocalConversationMessage; status: 'sent' } => {
      if (message.agentKey !== agentKey) {
        throw new LocalTalkError(400, 'invalid_request', 'clientMessageId was already used for a message to another agent');
      }
      return { message, status: 'sent' };
    };
    const existing = this.store.findByClientMessageId(input.clientMessageId);
    if (existing) return replay(existing);

    const prefix = `${this.deps.instanceId}:`;
    const agentSession = agentKey.startsWith(prefix) ? agentKey.slice(prefix.length) : '';
    const roster = await this.deps.roster();
    if (!agentSession || !roster.agents.some((a) => localAgentSession(a.agentSession) === agentSession)) {
      throw new LocalTalkError(404, 'agent_not_found', 'No agent with that key on this account');
    }

    let recorded: ReturnType<typeof recordCloudTalkTurn>;
    try {
      recorded = recordCloudTalkTurn(this.deps.chat, {
        // Only this computer's owner can hold the token this route asks for.
        ownerVerified: true,
        agentSession,
        text: input.text,
        clientMessageId: input.clientMessageId,
        ownerUserId: this.ownerUserId,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new LocalTalkError(500, 'internal', `Could not record the message on ${roster.deviceName || 'this computer'}: ${reason}`);
    }
    // The chat service's event has already brought it in; read it again if it did not.
    const message = this.store.get(recorded.message.id) ?? this.sync(recorded.message.id);
    if (!message) throw new LocalTalkError(500, 'internal', 'The message was recorded but could not be read back');
    if (recorded.deduped) return replay(message);

    this.logger.info('Message from the local IDE received', { agentSession });
    void (async () => {
      try {
        const channel = this.deps.chat.getChannel(recorded.channelId, { userId: this.ownerUserId, source: 'oss' });
        await this.deps.deliver(channel, recorded.message);
      } catch (error) {
        // Recorded (so it shows as delivered), but the agent was not paged.
        this.logger.warn('Message from the local IDE recorded but not handed to the agent', {
          agentSession,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return { message, status: 'sent' };
  }
}
