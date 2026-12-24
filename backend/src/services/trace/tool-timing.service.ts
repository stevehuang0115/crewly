/**
 * Tool timing: how long each agent spends in each tool.
 *
 * The status hook already reports PreToolUse and PostToolUse (and
 * PostToolUseFailure) with the tool-use id. This service pairs them in memory
 * and records one `tool.call` trace event per finished call: tool name, the
 * skill name when a Bash call runs a Crewly skill script, duration, failed or
 * not, and whether it repeats a failed identical call.
 *
 * PRIVACY: names and numbers only. The command text is read once, in memory,
 * to find the skill name (a strict `[a-z0-9_-]` token) and a one-way
 * fingerprint for retry detection; neither the command, any argument, path,
 * URL nor output is stored, logged or written to the trace.
 *
 * @module services/trace/tool-timing.service
 */

import { createHash } from 'crypto';
import { TOOL_TIMING_CONSTANTS as T } from '../../constants.js';
import { traceToolCall } from './trace-recorder.js';

/** What a PreToolUse tells us (the command is used here and then dropped). */
export interface ToolStart {
	session: string;
	toolUseId: string;
	toolName: string;
	/** Raw Bash command (or undefined for other tools); never stored */
	command?: string;
	/** Start time (ms) */
	at: number;
}

interface Open {
	toolName: string;
	skill?: string;
	fingerprint: string;
	at: number;
}

/** `…/skills/agent/<core/…>/<name>/execute.sh` or `$AGENT_SKILLS_PATH/core/<name>/execute.sh` */
const SKILL_SCRIPT_RE = /(?:skills\/agent|AGENT_SKILLS_PATH\}?)\/(?:[a-z0-9_-]+\/)?([a-z0-9][a-z0-9_-]*)\/execute\.sh/;

/**
 * The Crewly skill a Bash command runs, by name only.
 *
 * @param command - Raw command text (read, never kept)
 * @returns The skill name, or undefined when the command runs no skill script
 */
export function skillNameOf(command: string | undefined): string | undefined {
	if (!command) return undefined;
	const m = SKILL_SCRIPT_RE.exec(command);
	return m && T.SKILL_NAME_PATTERN.test(m[1]) ? m[1] : undefined;
}

/** One-way identity of a call, for retry detection; lives in memory only. */
function fingerprintOf(toolName: string, command: string | undefined): string {
	return createHash('sha256').update(`${toolName}\0${command ?? ''}`).digest('hex').slice(0, 16);
}

/** Pairs tool starts with their ends and records `tool.call`. */
export class ToolTimingService {
	private static instance: ToolTimingService | null = null;
	private readonly open = new Map<string, Open>();
	/** session -> fingerprint -> time of the last failed identical call */
	private readonly failed = new Map<string, Map<string, number>>();

	/** @returns The shared instance */
	static getInstance(): ToolTimingService {
		return (ToolTimingService.instance ??= new ToolTimingService());
	}

	/** Reset the shared instance (tests). */
	static resetInstance(): void {
		ToolTimingService.instance = null;
	}

	/**
	 * A tool call started.
	 *
	 * @param start - Session, tool-use id, tool name, command (Bash) and time
	 */
	onStart(start: ToolStart): void {
		this.sweep(start.at);
		if (this.open.size >= T.MAX_PENDING) {
			const oldest = this.open.keys().next().value;
			if (oldest !== undefined) this.open.delete(oldest);
		}
		this.open.set(`${start.session}|${start.toolUseId}`, {
			toolName: start.toolName,
			skill: start.toolName === 'Bash' ? skillNameOf(start.command) : undefined,
			fingerprint: fingerprintOf(start.toolName, start.command),
			at: start.at,
		});
	}

	/**
	 * How long an open call has been running.
	 *
	 * @param session - Agent session
	 * @param toolUseId - The call's id
	 * @param now - Clock (ms)
	 * @returns Milliseconds, or undefined when its start was not seen
	 */
	runningFor(session: string, toolUseId: string, now: number): number | undefined {
		const call = this.open.get(`${session}|${toolUseId}`);
		return call ? Math.max(0, now - call.at) : undefined;
	}

	/**
	 * A tool call ended.
	 *
	 * @param session - Agent session
	 * @param toolUseId - The call's id
	 * @param failed - True for PostToolUseFailure
	 * @param at - End time (ms)
	 * @returns True when a `tool.call` event was recorded
	 */
	onEnd(session: string, toolUseId: string, failed: boolean, at: number): boolean {
		const key = `${session}|${toolUseId}`;
		const call = this.open.get(key);
		if (!call) return false;
		this.open.delete(key);
		const durationMs = Math.max(0, at - call.at);
		const seen = this.failed.get(session) ?? new Map<string, number>();
		const previous = seen.get(call.fingerprint);
		const retry = previous !== undefined && call.at - previous <= T.RETRY_WINDOW_MS;
		if (failed) {
			seen.set(call.fingerprint, at);
			while (seen.size > T.MAX_FINGERPRINTS_PER_SESSION) seen.delete(seen.keys().next().value as string);
			this.failed.set(session, seen);
		} else if (previous !== undefined) {
			seen.delete(call.fingerprint);
		}
		return traceToolCall({ session, tool: call.toolName, ...(call.skill ? { skill: call.skill } : {}), durationMs, failed, retry });
	}

	/** Drop calls that never reported back. */
	private sweep(now: number): void {
		for (const [key, call] of this.open) {
			if (now - call.at > T.PENDING_TTL_MS) this.open.delete(key);
			else break; // insertion order is start order
		}
	}
}
