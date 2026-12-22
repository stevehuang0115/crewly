/**
 * CLI command: crewly connect
 *
 * Connects Crewly to the coding agent a person already uses (Claude Code,
 * Codex), so they can run a Crewly team from inside it without learning a
 * new tool:
 *
 * 1. Lists the agent tools on this machine and whether each is signed in.
 *    Crewly runs its agents on those sign-ins; nothing is signed in again.
 * 2. Adds the `crewly` MCP server to Claude Code and Codex.
 * 3. Installs the `/crewly` command for Claude Code.
 * 4. Starts the Crewly backend when it is not running.
 *
 * `crewly connect --undo` removes what steps 2 and 3 added.
 *
 * Usage:
 *   crewly connect [--undo] [--dry-run] [--no-start]
 *
 * @module commands/connect
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import chalk from 'chalk';
import { buildHarnessPath, resolveExecutable, runCommand } from '../../../backend/src/services/harness/harness-exec.utils.js';
import { HarnessStatusService } from '../../../backend/src/services/harness/harness-status.service.js';
import type { CommandResult, HarnessStatus } from '../../../backend/src/services/harness/harness.types.js';
import { ensureLocalBackend, type EnsureBackendOutcome } from '../../../backend/src/utils/ensure-local-backend.js';

/** Fixed values of `crewly connect`. */
export const CONNECT_CONSTANTS = {
	/** Name the MCP server is registered under */
	MCP_NAME: 'crewly',
	/** File name of the Claude Code command (`/crewly`) */
	COMMAND_FILE: 'crewly.md',
	/** Line that marks a command file as written by this command (only such a file is replaced or removed) */
	MARKER: '<!-- installed by `crewly connect`; `crewly connect --undo` removes it -->',
	/** One `claude mcp …` / `codex mcp …` call */
	TOOL_TIMEOUT_MS: 60_000,
	/** Exit code when no agent tool is signed in */
	EXIT_NEEDS_SIGN_IN: 2,
} as const;

/** Options of `crewly connect`. */
export interface ConnectOptions {
	/** Remove the MCP entries and the command file */
	undo?: boolean;
	/** Say what would change without changing it */
	dryRun?: boolean;
	/** `--no-start` sets this to false: leave the backend as it is */
	start?: boolean;
}

/** Seams of {@link connectCommand}; every one has a default. */
export interface ConnectDeps {
	listStatuses?: () => Promise<HarnessStatus[]>;
	/** Path of an executable, or null when it is not installed */
	resolve?: (command: string) => string | null;
	run?: (command: string, args: string[]) => Promise<CommandResult>;
	ensureBackend?: () => Promise<EnsureBackendOutcome>;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
}

/**
 * The text of the `/crewly` command for Claude Code.
 *
 * @returns Markdown with front matter, ending with the marker line
 */
export function crewlyCommandFile(): string {
	return `---
description: Run work on your Crewly team of agents (teams, tasks, messages, status)
argument-hint: [what you want the team to do]
---

Crewly runs a team of agents on this machine. You reach it through the MCP tools whose names start with \`crewly_\`. You are the control surface: the agents do the work, you hand it over, follow it and report back.

Request: $ARGUMENTS

How to work:

1. With no request, call \`crewly_get_teams\`, say in a few lines which teams and agents exist and what each is doing, and ask what to hand over.
2. To hand over work, pick the agent with \`crewly_get_teams\`. If no team fits, propose one (roles, and which tool each agent runs on) and create it with \`crewly_create_team\` after the person agrees.
3. Use \`crewly_assign_task\` for work that should be tracked to done. Use \`crewly_send_message\` (with \`to\`) for a question or an instruction to one agent.
4. To follow up, use \`crewly_get_status\` and \`crewly_get_agent_output\`. Report what the agent did or asked in plain words; do not paste raw terminal text.
5. For a job several agents should do together (plan, build, review), use a workflow: \`crewly_list_workflows\`, then \`crewly_run_workflow\`. Its first answer starts nothing: it shows the inputs the workflow asks for, the teams that can run it, and the team Crewly would make. Show that to the person, and only call it again with \`confirm: true\` (or a \`teamId\`) after they agree. Follow the run with \`crewly_get_run\`; stop it with \`crewly_stop_run\`.
6. Crewly cannot interrupt you, so you look: while work you handed over is running, check \`crewly_inbox\` from time to time. When you can run a background command, start \`crewly workflow wait\` (add the run id for one run); it ends when something new is waiting, and then you read \`crewly_inbox\`. Put each decision to the person with its options and pass their choice on with \`crewly_answer\`. Never answer a decision yourself.
7. Do not do the agents' work yourself unless the person asks you to.
8. If a tool says the Crewly backend is not reachable, ask the person to run \`crewly start\` in a terminal.

${CONNECT_CONSTANTS.MARKER}
`;
}

/**
 * How the MCP server is launched: the installed `crewly` when there is one,
 * otherwise through `npx` (the person ran `npx crewly connect`).
 *
 * @param resolve - Executable lookup
 * @returns Command and arguments
 *
 * @example
 * ```ts
 * mcpServerCommandLine(() => null); // ['npx', '-y', 'crewly', 'mcp-server']
 * ```
 */
export function mcpServerCommandLine(resolve: (command: string) => string | null): string[] {
	return resolve('crewly') ? ['crewly', 'mcp-server'] : ['npx', '-y', 'crewly', 'mcp-server'];
}

/**
 * One line describing a tool's state.
 *
 * @param status - Harness status
 * @returns e.g. `Claude Code: signed in`
 */
export function describeTool(status: HarnessStatus): string {
	if (!status.installed) return `${status.displayName}: not installed`;
	if (status.loginState === 'logged_in') return `${status.displayName}: signed in`;
	if (status.loginState === 'logged_out') return `${status.displayName}: installed, not signed in`;
	return `${status.displayName}: installed, sign-in not confirmed`;
}

/**
 * Where Claude Code keeps personal commands.
 *
 * @param homeDir - Home directory
 * @param env - Environment (`CLAUDE_CONFIG_DIR` moves the folder)
 * @returns Path of the `/crewly` command file
 */
export function claudeCommandPath(homeDir: string, env: NodeJS.ProcessEnv): string {
	const configDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, '.claude');
	return path.join(configDir, 'commands', CONNECT_CONSTANTS.COMMAND_FILE);
}

/**
 * Connect Crewly to the person's own coding agents (or undo it).
 *
 * @param options - Flags
 * @param deps - Seams (tests)
 * @returns Exit code: 0 done, 2 no agent tool is signed in, 1 something failed
 */
export async function connectCommand(options: ConnectOptions = {}, deps: ConnectDeps = {}): Promise<number> {
	const homeDir = deps.homeDir ?? os.homedir();
	const env = deps.env ?? process.env;
	const log = deps.log ?? ((line: string): void => console.log(line));
	const resolve = deps.resolve ?? ((command: string): string | null => resolveExecutable(command, buildHarnessPath(env.PATH, homeDir)));
	const run =
		deps.run ??
		((command: string, args: string[]): Promise<CommandResult> =>
			runCommand(command, args, { env: { ...env, PATH: buildHarnessPath(env.PATH, homeDir) }, timeoutMs: CONNECT_CONSTANTS.TOOL_TIMEOUT_MS, cwd: homeDir }));
	const dry = options.dryRun === true;
	const name = CONNECT_CONSTANTS.MCP_NAME;
	const claude = resolve('claude');
	const codex = resolve('codex');
	const commandFile = claudeCommandPath(homeDir, env);
	let failed = false;

	if (options.undo) {
		log(chalk.blue(dry ? 'What `crewly connect --undo` would remove:' : 'Removing the Crewly connection...'));
		for (const [label, binary, args] of [
			['Claude Code', claude, ['mcp', 'remove', '--scope', 'user', name]],
			['Codex', codex, ['mcp', 'remove', name]],
		] as Array<[string, string | null, string[]]>) {
			if (!binary) continue;
			if (dry) {
				log(`  ${label}: the "${name}" MCP server`);
				continue;
			}
			// `codex mcp remove` succeeds for a name it does not have, so ask first.
			const present = label === 'Codex' ? (await run(binary, ['mcp', 'get', name])).code === 0 : true;
			const result = present ? await run(binary, args) : null;
			log(`  ${label}: ${result?.code === 0 ? `removed the "${name}" MCP server` : `no "${name}" MCP server to remove`}`);
		}
		if (ownsCommandFile(commandFile)) {
			if (!dry) fs.rmSync(commandFile);
			log(`  Claude Code: ${dry ? 'the' : 'removed the'} /crewly command (${commandFile})`);
		} else if (fs.existsSync(commandFile)) {
			log(`  Claude Code: left ${commandFile} in place (it was not written by crewly connect)`);
		}
		log(chalk.gray('The Crewly backend was left as it is. `crewly stop` stops it.'));
		return 0;
	}

	// 1. Which agent tools can Crewly run agents on?
	log(chalk.blue('1. Agent tools on this machine'));
	const statuses = (await (deps.listStatuses ?? (() => new HarnessStatusService({}).listStatuses()))()).filter((status) => !status.retired);
	for (const status of statuses) log(`  ${describeTool(status)}`);
	const usable = statuses.filter((status) => status.installed && status.loginState === 'logged_in');
	if (usable.length === 0) {
		log('');
		log(chalk.yellow('No agent tool is signed in, so Crewly has nothing to run agents on.'));
		log('Sign in to one of them (for example `claude`, then /login; or `crewly login codex`) and run `crewly connect` again.');
		return CONNECT_CONSTANTS.EXIT_NEEDS_SIGN_IN;
	}
	log(chalk.gray(`  Crewly runs its agents on: ${usable.map((status) => status.displayName).join(', ')}. Your existing sign-ins are used as they are.`));

	// 2. The MCP server, in each tool that can be a control surface.
	log(chalk.blue('2. Crewly as an MCP server'));
	const serverCommand = mcpServerCommandLine(resolve);
	if (!claude && !codex) log('  Neither Claude Code nor Codex is installed, so there is nothing to add it to.');
	if (claude) {
		if (dry) {
			log(`  Claude Code: would run \`claude mcp add --scope user ${name} -- ${serverCommand.join(' ')}\``);
		} else {
			const result = await run(claude, ['mcp', 'add', '--scope', 'user', name, '--', ...serverCommand]);
			if (result.code === 0) log(`  Claude Code: added (${serverCommand.join(' ')})`);
			else if (/already exists/i.test(`${result.stdout}\n${result.stderr}`)) log('  Claude Code: already connected');
			else {
				failed = true;
				log(chalk.red(`  Claude Code: could not add it: ${firstLine(result)}`));
			}
		}
	}
	if (codex) {
		const existing = dry ? null : await run(codex, ['mcp', 'get', name]);
		if (dry) {
			log(`  Codex: would run \`codex mcp add ${name} -- ${serverCommand.join(' ')}\` unless it is already there`);
		} else if (existing?.code === 0) {
			log('  Codex: already connected');
		} else {
			const result = await run(codex, ['mcp', 'add', name, '--', ...serverCommand]);
			if (result.code === 0) log(`  Codex: added (${serverCommand.join(' ')})`);
			else {
				failed = true;
				log(chalk.red(`  Codex: could not add it: ${firstLine(result)}`));
			}
		}
	}

	// 3. The /crewly command.
	if (claude) {
		log(chalk.blue('3. The /crewly command for Claude Code'));
		if (fs.existsSync(commandFile) && !ownsCommandFile(commandFile)) {
			log(`  Left ${commandFile} as it is (it was not written by crewly connect).`);
		} else if (dry) {
			log(`  Would write ${commandFile}`);
		} else {
			fs.mkdirSync(path.dirname(commandFile), { recursive: true });
			fs.writeFileSync(commandFile, crewlyCommandFile());
			log(`  Wrote ${commandFile}`);
		}
	}

	// 4. The backend.
	log(chalk.blue(`${claude ? '4' : '3'}. The Crewly backend`));
	if (options.start === false) {
		log('  Not started (--no-start). The MCP server starts it the first time a tool needs it.');
	} else if (dry) {
		log('  Would start it if it is not running.');
	} else {
		try {
			const outcome = await (deps.ensureBackend ?? (() => ensureLocalBackend()))();
			log(outcome === 'running' ? '  Already running.' : '  Started. It keeps running in the background; `crewly stop` stops it.');
		} catch (error) {
			failed = true;
			log(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
		}
	}

	log('');
	if (failed) {
		log(chalk.yellow('Connected in part. Fix the lines in red above and run `crewly connect` again.'));
		return 1;
	}
	if (dry) {
		log(chalk.gray('Nothing was changed (--dry-run).'));
		return 0;
	}
	log(chalk.green('Crewly is connected.'));
	if (claude) log('Open a new Claude Code session and type `/crewly`, or say "use Crewly to ...".');
	if (codex) log('In Codex, the Crewly tools are available in a new session.');
	log(chalk.gray('`crewly connect --undo` removes the connection.'));
	return 0;
}

/**
 * Whether the command file exists and was written by this command.
 *
 * @param file - Path of the command file
 * @returns True when it carries the marker line
 */
function ownsCommandFile(file: string): boolean {
	try {
		return fs.readFileSync(file, 'utf8').includes(CONNECT_CONSTANTS.MARKER);
	} catch {
		return false;
	}
}

/**
 * The first line of what a failed command printed.
 *
 * @param result - Command result
 * @returns One line, or a note that it printed nothing
 */
function firstLine(result: CommandResult): string {
	const text = `${result.stderr}\n${result.stdout}`.trim().split('\n')[0]?.trim();
	return text || result.error || `exit code ${result.code ?? 'none'}`;
}
