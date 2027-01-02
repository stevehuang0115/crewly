/**
 * Open items — Crewly tracks what agents promise and ask the owner in their
 * replies, so nothing is silently dropped (specs/2026-10-01-reply-open-items.md).
 *
 * Incident (TKT-185, 2026-10-01): in #book-publish Atlas told the owner "Kai is
 * going through the four episodes… 明天中午给我，我核过以后挑最有用的几条发你"
 * and asked "第 13 章「互评当体检用」这个读法，你同意吗？". The ticket was already
 * closed. Kai finished at 18:14 and Atlas verified it, but nobody delivered
 * it and Atlas went idle; the question was never tracked.
 *
 * Now, for every agent message in a ticket's conversation:
 *
 * - **Extract** commitments and owner questions (rules, {@link extractOpenItems}).
 * - **Hold the ticket open**: items live on `Request.openItems`; while one is
 *   active the ticket is `awaiting_followup` (RequestService gates `done`).
 * - **Commitments**: a follow-up WorkItem for the agent, due at the parsed
 *   time; the delegated child work is linked; when that work is finished
 *   before the agent delivers, the agent is woken at once ("the work you
 *   promised the owner is ready — deliver it now"); past the due time the
 *   agent is nudged once, then the owner is told in the thread what is late
 *   and why; the agent's next post in the thread once the work is ready
 *   marks it delivered.
 * - **Questions**: a decision card in the same thread, asked as the agent,
 *   with options and a default derived from its words ({@link deriveQuestionCard});
 *   answers reach the agent through the decision flow. No second card when
 *   the agent already asked the same thing with ask-owner.
 *
 * Collaborators are injected ({@link OpenItemsDeps}); `open-items.wiring.ts`
 * connects the real ones.
 *
 * @module services/open-items/open-items.service
 */

import { brand } from '../../../../config/brand.js';
import { isDriveModeRow } from '../drive/drive-row.utils.js';
import { DECISION_CONSTANTS, OPEN_ITEMS_CONSTANTS, ORCHESTRATOR_SESSION_NAME, REPLY_ROUTING_CONSTANTS, SLACK_THREAD_KEY_CONSTANTS, TICKET_CONSTANTS } from '../../constants.js';
import { RequestStillHasOpenChildrenError } from '../v3/request.service.js';
import { isInterim } from '../slack/slack-typing-placeholder.service.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import type { Request } from '../../types/v2/request.types.js';
import { TERMINAL_WORK_ITEM_STATUSES, type WorkItem } from '../../types/v2/work-item.types.js';
import { ACTIVE_OPEN_ITEM_STATUSES, type RequestOpenItem } from '../../types/v2/open-item.types.js';
import type { DecisionSource, OwnerDecision } from '../../types/decision.types.js';
import { formatTicketNumber } from '../../types/v2/ticket.types.js';
import { readProjectTicketLink } from '../../types/project-ticket.types.js';
import { estimateDue, extractOpenItems, extractOwnerDecisionQuestions, parseDue, type ExtractedQuestion } from './open-item-extractor.js';
import { deriveEitherOrCard, deriveQuestionCard, groupEitherOr, isTooVague, questionContextBlocks, questionSimilarity, type DerivedQuestionCard } from './open-item-card.js';
import { formatWhen } from '../decisions/decision-card.js';
import { AgentPromptReferenceService, type ReplyReference } from '../orc/agent-prompt-reference.service.js';
import { withQueueMeta } from '../messaging/queue-priority.js';
import { parseSlackThreadKey } from '../slack/slack-thread-key.js';
import { slackArchiveLink } from '../decisions/ticket-thread-store.js';
import { isStaleCommitment, staleCommitmentNotice, supersededReason } from './stale-commitment.js';
import { isPastReminderCutoff, leadStaleNotice, reminderFooter } from '../orc/harness-reminder.js';
import { gateVerdict, siblingQuestion, type GateVerdict } from './open-item-gate.js';
import { questionCardSkipReason } from './question-card-gate.js';
import { canonicalAgentSession } from '../../utils/orchestrator-alias.utils.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The chat-v2 message fields the service reads. */
export interface OpenItemsChatMessage {
  id: string;
  channelId: string;
  senderType: string;
  senderId: string;
  content: string;
  threadId?: string;
  /** Epoch ms (defaults to now) */
  createdAt?: number;
  metadata?: Record<string, unknown>;
}

/**
 * The message with its sender named by session: the orchestrator's display
 * name becomes `ORCHESTRATOR_SESSION_NAME`, any other sender stays as posted.
 *
 * @param message - A chat-v2 row
 * @returns The same row, or a copy whose senderId is the orchestrator's session
 */
export function withCanonicalSender<T extends Pick<OpenItemsChatMessage, 'senderId'>>(message: T): T {
  const senderId = canonicalAgentSession(message.senderId);
  return senderId === message.senderId ? message : { ...message, senderId };
}

/** Where a request's conversation lives in Slack, when it does. */
export interface OpenItemsSlackPlace {
  slackChannelId: string;
  threadTs: string;
}

/** Input to create a commitment's follow-up WorkItem. */
export interface FollowUpInput {
  request: Request;
  item: RequestOpenItem;
  /** Slack thread of the conversation, when it has one */
  place: OpenItemsSlackPlace | null;
}

/** Input to card a question. */
export interface QuestionCardInput {
  request: Request;
  item: RequestOpenItem;
  card: DerivedQuestionCard;
  place: OpenItemsSlackPlace | null;
  /** `backfill` when the backfill cards an old reply */
  source?: DecisionSource;
}

/** Collaborators. */
export interface OpenItemsDeps {
  requests: {
    getById(id: string): Promise<Request | null>;
    listAll(): Promise<Request[]>;
    update(id: string, updates: Parameters<import('../v3/request.service.js').RequestService['update']>[1]): Promise<Request>;
  };
  /** Every WorkItem in the pool */
  listWorkItems: () => Promise<WorkItem[]>;
  /** Messages of the request's chat thread, oldest first (re-checked for a delivery already posted) */
  threadPosts?: (request: Request) => Promise<OpenItemsChatMessage[]>;
  /** Queue the follow-up WorkItem (held until delivered); returns its id */
  createFollowUp?: (input: FollowUpInput) => Promise<string | null>;
  /** Close the follow-up WorkItem: `delivered` → done, else cancelled */
  closeFollowUp?: (workItemId: string, outcome: 'delivered' | 'cancelled', reason: string) => Promise<void>;
  /** The agent stated an estimate after the promise: move the follow-up WorkItem's due time (crewly#1360) */
  updateFollowUpDue?: (workItemId: string, due: Date) => Promise<void>;
  /** Decisions the agent asked recently (for the ask-owner dedupe) */
  recentDecisionsBy?: (agent: string, sinceMs: number) => Promise<OwnerDecision[]>;
  /** Post a card for a question; returns the decision */
  askQuestion?: (input: QuestionCardInput) => Promise<OwnerDecision | null>;
  /** Withdraw a question's card (the ticket was cancelled) */
  cancelQuestion?: (decisionId: string, note: string) => Promise<void>;
  /** A question the owner skipped in this request (not asked again for 30 days) */
  skippedQuestion?: (requestId: string, agent: string, question: string) => Promise<OwnerDecision | null>;
  /** Skip a question's card (the owner skipped the open item); false when it was not pending */
  skipQuestion?: (decisionId: string) => Promise<boolean>;
  /** A decision by id (sweep catches answers a missed handler call left behind) */
  getDecision?: (decisionId: string) => Promise<OwnerDecision | null>;
  /** Deliver a note to an agent, waking it; false when it could not */
  deliverToAgent: (session: string, text: string) => Promise<boolean>;
  /** Post a note for the owner in the request's conversation */
  postOwnerNote: (request: Request, text: string) => Promise<boolean>;
  /** Tell an agent's team lead something (an item too old to remind the agent about); false when it could not */
  notifyLead?: (agentSession: string, text: string) => Promise<boolean>;
  /** Display name of an agent ("Atlas") */
  displayName?: (session: string) => Promise<string>;
  /** Names of the agent's colleagues (questions to them are not for the owner) */
  colleagueNames?: (session: string) => Promise<string[]>;
  /** The owner's Slack user id */
  ownerSlackUserId?: () => string | null;
  now?: () => Date;
  logger?: ComponentLogger;
}

/** What one extraction would add (also the backfill's dry-run row). */
export interface PlannedOpenItem {
  item: RequestOpenItem;
  /** Question: the card it would post (absent when an ask-owner card already covers it) */
  card?: DerivedQuestionCard;
  /** Question: the ask-owner decision it is linked to instead of a new card */
  linkedDecisionId?: string;
  /** Question: the owner already skipped the same question here — tracked as skipped, never carded */
  skippedDecisionId?: string;
  /**
   * Question: where the card goes instead of the request's thread (the agent
   * asked elsewhere and the ticket thread is stale); null = the agent's
   * current conversation / team channel
   */
  cardPlace?: OpenItemsSlackPlace | null;
}

/** Where a message's question cards go, and the links they carry. */
interface QuestionPlace {
  agentName: string;
  link: { url: string; isThread: boolean } | null;
  /** undefined = the request's thread */
  cardPlace?: OpenItemsSlackPlace | null;
  oldThreadLink?: string;
}

/** Thrown for open-item requests the caller must fix (HTTP 4xx). */
export class OpenItemsError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'OpenItemsError';
  }
}

/** Statuses of a child WorkItem that count as finished work. */
const CHILD_DONE = new Set(['done', 'verified']);

/** Ticket statuses the service follows (`cancelled` closes items instead). */
const FOLLOWED = new Set(['open', 'ready', 'running', 'blocked', 'waiting_confirmation', 'awaiting_followup', 'done']);

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * The Slack thread of a request's conversation (`origin.threadRef` is
 * `slack:<channel>:<ts>`).
 *
 * @param request - Request
 * @returns Place, or null for chat-only conversations
 */
export function slackPlaceOf(request: Pick<Request, 'origin'>): OpenItemsSlackPlace | null {
  const ref = request.origin?.threadRef;
  if (typeof ref !== 'string') return null;
  const m = /^slack:([CDG][A-Z0-9]+):(\d{6,}\.\d+)$/.exec(ref);
  return m ? { slackChannelId: m[1], threadTs: m[2] } : null;
}

/** Where an agent's chat message sits in Slack, read from its metadata. */
export interface AgentMessageSlackPlace {
  slackChannelId: string;
  /** Thread root ts (the message's own ts when it is a top-level post) */
  threadTs?: string;
  /** The message's own ts, when known */
  messageTs?: string;
}

/**
 * Where an agent's message was posted in Slack: `metadata.slackThreadKey`
 * (`<channel>:<threadTs>`), else `slackChannelId` + `slackThreadTs` /
 * `slackTs` (a top-level post records its own ts as `slackThreadTs`).
 *
 * @param message - chat-v2 message
 * @returns Place, or null when it was not mirrored to Slack
 */
export function agentMessageSlackPlace(message: Pick<OpenItemsChatMessage, 'metadata' | 'threadId'>): AgentMessageSlackPlace | null {
  const meta = message.metadata ?? {};
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const messageTs = str(meta.slackTs);
  const key = parseSlackThreadKey(meta[SLACK_THREAD_KEY_CONSTANTS.METADATA_KEY]);
  if (key) return { slackChannelId: key.slackChannelId, threadTs: key.threadTs, ...(messageTs ? { messageTs } : {}) };
  const channel = str(meta.slackChannelId);
  if (!channel) return null;
  const threadTs = str(meta.slackThreadTs) ?? messageTs;
  const own = messageTs ?? (!message.threadId ? threadTs : undefined);
  return { slackChannelId: channel, ...(threadTs ? { threadTs } : {}), ...(own ? { messageTs: own } : {}) };
}

/**
 * A link to an agent's message in Slack (or to its thread when the message's
 * own ts is unknown).
 *
 * @param p - Where it was posted
 * @returns The link and whether it points at the thread, or null
 */
export function agentMessageLink(p: AgentMessageSlackPlace | null): { url: string; isThread: boolean } | null {
  if (!p) return null;
  if (p.messageTs) {
    const reply = p.threadTs && p.threadTs !== p.messageTs ? `?thread_ts=${p.threadTs}&cid=${p.slackChannelId}` : '';
    return { url: `${slackArchiveLink(p.slackChannelId, p.messageTs)}${reply}`, isThread: false };
  }
  return p.threadTs ? { url: slackArchiveLink(p.slackChannelId, p.threadTs), isThread: true } : null;
}

/**
 * Whether a message is in the request's conversation.
 *
 * @param request - Ticket with a chatRef
 * @param message - chat-v2 message
 * @returns True for its thread (or its root)
 */
export function inRequestThread(request: Pick<Request, 'chatRef'>, message: Pick<OpenItemsChatMessage, 'channelId' | 'threadId' | 'id'>): boolean {
  const ref = request.chatRef;
  if (!ref || ref.channelId !== message.channelId) return false;
  const root = message.threadId ?? message.id;
  return root === ref.threadRootId || root === ref.messageId;
}

/**
 * Whether a WorkItem is bookkeeping (verify / follow-up) rather than work.
 *
 * @param wi - WorkItem
 * @returns True to ignore it as child work
 */
function isBookkeeping(wi: WorkItem): boolean {
  const meta = (wi.metadata ?? {}) as Record<string, unknown>;
  return (
    wi.type === 'review' ||
    wi.id.includes(':verify:') ||
    typeof meta.verifyOf === 'string' ||
    meta[OPEN_ITEMS_CONSTANTS.FOLLOW_UP_METADATA_KEY] !== undefined
  );
}

/**
 * Whether a WorkItem was started for this request's conversation: linked to
 * the request, or (1.20.183 origin chain) carrying its thread as its origin.
 *
 * @param wi - WorkItem
 * @param request - Request
 * @returns True when it belongs to the request
 */
function belongsTo(wi: WorkItem, request: Request): boolean {
  if (wi.requestId === request.id || request.workItemIds.includes(wi.id)) return true;
  const origin = (wi.metadata as Record<string, unknown> | undefined)?.origin as Record<string, unknown> | undefined;
  if (!origin || origin.kind !== 'owner') return false;
  if (request.chatRef && origin.chatThreadId === request.chatRef.threadRootId) return true;
  const place = slackPlaceOf(request);
  return !!place && origin.slackChannelId === place.slackChannelId && origin.threadTs === place.threadTs;
}

/**
 * Project ticket ids a promise names ("the links for CE-16 and CE-36"), upper-cased.
 * The request's own ticket label (TKT-185) is not one.
 *
 * @param text - The promise's words
 * @param request - The request the promise was made in
 * @returns Referenced ids
 */
export function projectTicketRefs(text: string, request: Request): Set<string> {
  const own = typeof request.ticketNumber === 'number' ? formatTicketNumber(request.ticketNumber).toUpperCase() : '';
  const out = new Set<string>();
  for (const m of text.matchAll(OPEN_ITEMS_CONSTANTS.PROJECT_TICKET_REF_PATTERN)) {
    const id = m[0].toUpperCase();
    if (id !== own) out.add(id);
  }
  return out;
}

/**
 * Whether a WorkItem works on one of the named project tickets.
 *
 * @param wi - WorkItem
 * @param ids - Upper-cased project ticket ids
 * @returns True when linked
 */
function namesProjectTicket(wi: WorkItem, ids: ReadonlySet<string>): boolean {
  const link = readProjectTicketLink(wi.metadata as Record<string, unknown> | undefined);
  const id = (link?.id ?? wi.projectTaskId ?? '').toUpperCase();
  return id !== '' && ids.has(id);
}

/**
 * The delegated child work a commitment waits on: WorkItems of the request
 * given to someone else, started around the promise and not already finished
 * before it.
 *
 * @param request - Request
 * @param item - Commitment
 * @param pool - Every WorkItem
 * @returns Child WorkItem ids
 */
export function childWorkFor(request: Request, item: Pick<RequestOpenItem, 'agent' | 'createdAt'> & { text?: string }, pool: readonly WorkItem[]): string[] {
  const at = Date.parse(item.createdAt);
  const from = at - OPEN_ITEMS_CONSTANTS.CHILD_LOOKBACK_MS;
  const to = at + OPEN_ITEMS_CONSTANTS.CHILD_LOOKAHEAD_MS;
  const out = new Set<string>();
  const named = projectTicketRefs(item.text ?? '', request);
  for (const wi of pool) {
    if (isBookkeeping(wi)) continue;
    // Work done outside the request: a project ticket the promise names (crewly#1037).
    if (named.size > 0 && wi.status !== 'cancelled' && namesProjectTicket(wi, named)) {
      const done = wi.completedAt ? Date.parse(wi.completedAt) : NaN;
      if (!(CHILD_DONE.has(wi.status) && Number.isFinite(done) && done < at)) out.add(wi.id);
      continue;
    }
    if (!belongsTo(wi, request)) continue;
    if (!wi.target || wi.target === item.agent) continue;
    if (wi.status === 'cancelled') continue;
    const created = Date.parse(wi.createdAt);
    if (!(created >= from && created <= to)) continue;
    const finished = wi.completedAt ? Date.parse(wi.completedAt) : NaN;
    if (CHILD_DONE.has(wi.status) && Number.isFinite(finished) && finished < at) continue;
    out.add(wi.id);
  }
  return [...out];
}

/**
 * Whether every child of a commitment is finished (cancelled ones ignored).
 *
 * @param ids - Child ids
 * @param pool - Every WorkItem
 * @returns `ready` with the latest finish time, or not ready (with what is left)
 */
export function childrenState(ids: readonly string[], pool: readonly WorkItem[]): { ready: boolean; finishedAt?: string; pending: WorkItem[]; done: WorkItem[] } {
  const byId = new Map(pool.map((w) => [w.id, w]));
  const pending: WorkItem[] = [];
  const done: WorkItem[] = [];
  let latest = 0;
  for (const id of ids) {
    const wi = byId.get(id);
    if (!wi || wi.status === 'cancelled') continue;
    if (CHILD_DONE.has(wi.status)) {
      done.push(wi);
      latest = Math.max(latest, Date.parse(wi.completedAt ?? '') || 0);
    } else {
      pending.push(wi);
    }
  }
  const ready = done.length > 0 && pending.length === 0;
  return { ready, ...(ready && latest > 0 ? { finishedAt: new Date(latest).toISOString() } : {}), pending, done };
}

/**
 * Whether two items are the same thing said once: same message, or the same
 * words by the same agent within {@link OPEN_ITEMS_CONSTANTS.DUPLICATE_WINDOW_MS}.
 *
 * @param a - Item
 * @param b - Item
 * @returns True for a duplicate
 */
export function isSameItem(a: Pick<RequestOpenItem, 'sourceMessageId' | 'text' | 'agent' | 'createdAt'>, b: Pick<RequestOpenItem, 'sourceMessageId' | 'text' | 'agent' | 'createdAt'>): boolean {
  if (a.text !== b.text) return false;
  if (a.sourceMessageId === b.sourceMessageId) return true;
  return a.agent === b.agent && Math.abs(Date.parse(a.createdAt) - Date.parse(b.createdAt)) <= OPEN_ITEMS_CONSTANTS.DUPLICATE_WINDOW_MS;
}

/** Whether the owner's message agrees ("可以", "同意", "ok", "go ahead", 👍) and does not hold back. */
export function isApproval(text: string): boolean {
  const t = text.replace(/<@[A-Z0-9]+>/g, ' ').trim().toLowerCase();
  if (!t || t.length > 120) return false;
  if (/不(?:行|可以|同意|好|要|用|必)|别|先别|等等|再想想|\bno\b|don'?t|\bwait\b|\bhold\b|\bstop\b|不对/.test(t)) return false;
  return /^(?:ok|okay|yes|yep|yeah|sure|go|go ahead|approved?|lgtm|agreed?|👍|✅|可以|好的?|行|同意|没问题|批准|确认|通过|发吧|做吧|开始吧?|就这样|按你说的)/u.test(t) || /(?:可以|同意|没问题|go ahead|approved?)[。！!.\s]*$/u.test(t);
}

/**
 * Kinds of deliverable a promise can name; a post delivers such a promise
 * only with a link, an attachment, or the same kind of thing named.
 */
const DELIVERABLE_FAMILIES: ReadonlyArray<readonly string[]> = [
  ['预览', 'preview'],
  ['pdf'],
  ['链接', 'link', 'url'],
  ['报告', 'report'],
  ['结论', 'conclusion', 'finding'],
  ['文章', 'article', '稿', 'draft'],
  ['名单', 'list'],
  ['截图', 'screenshot', 'image'],
  ['文件', 'file', '附件', 'attachment', '表格', 'sheet'],
];

/** A post that only acknowledges or reports progress — not a delivery. */
const NOT_A_DELIVERY = /^\s*(?:(?:收到|好的?|ok(?:ay)?|got it|on it|嗯+|明白)[\s，,。.!！~]*$|(?:在做|正在|还在|马上|稍等|working on|still working|in progress))/i;

/**
 * Whether a post carries the very thing a promise names: the promise is of a
 * deliverable (link, file, preview…) and the post has a link or attachment.
 *
 * @param promise - The commitment's words
 * @param message - The post
 * @returns True when it hands the thing over
 */
export function carriesPromisedThing(promise: string, message: Pick<OpenItemsChatMessage, 'content' | 'metadata'>): boolean {
  const p = promise.toLowerCase();
  if (!DELIVERABLE_FAMILIES.some((f) => f.some((w) => p.includes(w)))) return false;
  const meta = message.metadata ?? {};
  const text = message.content ?? '';
  return (
    /https?:\/\/\S+/i.test(text) ||
    (Array.isArray(meta.attachments) && meta.attachments.length > 0) ||
    (Array.isArray(meta.files) && meta.files.length > 0) ||
    /\[file uploaded:/i.test(text)
  );
}

/** Words on a line that hand a thing over: a link, a file, "here it is", or a colon with the content below. */
const HANDS_OVER = /https?:\/\/|\[file uploaded:|写好了|写完了|做好了|如下|见下|全文|附上|见附件|(?:在|放)(?:这里|下面)|[：:][*_\s]*$|\bhere(?:'s| is)\b|\battached\b|\bbelow\b|\bis ready\b/i;

/** Words that make a line about later, unless it links the thing. */
const STILL_LATER = /给你看|前发|稍后|之后发|晚点|\bwill\b|\blater\b|\btomorrow\b/i;

/** Time and filler character pairs that any two messages may share. */
const COMMON_PAIRS = new Set(['今天', '明天', '后天', '晚上', '上午', '下午', '中午', '美东', '我们', '你们', '他们', '自己', '一个', '一件', '这里', '这个', '那个', '什么', '可以', '一下', '给你', '你看', '周一', '周二', '周三', '周四', '周五', '周六', '周日']);

/** The topic words of a text: adjacent Chinese character pairs and Latin words of 4+ letters. */
function topicTerms(s: string): Set<string> {
  const terms = new Set<string>((s.toLowerCase().match(/[a-z]{4,}/g) ?? []));
  for (const run of s.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) {
      const pair = run.slice(i, i + 2);
      if (!COMMON_PAIRS.has(pair)) terms.add(pair);
    }
  }
  return terms;
}

/**
 * Whether a post is the delivery of another promise the same message made and
 * not of this one (CREW-2066). It fits a sibling (two or more topic words that
 * only the sibling has) and has no line that names this promise's thing and
 * hands it over. A promise that names no deliverable is left to the other rules.
 *
 * @param item - The promise being checked
 * @param message - The post
 * @returns True when the post delivers a sibling only
 */
export function deliversSiblingOnly(
  item: Pick<RequestOpenItem, 'text' | 'siblingTexts'>,
  message: Pick<OpenItemsChatMessage, 'content' | 'metadata'>,
): boolean {
  if (!item.siblingTexts?.length || message.metadata?.[REPLY_ROUTING_CONSTANTS.DELIVERS_TICKET_METADATA_KEY]) return false;
  const own = item.text.toLowerCase();
  const things = DELIVERABLE_FAMILIES.filter((f) => f.some((w) => own.includes(w))).flat();
  if (things.length === 0) return false;
  const post = topicTerms(message.content ?? '');
  const ownTerms = topicTerms(item.text);
  const fitsSibling = item.siblingTexts.some((s) => [...topicTerms(s)].filter((w) => !ownTerms.has(w) && post.has(w)).length >= 2);
  if (!fitsSibling) return false;
  return !(message.content ?? '').split('\n').some((line) => {
    const l = line.toLowerCase();
    if (!things.some((w) => l.includes(w)) || !HANDS_OVER.test(line)) return false;
    return /https?:\/\//i.test(line) || !STILL_LATER.test(line);
  });
}

/**
 * Whether a post plausibly fulfils a promise (specs/2026-10-02-harness-owned-routing.md §5):
 * the harness marked it as the ticket's delivery; or, for a promise of a
 * deliverable (preview, PDF, link, report, file…), it carries a link, an
 * attachment or names the same kind of thing; or, for a plain promise, it
 * is a substantive post — not an ack, a progress line, or only a question.
 *
 * @param promise - The commitment's words
 * @param message - The post
 * @returns True when it can be the delivery
 */
export function plausiblyFulfils(promise: string, message: Pick<OpenItemsChatMessage, 'content' | 'metadata'>): boolean {
  const meta = message.metadata ?? {};
  if (meta[REPLY_ROUTING_CONSTANTS.DELIVERS_TICKET_METADATA_KEY]) return true;
  const text = (message.content ?? '').trim();
  if (!text) return false;
  const hasLink = /https?:\/\/\S+/i.test(text) || /<https?:[^>]+>/i.test(text);
  const hasAttachment =
    (Array.isArray(meta.attachments) && meta.attachments.length > 0) ||
    (Array.isArray(meta.files) && meta.files.length > 0) ||
    /\[file uploaded:/i.test(text);
  const p = promise.toLowerCase();
  const t = text.toLowerCase();
  const families = DELIVERABLE_FAMILIES.filter((f) => f.some((w) => p.includes(w)));
  if (families.length > 0) {
    return hasLink || hasAttachment || families.some((f) => f.some((w) => t.includes(w)));
  }
  if (hasLink || hasAttachment) return true;
  if (NOT_A_DELIVERY.test(text)) return false;
  // Only a question back ("where should I send it?") is not the delivery.
  const sentences = text.split(/[。.!！\n]+/).map((x) => x.trim()).filter(Boolean);
  if (sentences.length > 0 && sentences.every((x) => /[?？]$/.test(x))) return false;
  return text.length >= OPEN_ITEMS_CONSTANTS.MIN_DELIVERY_CHARS;
}

/** Named people / tools a promise mentions (Nova, Vera, CDC…). */
function namesIn(s: string): Set<string> {
  return new Set((s.match(/\b[A-Z][A-Za-z]{2,}\b/g) ?? []).map((n) => n.toLowerCase()));
}

const DELIVERABLE_NOUNS = ['预览', 'preview', 'pdf', '报告', '结论', '文章', '稿', '名单', 'report', 'draft'];

/**
 * Whether two commitments are the same promise: the same words, or — from the
 * same agent within {@link OPEN_ITEMS_CONSTANTS.PROMISE_DUPLICATE_WINDOW_MS} —
 * very similar words, or the same deliverable (same person named and the same
 * kind of thing handed over).
 *
 * @param a - One item
 * @param b - The other
 * @returns True for one promise said twice
 */
export function isSamePromise(a: RequestOpenItem, b: RequestOpenItem): boolean {
  if (a.type !== 'commitment' || b.type !== 'commitment') return false;
  if (isSameItem(a, b)) return true;
  if (a.agent !== b.agent || Math.abs(Date.parse(a.createdAt) - Date.parse(b.createdAt)) > OPEN_ITEMS_CONSTANTS.PROMISE_DUPLICATE_WINDOW_MS) return false;
  if (questionSimilarity(a.text, b.text) >= OPEN_ITEMS_CONSTANTS.SAME_QUESTION_SIMILARITY) return true;
  const na = namesIn(a.text);
  const shared = [...namesIn(b.text)].some((n) => na.has(n));
  const la = a.text.toLowerCase();
  const lb = b.text.toLowerCase();
  return shared && DELIVERABLE_NOUNS.some((w) => la.includes(w) && lb.includes(w));
}

/**
 * Clip for a one-line mention.
 *
 * @param s - Text
 * @param max - Max characters
 * @returns Clipped
 */
function short(s: string, max = 120): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The reference a follow-up prompt names (specs/2026-10-02-harness-owned-routing.md §4).
 *
 * @param request - Request
 * @param item - Commitment
 * @returns The ticket (and follow-up work item) the agent answers about
 */
export function followUpReference(request: Request, item: Pick<RequestOpenItem, 'workItemId'>): ReplyReference {
  return {
    ...(typeof request.ticketNumber === 'number' ? { ticket: formatTicketNumber(request.ticketNumber) } : {}),
    ...(item.workItemId ? { workItemId: item.workItemId } : {}),
  };
}

/**
 * The exact command a follow-up prompt tells the agent to run — a reference,
 * never a raw thread key (the harness finds the thread).
 *
 * @param ref - Follow-up reference
 * @returns Command text
 */
export function followUpCommand(ref: ReplyReference): string {
  if (ref.ticket) return `reply --ticket ${ref.ticket} "<your message>"`;
  if (ref.workItemId) return `reply --work-item ${ref.workItemId} "<your message>"`;
  return 'reply "<your message>"';
}

/**
 * How to close a follow-up whose result the owner already has.
 *
 * @param ref - Follow-up reference
 * @returns A sentence with the command, or '' without a ticket number
 */
export function alreadyDeliveredHint(ref: ReplyReference, itemId: string): string {
  return ref.ticket
    ? ` If you already delivered it, do not post again: run ${deliveredCommand(ref.ticket, '<message id of that post>', itemId)}.`
    : '';
}

/**
 * The command that closes one promise by naming its delivered post.
 *
 * @param ticket - `TKT-185`, or the request id
 * @param messageId - The delivering post
 * @param itemId - The promise
 * @returns Command text
 */
function deliveredCommand(ticket: string, messageId: string, itemId: string): string {
  return `reply --ticket ${ticket} --none --delivered ${messageId} --item ${itemId}`;
}

/**
 * The ticket's display id.
 *
 * @param request - Request
 * @returns `TKT-185`, else the id prefix
 */
function ticketLabel(request: Request): string {
  return typeof request.ticketNumber === 'number' ? formatTicketNumber(request.ticketNumber) : request.id.slice(0, 8);
}

export { isStaleCommitment, staleCommitmentNotice, supersededReason };

/** An owner promise still owed, as the restart path needs it. */
export interface OwedCommitment {
  /** Agent that promised */
  sessionName: string;
  /** Ticket label (TKT-194), when the request has one */
  ticket?: string;
  /** The promise */
  text: string;
  /** Request holding it */
  requestId: string;
  /** The open item */
  itemId: string;
  /** When it was due (ISO) */
  due?: string;
  /** When it was promised (ISO) */
  createdAt?: string;
}

/**
 * Promises a restart should act on: past due, never nudged and never
 * reminded after a restart, on requests that are not done or cancelled
 * (specs/2026-10-02-restart-busy-and-resume.md). Not-yet-due promises are left
 * alone (the sweep acts when they come due), and nudged / overdue ones belong
 * to the sweep, so a restart never adds a second nudge.
 *
 * @param requests - Every request
 * @param now - Clock
 * @returns One entry per such commitment
 */
export function owedCommitments(requests: readonly Request[], now: Date = new Date()): OwedCommitment[] {
  const out: OwedCommitment[] = [];
  for (const r of requests) {
    if (r.status === 'done' || r.status === 'cancelled') continue;
    for (const i of r.openItems ?? []) {
      if (i.type !== 'commitment' || (i.status !== 'open' && i.status !== 'ready')) continue;
      if (!i.agent || i.nudgedAt || i.restartRemindedAt) continue;
      // Already answered / done since: not owed (stale ones are re-checked, never replayed blindly).
      if (supersededReason(r, i, now)) continue;
      const due = i.due ? Date.parse(i.due) : NaN;
      if (!Number.isFinite(due) || due > now.getTime()) continue;
      out.push({
        sessionName: i.agent,
        ...(typeof r.ticketNumber === 'number' ? { ticket: formatTicketNumber(r.ticketNumber) } : {}),
        text: i.text,
        requestId: r.id,
        itemId: i.id,
        ...(i.due ? { due: i.due } : {}),
        createdAt: i.createdAt,
      });
    }
  }
  return out;
}

/**
 * Record that a restart reminder was sent for a commitment. It counts as the
 * one nudge: the sweep then moves on to the owner note, never nudging again.
 * Re-reads the request first; returns false when the sweep nudged it already.
 *
 * @param requests - Request store
 * @param requestId - Request
 * @param itemId - Commitment
 * @param at - When the reminder goes out
 * @returns True when the reminder should be (and is now recorded as) sent
 */
export async function markRestartReminded(
  requests: Pick<OpenItemsDeps['requests'], 'getById' | 'update'>,
  requestId: string,
  itemId: string,
  at: Date = new Date(),
): Promise<boolean> {
  const r = await requests.getById(requestId);
  const item = r?.openItems?.find((i) => i.id === itemId);
  if (!r || !item || item.nudgedAt || item.restartRemindedAt || (item.status !== 'open' && item.status !== 'ready')) return false;
  const iso = at.toISOString();
  await requests.update(requestId, {
    openItems: (r.openItems ?? []).map((i) => (i.id === itemId ? { ...i, status: 'overdue' as const, nudgedAt: iso, restartRemindedAt: iso } : i)),
  });
  return true;
}

/** Deliverables an interim promise must name (a doc, a plan, a link…), not just "I'll get back to you". */
const INTERIM_DELIVERABLE =
  /方案|文档|文件|报告|结论|清单|名单|预览|截图|表格|稿|文章|代码|数据|计划|设计|总结|分析|链接|附件|pdf|\bdoc(?:ument)?s?\b|\bplan\b|\breport\b|\bdraft\b|\blink\b|\bfile\b|\bsheet\b|spreadsheet|\blist\b|screenshot|preview|proposal|summary|write-?up|\bPR\b|pull request|numbers|figures/iu;

/** "I'll report back / get back to you" — status, not a deliverable. */
const REPORT_BACK =
  /report(?:ing)? back|get(?:ting)? back to (?:you|u)|circle back|follow(?:ing)? up|update you|keep you (?:posted|updated)|let you know|回复(?:你|您)|回(?:你|您)(?:一?[句声下])?|答复|告诉(?:你|您)|汇报|同步给(?:你|您)|跟(?:你|您)说|反馈/giu;

/**
 * Whether a commitment from an interim note is worth tracking: an explicit
 * time and a concrete deliverable. "On it, I'll report back" and "稍后回复你"
 * are not: they could never be delivered (PR #1013 review).
 *
 * @param item - The planned commitment
 * @returns True to track it
 */
export function isConcreteInterimPromise(item: Pick<RequestOpenItem, 'text' | 'dueSource'>): boolean {
  if (item.dueSource !== 'text') return false;
  const withoutReportBack = item.text.replace(REPORT_BACK, ' ');
  return INTERIM_DELIVERABLE.test(withoutReportBack);
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Tracks commitments and questions on Requests. See module docs.
 */
export class OpenItemsService {
  private static instance: OpenItemsService | null = null;
  private readonly logger: ComponentLogger;
  /** Why the last sweep of a request failed, by request id: the same reason is logged once. */
  private readonly sweepFailures = new Map<string, string>();
  /** Requests whose close waits on open child work, by the children last named (said once) */
  private readonly heldCloses = new Map<string, string>();
  private readonly now: () => Date;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;

  /**
   * @param deps - Collaborators
   */
  constructor(private readonly deps: OpenItemsDeps) {
    this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('OpenItems');
    this.now = deps.now ?? (() => new Date());
  }

  /** @returns The process-wide instance, or null before wiring */
  static getInstance(): OpenItemsService | null {
    return OpenItemsService.instance;
  }

  /** @param service - Instance to install (null clears) */
  static setInstance(service: OpenItemsService | null): void {
    OpenItemsService.instance = service;
  }

  /** Start the periodic sweep. */
  start(): void {
    if (this.timer) return;
    void this.backfillWaitingPromises({ apply: true }).catch((err) => this.logger.warn('Waiting promises backfill failed', { error: errText(err) }));
    this.timer = setInterval(() => {
      void this.sweep().catch((err) => this.logger.warn('Open-items sweep failed', { error: errText(err) }));
    }, OPEN_ITEMS_CONSTANTS.SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  /** Stop the sweep. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One change at a time (a chat message, a WorkItem event and the sweep may
   * touch the same request).
   */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * {@link markRestartReminded}, serialized with every other change to the
   * same requests (the sweep may be nudging the same promise).
   *
   * @param requestId - Request
   * @param itemId - Commitment
   * @returns True when the reminder should be (and is now recorded as) sent
   */
  markRestartReminded(requestId: string, itemId: string): Promise<boolean> {
    return this.serial(() => markRestartReminded(this.deps.requests, requestId, itemId, this.now()));
  }

  /**
   * The stall watcher took a step for a commitment (crewly#1363): stamp it on
   * the item so the sweep does not repeat it — `agent` → `stallNudgedAt`,
   * `lead` → `leadNotifiedAt`, `owner` → `ownerNotifiedAt`. An item that is
   * no longer active is left alone. Serialized with every other change.
   *
   * @param requestId - Request
   * @param itemId - Commitment
   * @param step - Which rung of the ladder fired
   * @param at - When
   * @returns True when the item was stamped
   */
  recordStallStep(requestId: string, itemId: string, step: 'agent' | 'lead' | 'owner', at: Date = this.now()): Promise<boolean> {
    return this.serial(async () => {
      const r = await this.deps.requests.getById(requestId);
      const item = r?.openItems?.find((i) => i.id === itemId);
      if (!r || !item || !ACTIVE_OPEN_ITEM_STATUSES.has(item.status)) return false;
      const iso = at.toISOString();
      const patch: Partial<RequestOpenItem> =
        step === 'agent' ? { stallNudgedAt: iso } : step === 'lead' ? { leadNotifiedAt: iso } : { ownerNotifiedAt: iso, status: 'overdue' };
      await this.deps.requests.update(requestId, { openItems: (r.openItems ?? []).map((i) => (i.id === itemId ? { ...i, ...patch } : i)) });
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Agent replies
  // -------------------------------------------------------------------------

  /**
   * The ticket an agent message belongs to: the one whose thread it is in
   * (any status but cancelled, closed within the lookback), else — for a
   * top-level message — the newest open ticket in that channel the agent is
   * answering.
   *
   * @param message - chat-v2 message
   * @param all - Every request
   * @returns The request, or null
   */
  findRequestFor(message: OpenItemsChatMessage, all: readonly Request[]): Request | null {
    const since = this.now().getTime() - OPEN_ITEMS_CONSTANTS.LOOKBACK_MS;
    const at = message.createdAt ?? this.now().getTime();
    const tickets = all
      .filter((r) => typeof r.ticketNumber === 'number' && !!r.chatRef && FOLLOWED.has(r.status) && Date.parse(r.updatedAt) >= since)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    // Several tickets can share one thread (follow-up asks): the message
    // belongs to the newest one opened before it — the open one first.
    const sharing = tickets.filter((r) => inRequestThread(r, message));
    const openedBefore = sharing.filter((r) => Date.parse(r.createdAt) <= at);
    const inThread = openedBefore.length > 0 ? openedBefore : sharing;
    if (inThread.length > 0) return inThread.find((r) => r.status !== 'done') ?? inThread[0];
    if (message.threadId) return null;
    return (
      tickets.find(
        (r) =>
          r.chatRef?.channelId === message.channelId &&
          r.status !== 'done' &&
          (r.assignee === message.senderId || r.reply?.by === message.senderId),
      ) ?? null
    );
  }

  /**
   * An agent posted in chat-v2: mark what it delivered, and track what it
   * newly promised or asked.
   *
   * @param message - The message
   * @returns The request it changed, or null
   */
  async onAgentMessage(posted: OpenItemsChatMessage): Promise<Request | null> {
    // The orchestrator's rows carry its display name ("Orchestrator") as
    // senderId: its items and cards must name its session, or the owner's
    // answer is queued for a session that does not exist (D-952, 2026-10-26).
    const message = withCanonicalSender(posted);
    if (message.senderType === 'user') return this.onOwnerMessage(message);
    if (message.senderType !== 'agent' || !message.content?.trim()) return null;
    // An interim note ("got it — here is my plan, the doc in ~30 min") is not
    // the reply and delivers nothing (deliveredBy refuses it), but it is
    // exactly where agents promise things: read it for commitments only.
    // Skipping it entirely lost Eve's promise on TKT-194 (2026-10-02).
    const interim = isInterim(message);
    return this.serial(async () => {
      const all = await this.deps.requests.listAll();
      const request = this.findRequestFor(message, all);
      if (!request) return null;
      const at = new Date(message.createdAt ?? this.now().getTime());
      const pool = await this.deps.listWorkItems().catch(() => [] as WorkItem[]);
      // Drive mode (specs/2026-10-08-drive-mode.md §7): a spoken answer is a
      // live conversation, not something to track; its recap closes it —
      // only a recap that names a next step is read for new items.
      const drive = isDriveModeRow(message);
      const driveRecap = drive && message.metadata?.driveRecap === true;
      const recapNextStep = driveRecap && message.metadata?.driveNextStep === true;
      // From an interim note: only timed promises of a concrete deliverable.
      const planned = (drive && !recapNextStep ? [] : await this.plan(request, message, at, { live: true }))
        .filter((p) => !interim || (p.item.type === 'commitment' && isConcreteInterimPromise(p.item)))
        .map((p) => (interim ? { ...p, item: { ...p.item, fromInterim: true } } : p));
      let items = [...(request.openItems ?? [])];
      let changed = false;

      // Deliveries first: this post may be what an earlier promise was waiting for.
      // A Drive mode recap with nothing pending delivers every open promise of the agent.
      const delivered =
        driveRecap && !recapNextStep
          ? items
              .filter((i) => i.type === 'commitment' && i.agent === message.senderId && ACTIVE_OPEN_ITEM_STATUSES.has(i.status) && i.status !== 'waiting_owner')
              .map((i) => ({ ...i, status: 'delivered' as const, closedAt: at.toISOString(), closedReason: `Drive mode recap: nothing pending (message ${message.id})` }))
          : this.deliveries(items, message, at, pool);
      for (const d of delivered) {
        items = items.map((i) => (i.id === d.id ? d : i));
        changed = true;
        if (d.workItemId) await this.closeFollowUp(d.workItemId, 'delivered', `Delivered to the owner (message ${message.id})`);
        this.logger.info('Commitment delivered', { tkt: ticketLabel(request), item: d.id, by: message.senderId });
      }

      // "预计一小时左右" a minute after an undated promise: the estimate dates it.
      for (const e of this.estimates(items, message, at, planned)) {
        items = items.map((i) => (i.id === e.id ? e : i));
        changed = true;
        if (e.workItemId) await this.deps.updateFollowUpDue?.(e.workItemId, new Date(e.due!)).catch((err) => this.logger.warn('Follow-up due not moved', { tkt: ticketLabel(request), error: errText(err) }));
        this.logger.info('Commitment dated by a later estimate', { tkt: ticketLabel(request), item: e.id, due: e.due, message: message.id });
      }

      // The same words twice (a reply recorded both from the reply path and the
      // Slack mirror) are one item.
      // A post that delivers something restates it ("结论在下面：…"): the words are
      // the delivery, not a new promise.
      const restated = (p: PlannedOpenItem): boolean =>
        p.item.type === 'commitment' &&
        delivered.some((d) => questionSimilarity(d.text, p.item.text) >= OPEN_ITEMS_CONSTANTS.SAME_QUESTION_SIMILARITY);
      const fresh = planned.filter((p) => !items.some((i) => isSameItem(i, p.item)) && !restated(p));
      for (const p of fresh) {
        // The same promise said again (a plan, then "收到，按刚才说的做"): the newest one stands.
        for (let k = 0; k < items.length; k++) {
          if (isSamePromise(items[k], p.item) && ACTIVE_OPEN_ITEM_STATUSES.has(items[k].status)) {
            if (items[k].workItemId) await this.closeFollowUp(items[k].workItemId!, 'cancelled', `Superseded by a newer promise (${p.item.id})`);
            items[k] = { ...items[k], status: 'superseded', closedAt: at.toISOString(), closedReason: `said again in message ${message.id}` };
          }
        }
        const item = await this.activate(request, p, pool);
        items.push(item);
        changed = true;
      }
      // The card of a question now exists: it is the gate of the promise made in the same message.
      const freshIds = new Set(fresh.map((p) => p.item.id));
      for (let k = 0; k < items.length; k++) {
        if (items[k].status !== 'waiting_owner' || !freshIds.has(items[k].id)) continue;
        const next = await this.runGate(request, items[k], items, at, pool);
        if (next !== items[k]) {
          items[k] = next;
          changed = true;
        }
      }
      if (!changed) return null;
      return this.save(request, items, fresh.length > 0);
    });
  }

  /**
   * The owner posted in a ticket's thread: a yes opens the conditional
   * promises that wait on them.
   *
   * @param message - The owner's message
   * @returns The request it changed, or null
   */
  async onOwnerMessage(message: OpenItemsChatMessage): Promise<Request | null> {
    if (!message.content?.trim()) return null;
    return this.serial(async () => {
      const at = new Date(message.createdAt ?? this.now().getTime());
      const answered = await this.answerOwnerQuestions(message, at);
      if (!isApproval(message.content)) return answered;
      const all = await this.deps.requests.listAll();
      const request = all.find((r) => r.status !== 'cancelled' && inRequestThread(r, message) && (r.openItems ?? []).some((i) => i.status === 'waiting_owner'));
      if (!request) return answered;
      return (await this.openWaiting(request, at, `the owner said yes in the thread (message ${message.id})`, () => true)) ?? answered;
    });
  }

  /**
   * The owner wrote in a thread where an agent asked him a yes/no decision in
   * prose (an uncarded owner question): his words are the answer on file
   * (crewly#1369 gap 2). Runs inside {@link serial}.
   *
   * @param message - The owner's message
   * @param at - When it was posted
   * @returns The request it changed, or null
   */
  private async answerOwnerQuestions(message: OpenItemsChatMessage, at: Date): Promise<Request | null> {
    const open = (i: RequestOpenItem): boolean =>
      i.type === 'question' && i.ownerQuestion === true && !i.decisionId && ACTIVE_OPEN_ITEM_STATUSES.has(i.status) && Date.parse(i.createdAt) <= at.getTime();
    const all = await this.deps.requests.listAll();
    const request = all.find((r) => r.status !== 'cancelled' && inRequestThread(r, message) && (r.openItems ?? []).some(open));
    if (!request) return null;
    const nowIso = at.toISOString();
    const answer = short(message.content.replace(/\s+/g, ' ').trim(), OPEN_ITEMS_CONSTANTS.QUESTION_MAX_CHARS);
    const items = (request.openItems ?? []).map((i) =>
      open(i) ? { ...i, status: 'resolved' as const, answer, closedAt: nowIso, closedReason: `the owner answered in the thread (message ${message.id})` } : i,
    );
    this.logger.info('Owner question answered in the thread', { tkt: ticketLabel(request), items: items.filter((i, k) => i !== (request.openItems ?? [])[k]).map((i) => i.id) });
    return this.save(request, items, false);
  }

  /**
   * Open waiting promises: their due time is counted from `at`, and the
   * follow-up WorkItem is created now.
   *
   * @param request - Request
   * @param at - When the owner agreed
   * @param why - For the log
   * @param pick - Which waiting items
   * @returns The updated request, or null when none matched
   */
  private async openWaiting(request: Request, at: Date, why: string, pick: (i: RequestOpenItem) => boolean): Promise<Request | null> {
    const pool = await this.deps.listWorkItems().catch(() => [] as WorkItem[]);
    const items: RequestOpenItem[] = [];
    let changed = false;
    for (const i of request.openItems ?? []) {
      if (i.status !== 'waiting_owner' || !pick(i)) {
        items.push(i);
        continue;
      }
      const { due, source } = parseDue(i.text, at);
      const opened = await this.activate(request, { item: { ...i, status: 'open', due: due.toISOString(), dueSource: source } }, pool);
      this.logger.info('Conditional promise opened', { tkt: ticketLabel(request), item: i.id, due: opened.due, why });
      items.push(opened);
      changed = true;
    }
    return changed ? this.save(request, items, false) : null;
  }

  /**
   * What a message would add, without side effects (also the backfill's view).
   *
   * A promise that names no time is due in
   * {@link OPEN_ITEMS_CONSTANTS.CHAT_PROMISE_DEFAULT_DUE_MS} when it was made
   * live in the owner's conversation (`opts.live`: the owner is waiting for
   * the reply), else in {@link OPEN_ITEMS_CONSTANTS.DEFAULT_DUE_MS} (the
   * backfill reading old history) (crewly#1360).
   *
   * @param request - Its request
   * @param message - The agent message
   * @param at - When it was posted
   * @param opts - `live`: the message was just posted in the owner's conversation
   * @returns Planned items
   */
  async plan(request: Request, posted: OpenItemsChatMessage, at: Date, opts: { live?: boolean } = {}): Promise<PlannedOpenItem[]> {
    const message = withCanonicalSender(posted);
    const names = await this.deps.colleagueNames?.(message.senderId).catch(() => [] as string[]);
    const owner = this.deps.ownerSlackUserId?.() ?? (request.origin?.author?.startsWith('U') ? request.origin.author : null);
    const found = extractOpenItems(message.content, {
      now: at,
      ...(names ? { colleagueNames: names } : {}),
      ...(owner ? { ownerSlackUserId: owner } : {}),
      ...(opts.live && request.chatRef ? { defaultDueMs: OPEN_ITEMS_CONSTANTS.CHAT_PROMISE_DEFAULT_DUE_MS } : {}),
    });
    const base = (type: RequestOpenItem['type'], n: number): Pick<RequestOpenItem, 'id' | 'agent' | 'sourceMessageId' | 'createdAt' | 'status'> => ({
      id: `${type === 'commitment' ? 'c' : 'q'}-${message.id.slice(0, 8)}-${n}`,
      agent: message.senderId,
      sourceMessageId: message.id,
      createdAt: at.toISOString(),
      status: 'open',
    });
    const out: PlannedOpenItem[] = [];
    for (const [i, c] of found.commitments.entries()) {
      const others = found.commitments
        .filter((o) => o !== c && questionSimilarity(o.text, c.text) < OPEN_ITEMS_CONSTANTS.SAME_QUESTION_SIMILARITY)
        // The whole line: its label ("*Comparison*: …") says what the promise is about.
        .map((o) => message.content.split('\n').find((l) => l.includes(o.text))?.trim() ?? o.text);
      const siblings = others.length > 0 ? { siblingTexts: others } : {};
      if (c.waitsOnOwner) {
        // Conditional on the owner: no due time, no follow-up, no nudges until they say yes.
        // Same message asks a question ("你看这样写行吗？你点头后我就…"): the card the
        // service posts for it is the gate. It does not exist yet, so link the item
        // now and the card once it is posted (CREW-440). Otherwise: an earlier ask-owner card.
        const sibling = found.questions.length > 0 ? base('question', 1).id : null;
        const gate = sibling ? null : await this.recentDecision(message.senderId, at);
        out.push({
          item: {
            ...base('commitment', i + 1),
            type: 'commitment',
            text: c.text,
            status: 'waiting_owner',
            ...siblings,
            ...(sibling ? { gateItemId: sibling } : {}),
            ...(gate ? { gateDecisionId: gate.id } : {}),
          },
        });
        continue;
      }
      out.push({ item: { ...base('commitment', i + 1), type: 'commitment', text: c.text, due: c.due.toISOString(), dueSource: c.dueSource, ...siblings } });
    }
    let qi = 0;
    let where: QuestionPlace | undefined;
    let carded = false;
    let recentLifted: OwnerDecision[] | undefined;
    for (const group of groupEitherOr(found.questions)) {
      const q = group[0];
      qi += 1;
      const item: RequestOpenItem = { ...base('question', qi), type: 'question', text: q.text };
      // The card stores the enriched question (#1242); an earlier skip may match either form.
      const enriched = group.length === 1 ? deriveQuestionCard(q, { content: message.content, title: request.title }).question : q.text;
      const skipped =
        (await this.deps.skippedQuestion?.(request.id, message.senderId, q.text).catch(() => null)) ??
        (enriched !== q.text ? await this.deps.skippedQuestion?.(request.id, message.senderId, enriched).catch(() => null) : null);
      if (skipped) {
        out.push({ item, skippedDecisionId: skipped.id });
        continue;
      }
      const asked = await this.alreadyAsked(message.senderId, q, at);
      if (asked) {
        out.push({ item, linkedDecisionId: asked.id });
        continue;
      }
      where ??= await this.questionPlace(request, message, at);
      // A question lifted out of a message always says what it is about.
      const context = questionContextBlocks({
        content: message.content,
        question: q.text,
        ownerAsk: request.description || request.title,
        agentName: where.agentName,
        ...(where.link ? { messageLink: where.link.url, linkIsThread: where.link.isThread } : {}),
        ...(where.oldThreadLink ? { oldThreadLink: where.oldThreadLink } : {}),
      });
      // Consecutive either/or questions are ONE card, one button per alternative.
      const derived = group.length > 1 ? deriveEitherOrCard(group) : deriveQuestionCard(q, { content: message.content, title: request.title });
      // Still nothing to say what it is about after adding the subject: tracked, but no card (#1242).
      if (group.length === 1 && isTooVague(derived)) {
        this.logger.info('Question too vague for a card even with its subject — not carded', { tkt: ticketLabel(request), item: item.id });
        out.push({ item });
        continue;
      }
      // Fragments, questions for someone else, a thread that already has a card, repeats, and past the daily cap: tracked, no card (#1334).
      const skip = carded
        ? 'one_card_per_message'
        : questionCardSkipReason({
            question: q.text,
            cardQuestion: derived.question,
            agent: message.senderId,
            place: where.cardPlace === undefined ? slackPlaceOf(request) : where.cardPlace,
            recent: (recentLifted ??= await this.recentLifted(message.senderId, at)),
            ...(names ? { colleagueNames: names } : {}),
            now: at,
          });
      if (skip) {
        this.logger.info('Lifted question not carded', { tkt: ticketLabel(request), agent: message.senderId, item: item.id, reason: skip });
        out.push({ item });
        continue;
      }
      carded = true;
      out.push({ item, card: { ...derived, context }, ...(where.cardPlace !== undefined ? { cardPlace: where.cardPlace } : {}) });
    }
    if (opts.live) this.planOwnerQuestions(out, message, at, names, owner, (n) => base('question', qi + n));
    return out;
  }

  /**
   * Yes/no decisions the agent asked the owner in prose (anywhere in the
   * message) go on file with a due time, unless a card already carries them:
   * an uncarded final question is marked, the others are added as owner
   * questions (crewly#1369 gap 2). Live messages only — the backfill does not
   * open questions nobody can still answer.
   *
   * @param out - Planned items (changed in place)
   * @param message - The agent message
   * @param at - When it was posted
   * @param names - Colleague names
   * @param owner - Owner Slack id
   * @param base - Base fields of the n-th extra question item (1-based)
   */
  private planOwnerQuestions(
    out: PlannedOpenItem[],
    message: OpenItemsChatMessage,
    at: Date,
    names: string[] | undefined,
    owner: string | null,
    base: (n: number) => Pick<RequestOpenItem, 'id' | 'agent' | 'sourceMessageId' | 'createdAt' | 'status'>,
  ): void {
    const found = extractOwnerDecisionQuestions(message.content, {
      now: at,
      ...(names ? { colleagueNames: names } : {}),
      ...(owner ? { ownerSlackUserId: owner } : {}),
    });
    let n = 0;
    for (const q of found) {
      const due = q.due.toISOString();
      const same = out.find((p) => p.item.type === 'question' && p.item.text === q.text);
      if (same) {
        // Carded, skipped before or linked to an ask-owner card: that record stands.
        if (!same.card && !same.skippedDecisionId && !same.linkedDecisionId) same.item = { ...same.item, ownerQuestion: true, due, dueSource: 'default' };
        continue;
      }
      n += 1;
      out.push({ item: { ...base(n), type: 'question', text: q.text, ownerQuestion: true, due, dueSource: 'default' } });
    }
  }

  /**
   * Where a question card from this message goes, and the links it carries.
   * The card goes where the question was asked: the request's thread when
   * the agent wrote there; when it wrote somewhere else (another thread /
   * channel, or a top-level post) the card goes where the agent's message is
   * (null: the agent's current conversation / team channel) and links the
   * request's thread instead of reviving it. (Until 2026-10-08 a request
   * thread active within the last day still took the card: 12 of 17
   * checkable auto cards landed in a thread other than the conversation.)
   *
   * @param request - Its request
   * @param message - The agent message
   * @param at - When it was posted
   * @returns Place override (undefined = the request's thread) and links
   */
  private async questionPlace(request: Request, message: OpenItemsChatMessage, at: Date): Promise<QuestionPlace> {
    const agentName = (await this.deps.displayName?.(message.senderId).catch(() => null)) || message.senderId;
    const msgPlace = agentMessageSlackPlace(message);
    const link = agentMessageLink(msgPlace);
    const reqPlace = slackPlaceOf(request);
    const sameSlackThread = !!msgPlace && !!reqPlace && msgPlace.slackChannelId === reqPlace.slackChannelId && (msgPlace.threadTs ?? msgPlace.messageTs) === reqPlace.threadTs;
    const elsewhere = msgPlace ? !sameSlackThread : !inRequestThread(request, message);
    if (!elsewhere || !reqPlace) return { agentName, link };
    const threadTs = msgPlace?.threadTs ?? msgPlace?.messageTs;
    const cardPlace = msgPlace && threadTs ? { slackChannelId: msgPlace.slackChannelId, threadTs } : null;
    this.logger.info('Question asked outside the ticket thread — card goes where the agent asked', { tkt: ticketLabel(request), agent: message.senderId, to: cardPlace ?? 'agent conversation' });
    return { agentName, link, cardPlace, oldThreadLink: slackArchiveLink(reqPlace.slackChannelId, reqPlace.threadTs) };
  }

  /**
   * The newest ask-owner decision this agent made shortly before `at` (the card a conditional promise waits on).
   *
   * @param agent - Agent
   * @param at - When the promise was made
   * @returns The decision, or null
   */
  private async recentDecision(agent: string, at: Date): Promise<OwnerDecision | null> {
    if (!this.deps.recentDecisionsBy) return null;
    const win = OPEN_ITEMS_CONSTANTS.ASK_OWNER_DEDUPE_WINDOW_MS;
    const recent = await this.deps.recentDecisionsBy(agent, at.getTime() - win).catch(() => [] as OwnerDecision[]);
    return recent.filter((d) => d.kind !== 'reply_question' && Date.parse(d.createdAt) <= at.getTime() + 60_000).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ?? null;
  }

  /**
   * Everything the agent asked the owner within the lifted-card window (for the card gate).
   *
   * @param agent - Asking agent
   * @param at - When the reply was posted
   * @returns Its decisions (empty when unknown)
   */
  private async recentLifted(agent: string, at: Date): Promise<OwnerDecision[]> {
    if (!this.deps.recentDecisionsBy) return [];
    return this.deps.recentDecisionsBy(agent, at.getTime() - OPEN_ITEMS_CONSTANTS.REPLY_CARD_WINDOW_MS).catch(() => [] as OwnerDecision[]);
  }

  /**
   * The ask-owner decision the agent already made for this question, if any.
   *
   * @param agent - Asking agent
   * @param q - The question
   * @param at - When it was asked in the reply
   * @returns The decision, or null
   */
  private async alreadyAsked(agent: string, q: ExtractedQuestion, at: Date): Promise<OwnerDecision | null> {
    if (!this.deps.recentDecisionsBy) return null;
    const win = OPEN_ITEMS_CONSTANTS.ASK_OWNER_DEDUPE_WINDOW_MS;
    const recent = await this.deps.recentDecisionsBy(agent, at.getTime() - win).catch(() => [] as OwnerDecision[]);
    return (
      recent.find(
        (d) =>
          d.kind !== 'reply_question' &&
          Math.abs(Date.parse(d.createdAt) - at.getTime()) <= win &&
          questionSimilarity(d.question, q.text) >= OPEN_ITEMS_CONSTANTS.SAME_QUESTION_SIMILARITY,
      ) ?? null
    );
  }

  /**
   * Turn a planned item into a tracked one: link child work and queue the
   * follow-up (commitment), or post / link the card (question).
   *
   * @param request - Its request
   * @param p - Planned item
   * @param pool - Every WorkItem
   * @returns The stored item
   */
  private async activate(request: Request, p: PlannedOpenItem, pool: readonly WorkItem[], source: DecisionSource = 'live'): Promise<RequestOpenItem> {
    const place = slackPlaceOf(request);
    let item = { ...p.item };
    if (p.skippedDecisionId) {
      this.logger.info('Question the owner already skipped — not asked again', { tkt: ticketLabel(request), decisionId: p.skippedDecisionId });
      return { ...item, status: 'skipped', decisionId: p.skippedDecisionId, closedAt: this.now().toISOString(), closedReason: `owner skipped this before (${p.skippedDecisionId})` };
    }
    if (item.type === 'commitment' && item.status === 'waiting_owner') {
      this.logger.info('Conditional promise — waiting on the owner', { tkt: ticketLabel(request), item: item.id, agent: item.agent, gate: item.gateDecisionId });
      return item;
    }
    if (item.type === 'commitment') {
      const children = childWorkFor(request, item, pool);
      if (children.length > 0) item.childWorkItemIds = children;
      const wiId = await this.deps.createFollowUp?.({ request, item, place }).catch((err) => {
        this.logger.warn('Follow-up WorkItem not created', { tkt: ticketLabel(request), error: errText(err) });
        return null;
      });
      if (wiId) item.workItemId = wiId;
      this.logger.info('Commitment tracked', { tkt: ticketLabel(request), item: item.id, agent: item.agent, due: item.due, children: children.length });
      // The child work may already be finished (the promise came late).
      const state = childrenState(item.childWorkItemIds ?? [], pool);
      if (state.ready) item = await this.markReady(request, item, state.finishedAt, state.done);
      return item;
    }
    if (p.linkedDecisionId) {
      item.decisionId = p.linkedDecisionId;
      this.logger.info('Question already asked with ask-owner — no second card', { tkt: ticketLabel(request), decisionId: p.linkedDecisionId });
      return item;
    }
    if (p.card && this.deps.askQuestion) {
      const d = await this.deps.askQuestion({ request, item, card: p.card, place: p.cardPlace !== undefined ? p.cardPlace : place, source }).catch((err) => {
        this.logger.warn('Question card not posted', { tkt: ticketLabel(request), error: errText(err) });
        return null;
      });
      if (d) item.decisionId = d.id;
    }
    this.logger.info('Question tracked', { tkt: ticketLabel(request), item: item.id, agent: item.agent, decisionId: item.decisionId });
    return item;
  }

  /**
   * Undated promises this message dates: the same agent, in the same thread,
   * within {@link OPEN_ITEMS_CONSTANTS.ESTIMATE_WINDOW_MS} of a promise whose
   * due time was the default, states an estimate ("预计一小时左右", "大约 40
   * 分钟", "应该今晚能好") in a post that promises nothing new of its own
   * (crewly#1360: the promise at 23:14, the estimate at 23:15, the follow-up
   * waited 24 h).
   *
   * @param items - Current items
   * @param message - The post
   * @param at - Its time
   * @param planned - What the post itself would add (a new promise in it leaves older ones alone)
   * @returns The items with their new due time (empty when none)
   */
  private estimates(items: readonly RequestOpenItem[], message: OpenItemsChatMessage, at: Date, planned: readonly PlannedOpenItem[]): RequestOpenItem[] {
    if (planned.some((p) => p.item.type === 'commitment')) return [];
    const due = estimateDue(message.content.replace(/\s+/g, ' ').trim(), at);
    if (!due) return [];
    const out: RequestOpenItem[] = [];
    for (const item of items) {
      if (item.type !== 'commitment' || item.agent !== message.senderId || item.dueSource !== 'default') continue;
      if (!ACTIVE_OPEN_ITEM_STATUSES.has(item.status) || item.status === 'waiting_owner' || item.sourceMessageId === message.id) continue;
      const since = at.getTime() - Date.parse(item.createdAt);
      if (since < 0 || since > OPEN_ITEMS_CONSTANTS.ESTIMATE_WINDOW_MS) continue;
      out.push({ ...item, due: due.toISOString(), dueSource: 'text' });
    }
    return out;
  }

  /**
   * Commitments this message delivers.
   *
   * @param items - Current items
   * @param message - The post
   * @param at - Its time
   * @param pool - Every WorkItem
   * @returns Updated (delivered) items
   */
  private deliveries(items: RequestOpenItem[], message: OpenItemsChatMessage, at: Date, pool: readonly WorkItem[]): RequestOpenItem[] {
    const out: RequestOpenItem[] = [];
    for (const item of items) {
      if (item.type !== 'commitment' || !ACTIVE_OPEN_ITEM_STATUSES.has(item.status) || item.status === 'waiting_owner') continue;
      if (!this.deliveredBy(item, { ...message, createdAt: at.getTime() }, pool)) continue;
      out.push({ ...item, status: 'delivered', closedAt: at.toISOString(), closedReason: `posted in the thread (message ${message.id})` });
    }
    return out;
  }

  /**
   * Whether a post in the thread delivers a commitment: by the promising
   * agent (or one doing the child work), once the child work is finished.
   * With no child work: a later post by the promising agent, at least
   * {@link OPEN_ITEMS_CONSTANTS.MIN_DELIVERY_GAP_MS} after the promise, that
   * does not itself promise something new.
   *
   * @param item - Commitment
   * @param message - The post (`createdAt` set)
   * @param pool - Every WorkItem
   * @returns True when it is the delivery
   */
  deliveredBy(item: RequestOpenItem, message: OpenItemsChatMessage, pool: readonly WorkItem[]): boolean {
    if (item.type !== 'commitment' || item.sourceMessageId === message.id) return false;
    if (message.senderType !== 'agent' || isInterim(message)) return false;
    const at = message.createdAt ?? this.now().getTime();
    if (at <= Date.parse(item.createdAt)) return false;
    // "I will still show it to you tomorrow" is not the delivery (CREW-2066).
    if (deliversSiblingOnly(item, message) || this.restatesAsStillToCome(item, message, at)) return false;
    const children = item.childWorkItemIds ?? [];
    if (children.length > 0) {
      const childTargets = new Set(pool.filter((w) => children.includes(w.id)).map((w) => w.target));
      if (message.senderId !== item.agent && !childTargets.has(message.senderId)) return false;
      const state = childrenState(children, pool);
      if (!state.ready) return false;
      // Posted after the work was finished. A verify pass can stamp the child's
      // completedAt after the agent has posted, so allow a grace before it.
      const postedBefore = state.finishedAt ? Date.parse(state.finishedAt) - at : 0;
      if (postedBefore > OPEN_ITEMS_CONSTANTS.DELIVERY_FINISH_GRACE_MS) return false;
      // Only a post that plausibly IS the promised thing (spec 2026-10-02 §5).
      if (!plausiblyFulfils(item.text, message)) return false;
      // A post that makes a new promise is not the delivery.
      return postedBefore <= 0 || !this.promisesAnew(item, message, at);
    }
    if (message.senderId !== item.agent) return false;
    // A promise from an interim note ("the doc in ~30 min") is delivered by the
    // agent's next substantive real reply in the thread, however soon.
    if (item.fromInterim) return plausiblyFulfils('', message);
    // The gap keeps a second "here is my plan" from counting; a post that hands
    // over the promised link or file is the delivery however soon (TKT-170).
    if (at - Date.parse(item.createdAt) < OPEN_ITEMS_CONSTANTS.MIN_DELIVERY_GAP_MS && !carriesPromisedThing(item.text, message)) return false;
    if (!plausiblyFulfils(item.text, message)) return false;
    return !this.promisesAnew(item, message, at);
  }

  /**
   * Whether a post makes a NEW promise: restating the one it delivers does not count.
   *
   * @param item - The commitment being delivered
   * @param message - The post
   * @param at - Its time (epoch ms)
   * @returns True when it promises something else
   */
  private promisesAnew(item: RequestOpenItem, message: OpenItemsChatMessage, at: number): boolean {
    return extractOpenItems(message.content, { now: new Date(at) }).commitments.some(
      (c) => questionSimilarity(c.text, item.text) < OPEN_ITEMS_CONSTANTS.SAME_QUESTION_SIMILARITY,
    );
  }

  /**
   * Whether a post says the promised thing is still to come: it makes the same
   * promise again with a time in the future. Such a post can pass the delivery
   * tests (it names the same kind of thing) while handing over something else —
   * a comparison result that ends "the script is still coming tomorrow"
   * (CREW-2066). A post the harness marked as the ticket's delivery counts, and
   * so does one that carries the promised thing and names a later round of it.
   * A word-for-word repeat is a quote above the delivery ("…结论在下面"), not a
   * new statement about when it will come.
   *
   * @param item - The open commitment
   * @param message - The post
   * @param at - When it was posted (ms)
   * @returns True when the promise is still owed
   */
  private restatesAsStillToCome(item: RequestOpenItem, message: OpenItemsChatMessage, at: number): boolean {
    if (message.metadata?.[REPLY_ROUTING_CONSTANTS.DELIVERS_TICKET_METADATA_KEY]) return false;
    const owed = item.due ? Date.parse(item.due) : Number.POSITIVE_INFINITY;
    return extractOpenItems(message.content, { now: new Date(at) }).commitments.some((c) => {
      const due = c.dueSource === 'text' && c.due ? c.due.getTime() : NaN;
      const alike = questionSimilarity(c.text, item.text);
      if (!(due > at) || alike < OPEN_ITEMS_CONSTANTS.SAME_QUESTION_SIMILARITY || alike === 1) return false;
      return due <= owed || !carriesPromisedThing(item.text, message);
    });
  }

  /**
   * A delivery that is already in the thread. A post is judged when it is
   * made, and a delegate usually posts BEFORE its WorkItem is marked done
   * (TKT-168/169: 43 s and 15 s before), so the same rules are applied again
   * once the work state has moved. Posts made while a newer ticket of the same
   * thread was open belong to that ticket.
   *
   * @param request - Request
   * @param item - Commitment (with its child work linked)
   * @param pool - Every WorkItem
   * @returns The closed item, or null when nothing in the thread delivers it
   */
  private async deliveredInThread(request: Request, item: RequestOpenItem, pool: readonly WorkItem[]): Promise<RequestOpenItem | null> {
    if (item.type !== 'commitment' || !ACTIVE_OPEN_ITEM_STATUSES.has(item.status) || item.status === 'waiting_owner') return null;
    if (!this.deps.threadPosts || !request.chatRef) return null;
    const posts = await this.deps.threadPosts(request).catch(() => [] as OpenItemsChatMessage[]);
    if (posts.length === 0) return null;
    const newer = (await this.deps.requests.listAll()).filter(
      (r) =>
        r.id !== request.id &&
        r.chatRef?.channelId === request.chatRef!.channelId &&
        r.chatRef.threadRootId === request.chatRef!.threadRootId &&
        r.createdAt > request.createdAt,
    );
    for (const raw of posts) {
      const message = withCanonicalSender(raw);
      const at = message.createdAt;
      if (at === undefined || isDriveModeRow(message)) continue;
      if (newer.some((r) => Date.parse(r.createdAt) <= at && (r.status !== 'done' || Date.parse(r.updatedAt) > at))) continue;
      if (!this.deliveredBy(item, message, pool)) continue;
      this.logger.info('Commitment found delivered in the thread', { tkt: ticketLabel(request), item: item.id, by: message.senderId, message: message.id });
      return { ...item, status: 'delivered', closedAt: new Date(at).toISOString(), closedReason: `posted in the thread (message ${message.id})` };
    }
    return null;
  }

  /**
   * Close a ticket's promises that are already delivered in its thread
   * (`reply --ticket <id> --none`). Promises with nothing delivering them stay.
   *
   * @param ref - `TKT-123`, `123` or id
   * @returns How many were closed
   */
  async closeDelivered(ref: string): Promise<number> {
    return this.serial(async () => {
      const key = ref.trim();
      const number = /^(?:tkt-)?0*(\d+)$/i.exec(key)?.[1];
      const request = (await this.deps.requests.listAll()).find((r) => r.id === key || (number !== undefined && r.ticketNumber === Number(number)));
      if (!request) return 0;
      const pool = await this.deps.listWorkItems().catch(() => [] as WorkItem[]);
      let closed = 0;
      const items: RequestOpenItem[] = [];
      for (const item of request.openItems ?? []) {
        const children = item.type === 'commitment' ? childWorkFor(request, item, pool) : [];
        const linked = children.length > 0 ? { ...item, childWorkItemIds: [...new Set([...(item.childWorkItemIds ?? []), ...children])] } : item;
        const done = await this.deliveredInThread(request, linked, pool);
        if (done) {
          closed += 1;
          if (done.workItemId) await this.closeFollowUp(done.workItemId, 'delivered', 'Delivered to the owner (found in the thread)');
        }
        items.push(done ?? item);
      }
      if (closed > 0) await this.save(request, items, false);
      return closed;
    });
  }

  /**
   * The agent that owns a follow-up WorkItem closes it as already delivered:
   * the open item is closed and the WorkItem finished (no done_by_worker step).
   *
   * @param workItemId - The follow-up WorkItem
   * @param agent - The session closing it (must be the promising agent)
   * @param summary - What the agent says (where it was delivered)
   * @returns True when an active item of that agent was closed
   */
  async closeByAgent(workItemId: string, agent: string, summary: string): Promise<boolean> {
    return this.serial(async () => {
      const all = await this.deps.requests.listAll();
      const request = all.find((r) => (r.openItems ?? []).some((i) => i.workItemId === workItemId));
      if (!request) return false;
      const target = (request.openItems ?? []).find((i) => i.workItemId === workItemId);
      if (!target || target.agent !== agent || !ACTIVE_OPEN_ITEM_STATUSES.has(target.status)) return false;
      const at = this.now().toISOString();
      const items = (request.openItems ?? []).map((i) =>
        i.id === target.id ? { ...i, status: 'delivered' as const, closedAt: at, closedReason: `closed by ${agent}: ${short(summary, 200)}` } : i,
      );
      await this.deps.closeFollowUp?.(workItemId, 'delivered', `Closed by ${agent}`);
      await this.save(request, items, false);
      return true;
    });
  }

  /**
   * The promising agent closes a promise as already delivered by naming the
   * post that delivered it (`reply --ticket <id> --none --delivered <messageId>
   * [--item <itemId>]`). Without `itemIds`, it closes only when exactly one of
   * the caller's promises could match; otherwise it closes none and lists them,
   * so a promise still owed is never lost with another's delivery.
   * Nothing is posted to the owner. The post must be in the ticket's thread, by
   * the agent or its delegate, and made after the promise. The promise's own
   * source post counts only when it no longer reads as a promise (a false
   * positive recorded by an older extractor).
   *
   * @param ref - `TKT-123`, `123` or request id
   * @param agent - The session closing it
   * @param messageId - The delivering post (full id, or a unique prefix of it)
   * @param itemIds - The promises the post delivered (empty: the only candidate)
   * @returns How many promises were closed, and why none when zero
   */
  async closeByPost(ref: string, agent: string, messageId: string, itemIds: readonly string[] = []): Promise<{ closed: number; reason?: string }> {
    return this.serial(async () => {
      const key = ref.trim();
      const number = /^(?:tkt-)?0*(\d+)$/i.exec(key)?.[1];
      const request = (await this.deps.requests.listAll()).find((r) => r.id === key || (number !== undefined && r.ticketNumber === Number(number)));
      if (!request) return { closed: 0, reason: `no ticket ${key}` };
      const session = canonicalAgentSession(agent);
      const mine = (request.openItems ?? []).filter((i) => i.type === 'commitment' && i.agent === session && ACTIVE_OPEN_ITEM_STATUSES.has(i.status));
      if (mine.length === 0) return { closed: 0, reason: `you have no open promise on ${key}` };
      const posts = this.deps.threadPosts && request.chatRef ? await this.deps.threadPosts(request).catch(() => [] as OpenItemsChatMessage[]) : [];
      const wanted = messageId.trim();
      const found = wanted.length >= OPEN_ITEMS_CONSTANTS.MIN_MESSAGE_ID_PREFIX_CHARS ? posts.filter((p) => p.id === wanted || p.id.startsWith(wanted)) : [];
      if (found.length !== 1) return { closed: 0, reason: `post ${wanted} is not in the thread of ${key} (give the message id of the post that delivered it)` };
      const post = withCanonicalSender(found[0]!);
      if (post.senderType !== 'agent' || isInterim(post)) return { closed: 0, reason: 'that post is not a delivery by an agent (owner messages and interim notes do not count)' };
      const pool = await this.deps.listWorkItems().catch(() => [] as WorkItem[]);
      const at = post.createdAt ?? 0;
      const unknown = itemIds.filter((id) => !mine.some((i) => i.id === id));
      if (unknown.length > 0) return { closed: 0, reason: `${unknown.join(', ')} is not an open promise of yours on ${key}` };
      const wantedItems = itemIds.length > 0 ? mine.filter((i) => itemIds.includes(i.id)) : mine;
      const candidates = wantedItems.filter((item) => this.postCanDeliver(item, post, at, pool));
      const cannot = 'that post cannot be the delivery: it was made before the promise, by someone outside the work, or still says the thing is to come';
      if (candidates.length === 0) return { closed: 0, reason: cannot };
      if (itemIds.length > 0 && candidates.length < wantedItems.length) {
        const refused = wantedItems.filter((i) => !candidates.includes(i)).map((i) => i.id);
        return { closed: 0, reason: `for ${refused.join(', ')}, ${cannot}` };
      }
      if (itemIds.length === 0 && candidates.length > 1) {
        const label = typeof request.ticketNumber === 'number' ? formatTicketNumber(request.ticketNumber) : request.id;
        const list = candidates.map((i) => `\n- ${i.id} "${short(i.text, 80)}": ${deliveredCommand(label, post.id, i.id)}`).join('');
        return { closed: 0, reason: `${candidates.length} of your open promises could match that post. Run the command for each one it really delivered:${list}` };
      }
      const done = new Set(candidates.map((i) => i.id));
      const items = (request.openItems ?? []).map((i) =>
        done.has(i.id) ? { ...i, status: 'delivered' as const, closedAt: this.now().toISOString(), closedReason: `closed by ${session}: delivered in message ${post.id}` } : i,
      );
      for (const item of mine) {
        if (done.has(item.id) && item.workItemId) await this.closeFollowUp(item.workItemId, 'delivered', `Delivered in message ${post.id}`);
      }
      await this.save(request, items, false);
      this.logger.info('Commitment closed by its agent, naming the delivered post', { tkt: ticketLabel(request), items: [...done], message: post.id });
      return { closed: done.size };
    });
  }

  /**
   * Whether a post an agent named can be the delivery of its promise.
   *
   * @param item - The open commitment
   * @param post - The named post
   * @param at - When it was posted (ms)
   * @param pool - Every WorkItem
   * @returns True when it can
   */
  private postCanDeliver(item: RequestOpenItem, post: OpenItemsChatMessage, at: number, pool: readonly WorkItem[]): boolean {
    const delegates = pool.filter((w) => (item.childWorkItemIds ?? []).includes(w.id)).map((w) => w.target);
    if (post.senderId !== item.agent && !delegates.includes(post.senderId)) return false;
    if (post.id === item.sourceMessageId) {
      return !extractOpenItems(post.content, { now: new Date(at) }).commitments.some(
        (c) => questionSimilarity(c.text, item.text) >= OPEN_ITEMS_CONSTANTS.SAME_QUESTION_SIMILARITY,
      );
    }
    return at > Date.parse(item.createdAt) && !this.restatesAsStillToCome(item, post, at);
  }

  /**
   * Take planned items onto a request (the backfill's apply step).
   *
   * @param requestId - Request
   * @param planned - Items from {@link plan}
   * @param opts - `source: 'backfill'` marks the cards it posts as backfilled; `caller` is
   *   the session of whoever asked for it (logged: who ran an apply)
   * @returns Updated request, or null when it is gone
   */
  async adopt(requestId: string, planned: PlannedOpenItem[], opts: { source?: DecisionSource; caller?: string } = {}): Promise<Request | null> {
    return this.serial(async () => {
      this.logger.info('Open items adopted (backfill apply)', { requestId, count: planned.length, caller: opts.caller ?? 'unknown', source: opts.source ?? 'live' });
      const request = await this.deps.requests.getById(requestId);
      if (!request) return null;
      const pool = await this.deps.listWorkItems().catch(() => [] as WorkItem[]);
      const items = [...(request.openItems ?? [])];
      for (const p of planned) {
        if (items.some((i) => i.id === p.item.id)) continue;
        items.push(await this.activate(request, p, pool, opts.source ?? 'live'));
      }
      return this.save(request, items, true);
    });
  }

  /**
   * Store items, and move the request between `done` and `awaiting_followup`.
   *
   * @param request - Request as read
   * @param items - New item list
   * @param added - New active items were added
   * @returns Updated request
   */
  private async save(request: Request, items: RequestOpenItem[], added: boolean): Promise<Request> {
    const active = items.some((i) => ACTIVE_OPEN_ITEM_STATUSES.has(i.status));
    if (active && request.status === 'done' && added) {
      this.logger.info('Closed ticket reopened: its agent left open items in the thread', { tkt: ticketLabel(request) });
      return this.deps.requests.update(request.id, { openItems: items, status: 'awaiting_followup', reopenForFollowup: true });
    }
    if (!active && request.status === 'awaiting_followup') return this.closeOrHold(request, items);
    return this.deps.requests.update(request.id, { openItems: items });
  }

  /**
   * Every item is closed: finish the request, or — while it has open child
   * work — store the items and leave it `awaiting_followup` (CREW-2112: one
   * refused update used to lose the delivered items with the close). The sweep
   * comes back every minute and closes it once the children end.
   *
   * @param request - Request as read
   * @param items - New item list, none active
   * @returns The request after the write (as read when nothing changed)
   */
  private async closeOrHold(request: Request, items: RequestOpenItem[]): Promise<Request> {
    let blocking = await this.openChildren(request);
    if (blocking.length === 0) {
      try {
        const closed = await this.deps.requests.update(request.id, { openItems: items, status: 'done', accepted: true, ignoreDeadChildren: true });
        this.heldCloses.delete(request.id);
        this.logger.info('Every open item closed — ticket done', { tkt: ticketLabel(request) });
        return closed;
      } catch (err) {
        if (!(err instanceof RequestStillHasOpenChildrenError)) throw err;
        blocking = [...err.openChildIds];
      }
    }
    const waitingOn = blocking.join(',');
    if (this.heldCloses.get(request.id) !== waitingOn) {
      this.heldCloses.set(request.id, waitingOn);
      this.logger.info('Every open item closed — ticket waits for its open child work', { tkt: ticketLabel(request), children: blocking });
    }
    if (JSON.stringify(items) === JSON.stringify(request.openItems ?? [])) return request;
    return this.deps.requests.update(request.id, { openItems: items });
  }

  /**
   * Child work that stops an accepted request from closing (the same rule as
   * RequestService: terminal, dead and missing children do not).
   *
   * @param request - Request
   * @returns Their ids; empty when the work cannot be listed (the close then decides)
   */
  private async openChildren(request: Request): Promise<string[]> {
    const pool = await this.deps.listWorkItems().catch(() => [] as WorkItem[]);
    const ids = new Set(request.workItemIds ?? []);
    return pool
      .filter((w) => ids.has(w.id) && !TERMINAL_WORK_ITEM_STATUSES.has(w.status) && !TICKET_CONSTANTS.DEAD_WORK_ITEM_STATUSES.includes(w.status))
      .map((w) => w.id);
  }

  // -------------------------------------------------------------------------
  // Child work
  // -------------------------------------------------------------------------

  /**
   * A WorkItem finished (task:done / task:verified): wake whoever promised
   * the owner the result, if that was the last piece.
   *
   * @param workItemId - The WorkItem
   * @returns Items that became ready
   */
  async onWorkItemSettled(workItemId: string): Promise<RequestOpenItem[]> {
    return this.serial(async () => {
      const woken: RequestOpenItem[] = [];
      const all = await this.deps.requests.listAll();
      const affected = all.filter((r) => (r.openItems ?? []).some((i) => i.type === 'commitment' && i.status === 'open' && (i.childWorkItemIds ?? []).includes(workItemId)));
      if (affected.length === 0) return woken;
      const pool = await this.deps.listWorkItems();
      for (const request of affected) {
        let changed = false;
        const items: RequestOpenItem[] = [];
        for (const item of request.openItems ?? []) {
          if (item.type === 'commitment' && item.status === 'open' && (item.childWorkItemIds ?? []).includes(workItemId)) {
            const state = childrenState(item.childWorkItemIds ?? [], pool);
            if (state.ready) {
              const ready = await this.markReady(request, item, state.finishedAt, state.done);
              items.push(ready);
              if (ready.status === 'ready') woken.push(ready);
              changed = true;
              continue;
            }
          }
          items.push(item);
        }
        if (changed) await this.deps.requests.update(request.id, { openItems: items });
      }
      return woken;
    });
  }

  /**
   * Deliver a follow-up reminder about a ticket's promise. If the agent is
   * busy and it waits on the queue, a newer reminder for the same ticket
   * replaces it there (2026-10-05: several TKT-270 "promised work is ready"
   * reminders sat ahead of the owner's answer).
   *
   * @param request - The ticket's request
   * @param agent - The agent
   * @param text - The reminder
   * @returns Whether it was accepted
   */
  private remindAgent(request: Request, agent: string, text: string): Promise<boolean> {
    return withQueueMeta(agent, text, { supersedeKey: `followup:${request.id}` }, () =>
      this.deps.deliverToAgent(agent, text).catch(() => false),
    );
  }

  /**
   * The child work is finished: wake the agent to deliver.
   *
   * @param request - Request
   * @param item - Commitment
   * @param finishedAt - When the last child finished
   * @param done - Finished children
   * @returns Updated item (`ready`)
   */
  private async markReady(request: Request, item: RequestOpenItem, finishedAt: string | undefined, done: WorkItem[]): Promise<RequestOpenItem> {
    const now = this.now();
    const delivered = await this.deliveredInThread(request, item, await this.deps.listWorkItems().catch(() => [] as WorkItem[]));
    if (delivered) {
      if (delivered.workItemId) await this.closeFollowUp(delivered.workItemId, 'delivered', 'Delivered to the owner (found in the thread)');
      return delivered;
    }
    const what = done.map((w) => `"${short(w.title, 80)}"`).join(', ');
    // Too old to wake the agent about: the lead decides, the owner hears nothing.
    if (isPastReminderCutoff(item.createdAt, now.getTime())) {
      const told = await this.tellLeadItemIsStale(request, item, now);
      return { ...item, status: 'ready', readyAt: finishedAt ?? now.toISOString(), ...(told ? { leadNotifiedAt: now.toISOString() } : {}) };
    }
    const ref = followUpReference(request, item);
    const text =
      `[FOLLOW-UP ${ticketLabel(request)}] The work you promised the owner is ready (${what}) — deliver it now. ` +
      brand`You said: "${short(item.text, 200)}". Run: ${followUpCommand(ref)} — Crewly posts it in the ticket's thread; that closes the follow-up.` +
      alreadyDeliveredHint(ref, item.id) +
      staleCommitmentNotice(item, now) +
      reminderFooter(1, item.createdAt, now.getTime());
    const ok = await this.remindAgent(request, item.agent, text);
    if (ok) AgentPromptReferenceService.getInstance().note(item.agent, ref, `[FOLLOW-UP ${ticketLabel(request)}]`);
    this.logger.info('Promised work is ready — agent woken to deliver', { tkt: ticketLabel(request), item: item.id, agent: item.agent, delivered: ok });
    return { ...item, status: 'ready', readyAt: finishedAt ?? now.toISOString(), ...(ok ? { wokeAt: now.toISOString() } : {}) };
  }

  /**
   * An item is too old to remind its agent about: tell the agent's team lead
   * once (never the owner).
   *
   * @param request - Request
   * @param item - Commitment
   * @param now - Clock
   * @returns Whether the lead was told
   */
  private async tellLeadItemIsStale(request: Request, item: RequestOpenItem, now: Date): Promise<boolean> {
    if (item.leadNotifiedAt) return false;
    const text = `${leadStaleNotice(`${ticketLabel(request)}: ${item.text}`, item.agent, item.createdAt, now.getTime())}`;
    const ok = (await this.deps.notifyLead?.(item.agent, text).catch(() => false)) ?? false;
    this.logger.info('Item too old to remind — team lead told instead of the agent', { tkt: ticketLabel(request), item: item.id, agent: item.agent, told: ok });
    return ok;
  }

  // -------------------------------------------------------------------------
  // Decisions
  // -------------------------------------------------------------------------

  /**
   * A `reply_question` decision settled: close its open item and give the
   * agent the answer (the generic decision note).
   *
   * @param d - The decision
   * @param fallback - The generic note
   * @returns The note for the agent (null when withdrawn)
   */
  async onDecisionSettled(d: OwnerDecision, fallback: string | null | undefined): Promise<string | null> {
    const ref = d.requestRef;
    if (!ref) return fallback ?? null;
    // Not awaited: the handler can run inside this service's own chain (the
    // sweep withdrawing a card), and the note does not depend on the write.
    void this.serial(async () => {
      const request = await this.deps.requests.getById(ref.requestId);
      if (!request) return;
      const now = this.now().toISOString();
      const status = itemStatusFor(d);
      if (status === 'open') return; // parked: still waiting on the owner
      const answer = d.chosenKey ? d.options.find((o) => o.key === d.chosenKey)?.label : d.answerText;
      const items = (request.openItems ?? []).map((i) =>
        i.id === ref.itemId && ACTIVE_OPEN_ITEM_STATUSES.has(i.status)
          ? { ...i, status, closedAt: now, closedReason: `${d.id} ${d.status}`, ...(answer ? { answer } : {}) }
          : i,
      );
      // The card also answers the promise stored beside the question (CREW-440):
      // yes opens it (follow-up WorkItem, the agent is woken), skip / no closes it.
      const pool = await this.deps.listWorkItems().catch(() => [] as WorkItem[]);
      for (let k = 0; k < items.length; k++) {
        const i = items[k];
        if (i.type !== 'commitment' || i.status !== 'waiting_owner') continue;
        if (i.gateDecisionId !== d.id && siblingQuestion(i, items)?.id !== ref.itemId) continue;
        items[k] = await this.runGate(request, i, items, this.now(), pool, d);
      }
      await this.save(request, items, false);
    }).catch((err) => this.logger.warn('Answered question not recorded', { decisionId: d.id, error: errText(err) }));
    if (d.status === 'cancelled') return null;
    const reply = d.chosenKey && d.options.find((o) => o.key === d.chosenKey)?.label === OPEN_ITEMS_CONSTANTS.REPLY_LABEL;
    if (reply) {
      return `[DECISION ${d.id}] The owner will answer "${d.question}" in words in the thread. Wait for their message there, then act on it.`;
    }
    return fallback ?? null;
  }

  // -------------------------------------------------------------------------
  // Gates of conditional promises (CREW-440)
  // -------------------------------------------------------------------------

  /**
   * What would happen to a waiting promise now, without doing it.
   *
   * @param item - Commitment in `waiting_owner`
   * @param items - All items of its request
   * @param now - Clock
   * @param hint - A decision already in hand (the one just settled)
   * @returns The action, the item with its gate card linked, and when the owner answered
   */
  private async decideGate(
    item: RequestOpenItem,
    items: readonly RequestOpenItem[],
    now: Date,
    hint?: OwnerDecision,
  ): Promise<{ action: GateVerdict | 'surface'; item: RequestOpenItem; at: Date; decisionId?: string }> {
    const sib = siblingQuestion(item, items);
    const decisionId = item.gateDecisionId ?? sib?.decisionId;
    const linked = decisionId && decisionId !== item.gateDecisionId ? { ...item, gateDecisionId: decisionId } : item;
    if (decisionId) {
      const d = hint?.id === decisionId ? hint : await this.deps.getDecision?.(decisionId).catch(() => null);
      if (d) return { action: gateVerdict(d), item: linked, at: d.resolvedAt ? new Date(d.resolvedAt) : now, decisionId };
    }
    if (sib) {
      if (ACTIVE_OPEN_ITEM_STATUSES.has(sib.status)) return { action: 'wait', item: linked, at: now };
      // The question is closed and its card cannot be read: the item's own status says how.
      if (sib.status === 'skipped') return { action: 'skipped', item: linked, at: now, ...(decisionId ? { decisionId } : {}) };
      if (sib.status === 'resolved') {
        const answer = sib.answer ?? '';
        const action: GateVerdict = isApproval(answer) ? 'open' : answer === OPEN_ITEMS_CONSTANTS.NO_LABEL ? 'declined' : 'wait';
        return { action, item: linked, at: sib.closedAt ? new Date(sib.closedAt) : now, ...(decisionId ? { decisionId } : {}) };
      }
      return { action: 'declined', item: linked, at: now, ...(decisionId ? { decisionId } : {}) };
    }
    if (decisionId) return { action: 'wait', item: linked, at: now };
    const stuck = now.getTime() - Date.parse(item.createdAt) >= OPEN_ITEMS_CONSTANTS.GATE_SURFACE_AFTER_MS;
    return { action: stuck && !item.ownerNotifiedAt ? 'surface' : 'wait', item: linked, at: now };
  }

  /**
   * Settle one waiting promise by its gate: open it on a yes (follow-up
   * WorkItem, the reconciler starts a stopped agent), close it on a no / skip
   * (a skip tells the agent once to drop it), tell the owner when no gate can
   * ever answer it.
   *
   * @param request - Request
   * @param item - Commitment in `waiting_owner`
   * @param items - All items of the request
   * @param now - Clock
   * @param pool - Every WorkItem
   * @param hint - A decision already in hand
   * @returns The item after (the same object when nothing changed)
   */
  private async runGate(request: Request, item: RequestOpenItem, items: readonly RequestOpenItem[], now: Date, pool: readonly WorkItem[], hint?: OwnerDecision): Promise<RequestOpenItem> {
    const g = await this.decideGate(item, items, now, hint);
    const nowIso = now.toISOString();
    const why = g.decisionId ?? 'its question';
    switch (g.action) {
      case 'open': {
        const { due, source } = parseDue(g.item.text, g.at);
        this.logger.info('Conditional promise opened by the owner answer', { tkt: ticketLabel(request), item: item.id, gate: g.decisionId });
        return this.activate(request, { item: { ...g.item, status: 'open', due: due.toISOString(), dueSource: source } }, pool);
      }
      case 'skipped': {
        this.logger.info('Conditional promise dropped: the owner skipped its question', { tkt: ticketLabel(request), item: item.id, gate: g.decisionId });
        const closed: RequestOpenItem = { ...g.item, status: 'skipped', closedAt: nowIso, closedReason: `${why} skipped: the owner dropped it` };
        await this.deps.deliverToAgent(item.agent, dropNote(request, item)).catch(() => false);
        return closed;
      }
      case 'declined':
        this.logger.info('Conditional promise closed: the owner did not agree', { tkt: ticketLabel(request), item: item.id, gate: g.decisionId });
        return { ...g.item, status: 'superseded', closedAt: nowIso, closedReason: `${why}: the owner did not agree` };
      case 'surface': {
        const name = (await this.deps.displayName?.(item.agent).catch(() => undefined)) ?? item.agent;
        const note = `${name} said "${short(item.text, 160)}" once you agree, but no question is waiting on you for it. Say yes in this thread to start it, or skip it.`;
        const ok = await this.deps.postOwnerNote(request, note).catch(() => false);
        this.logger.warn('Conditional promise has no gate — owner told in the thread', { tkt: ticketLabel(request), item: item.id, posted: ok });
        return ok ? { ...g.item, ownerNotifiedAt: nowIso } : g.item;
      }
      default:
        return g.item;
    }
  }

  /**
   * One pass over every request holding a waiting promise (the CREW-440
   * backfill: promises stored before they carried a gate, e.g. TKT-374
   * c-e21ac6f0-1, are settled by the card the owner already answered). The
   * regular sweep does the same every minute; this adds a dry-run view and a
   * one-time pass at startup.
   *
   * @param opts - `apply: true` to make the changes (default: dry-run)
   * @returns How many requests / promises it examined, and what each would get
   */
  async backfillWaitingPromises(opts: { apply?: boolean } = {}): Promise<{
    dryRun: boolean;
    examinedRequests: number;
    examinedItems: number;
    rows: Array<{ requestId: string; ticket: string; item: string; action: string }>;
  }> {
    return this.serial(async () => {
      const now = this.now();
      const all = await this.deps.requests.listAll();
      const holding = all.filter((r) => r.status !== 'cancelled' && (r.openItems ?? []).some((i) => i.status === 'waiting_owner'));
      const pool = await this.deps.listWorkItems().catch(() => [] as WorkItem[]);
      const report = { dryRun: opts.apply !== true, examinedRequests: holding.length, examinedItems: 0, rows: [] as Array<{ requestId: string; ticket: string; item: string; action: string }> };
      for (const request of holding) {
        let items = [...(request.openItems ?? [])];
        let changed = false;
        for (let k = 0; k < items.length; k++) {
          if (items[k].status !== 'waiting_owner') continue;
          report.examinedItems += 1;
          const g = await this.decideGate(items[k], items, now);
          report.rows.push({ requestId: request.id, ticket: ticketLabel(request), item: items[k].id, action: g.action });
          if (opts.apply !== true || g.action === 'wait') continue;
          const next = await this.runGate(request, items[k], items, now, pool);
          if (next !== items[k]) {
            items[k] = next;
            changed = true;
          }
        }
        if (changed) items = (await this.save(request, items, false)).openItems ?? items;
      }
      this.logger.info('Waiting promises backfill', { apply: opts.apply === true, requests: report.examinedRequests, items: report.examinedItems });
      return report;
    });
  }

  // -------------------------------------------------------------------------
  // Owner skips
  // -------------------------------------------------------------------------

  /**
   * The owner skipped an open item ("I don't care about this anymore"). A
   * promise is closed, its follow-up WorkItem cancelled and the agent told
   * once to drop it; a question's card is skipped (which closes the item and
   * tells the agent). The request completes when nothing else is open.
   *
   * @param requestId - Request
   * @param itemId - Open item
   * @returns The closed item
   * @throws OpenItemsError(404 / 409)
   */
  async skipItem(requestId: string, itemId: string): Promise<RequestOpenItem> {
    const request = await this.deps.requests.getById(requestId);
    if (!request) throw new OpenItemsError(404, `Request ${requestId} not found`);
    const item = (request.openItems ?? []).find((i) => i.id === itemId);
    if (!item) throw new OpenItemsError(404, `Open item ${itemId} not found on ${ticketLabel(request)}`);
    if (!ACTIVE_OPEN_ITEM_STATUSES.has(item.status)) throw new OpenItemsError(409, `Open item ${itemId} is already ${item.status}`);
    // A question with a pending card: skip the card; its settle handler closes the item.
    if (item.type === 'question' && item.decisionId && this.deps.skipQuestion) {
      await this.deps.skipQuestion(item.decisionId).catch(() => false);
    }
    let note: string | null = null;
    const closed = await this.serial(async () => {
      const fresh = await this.deps.requests.getById(requestId);
      const cur = fresh?.openItems?.find((i) => i.id === itemId);
      if (!fresh || !cur) throw new OpenItemsError(404, `Open item ${itemId} not found`);
      if (!ACTIVE_OPEN_ITEM_STATUSES.has(cur.status)) return cur;
      const next: RequestOpenItem = { ...cur, status: 'skipped', closedAt: this.now().toISOString(), closedReason: 'skipped by the owner' };
      if (cur.type === 'commitment') {
        if (cur.workItemId) await this.closeFollowUp(cur.workItemId, 'cancelled', 'The owner skipped this promise');
        note = dropNote(fresh, cur);
      } else {
        note = `[FOLLOW-UP ${ticketLabel(fresh)}] The owner skipped this — drop it, don't ask again: "${short(cur.text, 200)}".`;
      }
      const items = (fresh.openItems ?? []).map((i) => (i.id === itemId ? next : i));
      await this.save(fresh, items, false);
      return next;
    });
    if (note) await this.deps.deliverToAgent(closed.agent, note).catch(() => false);
    this.logger.info('Open item skipped by the owner', { tkt: ticketLabel(request), item: itemId, type: closed.type });
    return closed;
  }

  // -------------------------------------------------------------------------
  // Sweep
  // -------------------------------------------------------------------------

  /**
   * Periodic pass: link late child work, catch missed readiness, nudge
   * overdue promises once and then tell the owner, sync answered questions,
   * expire stale items, close cancelled tickets' items.
   *
   * @returns Counts of what happened
   */
  async sweep(): Promise<{ ready: number; nudged: number; ownerNotes: number; expired: number; closed: number }> {
    return this.serial(async () => {
      const counts = { ready: 0, nudged: 0, ownerNotes: 0, expired: 0, closed: 0 };
      const now = this.now();
      const all = await this.deps.requests.listAll();
      const tracked = all.filter(
        (r) => r.status === 'awaiting_followup' || (r.openItems ?? []).some((i) => ACTIVE_OPEN_ITEM_STATUSES.has(i.status)),
      );
      if (tracked.length === 0) return counts;
      const pool = await this.deps.listWorkItems().catch(() => [] as WorkItem[]);
      for (const request of tracked) {
        try {
          const before = JSON.stringify(request.openItems);
          let items: RequestOpenItem[] = [];
          for (const item of request.openItems ?? []) items.push(await this.sweepItem(request, item, now, pool, counts));
          items = await this.tellOwnerAboutDroppedPromises(request, request.openItems ?? [], items, pool, now);
          const changed = JSON.stringify(items) !== before;
          const allClosed = !items.some((i) => ACTIVE_OPEN_ITEM_STATUSES.has(i.status));
          if (changed || (request.status === 'awaiting_followup' && allClosed)) await this.save(request, items, false);
          this.sweepFailures.delete(request.id);
        } catch (err) {
          // The sweep runs every minute: a request that waits on unfinished work fails the same way each time
          // (one of them wrote 1,440 warnings a day, 2026-12-23). Said once per reason.
          const error = errText(err);
          if (this.sweepFailures.get(request.id) !== error) this.logger.warn('Open-items sweep step failed', { id: request.id, error });
          this.sweepFailures.set(request.id, error);
        }
      }
      if (counts.ready + counts.nudged + counts.ownerNotes + counts.expired + counts.closed > 0) {
        this.logger.info('Open-items sweep', counts);
      }
      return counts;
    });
  }

  /**
   * Promises this sweep closed without delivery are told to the owner once,
   * in one note per request:
   * - the follow-up WorkItem was cancelled by ANOTHER agent (an agent's
   *   cleanup, a bulk script) — the cancel API records who
   *   (`metadata.cancelledBy`).
   *
   * A promise that merely expired (7 days, no progress) is NOT told here: it
   * closes as stale and appears only in the weekly summary.
   *
   * The promising agent cancelling its own follow-up, owner skips,
   * superseded promises and cancelled tickets were closed on purpose and
   * stay quiet. Before this, ~60 tracked promises were cancelled in one
   * cleanup and Owen's two article links were never sent (crewly#1015 §10).
   *
   * @param request - Request
   * @param previous - Its items before this sweep
   * @param items - Its items after this sweep (same order)
   * @param pool - Every WorkItem
   * @param now - Clock
   * @returns The items, with `ownerNotifiedAt` set on the ones the owner was told about
   */
  private async tellOwnerAboutDroppedPromises(
    request: Request,
    previous: readonly RequestOpenItem[],
    items: RequestOpenItem[],
    pool: readonly WorkItem[],
    now: Date,
  ): Promise<RequestOpenItem[]> {
    const cancelledByOther = (item: RequestOpenItem): string | null => {
      if (item.status !== 'cancelled' || !item.workItemId) return null;
      const fu = pool.find((w) => w.id === item.workItemId);
      if (!fu || fu.status !== 'cancelled') return null;
      const by = (fu.metadata ?? {})[OPEN_ITEMS_CONSTANTS.CANCELLED_BY_METADATA_KEY];
      // The orchestrator cancels follow-ups when the owner asks it to: the
      // owner knows (crewly#1015 review).
      if (by === ORCHESTRATOR_SESSION_NAME) return null;
      return typeof by === 'string' && by && by !== item.agent ? by : null;
    };
    const dropped = items.filter((item, i) => {
      const was = previous[i];
      if (!was || was.id !== item.id || item.type !== 'commitment') return false;
      if (!ACTIVE_OPEN_ITEM_STATUSES.has(was.status)) return false;
      // An expired (stale) promise is not a fresh owner ask: it is listed in the weekly summary
      // ({@link staleExpiredCommitments}), never posted into the thread.
      return cancelledByOther(item) !== null;
    });
    if (dropped.length === 0) return items;
    const lines: string[] = [];
    for (const item of dropped) {
      const name = (await this.deps.displayName?.(item.agent).catch(() => undefined)) ?? item.agent;
      const by = cancelledByOther(item);
      const byName = by ? ((await this.deps.displayName?.(by).catch(() => undefined)) ?? by) : '';
      const reason = item.closedReason?.includes(': ') ? short(item.closedReason.slice(item.closedReason.indexOf(': ') + 2), 100) : '';
      const why = `${byName} cancelled its follow-up${reason ? ` ("${reason}")` : ''}`;
      lines.push(`${name}'s promise "${short(item.text, 160)}" was closed without being delivered: ${why}. If you still want it, ask ${name} again.`);
    }
    const ok = await this.deps.postOwnerNote(request, lines.join('\n')).catch(() => false);
    this.logger.warn('Promises closed undelivered — owner told in the thread', {
      tkt: ticketLabel(request),
      items: dropped.map((i) => i.id),
      posted: ok,
    });
    if (!ok) return items;
    const nowIso = now.toISOString();
    const told = new Set(dropped.map((i) => i.id));
    return items.map((i) => (told.has(i.id) ? { ...i, ownerNotifiedAt: nowIso } : i));
  }

  /**
   * One item's sweep step.
   */
  private async sweepItem(
    request: Request,
    item: RequestOpenItem,
    now: Date,
    pool: readonly WorkItem[],
    counts: { ready: number; nudged: number; ownerNotes: number; expired: number; closed: number },
  ): Promise<RequestOpenItem> {
    if (!ACTIVE_OPEN_ITEM_STATUSES.has(item.status)) return item;
    const nowIso = now.toISOString();
    if (request.status === 'cancelled') {
      counts.closed += 1;
      if (item.workItemId) await this.closeFollowUp(item.workItemId, 'cancelled', 'The ticket was cancelled');
      if (item.decisionId) await this.deps.cancelQuestion?.(item.decisionId, 'ticket cancelled').catch(() => undefined);
      return { ...item, status: 'cancelled', closedAt: nowIso, closedReason: 'ticket cancelled' };
    }
    if (now.getTime() - Date.parse(item.createdAt) >= OPEN_ITEMS_CONSTANTS.EXPIRE_AFTER_MS) {
      counts.expired += 1;
      if (item.workItemId) await this.closeFollowUp(item.workItemId, 'cancelled', 'Expired: nothing happened for 7 days');
      // Its card must not keep live buttons for a question nobody tracks any more.
      if (item.decisionId) await this.deps.cancelQuestion?.(item.decisionId, DECISION_CONSTANTS.CLOSED_REASONS.STALE).catch(() => undefined);
      return { ...item, status: 'expired', closedAt: nowIso, closedReason: 'no activity for 7 days' };
    }
    if (item.type === 'question') {
      if (!item.decisionId || !this.deps.getDecision) return item;
      const d = await this.deps.getDecision(item.decisionId).catch(() => null);
      if (!d || d.status === 'open' || d.status === 'parked') return item;
      const status = itemStatusFor(d);
      const answer = d.chosenKey ? d.options.find((o) => o.key === d.chosenKey)?.label : d.answerText;
      counts.closed += 1;
      return { ...item, status, closedAt: nowIso, closedReason: `${d.id} ${d.status}`, ...(answer ? { answer } : {}) };
    }

    if (item.status === 'waiting_owner') {
      // No due time, no nudges. A card answer opens it; a declined or skipped card closes it.
      const before = item;
      const next = await this.runGate(request, item, request.openItems ?? [], now, pool);
      if (next.status !== before.status) counts.closed += 1;
      else if (next.ownerNotifiedAt && !before.ownerNotifiedAt) counts.ownerNotes += 1;
      return next;
    }

    // Commitment whose follow-up WorkItem was finished or cancelled (by anyone,
    // through the task API): the item is closed with it, so it cannot nudge or be re-armed.
    const followUp = item.workItemId ? pool.find((w) => w.id === item.workItemId) : undefined;
    if (followUp && ['done', 'verified', 'cancelled'].includes(followUp.status)) {
      counts.closed += 1;
      const delivered = followUp.status !== 'cancelled';
      return {
        ...item,
        status: delivered ? 'delivered' : 'cancelled',
        closedAt: nowIso,
        closedReason: `follow-up ${followUp.id.slice(0, 8)} is ${followUp.status}${!delivered && followUp.cancelReason ? `: ${short(followUp.cancelReason, 160)}` : ''}`,
      };
    }

    // Already delivered in the thread (by the agent or its delegate): close it, remind nobody.
    const linkedWork = childWorkFor(request, item, pool);
    const posted = await this.deliveredInThread(
      request,
      linkedWork.length > 0 ? { ...item, childWorkItemIds: [...new Set([...(item.childWorkItemIds ?? []), ...linkedWork])] } : item,
      pool,
    );
    if (posted) {
      counts.closed += 1;
      if (item.workItemId) await this.closeFollowUp(item.workItemId, 'delivered', 'Delivered to the owner (found in the thread)');
      return posted;
    }

    // An old commitment the owner already moved past (replied in the thread, or the ticket is
    // done): close it silently — nothing is sent to the agent or the owner (TKT-334, 2026-10-12).
    const moved = supersededReason(request, item, now);
    if (moved) {
      counts.closed += 1;
      if (item.workItemId) await this.closeFollowUp(item.workItemId, 'cancelled', moved);
      this.logger.info('Stale commitment superseded — closed without a nudge', { tkt: ticketLabel(request), item: item.id, reason: moved });
      return { ...item, status: 'superseded', closedAt: nowIso, closedReason: moved };
    }

    // Commitment: link child work started after the promise.
    let current = item;
    const children = childWorkFor(request, item, pool);
    if (children.some((id) => !(item.childWorkItemIds ?? []).includes(id))) {
      current = { ...current, childWorkItemIds: [...new Set([...(item.childWorkItemIds ?? []), ...children])] };
    }
    if (current.status === 'open' && (current.childWorkItemIds ?? []).length > 0) {
      const state = childrenState(current.childWorkItemIds ?? [], pool);
      if (state.ready) {
        counts.ready += 1;
        return this.markReady(request, current, state.finishedAt, state.done);
      }
    }
    const due = current.due ? Date.parse(current.due) : NaN;
    if (!Number.isFinite(due) || now.getTime() < due) return current;
    if (!current.nudgedAt && isPastReminderCutoff(current.createdAt, now.getTime())) {
      // Too old to nudge: the lead is told once, the item then waits for the weekly expiry.
      const told = await this.tellLeadItemIsStale(request, current, now);
      counts.nudged += 1;
      return { ...current, status: 'overdue', nudgedAt: nowIso, ...(told ? { leadNotifiedAt: nowIso } : {}) };
    }
    if (!current.nudgedAt) {
      const ref = followUpReference(request, current);
      const text =
        `[FOLLOW-UP ${ticketLabel(request)}] You promised the owner: "${short(current.text, 200)}" — due ${formatWhen(new Date(due), now)}, and it hasn't been delivered. ` +
        brand`Deliver it now, or tell the owner plainly when it will come and why. Run: ${followUpCommand(ref)} — Crewly posts it in the ticket's thread. ` +
        'First read that thread (search-chat): a teammate you handed this to may already have delivered it there — then say so and close this, never say it is undone from memory (2026-10-22: "没送到她手里" when Pia had posted twice).' +
        alreadyDeliveredHint(ref, current.id) +
        staleCommitmentNotice(current, now) +
        reminderFooter(current.wokeAt ? 2 : 1, current.createdAt, now.getTime());
      const ok = await this.remindAgent(request, current.agent, text);
      if (ok) AgentPromptReferenceService.getInstance().note(current.agent, ref, `[FOLLOW-UP ${ticketLabel(request)}]`);
      counts.nudged += 1;
      this.logger.info('Overdue promise — agent nudged', { tkt: ticketLabel(request), item: current.id, agent: current.agent, delivered: ok });
      return { ...current, status: 'overdue', nudgedAt: nowIso };
    }
    // A request past the reminder cutoff is the lead's to close, not an owner note.
    if (isPastReminderCutoff(current.createdAt, now.getTime())) return current;
    if (!current.ownerNotifiedAt && now.getTime() - Date.parse(current.nudgedAt) >= OPEN_ITEMS_CONSTANTS.OWNER_NOTE_AFTER_NUDGE_MS) {
      const note = await this.ownerNote(request, current, pool, now);
      const ok = await this.deps.postOwnerNote(request, note).catch(() => false);
      counts.ownerNotes += 1;
      this.logger.info('Overdue promise — owner told in the thread', { tkt: ticketLabel(request), item: current.id, posted: ok });
      return ok ? { ...current, status: 'overdue', ownerNotifiedAt: nowIso } : current;
    }
    return current;
  }

  /**
   * Commitments that expired as stale (7 days, no progress) since a time, for
   * the weekly / Drive summary. They are never posted as a fresh owner ask.
   *
   * @param sinceMs - Epoch ms; only items closed at or after it
   * @returns One row per expired commitment
   */
  async staleExpiredCommitments(sinceMs: number): Promise<Array<{ ticket: string; agent: string; text: string; promisedAt: string; closedAt: string }>> {
    const all = await this.deps.requests.listAll();
    const out: Array<{ ticket: string; agent: string; text: string; promisedAt: string; closedAt: string }> = [];
    for (const r of all) {
      for (const i of r.openItems ?? []) {
        if (i.type !== 'commitment' || i.status !== 'expired' || !i.closedAt || Date.parse(i.closedAt) < sinceMs) continue;
        out.push({ ticket: ticketLabel(r), agent: i.agent, text: i.text, promisedAt: i.createdAt, closedAt: i.closedAt });
      }
    }
    return out;
  }

  /**
   * The owner's note for a late promise: what, by when, and why it is late.
   *
   * @param request - Request
   * @param item - Commitment
   * @param pool - Every WorkItem
   * @param now - Clock
   * @returns Note text (English harness text; the agent's words quoted)
   */
  async ownerNote(request: Request, item: RequestOpenItem, pool: readonly WorkItem[], now: Date): Promise<string> {
    const name = (await this.deps.displayName?.(item.agent).catch(() => undefined)) ?? item.agent;
    const due = item.due ? formatWhen(new Date(item.due), now) : 'today';
    const state = childrenState(item.childWorkItemIds ?? [], pool);
    let why: string;
    if (state.pending.length > 0) {
      const parts: string[] = [];
      for (const w of state.pending.slice(0, 2)) {
        const who = w.target ? ((await this.deps.displayName?.(w.target).catch(() => undefined)) ?? w.target) : 'nobody';
        parts.push(`${who}'s part ("${short(w.title, 60)}") is still ${w.status.replace(/_/g, ' ')}`);
      }
      why = parts.join('; ');
    } else if (state.ready || item.readyAt) {
      const at = item.readyAt ? formatWhen(new Date(item.readyAt), now) : 'earlier';
      why = `the work was ready at ${at}, but ${name} hasn't posted it`;
    } else {
      why = `${name} hasn't posted it yet`;
    }
    return `${name} promised "${short(item.text, 160)}" by ${due}. It hasn't arrived: ${why}. ${name} has been reminded.`;
  }

  private async closeFollowUp(workItemId: string, outcome: 'delivered' | 'cancelled', reason: string): Promise<void> {
    await this.deps.closeFollowUp?.(workItemId, outcome, reason).catch((err) =>
      this.logger.debug('Follow-up WorkItem not closed', { workItemId, error: errText(err) }),
    );
  }
}

/**
 * The note that tells an agent once to drop a promise the owner skipped.
 *
 * @param request - Its request
 * @param item - The promise
 * @returns Note text
 */
function dropNote(request: Request, item: RequestOpenItem): string {
  return (
    `[FOLLOW-UP ${ticketLabel(request)}] The owner skipped this — drop it, don't ask again. ` +
    `You had promised: "${short(item.text, 200)}". Don't deliver it unless the owner asks again.`
  );
}

/**
 * The open-item status a settled decision leaves its question in.
 *
 * @param d - Decision
 * @returns Status (`open` while it is still pending)
 */
export function itemStatusFor(d: Pick<OwnerDecision, 'status'>): RequestOpenItem['status'] {
  switch (d.status) {
    case 'resolved':
    case 'defaulted':
      return 'resolved';
    case 'cancelled':
      return 'superseded';
    case 'expired':
      return 'expired';
    case 'skipped':
      return 'skipped';
    default:
      return 'open';
  }
}

/**
 * Message of an unknown error.
 *
 * @param err - Thrown value
 * @returns Text
 */
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
