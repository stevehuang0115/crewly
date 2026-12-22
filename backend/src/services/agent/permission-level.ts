/**
 * Agent permission levels: how much an agent may do without asking its owner.
 *
 * - `full`: the runtime never asks (today's behaviour, and the default).
 * - `ask-risky`: routine work runs on its own; pushing, publishing, deploying,
 *   system-wide installs and edits outside the project ask first.
 * - `ask-all`: the runtime's own default — every command and edit asks.
 *
 * Crewly's own guards (control plane, credentials, destructive git) apply at
 * every level: they are deny rules and hooks, not permission prompts.
 *
 * Only Claude Code in a terminal honours the two asking levels for now. Every
 * other runtime (and Claude Code's stream-json transport) stays at `full`, and
 * `effectivePermissionLevel` says so rather than pretending.
 *
 * The level is resolved member → team → global default. The orchestrator is
 * always `full`: it has no owner-facing terminal work to approve and a stuck
 * orchestrator stops every team.
 *
 * @module services/agent/permission-level
 */

import { promises as fs } from 'fs';
import { PERMISSION_ASK_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';

/** The levels an owner can pick. */
export const PERMISSION_LEVELS = ['full', 'ask-risky', 'ask-all'] as const;

/** How much an agent may do without asking. */
export type AgentPermissionLevel = (typeof PERMISSION_LEVELS)[number];

/** The level used when nothing is set anywhere. */
export const DEFAULT_PERMISSION_LEVEL: AgentPermissionLevel = 'full';

/** The flag Crewly's default Claude Code launch command carries. */
const SKIP_FLAG = '--dangerously-skip-permissions';

/**
 * What runs without asking at `ask-risky`. File edits are not listed: the
 * launch uses `acceptEdits`, which accepts edits inside the project and asks
 * for any outside it.
 */
export const ASK_RISKY_ALLOW_RULES: readonly string[] = ['Bash', 'WebFetch', 'WebSearch'];

/**
 * What asks first at `ask-risky`. Claude Code checks `ask` rules before
 * `allow` rules and checks each part of a compound command, so
 * `echo hi && git push` asks too (checked on Claude Code 2.1.355).
 */
export const ASK_RISKY_ASK_RULES: readonly string[] = [
	// Code leaving the machine, or history being rewritten for others
	'Bash(git push)', 'Bash(git push *)',
	'Bash(gh pr merge *)', 'Bash(gh pr create *)', 'Bash(gh release *)', 'Bash(gh repo delete *)',
	// Publishing and deploying
	'Bash(npm publish)', 'Bash(npm publish *)', 'Bash(pnpm publish *)', 'Bash(yarn publish *)',
	'Bash(cargo publish *)', 'Bash(twine upload *)', 'Bash(docker push *)',
	'Bash(vercel *)', 'Bash(netlify deploy *)', 'Bash(fly deploy *)', 'Bash(firebase deploy *)',
	'Bash(gcloud * deploy *)', 'Bash(kubectl apply *)', 'Bash(kubectl delete *)',
	'Bash(terraform apply *)', 'Bash(terraform destroy *)', 'Bash(doctl *)',
	// System-wide changes
	'Bash(sudo *)', 'Bash(brew install *)', 'Bash(brew uninstall *)',
	'Bash(npm install -g *)', 'Bash(npm i -g *)', 'Bash(npm uninstall -g *)',
	'Bash(pip install --user *)', 'Bash(defaults write *)', 'Bash(launchctl *)', 'Bash(crontab *)',
	// Wide deletes
	'Bash(rm -rf *)', 'Bash(rm -fr *)', 'Bash(rm -r *)',
];

/**
 * Whether a value is one of the permission levels.
 *
 * @param value - Anything from a request body or a stored file
 * @returns True for `full`, `ask-risky` or `ask-all`
 */
export function isPermissionLevel(value: unknown): value is AgentPermissionLevel {
	return typeof value === 'string' && (PERMISSION_LEVELS as readonly string[]).includes(value);
}

/**
 * Pick the level that applies to an agent: its own, else its team's, else the
 * global default, else `full`. Unknown stored values are skipped.
 *
 * @param levels - The three places a level can be set
 * @returns The level that applies
 */
export function resolvePermissionLevel(levels: { member?: unknown; team?: unknown; global?: unknown }): AgentPermissionLevel {
	for (const candidate of [levels.member, levels.team, levels.global]) {
		if (isPermissionLevel(candidate)) return candidate;
	}
	return DEFAULT_PERMISSION_LEVEL;
}

/**
 * Whether a runtime can run at the asking levels.
 *
 * @param runtimeType - The agent's runtime
 * @returns True only for Claude Code
 */
export function runtimeSupportsAsking(runtimeType: string): boolean {
	return runtimeType === RUNTIME_TYPES.CLAUDE_CODE;
}

/**
 * The level an agent actually runs at: the chosen one where the runtime
 * supports it, `full` everywhere else.
 *
 * @param chosen - The resolved level
 * @param runtimeType - The agent's runtime
 * @returns The level in effect
 */
export function effectivePermissionLevel(chosen: AgentPermissionLevel, runtimeType: string): AgentPermissionLevel {
	return runtimeSupportsAsking(runtimeType) ? chosen : 'full';
}

/**
 * Swap the skip-permissions flag of a Claude Code launch command for the
 * permission mode of an asking level.
 *
 * Run this after everything that anchors on the skip flag (agent name, prompt
 * file, disallowed tools, guard settings), so those are all in place first.
 * A command without the flag is the owner's own and is left alone.
 *
 * @param cmd - Launch command line
 * @param level - The level in effect
 * @returns The command for that level
 */
export function applyClaudePermissionLevel(cmd: string, level: AgentPermissionLevel): string {
	if (level === 'full' || !cmd.includes(SKIP_FLAG)) return cmd;
	const mode = level === 'ask-risky' ? 'acceptEdits' : 'default';
	return cmd.replace(SKIP_FLAG, `--permission-mode ${mode}`);
}

/**
 * Add the `ask-risky` allow / ask rules to a generated Claude Code settings
 * file, keeping whatever is already there (the guards' deny rules and hooks).
 *
 * @param settingsPath - The per-session settings file
 * @returns Nothing; the file is rewritten
 * @throws If the file cannot be read, parsed or written
 */
export async function addAskRiskyRules(settingsPath: string): Promise<void> {
	const settings = JSON.parse(await fs.readFile(settingsPath, 'utf-8')) as { permissions?: { allow?: string[]; ask?: string[] } };
	const permissions = settings.permissions ?? {};
	permissions.allow = [...new Set([...(permissions.allow ?? []), ...ASK_RISKY_ALLOW_RULES])];
	permissions.ask = [...new Set([...(permissions.ask ?? []), ...ASK_RISKY_ASK_RULES])];
	settings.permissions = permissions;
	await fs.writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf-8');
}

/** One hook group of a Claude Code settings file. */
interface SettingsHookGroup {
	matcher?: string;
	hooks?: Array<{ type?: string; command?: string; timeout?: number }>;
}

/**
 * Register the permission-ask hook in a generated Claude Code settings file,
 * so a permission dialog (and the agent's own multiple-choice question) can
 * be answered from a decision card
 * (specs/2026-12-22-agent-permission-levels.md).
 *
 * Adds one group to `hooks.PermissionRequest` (every tool) and one to
 * `hooks.PreToolUse` (matcher `AskUserQuestion`). The groups already there
 * (the guards, the status hook) are kept, and a relaunch does not add the
 * hook twice.
 *
 * @param settingsPath - The per-session settings file
 * @param hookCommand - Shell command that runs `config/hooks/agent-permission/ask.sh`
 * @returns Nothing; the file is rewritten
 * @throws If the file cannot be read, parsed or written
 */
export async function addPermissionAskHooks(settingsPath: string, hookCommand: string): Promise<void> {
	const settings = JSON.parse(await fs.readFile(settingsPath, 'utf-8')) as { hooks?: Record<string, SettingsHookGroup[]> };
	const hooks = settings.hooks ?? {};
	const add = (event: string, matcher: string): void => {
		const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
		const present = groups.some((g) => g.hooks?.some((h) => h.command === hookCommand));
		if (!present) groups.push({ matcher, hooks: [{ type: 'command', command: hookCommand, timeout: PERMISSION_ASK_CONSTANTS.HOOK_TIMEOUT_SECONDS }] });
		hooks[event] = groups;
	};
	add('PermissionRequest', '');
	add('PreToolUse', PERMISSION_ASK_CONSTANTS.QUESTION_TOOL);
	settings.hooks = hooks;
	await fs.writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf-8');
}

/**
 * Turn Claude Code launch commands into the commands for a permission level.
 *
 * `ask-risky` needs its rules in the session's settings file. When that file
 * is not on the command (the guard is switched off, or the owner passes their
 * own `--settings`) the rules cannot be added, so the agent runs at `ask-all`:
 * asking more than was chosen, never less.
 *
 * At both asking levels the permission-ask hook is registered in that same
 * file when it is on the command. Without it (no file, no hook command, or
 * the file cannot be rewritten) the agent still asks — in its terminal only.
 *
 * @param commands - Launch commands, already carrying the guard's `--settings`
 * @param level - The level in effect
 * @param injectedSettingsPath - The guard's settings file, only when it is on the command
 * @param askHookCommand - Shell command of the permission-ask hook
 * @returns The commands, the level they really run at, and whether the
 *   owner can answer from a decision card (`askHook`)
 */
export async function applyPermissionLevelToClaudeCommands(
	commands: string[],
	level: AgentPermissionLevel,
	injectedSettingsPath?: string,
	askHookCommand?: string,
): Promise<{ commands: string[]; applied: AgentPermissionLevel; askHook: boolean }> {
	if (level === 'full' || !commands.some((cmd) => cmd.includes(SKIP_FLAG))) return { commands, applied: 'full', askHook: false };
	let applied: AgentPermissionLevel = level;
	if (level === 'ask-risky') {
		if (!injectedSettingsPath) {
			applied = 'ask-all';
		} else {
			try {
				await addAskRiskyRules(injectedSettingsPath);
			} catch {
				applied = 'ask-all';
			}
		}
	}
	let askHook = false;
	if (injectedSettingsPath && askHookCommand) {
		try {
			await addPermissionAskHooks(injectedSettingsPath, askHookCommand);
			askHook = true;
		} catch {
			askHook = false;
		}
	}
	return { commands: commands.map((cmd) => applyClaudePermissionLevel(cmd, applied)), applied, askHook };
}
