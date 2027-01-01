/**
 * Conversation Ownership
 *
 * Decides whether a stored conversation id may be resumed by a given agent.
 * Agents of one project share a folder of transcripts, so an id on file is not
 * proof by itself: on 2027-01-01 one agent was resumed inside another's
 * conversation (CREW-2232). Claude Code writes the proof into the transcript:
 * an `agentSetting` entry (the agent it was launched as) and a `session-owner`
 * entry (the Anthropic account that made it).
 *
 * @module services/agent/conversation-ownership
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Bytes read from each end of a transcript; they reach hundreds of MB. */
const SCAN_BYTES = 1024 * 1024;

/** What a Claude Code transcript says about itself. */
export interface TranscriptOwnership {
	/** Agent the conversation was first launched as, or null. */
	agent: string | null;
	/** Anthropic account that owns the conversation, or null. */
	accountUuid: string | null;
	/** The transcript names agents, but nothing proves which one made it. */
	unproven: boolean;
}

/**
 * Read a transcript's own record of its agent and account.
 *
 * The agent is whoever made the conversation, not whoever was later put into
 * it. A copy ("Copy to <account>", a fork) is owned by the owner of its source,
 * followed back through `forkedFrom`. Only when the source is gone does the
 * copy's own opening speak. An `agentSetting` found only in the end of a file
 * proves nothing (it says who ran it last): such a transcript is `unproven`.
 * The account is the latest `session-owner` entry (a copy is re-owned).
 *
 * @param file - Transcript path
 * @param seen - Sources already followed (a cycle ends the walk)
 * @returns Ownership; nulls when the transcript does not say or cannot be read
 */
export function readTranscriptOwnership(file: string, seen: Set<string> = new Set()): TranscriptOwnership {
	const head = readSlice(file, false, SCAN_BYTES).split('\n');
	const tail = readSlice(file, true, SCAN_BYTES).split('\n');
	const result: TranscriptOwnership = { agent: null, accountUuid: null, unproven: false };
	for (const lines of [tail, head]) {
		for (let i = lines.length - 1; i >= 0 && !result.accountUuid; i--) {
			result.accountUuid = entryField(lines[i], 'session-owner', 'accountUuid');
		}
	}

	seen.add(file);
	const source = copiedFrom(head);
	const sourceFile = source ? path.join(path.dirname(file), `${source}.jsonl`) : null;
	if (sourceFile && !seen.has(sourceFile) && fs.existsSync(sourceFile)) {
		const root = readTranscriptOwnership(sourceFile, seen);
		if (root.agent || root.unproven) return { ...result, agent: root.agent, unproven: root.unproven };
	}
	result.agent = firstAgent(head);
	result.unproven = !result.agent && firstAgent(tail) !== null;
	return result;
}

/**
 * The first agent a run of transcript lines names.
 *
 * @param lines - JSONL lines
 * @returns Agent name, or null
 */
function firstAgent(lines: readonly string[]): string | null {
	for (const line of lines) {
		const agent = entryField(line, 'agent-setting', 'agentSetting');
		if (agent) return agent;
	}
	return null;
}

/**
 * A string field of one transcript line, only when the line is an entry of the
 * given type (the same words quoted inside a message are not an entry).
 *
 * @param line - JSONL line
 * @param type - Entry type
 * @param field - Field name
 * @returns The value, or null
 */
function entryField(line: string, type: string, field: string): string | null {
	if (!line.includes(`"${field}"`)) return null;
	try {
		const entry = JSON.parse(line) as Record<string, unknown>;
		const value = entry['type'] === type ? entry[field] : null;
		return typeof value === 'string' && value ? value : null;
	} catch {
		return null;
	}
}

/**
 * The Anthropic account a Claude home is signed in to.
 *
 * @param claudeHome - Config directory of an account login; omit for the default login
 * @param homeDir - The user's home directory
 * @returns Account uuid, or null (API-key login, not signed in, unreadable)
 */
export function readLoginAccountUuid(claudeHome?: string, homeDir: string = os.homedir()): string | null {
	const file = claudeHome && claudeHome !== path.join(homeDir, '.claude')
		? path.join(claudeHome, '.claude.json')
		: path.join(homeDir, '.claude.json');
	try {
		const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { oauthAccount?: { accountUuid?: unknown } };
		const uuid = parsed.oauthAccount?.accountUuid;
		return typeof uuid === 'string' && uuid ? uuid : null;
	} catch {
		return null;
	}
}

/**
 * Why a session must not resume a conversation.
 *
 * A transcript naming its agent settles ownership either way, so a wrong
 * record elsewhere cannot lock the real owner out. Without that proof, an id
 * another agent holds or remembers is refused.
 *
 * @param args - The session, the conversation, what others hold, and the login
 * @returns A reason to log, or null when resuming is allowed
 */
export function conversationRefusal(args: {
	sessionName: string;
	sessionId: string;
	/** Claude transcript of the id, when one exists */
	transcript: string | null;
	/** conversation id -> another session that holds or remembers it */
	claimedByOthers: ReadonlyMap<string, string>;
	/** Account of the login the agent will run on, when known */
	loginAccountUuid?: string | null;
}): string | null {
	const owner = args.transcript
		? readTranscriptOwnership(args.transcript)
		: { agent: null, accountUuid: null, unproven: false };
	if (owner.agent && owner.agent !== args.sessionName) {
		return `the conversation belongs to ${owner.agent}`;
	}
	if (owner.unproven) return 'nothing proves which agent made the conversation';
	const holder = args.claimedByOthers.get(args.sessionId);
	if (!owner.agent && holder) return `the conversation is held by ${holder}`;
	if (owner.accountUuid && args.loginAccountUuid && owner.accountUuid !== args.loginAccountUuid) {
		return 'the conversation was made on another Claude account than the one signed in now';
	}
	return null;
}

/**
 * The newest copy of a conversation that is this agent's own.
 *
 * "Copy to <account> and continue" carries a conversation on under a new id
 * (each copied entry names its source in `forkedFrom`), while the id on file
 * stays the old one. Resuming that one copied it again at every restart and
 * lost what the agent did in the copy.
 *
 * A copy counts only when both its first and its last `agentSetting` are this
 * agent, and its account can be opened by the signed-in login.
 *
 * @param args - The session, the transcript of the id on file, and the login
 * @returns The id to resume: the newest usable one of the original and its copies, else the id on file
 */
export function latestOwnCopy(args: {
	sessionName: string;
	sessionId: string;
	transcript: string;
	loginAccountUuid?: string | null;
}): string {
	// An id on file proven another agent's ends there: its copies are theirs too.
	const onFile = readTranscriptOwnership(args.transcript);
	if (onFile.unproven || (onFile.agent && onFile.agent !== args.sessionName)) return args.sessionId;
	const dir = path.dirname(args.transcript);
	const copies = new Map<string, string[]>();
	try {
		for (const name of fs.readdirSync(dir)) {
			if (!name.endsWith('.jsonl')) continue;
			const source = copiedFrom(readSlice(path.join(dir, name), false, SCAN_BYTES).split('\n'));
			const id = name.slice(0, -'.jsonl'.length);
			if (source && source !== id) copies.set(source, [...(copies.get(source) ?? []), id]);
		}
	} catch {
		return args.sessionId;
	}
	const family = [args.sessionId];
	for (let i = 0; i < family.length; i++) {
		family.push(...(copies.get(family[i]) ?? []).filter((id) => !family.includes(id)));
	}
	let best = { id: args.sessionId, at: -1 };
	for (const id of family) {
		const file = id === args.sessionId ? args.transcript : path.join(dir, `${id}.jsonl`);
		const owner = readTranscriptOwnership(file);
		const isCopy = id !== args.sessionId;
		// The id on file was judged above; a copy must be made and last run by this agent.
		if (isCopy && (owner.agent !== args.sessionName || lastAgent(file) !== args.sessionName)) continue;
		if (owner.accountUuid && args.loginAccountUuid && owner.accountUuid !== args.loginAccountUuid) continue;
		try {
			const at = fs.statSync(file).mtimeMs;
			if (at > best.at) best = { id, at };
		} catch {
			// gone: not a candidate
		}
	}
	return best.id;
}

/**
 * The conversation a transcript was copied from.
 *
 * @param head - Lines from the start of the transcript
 * @returns Source conversation id, or null when it is not a copy
 */
function copiedFrom(head: readonly string[]): string | null {
	for (const line of head) {
		// A quoted "forkedFrom" inside a message is escaped and does not match.
		const match = /"forkedFrom":\{"sessionId":"([A-Za-z0-9_-]+)"/.exec(line);
		if (match) return match[1];
	}
	return null;
}

/**
 * The agent a transcript was last run as.
 *
 * @param file - Transcript path
 * @returns Agent name, or null
 */
function lastAgent(file: string): string | null {
	const lines = readSlice(file, true, SCAN_BYTES).split('\n');
	for (let i = lines.length - 1; i >= 0; i--) {
		const agent = entryField(lines[i], 'agent-setting', 'agentSetting');
		if (agent) return agent;
	}
	return null;
}

/**
 * One end of a file.
 *
 * @param file - Path
 * @param fromEnd - Read the last bytes instead of the first
 * @param bytes - How many at most
 * @returns The text, empty when unreadable
 */
function readSlice(file: string, fromEnd: boolean, bytes: number): string {
	try {
		const fd = fs.openSync(file, 'r');
		try {
			const size = fs.fstatSync(fd).size;
			const buf = Buffer.alloc(Math.min(bytes, size));
			const n = fs.readSync(fd, buf, 0, buf.length, fromEnd ? size - buf.length : 0);
			return buf.subarray(0, n).toString('utf8');
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return '';
	}
}
