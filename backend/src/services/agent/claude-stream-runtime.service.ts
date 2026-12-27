/**
 * Claude Code stream-json runtime (print mode, no terminal).
 *
 * Drives one persistent `claude -p --input-format stream-json --output-format
 * stream-json --verbose` child process per agent over newline-delimited JSON.
 * Used for Claude Code accounts that sign in with an API key: the API bills
 * print mode and interactive sessions apart, and a key whose credit covers
 * print mode only is refused in a terminal session ("Credit balance too low")
 * while it answers here (2026-12-19).
 *
 * Protocol (verified against Claude Code 2.1.353):
 * - Nothing is emitted before the first input; a failed `--resume` ends the
 *   process with a `result` whose `errors` say so.
 * - A turn is one line on stdin: `{"type":"user","message":{"role":"user","content":"…"}}`.
 * - Each turn emits `system`/`init` (`session_id`, `model`), then `assistant`
 *   messages (text and `tool_use` blocks), `user` messages (`tool_result`
 *   blocks) and one closing `result` (`is_error`, `result`, `usage`).
 * - An API failure is a `result` with `is_error: true` and the notice as its
 *   text ("Invalid API key · …", "Credit balance too low · …").
 *
 * There are no start-up menus in print mode (trust, bypass consent, session
 * copy), so nothing is read off a screen. Set
 * `CREWLY_CLAUDE_API_KEY_TRANSPORT=pty` to run these accounts in a terminal
 * session again.
 *
 * @module services/agent/claude-stream-runtime.service
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';
import * as os from 'os';
import { API_SECURITY_CONSTANTS, RUNTIME_TYPES, type RuntimeType } from '../../constants.js';
import { getAutorunGate } from '../autorun/autorun.wiring.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { buildHarnessPath, resolveExecutable } from '../harness/harness-exec.utils.js';
import { TokenUsageService } from '../monitoring/token-usage.service.js';
import { reportRuntimeOutput, reportRuntimeWorking } from '../runtime-fallback/effective-runtime.js';
import { detectUsageLimit } from '../runtime-fallback/usage-limit-rules.js';
import { updateAgentHeartbeat } from './agent-heartbeat.service.js';
import { getAgentProcessLedger, type AgentProcessLedger } from './agent-process-ledger.js';
import { InProcessLogBuffer } from './crewly-agent/in-process-log-buffer.js';
import type { InProcessRuntimeHandle } from './crewly-agent/in-process-runtime-registry.js';
import { CREWLY_AGENT_DEFAULTS, type AgentRunResult, type ToolCallRecord } from './crewly-agent/types.js';
import { PtyActivityTrackerService } from './pty-activity-tracker.service.js';

/** Env var that selects the transport of API-key Claude accounts (`stream-json` default, `pty` legacy). */
export const CLAUDE_API_KEY_TRANSPORT_ENV = 'CREWLY_CLAUDE_API_KEY_TRANSPORT';

/** Env var overriding the per-turn inactivity watchdog (ms). */
export const CLAUDE_STREAM_TURN_TIMEOUT_ENV = 'CREWLY_CLAUDE_STREAM_TURN_TIMEOUT_MS';

/** How long a new process is watched for an early exit (a failed `--resume`, a missing binary) before it counts as started (ms). */
const DEFAULT_STARTUP_SETTLE_MS = 3_000;

/** Inactivity timeout of a running turn, reset on every event (ms). */
const DEFAULT_TURN_INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;

/** Longest a single turn may run, whatever it streams (ms). */
const DEFAULT_TURN_MAX_DURATION_MS = 2 * 60 * 60 * 1000;

/** Tail of stderr / non-JSON output kept for error text. */
const RECENT_OUTPUT_MAX_CHARS = 8_000;

/** Restarts in a row without one finished turn before the runtime gives up. */
const MAX_RECYCLES_WITHOUT_A_TURN = 3;

/** Flags print mode always runs with. */
const BASE_ARGS: readonly string[] = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions'];

/**
 * Whether Claude Code accounts that sign in with an API key run over the
 * stream-json transport (default) rather than in a terminal session.
 *
 * @param env - Process environment (injectable for tests)
 * @returns False only when `CREWLY_CLAUDE_API_KEY_TRANSPORT` is `pty` / `tui`
 */
export function isClaudeStreamTransportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[CLAUDE_API_KEY_TRANSPORT_ENV]?.trim().toLowerCase();
	return raw !== 'pty' && raw !== 'tui';
}

/** Token usage of an assistant message or of a whole turn. */
export interface ClaudeStreamUsage {
	input_tokens?: number;
	output_tokens?: number;
	cache_creation_input_tokens?: number;
	cache_read_input_tokens?: number;
}

/** A content block of an `assistant` or `user` message. */
export interface ClaudeStreamBlock {
	type?: string;
	text?: string;
	id?: string;
	name?: string;
	input?: unknown;
	tool_use_id?: string;
	content?: unknown;
	is_error?: boolean;
}

/** One line of `claude --output-format stream-json`. */
export interface ClaudeStreamEvent {
	type: string;
	subtype?: string;
	session_id?: string;
	model?: string;
	message?: { content?: ClaudeStreamBlock[] | string; usage?: ClaudeStreamUsage; model?: string };
	/** Set on an `assistant` message that is an API failure notice (`authentication_failed`, …) */
	error?: string | null;
	is_error?: boolean;
	result?: string;
	errors?: string[];
	usage?: ClaudeStreamUsage;
	num_turns?: number;
	api_error_status?: number | null;
	stop_reason?: string | null;
}

/**
 * Parse one stdout line.
 *
 * @param line - Raw line
 * @returns The event, or null for a blank line or anything that is not an event object
 */
export function parseClaudeStreamLine(line: string): ClaudeStreamEvent | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith('{')) return null;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { type?: unknown }).type === 'string') {
			return parsed as ClaudeStreamEvent;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Serialize one user turn for `claude --input-format stream-json`.
 *
 * @param content - Message text
 * @returns One NDJSON line, newline included
 */
export function formatClaudeUserInput(content: string): string {
	return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

/**
 * Whether an error says the conversation to resume is not there.
 *
 * @param text - Error text
 * @returns True when a fresh conversation should be started instead
 */
export function isClaudeResumeError(text: string): boolean {
	return /no conversation found|session id .* (?:is already in use|not found)|could not (?:find|resume) (?:the )?(?:conversation|session)/i.test(text);
}

/**
 * Split a flag list as a shell would (the terminal path joins it into a
 * command line, so a value may arrive quoted or as one "--flag value" item).
 *
 * @param flags - Flags as given to the terminal launch
 * @returns One argv item per word, quotes removed
 */
export function splitClaudeFlags(flags: readonly string[] | undefined): string[] {
	const out: string[] = [];
	for (const flag of flags ?? []) {
		const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
		let match: RegExpExecArray | null;
		while ((match = re.exec(flag)) !== null) {
			out.push(match[1] !== undefined ? match[1].replace(/\\(["\\$`])/g, '$1') : (match[2] ?? match[3]));
		}
	}
	return out;
}

/**
 * Take the conversation flags (`--resume`, `--session-id`) out of a flag list.
 *
 * @param flags - Flags from the session plan and the member's settings
 * @returns The conversation to resume or the id to start under, and the other flags
 */
export function extractClaudeSessionFlags(flags: readonly string[] | undefined): { resumeSessionId?: string; presetSessionId?: string; otherFlags: string[] } {
	const words = splitClaudeFlags(flags);
	const otherFlags: string[] = [];
	let resumeSessionId: string | undefined;
	let presetSessionId: string | undefined;
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		if ((word === '--resume' || word === '-r') && i + 1 < words.length) resumeSessionId = words[++i];
		else if (word.startsWith('--resume=')) resumeSessionId = word.slice('--resume='.length);
		else if (word === '--session-id' && i + 1 < words.length) presetSessionId = words[++i];
		else if (word.startsWith('--session-id=')) presetSessionId = word.slice('--session-id='.length);
		else otherFlags.push(word);
	}
	return { ...(resumeSessionId ? { resumeSessionId } : {}), ...(presetSessionId ? { presetSessionId } : {}), otherFlags };
}

/**
 * Build the argv of a print-mode Claude Code process.
 *
 * @param options - Conversation, agent definition, tool limits, guard settings and the member's flags
 * @returns argv (without the binary)
 */
export function buildClaudeStreamArgs(options: {
	resumeSessionId?: string;
	presetSessionId?: string;
	agentName?: string;
	disallowedTools?: readonly string[];
	settingsPath?: string;
	extraFlags?: readonly string[];
}): string[] {
	const args = [...BASE_ARGS];
	if (options.resumeSessionId) args.push('--resume', options.resumeSessionId);
	else if (options.presetSessionId) args.push('--session-id', options.presetSessionId);
	const extra = [...(options.extraFlags ?? [])];
	// Flags print mode already has, or that only mean something in a terminal.
	const dropped = new Set(['-p', '--print', '--dangerously-skip-permissions', '--verbose']);
	const valueDropped = new Set(['--input-format', '--output-format']);
	for (let i = 0; i < extra.length; i++) {
		const word = extra[i];
		if (dropped.has(word)) continue;
		if (valueDropped.has(word)) {
			i++;
			continue;
		}
		args.push(word);
	}
	if (options.agentName && !args.includes('--agent')) args.push('--agent', options.agentName);
	if (options.disallowedTools?.length && !args.includes('--disallowedTools')) args.push('--disallowedTools', options.disallowedTools.join(','));
	if (options.settingsPath && !args.includes('--settings')) args.push('--settings', options.settingsPath);
	return args;
}

/** Launch options for {@link ClaudeStreamRuntimeService.initializeStream}. */
export interface ClaudeStreamLaunchConfig {
	/** Crewly session name */
	sessionName: string;
	/** Agent role */
	role: string;
	/** Working directory */
	projectPath: string;
	/** Team member id, for heartbeats */
	memberId?: string;
	/** Conversation to resume (`--resume`) */
	resumeSessionId?: string;
	/** Id a fresh conversation starts under (`--session-id`) */
	presetSessionId?: string;
	/** Agent definition to load (`--agent`) */
	agentName?: string;
	/** Tools removed from the session (`--disallowedTools`) */
	disallowedTools?: string[];
	/** Guard settings file (`--settings`) */
	settingsPath?: string;
	/** The member's other flags (model, effort, MCP config …), one argv item per word */
	extraFlags?: string[];
	/** Environment merged over the backend's (identity, the account's config folder and API key) */
	env?: Record<string, string>;
	/** Called when Claude Code reports the conversation id */
	onConversationId?: (conversationId: string) => void;
	/** Called after a crashed process was restarted and is ready again */
	onRecycled?: (sessionName: string) => void;
}

/** Injectable dependencies (tests). */
export interface ClaudeStreamRuntimeDeps {
	/** Where started processes are written down (CREW-2018); off by default with a custom spawnFn */
	processLedger?: AgentProcessLedger | null;
	spawnFn?: typeof spawn;
	/** Binary name or path (default `claude`) */
	binary?: string;
	startupSettleMs?: number;
	turnInactivityTimeoutMs?: number;
	turnMaxDurationMs?: number;
	logBuffer?: InProcessLogBuffer;
	/** New conversation id (default `randomUUID`) */
	newId?: () => string;
	/** Checks the project's auto-run commands before a restart (default: the autorun gate) */
	assertAutorunApproved?: (sessionName: string, projectPath: string) => Promise<void>;
}

/** A turn waiting for its `result`. */
interface PendingTurn {
	message: string;
	dispatched: boolean;
	resolve: (result: AgentRunResult) => void;
	reject: (error: Error) => void;
	inactivityTimer: ReturnType<typeof setTimeout> | null;
	maxTimer: ReturnType<typeof setTimeout> | null;
	steps: number;
	toolCalls: ToolCallRecord[];
	texts: string[];
	/** Text of an API failure notice seen in this turn */
	apiError: string | null;
	/** `tool_use` blocks waiting for their `tool_result` */
	inFlightTools: Map<string, { toolName: string; args: Record<string, unknown> }>;
}

/**
 * The text of a tool result block.
 *
 * @param content - `tool_result.content` (a string or content blocks)
 * @returns What the tool returned
 */
function toolResultValue(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	const texts = content.filter((b): b is { type: string; text: string } => !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string');
	return texts.length === content.length ? texts.map((b) => b.text).join('\n') : content;
}

/**
 * One persistent print-mode Claude Code process for one agent.
 */
export class ClaudeStreamRuntimeService implements InProcessRuntimeHandle {
	readonly runtimeType: RuntimeType = RUNTIME_TYPES.CLAUDE_CODE;

	private readonly logger: ComponentLogger;
	private readonly spawnFn: typeof spawn;
	private readonly processLedger: AgentProcessLedger | null;
	private readonly binary: string;
	private readonly startupSettleMs: number;
	private readonly turnInactivityTimeoutMs: number;
	private readonly turnMaxDurationMs: number;
	private readonly logBuffer: InProcessLogBuffer;
	private readonly newId: () => string;
	private readonly assertAutorunApproved: (sessionName: string, projectPath: string) => Promise<void>;

	private initialized = false;
	private ready = false;
	private recycling = false;
	private shuttingDown = false;
	private child: ChildProcessWithoutNullStreams | null = null;
	private stdoutBuffer = '';
	private recentOutput = '';
	/** Errors of a `result` emitted before any turn (a failed `--resume`) */
	private startupError: string | null = null;
	private currentSessionName: string | null = null;
	private currentMemberId: string | undefined;
	private currentModel = 'claude-code-default';
	private conversationId: string | null = null;
	/** Whether the current conversation holds at least one turn (only then can it be resumed) */
	private conversationHasTurns = false;
	private recyclesWithoutATurn = 0;
	private storedConfig: ClaudeStreamLaunchConfig | null = null;
	private onEarlyExit: ((error: Error) => void) | null = null;
	private readonly pendingTurns: PendingTurn[] = [];
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private signalForwarder: ((signal: NodeJS.Signals) => void) | null = null;

	constructor(
		private readonly projectRoot: string,
		deps: ClaudeStreamRuntimeDeps = {},
	) {
		this.logger = LoggerService.getInstance().createComponentLogger('ClaudeStreamRuntimeService');
		this.spawnFn = deps.spawnFn ?? spawn;
		this.processLedger = deps.processLedger !== undefined ? deps.processLedger : deps.spawnFn ? null : getAgentProcessLedger();
		this.binary = deps.binary ?? 'claude';
		this.startupSettleMs = deps.startupSettleMs ?? DEFAULT_STARTUP_SETTLE_MS;
		const envTimeout = Number(process.env[CLAUDE_STREAM_TURN_TIMEOUT_ENV]);
		this.turnInactivityTimeoutMs = deps.turnInactivityTimeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TURN_INACTIVITY_TIMEOUT_MS);
		this.turnMaxDurationMs = deps.turnMaxDurationMs ?? Math.max(DEFAULT_TURN_MAX_DURATION_MS, this.turnInactivityTimeoutMs);
		this.logBuffer = deps.logBuffer ?? InProcessLogBuffer.getInstance();
		this.newId = deps.newId ?? randomUUID;
		this.assertAutorunApproved = deps.assertAutorunApproved ?? ((sessionName, projectPath) => getAutorunGate().assertApproved(sessionName, projectPath));
	}

	/** PID of the running child process, if any. */
	get childPid(): number | undefined {
		return this.child && !this.child.killed ? this.child.pid : undefined;
	}

	/** The conversation id Claude Code reported, if known. */
	getConversationId(): string | null {
		return this.conversationId;
	}

	/** Whether the process is up and takes turns. */
	isReady(): boolean {
		return this.initialized && this.ready && this.child !== null && !this.child.killed;
	}

	/** Whether a turn is running or queued. */
	isBusy(): boolean {
		return this.pendingTurns.length > 0;
	}

	/**
	 * Start the process and the heartbeat. A conversation that cannot be
	 * resumed starts fresh instead.
	 *
	 * @param config - Launch configuration
	 */
	async initializeStream(config: ClaudeStreamLaunchConfig): Promise<void> {
		this.shuttingDown = false;
		this.currentSessionName = config.sessionName;
		this.currentMemberId = config.memberId;
		this.conversationId = config.resumeSessionId ?? config.presetSessionId ?? null;
		this.conversationHasTurns = Boolean(config.resumeSessionId);
		this.recyclesWithoutATurn = 0;
		this.storedConfig = { ...config };

		this.logBuffer.registerSession(config.sessionName);
		await this.spawnWithFallbacks(this.storedConfig);

		this.initialized = true;
		this.ready = true;
		this.logBuffer.append(config.sessionName, 'info', `Claude Code initialized [stream-json]${this.conversationId ? ` (conversation ${this.conversationId})` : ''}`);
		this.startHeartbeat(config.sessionName);
	}

	/**
	 * Send one message as a turn and resolve with its result. Turns run one
	 * at a time, in the order they were sent.
	 *
	 * @param message - Message text
	 * @param _metadata - Unused
	 * @returns The turn's text, tool calls and token usage
	 */
	async handleMessage(message: string, _metadata?: Record<string, string>): Promise<AgentRunResult> {
		const session = this.currentSessionName;
		if (!this.isReady() || !this.child || !session) {
			throw new Error('Claude Code stream-json runtime is not initialized');
		}
		this.logBuffer.append(session, 'info', `← Message received (${message.length} chars): ${message.substring(0, 150)}`);

		return await new Promise<AgentRunResult>((resolve, reject) => {
			const turn: PendingTurn = {
				message,
				dispatched: false,
				resolve: (result) => {
					this.clearTurnTimers(turn);
					this.logBuffer.append(session, 'info', `→ Response (${result.steps} steps, ${result.toolCalls.length} tools): ${result.text ? result.text.substring(0, 150) : '(no text)'}`);
					this.logBuffer.append(session, 'debug', `  Tokens: ${result.usage.input}in/${result.usage.output}out, ${result.usage.cachedInput} cached`);
					try {
						this.recordTokenUsage(session, result);
					} catch (err) {
						this.logBuffer.append(session, 'warn', `Token usage not recorded: ${(err as Error).message}`);
					}
					resolve(result);
				},
				reject: (error) => {
					this.clearTurnTimers(turn);
					this.logBuffer.append(session, 'error', `Claude Code error: ${error.message}`);
					// Out of credit or usage on this account: the fallback moves the agent on.
					reportRuntimeOutput(session, RUNTIME_TYPES.CLAUDE_CODE, error.message, 'error');
					try {
						const limit = detectUsageLimit(error.message, RUNTIME_TYPES.CLAUDE_CODE);
						if (limit) (error as Error & { usageLimitKind?: string }).usageLimitKind = limit.kind;
					} catch {
						// classification is best effort
					}
					reject(error);
				},
				inactivityTimer: null,
				maxTimer: null,
				steps: 0,
				toolCalls: [],
				texts: [],
				apiError: null,
				inFlightTools: new Map(),
			};
			this.pendingTurns.push(turn);
			this.dispatchNextTurn();
		});
	}

	/**
	 * The server is about to end this process: its exit must not start a new one (CREW-2018).
	 */
	prepareForServerExit(): void {
		this.shuttingDown = true;
	}

	/** Stop the process and release everything. */
	shutdown(): void {
		this.shuttingDown = true;
		this.initialized = false;
		this.ready = false;
		this.stopHeartbeat();
		this.detachSignalForwarders();
		if (this.currentSessionName) this.logBuffer.append(this.currentSessionName, 'info', 'Claude Code [stream-json] shutting down');

		const child = this.child;
		this.child = null;
		if (child && !child.killed) {
			try {
				child.stdin.end();
			} catch {
				// broken pipe
			}
			setTimeout(() => {
				if (child.exitCode === null && !child.killed) {
					try {
						child.kill('SIGTERM');
					} catch {
						// gone
					}
				}
				setTimeout(() => {
					if (child.exitCode === null) {
						try {
							child.kill('SIGKILL');
						} catch {
							// gone
						}
					}
				}, 2000).unref();
			}, 500).unref();
		}
		if (this.currentSessionName) this.logBuffer.removeSession(this.currentSessionName);
		this.stdoutBuffer = '';
		this.onEarlyExit = null;
		this.rejectAllPendingTurns(new Error('Claude Code runtime shut down'));
		this.currentSessionName = null;
		this.storedConfig = null;
	}

	// ------------------------------------------------------------------ process

	/** Start the process; a conversation that cannot be resumed starts fresh. */
	private async spawnWithFallbacks(config: ClaudeStreamLaunchConfig): Promise<void> {
		let active = { ...config };
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				await this.spawnProcess(active);
				this.storedConfig = active;
				return;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (active.resumeSessionId && isClaudeResumeError(msg)) {
					this.logger.warn('Claude Code could not resume the conversation; starting a fresh one', {
						sessionName: active.sessionName,
						resumeSessionId: active.resumeSessionId,
						error: msg.slice(0, 300),
					});
					const fresh = this.newId();
					this.conversationId = fresh;
					this.conversationHasTurns = false;
					active = { ...active, resumeSessionId: undefined, presetSessionId: fresh };
					continue;
				}
				throw err;
			}
		}
	}

	/** Environment of the child: the backend's, the session's on top, without the owner's API token. */
	private buildChildEnv(config: ClaudeStreamLaunchConfig): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = { ...process.env, ...(config.env ?? {}) };
		const nextPath = buildHarnessPath(env.PATH ?? env.Path, os.homedir(), { localAppData: env.LOCALAPPDATA ?? env.LocalAppData });
		env.PATH = nextPath;
		if (process.platform === 'win32' && 'Path' in env) env.Path = nextPath;
		delete env[API_SECURITY_CONSTANTS.ENV.API_TOKEN];
		for (const key of API_SECURITY_CONSTANTS.AGENT_ENV_DENYLIST) delete env[key];
		// A backend started from inside a Claude Code session must not make this one its child.
		for (const key of Object.keys(env)) {
			if (key === 'CLAUDECODE' || (key.startsWith('CLAUDE_CODE_') && !(key in (config.env ?? {})) && key !== 'CLAUDE_CODE_OAUTH_TOKEN')) delete env[key];
		}
		return env;
	}

	/** Start one process and watch it for an early exit. */
	private async spawnProcess(config: ClaudeStreamLaunchConfig): Promise<void> {
		const args = buildClaudeStreamArgs({
			resumeSessionId: config.resumeSessionId,
			presetSessionId: config.presetSessionId,
			agentName: config.agentName,
			disallowedTools: config.disallowedTools,
			settingsPath: config.settingsPath,
			extraFlags: config.extraFlags,
		});
		const env = this.buildChildEnv(config);
		this.stdoutBuffer = '';
		this.recentOutput = '';
		this.startupError = null;

		const binary = process.platform === 'win32' ? (resolveExecutable(this.binary, env.PATH ?? env.Path) ?? this.binary) : this.binary;
		const spawned = this.spawnFn(binary, args, {
			cwd: config.projectPath || this.projectRoot,
			env,
			stdio: ['pipe', 'pipe', 'pipe'],
			shell: false,
			windowsHide: true,
		});
		this.child = spawned;
		void this.processLedger?.record(spawned.pid, config.sessionName);
		spawned.on('exit', () => void this.processLedger?.forget(spawned.pid));
		spawned.stdout.setEncoding('utf8');
		spawned.stderr.setEncoding('utf8');
		spawned.stdout.on('data', (chunk: string) => this.handleStdout(spawned, chunk));
		spawned.stderr.on('data', (chunk: string) => this.handleStderr(spawned, chunk));
		spawned.on('exit', (code, signal) => this.handleExit(spawned, code, signal));
		spawned.on('error', (error) => this.handleProcessError(spawned, error));
		// A write to a process that just died must not take the backend down.
		spawned.stdin.on('error', () => undefined);
		this.attachSignalForwarders();

		// Nothing is emitted until the first turn, so "started" means: still running after a moment.
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.onEarlyExit = null;
				resolve();
			}, this.startupSettleMs);
			this.onEarlyExit = (error) => {
				clearTimeout(timer);
				this.onEarlyExit = null;
				reject(error);
			};
		});
	}

	private handleStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
		if (this.child !== child) return;
		this.stdoutBuffer += chunk;
		const lines = this.stdoutBuffer.split('\n');
		this.stdoutBuffer = lines.pop() ?? '';
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const event = parseClaudeStreamLine(trimmed);
			if (event) {
				this.handleStreamEvent(event);
			} else {
				this.recentOutput = `${this.recentOutput}\n${trimmed}`.slice(-RECENT_OUTPUT_MAX_CHARS);
				if (this.currentSessionName) this.logBuffer.append(this.currentSessionName, 'debug', `[raw] ${trimmed}`);
			}
		}
	}

	private handleStderr(child: ChildProcessWithoutNullStreams, chunk: string): void {
		if (this.child !== child) return;
		this.recentOutput = (this.recentOutput + chunk).slice(-RECENT_OUTPUT_MAX_CHARS);
		if (!this.currentSessionName) return;
		for (const line of chunk.split('\n')) {
			if (line.trim()) this.logBuffer.append(this.currentSessionName, 'warn', `[stderr] ${line.trim()}`);
		}
	}

	private handleExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
		if (this.child !== child) return;
		this.child = null;
		this.ready = false;
		this.detachSignalForwarders();

		const detail = (this.startupError ?? this.recentOutput).trim();
		const exitMsg = `Claude Code process exited (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})${detail ? `: ${detail.slice(0, 300)}` : ''}`;
		if (this.onEarlyExit) {
			this.onEarlyExit(new Error(detail || exitMsg));
			return;
		}
		if (this.currentSessionName) this.logBuffer.append(this.currentSessionName, 'warn', exitMsg);
		this.rejectAllPendingTurns(new Error(exitMsg));

		if (this.initialized && !this.shuttingDown && this.storedConfig && !this.recycling) {
			if (isClaudeResumeError(detail)) this.conversationHasTurns = false;
			this.logger.warn('Claude Code stream-json process exited unexpectedly — restarting it', {
				sessionName: this.currentSessionName,
				code,
				signal,
				conversationId: this.conversationId,
			});
			void this.recycleChild();
		} else {
			this.initialized = false;
			this.stopHeartbeat();
		}
	}

	private handleProcessError(child: ChildProcessWithoutNullStreams, error: Error): void {
		if (this.child !== child) return;
		this.ready = false;
		if (this.onEarlyExit) {
			this.child = null;
			this.onEarlyExit(error);
			return;
		}
		if (this.currentSessionName) this.logBuffer.append(this.currentSessionName, 'error', `Process error: ${error.message}`);
		this.rejectAllPendingTurns(error);
	}

	/** Restart a crashed or wedged process on the same conversation. */
	private async recycleChild(): Promise<void> {
		if (this.recycling || this.shuttingDown) return;
		const config = this.storedConfig;
		const session = this.currentSessionName;
		if (!config || !session) return;

		this.recycling = true;
		let recycled = false;
		try {
			const doomed = this.child;
			this.child = null;
			this.ready = false;
			this.stdoutBuffer = '';
			if (doomed && doomed.exitCode === null) {
				try {
					doomed.kill('SIGKILL');
				} catch {
					// gone
				}
			}
			if (++this.recyclesWithoutATurn > MAX_RECYCLES_WITHOUT_A_TURN) {
				throw new Error(`restarted ${MAX_RECYCLES_WITHOUT_A_TURN} times without finishing a turn`);
			}
			// A conversation with no turn yet has no file to resume: it starts over under a new id.
			const next: ClaudeStreamLaunchConfig =
				this.conversationHasTurns && this.conversationId
					? { ...config, resumeSessionId: this.conversationId, presetSessionId: undefined }
					: { ...config, resumeSessionId: undefined, presetSessionId: this.newId() };
			if (!next.resumeSessionId) this.conversationId = next.presetSessionId ?? null;
			// A restart is a launch: the project's auto-run commands may have changed.
			await this.assertAutorunApproved(session, next.projectPath || this.projectRoot);
			await this.spawnWithFallbacks(next);
			this.initialized = true;
			this.ready = true;
			recycled = true;
			this.logBuffer.append(session, 'info', 'Claude Code [stream-json] restarted and ready');
			this.logger.info('Claude Code stream-json runtime restarted', { sessionName: session, conversationId: this.conversationId });
			this.startHeartbeat(session);
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			this.initialized = false;
			this.stopHeartbeat();
			this.logBuffer.append(session, 'error', `Claude Code restart failed: ${errMsg}`);
			this.logger.error('Claude Code stream-json restart failed', { sessionName: session, error: errMsg });
		} finally {
			this.recycling = false;
			if (recycled && !this.shuttingDown && config.onRecycled) {
				try {
					config.onRecycled(session);
				} catch (cbErr) {
					this.logger.warn('Claude Code onRecycled callback failed', { sessionName: session, error: cbErr instanceof Error ? cbErr.message : String(cbErr) });
				}
			}
		}
	}

	// -------------------------------------------------------------------- turns

	/** Write the head turn to stdin when none is running. */
	private dispatchNextTurn(): void {
		while (this.pendingTurns.length > 0) {
			const head = this.pendingTurns[0];
			if (head.dispatched) return;
			head.dispatched = true;
			this.armInactivityTimer(head);
			head.maxTimer = setTimeout(() => this.failWedgedTurn(head, `Claude Code turn exceeded ${this.turnMaxDurationMs}ms — restarting the process.`), this.turnMaxDurationMs);
			try {
				if (!this.child?.stdin.writable) throw new Error('Claude Code stdin is not writable');
				this.child.stdin.write(formatClaudeUserInput(head.message));
				return;
			} catch (writeErr) {
				this.pendingTurns.shift();
				head.reject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
			}
		}
	}

	private armInactivityTimer(turn: PendingTurn): void {
		if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
		turn.inactivityTimer = setTimeout(
			() => this.failWedgedTurn(turn, `Claude Code turn had no activity for ${this.turnInactivityTimeoutMs}ms — restarting the process.`),
			this.turnInactivityTimeoutMs,
		);
	}

	/** A turn that stopped making progress: fail it and the queue, restart the process. */
	private failWedgedTurn(turn: PendingTurn, reason: string): void {
		const idx = this.pendingTurns.indexOf(turn);
		if (idx >= 0) this.pendingTurns.splice(idx, 1);
		this.logger.error('Claude Code stream-json turn timed out — restarting the process', { sessionName: this.currentSessionName, reason, conversationId: this.conversationId });
		this.rejectAllPendingTurns(new Error(reason));
		void this.recycleChild();
		turn.reject(new Error(reason));
	}

	private clearTurnTimers(turn: PendingTurn): void {
		if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
		if (turn.maxTimer) clearTimeout(turn.maxTimer);
		turn.inactivityTimer = null;
		turn.maxTimer = null;
	}

	private rejectAllPendingTurns(error: Error): void {
		for (const turn of this.pendingTurns.splice(0, this.pendingTurns.length)) {
			try {
				turn.reject(error);
			} catch {
				// one caller never blocks teardown
			}
		}
	}

	private handleStreamEvent(event: ClaudeStreamEvent): void {
		const session = this.currentSessionName;
		if (event.session_id && event.session_id !== this.conversationId) {
			this.conversationId = event.session_id;
			try {
				this.storedConfig?.onConversationId?.(event.session_id);
			} catch {
				// callback errors are not ours
			}
		}
		if (session) {
			try {
				PtyActivityTrackerService.getInstance().recordApiActivity(session);
			} catch {
				// non-fatal
			}
		}
		const turn = this.pendingTurns[0]?.dispatched ? this.pendingTurns[0] : undefined;
		if (turn) this.armInactivityTimer(turn);

		if (event.type === 'system') {
			if (event.subtype === 'init') {
				if (event.model) this.currentModel = event.model;
				if (event.session_id) {
					try {
						this.storedConfig?.onConversationId?.(event.session_id);
					} catch {
						// callback errors are not ours
					}
				}
			}
			return;
		}

		if (event.type === 'assistant') {
			if (!turn) return;
			turn.steps += 1;
			const content = Array.isArray(event.message?.content) ? event.message.content : [];
			const text = content
				.filter((b) => b.type === 'text' && typeof b.text === 'string')
				.map((b) => b.text as string)
				.join('');
			if (event.error) turn.apiError = text || String(event.error);
			else if (text.trim()) turn.texts.push(text);
			for (const block of content) {
				if (block.type !== 'tool_use' || !block.id) continue;
				const args = block.input && typeof block.input === 'object' && !Array.isArray(block.input) ? (block.input as Record<string, unknown>) : {};
				turn.inFlightTools.set(block.id, { toolName: block.name ?? 'tool', args });
			}
			return;
		}

		if (event.type === 'user') {
			if (!turn) return;
			const content = Array.isArray(event.message?.content) ? event.message.content : [];
			for (const block of content) {
				if (block.type !== 'tool_result' || !block.tool_use_id) continue;
				const call = turn.inFlightTools.get(block.tool_use_id);
				if (!call) continue;
				turn.inFlightTools.delete(block.tool_use_id);
				const result = toolResultValue(block.content);
				turn.toolCalls.push({ toolName: call.toolName, args: call.args, result });
				if (session) {
					this.logBuffer.append(session, 'info', `tool ${call.toolName}(${JSON.stringify(call.args).substring(0, 120)})`);
					this.logBuffer.append(session, 'debug', `  -> ${(typeof result === 'string' ? result : JSON.stringify(result ?? null)).substring(0, 200)}`);
				}
			}
			return;
		}

		if (event.type === 'result') {
			const failed = event.is_error === true || (event.subtype !== undefined && event.subtype !== 'success');
			const errorText = (event.errors?.length ? event.errors.join('; ') : '') || (failed ? event.result : '') || turn?.apiError || '';
			if (!turn) {
				// A result with no turn: a failed --resume before any input, or a turn Claude Code started on its own.
				if (failed) this.startupError = errorText || 'Claude Code failed during start-up';
				else if (session) this.logBuffer.append(session, 'debug', 'Claude Code finished a turn nobody sent');
				return;
			}
			this.pendingTurns.shift();
			if (failed) {
				turn.reject(new Error(errorText || `Claude Code turn failed (${event.subtype ?? 'error'})`));
				this.dispatchNextTurn();
				return;
			}
			this.conversationHasTurns = true;
			this.recyclesWithoutATurn = 0;
			const usage = event.usage ?? {};
			const cached = usage.cache_read_input_tokens ?? 0;
			const text = typeof event.result === 'string' && event.result.trim() ? event.result.trim() : turn.texts.join('\n\n').trim();
			// Tool calls whose result never came (the turn ended first) are still calls that were made.
			for (const call of turn.inFlightTools.values()) turn.toolCalls.push({ toolName: call.toolName, args: call.args, result: undefined });
			if (session) reportRuntimeWorking(session);
			turn.resolve({
				text,
				steps: Math.max(turn.steps, 1),
				usage: {
					input: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + cached,
					output: usage.output_tokens ?? 0,
					cachedInput: cached,
				},
				toolCalls: turn.toolCalls,
				finishReason: event.stop_reason === 'end_turn' || !event.stop_reason ? 'stop' : event.stop_reason,
			});
			this.dispatchNextTurn();
		}
	}

	// ------------------------------------------------------------------ support

	private recordTokenUsage(session: string, result: AgentRunResult): void {
		if (result.usage.input <= 0 && result.usage.output <= 0) return;
		TokenUsageService.getInstance().recordUsage(session, session, result.usage.input, result.usage.output, this.currentModel, undefined, {
			cachedInput: result.usage.cachedInput ?? 0,
			steps: result.steps,
		});
	}

	private startHeartbeat(sessionName: string): void {
		this.stopHeartbeat();
		const interval = setInterval(() => {
			if (!this.initialized) {
				this.stopHeartbeat();
				return;
			}
			updateAgentHeartbeat(sessionName, this.currentMemberId).catch(() => {});
			try {
				PtyActivityTrackerService.getInstance().recordApiActivity(sessionName);
			} catch {
				// non-fatal
			}
		}, CREWLY_AGENT_DEFAULTS.HEARTBEAT_INTERVAL_MS);
		interval.unref();
		this.heartbeatTimer = interval;
	}

	private stopHeartbeat(): void {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	private attachSignalForwarders(): void {
		if (this.signalForwarder) this.detachSignalForwarders();
		const forwarder = (signal: NodeJS.Signals) => {
			if (this.child && !this.child.killed) {
				try {
					this.child.kill(signal);
				} catch {
					// gone
				}
			}
		};
		this.signalForwarder = forwarder;
		process.on('SIGINT', forwarder);
		process.on('SIGTERM', forwarder);
		process.on('SIGHUP', forwarder);
	}

	private detachSignalForwarders(): void {
		if (!this.signalForwarder) return;
		process.off('SIGINT', this.signalForwarder);
		process.off('SIGTERM', this.signalForwarder);
		process.off('SIGHUP', this.signalForwarder);
		this.signalForwarder = null;
	}
}
