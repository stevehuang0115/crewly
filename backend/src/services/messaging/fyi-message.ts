/**
 * FYI colleague messages: what counts as one, and how held ones are written
 * out when they finally reach the recipient.
 *
 * Every message an agent gets starts a turn that re-reads its whole context
 * (0.2–0.5M tokens). A 3-day usage audit (2026-11-28) found that agent-to-agent
 * messages were ~40% of all tokens, and a large share needed no turn at all:
 * acks ("收到", "Got it"), notes that say "不用回" / "no reply needed", and
 * status notices the recipient read and did nothing with. Such a message is
 * an FYI: it is held and delivered together with the recipient's next turn
 * (see SubAgentMessageQueue's held FYIs), never on a turn of its own.
 *
 * The detector is deliberately conservative: a message with a question mark
 * or a request word is never an FYI, and an acknowledgement counts only when
 * the whole message is short. A missed FYI costs one turn; a false one
 * delays real work, so doubt goes to "deliver now".
 *
 * Pure functions; no I/O.
 *
 * @module services/messaging/fyi-message
 */

import { AGENT_FYI_CONSTANTS } from '../../constants.js';

/**
 * Explicit "no reply needed" markers. The Chinese ones must not match inside
 * longer words ("不用回滚" = no need to roll back), so a bare "回" must be
 * followed by punctuation, a space or the end.
 */
const NO_REPLY_MARKERS: readonly RegExp[] = [
	/不用回(?:复|应|我)/,
	/不用回(?=$|[\s。．.!！,，;；:：)）~～…])/,
	/不必回(?:复|应|我)/,
	/不必回(?=$|[\s。．.!！,，;；:：)）~～…])/,
	/无需回(?:复|应|我)/,
	/无需回(?=$|[\s。．.!！,，;；:：)）~～…])/,
	/无需再做/,
	/\bno (?:reply|response|answer) (?:needed|necessary|required)\b/i,
	/\bno need to (?:reply|respond|answer)\b/i,
	/\bFYI\b/i,
];

/** Openings of a pure acknowledgement. */
const ACK_OPENING = /^(?:已收到|收到|好的|谢谢|多谢|got it\b|thanks\b|thank you\b|noted\b|ack(?:nowledged)?\b)/i;

/**
 * Anything that asks the recipient for something. Such a message starts a
 * turn even when it also says "no reply needed".
 */
const ASKS_FOR_SOMETHING = /[?？]|请|麻烦|帮我|帮忙|能否|能不能|可不可以|是否|需要你|\bplease\b|\b(?:can|could|would|will) you\b|\blet me know\b|\bneed you\b/i;

/** A CJK ideograph or full-width form (weighs 2 in the ack length). */
const WIDE_CHAR = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** A leading "Name：" / "Name:" label (the sender's or the recipient's name). */
const NAME_LABEL = /^\s*([^\s:：,，。.!！?？]{1,64})\s*[:：]\s*/;

/**
 * The text with a leading "Name：" label removed ("Theo：收到…" → "收到…"),
 * unless the label is itself an acknowledgement ("收到：…").
 *
 * @param text - Message body as the sender wrote it
 * @param senderName - The sender's display name, when known (always stripped)
 * @returns The body to judge
 */
export function stripNameLabel(text: string, senderName?: string): string {
	const trimmed = text.trim();
	const m = NAME_LABEL.exec(trimmed);
	if (!m) return trimmed;
	const label = m[1];
	const isSender = !!senderName && label.toLowerCase() === senderName.trim().toLowerCase();
	if (!isSender && (label.length > AGENT_FYI_CONSTANTS.NAME_PREFIX_MAX_CHARS || ACK_OPENING.test(label))) return trimmed;
	return trimmed.slice(m[0].length).trim();
}

/**
 * Length of a text where a CJK character counts 2 and anything else 1, so
 * one threshold fits Chinese and English acknowledgements alike.
 *
 * @param text - Text
 * @returns Weighted length (whitespace runs count 1)
 */
export function weightedLength(text: string): number {
	let n = 0;
	for (const ch of text.replace(/\s+/g, ' ')) n += WIDE_CHAR.test(ch) ? 2 : 1;
	return n;
}

/** Why a message was judged an FYI. */
export type FyiReason = 'no-reply-marker' | 'pure-ack';

/**
 * Whether a colleague's message is an FYI: it needs no turn of its own.
 *
 *  - It says so: "不用回", "无需回复", "不必回", "无需再做", "no reply needed",
 *    "no need to reply", "FYI" — in a short message only
 *    ({@link AGENT_FYI_CONSTANTS.MARKER_MAX_WEIGHTED_LENGTH}); a long one
 *    usually hands over work.
 *  - Or it is a short pure acknowledgement: opens with 收到 / 已收到 / 好的 /
 *    谢谢 / Got it / Thanks / Noted / Ack and stays within
 *    {@link AGENT_FYI_CONSTANTS.ACK_MAX_WEIGHTED_LENGTH}.
 *
 * Never an FYI when it asks anything: a "?" / "？" or a request word
 * ("请", "能否", "please", "can you", …).
 *
 * @param text - Message body as the sender wrote it (before the harness header)
 * @param senderName - The sender's display name, when known
 * @returns Why it is an FYI, or null when it must be delivered now
 *
 * @example
 * ```typescript
 * detectFyi('收到，谢谢。'); // 'pure-ack'
 * detectFyi('G1：SALT 结果收到。这两篇不用再看。不用回。'); // 'no-reply-marker'
 * detectFyi('收到，能帮我看一下 PR #42 吗？'); // null
 * ```
 */
export function detectFyi(text: string, senderName?: string): FyiReason | null {
	if (typeof text !== 'string') return null;
	const whole = text.trim();
	if (!whole || ASKS_FOR_SOMETHING.test(whole)) return null;
	const body = stripNameLabel(whole, senderName);
	if (weightedLength(body) <= AGENT_FYI_CONSTANTS.MARKER_MAX_WEIGHTED_LENGTH && NO_REPLY_MARKERS.some((re) => re.test(whole))) return 'no-reply-marker';
	if (ACK_OPENING.test(body) && weightedLength(body) <= AGENT_FYI_CONSTANTS.ACK_MAX_WEIGHTED_LENGTH) return 'pure-ack';
	return null;
}

/** Line that closes the main message and opens the held FYIs. */
export const FYI_BLOCK_HEADER = '[Crewly: FYI notes from colleagues, held so they did not start a turn of their own. No reply needed; act on them only if they change what you are doing.]';

/** Line that opens held FYIs delivered on their own (nothing else woke the agent). */
export const FYI_STANDALONE_HEADER = '[Crewly: FYI notes from colleagues, held for a while and now delivered on their own. No reply needed; act on them only if they change what you are doing.]';

/**
 * The held FYIs as one block, oldest first.
 *
 * @param fyis - Held FYI texts (each already carries its sender header)
 * @param standalone - True when nothing else is delivered with them
 * @returns The block, or '' when there are none
 */
export function formatFyiBlock(fyis: readonly string[], standalone = false): string {
	if (fyis.length === 0) return '';
	return [standalone ? FYI_STANDALONE_HEADER : FYI_BLOCK_HEADER, ...fyis.map((f) => f.trim())].join('\n---\n');
}

/**
 * A message with held FYIs riding along. They go AFTER the message: the
 * harness reads a delivery's first line (the sender header of an agent
 * message, a `[CHAT:…]` prefix) to route the answer, and the turn belongs to
 * the message, not to the notes.
 *
 * @param message - The message that starts the turn
 * @param fyis - Held FYI texts, oldest first
 * @returns Text to type into the session
 */
export function withFyiBlock(message: string, fyis: readonly string[]): string {
	if (fyis.length === 0) return message;
	return `${message}\n\n${formatFyiBlock(fyis)}`;
}
