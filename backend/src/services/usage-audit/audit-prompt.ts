/**
 * Classify the prompt that started an agent turn, for the team usage audit.
 *
 * Every turn of a Claude Code agent starts with one user prompt that Crewly
 * delivered: an owner message, a dispatched work item, a harness notice, a
 * compaction summary, or a message from a colleague agent. The audit charges
 * the whole turn's tokens to that prompt, so knowing what the prompt was —
 * and, for a colleague message, whether it asked for anything — is what
 * turns a token total into "where the waste is".
 *
 * Pure: no I/O.
 *
 * @module services/usage-audit/audit-prompt
 */

import { createHash } from 'crypto';
import { USAGE_AUDIT_CONSTANTS as C } from '../../constants.js';
import { parseAgentMessageSender } from '../messaging/agent-message-envelope.js';
import { parseRouteToken } from '../orc/message-route.js';

/** What started a turn. */
export type PromptKind = 'colleague' | 'dispatch' | 'owner' | 'harness' | 'compaction' | 'other';

/** Every kind, in report order. */
export const PROMPT_KINDS: readonly PromptKind[] = ['colleague', 'dispatch', 'owner', 'harness', 'compaction', 'other'];

/** A classified prompt. */
export interface ClassifiedPrompt {
	kind: PromptKind;
	/** Colleague messages: the sender's session (its reply address) */
	sender?: string;
	/** Colleague messages: the work item the sender said it concerns */
	workItemId?: string;
	/** Colleague messages: the text without the envelope header */
	body?: string;
	/** Colleague messages: hash of the normalised body (finds duplicate deliveries) */
	bodyHash?: string;
	/** Colleague messages: an acknowledgement with nothing to act on */
	ack: boolean;
	/** Colleague messages: the sender said no reply / no action is needed */
	noReply: boolean;
}

/**
 * Header of a colleague message: the local envelope (agent-message-envelope)
 * or the cross-machine one (`[Message from colleague X (team …) — id …]`).
 */
const COLLEAGUE_HEADER = /^\s*\[(?:MESSAGE from [^\n]*?— a colleague|Message from colleague )[^\n]*\]\s*\n?/;

/** Cross-machine envelope: the sender's display name. */
const REMOTE_SENDER = /^\s*\[Message from colleague ([^\s(]+)/;

/** Claude Code wraps a long pasted prompt in this tag. */
const PASTED_WRAPPER = /^\s*<pasted_content id="[^"]*">\s*/;

/** Owner messages, owner decisions and answers relayed to the asker. */
const OWNER_HEADER = /^\s*\[(?:G?CHAT:|SLACK[A-Z_-]*[:\]]|OWNER MESSAGE\]|REMOTE:|DECISION\b)/;

/** Work handed to the agent by the harness. */
const DISPATCH_HEADER = /^\s*(?:\[(?:CREWLY-DISPATCH\]|TASK\b)|WorkItem [0-9a-f-]{8,}[^\n]*New task)/;

/** Any other bracketed harness notice (`[SYSTEM]`, `[EVENT:…]`, `[FOLLOW-UP …]`, `[ANSWER FROM …]`). */
const HARNESS_HEADER = /^\s*\[[A-Z][A-Z0-9 _:-]*[\]\s:]/;

/** Routing tags that are not part of what the sender said. */
const ROUTING_TAGS = /\[(?:TRACE|WI|TICKET|CHAT|GCHAT):[^\]]*\]/g;

/**
 * A short reply that only acknowledges (收到 / 好的 / Got it / Thanks …).
 * Matched at the start of the body, after an optional `Name:` prefix.
 */
const ACK_START =
	/^(?:收到|已收到|好的|好[,，。!！\s]|好$|明白|了解|知道了|谢谢|感谢|多谢|ok\b|okay\b|got it|thanks|thank you|ack\b|acknowledged|noted|roger|copy that|sounds good|will do|👍)/iu;

/** `Wren:` / `Otto（colleague FYI）：` in front of a body. */
const NAME_PREFIX = /^[\p{L}\p{N}_-]{1,24}(?:\s*[(（][^)）\n]{0,30}[)）])?\s*[:：]\s*/u;

/** The sender said the recipient need not answer or act. */
const NO_REPLY =
	/不用回|无需回|不必回|无需再做|不用再做|无需处理|不用处理|仅供参考|no reply needed|no need to reply|no response needed|no action needed|no action required|nothing to do on your side|\bFYI\b/i;

/**
 * The prompt text of a transcript `user` entry, or null when the entry is not
 * a prompt (a tool result, or a content type with no text).
 *
 * @param content - `message.content` of the entry
 * @returns Text, or null
 *
 * @example
 * ```typescript
 * promptText('hi'); // 'hi'
 * promptText([{ type: 'tool_result', content: 'x' }]); // null
 * ```
 */
export function promptText(content: unknown): string | null {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return null;
	const parts: string[] = [];
	for (const c of content) {
		if (!c || typeof c !== 'object') continue;
		const block = c as { type?: unknown; text?: unknown };
		if (block.type === 'tool_result') return null;
		if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
	}
	return parts.length > 0 ? parts.join('\n') : null;
}

/**
 * Remove Claude Code's paste wrapper so the harness header is at the start.
 *
 * @param text - Prompt text
 * @returns Unwrapped text
 */
export function unwrapPrompt(text: string): string {
	return text.replace(PASTED_WRAPPER, '');
}

/**
 * Whether a colleague message body is only an acknowledgement.
 *
 * @param body - Body without the envelope header
 * @returns True for a short reply that starts with an acknowledgement
 *
 * @example
 * ```typescript
 * isAcknowledgement('Otto：收到，CE-845 完成。'); // true
 * isAcknowledgement('Please review draft 3 and tell me what to cut.'); // false
 * ```
 */
export function isAcknowledgement(body: string): boolean {
	const text = body.replace(ROUTING_TAGS, ' ').trim().replace(NAME_PREFIX, '');
	return ACK_START.test(text) && Array.from(text).length <= C.ACK_MAX_CHARS;
}

/**
 * Whether the sender said no reply or action is needed.
 *
 * @param body - Body without the envelope header
 * @returns True when the message is marked FYI / no reply needed
 */
export function isMarkedNoReply(body: string): boolean {
	return NO_REPLY.test(body);
}

/**
 * Hash of a body for duplicate detection: routing tags and whitespace runs
 * removed, so a re-delivery with a new trace tag still matches.
 *
 * @param body - Body
 * @returns Hex digest
 */
export function bodyHash(body: string): string {
	const norm = body.replace(ROUTING_TAGS, ' ').replace(/\s+/g, ' ').trim();
	return createHash('sha1').update(norm).digest('hex');
}

/**
 * Classify a prompt.
 *
 * @param raw - Prompt text as the transcript holds it
 * @returns Kind and, for a colleague message, sender, work item and flags
 *
 * @example
 * ```typescript
 * classifyPrompt('[MESSAGE from Wren (CE) — a colleague, not the owner. Answer with send-message --to ce-wren; do not post it in an owner thread.]\n收到').ack; // true
 * classifyPrompt('[CREWLY-DISPATCH] WorkItem 1 queued').kind; // 'dispatch'
 * ```
 */
export function classifyPrompt(raw: string): ClassifiedPrompt {
	const text = unwrapPrompt(raw);
	const header = COLLEAGUE_HEADER.exec(text);
	if (header) {
		const body = text.slice(header[0].length).trim();
		const route = parseRouteToken(header[0]);
		const remote = REMOTE_SENDER.exec(header[0]);
		const sender = parseAgentMessageSender(header[0]) ?? (remote ? `remote:${remote[1]}` : undefined);
		return {
			kind: 'colleague',
			...(sender ? { sender } : {}),
			...(route?.kind === 'work-item' ? { workItemId: route.workItemId } : {}),
			body,
			bodyHash: bodyHash(body),
			ack: isAcknowledgement(body),
			noReply: isMarkedNoReply(body),
		};
	}
	const plain = { ack: false, noReply: false };
	if (text.slice(0, C.COMPACTION_SCAN_CHARS).includes(C.COMPACTION_MARKER)) return { kind: 'compaction', ...plain };
	if (OWNER_HEADER.test(text)) return { kind: 'owner', ...plain };
	if (DISPATCH_HEADER.test(text)) return { kind: 'dispatch', ...plain };
	if (HARNESS_HEADER.test(text)) return { kind: 'harness', ...plain };
	return { kind: 'other', ...plain };
}
