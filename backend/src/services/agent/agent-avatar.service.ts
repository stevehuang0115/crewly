/**
 * Agent avatars: the picture the owner chose for an agent.
 *
 * An avatar is an emoji, a colour or a small image (a data URL the portal
 * made by shrinking a picture to a small square). They are kept on the
 * machine that owns the agent, in `<CREWLY_HOME>/agent-avatars.json`, one
 * entry per agent session, so every screen and every browser of the owner
 * shows the same one.
 *
 * They are kept in their own file, not on the team member record: member
 * records are read by agents all day (`GET /api/teams`), and an image there
 * would be carried into every one of those answers. The orchestrator, which
 * has no member record, gets an avatar the same way, and so does a team: its
 * logo is the entry `team.<team id>`.
 *
 * @module services/agent/agent-avatar.service
 */

import * as path from 'path';
import { modifyJsonFile, safeReadJson } from '../../utils/file-io.utils.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { AGENT_AVATAR_CONSTANTS } from '../../constants.js';

/** The kinds of avatar. */
export type AgentAvatarType = 'emoji' | 'color' | 'image';

/** One agent's avatar. `value` is the emoji, `#rrggbb`, or an image data URL. */
export interface AgentAvatar {
	type: AgentAvatarType;
	value: string;
}

/** Avatars by agent session. */
export type AgentAvatarMap = Record<string, AgentAvatar>;

/**
 * Why an avatar was refused.
 * - `invalid`: the avatar itself is not acceptable (see the message)
 * - `too_large`: the image is over the size limit
 * - `unknown_agent`: no agent of this machine has that session
 * - `full`: the machine already keeps the most avatars it will
 * - `not_allowed`: this agent may not set that team's logo
 */
export type AgentAvatarErrorCode = 'invalid' | 'too_large' | 'unknown_agent' | 'full' | 'not_allowed';

/** A refused avatar, with the HTTP status to answer with. */
export class AgentAvatarError extends Error {
	constructor(
		message: string,
		readonly code: AgentAvatarErrorCode,
		readonly status: number = 400,
	) {
		super(message);
		this.name = 'AgentAvatarError';
	}
}

/**
 * Whether a string is one emoji: a single visible character (joined emoji
 * such as a family or a flag count as one), with no letters or digits.
 *
 * @param value - The text
 * @returns True for one emoji
 */
export function isSingleEmoji(value: string): boolean {
	if (!value || value.length > AGENT_AVATAR_CONSTANTS.EMOJI_MAX_CHARS) return false;
	if (!/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value)) return false;
	if (/[\p{L}\p{N}\p{Cc}\s]/u.test(value)) return false;
	const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)];
	return graphemes.length === 1;
}

/**
 * Check an avatar a caller sent and return it in the kept form.
 *
 * @param input - Anything; expected `{ type, value }`
 * @returns The avatar (colour in lower case)
 * @throws AgentAvatarError when it is not acceptable
 *
 * @example
 * ```ts
 * cleanAgentAvatar({ type: 'color', value: '#2563EB' }); // { type: 'color', value: '#2563eb' }
 * ```
 */
export function cleanAgentAvatar(input: unknown): AgentAvatar {
	const raw = (input ?? {}) as { type?: unknown; value?: unknown };
	if (typeof raw !== 'object' || typeof raw.type !== 'string' || !AGENT_AVATAR_CONSTANTS.TYPES.includes(raw.type)) {
		throw new AgentAvatarError('avatar.type must be emoji, color or image', 'invalid');
	}
	if (typeof raw.value !== 'string') throw new AgentAvatarError('avatar.value must be a string', 'invalid');
	const value = raw.value.trim();
	if (raw.type === 'emoji') {
		if (!isSingleEmoji(value)) throw new AgentAvatarError('avatar.value must be one emoji', 'invalid');
		return { type: 'emoji', value };
	}
	if (raw.type === 'color') {
		if (!AGENT_AVATAR_CONSTANTS.COLOR_PATTERN.test(value)) throw new AgentAvatarError('avatar.value must be a colour like #2563eb', 'invalid');
		return { type: 'color', value: value.toLowerCase() };
	}
	if (value.length > AGENT_AVATAR_CONSTANTS.IMAGE_MAX_CHARS) {
		throw new AgentAvatarError(`The picture is too large (at most ${AGENT_AVATAR_CONSTANTS.IMAGE_MAX_CHARS} characters as a data URL)`, 'too_large', 413);
	}
	if (!AGENT_AVATAR_CONSTANTS.IMAGE_URL_PATTERN.test(value)) {
		throw new AgentAvatarError('avatar.value must be a PNG, JPEG or WebP data URL (data:image/…;base64,…)', 'invalid');
	}
	return { type: 'image', value };
}

/**
 * Where the avatars live.
 *
 * @returns Absolute path under CREWLY_HOME
 */
export function getAgentAvatarStorePath(): string {
	return path.join(getCrewlyHomePath(), AGENT_AVATAR_CONSTANTS.STORE_FILE);
}

/** What the service needs from the machine. */
export interface AgentAvatarServiceDeps {
	/** Override of the store file (tests). */
	filePath?: string;
	/** Whether a session is an agent of this machine. Absent: any well-formed session is taken. */
	isKnownAgent?: (session: string) => Promise<boolean>;
}

/** Reads and sets the avatars of this machine's agents. */
export class AgentAvatarService {
	constructor(private readonly deps: AgentAvatarServiceDeps = {}) {}

	private get file(): string {
		return this.deps.filePath ?? getAgentAvatarStorePath();
	}

	/**
	 * Every avatar kept here. Entries that are not acceptable (a hand-edited
	 * file) are left out.
	 *
	 * @returns Avatars by agent session
	 */
	async list(): Promise<AgentAvatarMap> {
		const raw = await safeReadJson<Record<string, unknown> | null>(this.file, null);
		const out: AgentAvatarMap = {};
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
		for (const [session, value] of Object.entries(raw)) {
			if (!AGENT_AVATAR_CONSTANTS.SESSION_PATTERN.test(session)) continue;
			try {
				out[session] = cleanAgentAvatar(value);
			} catch {
				/* not an avatar: left out */
			}
		}
		return out;
	}

	/**
	 * Set one agent's avatar, or take it away (back to the default).
	 *
	 * @param session - The agent's session
	 * @param avatar - `{ type, value }`, or null for the default
	 * @returns The avatar now kept, or null
	 * @throws AgentAvatarError when the session or the avatar is not acceptable
	 */
	async set(session: unknown, avatar: unknown): Promise<AgentAvatar | null> {
		if (typeof session !== 'string' || !AGENT_AVATAR_CONSTANTS.SESSION_PATTERN.test(session)) {
			throw new AgentAvatarError('session must be an agent session', 'invalid');
		}
		const next = avatar === null || avatar === undefined ? null : cleanAgentAvatar(avatar);
		if (next && this.deps.isKnownAgent && !(await this.deps.isKnownAgent(session))) {
			throw new AgentAvatarError(`No agent with session "${session}" on this machine`, 'unknown_agent', 404);
		}
		await modifyJsonFile<Record<string, unknown>, Record<string, unknown>>(this.file, {}, (data) => {
			const store = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
			if (!next) {
				delete store[session];
				return store;
			}
			if (!(session in store) && Object.keys(store).length >= AGENT_AVATAR_CONSTANTS.MAX_AGENTS) {
				throw new AgentAvatarError('This machine already keeps as many avatars as it can', 'full', 409);
			}
			store[session] = next;
			return store;
		});
		return next;
	}
}
