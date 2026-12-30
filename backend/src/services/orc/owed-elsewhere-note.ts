/**
 * The note an agent gets when its reply went to one place while the owner is
 * still waiting for it in another.
 *
 * One agent session holds every thread it is in, and names the place of each
 * reply itself. Carrying on in the thread it was working in, it answers a
 * question the owner asked somewhere else — and the owner, looking at the
 * thread they asked in, sees nothing (Finn, 2026-12-30: asked in #think-tank,
 * answered twice in his team channel's thread). The harness cannot know which
 * message a reply answers, so it never moves the reply; it tells the agent at
 * once, with the command that reaches the waiting thread, instead of leaving
 * it to the unanswered-message nudge minutes later.
 *
 * Pure: the caller supplies what is owed and where the reply landed.
 *
 * @module services/orc/owed-elsewhere-note
 */

import { formatSlackThreadKey } from '../slack/slack-thread-key.js';

/** How long after it arrived an owner message is still worth a note. */
export const OWED_ELSEWHERE_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** Longest quote of the owner's words in the note. */
const PREVIEW_CHARS = 80;

/** An owner message somebody still has to answer. */
export interface OwedOwnerMessage {
  /** The agent that must answer it */
  responsible: string;
  /** The owner's words, clipped */
  preview: string;
  /** When it arrived (epoch ms) */
  receivedAt: number;
  slackChannelId?: string;
  threadTs?: string;
  chatChannelId?: string;
  chatThreadId?: string;
}

/** Where a reply landed. */
export interface LandedPlace {
  conversationId?: string;
  thread?: string;
  slackChannelId?: string;
  threadTs?: string;
}

/**
 * Whether an owed message may be what a reply in `landed` answers. Only a
 * different channel, or a different Slack thread of the same channel, counts
 * as elsewhere: where the two cannot be compared, they are taken as the same
 * place, so the note never fires on a guess.
 *
 * @param owed - The owed message
 * @param landed - Where the reply went
 * @returns True when the reply may be its answer
 */
export function mayAnswer(owed: OwedOwnerMessage, landed: LandedPlace): boolean {
  if (owed.slackChannelId && landed.slackChannelId) {
    if (owed.slackChannelId !== landed.slackChannelId) return false;
    return !owed.threadTs || !landed.threadTs || owed.threadTs === landed.threadTs;
  }
  if (owed.chatChannelId && landed.conversationId) return owed.chatChannelId === landed.conversationId;
  return true;
}

/**
 * The note for a reply that landed away from every message its sender owes.
 *
 * @param session - The replying agent
 * @param landed - Where the reply went
 * @param owed - Owner messages still waiting on an answer
 * @param now - Current time (epoch ms)
 * @returns The note, or null when the reply may answer what is owed, or nothing is owed
 */
export function owedElsewhereNote(session: string, landed: LandedPlace, owed: readonly OwedOwnerMessage[], now: number): string | null {
  if (!landed.conversationId && !landed.slackChannelId) return null;
  const mine = owed.filter((o) => o.responsible === session && now - o.receivedAt <= OWED_ELSEWHERE_MAX_AGE_MS);
  if (mine.length === 0 || mine.some((o) => mayAnswer(o, landed))) return null;
  const newest = mine.reduce((a, b) => (b.receivedAt > a.receivedAt ? b : a));
  const minutes = Math.max(1, Math.round((now - newest.receivedAt) / 60_000));
  const words = newest.preview.replace(/\s+/g, ' ').trim();
  const quote = words.length > PREVIEW_CHARS ? `${words.slice(0, PREVIEW_CHARS)}…` : words;
  const thread = newest.slackChannelId && newest.threadTs ? formatSlackThreadKey(newest.slackChannelId, newest.threadTs) : newest.chatThreadId;
  const command = newest.chatChannelId ? ` To answer there: reply --conversation ${newest.chatChannelId}${thread ? ` --thread ${thread}` : ''} "<message>"` : '';
  return `This reply did not go to the thread where the owner is waiting for you: ${minutes} min ago they asked ${JSON.stringify(quote)} in another thread, and nothing has been posted there. If this reply was the answer to that, the owner has not seen it where they asked.${command}`;
}
