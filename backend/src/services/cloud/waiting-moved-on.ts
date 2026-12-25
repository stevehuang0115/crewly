/**
 * Which finished work the owner has already gone past.
 *
 * "Waiting on you" lists work an agent handed back. When the owner goes on
 * talking in the same conversation after the hand-back, they have seen it:
 * asking for changes puts it back with the agent, anything else means it was
 * fine. Either way it is not waiting for a "looks good" any more (owner,
 * 2026-12-24: "we already went on talking, so what came before is OK").
 * Until this, such work stayed on the list for days: 26 of 63 items.
 *
 * It only decides what is listed. The ticket's own status, and when silence
 * accepts it, stay with `ticket-review.service`. A question an agent asks is
 * a decision card of its own and is not affected.
 *
 * @module services/cloud/waiting-moved-on
 */

import { TICKET_CONSTANTS } from '../../constants.js';
import type { Request } from '../../types/v2/request.types.js';

/** The part of a ticket that is read. */
export type MovedOnTicket = Pick<Request, 'createdAt' | 'submittedAt' | 'discussion'> & {
  origin?: { author?: string; threadRef?: string } | null;
  reply?: { at: string } | null;
};

/** When each person last spoke in a conversation: `<threadRef>\n<author>` → epoch ms. */
export type LastSpoken = ReadonlyMap<string, number>;

const keyOf = (threadRef: string, author: string): string => `${threadRef}\n${author}`;
const ms = (at: string | null | undefined): number => (at ? Date.parse(at) : NaN);

/**
 * When each person last spoke in each conversation, from every ticket of it:
 * one conversation often holds several tickets, and the message that opened
 * the next one is the owner going on.
 *
 * @param tickets - All tickets, closed ones too
 * @returns Last times by conversation and author
 */
export function lastSpokenIn(tickets: readonly MovedOnTicket[]): LastSpoken {
  const out = new Map<string, number>();
  const note = (threadRef: string, author: string | undefined, at: string): void => {
    const t = ms(at);
    if (!author || !Number.isFinite(t)) return;
    const key = keyOf(threadRef, author);
    if (t > (out.get(key) ?? 0)) out.set(key, t);
  };
  for (const ticket of tickets) {
    const threadRef = ticket.origin?.threadRef;
    if (!threadRef) continue;
    note(threadRef, ticket.origin?.author, ticket.createdAt);
    for (const entry of ticket.discussion ?? []) {
      // Crewly's own notes are nobody speaking.
      if (entry.author === TICKET_CONSTANTS.STALE.NOTE_AUTHOR || entry.author === TICKET_CONSTANTS.REVIEW.AUTO_ACCEPT_NOTE_AUTHOR) continue;
      note(threadRef, entry.author, entry.at);
    }
  }
  return out;
}

/**
 * Whether whoever asked for a ticket spoke in its conversation after the work
 * was handed back (after the answer, for one that was only answered).
 *
 * @param ticket - The ticket
 * @param spoken - From {@link lastSpokenIn}
 * @returns True when it is no longer waiting for them
 */
export function movedOnFrom(ticket: MovedOnTicket, spoken: LastSpoken): boolean {
  const { author, threadRef } = ticket.origin ?? {};
  const handedBack = ms(ticket.submittedAt ?? ticket.reply?.at);
  if (!author || !threadRef || !Number.isFinite(handedBack)) return false;
  return (spoken.get(keyOf(threadRef, author)) ?? 0) > handedBack;
}
