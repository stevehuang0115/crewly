/**
 * A decision card answered by typing in its thread, when the owner's message
 * reaches another machine of the account (a DM goes to the primary machine
 * only; the card may be another machine's).
 *
 * - The receiving machine (`forward`) finds the cards in that thread; their
 *   buttons name the machine that posted them. It sends that machine
 *   `{channel, ts, threadTs}` over the Cloud relay. No text, no user.
 * - The holding machine (`receive`) trusts nothing in it: it must hold an open
 *   card in that thread, and it reads the message from Slack itself. Only a
 *   message Slack attributes to the owner configured here, not posted by an
 *   app or bot, goes to the ordinary reply rules.
 *
 * @module services/decisions/decision-remote-reply.service
 */

import { DECISION_CONSTANTS, DECISION_REMOTE_REPLY_CONSTANTS as C, SLACK_THREAD_CONTEXT_CONSTANTS } from '../../constants.js';
import type { OwnerDecision } from '../../types/decision.types.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { parseButtonValue, slackTsAfter } from './decision-card.js';
import type { DecisionService, ThreadReplyMessage, InteractionOutcome } from './decision.service.js';

const CHANNEL_RE = /^[CDG][A-Z0-9]{2,}$/;
const TS_RE = /^\d{1,12}\.\d{1,8}$/;

/** What travels between machines. */
export interface RemoteThreadReply {
  channel: string;
  ts: string;
  threadTs: string;
}

/** A message as `conversations.replies` returns it (the parts read here). */
export interface RawThreadMessage {
  ts?: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  app_id?: string;
  subtype?: string;
  text?: string;
  blocks?: Array<{ type?: string; elements?: Array<{ action_id?: string; value?: string }> }>;
}

/** Collaborators. */
export interface RemoteReplyDeps {
  service: Pick<DecisionService, 'handleThreadReply' | 'listSince'>;
  instanceId: () => string;
  /** Whether this Slack user is the owner CONFIGURED on this machine (false when none is) */
  isConfiguredOwner: (slackUserId: string) => boolean;
  /** Bot tokens that may read the conversation `session` is in; empty = do not look */
  tokens: (session?: string) => Promise<string[]>;
  /** Send to another machine of the account; false when it cannot be reached */
  send: (instanceId: string, reply: RemoteThreadReply) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: ComponentLogger;
}

export class DecisionRemoteReplyService {
  private readonly logger: ComponentLogger;
  private readonly now: () => number;
  private readonly seen = new Map<string, number>();
  private reads: number[] = [];

  constructor(private readonly deps: RemoteReplyDeps) {
    this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('DecisionRemoteReply');
    this.now = deps.now ?? Date.now;
  }

  /**
   * Receiving side: an owner reply in a thread where this machine holds no open
   * card. Tell the machine(s) whose cards are there to read it.
   *
   * @param message - The inbound Slack message
   * @returns Machines told
   */
  async forward(message: ThreadReplyMessage & { agentSession?: string }): Promise<string[]> {
    const { channelId: channel, ts, threadTs } = message;
    if (!threadTs || threadTs === ts || message.handoffTo || message.authorAgentSession) return [];
    if (!message.userId || !this.deps.isConfiguredOwner(message.userId)) return [];
    if ((await this.openCards(channel, threadTs)).length > 0) return [];
    if (!this.claim(`out:${channel}:${ts}`)) return [];
    const thread = await this.read(await this.deps.tokens(message.agentSession), { channel, ts: threadTs }, C.MAX_PAGES);
    const self = this.deps.instanceId();
    const targets = new Set<string>();
    for (const m of thread ?? []) {
      // Cards are posted by a bot; only what was there before the reply can be what it answers.
      if (!m.bot_id || !m.ts || !slackTsAfter(ts, m.ts)) continue;
      for (const element of (m.blocks ?? []).flatMap((b) => b.elements ?? [])) {
        if (!element.action_id?.startsWith(DECISION_CONSTANTS.ACTION_PREFIX)) continue;
        const holder = parseButtonValue(element.value)?.i;
        if (holder && self && holder !== self) targets.add(holder);
      }
    }
    const told: string[] = [];
    for (const target of [...targets].slice(0, C.MAX_TARGETS)) {
      if (await this.deps.send(target, { channel, ts, threadTs }).catch(() => false)) told.push(target);
    }
    if (targets.size > 0) this.logger.info('Thread reply passed to the machine holding the card', { channel, ts, told: told.length, of: targets.size });
    return told;
  }

  /**
   * Holding side: another machine says the owner replied in a thread.
   *
   * @param payload - The relay data (untrusted)
   * @returns What the reply rules did, or null when nothing was looked at
   */
  async receive(payload: unknown): Promise<InteractionOutcome | null> {
    const p = payload as Partial<RemoteThreadReply> | null;
    const channel = typeof p?.channel === 'string' ? p.channel : '';
    const ts = typeof p?.ts === 'string' ? p.ts : '';
    const threadTs = typeof p?.threadTs === 'string' ? p.threadTs : '';
    if (!CHANNEL_RE.test(channel) || !TS_RE.test(ts) || !TS_RE.test(threadTs) || ts === threadTs) return null;
    const cards = await this.openCards(channel, threadTs);
    const open = cards.filter((d) => slackTsAfter(ts, d.card!.messageTs));
    if (open.length === 0) return null;
    // Nothing the owner said before an earlier answer in this thread answers a later question.
    const answeredAt = await this.lastAnsweredAt(channel, threadTs);
    if (Number(ts) * 1000 <= answeredAt) return null;
    const key = `in:${channel}:${ts}`;
    if (!this.claim(key)) return null;
    const messages = await this.read(await this.deps.tokens(open[0]!.asker), { channel, ts: threadTs, only: ts }, 1);
    if (!messages) {
      this.seen.delete(key); // unreadable now: a later nudge may try again
      return null;
    }
    const m = messages.find((x) => x.ts === ts);
    if (!m || m.thread_ts !== threadTs) return null;
    if (m.bot_id || m.app_id || (m.subtype && m.subtype !== 'file_share')) return null;
    if (!m.user || !this.deps.isConfiguredOwner(m.user)) return null;
    // A file or voice note needs the file itself; only typed words are taken across machines.
    const text = (m.text ?? '').trim();
    if (!text) return null;
    return this.deps.service.handleThreadReply({ channelId: channel, ts, threadTs, text, userId: m.user });
  }

  private async openCards(channel: string, threadTs: string): Promise<OwnerDecision[]> {
    return (await this.cardsIn(channel, threadTs)).filter((d) => d.status === 'open');
  }

  private async lastAnsweredAt(channel: string, threadTs: string): Promise<number> {
    const there = await this.cardsIn(channel, threadTs);
    const times = there.map((d) => Date.parse((d.status === 'open' ? d.ownerRepliedAt : d.resolvedAt) ?? '')).filter(Number.isFinite);
    return times.length ? Math.max(...times) : 0;
  }

  private async cardsIn(channel: string, threadTs: string): Promise<OwnerDecision[]> {
    return (await this.deps.service.listSince(0)).filter((d) => inThread(d, channel, threadTs));
  }

  /** Once per key within the window. */
  private claim(key: string): boolean {
    const now = this.now();
    const at = this.seen.get(key);
    if (at !== undefined && now - at < C.DEDUPE_MS) return false;
    this.seen.delete(key);
    this.seen.set(key, now);
    while (this.seen.size > C.DEDUPE_MAX) this.seen.delete(this.seen.keys().next().value as string);
    return true;
  }

  /** `conversations.replies`, rate limited here; null when no token could read it. */
  private async read(tokens: string[], where: { channel: string; ts: string; only?: string }, pages: number): Promise<RawThreadMessage[] | null> {
    const now = this.now();
    this.reads = this.reads.filter((t) => now - t < 60_000);
    if (this.reads.length >= C.READS_PER_MINUTE) {
      this.logger.warn('Too many thread reads this minute; reply not looked up', { channel: where.channel });
      return null;
    }
    this.reads.push(now);
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    for (const token of tokens) {
      try {
        const out: RawThreadMessage[] = [];
        let cursor = '';
        for (let page = 0; page < pages; page++) {
          const query = new URLSearchParams({
            channel: where.channel,
            ts: where.ts,
            limit: '100',
            ...(where.only ? { oldest: where.only, latest: where.only, inclusive: 'true' } : {}),
            ...(cursor ? { cursor } : {}),
          });
          const res = await fetchImpl(`${SLACK_THREAD_CONTEXT_CONSTANTS.API_BASE_URL}/conversations.replies?${query.toString()}`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(C.FETCH_TIMEOUT_MS),
          });
          const body = (await res.json()) as { ok?: boolean; messages?: RawThreadMessage[]; response_metadata?: { next_cursor?: string } };
          if (!body.ok) throw new Error('not readable');
          out.push(...(body.messages ?? []));
          cursor = body.response_metadata?.next_cursor ?? '';
          if (!cursor) break;
        }
        return out;
      } catch {
        // try the next token
      }
    }
    if (tokens.length > 0) this.logger.warn('No token could read the thread; reply not looked up', { channel: where.channel, tokens: tokens.length });
    return null;
  }
}

/** Whether a decision's card sits in (or starts) this thread. */
function inThread(d: OwnerDecision, channel: string, threadTs: string): boolean {
  return !!d.card && d.card.slackChannelId === channel && (d.card.threadTs === threadTs || d.card.messageTs === threadTs);
}
