/**
 * Another machine of the account never gets the owner's words passed to it:
 * it gets a pointer to the Slack DM message and reads that message itself.
 * Text, author and thread all come from Slack.
 *
 * @module services/slack/slack-owner-pointer
 */

import { ORCHESTRATOR_SESSION_NAME, OWNER_POINTER_CONSTANTS as C, SLACK_THREAD_CONTEXT_CONSTANTS } from '../../constants.js';
import type { ReloginReplyTarget } from '../harness/harness-relogin.service.js';

const DM_CHANNEL_RE = /^D[A-Z0-9]{2,}$/;
const TS_RE = /^\d{1,12}\.\d{1,8}$/;

/** Where the owner's message is. */
export interface OwnerMessagePointer {
	channel: string;
	ts: string;
	/** Set when the message is a reply inside a thread */
	threadTs?: string;
	/** In the DM with the orc's own bot: answer in the owner's default DM instead */
	botDm?: boolean;
}

/** What Slack says the message is, or why it was not taken. */
export type OwnerPointerResult =
	| { status: 'ok'; text: string; ts: string; target: ReloginReplyTarget | null; inThread: boolean; userId: string }
	| { status: 'refused' | 'unreadable' };

/** Dependencies of {@link OwnerMessagePointerReader}. */
export interface OwnerPointerDeps {
	/** Bot tokens that may be able to read the DM */
	tokens: () => Promise<string[]>;
	isOwner: (slackUserId: string) => boolean;
	fetchImpl?: typeof fetch;
	now?: () => number;
}

/**
 * Validate a pointer received from another machine.
 *
 * @param value - Wire value
 * @returns The pointer, or null when it is not a well-formed DM message
 */
export function parseOwnerPointer(value: unknown): OwnerMessagePointer | null {
	if (!value || typeof value !== 'object') return null;
	const p = value as Record<string, unknown>;
	const { channel, ts, threadTs } = p;
	const botDm = p['botDm'] === true ? { botDm: true } : {};
	if (typeof channel !== 'string' || !DM_CHANNEL_RE.test(channel)) return null;
	if (typeof ts !== 'string' || !TS_RE.test(ts)) return null;
	if (threadTs === undefined || threadTs === ts) return { channel, ts, ...botDm };
	if (typeof threadTs !== 'string' || !TS_RE.test(threadTs)) return null;
	return { channel, ts, threadTs, ...botDm };
}

/**
 * The pointer to the message a reply target came from.
 *
 * @param target - Reply target of an inbound owner message
 * @returns The pointer, or null when the message cannot be pointed at (not from the shared DM)
 */
export function pointerOf(target: ReloginReplyTarget | null): OwnerMessagePointer | null {
	// A DM with another agent's own bot cannot be read by another machine.
	if (!target || (target.agentSession && target.agentSession !== ORCHESTRATOR_SESSION_NAME)) return null;
	return parseOwnerPointer({ channel: target.channelId, ts: target.messageTs, threadTs: target.threadTs, botDm: Boolean(target.agentSession) });
}

/** Reads the message behind a pointer and checks it is the owner's, recent and new. */
export class OwnerMessagePointerReader {
	private readonly taken = new Set<string>();
	private reads: number[] = [];
	private notedAt = Number.NEGATIVE_INFINITY;
	private readonly now: () => number;

	/**
	 * @param deps - Tokens, owner rule and test seams
	 */
	constructor(private readonly deps: OwnerPointerDeps) {
		this.now = deps.now ?? Date.now;
	}

	/**
	 * Read the pointed message. A message is handed out once.
	 *
	 * @param pointer - Where the message is
	 * @returns The owner's words, or `refused` (not the owner's, old, repeated) / `unreadable`
	 */
	async read(pointer: OwnerMessagePointer): Promise<OwnerPointerResult> {
		const { channel, ts, threadTs } = pointer;
		const age = this.now() - Number(ts) * 1000;
		if (!(age <= C.MAX_AGE_MS)) return { status: 'refused' };
		const key = `${channel}:${ts}`;
		if (this.taken.has(key)) return { status: 'refused' };
		this.remember(key);
		const messages = await this.fetchThread(channel, threadTs ?? ts, ts);
		if (!messages) {
			this.taken.delete(key); // unreadable now: a later try may succeed
			return { status: 'unreadable' };
		}
		const m = messages.find((x) => x.ts === ts);
		if (!m) return { status: 'refused' };
		const inThread = Boolean(m.thread_ts) && m.thread_ts !== ts;
		if ((inThread ? m.thread_ts : undefined) !== threadTs) return { status: 'refused' };
		if (m.bot_id || m.app_id || m.subtype) return { status: 'refused' };
		if (!m.user || !this.deps.isOwner(m.user)) return { status: 'refused' };
		const text = (m.text ?? '').trim();
		if (!text) return { status: 'refused' };
		const target = pointer.botDm ? null : { channelId: channel, threadTs: threadTs ?? ts, messageTs: ts };
		return { status: 'ok', text, ts, inThread, target, userId: m.user };
	}

	/**
	 * Whether to tell the owner now that a reply could not be checked.
	 *
	 * @returns True at most once per cooldown
	 */
	shouldNote(): boolean {
		if (this.now() - this.notedAt < C.NOTE_COOLDOWN_MS) return false;
		this.notedAt = this.now();
		return true;
	}

	private remember(key: string): void {
		this.taken.add(key);
		while (this.taken.size > C.DEDUPE_MAX) this.taken.delete(this.taken.values().next().value as string);
	}

	private async fetchThread(
		channel: string,
		root: string,
		only: string,
	): Promise<Array<{ ts?: string; thread_ts?: string; user?: string; bot_id?: string; app_id?: string; subtype?: string; text?: string }> | null> {
		const now = this.now();
		this.reads = this.reads.filter((t) => now - t < 60_000);
		if (this.reads.length >= C.READS_PER_MINUTE) return null;
		this.reads.push(now);
		const fetchImpl = this.deps.fetchImpl ?? fetch;
		const query = new URLSearchParams({ channel, ts: root, oldest: only, latest: only, inclusive: 'true', limit: '100' });
		for (const token of await this.deps.tokens()) {
			try {
				const res = await fetchImpl(`${SLACK_THREAD_CONTEXT_CONSTANTS.API_BASE_URL}/conversations.replies?${query.toString()}`, {
					headers: { Authorization: `Bearer ${token}` },
					signal: AbortSignal.timeout(C.FETCH_TIMEOUT_MS),
				});
				const body = (await res.json()) as { ok?: boolean; messages?: Array<Record<string, string>> };
				if (body.ok) return body.messages ?? [];
			} catch {
				// try the next token
			}
		}
		return null;
	}
}

/**
 * Reader over this machine's own Slack connection and owner rule.
 *
 * @returns A reader for relayed owner replies
 */
export async function createOwnerPointerReader(): Promise<OwnerMessagePointerReader> {
	const [{ getSlackService }, { isDecisionOwner, createAgentSlackIdentityResolver }] = await Promise.all([
		import('./slack.service.js'),
		import('../decisions/decision.wiring.js'),
	]);
	const identityOf = createAgentSlackIdentityResolver(async () => []);
	return new OwnerMessagePointerReader({
		isOwner: isDecisionOwner,
		tokens: async () => {
			const orc = (await identityOf(ORCHESTRATOR_SESSION_NAME).catch(() => null))?.botToken;
			return [...new Set([orc, getSlackService().getBotToken() ?? undefined].filter((t): t is string => !!t))];
		},
	});
}
