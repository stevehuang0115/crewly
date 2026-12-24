/**
 * A note for an agent whose shell command held its turn for a long time.
 *
 * A busy Claude Code agent is handed the owner's message between two tool
 * calls, so while one command runs in the foreground nothing reaches it. On
 * 2026-12-22 and 23 the longest waits of owner messages (8 to 19 minutes) sat
 * behind deploys, builds and a `sleep 240` run that way. The note says so once
 * and asks for `run_in_background` next time. A command already sent to the
 * background returns at once, so it never gets here.
 *
 * @module services/messaging/long-command-note
 */

import { LONG_COMMAND_NOTE_CONSTANTS as C } from '../../constants.js';

/** Note waiting for the agent's next tool boundary: session → seconds the command took */
const due = new Map<string, number>();
/** When each session was last given the note (epoch ms) */
const lastGiven = new Map<string, number>();

/**
 * A main-loop tool call ended (or failed, which is how a timed-out command ends).
 *
 * @param session - Agent session
 * @param toolName - Tool
 * @param durationMs - How long it ran; undefined when its start was not seen
 */
export function noteLongCommand(session: string, toolName: string | undefined, durationMs: number | undefined): void {
	if (toolName !== C.TOOL || durationMs === undefined || durationMs < C.MIN_MS) return;
	due.set(session, Math.round(durationMs / 1000));
}

/**
 * The note for this session, when one is due and none was given lately.
 *
 * @param session - Agent session
 * @param now - Clock
 * @returns The note, or null
 */
export function takeLongCommandNote(session: string, now: number = Date.now()): string | null {
	const seconds = due.get(session);
	if (seconds === undefined) return null;
	due.delete(session);
	const last = lastGiven.get(session);
	if (last !== undefined && now - last < C.REPEAT_AFTER_MS) return null;
	lastGiven.set(session, now);
	return `${C.TAG} That command held your turn for ${seconds} seconds, and no message from the owner could reach you while it ran. ${C.ADVICE}`;
}

/** Forget everything (tests). */
export function resetLongCommandNotes(): void {
	due.clear();
	lastGiven.clear();
}
