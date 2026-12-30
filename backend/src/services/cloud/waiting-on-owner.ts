/**
 * What counts as waiting for the owner: the one rule behind every list of it.
 *
 * Home ("waiting on you"), the IDE on this computer and the board's
 * `waitingOnOwner` used to be built apart, and the board listed things Home
 * did not: work the owner had already gone past, and questions parked weeks
 * ago (owner, 2026-12-26: two lists that should be the same thing). Whoever
 * lists what waits asks here.
 *
 * - Work handed back waits when its ticket asks for the owner's "looks good",
 *   is not finished or cancelled, is not held open only by a follow-up item, and the owner has not gone on talking in its
 *   conversation since ({@link movedOnFrom}). The caller still keeps only the
 *   ones in the review column.
 * - A question waits while its card is `open`. A `parked` one (a sensitive ask
 *   with no answer after the re-ask) told its agent to move on and is not
 *   asked again: Home leaves it out (`decisions.client` in crewly-web), and so
 *   does everything here. An owner's words in an open card's thread are taken
 *   as its answer by the decision service itself, so an open card needs no
 *   "moved on" rule of its own.
 *
 * Pure (no I/O).
 *
 * @module services/cloud/waiting-on-owner
 */

import type { OwnerDecision } from '../../types/decision.types.js';
import type { Request } from '../../types/v2/request.types.js';
import { lastSpokenIn, movedOnFrom, type MovedOnTicket } from './waiting-moved-on.js';

/** The part of a ticket the rule reads. */
export type ReviewCandidate = MovedOnTicket & Pick<Request, 'ticketNumber' | 'requiresConfirmation' | 'status'>;

/**
 * The tickets whose handed-back work may be waiting for the owner's OK.
 *
 * @param all - Every ticket, closed ones too (they say where the owner went on talking)
 * @returns The ones that ask for a confirmation, are not closed and were not gone past
 */
export function reviewCandidates<T extends ReviewCandidate>(all: readonly T[]): T[] {
  const spoken = lastSpokenIn(all);
  return all.filter(
    (r) =>
      typeof r.ticketNumber === 'number' &&
      !!r.requiresConfirmation &&
      r.status !== 'done' &&
      r.status !== 'cancelled' &&
      // Past its review already: closing it found an open item (a question or a
      // promise with a card of its own), which is what holds it now. Listing it
      // brought back work the owner had just accepted, and no second "looks
      // good" could ever clear it (owner, 2026-12-26).
      r.status !== 'awaiting_followup' &&
      !movedOnFrom(r, spoken),
  );
}

/**
 * Whether a question still waits for the owner's answer.
 *
 * @param decision - The decision
 * @returns True while its card is open (not parked, not settled)
 */
export function decisionWaits(decision: Pick<OwnerDecision, 'status'>): boolean {
  return decision.status === 'open';
}
