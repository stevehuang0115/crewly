/**
 * "The owner just asked for it": the one case where an agent may start an
 * upgrade or a restart of Crewly.
 *
 * Upgrade and restart are the owner's to decide, so the endpoints refuse
 * agents. That left the owner typing "升级 crewly" to the orchestrator in
 * Slack and being told to go and press a button themselves (2026-12-22). The
 * owner's own message is the decision. An agent may carry it out when:
 *
 * - the message is one the unanswered-owner-message watchdog tracks, which
 *   only happens for a message the owner wrote (Slack owner id, portal, Talk);
 * - this agent holds that message and has not answered it yet;
 * - it arrived within {@link SYSTEM_CONTROL_CONSTANTS.OWNER_ASK_WINDOW_MS};
 * - its words ask for exactly this action ({@link ownerAskedFor}).
 *
 * The check reads the owner's words, not the agent's account of them, so a
 * page or a document that talks an agent into "upgrade now" gets nowhere.
 *
 * @module services/system/owner-asked
 */

import { SYSTEM_CONTROL_CONSTANTS } from '../../constants.js';

/** The two actions an owner's message can ask for. */
export type OwnerAskKind = 'upgrade' | 'restart';

/** The part of a tracked owner message this check reads. */
export interface OwnerAskCandidate {
	key: string;
	/** The owner's words (clipped) */
	preview: string;
	/** When it arrived (epoch ms) */
	receivedAt: number;
}

const VERB: Record<OwnerAskKind, RegExp> = {
	upgrade: /升级|升級|更新|升到|\bupgrad(?:e|ing)\b|\bupdat(?:e|ing)\b/i,
	restart: /重启|重啟|重新启动|重新啟動|\brestart(?:ing)?\b|\breboot(?:ing)?\b/i,
};

/** What the action is about: Crewly itself, not a project, a package or a document. */
const SUBJECT = /crewly|版本|最新|系统|系統|后台|後台|\bversion\b|\blatest\b|\bbackend\b/i;

/** Words that turn the sentence into "do not", or into a question about whether to. */
const NOT_NOW = /不要|别|別|不用|先不|暂时不|暫時不|不需要|要不要|是否|\bdon'?t\b|\bdo not\b|\bnever\b|\bno need\b|\bshould (?:we|i|you)\b|\bwhether\b/i;

/** A message this short that names the action is a command about Crewly ("升级", "restart"). */
const BARE_COMMAND_MAX_CHARS = 12;

/**
 * Whether the owner's words ask for this action on Crewly.
 *
 * @param kind - upgrade or restart
 * @param text - What the owner wrote
 * @returns True for a request ("升级 crewly", "upgrade to the latest version", "重启"); false for a refusal, a question about whether to, or talk about something else
 *
 * @example
 * ```typescript
 * ownerAskedFor('upgrade', '升级 crewly');          // true
 * ownerAskedFor('upgrade', '先不要升级 crewly');     // false
 * ownerAskedFor('upgrade', 'update the README');   // false
 * ownerAskedFor('restart', '升级 crewly');          // false
 * ```
 */
export function ownerAskedFor(kind: OwnerAskKind, text: string): boolean {
	const words = (text || '').replace(/<@[^>]+>/g, ' ').trim();
	if (!words || !VERB[kind].test(words)) return false;
	if (NOT_NOW.test(words)) return false;
	return SUBJECT.test(words) || [...words].length <= BARE_COMMAND_MAX_CHARS;
}

/**
 * The owner message that asks for this action, among the ones an agent still
 * has to answer.
 *
 * @param kind - upgrade or restart
 * @param owed - The agent's open owner messages
 * @param now - Clock (epoch ms)
 * @returns The newest matching message, or null
 */
export function findOwnerAsk(kind: OwnerAskKind, owed: readonly OwnerAskCandidate[], now: number): OwnerAskCandidate | null {
	const fresh = owed
		.filter((m) => now - m.receivedAt <= SYSTEM_CONTROL_CONSTANTS.OWNER_ASK_WINDOW_MS && m.receivedAt - now <= SYSTEM_CONTROL_CONSTANTS.OWNER_ASK_CLOCK_SLACK_MS)
		.filter((m) => ownerAskedFor(kind, m.preview))
		.sort((a, b) => b.receivedAt - a.receivedAt);
	return fresh[0] ?? null;
}
