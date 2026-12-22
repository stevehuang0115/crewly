/**
 * Plain words for a tool call an agent wants the owner's OK for.
 *
 * The owner reads these on a decision card, so they say what will happen
 * ("push code"), not which tool does it. The detail line is the command or
 * the file path only: file contents and edit text never appear.
 *
 * @module services/permissions/permission-wording
 */

import { PERMISSION_ASK_CONSTANTS } from '../../constants.js';

/** What a tool call is, in the owner's words. */
export interface ToolCallWording {
	/** Completes "<Agent> wants to …" ("push code") */
	what: string;
	/** The command or file path, on one line; empty when there is nothing to show */
	detail: string;
}

/** Tools that write one file, named by `file_path`. */
export const FILE_WRITE_TOOLS: readonly string[] = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

/** Tools whose only owner-visible input is a file path. */
export const FILE_TOOLS: readonly string[] = [...FILE_WRITE_TOOLS, 'Read'];

/** Commands with a friendlier sentence than "run a command". First match wins. */
const KNOWN_COMMANDS: ReadonlyArray<{ pattern: RegExp; what: string }> = [
	{ pattern: /^sudo(\s|$)/, what: 'run a command as administrator' },
	{ pattern: /^git\s+push(\s|$)/, what: 'push code' },
	{ pattern: /^gh\s+pr\s+merge(\s|$)/, what: 'merge a pull request' },
	{ pattern: /^npm\s+publish(\s|$)/, what: 'publish a package' },
	{ pattern: /^rm\s+-[A-Za-z]*r[A-Za-z]*(\s|$)/i, what: 'delete files' },
];

/**
 * Put text on one line and cut it to a length.
 *
 * @param value - Anything from a tool input
 * @param max - Longest result, in characters
 * @returns One line of text ('' for a non-string)
 */
export function oneLine(value: unknown, max: number = PERMISSION_ASK_CONSTANTS.MAX_DETAIL_CHARS): string {
	if (typeof value !== 'string') return '';
	const flat = value.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Split an MCP tool name into its server and tool.
 *
 * @param toolName - e.g. `mcp__github__create_issue`
 * @returns The parts, or null for any other tool
 */
export function parseMcpToolName(toolName: string): { server: string; tool: string } | null {
	const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
	return match ? { server: match[1], tool: match[2] } : null;
}

/**
 * Say what a tool call does, for the owner.
 *
 * @param toolName - The tool the agent wants to use
 * @param toolInput - Its input (only `command` and `file_path` are read)
 * @returns A short sentence part and a one-line detail
 *
 * @example
 * ```typescript
 * describeToolCall('Bash', { command: 'git push origin main' });
 * // { what: 'push code', detail: 'git push origin main' }
 * describeToolCall('mcp__github__create_issue', {});
 * // { what: 'use the tool create_issue from github', detail: '' }
 * ```
 */
export function describeToolCall(toolName: string, toolInput: Record<string, unknown>): ToolCallWording {
	if (toolName === 'Bash') {
		const command = oneLine(toolInput.command);
		const known = KNOWN_COMMANDS.find((k) => k.pattern.test(command));
		return { what: known?.what ?? 'run a command', detail: command };
	}
	if (FILE_WRITE_TOOLS.includes(toolName)) {
		return { what: 'change a file', detail: oneLine(toolInput.file_path) };
	}
	if (toolName === 'Read') {
		return { what: 'read a file', detail: oneLine(toolInput.file_path) };
	}
	const mcp = parseMcpToolName(toolName);
	if (mcp) return { what: `use the tool ${mcp.tool} from ${mcp.server}`, detail: '' };
	return { what: `use ${toolName}`, detail: '' };
}

/**
 * The sentence a permission card asks.
 *
 * @param agentName - The agent's display name
 * @param wording - From {@link describeToolCall}
 * @returns "<Agent> wants to <what>: <detail>"
 */
export function permissionQuestion(agentName: string, wording: ToolCallWording): string {
	return wording.detail ? `${agentName} wants to ${wording.what}: ${wording.detail}` : `${agentName} wants to ${wording.what}.`;
}
