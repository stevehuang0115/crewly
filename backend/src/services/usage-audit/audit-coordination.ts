/**
 * How a team's members coordinate, for the team usage audit: who messages
 * whom (edges), whether one member sits in the middle of most messages (a
 * hub), and which colleague messages only relay state a shared file already
 * holds (status relay).
 *
 * Status relay is the pattern the CE audit (2026-12-03 … 12-07) found under
 * most of its waste: a coordinator and a publisher exchanged ~240 messages
 * like "队列行已在 2026-12-05/publish-queue.md（第 2 行），请发。" and
 * "已发：0fa159f4…队列行已改，live.md 已记" — every fact in them was already
 * written in the queue and live files, and every one re-read a ~200k context.
 *
 * The heuristic is deliberately conservative (a false positive turns into a
 * wrong team norm). A body is a status relay when ALL of these hold:
 *
 * 1. it is short (at most {@link C.STATUS_RELAY_MAX_CHARS} characters with
 *    routing tags removed) — briefs and review comments are long;
 * 2. it reports no problem (no fail / error / blocked / reject / why / 失败 /
 *    报错 / 问题 / 打回 …) — those carry new information;
 * 3. it uses queue, publish, review or status wording (入队 / 队列 / 请发 /
 *    已发 / 复核 / 已改 / 已记 / 第 N 行 / queued / published / second review /
 *    updated / row N …), AND
 * 4. it names a repo file (a path ending in .md / .json / .jsonl / .yaml /
 *    .yml / .csv / .tsv / .txt, not part of a URL), OR it uses queue /
 *    publish / review wording together with a commit hash (`sha …` or a
 *    7–40 character hex id with a digit) or a row number.
 *
 * Pure: no I/O.
 *
 * @module services/usage-audit/audit-coordination
 */

import { USAGE_AUDIT_CONSTANTS as C } from '../../constants.js';

/** What a relay message is about. */
export type RelayTopic = 'queue' | 'publish' | 'review' | 'status';

/** A relay asks the recipient to act (queue / review) or reports that something was done (publish / status). */
export type RelayKind = 'request' | 'report';

/** A colleague message classified as a status relay. */
export interface StatusRelay {
	topic: RelayTopic;
	kind: RelayKind;
	/** The shared file it names, as a grouping key (see {@link fileKey}); absent when it names none */
	file?: string;
}

/** Routing tags that are not part of what the sender said. */
const ROUTING_TAGS = /\[(?:TRACE|WI|TICKET|CHAT|GCHAT):[^\]]*\]/g;

/** A repo-relative file path with a state-file extension. */
const FILE_PATH = /(?:[\w.@-]+\/)*[\w@-][\w.@-]*\.(?:md|json|jsonl|ya?ml|csv|tsv|txt)(?![\w-])/gi;

/** The message reports a problem or asks why: new information, not a relay. */
const NEW_INFO =
	/失败|报错|出错|错误|问题|为什么|怎么办|卡住|阻塞|打回|不通过|不行|\bfail(?:ed|s|ure)?\b|\berrors?\b|\bblocked\b|\breject(?:ed)?\b|\bwhy\b|\bbugs?\b|\bbroken\b/i;

const QUEUE = /入队|队列|排队|已排|\b(?:en)?queue[ds]?\b/i;
const PUBLISH = /已发|请发|发了|再发|已发布|发布了|已上线|上线了|\bpublish(?:ed)?\b|\blive\b|\bshipped\b|\bdry[- ]?run\b|\bdry\b/i;
const REVIEW = /复核|二审|一审|再审|审核|请审|审一下|second review|re-?review|review please|please review|ready for review/i;
/** A reviewer's verdict word, upper case only ("PASS"), so the verb "pass" does not count */
const REVIEW_VERDICT = /\bPASS\b/;
const STATUS = /已改|已记|已更新|已标|已完成|已写入|第\s*\d+\s*行|\brows?\s*\d+|\bupdated\b|\bmarked\b|\brecorded\b|\bdone\b/i;
/** A commit reference: `sha …`, or a 7–40 character hex id that contains a digit. */
const HASH = /\bsha\b|\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/i;
const ROW = /第\s*\d+\s*行|\brows?\s*\d+/i;

/** Date directory segments (`2026-12-05`) are collapsed so a daily folder groups as one file. */
const DATE_SEGMENT = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Repo file paths named in a text (URLs excluded).
 *
 * @param text - Message body
 * @returns Paths in order of appearance
 *
 * @example
 * ```typescript
 * filePathsIn('队列行已在 2026-12-05/publish-queue.md（第 2 行）'); // ['2026-12-05/publish-queue.md']
 * ```
 */
export function filePathsIn(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(FILE_PATH)) {
		const before = text.slice(Math.max(0, (m.index ?? 0) - 1), m.index ?? 0);
		if (before === '/' || before === ':') continue;
		out.push(m[0]);
	}
	return out;
}

/**
 * The grouping key of a named file. A queue, live or status file groups by
 * its name (`2026-12-05/publish-queue.md` → `publish-queue.md`, so every
 * day's queue is one group). Review requests name a different draft each
 * time, so they group by the folder (`posts-daily/<date>/drafts/h1b.md` →
 * `posts-daily/<date>/drafts/`).
 *
 * @param filePath - Path as named in the message
 * @param topic - What the message is about
 * @returns Key
 */
export function fileKey(filePath: string, topic: RelayTopic): string {
	const parts = filePath.split('/').filter((p) => p && p !== '.');
	const name = parts[parts.length - 1] ?? filePath;
	if (topic !== 'review' || parts.length < 2) return name;
	const dir = parts.slice(0, -1).map((p) => (DATE_SEGMENT.test(p) ? '<date>' : p));
	return `${dir.slice(-3).join('/')}/`;
}

/**
 * Classify a colleague message body as a status relay (see the module doc
 * for the rule).
 *
 * @param rawBody - Body without the envelope header
 * @returns The relay, or null when the message is not one
 *
 * @example
 * ```typescript
 * classifyStatusRelay('Otto：队列行已在 2026-12-05/publish-queue.md（第 2 行），请发。');
 * // { topic: 'queue', kind: 'request', file: 'publish-queue.md' }
 * classifyStatusRelay('publish-queue.md 第 2 行发布失败：API 返回 403'); // null
 * ```
 */
export function classifyStatusRelay(rawBody: string): StatusRelay | null {
	const body = rawBody.replace(ROUTING_TAGS, ' ').trim();
	if (!body || Array.from(body).length > C.STATUS_RELAY_MAX_CHARS) return null;
	if (NEW_INFO.test(body)) return null;
	const queue = QUEUE.test(body);
	const publish = PUBLISH.test(body);
	const review = REVIEW.test(body) || REVIEW_VERDICT.test(body);
	const status = STATUS.test(body);
	if (!queue && !publish && !review && !status) return null;
	const files = filePathsIn(body);
	const anchored = files.length > 0 || ((queue || publish || review) && (HASH.test(body) || ROW.test(body)));
	if (!anchored) return null;
	// A request asks the recipient to act; "已发 … 队列行已改" reports it was done.
	const reportsDone = /已发|发了|已发布|发布了|已上线|上线了|\bpublished\b|\bshipped\b|已改|已记|已更新|已标|已完成|已写入|\bupdated\b|\bmarked\b|\brecorded\b|\bdone\b/i.test(body);
	const asks = /请|麻烦|帮忙|\bplease\b|\bcan you\b/i.test(body);
	let topic: RelayTopic;
	let kind: RelayKind;
	if (review && !reportsDone) {
		topic = 'review';
		kind = 'request';
	} else if (reportsDone && !asks) {
		topic = publish ? 'publish' : 'status';
		kind = 'report';
	} else if (queue || publish) {
		topic = 'queue';
		kind = 'request';
	} else {
		topic = review ? 'review' : 'status';
		kind = review ? 'request' : 'report';
	}
	return { topic, kind, ...(files.length > 0 ? { file: fileKey(files[0], topic) } : {}) };
}

/**
 * Words for a topic in a proposal ("Otto gets 105 'queued / please publish' messages").
 *
 * @param topic - Topic
 * @returns Label
 */
export function relayLabel(topic: RelayTopic): string {
	switch (topic) {
		case 'queue':
			return 'queued / please publish';
		case 'review':
			return 'please review';
		case 'publish':
			return 'published / live';
		default:
			return 'status update';
	}
}

/** One colleague message as the coordination view needs it. */
export interface CoordinationMessage {
	/** Sender session ('?' when unknown) */
	from: string;
	/** Recipient session */
	to: string;
	tokens: number;
}

/** Messages and tokens on one sender → recipient edge. */
export interface EdgeTotals {
	from: string;
	to: string;
	messages: number;
	tokens: number;
}

/**
 * Sender → recipient totals, busiest (by tokens) first.
 *
 * @param messages - Colleague messages
 * @returns Every edge
 */
export function edgeTotals(messages: readonly CoordinationMessage[]): EdgeTotals[] {
	const map = new Map<string, EdgeTotals>();
	for (const m of messages) {
		const key = `${m.from}>${m.to}`;
		const e = map.get(key) ?? { from: m.from, to: m.to, messages: 0, tokens: 0 };
		e.messages += 1;
		e.tokens += m.tokens;
		map.set(key, e);
	}
	return [...map.values()].sort((a, b) => b.tokens - a.tokens || b.messages - a.messages);
}

/** A member in the middle of most of the team's messages. */
export interface HubCandidate {
	session: string;
	/** Messages it sent or received */
	messages: number;
	/** Of all colleague messages */
	share: number;
	tokens: number;
}

/**
 * The hub: the member that sends or receives more than
 * {@link C.HUB_SHARE} of the colleague messages, when there are at least
 * {@link C.HUB_MIN_MESSAGES} messages among at least
 * {@link C.HUB_MIN_AGENTS} members (with two members, both are in every one).
 *
 * @param messages - Colleague messages
 * @returns The hub, or null
 */
export function findHub(messages: readonly CoordinationMessage[]): HubCandidate | null {
	if (messages.length < C.HUB_MIN_MESSAGES) return null;
	const agents = new Set<string>();
	const counts = new Map<string, { messages: number; tokens: number }>();
	for (const m of messages) {
		for (const s of new Set([m.from, m.to])) {
			if (s === '?') continue;
			agents.add(s);
			const c = counts.get(s) ?? { messages: 0, tokens: 0 };
			c.messages += 1;
			c.tokens += m.tokens;
			counts.set(s, c);
		}
	}
	if (agents.size < C.HUB_MIN_AGENTS) return null;
	let best: HubCandidate | null = null;
	for (const [session, c] of counts) {
		const s = c.messages / messages.length;
		if (s > C.HUB_SHARE && (!best || c.messages > best.messages)) {
			best = { session, messages: c.messages, share: Math.round(s * 1000) / 1000, tokens: c.tokens };
		}
	}
	return best;
}

/**
 * The busiest route through a hub: the in-edge X → hub and out-edge hub → Y
 * (X ≠ Y) whose smaller side carries the most messages — the hand-offs the
 * hub only passes on.
 *
 * @param hub - Hub session
 * @param edges - All edges
 * @returns The two edges and how many messages pass through, or null
 */
export function hubRoute(hub: string, edges: readonly EdgeTotals[]): { into: EdgeTotals; out: EdgeTotals; passThrough: number } | null {
	const into = edges.filter((e) => e.to === hub && e.from !== hub && e.from !== '?');
	const out = edges.filter((e) => e.from === hub && e.to !== hub);
	let best: { into: EdgeTotals; out: EdgeTotals; passThrough: number } | null = null;
	for (const i of into) {
		for (const o of out) {
			if (i.from === o.to) continue;
			const passThrough = Math.min(i.messages, o.messages);
			if (!best || passThrough > best.passThrough) best = { into: i, out: o, passThrough };
		}
	}
	return best;
}

/**
 * A slug for ids and norm ids (`publish-queue.md` → `publish-queue`).
 *
 * @param text - Text
 * @returns Lowercase letters, digits and dashes
 */
export function slug(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/\.(?:md|json|jsonl|ya?ml|csv|tsv|txt)$/, '')
			.replace(/<date>/g, '')
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '') || 'shared'
	);
}
