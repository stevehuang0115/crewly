/**
 * Read a Claude Code transcript as a list of prompt turns: each real prompt
 * (not a tool result, not a meta entry) with the tokens of every model call
 * it caused, up to the next prompt.
 *
 * The token ledger knows what a session spent per hour; it does not know
 * which prompt caused it. Transcripts do, so the audit reads them — but only
 * the window asked for: transcripts are append-only and chronological, so a
 * binary search on timestamps finds the window's first byte and the rest of
 * the file before it is never read (a busy agent's transcript passes 500 MB).
 *
 * Tokens per model call are input + cache read + cache write + output, one
 * call per `message.id` (Claude Code writes several lines for one call).
 *
 * @module services/usage-audit/audit-transcript.reader
 */

import { createReadStream, promises as fs } from 'fs';
import * as readline from 'readline';
import { USAGE_AUDIT_CONSTANTS as C } from '../../constants.js';
import { classifyPrompt, promptText, unwrapPrompt, type ClassifiedPrompt } from './audit-prompt.js';

/** One prompt and everything the model did for it. */
export interface PromptTurn extends ClassifiedPrompt {
	/** Agent session whose transcript this is */
	session: string;
	/** Prompt time (ms) */
	at: number;
	/** Start of the prompt (paste wrapper removed), for examples */
	excerpt: string;
	/** Tokens of every model call of the turn */
	tokens: number;
	/** Model calls */
	calls: number;
	/** Tokens of the first model call: what the wake itself cost (re-reading the context) */
	firstCallTokens: number;
	/** Tool calls the model made */
	toolUses: number;
	/** Sum of the context (input + cache read + cache write) of each call */
	contextSum: number;
	/** Sum over calls of the context above {@link C.CONTEXT_TARGET_TOKENS} */
	contextOver: number;
}

const TIMESTAMP = /"timestamp"\s*:\s*"([^"]+)"/;

/**
 * Time of the first transcript line that starts inside a chunk.
 *
 * @param chunk - Bytes read at some offset (the first, partial line is skipped)
 * @param atFileStart - The chunk starts at byte 0 (no partial line)
 * @returns Epoch ms, or null when no whole dated line is in the chunk
 */
export function firstLineTime(chunk: string, atFileStart: boolean): number | null {
	const start = atFileStart ? 0 : chunk.indexOf('\n') + 1;
	if (!atFileStart && start === 0) return null;
	const match = TIMESTAMP.exec(chunk.slice(start));
	if (!match) return null;
	const ms = Date.parse(match[1]);
	return Number.isFinite(ms) ? ms : null;
}

/**
 * A byte offset at or before the first line dated `sinceMs` or later.
 *
 * Binary search on the timestamp found just after each probe point. When a
 * probe finds no timestamp the search stops where it is, which only means
 * reading more than needed: lines before the window are dropped anyway.
 *
 * @param file - Transcript path
 * @param sinceMs - Window start
 * @returns Offset to start reading from (0 when unsure)
 */
export async function seekToTime(file: string, sinceMs: number): Promise<number> {
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(file, 'r');
	} catch {
		return 0;
	}
	try {
		const { size } = await handle.stat();
		let lo = 0;
		let hi = size;
		const buf = Buffer.alloc(C.SEEK_PROBE_BYTES);
		while (hi - lo > C.SEEK_PRECISION_BYTES) {
			const mid = Math.floor((lo + hi) / 2);
			const { bytesRead } = await handle.read(buf, 0, buf.length, mid);
			const at = firstLineTime(buf.subarray(0, bytesRead).toString('utf-8'), false);
			if (at === null) break;
			if (at < sinceMs) lo = mid;
			else hi = mid;
		}
		return lo;
	} catch {
		return 0;
	} finally {
		await handle.close().catch(() => undefined);
	}
}

/** Folds transcript entries into prompt turns. */
export class TurnFolder {
	readonly turns: PromptTurn[] = [];
	private current: PromptTurn | null = null;
	private readonly seenCalls = new Set<string>();

	/**
	 * @param session - Agent session
	 * @param sinceMs - Window start (prompts before it are not counted, nor are their calls)
	 * @param untilMs - Window end
	 */
	constructor(
		private readonly session: string,
		private readonly sinceMs: number,
		private readonly untilMs: number,
	) {}

	/**
	 * Fold one parsed transcript entry.
	 *
	 * @param entry - One JSONL object
	 */
	add(entry: Record<string, unknown>): void {
		const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
		if (!Number.isFinite(at)) return;
		const inWindow = at >= this.sinceMs && at < this.untilMs;
		const message = (entry.message ?? {}) as Record<string, unknown>;
		if (entry.type === 'user' && entry.isMeta !== true) {
			const text = promptText(message.content);
			if (text === null) return;
			// A prompt outside the window ends the turn before it, so its calls are not charged to it.
			if (!inWindow) {
				this.current = null;
				return;
			}
			this.current = {
				session: this.session,
				at,
				excerpt: unwrapPrompt(text).slice(0, C.PROMPT_KEEP_CHARS),
				tokens: 0,
				calls: 0,
				firstCallTokens: 0,
				toolUses: 0,
				contextSum: 0,
				contextOver: 0,
				...classifyPrompt(text),
			};
			// Bodies are only needed for hashing and flags, which are done.
			if (this.current.body !== undefined) this.current.body = this.current.body.slice(0, C.PROMPT_KEEP_CHARS);
			this.turns.push(this.current);
			return;
		}
		if (entry.type !== 'assistant' || !this.current || !inWindow) return;
		const turn = this.current;
		const content = Array.isArray(message.content) ? message.content : [];
		for (const c of content) {
			if (c && typeof c === 'object' && (c as { type?: unknown }).type === 'tool_use') turn.toolUses += 1;
		}
		const usage = (message.usage ?? null) as Record<string, unknown> | null;
		if (!usage) return;
		const num = (k: string): number => (typeof usage[k] === 'number' ? (usage[k] as number) : 0);
		const context = num('input_tokens') + num('cache_read_input_tokens') + num('cache_creation_input_tokens');
		const output = num('output_tokens');
		if (context + output === 0) return; // synthetic entry, not a model call
		const id = typeof message.id === 'string' ? message.id : `${String(entry.timestamp)}`;
		if (this.seenCalls.has(id)) return;
		this.seenCalls.add(id);
		if (turn.calls === 0) turn.firstCallTokens = context + output;
		turn.calls += 1;
		turn.tokens += context + output;
		turn.contextSum += context;
		turn.contextOver += Math.max(0, context - C.CONTEXT_TARGET_TOKENS);
	}
}

/**
 * Read the prompt turns of one transcript inside a window.
 *
 * @param file - Transcript path
 * @param session - Agent session it belongs to
 * @param sinceMs - Window start
 * @param untilMs - Window end
 * @returns Turns in file order (empty when the file is gone)
 */
export async function readPromptTurns(file: string, session: string, sinceMs: number, untilMs: number): Promise<PromptTurn[]> {
	try {
		const st = await fs.stat(file);
		if (st.mtimeMs < sinceMs) return [];
	} catch {
		return [];
	}
	const start = await seekToTime(file, sinceMs);
	const folder = new TurnFolder(session, sinceMs, untilMs);
	const stream = createReadStream(file, { start, encoding: 'utf-8' });
	const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
	let first = start > 0;
	try {
		for await (const line of lines) {
			if (first) {
				first = false; // the partial line the seek landed in
				continue;
			}
			if (!line) continue;
			let entry: unknown;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry && typeof entry === 'object') folder.add(entry as Record<string, unknown>);
		}
	} catch {
		// a file rotated away mid-read: keep what was read
	} finally {
		lines.close();
		stream.destroy();
	}
	return folder.turns;
}
