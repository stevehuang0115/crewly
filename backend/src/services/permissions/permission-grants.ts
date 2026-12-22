/**
 * "Always allow this": what the owner has allowed an agent to do without
 * being asked again.
 *
 * A grant is a narrow rule for one agent session:
 *
 * - `Bash`: the first two words of a simple command (`git push`). A later
 *   command is covered only when it is simple too and starts with the same
 *   two words. Compound commands, redirects, substitutions, wrappers
 *   (`sudo`, `bash -c`, `env`…) and commands whose second word is a flag
 *   (`rm -rf`) never get a rule: two words would not say what they do.
 * - file tools: the directory of the file. A later path is covered when it
 *   is inside that directory after `..` is resolved.
 * - MCP tools and every other tool: the exact tool name.
 *
 * Stored in `permission-grants.json` under the Crewly home, which the
 * control-plane guard write-protects from agents.
 *
 * @module services/permissions/permission-grants
 */

import * as path from 'path';
import { PERMISSION_ASK_CONSTANTS } from '../../constants.js';
import { atomicWriteJson, safeReadJson, withOperationLock } from '../../utils/file-io.utils.js';
import { FILE_WRITE_TOOLS } from './permission-wording.js';

/** One stored grant. */
export interface PermissionGrant {
	/** The tool the owner allowed */
	tool: string;
	/** The rule ({@link deriveGrantRule}) */
	rule: string;
	/** When (ISO) */
	grantedAt: string;
}

/** The grants file: grants per agent session. */
export type PermissionGrantsFile = Record<string, PermissionGrant[]>;

/** Tools whose rule is the directory of `file_path`. */
const DIRECTORY_RULE_TOOLS: readonly string[] = [...FILE_WRITE_TOOLS, 'Read'];

/** Anything that makes a command more than one plain program call. */
const NOT_SIMPLE = /[;&|`<>\n\r]|\$\(/;

/** First words that run whatever follows them: two words say nothing about the command. */
const WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
	'sudo', 'doas', 'su', 'env', 'bash', 'sh', 'zsh', 'fish', 'dash', 'ksh', 'eval', 'exec', 'command', 'builtin', 'source', '.',
	'xargs', 'nohup', 'time', 'timeout', 'nice', 'watch', 'ssh', 'node', 'deno', 'bun', 'python', 'python3', 'perl', 'ruby', 'php', 'osascript', 'find',
]);

/**
 * The first two words of a simple command.
 *
 * @param command - A Bash command
 * @returns The words joined by one space, or null when the command is not simple
 */
export function simpleCommandPrefix(command: unknown): string | null {
	if (typeof command !== 'string') return null;
	const trimmed = command.trim();
	if (!trimmed || NOT_SIMPLE.test(trimmed)) return null;
	const words = trimmed.split(/[ \t]+/);
	const [first, second] = words;
	// `FOO=1 cmd`, a wrapper, or a quoted / escaped program name.
	if (first.includes('=') || /["'\\$]/.test(first) || WRAPPER_COMMANDS.has(path.basename(first))) return null;
	if (second === undefined) return first;
	if (second.startsWith('-') || /["'\\$]/.test(second)) return null;
	return `${first} ${second}`;
}

/**
 * A directory as a normalised absolute path that ends with a separator.
 *
 * @param dir - Absolute directory
 * @returns e.g. `/home/me/notes/`
 */
function withTrailingSeparator(dir: string): string {
	const normal = path.normalize(dir);
	return normal.endsWith(path.sep) ? normal : `${normal}${path.sep}`;
}

/**
 * The rule "Always allow this" would store for a tool call.
 *
 * @param toolName - The tool
 * @param toolInput - Its reduced input
 * @returns The rule, or null when no safe rule exists (the option is then not offered)
 *
 * @example
 * ```typescript
 * deriveGrantRule('Bash', { command: 'git push origin main' }); // 'git push'
 * deriveGrantRule('Bash', { command: 'git push && rm -rf /' }); // null
 * deriveGrantRule('Write', { file_path: '/home/me/notes/a.md' }); // '/home/me/notes'
 * ```
 */
export function deriveGrantRule(toolName: string, toolInput: Record<string, unknown>): string | null {
	if (toolName === 'Bash') return simpleCommandPrefix(toolInput.command);
	if (DIRECTORY_RULE_TOOLS.includes(toolName)) {
		const filePath = toolInput.file_path;
		if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return null;
		const dir = path.dirname(path.normalize(filePath));
		// The filesystem root would cover everything.
		return dir === path.parse(dir).root ? null : dir;
	}
	return toolName || null;
}

/**
 * Whether a grant's tool stands for the tool of a later call. The tools that
 * write a file are one family; every other tool is only itself.
 *
 * @param grantTool - The tool the grant was given for
 * @param toolName - The tool asking now
 * @returns True when the grant can apply
 */
function sameToolFamily(grantTool: string, toolName: string): boolean {
	if (grantTool === toolName) return true;
	return FILE_WRITE_TOOLS.includes(grantTool) && FILE_WRITE_TOOLS.includes(toolName);
}

/**
 * Whether a grant covers a tool call.
 *
 * @param grant - A stored grant
 * @param toolName - The tool asking now
 * @param toolInput - Its reduced input
 * @returns True when the owner already allowed this
 */
export function grantCovers(grant: Pick<PermissionGrant, 'tool' | 'rule'>, toolName: string, toolInput: Record<string, unknown>): boolean {
	if (!grant.rule || !sameToolFamily(grant.tool, toolName)) return false;
	if (toolName === 'Bash') return simpleCommandPrefix(toolInput.command) === grant.rule;
	if (DIRECTORY_RULE_TOOLS.includes(toolName)) {
		const filePath = toolInput.file_path;
		if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !path.isAbsolute(grant.rule)) return false;
		return path.normalize(filePath).startsWith(withTrailingSeparator(grant.rule));
	}
	return grant.rule === toolName;
}

/** The grants file. */
export class PermissionGrantStore {
	/**
	 * @param filePath - Where the grants are kept
	 * @param now - Clock (tests)
	 */
	constructor(
		private readonly filePath: string,
		private readonly now: () => number = () => Date.now(),
	) {}

	/**
	 * The grants file under a Crewly home.
	 *
	 * @param crewlyHome - CREWLY_HOME
	 * @param now - Clock (tests)
	 * @returns The store
	 */
	static inHome(crewlyHome: string, now?: () => number): PermissionGrantStore {
		return new PermissionGrantStore(path.join(crewlyHome, PERMISSION_ASK_CONSTANTS.GRANTS_FILENAME), now);
	}

	/**
	 * The grants of one agent.
	 *
	 * @param agentSession - The agent
	 * @returns Its grants (empty when it has none, or the file is unreadable as grants)
	 */
	async list(agentSession: string): Promise<PermissionGrant[]> {
		const file = await safeReadJson<PermissionGrantsFile>(this.filePath, {});
		const own = file && typeof file === 'object' && !Array.isArray(file) ? file[agentSession] : undefined;
		if (!Array.isArray(own)) return [];
		return own.filter((g) => g && typeof g.tool === 'string' && typeof g.rule === 'string');
	}

	/**
	 * Whether the owner already allowed this agent this tool call.
	 *
	 * @param agentSession - The agent
	 * @param toolName - The tool
	 * @param toolInput - Its reduced input
	 * @returns True when a grant covers it
	 */
	async covers(agentSession: string, toolName: string, toolInput: Record<string, unknown>): Promise<boolean> {
		return (await this.list(agentSession)).some((g) => grantCovers(g, toolName, toolInput));
	}

	/**
	 * Store a grant for an agent (once per tool and rule).
	 *
	 * @param agentSession - The agent
	 * @param tool - The tool the owner allowed
	 * @param rule - From {@link deriveGrantRule}
	 * @returns The stored grant
	 */
	async add(agentSession: string, tool: string, rule: string): Promise<PermissionGrant> {
		return withOperationLock(this.filePath, async () => {
			const read = await safeReadJson<PermissionGrantsFile>(this.filePath, {});
			const file: PermissionGrantsFile = read && typeof read === 'object' && !Array.isArray(read) ? read : {};
			const own = Array.isArray(file[agentSession]) ? file[agentSession] : [];
			const existing = own.find((g) => g.tool === tool && g.rule === rule);
			if (existing) return existing;
			const grant: PermissionGrant = { tool, rule, grantedAt: new Date(this.now()).toISOString() };
			file[agentSession] = [...own, grant].slice(-PERMISSION_ASK_CONSTANTS.MAX_GRANTS_PER_AGENT);
			await atomicWriteJson(this.filePath, file);
			return grant;
		});
	}
}
