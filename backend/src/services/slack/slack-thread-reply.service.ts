/**
 * The owner's reply to a Slack thread, written in the Cloud portal.
 *
 * The portal shows a Slack thread beside an agent's conversation. When the
 * owner answers there, this machine does two things, in this order:
 *
 *  1. posts the words into that Slack thread ("*Steve* (from Crewly): …"), so
 *     the thread in Slack reads whole;
 *  2. hands the words to the bridge as the owner's message in that thread
 *     (with the ts of the post just made), exactly as if the owner had typed
 *     them in Slack. The agent then answers into the same thread, and Slack's
 *     echo of the post is a repeat of a message already handled.
 *
 * The owner's Slack id comes from this machine's own settings, never from
 * the caller; the route is owner-only.
 *
 * @module services/slack/slack-thread-reply.service
 */

import { SLACK_THREAD_REPLY_CONSTANTS as C } from '../../constants.js';
import type { SlackIncomingMessage, SlackOutgoingMessage } from '../../types/slack.types.js';
import { toSlackMrkdwn } from './slack-mrkdwn.js';

/** What the portal sends. */
export interface SlackThreadReplyInput {
  /** The agent whose conversation the thread is shown in */
  agentSession: string;
  /** Slack channel of the thread (`C…`, `G…` or a DM `D…`) */
  channelId: string;
  /** The thread's root ts */
  threadTs: string;
  /** The owner's words */
  text: string;
  /** The portal's id for this reply: a repeat with the same id is answered from the first */
  clientMessageId?: string;
}

/** Why a reply was not made. */
export type SlackThreadReplyErrorCode = 'invalid' | 'not_connected' | 'owner_unknown' | 'no_agent_bot' | 'post_failed';

/** A refusal with a code the portal can word. */
export class SlackThreadReplyError extends Error {
  constructor(
    readonly code: SlackThreadReplyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SlackThreadReplyError';
  }

  /** HTTP status for the code. */
  get status(): number {
    return this.code === 'invalid' ? 400 : this.code === 'post_failed' ? 502 : 409;
  }
}

/** Dependencies (injectable for tests). */
export interface SlackThreadReplyDeps {
  isConnected: () => boolean;
  /** Post into Slack; returns the post's ts */
  sendMessage: (message: SlackOutgoingMessage) => Promise<string>;
  /** The owner's Slack user id as this machine knows it */
  ownerUserId: () => string | null;
  /** The owner's name for the line in Slack */
  ownerName: (userId: string) => Promise<string | null>;
  /** The agent's own Slack app token, when it has one */
  agentBotToken: (agentSession: string) => Promise<string | null>;
  /** Hand a message to the bridge as if Slack had delivered it */
  deliver: (message: SlackIncomingMessage) => void;
  /** Slack's error code of a failed post */
  errorCode: (err: unknown) => string;
  now?: () => number;
}

const CHANNEL_RE = /^[CDG][A-Z0-9]{6,}$/;
const TS_RE = /^\d{6,}\.\d{1,9}$/;

/**
 * Posts the owner's portal reply into a Slack thread and delivers it to the agent.
 */
export class SlackThreadReplyService {
  private readonly done = new Map<string, { ts: string; at: number }>();
  private readonly inFlight = new Map<string, Promise<{ ts: string }>>();
  private readonly now: () => number;

  constructor(private readonly deps: SlackThreadReplyDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Make one reply.
   *
   * @param input - Where and what
   * @returns The ts of the post in Slack
   * @throws SlackThreadReplyError
   */
  async reply(input: SlackThreadReplyInput): Promise<{ ts: string }> {
    const agentSession = typeof input.agentSession === 'string' ? input.agentSession.trim() : '';
    const channelId = typeof input.channelId === 'string' ? input.channelId.trim() : '';
    const threadTs = typeof input.threadTs === 'string' ? input.threadTs.trim() : '';
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!agentSession || !CHANNEL_RE.test(channelId) || !TS_RE.test(threadTs) || !text || text.length > C.MAX_TEXT_LENGTH) {
      throw new SlackThreadReplyError('invalid', 'agentSession, channelId, threadTs and text (up to 8000 characters) are required.');
    }
    const id = typeof input.clientMessageId === 'string' ? input.clientMessageId.trim().slice(0, 128) : '';
    if (!id) return this.post(agentSession, channelId, threadTs, text);

    const key = `${channelId}:${threadTs}:${id}`;
    const before = this.done.get(key);
    if (before && this.now() - before.at < C.REPEAT_WINDOW_MS) return { ts: before.ts };
    const running = this.inFlight.get(key);
    if (running) return running;
    const work = this.post(agentSession, channelId, threadTs, text).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    const out = await work;
    this.done.set(key, { ts: out.ts, at: this.now() });
    while (this.done.size > C.REPEAT_MAX) this.done.delete(this.done.keys().next().value as string);
    return out;
  }

  private async post(agentSession: string, channelId: string, threadTs: string, text: string): Promise<{ ts: string }> {
    if (!this.deps.isConnected()) throw new SlackThreadReplyError('not_connected', 'Slack is not connected on this machine.');
    const owner = this.deps.ownerUserId();
    if (!owner) throw new SlackThreadReplyError('owner_unknown', 'This machine does not know which Slack user is the owner.');
    const direct = channelId.startsWith('D');
    const agentToken = await this.deps.agentBotToken(agentSession);
    // A DM belongs to the agent's own Slack app: only that app can post in it.
    if (direct && !agentToken) throw new SlackThreadReplyError('no_agent_bot', 'That agent has no Slack app of its own to post with.');
    const name = (await this.deps.ownerName(owner).catch(() => null)) || 'Owner';
    const line = `*${name}* (from Crewly): ${toSlackMrkdwn(text)}`;
    // A channel: the workspace bot first, then the agent's own app when the bot is not in the room.
    const tokens: Array<string | undefined> = direct ? [agentToken as string] : [undefined, ...(agentToken ? [agentToken] : [])];
    let ts = '';
    let lastError = '';
    for (const botToken of tokens) {
      try {
        ts = await this.deps.sendMessage({ channelId, text: line, threadTs, skipChatV2Mirror: true, notAnAnswer: true, ...(botToken ? { botToken } : {}) });
        break;
      } catch (err) {
        lastError = this.deps.errorCode(err);
        if (lastError !== 'not_in_channel' && lastError !== 'channel_not_found') break;
      }
    }
    if (!ts) throw new SlackThreadReplyError('post_failed', `Slack did not take the reply${lastError ? ` (${lastError})` : ''}.`);

    this.deps.deliver({
      id: `portal-${channelId}-${ts}`,
      type: 'message',
      text,
      userId: owner,
      channelId,
      ts,
      threadTs,
      teamId: '',
      eventTs: ts,
      source: 'cloud',
      ...(direct ? { agentSession } : {}),
    });
    return { ts };
  }
}
