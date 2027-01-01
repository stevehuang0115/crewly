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

/** Bytes read from the start of a transcript to see what it was copied from. */
const FORK_SCAN_BYTES = 256 * 1024;

/** What a Claude Code transcript says about itself. */
export interface TranscriptOwnership {
	/** Agent the conversation was first launched as, or null. */
	agent: string | null;
	/** Anthropic account that owns the conversation, or null. */
	accountUuid: string | null;
}

/**
 * Read a transcript's own record of its agent and account.
 *
 * The agent is the first `agentSetting` entry found (whoever made the
 * conversation, not whoever was later put into it); the account is the latest
 * `session-owner` entry (a copied conversation is re-owned).
 *
 * @param file - Transcript path
 * @returns Ownership; nulls when the transcript does not say or cannot be read
 */
export function readTranscriptOwnership(file: string): TranscriptOwnership {
	const result: TranscriptOwnership = { agent: null, accountUuid: null };
	try {
		const fd = fs.openSync(file, 'r');
		try {
			const size = fs.fstatSync(fd).size;
			const read = (from: number): string[] => {
				const buf = Buffer.alloc(Math.min(SCAN_BYTES, size - from));
				const n = fs.readSync(fd, buf, 0, buf.length, from);
				return buf.subarray(0, n).toString('utf8').split('\n');
			};
			const head = read(0);
			const tail = size > SCAN_BYTES ? read(size - SCAN_BYTES) : head;
			// A copied conversation can open with a very large block of carried-over
			// entries, its first agentSetting far past the head: then use the tail.
			for (const lines of [head, tail]) {
				for (let i = 0; i < lines.length && !result.agent; i++) {
					result.agent = entryField(lines[i], 'agent-setting', 'agentSetting');
				}
			}
			for (const lines of [tail, head]) {
				for (let i = lines.length - 1; i >= 0 && !result.accountUuid; i--) {
					result.accountUuid = entryField(lines[i], 'session-owner', 'accountUuid');
				}
			}
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		// unreadable: the transcript proves nothing
	}
	return result;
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
	const owner = args.transcript ? readTranscriptOwnership(args.transcript) : { agent: null, accountUuid: null };
	if (owner.agent && owner.agent !== args.sessionName) {
		return `the conversation belongs to ${owner.agent}`;
	}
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
	const dir = path.dirname(args.transcript);
	const copies = new Map<string, string[]>();
	try {
		for (const name of fs.readdirSync(dir)) {
			if (!name.endsWith('.jsonl')) continue;
			const source = copiedFrom(path.join(dir, name));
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
		if (isCopy ? owner.agent !== args.sessionName || lastAgent(file) !== args.sessionName : owner.agent !== null && owner.agent !== args.sessionName) continue;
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
 * @param file - Transcript path
 * @returns Source conversation id, or null when it is not a copy
 */
function copiedFrom(file: string): string | null {
	const match = /"forkedFrom":\{"sessionId":"([^"\\]+)"/.exec(readSlice(file, false, FORK_SCAN_BYTES));
	return match ? match[1] : null;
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
