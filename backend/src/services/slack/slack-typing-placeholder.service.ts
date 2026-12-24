/**
 * "Agent is working on it…" placeholders in Slack.
 *
 * Slack offers bots no typing indicator, so the moment a Slack message is
 * handed to an agent, the agent's own bot posts a placeholder ("⚙️ Ella is
 * working on it…") where the reply will appear. When the reply arrives the
 * placeholder is edited into it — no extra message. An agent that stays
 * silent past the timeout has its placeholder edited to a "still working"
 * note so nothing dangles forever.
 *
 * Only agents with an installed bot get placeholders (editing needs the
 * token that posted the message).
 *
 * @module services/slack/slack-typing-placeholder.service
 */

import { isAcknowledgement, type OwnerMessageEntry } from '../messaging/owner-message-watchdog.service.js';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import * as path from 'path';
import { SLACK_TYPING_CONSTANTS } from '../../constants.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { timeoutNoticeText, type TimeoutNoticeContext } from './slack-typing-timeout-notice.js';

/**
 * Whether an agent message is an interim note ("got it — here is my plan")
 * rather than the answer: the mirror posts it and puts the placeholder back.
 *
 * @param message - Anything carrying chat-v2 metadata
 * @returns True when flagged interim
 */
export function isInterim(message: { metadata?: Record<string, unknown> }): boolean {
  return message.metadata?.[SLACK_TYPING_CONSTANTS.INTERIM_METADATA_KEY] === true;
}

/** The slice of SlackService this service uses. */
export interface TypingSlackApi {
  isConnected(): boolean;
  sendMessage(message: {
    channelId: string;
    text: string;
    threadTs?: string;
    botToken?: string;
    username?: string;
    iconEmoji?: string;
    iconUrl?: string;
    skipChatV2Mirror?: boolean;
    notAnAnswer?: boolean;
    /** Agent session the post is on behalf of (log attribution only). */
    senderSession?: string;
  }): Promise<string>;
  updateMessage(channelId: string, messageTs: string, text: string, blocks?: undefined, botToken?: string): Promise<void>;
  deleteMessage?(channelId: string, messageTs: string, botToken?: string): Promise<void>;
  addReaction?(channelId: string, messageTs: string, emoji: string, botToken?: string): Promise<void>;
}

/** What the agent is doing while the reply is owed. */
export type TypingPhase = 'waking' | 'queued' | 'typing' | 'usage_limited';

/**
 * Why a placeholder came down without its agent posting the answer:
 * - `answered`: an answer was posted in its thread after it went up;
 * - `not-owed`: the turn ended and the message is nothing the watchdog
 *   tracks for this agent (an "ok", or another agent's message);
 * - `no-reply-needed`: the agent said so (`reply --none`).
 */
export type PlaceholderSettleReason = 'answered' | 'not-owed' | 'no-reply-needed';

/** Told when a placeholder is settled (see SlackTypingPlaceholderService.onThreadSettled). */
export type ThreadSettledListener = (
  slackChannelId: string,
  threadTs: string | undefined,
  info: { agentSession: string; why: PlaceholderSettleReason },
) => void;

/**
 * Who posts the placeholder: the agent's own bot (`botToken`) or, for an
 * agent without an installed bot, the master bot wearing the agent's
 * name/icon (`username` / `iconEmoji` / `iconUrl`). Either way the
 * message can later be edited into the reply by the same principal.
 */
export interface TypingIdentity {
  displayName: string;
  botToken?: string;
  username?: string;
  iconEmoji?: string;
  iconUrl?: string;
}

/** Where a placeholder lives and which bot posted it. */
export interface TypingPlaceholder {
  slackChannelId: string;
  ts: string;
  threadTs?: string;
  /** Undefined when the master bot posted it. */
  botToken?: string;
  displayName: string;
  phase: TypingPhase;
  /** The person's message this placeholder answers (gets ✅ when the agent settles without replying) */
  sourceTs?: string;
  /** When it was posted (ms) — the order replies are owed in */
  postedAt?: number;
}

/** Identifies one pending reply: this agent, in this Slack conversation/thread. */
export interface TypingKeyParts {
  agentSession: string;
  slackChannelId: string;
  threadTs?: string;
}

/** Constructor dependencies. */
export interface SlackTypingPlaceholderDeps {
  slack: TypingSlackApi;
  /**
   * Whether the owner-message watchdog tracks this placeholder's message as
   * an answer the agent still owes (not an acknowledgement). Such a
   * placeholder stays up at turn end unless its thread was answered
   * (specs/2026-10-02-harness-owned-routing.md §5). Absent = nothing is owed.
   */
  isOwed?: (agentSession: string, placeholder: TypingPlaceholder) => boolean;
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (t: ReturnType<typeof setTimeout>) => void;
  /**
   * Where outstanding placeholders are kept across restarts. Without it a
   * restart forgot them and nothing ever took them down (Atlas's 17:02
   * "working on it" stayed after the 17:40 restart, 2026-09-25).
   */
  storePath?: string;
  /**
   * Whether the agent is in the middle of a turn right now. Consulted when a
   * placeholder that was too young to take down at turn end is looked at
   * again; without it the second look takes it down unconditionally.
   */
  isAgentMidTurn?: (agentSession: string) => boolean;
  /** Override for {@link SLACK_TYPING_CONSTANTS.REPLACE_BY_EDIT} (tests). */
  replaceByEdit?: boolean;
  /**
   * What the timeout note can say beyond the plain line: the language of the
   * person the placeholder answers, and what the agent is doing. Absent,
   * failing or slower than {@link SLACK_TYPING_CONSTANTS.TIMEOUT_CONTEXT_WAIT_MS}
   * = the plain English line.
   */
  timeoutContext?: (agentSession: string, placeholder: TypingPlaceholder) => Promise<TimeoutNoticeContext | null>;
}

/**
 * Posts, resolves, and expires typing placeholders.
 */
/**
 * Never show a raw session id ("think-tank-atlas-b4e166f6") in a placeholder:
 * callers that could not resolve the member (ad-hoc rooms, other teams) pass
 * the session. `<team>-<member>-<8 hex>` → "Atlas"; anything else unchanged.
 *
 * @param name - Display name or session id
 * @returns Readable name
 */
export function readableAgentName(name: string): string {
  const m = /-([a-z0-9]+)-[0-9a-f]{8}$/.exec(name);
  if (!m) return name === 'crewly-orc' ? 'Orc' : name;
  return m[1].charAt(0).toUpperCase() + m[1].slice(1);
}

const FAILED_TEXT_PATTERNS = [SLACK_TYPING_CONSTANTS.FAILED_TEXT, SLACK_TYPING_CONSTANTS.APPROVAL_WAIT_TEXT].map(
  (text) => new RegExp('^' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{name\\\}/g, '.+').replace(/\\\{card\\\}/g, '.*') + '$'),
);

/**
 * Whether a Slack message is a typing placeholder that was turned into the
 * "couldn't take this message" notice. The agent never got the message, so
 * it must not count as the message having been answered. (The other phases —
 * waking, queued, working, timed out — mean the agent holds it.)
 *
 * @param text - Slack message text
 * @returns True when the text is the failed-placeholder notice
 */
export function isFailedPlaceholderText(text: string): boolean {
  return FAILED_TEXT_PATTERNS.some((p) => p.test(text.trim()));
}

const HOLDING_TEXT_PATTERNS = [
  SLACK_TYPING_CONSTANTS.TYPING_TEXT,
  SLACK_TYPING_CONSTANTS.WAKING_TEXT,
  SLACK_TYPING_CONSTANTS.WAKING_SLOW_TEXT,
  SLACK_TYPING_CONSTANTS.QUEUED_TEXT,
  SLACK_TYPING_CONSTANTS.USAGE_LIMITED_TEXT,
  SLACK_TYPING_CONSTANTS.TIMEOUT_TEXT,
  SLACK_TYPING_CONSTANTS.TIMEOUT_TASK_TEXT,
  SLACK_TYPING_CONSTANTS.TIMEOUT_WAITING_TEXT,
  SLACK_TYPING_CONSTANTS.TIMEOUT_TEXT_ZH,
  SLACK_TYPING_CONSTANTS.TIMEOUT_TASK_TEXT_ZH,
  SLACK_TYPING_CONSTANTS.TIMEOUT_WAITING_TEXT_ZH,
].map((text) => {
  // Slack returns the leading emoji as a shortcode (":gear:"), so only the
  // words after the name are matched. `{task}` / `{who}` stand for any text.
  const tail = text.slice(text.indexOf('{name}') + '{name}'.length);
  return new RegExp('.+' + tail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{[a-z]+\\\}/g, '.+') + '$');
});

/**
 * Whether a Slack message is a typing placeholder that still stands for a
 * reply to come (waking, queued, working, timed out): the agent holds the
 * message but has not answered it.
 *
 * @param text - Slack message text
 * @returns True when the text is such a placeholder
 */
export function isHoldingPlaceholderText(text: string): boolean {
  const trimmed = text.trim();
  return HOLDING_TEXT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export class SlackTypingPlaceholderService {
  private readonly logger: ComponentLogger;
  private readonly pending = new Map<string, { placeholder: TypingPlaceholder; timer: ReturnType<typeof setTimeout>; slowTimer?: ReturnType<typeof setTimeout>; startedAt: number; pickedUp?: boolean }>();
  /**
   * Placeholders that timed out into "still working on this". The reply that
   * finally arrives must still remove them: forgetting them at timeout left
   * the owner a "⏱ still working" line under every slow answer (2026-09-25).
   */
  private readonly expired = new Map<string, { placeholder: TypingPlaceholder; at: number }>();
  /** Placeholders being posted right now (two copies of one message must not post two). */
  private readonly inFlight = new Map<string, Promise<TypingPlaceholder | null>>();
  /**
   * One operation at a time per thread. An interim note (take the
   * placeholder down, put a fresh one back) racing the final answer let the
   * answer find nothing to replace and then the fresh placeholder appear
   * under it, where it stayed (2026-09-28).
   */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Agents with a turn-end second look already scheduled. */
  private readonly recheckScheduled = new Set<string>();
  /**
   * When an answer was last posted in a thread (`<channel>:<threadTs>`), by
   * anyone — a placeholder is only ✅-settled at turn end when its thread got
   * one (specs/2026-10-02-harness-owned-routing.md §5).
   */
  private readonly answeredAt = new Map<string, number>();
  /**
   * Keys of placeholders whose agent was stopped while it still owed the
   * answer. They stay up (in the 'queued' phase) through the stop's turn-end
   * settle, until the answer is posted or the agent runs again.
   */
  private readonly heldForRestart = new Set<string>();
  /**
   * `<agent>:<channel>` → until (epoch ms): Slack said this agent's bot cannot
   * post there (channel_not_found / not_in_channel — e.g. its bot was never
   * invited to a private channel). No placeholder is tried there until then,
   * so every new message does not repeat the same failing call and warning.
   */
  private readonly unreachable = new Map<string, number>();
  /** Told when a thread gets a placeholder or an answer (see {@link onThreadActivity}). */
  private readonly threadListeners = new Set<(slackChannelId: string, threadTs?: string) => void>();
  /** Told when a thread got its answer (see {@link onThreadAnswered}). */
  private readonly answeredListeners = new Set<(slackChannelId: string, threadTs?: string) => void>();
  /** Told when a placeholder was settled without a reply (see {@link onThreadSettled}). */
  private readonly settledListeners = new Set<ThreadSettledListener>();

  /**
   * @param deps - Slack slice plus optional timer overrides for tests
   */
  constructor(private readonly deps: SlackTypingPlaceholderDeps) {
    this.logger = LoggerService.getInstance().createComponentLogger('SlackTyping');
    this.loadPersisted();
  }

  /**
   * Post a placeholder for a reply that is now owed. Replaces a still-pending
   * placeholder for the same key (a second message before the first reply)
   * by leaving the old one alone and tracking the new one only.
   *
   * @param key - Agent + conversation (+ thread)
   * @param identity - The agent's bot token and display name
   * @returns The placeholder, or null when Slack is disconnected or the post failed
   */
  async begin(
    key: TypingKeyParts,
    identity: TypingIdentity,
    phase: TypingPhase = 'typing',
    sourceTs?: string,
  ): Promise<TypingPlaceholder | null> {
    if (!this.deps.slack.isConnected()) return null;
    this.notifyThread(key);
    const k = keyOf(key);
    const existing = this.pending.get(k);
    if (existing) {
      // Seen was about the earlier message, not this one.
      existing.pickedUp = false;
      // A second message under the same placeholder: the latest one is what
      // gets the ✅ if the agent settles without replying.
      if (sourceTs) existing.placeholder.sourceTs = sourceTs;
      return existing.placeholder;
    }
    const running = this.inFlight.get(k);
    if (running) return running;
    // Behind any answer being posted in this thread right now: the answer
    // takes down what is there, then this placeholder goes up — never the
    // other way round.
    const task = this.withLock(k, async () => {
      const now = this.pending.get(k);
      if (now) {
        if (sourceTs) now.placeholder.sourceTs = sourceTs;
        return now.placeholder;
      }
      return this.post(k, key, identity, phase, sourceTs);
    }).finally(() => this.inFlight.delete(k));
    this.inFlight.set(k, task);
    return task;
  }

  /**
   * Be told whenever a thread gets a placeholder (posted by anyone — the
   * agent's `--working`, the router, the harness) or an answer. The
   * harness's own "working on it" watch uses this to stand down.
   *
   * @param listener - Called with the Slack channel and thread
   * @returns Unsubscribe function
   */
  onThreadActivity(listener: (slackChannelId: string, threadTs?: string) => void): () => void {
    this.threadListeners.add(listener);
    return () => {
      this.threadListeners.delete(listener);
    };
  }

  /**
   * Be told when a thread got its answer: a placeholder was edited into the
   * reply (or replaced by it), or taken down because the agent answered with
   * a file. An interim note (the placeholder comes back) does not count.
   *
   * @param listener - Called with the Slack channel and thread
   * @returns Unsubscribe function
   */
  onThreadAnswered(listener: (slackChannelId: string, threadTs?: string) => void): () => void {
    this.answeredListeners.add(listener);
    return () => {
      this.answeredListeners.delete(listener);
    };
  }

  /**
   * Be told when an agent's placeholder was taken down without the agent
   * posting its own answer (the owner's message gets ✅). `info.why` says
   * whether that settles the message: only `answered` means the thread got
   * an answer (crewly#1015 §3) — `not-owed` and `no-reply-needed` say
   * nothing about other agents' obligations in the thread.
   *
   * @param listener - Called with the Slack channel, thread, agent and why
   * @returns Unsubscribe function
   */
  onThreadSettled(listener: ThreadSettledListener): () => void {
    this.settledListeners.add(listener);
    return () => {
      this.settledListeners.delete(listener);
    };
  }

  private notifyListeners(
    listeners: Set<(slackChannelId: string, threadTs?: string) => void>,
    slackChannelId: string,
    threadTs?: string,
  ): void {
    for (const listener of listeners) {
      try {
        listener(slackChannelId, threadTs);
      } catch (err) {
        this.logger.debug('Thread listener threw', { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  private notifyThread(key: TypingKeyParts): void {
    for (const listener of this.threadListeners) {
      try {
        listener(key.slackChannelId, key.threadTs);
      } catch (err) {
        this.logger.debug('Thread activity listener threw', { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /**
   * Run `fn` after every earlier operation on the same thread has finished.
   *
   * @param k - Thread key
   * @param fn - The operation
   * @returns Its result
   */
  private withLock<T>(k: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(k) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.locks.set(k, tail);
    void tail.then(() => {
      if (this.locks.get(k) === tail) this.locks.delete(k);
    });
    return run;
  }

  /**
   * Move a pending placeholder to another phase (e.g. the agent finished
   * waking and now holds the message → "is working on it…"; its start is
   * deferred and the message is held on its queue → "will pick this up shortly…"). No-op when nothing
   * is pending or the phase is unchanged.
   *
   * @param key - Agent + conversation (+ thread)
   * @param phase - New phase
   */
  async setPhase(key: TypingKeyParts, phase: TypingPhase): Promise<void> {
    const k = keyOf(key);
    await this.inFlight.get(k);
    const entry = this.pending.get(k);
    if (!entry || entry.placeholder.phase === phase) return;
    // The agent was shown the message before its dispatch finished reporting
    // it as queued: "will pick this up shortly" would be out of date.
    if (phase === 'queued' && entry.pickedUp) return;
    entry.placeholder.phase = phase;
    if (entry.slowTimer) {
      (this.deps.clearTimer ?? clearTimeout)(entry.slowTimer);
      entry.slowTimer = undefined;
    }
    await this.edit(entry.placeholder, this.textFor(phase, entry.placeholder.displayName));
  }

  /**
   * The agent has now seen the message that waited on its queue: "will pick
   * this up shortly" becomes "is working on it…". Any other phase stays.
   *
   * @param key - Agent + conversation (+ thread)
   */
  async pickedUp(key: TypingKeyParts): Promise<void> {
    const k = keyOf(key);
    await this.inFlight.get(k);
    const entry = this.pending.get(k);
    if (!entry) return;
    entry.pickedUp = true;
    if (entry.placeholder.phase === 'queued') await this.setPhase(key, 'typing');
  }

  /**
   * The reply will not come (agent could not be started / delivery
   * failed): say so in place of the placeholder and stop tracking it.
   *
   * @param key - Agent + conversation (+ thread)
   * @param approvalCard - Set when the agent is stopped on an auto-run approval card: the notice names the card instead (`''` when it has no id yet)
   */
  async fail(key: TypingKeyParts, approvalCard?: string): Promise<void> {
    const k = keyOf(key);
    await this.inFlight.get(k);
    const [placeholder, ...others] = this.takeAll(key);
    if (!placeholder) return;
    const template =
      approvalCard === undefined ? SLACK_TYPING_CONSTANTS.FAILED_TEXT : SLACK_TYPING_CONSTANTS.APPROVAL_WAIT_TEXT.replace('{card}', approvalCard);
    await this.edit(placeholder, template.replace('{name}', readableAgentName(placeholder.displayName)));
    for (const other of others) await this.remove(other);
  }

  /**
   * The agent was stopped (slot eviction, memory, runtime exit) while it owes
   * the answer: its placeholders must not be taken down as "answered" by the
   * turn-end settle the stop triggers. They go to the 'queued' phase ("will
   * pick this up shortly") and stay until the answer is posted or the agent
   * runs again ({@link releaseHold}). The hold is set before any Slack call so
   * a settle racing the stop already sees it.
   *
   * @param agentSession - The stopped agent
   * @returns How many placeholders are held
   */
  async holdForRestart(agentSession: string): Promise<number> {
    const prefix = `${agentSession}:`;
    const held: Array<{ key: TypingKeyParts; pending: boolean }> = [];
    for (const [k, { placeholder }] of this.pending) {
      if (!k.startsWith(prefix)) continue;
      this.heldForRestart.add(k);
      held.push({ key: { agentSession, slackChannelId: placeholder.slackChannelId, ...(placeholder.threadTs ? { threadTs: placeholder.threadTs } : {}) }, pending: true });
    }
    for (const k of this.expired.keys()) {
      if (k.startsWith(prefix)) this.heldForRestart.add(k);
    }
    for (const h of held) {
      const entry = this.pending.get(keyOf(h.key));
      if (entry) entry.pickedUp = false;
      try {
        await this.setPhase(h.key, 'queued');
      } catch (err) {
        this.logger.debug('Could not move a held placeholder to queued', { error: err instanceof Error ? err.message : String(err) });
      }
    }
    const total = [...this.heldForRestart].filter((k) => k.startsWith(prefix)).length;
    if (total > 0) this.logger.info('Placeholders kept up: the agent was stopped while it still owes the answer', { agentSession, count: total });
    return total;
  }

  /**
   * The agent runs again: its held placeholders are settled by its own turns.
   *
   * @param agentSession - The agent
   */
  releaseHold(agentSession: string): void {
    const prefix = `${agentSession}:`;
    for (const k of [...this.heldForRestart]) if (k.startsWith(prefix)) this.heldForRestart.delete(k);
  }

  private textFor(phase: TypingPhase, name: string): string {
    const template =
      phase === 'waking'
        ? SLACK_TYPING_CONSTANTS.WAKING_TEXT
        : phase === 'queued'
          ? SLACK_TYPING_CONSTANTS.QUEUED_TEXT
          : phase === 'usage_limited'
            ? SLACK_TYPING_CONSTANTS.USAGE_LIMITED_TEXT
            : SLACK_TYPING_CONSTANTS.TYPING_TEXT;
    return template.replace('{name}', readableAgentName(name));
  }

  private async edit(placeholder: TypingPlaceholder, text: string): Promise<void> {
    try {
      await this.deps.slack.updateMessage(placeholder.slackChannelId, placeholder.ts, text, undefined, placeholder.botToken);
    } catch (err) {
      this.logger.debug('Typing placeholder edit failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async post(
    k: string,
    key: TypingKeyParts,
    identity: TypingIdentity,
    phase: TypingPhase,
    sourceTs?: string,
  ): Promise<TypingPlaceholder | null> {
    const reach = `${key.agentSession}:${key.slackChannelId}`;
    const blockedUntil = this.unreachable.get(reach);
    if (blockedUntil !== undefined) {
      if (Date.now() < blockedUntil) return null;
      this.unreachable.delete(reach);
    }
    try {
      const ts = await this.deps.slack.sendMessage({
        channelId: key.slackChannelId,
        text: this.textFor(phase, identity.displayName),
        ...(key.threadTs ? { threadTs: key.threadTs } : {}),
        ...principalOf(identity),
        skipChatV2Mirror: true,
        notAnAnswer: true,
      });
      const placeholder: TypingPlaceholder = {
        slackChannelId: key.slackChannelId,
        ts,
        ...(key.threadTs ? { threadTs: key.threadTs } : {}),
        ...(identity.botToken ? { botToken: identity.botToken } : {}),
        displayName: identity.displayName,
        phase,
        ...(sourceTs ? { sourceTs } : {}),
        postedAt: Date.now(),
      };
      const setTimer = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
      const unref = (t: ReturnType<typeof setTimeout>): void => {
        if (typeof (t as { unref?: () => void }).unref === 'function') (t as { unref: () => void }).unref();
      };
      const timer = setTimer(() => void this.expire(k, key.agentSession), this.deps.timeoutMs ?? SLACK_TYPING_CONSTANTS.TIMEOUT_MS);
      unref(timer);
      const entry: { placeholder: TypingPlaceholder; timer: ReturnType<typeof setTimeout>; slowTimer?: ReturnType<typeof setTimeout>; startedAt: number } = { placeholder, timer, startedAt: Date.now() };
      if (phase === 'waking') {
        // A cold start that drags on gets an honest note instead of a stale "waking up…".
        entry.slowTimer = setTimer(() => {
          if (this.pending.get(k)?.placeholder.phase === 'waking') {
            void this.edit(placeholder, SLACK_TYPING_CONSTANTS.WAKING_SLOW_TEXT.replace('{name}', identity.displayName));
          }
        }, SLACK_TYPING_CONSTANTS.WAKING_SLOW_MS);
        unref(entry.slowTimer);
      }
      this.pending.set(k, entry);
      this.persist();
      return placeholder;
    } catch (err) {
      // At debug this was invisible — the running log level emits none, so a
      // channel where the placeholder never posts looks identical to one
      // where the agent never answered (2026-09-21).
      const error = err instanceof Error ? err.message : String(err);
      if (SLACK_TYPING_CONSTANTS.UNREACHABLE_CHANNEL_ERROR.test(error)) {
        this.unreachable.set(reach, Date.now() + SLACK_TYPING_CONSTANTS.UNREACHABLE_CHANNEL_MS);
        this.logger.warn('Typing placeholder not posted: this agent\'s bot cannot post in the channel (not a member?); no placeholder is tried there for a while', {
          key: k,
          error,
          retryAfterMin: Math.round(SLACK_TYPING_CONSTANTS.UNREACHABLE_CHANNEL_MS / 60_000),
        });
        return null;
      }
      this.logger.warn('Typing placeholder not posted — no "working on it" will show', { key: k, error });
      return null;
    }
  }

  /**
   * Take the placeholder for a reply that just arrived (cancels its timeout).
   *
   * @param key - Agent + conversation (+ thread)
   * @returns The placeholder to edit, or null when none is pending
   */
  take(key: TypingKeyParts): TypingPlaceholder | null {
    const k = keyOf(key);
    const entry = this.pending.get(k);
    if (!entry) {
      const late = this.expired.get(k);
      if (!late) return null;
      this.expired.delete(k);
      this.persist();
      return late.placeholder;
    }
    (this.deps.clearTimer ?? clearTimeout)(entry.timer);
    if (entry.slowTimer) (this.deps.clearTimer ?? clearTimeout)(entry.slowTimer);
    this.pending.delete(k);
    this.persist();
    return entry.placeholder;
  }

  /**
   * Every placeholder outstanding in one thread (pending and timed out),
   * oldest first, no longer tracked. Timers are cancelled.
   *
   * @param key - Agent + conversation (+ thread)
   * @returns The placeholders, oldest first
   */
  private takeAll(key: TypingKeyParts): TypingPlaceholder[] {
    const k = keyOf(key);
    const out: TypingPlaceholder[] = [];
    this.heldForRestart.delete(k);
    // A timed-out placeholder is always the older one: a pending one is only
    // posted for a key once the previous one has left `pending`.
    const late = this.expired.get(k);
    if (late) {
      this.expired.delete(k);
      out.push(late.placeholder);
    }
    const entry = this.pending.get(k);
    if (entry) {
      (this.deps.clearTimer ?? clearTimeout)(entry.timer);
      if (entry.slowTimer) (this.deps.clearTimer ?? clearTimeout)(entry.slowTimer);
      this.pending.delete(k);
      out.push(entry.placeholder);
    }
    if (out.length > 0) this.persist();
    return out;
  }

  /**
   * Take one placeholder off Slack: deleted, or — where this bot cannot
   * delete — edited to the settled note so it no longer reads as pending.
   *
   * @param placeholder - The placeholder
   */
  private async remove(placeholder: TypingPlaceholder): Promise<void> {
    try {
      if (this.deps.slack.deleteMessage) {
        await this.deps.slack.deleteMessage(placeholder.slackChannelId, placeholder.ts, placeholder.botToken);
      } else {
        await this.deps.slack.updateMessage(
          placeholder.slackChannelId,
          placeholder.ts,
          SLACK_TYPING_CONSTANTS.SETTLED_TEXT.replace('{name}', placeholder.displayName),
          undefined,
          placeholder.botToken,
        );
      }
    } catch (err) {
      // Already gone (message_not_found) is the common case and harmless.
      this.logger.debug('Could not take a typing placeholder down', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * The answer for a thread arrived: it takes the place of the thread's
   * placeholder, and no other placeholder is left in that thread.
   *
   * With REPLACE_BY_EDIT (default) the OLDEST placeholder in the thread is
   * edited into the answer and every other one there is deleted — one
   * answer covering two messages sent back to back leaves nothing behind
   * (2026-09-28). Otherwise (the 2026-09-23 behaviour: an edit raises no
   * notification) the answer is posted as a new message and the
   * placeholders are deleted after it, so the thread never goes without
   * either. A failed edit falls back to posting.
   *
   * Waits for a placeholder still being posted in that thread, and for any
   * other operation there, so a placeholder can never go up after the
   * answer that should have replaced it.
   *
   * @param key - Agent + conversation (+ thread)
   * @param text - The reply
   * @param identity - The agent's bot token
   * @param opts - `reopen`: the reply is an interim note — put a fresh placeholder back under it, in the same step;
   *   `onMessageTs`: called with the ts of the Slack message that now carries the reply (the edited placeholder, or the new post)
   * @returns 'edited' when a placeholder became the reply, 'replaced' when the reply was posted and a placeholder removed, 'posted' when there was none
   */
  async resolve(
    key: TypingKeyParts,
    text: string,
    identity: TypingIdentity,
    opts: { reopen?: TypingPhase; onMessageTs?: (ts: string) => void } = {},
  ): Promise<'replaced' | 'edited' | 'posted'> {
    const k = keyOf(key);
    this.notifyThread(key);
    await this.inFlight.get(k);
    return this.withLock(k, async () => {
      const [oldest, ...others] = this.takeAll(key);
      let outcome: 'replaced' | 'edited' | 'posted' | null = null;
      const byEdit = this.deps.replaceByEdit ?? SLACK_TYPING_CONSTANTS.REPLACE_BY_EDIT;
      if (oldest && (byEdit || !this.deps.slack.deleteMessage)) {
        try {
          await this.deps.slack.updateMessage(oldest.slackChannelId, oldest.ts, text, undefined, oldest.botToken);
          outcome = 'edited';
          opts.onMessageTs?.(oldest.ts);
        } catch (err) {
          this.logger.warn('Could not edit the typing placeholder into the reply — posting it instead', {
            key: k,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (!outcome) {
        const postedTs = await this.deps.slack.sendMessage({
          channelId: key.slackChannelId,
          text,
          ...(key.threadTs ? { threadTs: key.threadTs } : {}),
          ...principalOf(identity),
          senderSession: key.agentSession,
          skipChatV2Mirror: true,
          // An interim note: the answer is still owed, so the unanswered
          // watchdog must keep waiting for it.
          ...(opts.reopen ? { notAnAnswer: true } : {}),
        });
        if (postedTs) opts.onMessageTs?.(postedTs);
        if (oldest && this.deps.slack.deleteMessage) {
          try {
            await this.deps.slack.deleteMessage(oldest.slackChannelId, oldest.ts, oldest.botToken);
          } catch (err) {
            // The reply is up; a leftover "working on it…" is untidy, not wrong.
            this.logger.warn('Could not remove the typing placeholder after posting the reply', {
              key: k,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          outcome = 'replaced';
        } else {
          outcome = 'posted';
        }
      }
      // One answer covered several messages in this thread: their
      // placeholders go too.
      for (const other of others) await this.remove(other);
      if (others.length > 0) {
        this.logger.info('Answer covered several placeholders in one thread — extra ones taken down', { key: k, count: others.length });
      }
      if (opts.reopen) await this.post(k, key, identity, opts.reopen);
      else {
        this.notifyListeners(this.answeredListeners, key.slackChannelId, key.threadTs);
        this.noteAnswerPosted(key.slackChannelId, key.threadTs);
      }
      return outcome;
    });
  }

  /**
   * The agent answered in this thread some other way (a file, a post with
   * its own thread): take every placeholder in the thread down.
   *
   * @param key - Agent + conversation (+ thread)
   * @returns How many were taken down
   */
  async dropThread(key: TypingKeyParts): Promise<number> {
    const k = keyOf(key);
    this.notifyThread(key);
    await this.inFlight.get(k);
    return this.withLock(k, async () => {
      const all = this.takeAll(key);
      for (const p of all) await this.remove(p);
      this.notifyListeners(this.answeredListeners, key.slackChannelId, key.threadTs);
      this.noteAnswerPosted(key.slackChannelId, key.threadTs);
      return all.length;
    });
  }

  /**
   * Take an agent's placeholder in a thread down quietly — no "answered",
   * no ✅, no listeners: the routing that posted it was replaced by a rescue
   * hand-off (crewly#1015 follow-up L2).
   *
   * @param key - Agent + conversation (+ thread)
   * @returns How many were taken down
   */
  async withdraw(key: TypingKeyParts): Promise<number> {
    const k = keyOf(key);
    await this.inFlight.get(k);
    return this.withLock(k, async () => {
      const all = this.takeAll(key);
      for (const p of all) await this.remove(p);
      if (all.length > 0) this.persist();
      return all.length;
    });
  }

  /**
   * Whether a placeholder (pending or timed out) is outstanding in this thread.
   *
   * @param key - Agent + conversation (+ thread)
   * @returns True when the agent owes an answer there
   */
  owes(key: TypingKeyParts): boolean {
    const k = keyOf(key);
    return this.pending.has(k) || this.expired.has(k) || this.inFlight.has(k);
  }

  /**
   * Whether any agent's placeholder (pending, being posted, or timed out into
   * "still working") shows in this Slack thread.
   *
   * @param slackChannelId - Slack channel or DM
   * @param threadTs - Thread root
   * @returns True when a "working on it" is visible there
   */
  owesThread(slackChannelId: string, threadTs: string): boolean {
    const suffix = `:${slackChannelId}:${threadTs}`;
    for (const k of this.pending.keys()) if (k.endsWith(suffix)) return true;
    for (const k of this.inFlight.keys()) if (k.endsWith(suffix)) return true;
    for (const k of this.expired.keys()) if (k.endsWith(suffix)) return true;
    return false;
  }

  /**
   * The conversation an agent still owes an answer in, on one Slack channel
   * or DM: its pending (or timed-out) placeholder, OLDEST first. An agent that
   * answers with the `slack-post` skill instead of its reply skill names no
   * thread; this is where that answer belongs. Oldest, because answers come
   * in the order questions were asked: newest-first put the answer owed in
   * an earlier thread under the latest question (2026-09-28).
   *
   * `maxAgeMs` limits this to placeholders posted that recently. An answer
   * comes within its turn; a post hours later is a new topic, and capturing
   * it into an old thread hid scheduled output there and returned no ts
   * (#808: a 16:00 email triage landed in a 13:34 thread).
   *
   * @param agentSession - The agent
   * @param slackChannelId - Channel or DM it is posting to
   * @param opts - `maxAgeMs`: ignore placeholders posted longer ago; `now`: clock (tests)
   * @returns The key of the owed reply, or null
   */
  findOwed(
    agentSession: string,
    slackChannelId: string,
    opts: { maxAgeMs?: number; now?: number } = {},
  ): TypingKeyParts | null {
    this.pruneExpired();
    const candidates: Array<{ key: TypingKeyParts; at: number }> = [];
    for (const [k, { placeholder, startedAt }] of this.pending) {
      if (placeholder.slackChannelId === slackChannelId && k.startsWith(`${agentSession}:`)) {
        candidates.push({ key: { agentSession, slackChannelId, ...(placeholder.threadTs ? { threadTs: placeholder.threadTs } : {}) }, at: placeholder.postedAt ?? startedAt });
      }
    }
    for (const [k, { placeholder, at }] of this.expired) {
      if (placeholder.slackChannelId === slackChannelId && k.startsWith(`${agentSession}:`)) {
        candidates.push({ key: { agentSession, slackChannelId, ...(placeholder.threadTs ? { threadTs: placeholder.threadTs } : {}) }, at: placeholder.postedAt ?? at });
      }
    }
    const now = opts.now ?? Date.now();
    const fresh = opts.maxAgeMs === undefined
      ? candidates
      : candidates.filter((c) => now - c.at <= opts.maxAgeMs!);
    fresh.sort((a, b) => a.at - b.at);
    return fresh[0]?.key ?? null;
  }

  /**
   * An answer was posted in this thread (any path: a reply, a file, a post
   * naming the thread). Lets {@link settleTurnWithoutReply} take the
   * thread's leftover placeholders down.
   *
   * @param slackChannelId - Channel / DM
   * @param threadTs - Thread (undefined = top level)
   * @param at - When (epoch ms; default now)
   */
  noteAnswerPosted(slackChannelId: string, threadTs: string | undefined, at: number = Date.now()): void {
    this.pruneAnswered(at);
    this.answeredAt.set(`${slackChannelId}:${threadTs ?? ''}`, at);
    this.persist();
  }

  /**
   * Forget answers older than {@link SLACK_TYPING_CONSTANTS.ANSWERED_KEEP_MS}.
   *
   * @param now - Clock (epoch ms)
   */
  private pruneAnswered(now: number = Date.now()): void {
    const cutoff = now - SLACK_TYPING_CONSTANTS.ANSWERED_KEEP_MS;
    for (const [k, at] of this.answeredAt) if (at < cutoff) this.answeredAt.delete(k);
  }

  /** @returns How many answered threads are remembered (tests) */
  get answeredCount(): number {
    return this.answeredAt.size;
  }

  /**
   * Whether an answer was posted in the placeholder's thread after it went up.
   *
   * @param placeholder - Placeholder
   * @param since - When it started (epoch ms)
   * @returns True when the thread was answered
   */
  private answeredSince(placeholder: TypingPlaceholder, since: number): boolean {
    const at = this.answeredAt.get(`${placeholder.slackChannelId}:${placeholder.threadTs ?? ''}`);
    return at !== undefined && at >= since;
  }

  /**
   * Whether a placeholder must stay up when the agent's turn ends: its
   * message is one the watchdog tracks as owed (not an "ok"/"好") and no
   * answer was posted in its thread since it went up.
   *
   * @param agentSession - Agent
   * @param placeholder - Placeholder
   * @param since - When it went up (epoch ms)
   * @returns True to keep it
   */
  private keepAtTurnEnd(agentSession: string, placeholder: TypingPlaceholder, since: number): boolean {
    if (this.answeredSince(placeholder, since)) return false;
    try {
      return this.deps.isOwed?.(agentSession, placeholder) === true;
    } catch {
      return false;
    }
  }

  /**
   * The agent finished its turn. A placeholder it still owes (pending, or
   * timed out into "still working") is taken down — with ✅ on the person's
   * message — when its thread was answered, or when its message needs no
   * answer (an acknowledgement, or nothing the watchdog tracks: the agent
   * chose not to reply to an "ok"/"好", 1.20.136). A message the watchdog
   * tracks as owed, with no answer in its thread, keeps its placeholder and
   * the watchdog chases the agent (specs/2026-10-02-harness-owned-routing.md
   * §5): ✅ on a message that was never answered (TKT-187) is gone. An agent
   * that decides an owed message needs no answer says so with `reply --none`
   * ({@link settleNoReplyNeeded}).
   *
   * @param agentSession - Agent whose turn ended
   * @param now - Clock (tests)
   * @returns How many placeholders were removed
   */
  async settleTurnWithoutReply(agentSession: string, now: number = Date.now()): Promise<number> {
    const minAge = SLACK_TYPING_CONSTANTS.SETTLE_MIN_AGE_MS;
    const victims: TypingPlaceholder[] = [];
    const why = new Map<TypingPlaceholder, PlaceholderSettleReason>();
    let youngest: number | null = null;
    const clear = this.deps.clearTimer ?? ((t: ReturnType<typeof setTimeout>) => clearTimeout(t));
    for (const [k, entry] of [...this.pending]) {
      if (!k.startsWith(`${agentSession}:`)) continue;
      if (this.heldForRestart.has(k)) continue;
      if (this.keepAtTurnEnd(agentSession, entry.placeholder, entry.startedAt)) continue;
      if (now - entry.startedAt < minAge) {
        youngest = Math.max(youngest ?? 0, entry.startedAt);
        continue;
      }
      if (this.inFlight.has(k)) continue;
      clear(entry.timer);
      if (entry.slowTimer) clear(entry.slowTimer);
      this.pending.delete(k);
      victims.push(entry.placeholder);
      why.set(entry.placeholder, this.answeredSince(entry.placeholder, entry.startedAt) ? 'answered' : 'not-owed');
    }
    for (const [k, { placeholder, at }] of [...this.expired]) {
      if (!k.startsWith(`${agentSession}:`)) continue;
      if (this.heldForRestart.has(k)) continue;
      if (this.keepAtTurnEnd(agentSession, placeholder, placeholder.postedAt ?? at)) continue;
      this.expired.delete(k);
      victims.push(placeholder);
      why.set(placeholder, this.answeredSince(placeholder, placeholder.postedAt ?? at) ? 'answered' : 'not-owed');
    }
    await this.settleVictims(agentSession, victims, (p) => why.get(p) ?? 'not-owed');
    if (youngest !== null) this.scheduleSettleRecheck(agentSession, youngest + minAge + SLACK_TYPING_CONSTANTS.SETTLE_RECHECK_MARGIN_MS);
    return victims.length;
  }

  /**
   * `reply --none`: the agent says this thread needs no answer. Its
   * placeholders there come down with ✅ on the person's message.
   *
   * @param agentSession - Agent
   * @param slackChannelId - Channel / DM
   * @param threadTs - Thread (undefined = top level)
   * @returns How many placeholders were removed
   */
  async settleNoReplyNeeded(agentSession: string, slackChannelId: string, threadTs?: string): Promise<number> {
    const k = keyOf({ agentSession, slackChannelId, ...(threadTs ? { threadTs } : {}) });
    await this.inFlight.get(k);
    const victims: TypingPlaceholder[] = [];
    const entry = this.pending.get(k);
    if (entry) {
      const clear = this.deps.clearTimer ?? ((t: ReturnType<typeof setTimeout>) => clearTimeout(t));
      clear(entry.timer);
      if (entry.slowTimer) clear(entry.slowTimer);
      this.pending.delete(k);
      victims.push(entry.placeholder);
    }
    const old = this.expired.get(k);
    if (old) {
      this.expired.delete(k);
      victims.push(old.placeholder);
    }
    await this.settleVictims(agentSession, victims, () => 'no-reply-needed');
    return victims.length;
  }

  /**
   * Take settled placeholders down (delete, else edit to "no reply needed"),
   * mark the person's message ✅ and tell listeners.
   *
   * @param agentSession - Agent
   * @param victims - Placeholders already removed from the maps
   * @param whyOf - Why each one was settled (told to the settled listeners)
   */
  private async settleVictims(
    agentSession: string,
    victims: TypingPlaceholder[],
    whyOf: (placeholder: TypingPlaceholder) => PlaceholderSettleReason,
  ): Promise<void> {
    for (const placeholder of victims) {
      try {
        if (this.deps.slack.deleteMessage) {
          await this.deps.slack.deleteMessage(placeholder.slackChannelId, placeholder.ts, placeholder.botToken);
        } else {
          await this.deps.slack.updateMessage(
            placeholder.slackChannelId,
            placeholder.ts,
            SLACK_TYPING_CONSTANTS.SETTLED_TEXT.replace('{name}', placeholder.displayName),
            undefined,
            placeholder.botToken,
          );
        }
      } catch (err) {
        this.logger.debug('Could not take down a settled placeholder', { error: err instanceof Error ? err.message : String(err) });
      }
      for (const listener of this.settledListeners) {
        try {
          listener(placeholder.slackChannelId, placeholder.threadTs, { agentSession, why: whyOf(placeholder) });
        } catch (err) {
          this.logger.debug('Thread listener threw', { error: err instanceof Error ? err.message : String(err) });
        }
      }
      // Leave a trace on the person's message: read and handled. With the
      // placeholder gone and no reaction, an answer to the agent's own
      // question looked ignored (2026-09-25, Ella / "Muse").
      if (placeholder.sourceTs && this.deps.slack.addReaction) {
        try {
          await this.deps.slack.addReaction(placeholder.slackChannelId, placeholder.sourceTs, SLACK_TYPING_CONSTANTS.SETTLED_REACTION, placeholder.botToken);
        } catch (err) {
          this.logger.debug('Could not add the settled reaction', { error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    if (victims.length > 0) {
      this.persist();
      const answered = victims.filter((p) => whyOf(p) === 'answered').length;
      this.logger.info(
        answered === victims.length
          ? 'Placeholders taken down — the thread was answered'
          : 'Placeholders taken down — no answer is owed (the agent said so, or the message needed none)',
        { agentSession, count: victims.length, answered },
      );
    }
  }

  /**
   * A placeholder too young to take down when the turn ended (it may belong
   * to a message delivered just before the idle signal) gets a second look
   * once it is old enough: gone then unless the agent is mid-turn — in which
   * case that turn's own end settles it. Without this it waited for the
   * agent's next turn, which might be hours away (2026-09-28).
   *
   * @param agentSession - Agent whose turn ended
   * @param at - When (epoch ms) the youngest skipped placeholder is old enough, margin included
   */
  private scheduleSettleRecheck(agentSession: string, at: number): void {
    if (this.recheckScheduled.has(agentSession)) return;
    this.recheckScheduled.add(agentSession);
    const setTimer = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    const t = setTimer(() => {
      this.recheckScheduled.delete(agentSession);
      if (this.deps.isAgentMidTurn?.(agentSession)) return;
      void this.settleTurnWithoutReply(agentSession, Math.max(Date.now(), at)).catch(() => undefined);
    }, Math.max(0, at - Date.now()));
    if (typeof (t as { unref?: () => void }).unref === 'function') (t as { unref: () => void }).unref();
  }

  /** Save outstanding placeholders (pending + timed out) so a restart can still take them down. */
  private persist(): void {
    if (!this.deps.storePath) return;
    try {
      const entries = [
        ...[...this.pending].map(([key, e]) => ({ key, placeholder: e.placeholder, at: e.startedAt })),
        ...[...this.expired].map(([key, e]) => ({ key, placeholder: e.placeholder, at: e.at })),
      ];
      this.pruneAnswered();
      const answered = Object.fromEntries(this.answeredAt);
      mkdirSync(path.dirname(this.deps.storePath), { recursive: true });
      writeFileSync(this.deps.storePath, JSON.stringify({ entries, answered }), { mode: 0o600 });
    } catch (err) {
      this.logger.debug('Could not save typing placeholders', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Placeholders outstanding at the last shutdown come back as timed out:
   * a reply that still arrives replaces them, the agent's next turn end
   * takes them down, and whatever nobody claims within BOOT_ORPHAN_MS (the
   * agent was never woken again) is taken down then.
   */
  private loadPersisted(): void {
    if (!this.deps.storePath || !existsSync(this.deps.storePath)) return;
    try {
      const { entries, answered } = JSON.parse(readFileSync(this.deps.storePath, 'utf8')) as {
        entries: Array<{ key: string; placeholder: TypingPlaceholder; at: number }>;
        answered?: Record<string, number>;
      };
      // Answered threads survive a restart, so the next turn end can still settle.
      for (const [k, at] of Object.entries(answered ?? {})) if (typeof at === 'number') this.answeredAt.set(k, at);
      this.pruneAnswered();
      const cutoff = Date.now() - SLACK_TYPING_CONSTANTS.EXPIRED_KEEP_MS;
      const fromBoot: string[] = [];
      for (const e of entries ?? []) {
        if (!e?.key || !e.placeholder?.ts || e.at < cutoff) continue;
        this.expired.set(e.key, { placeholder: e.placeholder, at: e.at });
        fromBoot.push(e.key);
      }
      if (fromBoot.length === 0) return;
      this.logger.info('Restored typing placeholders from before the restart', { count: fromBoot.length });
      const setTimer = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
      const t = setTimer(() => void this.dropOrphans(fromBoot), SLACK_TYPING_CONSTANTS.BOOT_ORPHAN_MS);
      if (typeof (t as { unref?: () => void }).unref === 'function') (t as { unref: () => void }).unref();
    } catch (err) {
      this.logger.debug('Could not load typing placeholders', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Take down restored placeholders nobody answered or settled since boot.
   *
   * @param keys - Keys restored at boot
   * @returns How many were taken down
   */
  async dropOrphans(keys: string[]): Promise<number> {
    let n = 0;
    for (const k of keys) {
      const entry = this.expired.get(k);
      if (!entry) continue;
      this.expired.delete(k);
      n += 1;
      try {
        if (this.deps.slack.deleteMessage) {
          await this.deps.slack.deleteMessage(entry.placeholder.slackChannelId, entry.placeholder.ts, entry.placeholder.botToken);
        }
      } catch (err) {
        this.logger.debug('Could not take down an orphaned placeholder', { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (n > 0) {
      this.persist();
      this.logger.info('Took down placeholders left over from before the restart', { count: n });
    }
    return n;
  }

  /** Forget timed-out placeholders older than EXPIRED_KEEP_MS. */
  private pruneExpired(): void {
    const cutoff = Date.now() - SLACK_TYPING_CONSTANTS.EXPIRED_KEEP_MS;
    for (const [k, v] of this.expired) if (v.at < cutoff) this.expired.delete(k);
  }

  /** Number of placeholders still waiting for a reply (tests / diagnostics). */
  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * What the timeout note is written from, never throwing and never holding
   * the note up for long.
   *
   * @param agentSession - The agent
   * @param placeholder - Its placeholder
   * @returns The context (empty when unknown)
   */
  private async timeoutContextOf(agentSession: string, placeholder: TypingPlaceholder): Promise<TimeoutNoticeContext> {
    if (!this.deps.timeoutContext) return {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SLACK_TYPING_CONSTANTS.TIMEOUT_CONTEXT_WAIT_MS);
        if (typeof timer.unref === 'function') timer.unref();
      });
      return (await Promise.race([this.deps.timeoutContext(agentSession, placeholder), late])) ?? {};
    } catch (err) {
      this.logger.debug('Typing placeholder timeout context failed; using the plain note', { error: err instanceof Error ? err.message : String(err) });
      return {};
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async expire(k: string, agentSession: string): Promise<void> {
    const entry = this.pending.get(k);
    if (!entry) return;
    this.pending.delete(k);
    const { placeholder } = entry;
    this.pruneExpired();
    this.expired.set(k, { placeholder, at: Date.now() });
    this.persist();
    // Do not overwrite an honest usage-limit pause note with "still working on this".
    if (placeholder.phase === 'usage_limited') return;
    const context = await this.timeoutContextOf(agentSession, placeholder);
    // The reply (or a settle) came while the context was looked up: nothing to edit.
    if (this.expired.get(k)?.placeholder !== placeholder) return;
    try {
      await this.deps.slack.updateMessage(
        placeholder.slackChannelId,
        placeholder.ts,
        timeoutNoticeText(placeholder.displayName, context),
        undefined,
        placeholder.botToken,
      );
    } catch (err) {
      this.logger.debug('Typing placeholder timeout edit failed', { key: k, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** The Slack posting fields for an identity: own bot token, or master bot + cosmetic name/icon. */
function principalOf(identity: TypingIdentity): { botToken?: string; username?: string; iconEmoji?: string; iconUrl?: string } {
  if (identity.botToken) return { botToken: identity.botToken };
  return {
    username: identity.username ?? identity.displayName,
    ...(identity.iconEmoji ? { iconEmoji: identity.iconEmoji } : {}),
    ...(identity.iconUrl ? { iconUrl: identity.iconUrl } : {}),
  };
}

/**
 * Whether a placeholder's message is one the owner-message watchdog tracks
 * as owed by the agent: same Slack conversation and message (or thread),
 * and not a bare acknowledgement.
 *
 * @param owed - The agent's open watchdog entries (`owedBy`)
 * @param placeholder - Placeholder
 * @returns True when the agent still owes that message an answer
 */
export function isPlaceholderOwed(
  owed: ReadonlyArray<Pick<OwnerMessageEntry, 'slackChannelId' | 'threadTs' | 'sourceTs' | 'preview'>>,
  placeholder: Pick<TypingPlaceholder, 'slackChannelId' | 'threadTs' | 'sourceTs'>,
): boolean {
  return owed.some(
    (e) =>
      e.slackChannelId === placeholder.slackChannelId &&
      ((!!placeholder.sourceTs && e.sourceTs === placeholder.sourceTs) ||
        (e.threadTs ?? e.sourceTs) === (placeholder.threadTs ?? placeholder.sourceTs)) &&
      !isAcknowledgement(e.preview),
  );
}

function keyOf(key: TypingKeyParts): string {
  return `${key.agentSession}:${key.slackChannelId}:${key.threadTs ?? ''}`;
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let instance: SlackTypingPlaceholderService | null = null;

/** @returns The wired service, or null before Slack started. */
export function getSlackTypingPlaceholderService(): SlackTypingPlaceholderService | null {
  return instance;
}

/** @param service - The service to expose (null to clear, for tests) */
export function setSlackTypingPlaceholderService(service: SlackTypingPlaceholderService | null): void {
  instance = service;
}
