/**
 * Where an orchestrator chat post lands — conversation AND thread.
 *
 * Audit 2026-10-07..14: 13 of ~25 misplaced Slack posts were the orchestrator
 * ("[Owen, relayed by the orc] ..."). `/api/chat/agent-response` carried no
 * thread for the orchestrator at all (a post always landed top-level in the
 * room), and a post with no conversation named defaulted to the LAST owner
 * turn however old it was — so a relay of Owen's result, sent hours later,
 * landed in whichever channel the owner had last written to (#flopost,
 * #think-tank, #air-steamfun, #book-publish).
 *
 * Order (first match wins):
 *  1. a Slack thread the caller named — kept as given;
 *  2. the work item the post answers (`workItemId`), when nothing else was
 *     named — its owner origin's conversation and Slack thread;
 *  3. the turn origin's thread, when the post goes to the origin's own
 *     conversation and that origin is fresh;
 *  4. nothing named, no work item and a stale turn origin: the orchestrator's
 *     own owner DM instead of a "last active channel".
 *
 * Pure decision logic; the caller supplies the owner-DM lookup.
 *
 * @module services/orc/orc-post-placement
 */

import { ORC_REPLY_ROUTE_CONSTANTS } from '../../constants.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import type { TurnOrigin } from './orc-reply-route.service.js';
import { originOfWorkItem, planWorkDestination } from './work-item-destination.js';
import { formatSlackThreadKey } from '../slack/slack-thread-key.js';

/** Why the placement is what it is. */
export type OrcPostPlacementVia = 'named-thread' | 'work-item' | 'origin-thread' | 'owner-dm' | 'unchanged';

/** Input of {@link planOrcPostPlacement}. */
export interface OrcPostPlacementInput {
  /** Conversation the caller named, if any */
  requestedConversationId?: string;
  /** Slack thread key the caller named (already parsed and formatted), if any */
  requestedSlackThread?: string;
  /** Conversation the reply router settled on (named, rerouted, or defaulted to the origin) */
  routedConversationId?: string;
  /** The orchestrator's last owner turn, however old */
  origin?: TurnOrigin;
  /** The work item the post answers, if the caller named one */
  workItem?: WorkItem | null;
  /** The orchestrator's own chat conversation with the owner, or null when unknown */
  ownerDmConversationId: string | null;
  /** Clock (epoch ms) */
  now: number;
}

/** Where the post goes. */
export interface OrcPostPlacement {
  /** Conversation to post in (undefined: the caller's own fallback applies) */
  conversationId?: string;
  /** Slack thread key to post under (undefined: top level) */
  slackThread?: string;
  /** Which rule decided */
  via: OrcPostPlacementVia;
  /** One line for the log */
  reason: string;
}

/**
 * Decide the conversation and thread of an orchestrator post.
 *
 * @param input - What the caller named, the routed conversation, the turn origin and the work item
 * @returns The placement
 */
export function planOrcPostPlacement(input: OrcPostPlacementInput): OrcPostPlacement {
  const { origin, now } = input;
  const named = input.requestedConversationId?.trim() || undefined;
  const routed = input.routedConversationId?.trim() || undefined;

  if (input.requestedSlackThread) {
    return {
      ...(routed ? { conversationId: routed } : {}),
      slackThread: input.requestedSlackThread,
      via: 'named-thread',
      reason: 'the caller named the Slack thread',
    };
  }

  if (!named && input.workItem && originOfWorkItem(input.workItem)) {
    const planned = planWorkDestination({ workItem: input.workItem, now });
    if (planned.kind === 'owner-origin') {
      const o = planned.origin;
      return {
        conversationId: o.conversationId,
        ...(o.slackThreadKey ? { slackThread: o.slackThreadKey } : {}),
        via: 'work-item',
        reason: planned.reason,
      };
    }
  }

  const fresh = !!origin && now - origin.receivedAt <= ORC_REPLY_ROUTE_CONSTANTS.ORIGIN_TTL_MS;
  if (origin && routed === origin.conversationId && fresh && origin.slackThreadKey) {
    return {
      conversationId: routed,
      slackThread: origin.slackThreadKey,
      via: 'origin-thread',
      reason: "the post goes to its turn origin's conversation — answering in that Slack thread",
    };
  }

  if (!named && origin && !fresh && input.ownerDmConversationId && routed === origin.conversationId && routed !== input.ownerDmConversationId) {
    return {
      conversationId: input.ownerDmConversationId,
      via: 'owner-dm',
      reason: 'nothing named the destination and the last owner turn is stale — the owner DM, not the last active channel',
    };
  }

  return { ...(routed ? { conversationId: routed } : {}), via: 'unchanged', reason: 'no better place known' };
}

/**
 * The work item with the given id, from a list.
 *
 * @param items - Pool items
 * @param id - Work item id
 * @returns The item or null
 */
export function findWorkItem(items: WorkItem[], id: string | undefined): WorkItem | null {
  if (!id) return null;
  return items.find((w) => w.id === id) ?? null;
}

/** What {@link placeOrcPostInDecisionThread} reads. */
export interface OrcDecisionPlacementDeps {
  /** The orchestrator's last harness prompt reference, while fresh */
  promptReference: () => { reference: { decisionId?: string }; marker?: string } | undefined;
  /** Head of the last message delivered to the orchestrator */
  lastDelivered: () => string | undefined;
  /** The decision, with its card's Slack thread */
  decision: (id: string) => Promise<{ id: string; asker: string; requestedBy?: string; slackChannelId?: string; threadTs?: string } | null>;
  /** The chat conversation a Slack thread belongs to */
  conversationOfSlackThread: (slackChannelId: string, threadTs: string) => Promise<{ conversationId: string } | null>;
}

/** Where an orchestrator answer to a decision goes, or why it cannot go anywhere. */
export type OrcDecisionTarget =
  | { ok: true; decisionId: string; slackChannelId: string; threadTs: string; thread: string; conversationId?: string }
  | { ok: false; decisionId: string; error: string };

/**
 * Error for a post that NAMED a decision (`reply --decision D-12`) whose card
 * cannot take it. The post is refused; it never falls back to another place.
 */
export class DecisionPlacementError extends Error {
  /** @param message - What to tell the orchestrator */
  constructor(message: string) {
    super(message);
    this.name = 'DecisionPlacementError';
  }
}

/**
 * Where the answer to one decision goes, read from the card record only: its
 * own Slack thread. The card must exist, be the session's, and carry a thread.
 * When the thread is not tied to a chat conversation the target has no
 * `conversationId` and the caller posts straight to the thread.
 *
 * @param id - The decision id (`D-12`)
 * @param session - The asking session
 * @param deps - Decision and thread lookups
 * @returns The target, or the reason there is none
 */
export async function resolveOrcDecisionTarget(
  id: string,
  session: string,
  deps: Pick<OrcDecisionPlacementDeps, 'decision' | 'conversationOfSlackThread'>,
): Promise<OrcDecisionTarget> {
  const key = id.trim().toUpperCase();
  const d = await deps.decision(key).catch(() => null);
  if (!d) return { ok: false, decisionId: key, error: `Your message was NOT delivered: there is no decision ${key}.` };
  if (d.asker !== session && d.requestedBy !== session) {
    return { ok: false, decisionId: key, error: `Your message was NOT delivered: decision ${key} was not asked by you.` };
  }
  if (!d.slackChannelId || !d.threadTs) {
    return { ok: false, decisionId: key, error: `Your message was NOT delivered: decision ${key} has no Slack thread of its own, so there is nowhere to answer it. Run reply without --decision to say it elsewhere.` };
  }
  const mapped = await deps.conversationOfSlackThread(d.slackChannelId, d.threadTs).catch(() => null);
  return {
    ok: true,
    decisionId: d.id,
    slackChannelId: d.slackChannelId,
    threadTs: d.threadTs,
    thread: formatSlackThreadKey(d.slackChannelId, d.threadTs),
    ...(mapped ? { conversationId: mapped.conversationId } : {}),
  };
}

/**
 * Where an orchestrator post that answers an owner decision goes: the card's
 * thread. The decision is the one the post names (`reply --decision D-12`),
 * else the one the harness just told the orchestrator about, when that
 * `[DECISION …]` note is the last thing delivered to it and the post is not a
 * deliberate cross-post. A post that NAMES a decision is placed from that
 * card only: when the card cannot take it this throws, and the post is never
 * placed in the conversation the orchestrator last touched (D-178 and D-181
 * landed in colleague DMs that way, 2026-12-02). The implied decision keeps
 * the old behaviour: null means "place the post as before".
 *
 * @param input - The decision the post names, whether it is a cross-post, and the orchestrator session
 * @param deps - Prompt reference, last delivery, decision and thread lookups
 * @returns Conversation and thread key, or null to place the post as before
 * @throws DecisionPlacementError when a NAMED decision has no thread to take the post
 */
export async function placeOrcPostInDecisionThread(
  input: { decisionId?: string; crossPost?: boolean; session: string },
  deps: OrcDecisionPlacementDeps,
): Promise<{ conversationId: string; thread: string; decisionId: string } | null> {
  const named = !!input.decisionId?.trim();
  let id = input.decisionId?.trim().toUpperCase();
  if (!id && !input.crossPost) {
    const prompt = deps.promptReference();
    const current = !!prompt?.marker && (deps.lastDelivered() ?? '').includes(prompt.marker);
    if (current) id = prompt?.reference.decisionId;
  }
  if (!id) return null;
  const target = await resolveOrcDecisionTarget(id, input.session, deps);
  if (!target.ok) {
    if (named) throw new DecisionPlacementError(target.error);
    return null;
  }
  if (!target.conversationId) {
    if (named) {
      throw new DecisionPlacementError(`Your message was NOT delivered: the thread of decision ${target.decisionId} is not tied to a chat conversation here.`);
    }
    return null;
  }
  return { conversationId: target.conversationId, thread: target.thread, decisionId: target.decisionId };
}
