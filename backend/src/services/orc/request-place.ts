/**
 * Where work belongs, read from the owner request behind it.
 *
 * An agent often has two owner conversations going at once: it uploads videos
 * asked for in one thread and owes an answer in another. "The latest message"
 * and "the thread the owner waits in" then name the wrong one for the work in
 * hand. The request a work item carries does not change with either
 * (2026-12-31: two YouTube cards landed in a #customers thread the owner had
 * written in three seconds after the upload began).
 *
 * Pure.
 *
 * @module services/orc/request-place
 */

import { formatSlackThreadKey } from '../slack/slack-thread-key.js';
import type { MessageRoute } from './message-route.js';

/** A Slack thread. */
export interface SlackThreadPlace {
	slackChannelId: string;
	threadTs: string;
}

/**
 * The Slack thread of a request's `origin.threadRef`.
 *
 * @param threadRef - `slack:<channel>:<root ts>` (ticket-channel-hooks.ts `slackThreadRef`)
 * @returns The thread, or null for another surface, a conversation without a thread, or nothing
 */
export function slackPlaceOfThreadRef(threadRef: string | null | undefined): SlackThreadPlace | null {
	const m = /^slack:([A-Z0-9]+):(\d+\.\d+)$/.exec(threadRef ?? '');
	return m ? { slackChannelId: m[1], threadTs: m[2] } : null;
}

/**
 * The route that answers a request.
 *
 * @param threadRef - The request's `origin.threadRef`
 * @param conversationOf - Chat conversation a Slack channel is mirrored in
 * @returns The route, or null when it names no conversation here
 */
export function routeOfThreadRef(threadRef: string | null | undefined, conversationOf: (slackChannelId: string) => string | null | undefined): MessageRoute | null {
	const place = slackPlaceOfThreadRef(threadRef);
	if (place) {
		const conversationId = conversationOf(place.slackChannelId);
		return conversationId ? { kind: 'owner', conversationId, thread: formatSlackThreadKey(place.slackChannelId, place.threadTs) } : null;
	}
	const chat = /^chatv2:([^\s:{}]+):([^\s:{}]+)$/.exec(threadRef ?? '');
	return chat ? { kind: 'owner', conversationId: chat[1], thread: chat[2] } : null;
}

/** What {@link actionPlace} decides on. */
export interface ActionPlaceInput {
	/** Thread of the request the running work item is for */
	workThread: SlackThreadPlace | null;
	/** When that work item started (epoch ms) */
	workStartedAt?: number;
	/** When the owner last wrote in the thread the agent owes an answer in (epoch ms) */
	ownerWroteAt?: number;
	/** When this stretch of acting (browser use) began (epoch ms) */
	actingSince?: number;
}

/**
 * The thread an action waiting for the owner's OK is about: the one of the
 * work in hand. Only when the owner wrote after that work started, and the
 * agent began acting after that, may the action be about the owner's message
 * instead; then this does not decide.
 *
 * @param input - {@link ActionPlaceInput}
 * @returns The thread, or null to place the card as other cards are
 */
export function actionPlace(input: ActionPlaceInput): SlackThreadPlace | null {
	const { workThread, workStartedAt = 0, ownerWroteAt, actingSince } = input;
	if (!workThread) return null;
	const forTheOwner = ownerWroteAt !== undefined && ownerWroteAt > workStartedAt && actingSince !== undefined && actingSince > ownerWroteAt;
	return forTheOwner ? null : workThread;
}
