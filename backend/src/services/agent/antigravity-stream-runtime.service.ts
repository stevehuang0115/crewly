/**
 * Antigravity CLI (`agy`) Structured Stream-JSON Runtime Service
 *
 * Drives a persistent `agy --input-format stream-json --output-format stream-json`
 * child process over newline-delimited JSON on stdin/stdout — completely bypassing
 * PTY scraping, TUI input-box guards, and 30-second idle polling.
 *
 * Protocol (verified against live `agy`):
 * - Startup emits: `{"event":"init","conversation_id":"...","init":{"model":...,"cwd":...}}`
 * - Each turn writes: `{"event":"user","message":{"content":"..."}}` to stdin
 * - Progress streams: `{"event":"step_update","step_update":{...}}` (tool calls, text deltas, per-step usage)
 * - Turn completes:  `{"event":"result","result":{"conversation_id":"...","status":"SUCCESS"|"ERROR","response":"...","usage":{...}}}`
 *
 * Both Google OAuth account login and Gemini API key auth modes are preserved
 * via the same `ensureAntigravitySettings` pre-launch preparation used by
 * `AntigravityRuntimeService`. Set `CREWLY_ANTIGRAVITY_TRANSPORT=pty` to opt
 * back into the legacy PTY/TUI driver.
 *
 * @module services/agent/antigravity-stream-runtime.service
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import {
  ANTIGRAVITY_CONSTANTS,
  API_SECURITY_CONSTANTS,
  CREWLY_CONSTANTS,
  RUNTIME_ACCOUNTS_CONSTANTS,
  RUNTIME_TYPES,
  type RuntimeType,
} from '../../constants.js';
import {
  ensureAntigravitySettings,
  readAntigravityProviderIsGemini,
  type AntigravityProviderMode,
  type AntigravityProviderResult,
} from '../../utils/antigravity-settings.utils.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { getHarnessCredentialsStore } from '../harness/harness-credentials.store.js';
import { buildHarnessPath, resolveExecutable } from '../harness/harness-exec.utils.js';
import { TokenUsageService } from '../monitoring/token-usage.service.js';
import { reportRuntimeOutput, reportRuntimeWorking } from '../runtime-fallback/effective-runtime.js';
import { detectUsageLimit } from '../runtime-fallback/usage-limit-rules.js';
import { reportRuntimeTermsScreen } from '../runtime-terms/runtime-terms-consent.service.js';
import { clearedDirs, getAutorunGate } from '../autorun/autorun.wiring.js';
import { updateAgentHeartbeat } from './agent-heartbeat.service.js';
import {
  detectAntigravityStartupBlocker,
  resolveAntigravityApiKey,
} from './antigravity-runtime.service.js';
import { getAgentProcessLedger, type AgentProcessLedger } from './agent-process-ledger.js';
import { InProcessLogBuffer } from './crewly-agent/in-process-log-buffer.js';
import type { InProcessRuntimeHandle } from './crewly-agent/in-process-runtime-registry.js';
import { CREWLY_AGENT_DEFAULTS, type AgentRunResult, type ToolCallRecord } from './crewly-agent/types.js';
import { PtyActivityTrackerService } from './pty-activity-tracker.service.js';
import { RuntimeStartupBlockedError } from './runtime-startup-blocked.error.js';

/** Env var that selects the Antigravity CLI transport (`stream-json` default, `pty` legacy). */
export const ANTIGRAVITY_TRANSPORT_ENV = 'CREWLY_ANTIGRAVITY_TRANSPORT';

/** Env var overriding the per-turn inactivity watchdog (ms). */
export const ANTIGRAVITY_TURN_TIMEOUT_ENV = 'CREWLY_ANTIGRAVITY_TURN_TIMEOUT_MS';

/** Default startup timeout waiting for `agy`'s `init` NDJSON event (ms). */
const DEFAULT_INIT_TIMEOUT_MS = 30_000;

/** Default inactivity timeout for a running turn (reset on every `step_update`, ms). */
const DEFAULT_TURN_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

/** Maximum overall duration for a single turn regardless of streaming activity (ms). */
const DEFAULT_TURN_MAX_DURATION_MS = 30 * 60 * 1000;

/** Maximum stderr tail retained for error classification and usage-limit detection. */
const RECENT_STDERR_MAX_CHARS = 8_000;

/**
 * Whether `antigravity-cli` should run over the persistent `stream-json`
 * subprocess protocol (default `true`). Set `CREWLY_ANTIGRAVITY_TRANSPORT=pty`
 * (or `tui`) to fall back to the legacy PTY/TUI driver.
 *
 * @param env - Process environment (injectable for tests)
 * @returns True when stream-json transport is enabled
 */
export function isAntigravityStreamTransportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[ANTIGRAVITY_TRANSPORT_ENV]?.trim().toLowerCase();
  if (raw === 'pty' || raw === 'tui') return false;
  return true;
}

/** Token usage payload emitted by `agy --output-format stream-json`. */
export interface AntigravityStreamUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

/** `init` event emitted immediately when `agy` starts in stream-json mode. */
export interface AntigravityInitEvent {
  event: 'init';
  conversation_id?: string;
  init?: {
    model?: string;
    cwd?: string;
    tools?: string[];
    permission_mode?: string;
  };
}

/** `step_update` event emitted during a turn (text deltas, tool calls, step usage). */
export interface AntigravityStepUpdateEvent {
  event: 'step_update';
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    text_delta?: string;
    tool_name?: string;
    duration_seconds?: number;
    tool_info?: {
      name?: string;
      parameters?: Record<string, unknown>;
      output?: unknown;
    };
    usage?: AntigravityStreamUsage;
  };
}

/** Terminal `result` event emitted when a turn completes or errors. */
export interface AntigravityResultEvent {
  event: 'result';
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    duration_seconds?: number;
    num_turns?: number;
    usage?: AntigravityStreamUsage;
    finished_reason?: string;
  };
}

/** Any recognized NDJSON event emitted on `agy` stdout. */
export type AntigravityStreamEvent =
  | AntigravityInitEvent
  | AntigravityStepUpdateEvent
  | AntigravityResultEvent
  | { event: string; [key: string]: unknown };

/**
 * Parse a single NDJSON line from `agy --output-format stream-json`.
 *
 * @param line - Raw stdout line
 * @returns Parsed event object, or null when the line is blank or not an event JSON object
 */
export function parseAntigravityStreamLine(line: string): AntigravityStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { event?: unknown }).event === 'string'
    ) {
      return parsed as AntigravityStreamEvent;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Serialize one user turn for `agy --input-format stream-json`.
 *
 * @param content - User message text
 * @returns NDJSON line terminated with `\n`
 */
export function formatAntigravityUserInput(content: string): string {
  return `${JSON.stringify({ event: 'user', message: { content } })}\n`;
}

/**
 * Whether an `agy` error indicates the passed `--model` / `--effort` selection
 * is not accepted by the active auth backend (e.g., an API-key slug passed in
 * Google OAuth mode or `--effort` passed for a model whose effort is baked into
 * its name).
 *
 * @param text - Error text / stderr
 * @returns True when retrying without `--model` / `--effort` is appropriate
 */
export function isAntigravityModelSelectionError(text: string): boolean {
  return /invalid model selection|is not recognized as a known model|--effort is not supported/i.test(text);
}

/**
 * Whether an `agy` startup error indicates the requested `--conversation` ID
 * could not be resumed and a fresh conversation should be started instead.
 *
 * @param text - Error text / stderr
 * @returns True when retrying without `--conversation` is appropriate
 */
export function isAntigravityResumeError(text: string): boolean {
  return /conversation.*not found|failed to resume conversation|invalid conversation|no conversation found/i.test(text);
}

/** Direct tool names that indicate an agent already replied to Slack / Chat. */
const DIRECT_REPLY_TOOL_NAMES = new Set([
  'reply',
  'reply_slack',
  'reply-slack',
  'reply_chat',
  'reply-chat',
  'reply_channel',
  'reply-channel',
  'reply_telegram',
  'reply-telegram',
  'reply_gchat',
  'reply-gchat',
  'reply_remote',
  'reply-remote',
  'send_chat_response',
  'send-chat-response',
  'slack_post',
  'slack-post',
  'slack_file',
  'slack-file',
  'send_pdf_to_slack',
  'send-pdf-to-slack',
]);

/** Shell command patterns indicating a bash skill already delivered a user reply. */
const SHELL_REPLY_COMMAND_RE =
  /(?:(?:\/|^)reply\/execute\.sh\b|reply[-_](?:slack|chat|channel|telegram|gchat|remote)\b|send[-_]chat[-_]response\b|slack[-_](?:post|file)\b|send[-_]pdf[-_]to[-_]slack\b|\/api\/slack\/send\b|\/api\/chat\/agent-response\b)/i;

/**
 * Check whether an agent turn already sent its reply via a reply tool or by
 * running a Crewly reply skill through a shell tool (`run_command` / `bash`).
 * Used to avoid double-posting when Crewly auto-routes in-process text responses.
 *
 * @param toolCalls - Tool calls recorded during the turn
 * @returns True when a reply tool or reply bash skill was already invoked
 */
export function hasReplyToolCall(toolCalls: readonly ToolCallRecord[] | undefined): boolean {
  if (!toolCalls || toolCalls.length === 0) return false;
  for (const tc of toolCalls) {
    if (DIRECT_REPLY_TOOL_NAMES.has(tc.toolName)) return true;
    const args = tc.args;
    if (args && typeof args === 'object') {
      const cmd =
        (typeof args.CommandLine === 'string' && args.CommandLine) ||
        (typeof args.command === 'string' && args.command) ||
        (typeof args.cmd === 'string' && args.cmd) ||
        '';
      if (cmd && SHELL_REPLY_COMMAND_RE.test(cmd)) return true;
    }
  }
  return false;
}

/** Launch options for {@link AntigravityStreamRuntimeService.initializeStream}. */
export interface AntigravityStreamLaunchConfig {
  /** Crewly session name (e.g. `crewly-orc`, `team-sam`) */
  sessionName: string;
  /** Agent role (e.g. `orchestrator`, `developer`) */
  role: string;
  /** Working directory for `agy` */
  projectPath: string;
  /** Team member ID for heartbeat updates */
  memberId?: string;
  /** Optional model flag value (`--model`) */
  modelId?: string;
  /** Optional effort flag value (`--effort`) */
  reasoningEffort?: string;
  /** Optional saved conversation ID to resume (`--conversation`) */
  resumeSessionId?: string;
  /** Extra directories to expose via `--add-dir` */
  additionalAllowlistPaths?: string[];
  /** Extra skill-declared runtime flags (validated by caller) */
  extraFlags?: string[];
  /** Environment variables (identity, API keys, credential guard) merged onto process.env */
  env?: Record<string, string>;
  /**
   * Run this session alone on a Gemini API key (the runtime fallback's
   * `antigravity-cli@api`): `--settings {"modelProvider":"gemini"}` is passed
   * and agy's own settings keep their auth mode. `env` must carry the key.
   */
  geminiApiKeyMode?: boolean;
  /**
   * Run agy's embedded server (`--no-server`): set for a session on another
   * of the owner's Antigravity accounts (its own HOME, in `env`), so a shared
   * `agy server` of another login never serves it.
   */
  noServer?: boolean;
  /** Invoked as soon as `agy` reports its `conversation_id` */
  onConversationId?: (conversationId: string) => void;
  /** Invoked after a crashed/wedged `agy` subprocess finishes recycling and is ready again */
  onRecycled?: (sessionName: string) => void;
  /**
   * First message of a conversation that replaces an abandoned one. It is
   * sent ahead of the turns carried over from the old conversation.
   */
  loadFreshKickoff?: (sessionName: string) => Promise<string>;
  /**
   * Invoked when a conversation that kept stalling is abandoned, before the
   * replacement process starts. The caller must forget the stored id.
   */
  onConversationDropped?: (conversationId: string, info: { repeat: number }) => void;
}

/** Injectable dependencies for testing {@link AntigravityStreamRuntimeService}. */
export interface AntigravityStreamRuntimeDeps {
  /** Where started processes are written down (CREW-2018); off by default with a custom spawnFn */
  processLedger?: AgentProcessLedger | null;
  /** Custom spawn implementation (tests) */
  spawnFn?: typeof spawn;
  /** Binary name or path (default `'agy'`) */
  binary?: string;
  /** Resolve Gemini API key (tests) */
  resolveApiKey?: () => Promise<string | null>;
  /** Whether an explicit Antigravity Gemini API key is stored in harness credentials */
  hasStoredApiKey?: () => boolean;
  /** Whether `settings.json` currently sets `modelProvider: "gemini"` */
  isGeminiProviderConfigured?: () => Promise<boolean | null>;
  /** Update agy settings (`trustedWorkspaces` + optional `modelProvider`) */
  ensureSettings?: (trustedPaths: string[], providerMode: AntigravityProviderMode) => Promise<AntigravityProviderResult>;
  /** Crewly home directory (default `~/.crewly`) */
  crewlyHome?: () => string;
  /** System temp directory (default `os.tmpdir()`) */
  tmpDir?: () => string;
  /** Startup `init` event timeout (ms) */
  initTimeoutMs?: number;
  /** Turn inactivity watchdog timeout (ms) */
  turnInactivityTimeoutMs?: number;
  /** Turn overall max duration timeout (ms) */
  turnMaxDurationMs?: number;
  /** Log buffer instance (tests) */
  logBuffer?: InProcessLogBuffer;
}

/** Build the argv array for `agy` in persistent `stream-json` mode. */
export function buildAntigravityStreamArgs(options: {
  addDirs: readonly string[];
  modelId?: string;
  reasoningEffort?: string;
  resumeSessionId?: string;
  extraFlags?: readonly string[];
  /** Session-only Gemini API key provider (`--settings`), see {@link AntigravityStreamLaunchConfig.geminiApiKeyMode} */
  geminiApiKeyMode?: boolean;
  /** Embedded server (`--no-server`), see {@link AntigravityStreamLaunchConfig.noServer} */
  noServer?: boolean;
}): string[] {
  const args: string[] = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--dangerously-skip-permissions',
    '--mode=accept-edits',
    '--disable-slash-commands',
  ];

  if (options.modelId) {
    args.push('--model', options.modelId);
  }
  if (options.reasoningEffort) {
    args.push('--effort', options.reasoningEffort);
  }
  if (options.resumeSessionId) {
    args.push(`--conversation=${options.resumeSessionId}`);
  }
  if (options.geminiApiKeyMode) {
    args.push(ANTIGRAVITY_CONSTANTS.SESSION_SETTINGS_FLAG, ANTIGRAVITY_CONSTANTS.GEMINI_PROVIDER_SESSION_SETTINGS);
  }
  if (options.noServer) {
    args.push(RUNTIME_ACCOUNTS_CONSTANTS.ANTIGRAVITY.NO_SERVER_FLAG);
  }

  const seenDirs = new Set<string>();
  for (const dir of options.addDirs) {
    if (!dir || /[\r\n]/.test(dir)) continue;
    const resolved = path.resolve(dir);
    if (seenDirs.has(resolved)) continue;
    seenDirs.add(resolved);
    args.push(`${ANTIGRAVITY_CONSTANTS.ADD_DIR_FLAG}=${resolved}`);
  }

  if (options.extraFlags) {
    for (const flag of options.extraFlags) {
      if (flag && !args.includes(flag)) {
        args.push(flag);
      }
    }
  }

  return args;
}

/**
 * Extract `--model` and `--effort` values from a flag list produced by
 * `buildRuntimeModelFlags`, returning the remaining flags separately.
 *
 * @param flags - Combined runtime flags
 * @returns Parsed modelId, reasoningEffort, and remaining flags
 */
export function extractAntigravityModelFlags(flags: readonly string[] | undefined): {
  modelId?: string;
  reasoningEffort?: string;
  otherFlags: string[];
} {
  let modelId: string | undefined;
  let reasoningEffort: string | undefined;
  const otherFlags: string[] = [];
  if (!flags) return { otherFlags };

  for (let i = 0; i < flags.length; i++) {
    const token = flags[i];
    if (token === '--model' && i + 1 < flags.length) {
      modelId = flags[++i];
    } else if (token.startsWith('--model=')) {
      modelId = token.slice('--model='.length);
    } else if (token === '--effort' && i + 1 < flags.length) {
      reasoningEffort = flags[++i];
    } else if (token.startsWith('--effort=')) {
      reasoningEffort = token.slice('--effort='.length);
    } else if (token === '--conversation' && i + 1 < flags.length) {
      i++; // Handled explicitly via resumeSessionId
    } else if (token.startsWith('--conversation=')) {
      // Handled explicitly via resumeSessionId
    } else {
      otherFlags.push(token);
    }
  }

  return { modelId, reasoningEffort, otherFlags };
}

/** Active or queued turn awaiting a matching `result` event on stdout. */
interface PendingTurn {
  message: string;
  dispatched: boolean;
  resolve: (result: AgentRunResult) => void;
  reject: (error: Error) => void;
  inactivityTimer: ReturnType<typeof setTimeout> | null;
  maxTimer: ReturnType<typeof setTimeout> | null;
  steps: number;
  toolCalls: ToolCallRecord[];
  textChunks: string[];
  stepInputTokens: number;
  stepOutputTokens: number;
  stepCachedTokens: number;
  /** Tool names indexed by step_index so DONE events preserve tool parameters */
  inFlightTools: Map<number, { toolName: string; args: Record<string, unknown> }>;
}

/**
 * Persistent Antigravity CLI (`agy`) subprocess runtime using NDJSON
 * `stream-json` over stdin/stdout.
 */
export class AntigravityStreamRuntimeService implements InProcessRuntimeHandle {
  readonly runtimeType: RuntimeType = RUNTIME_TYPES.ANTIGRAVITY_CLI;

  private readonly logger: ComponentLogger;
  private readonly spawnFn: typeof spawn;
  private readonly processLedger: AgentProcessLedger | null;
  private readonly binary: string;
  private readonly resolveApiKey: () => Promise<string | null>;
  private readonly hasStoredApiKey: () => boolean;
  private readonly isGeminiProviderConfigured: () => Promise<boolean | null>;
  private readonly ensureSettings: (trustedPaths: string[], providerMode: AntigravityProviderMode) => Promise<AntigravityProviderResult>;
  private readonly crewlyHome: () => string;
  private readonly tmpDir: () => string;
  private readonly initTimeoutMs: number;
  private readonly turnInactivityTimeoutMs: number;
  private readonly turnMaxDurationMs: number;
  private readonly logBuffer: InProcessLogBuffer;

  private initialized = false;
  private ready = false;
  private recycling = false;
  private shuttingDown = false;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = '';
  private recentStderr = '';
  private currentSessionName: string | null = null;
  private currentMemberId: string | undefined;
  private currentModelString = 'antigravity-cli-default';
  private conversationId: string | null = null;
  private storedConfig: AntigravityStreamLaunchConfig | null = null;
  private lastCumulativeUsage = { input: 0, output: 0, cached: 0 };
  /** Inactivity recycles of one conversation since its last completed turn. */
  private stalls: { conversationId: string; count: number } | null = null;
  /** Set when a conversation was abandoned and the recycle has not reported it yet. */
  private freshConversationPending = false;
  /** Conversations dropped since the last completed turn. */
  private drops = 0;

  private pendingInitResolve: (() => void) | null = null;
  private pendingInitReject: ((error: Error) => void) | null = null;
  private readonly pendingTurns: PendingTurn[] = [];
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private signalForwarder: ((signal: NodeJS.Signals) => void) | null = null;

  constructor(private readonly projectRoot: string, deps: AntigravityStreamRuntimeDeps = {}) {
    this.logger = LoggerService.getInstance().createComponentLogger('AntigravityStreamRuntimeService');
    this.spawnFn = deps.spawnFn ?? spawn;
    this.processLedger = deps.processLedger !== undefined ? deps.processLedger : deps.spawnFn ? null : getAgentProcessLedger();
    this.binary = deps.binary ?? 'agy';
    this.resolveApiKey = deps.resolveApiKey ?? resolveAntigravityApiKey;
    this.hasStoredApiKey = deps.hasStoredApiKey ?? (() => {
      try {
        return Boolean(getHarnessCredentialsStore().getAntigravityGeminiApiKey());
      } catch {
        return false;
      }
    });
    this.isGeminiProviderConfigured = deps.isGeminiProviderConfigured ?? (() => readAntigravityProviderIsGemini());
    this.ensureSettings = deps.ensureSettings ?? ((trustedPaths, providerMode) =>
      ensureAntigravitySettings({ trustedPaths, providerMode, logger: this.logger }));
    this.crewlyHome = deps.crewlyHome ?? (() => path.join(os.homedir(), CREWLY_CONSTANTS.PATHS.CREWLY_HOME));
    this.tmpDir = deps.tmpDir ?? os.tmpdir;
    this.initTimeoutMs = deps.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    const envTimeout = Number(process.env[ANTIGRAVITY_TURN_TIMEOUT_ENV]);
    this.turnInactivityTimeoutMs =
      deps.turnInactivityTimeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TURN_INACTIVITY_TIMEOUT_MS);
    this.turnMaxDurationMs = deps.turnMaxDurationMs ?? Math.max(DEFAULT_TURN_MAX_DURATION_MS, this.turnInactivityTimeoutMs);
    this.logBuffer = deps.logBuffer ?? InProcessLogBuffer.getInstance();
  }

  /** PID of the active `agy` child process, if running (#1024 caller identity). */
  get childPid(): number | undefined {
    return this.child && !this.child.killed ? this.child.pid : undefined;
  }

  /** Current `agy` conversation ID reported by `init` / `result`, if known. */
  getConversationId(): string | null {
    return this.conversationId;
  }

  /** Whether the subprocess is initialized and ready for turns. */
  isReady(): boolean {
    return this.initialized && this.ready && this.child !== null && !this.child.killed;
  }

  /** Whether at least one turn is currently executing or queued. */
  isBusy(): boolean {
    return this.pendingTurns.length > 0;
  }

  /**
   * Prepare `agy` settings (OAuth vs Gemini API key + `trustedWorkspaces`),
   * matching `AntigravityRuntimeService.prepareLaunch`.
   *
   * @param targetPath - Session working directory
   * @param extraDirs - Extra allowed directories
   * @throws RuntimeStartupBlockedError on missing API key or unreadable settings
   */
  async prepareLaunch(targetPath?: string, extraDirs: readonly string[] = [], opts: { geminiApiKeyMode?: boolean } = {}): Promise<void> {
    if (opts.geminiApiKeyMode) {
      // The provider is chosen for this session alone (--settings); agy's own
      // settings keep their auth mode and only gain the trusted folders.
      const workspace = targetPath || this.projectRoot;
      const result = await this.ensureSettings([workspace, this.crewlyHome(), this.tmpDir(), ...extraDirs], 'preserve');
      if (result === 'unparseable') {
        throw new RuntimeStartupBlockedError('settings_unreadable', ANTIGRAVITY_CONSTANTS.MESSAGES.SETTINGS_UNREADABLE);
      }
      this.logger.info('Antigravity stream-json prepared for launch', { workspace, authMode: 'api_key_session', settings: result });
      return;
    }
    const [key, providerIsGemini] = await Promise.all([
      this.resolveApiKey(),
      this.isGeminiProviderConfigured(),
    ]);
    if (providerIsGemini === true && !key) {
      throw new RuntimeStartupBlockedError('api_key_required', ANTIGRAVITY_CONSTANTS.MESSAGES.NO_API_KEY);
    }
    const useGeminiProvider = Boolean(key && (providerIsGemini === true || this.hasStoredApiKey()));
    const providerMode: AntigravityProviderMode = useGeminiProvider ? 'gemini' : 'preserve';
    const workspace = targetPath || this.projectRoot;
    const trusted = [workspace, this.crewlyHome(), this.tmpDir(), ...extraDirs];
    const result = await this.ensureSettings(trusted, providerMode);
    if (result === 'unparseable') {
      throw new RuntimeStartupBlockedError('settings_unreadable', ANTIGRAVITY_CONSTANTS.MESSAGES.SETTINGS_UNREADABLE);
    }
    if (result === 'error') {
      throw new RuntimeStartupBlockedError('settings_unreadable', ANTIGRAVITY_CONSTANTS.MESSAGES.SETTINGS_WRITE_FAILED);
    }
    this.logger.info('Antigravity stream-json prepared for launch', {
      workspace,
      authMode: useGeminiProvider ? 'api_key' : 'oauth',
      settings: result,
    });
  }

  /**
   * Prepare settings, spawn `agy` in persistent `stream-json` mode, wait for
   * the `init` event, and start the heartbeat loop.
   *
   * Automatically retries once without `--model`/`--effort` if `agy` rejects the
   * model selection (e.g. API-key slug in Google OAuth mode), and retries once
   * without `--conversation` if a saved conversation cannot be resumed.
   *
   * @param config - Launch configuration
   */
  async initializeStream(config: AntigravityStreamLaunchConfig): Promise<void> {
    this.shuttingDown = false;
    this.currentSessionName = config.sessionName;
    this.currentMemberId = config.memberId;
    this.conversationId = config.resumeSessionId ?? null;
    this.stalls = null;
    this.freshConversationPending = false;
    this.drops = 0;
    this.storedConfig = { ...config };
    this.lastCumulativeUsage = { input: 0, output: 0, cached: 0 };

    await this.prepareLaunch(config.projectPath, config.additionalAllowlistPaths ?? [], { geminiApiKeyMode: config.geminiApiKeyMode });

    this.logBuffer.registerSession(config.sessionName);
    await this.spawnWithFallbacks(this.storedConfig);

    this.initialized = true;
    this.ready = true;
    this.logBuffer.append(
      config.sessionName,
      'info',
      `Antigravity CLI initialized [stream-json] (${this.currentModelString}${this.conversationId ? `, conv=${this.conversationId}` : ''})`,
    );
    this.startHeartbeat(config.sessionName);
  }

  /**
   * Send a user message as one NDJSON turn on `agy`'s stdin and resolve when
   * the corresponding `result` event arrives on stdout.
   *
   * Multiple concurrent calls are naturally serialized by the FIFO queue
   * (matching `agy`'s own sequential stdin processing).
   *
   * @param message - Message text to deliver
   * @param _metadata - Optional metadata (unused by `agy` stdin protocol)
   * @returns Structured turn result with text, toolCalls, and per-turn token usage
   */
  async handleMessage(message: string, _metadata?: Record<string, string>): Promise<AgentRunResult> {
    if (!this.isReady() || !this.child) {
      throw new Error('Antigravity stream-json runtime is not initialized');
    }

    const session = this.currentSessionName!;
    this.logBuffer.append(
      session,
      'info',
      `← Message received (${message.length} chars): ${message.substring(0, 150)}`,
    );

    return await new Promise<AgentRunResult>((resolve, reject) => {
      const clearTimers = (turn: PendingTurn) => {
        if (turn.inactivityTimer) {
          clearTimeout(turn.inactivityTimer);
          turn.inactivityTimer = null;
        }
        if (turn.maxTimer) {
          clearTimeout(turn.maxTimer);
          turn.maxTimer = null;
        }
      };

      const turn: PendingTurn = {
        message,
        dispatched: false,
        resolve: (result) => {
          clearTimers(turn);
          turn.stepInputTokens = turn.stepOutputTokens = turn.stepCachedTokens = 0;
          const preview = result.text ? result.text.substring(0, 150) : '(no text)';
          this.logBuffer.append(
            session,
            'info',
            `→ Response (${result.steps} steps, ${result.toolCalls.length} tools): ${preview}`,
          );
          const cached = result.usage.cachedInput ?? 0;
          const promptTokens = Math.max(result.usage.input, cached);
          const hitRate = promptTokens > 0 ? Math.round((cached / promptTokens) * 100) : 0;
          this.logBuffer.append(
            session,
            'debug',
            `  Tokens: ${result.usage.input}in/${result.usage.output}out, ${cached} cached (${hitRate}% of prompt)`,
          );
          try {
            this.recordTokenUsage(session, result);
          } catch (err) {
            this.logBuffer.append(session, 'warn', `Token usage not recorded: ${(err as Error).message}`);
          }
          resolve(result);
        },
        reject: (error) => {
          clearTimers(turn);
          this.logBuffer.append(session, 'error', `Antigravity error: ${error.message}`);
          // The steps a cut-off turn did finish were billed all the same. Once: a turn can be rejected twice.
          const spent = { input: turn.stepInputTokens, output: turn.stepOutputTokens, cachedInput: turn.stepCachedTokens };
          turn.stepInputTokens = turn.stepOutputTokens = turn.stepCachedTokens = 0;
          try {
            this.recordTokenUsage(session, { usage: spent, steps: Math.max(turn.steps, 1) });
          } catch (err) {
            this.logBuffer.append(session, 'warn', `Token usage not recorded: ${(err as Error).message}`);
          }
          const combined = `${error.message}\n${this.recentStderr}`;
          reportRuntimeOutput(session, RUNTIME_TYPES.ANTIGRAVITY_CLI, combined, 'error');
          try {
            const limit = detectUsageLimit(combined, RUNTIME_TYPES.ANTIGRAVITY_CLI);
            if (limit) (error as Error & { usageLimitKind?: string }).usageLimitKind = limit.kind;
          } catch {
            // Best-effort classification
          }
          this.recentStderr = '';
          reject(error);
        },
        inactivityTimer: null,
        maxTimer: null,
        steps: 0,
        toolCalls: [],
        textChunks: [],
        stepInputTokens: 0,
        stepOutputTokens: 0,
        stepCachedTokens: 0,
        inFlightTools: new Map(),
      };

      this.pendingTurns.push(turn);
      this.dispatchNextTurn();
    });
  }

  /**
   * Dispatch the head queued turn to `agy`'s stdin if none is currently in flight.
   *
   * Keeping strictly one turn in flight on stdin guarantees:
   * - Queued turns never start (or trip) watchdog timers while waiting behind a
   *   long-running, actively streaming head turn.
   * - Large prompts never accumulate past the OS stdin pipe buffer.
   */
  private dispatchNextTurn(): void {
    while (this.pendingTurns.length > 0) {
      const head = this.pendingTurns[0];
      if (head.dispatched) return;
      head.dispatched = true;

      head.inactivityTimer = this.startInactivityTimer(head);
      head.maxTimer = setTimeout(
        () => this.abortTurn(head, `Antigravity stream-json turn exceeded ${this.turnMaxDurationMs}ms hard limit — recycling process.`),
        this.turnMaxDurationMs,
      );

      try {
        this.writeUserTurn(head.message);
        return;
      } catch (writeErr) {
        this.pendingTurns.shift();
        if (head.inactivityTimer) clearTimeout(head.inactivityTimer);
        if (head.maxTimer) clearTimeout(head.maxTimer);
        head.inactivityTimer = null;
        head.maxTimer = null;
        head.reject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
      }
    }
  }

  /**
   * Arm the inactivity watchdog of the turn in flight.
   *
   * @param turn - Turn being watched
   * @returns The timer
   */
  private startInactivityTimer(turn: PendingTurn): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      const dropped = this.recordStall();
      this.abortTurn(turn, `Antigravity stream-json turn had no activity for ${this.turnInactivityTimeoutMs}ms — recycling process.`, dropped);
    }, this.turnInactivityTimeoutMs);
  }

  /**
   * Recycle the process of a timed-out turn. It and those behind it are
   * failed, in the order they arrived, unless their conversation was just
   * abandoned: then they wait for the replacement (once per turn).
   *
   * @param turn - The turn that timed out
   * @param reason - Why, for the log and the rejection
   * @param conversationDropped - This timeout abandoned the conversation
   */
  private abortTurn(turn: PendingTurn, reason: string, conversationDropped = false): void {
    if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
    if (turn.maxTimer) clearTimeout(turn.maxTimer);
    turn.inactivityTimer = null;
    turn.maxTimer = null;
    const session = this.currentSessionName ?? 'unknown';
    this.logBuffer.append(session, 'error', reason);
    this.logger.error('Antigravity stream-json turn timeout — recycling process', {
      sessionName: session,
      reason,
      conversationId: this.conversationId,
    });
    // A stall in the replacement conversation is an ordinary one, so a turn
    // cannot be carried over twice: dropping takes two stalls in a row.
    if (conversationDropped) {
      this.pendingTurns.forEach((t) => this.resetForRedispatch(t));
    } else {
      // Rejection handlers run after recycleChild has marked the runtime not ready.
      this.rejectAllPendingTurns(new Error(reason));
    }
    void this.recycleChild();
  }

  /**
   * Put a turn back in the state it had before it was written to `agy`.
   *
   * @param turn - Turn to carry over to the replacement conversation
   */
  private resetForRedispatch(turn: PendingTurn): void {
    if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
    if (turn.maxTimer) clearTimeout(turn.maxTimer);
    turn.inactivityTimer = turn.maxTimer = null;
    turn.dispatched = false;
    turn.steps = 0;
    turn.toolCalls = [];
    turn.textChunks = [];
    turn.stepInputTokens = turn.stepOutputTokens = turn.stepCachedTokens = 0;
    turn.inFlightTools.clear();
  }

  /**
   * Count an inactivity stall of the current conversation. Partial progress
   * does not reset the count (a wedged conversation can run a tool call and
   * then hang); only a completed turn does. At the limit the conversation is
   * abandoned, so the recycle and later restarts start a new one (CREW-1983).
   *
   * @returns True when this stall abandoned the conversation
   */
  private recordStall(): boolean {
    const id = this.conversationId;
    if (!id) return false;
    const count = this.stalls?.conversationId === id ? this.stalls.count + 1 : 1;
    this.stalls = { conversationId: id, count };
    if (count < ANTIGRAVITY_CONSTANTS.MAX_CONVERSATION_STALLS) return false;

    this.stalls = null;
    this.conversationId = null;
    if (this.storedConfig) this.storedConfig = { ...this.storedConfig, resumeSessionId: undefined };
    this.freshConversationPending = true;
    const session = this.currentSessionName ?? 'unknown';
    this.logBuffer.append(session, 'warn', `Antigravity conversation ${id} stalled ${count} times in a row — starting a fresh one.`);
    this.logger.warn('Abandoning a wedged Antigravity conversation', { sessionName: session, conversationId: id, stalls: count });
    try {
      this.drops += 1;
      this.storedConfig?.onConversationDropped?.(id, { repeat: this.drops });
    } catch (error) {
      this.logger.warn('Antigravity onConversationDropped callback failed', {
        sessionName: session,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  /**
   * The server is about to end this process: its exit must not start a new one (CREW-2018).
   */
  prepareForServerExit(): void {
    this.shuttingDown = true;
  }

  /**
   * Gracefully shut down the `agy` child process and release all resources.
   */
  shutdown(): void {
    this.shuttingDown = true;
    this.initialized = false;
    this.ready = false;
    this.stopHeartbeat();
    this.detachSignalForwarders();

    if (this.currentSessionName) {
      this.logBuffer.append(this.currentSessionName, 'info', 'Antigravity CLI [stream-json] shutting down');
    }

    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore broken pipe
      }
      setTimeout(() => {
        if (!child.killed) {
          try { child.kill('SIGTERM'); } catch { /* gone */ }
        }
        setTimeout(() => {
          if (!child.killed) {
            try { child.kill('SIGKILL'); } catch { /* gone */ }
          }
        }, 2000).unref();
      }, 500).unref();
    }

    if (this.currentSessionName) {
      this.logBuffer.removeSession(this.currentSessionName);
    }

    this.stdoutBuffer = '';
    this.pendingInitResolve = null;
    this.pendingInitReject = null;
    this.rejectAllPendingTurns(new Error('Antigravity CLI runtime shut down'));
    this.currentSessionName = null;
    this.storedConfig = null;
  }

  /** Spawn `agy` with automatic fallback for model-selection and stale-resume errors. */
  private async spawnWithFallbacks(config: AntigravityStreamLaunchConfig): Promise<void> {
    let activeConfig: AntigravityStreamLaunchConfig = { ...config };

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.spawnAgyProcess(activeConfig);
        this.storedConfig = activeConfig;
        return;
      } catch (err) {
        if (err instanceof RuntimeStartupBlockedError) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);

        if ((activeConfig.modelId || activeConfig.reasoningEffort) && isAntigravityModelSelectionError(msg)) {
          this.logger.warn('Antigravity rejected --model/--effort; retrying with agy default model', {
            sessionName: activeConfig.sessionName,
            modelId: activeConfig.modelId,
            reasoningEffort: activeConfig.reasoningEffort,
            error: msg.slice(0, 300),
          });
          activeConfig = { ...activeConfig, modelId: undefined, reasoningEffort: undefined };
          continue;
        }

        if (activeConfig.resumeSessionId && isAntigravityResumeError(msg)) {
          this.logger.warn('Antigravity could not resume conversation; retrying with fresh conversation', {
            sessionName: activeConfig.sessionName,
            resumeSessionId: activeConfig.resumeSessionId,
            error: msg.slice(0, 300),
          });
          this.conversationId = null;
          activeConfig = { ...activeConfig, resumeSessionId: undefined };
          continue;
        }

        throw err;
      }
    }
  }

  /** Build sanitized child process environment for `agy`. */
  private buildChildEnv(config: AntigravityStreamLaunchConfig): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(config.env ?? {}),
      [ANTIGRAVITY_CONSTANTS.DISABLE_AUTO_UPDATE_ENV]: 'true',
    };
    const nextPath = buildHarnessPath(env.PATH ?? env.Path, os.homedir(), {
      localAppData: env.LOCALAPPDATA ?? env.LocalAppData,
    });
    env.PATH = nextPath;
    if (process.platform === 'win32' && 'Path' in env) {
      env.Path = nextPath;
    }
    delete env[API_SECURITY_CONSTANTS.ENV.API_TOKEN];
    for (const key of API_SECURITY_CONSTANTS.AGENT_ENV_DENYLIST) {
      delete env[key];
    }
    return env;
  }

  /** Spawn one `agy` process and await its `init` event. */
  private async spawnAgyProcess(config: AntigravityStreamLaunchConfig): Promise<void> {
    const addDirs = [
      this.crewlyHome(),
      this.tmpDir(),
      ...clearedDirs(config.additionalAllowlistPaths ?? []),
    ];
    const args = buildAntigravityStreamArgs({
      addDirs,
      modelId: config.modelId,
      reasoningEffort: config.reasoningEffort,
      resumeSessionId: config.resumeSessionId,
      extraFlags: config.extraFlags,
      geminiApiKeyMode: config.geminiApiKeyMode,
      noServer: config.noServer,
    });
    const env = this.buildChildEnv(config);

    this.stdoutBuffer = '';
    this.recentStderr = '';

    const resolvedBinary =
      process.platform === 'win32'
        ? resolveExecutable(this.binary, env.PATH ?? env.Path) ?? this.binary
        : this.binary;
    const spawned = this.spawnFn(resolvedBinary, args, {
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

    this.attachSignalForwarders();

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingInitReject) {
          const rejectFn = this.pendingInitReject;
          this.pendingInitResolve = null;
          this.pendingInitReject = null;
          const blocker = detectAntigravityStartupBlocker(this.recentStderr);
          if (blocker) {
            if (blocker.reason === 'first_run_setup') {
              reportRuntimeTermsScreen(RUNTIME_TYPES.ANTIGRAVITY_CLI, { source: 'launch' });
            }
            this.terminateProcess(spawned);
            rejectFn(blocker);
            return;
          }
          this.terminateProcess(spawned);
          rejectFn(new Error(`Antigravity CLI did not emit init within ${this.initTimeoutMs}ms`));
        }
      }, this.initTimeoutMs);

      this.pendingInitResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      this.pendingInitReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
    });
  }

  private terminateProcess(child: ChildProcessWithoutNullStreams): void {
    if (this.child === child) this.child = null;
    if (!child.killed) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }

  private writeUserTurn(content: string): void {
    if (!this.child?.stdin.writable) {
      throw new Error('Antigravity CLI stdin is not writable');
    }
    this.child.stdin.write(formatAntigravityUserInput(content));
  }

  private handleStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.child !== child) return;
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split('\n');
    this.stdoutBuffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const event = parseAntigravityStreamLine(trimmed);
      if (event) {
        this.handleStreamEvent(event);
      } else {
        // Non-JSON line (e.g. startup plain-text error before JSON starts)
        this.recentStderr = (this.recentStderr + '\n' + trimmed).slice(-RECENT_STDERR_MAX_CHARS);
        if (this.currentSessionName) {
          this.logBuffer.append(this.currentSessionName, 'debug', `[raw] ${trimmed}`);
        }
      }
    }
  }

  private handleStreamEvent(event: AntigravityStreamEvent): void {
    const session = this.currentSessionName;

    if (event.event === 'init') {
      const initEv = event as AntigravityInitEvent;
      if (initEv.conversation_id) {
        this.conversationId = initEv.conversation_id;
        try {
          this.storedConfig?.onConversationId?.(initEv.conversation_id);
        } catch {
          // Non-fatal callback error
        }
      }
      if (initEv.init?.model) {
        this.currentModelString = initEv.init.model;
      }
      if (this.pendingInitResolve) {
        const resolve = this.pendingInitResolve;
        this.pendingInitResolve = null;
        this.pendingInitReject = null;
        resolve();
      }
      return;
    }

    if (event.event === 'step_update') {
      const update = (event as AntigravityStepUpdateEvent).step_update;
      if (!update) return;
      if (update.conversation_id && !this.conversationId) {
        this.conversationId = update.conversation_id;
        try { this.storedConfig?.onConversationId?.(update.conversation_id); } catch { /* non-fatal */ }
      }

      if (session) {
        try {
          PtyActivityTrackerService.getInstance().recordApiActivity(session);
        } catch {
          // Non-fatal
        }
      }

      const activeTurn = this.pendingTurns[0];
      if (!activeTurn) return;

      // Reset inactivity timer whenever real progress arrives.
      if (activeTurn.inactivityTimer) {
        clearTimeout(activeTurn.inactivityTimer);
      }
      activeTurn.inactivityTimer = this.startInactivityTimer(activeTurn);

      if (update.step_type === 'agent_response') {
        if (typeof update.text_delta === 'string' && update.text_delta.length > 0) {
          activeTurn.textChunks.push(update.text_delta);
        }
        if (update.state === 'DONE') {
          activeTurn.steps += 1;
          if (update.usage) {
            activeTurn.stepInputTokens += update.usage.input_tokens ?? 0;
            activeTurn.stepOutputTokens += update.usage.output_tokens ?? 0;
            activeTurn.stepCachedTokens += update.usage.cache_read_tokens ?? 0;
          }
        }
      } else if (update.step_type === 'tool') {
        const toolName = update.tool_name || update.tool_info?.name || 'tool';
        const args = (update.tool_info?.parameters && typeof update.tool_info.parameters === 'object')
          ? update.tool_info.parameters
          : {};
        if (update.state === 'ACTIVE' && typeof update.step_index === 'number') {
          activeTurn.inFlightTools.set(update.step_index, { toolName, args });
        } else if (update.state === 'DONE') {
          const prior = typeof update.step_index === 'number'
            ? activeTurn.inFlightTools.get(update.step_index)
            : undefined;
          if (typeof update.step_index === 'number') {
            activeTurn.inFlightTools.delete(update.step_index);
          }
          const finalArgs = Object.keys(args).length > 0 ? args : (prior?.args ?? {});
          const finalName = toolName || prior?.toolName || 'tool';
          const output = update.tool_info?.output;
          activeTurn.toolCalls.push({ toolName: finalName, args: finalArgs, result: output });
          if (session) {
            const argsPreview = JSON.stringify(finalArgs).substring(0, 120);
            this.logBuffer.append(session, 'info', `tool ${finalName}(${argsPreview})`);
            if (output !== undefined) {
              const resPreview = typeof output === 'string' ? output.substring(0, 200) : JSON.stringify(output).substring(0, 200);
              this.logBuffer.append(session, 'debug', `  -> ${resPreview}`);
            }
          }
        }
      }
      return;
    }

    if (event.event === 'result') {
      const res = (event as AntigravityResultEvent).result;
      if (!res) return;

      if (res.conversation_id) {
        const changed = this.conversationId !== res.conversation_id;
        this.conversationId = res.conversation_id;
        if (changed) {
          try { this.storedConfig?.onConversationId?.(res.conversation_id); } catch { /* non-fatal */ }
        }
      }

      // Startup error emitted as a `result` event before `init` (e.g. invalid model selection)
      if (this.pendingInitReject) {
        const errText = res.error || this.recentStderr || 'Antigravity CLI failed during startup';
        const blocker = detectAntigravityStartupBlocker(errText);
        const rejectFn = this.pendingInitReject;
        this.pendingInitResolve = null;
        this.pendingInitReject = null;
        if (this.child) {
          this.terminateProcess(this.child);
        }
        if (blocker) {
          if (blocker.reason === 'first_run_setup') {
            reportRuntimeTermsScreen(RUNTIME_TYPES.ANTIGRAVITY_CLI, { source: 'launch' });
          }
          rejectFn(blocker);
        } else {
          rejectFn(new Error(errText));
        }
        return;
      }

      const turn = this.pendingTurns.shift();
      if (!turn) {
        if (session) {
          this.logBuffer.append(session, 'warn', `Discarded unsolicited Antigravity result (status=${res.status ?? 'unknown'})`);
        }
        return;
      }

      if (res.status === 'ERROR' || res.finished_reason === 'error') {
        const errMessage = res.error || this.recentStderr.trim() || 'Antigravity turn failed';
        turn.reject(new Error(errMessage));
        this.dispatchNextTurn();
        return;
      }

      // Prefer per-step usage accumulated during this turn: on a resumed
      // `--conversation=<id>` session, `result.usage` starts at the full
      // historical cumulative total while `step_update.usage` is strictly
      // scoped to the current turn. Fall back to `result.usage` deltas only
      // when no step usage was emitted.
      const hasStepUsage =
        turn.stepInputTokens > 0 || turn.stepOutputTokens > 0 || turn.stepCachedTokens > 0;
      let inputTokens = turn.stepInputTokens;
      let outputTokens = turn.stepOutputTokens;
      let cachedInput = turn.stepCachedTokens;
      if (res.usage) {
        const cumIn = res.usage.input_tokens ?? 0;
        const cumOut = res.usage.output_tokens ?? 0;
        const cumCached = res.usage.cache_read_tokens ?? 0;
        const deltaIn = Math.max(0, cumIn - this.lastCumulativeUsage.input);
        const deltaOut = Math.max(0, cumOut - this.lastCumulativeUsage.output);
        const deltaCached = Math.max(0, cumCached - this.lastCumulativeUsage.cached);
        if (cumIn >= this.lastCumulativeUsage.input && cumOut >= this.lastCumulativeUsage.output) {
          this.lastCumulativeUsage = { input: cumIn, output: cumOut, cached: cumCached };
          if (!hasStepUsage && (deltaIn > 0 || deltaOut > 0 || deltaCached > 0)) {
            inputTokens = deltaIn;
            outputTokens = deltaOut;
            cachedInput = deltaCached;
          }
        }
      }

      const finalText = typeof res.response === 'string' && res.response.length > 0
        ? res.response.trim()
        : turn.textChunks.join('').trim();

      const runResult: AgentRunResult = {
        text: finalText,
        steps: Math.max(turn.steps, 1),
        usage: {
          input: inputTokens,
          output: outputTokens,
          cachedInput,
        },
        toolCalls: turn.toolCalls,
        finishReason: res.finished_reason || (res.status === 'SUCCESS' ? 'stop' : 'unknown'),
      };

      // Live proof that antigravity-cli is working again: clear any stale
      // exhausted mark past WORKING_EVIDENCE_GRACE_MS.
      if (session && res.status === 'SUCCESS') {
        reportRuntimeWorking(session);
      }

      this.stalls = null;
      this.drops = 0;
      turn.resolve(runResult);
      this.dispatchNextTurn();
    }
  }

  private handleStderr(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.child !== child) return;
    this.recentStderr = (this.recentStderr + chunk).slice(-RECENT_STDERR_MAX_CHARS);
    if (!this.currentSessionName) return;
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) {
        this.logBuffer.append(this.currentSessionName, 'warn', `[stderr] ${trimmed}`);
      }
    }
  }

  private handleExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.child !== child) return;

    this.child = null;
    this.ready = false;
    this.detachSignalForwarders();

    const detail = this.recentStderr.trim();
    const blocker = detectAntigravityStartupBlocker(detail);

    if (this.pendingInitReject) {
      const rejectFn = this.pendingInitReject;
      this.pendingInitResolve = null;
      this.pendingInitReject = null;
      if (blocker) {
        if (blocker.reason === 'first_run_setup') {
          reportRuntimeTermsScreen(RUNTIME_TYPES.ANTIGRAVITY_CLI, { source: 'launch' });
        }
        rejectFn(blocker);
      } else {
        rejectFn(new Error(
          detail || `Antigravity CLI exited before init (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})`,
        ));
      }
      return;
    }

    const exitMsg = `Antigravity CLI process exited (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})${detail ? `: ${detail.slice(0, 300)}` : ''}`;
    if (this.currentSessionName) {
      this.logBuffer.append(this.currentSessionName, 'warn', exitMsg);
    }
    this.rejectAllPendingTurns(new Error(exitMsg));

    if (this.initialized && !this.shuttingDown && this.storedConfig && !this.recycling) {
      this.logger.warn('Antigravity stream-json child exited unexpectedly — recycling', {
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
    if (this.pendingInitReject) {
      const rejectFn = this.pendingInitReject;
      this.pendingInitResolve = null;
      this.pendingInitReject = null;
      rejectFn(error);
      return;
    }
    if (this.currentSessionName) {
      this.logBuffer.append(this.currentSessionName, 'error', `Process error: ${error.message}`);
    }
    this.rejectAllPendingTurns(error);
  }

  /** Respawn a wedged or crashed `agy` subprocess, resuming `this.conversationId` if known. */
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
      this.lastCumulativeUsage = { input: 0, output: 0, cached: 0 };
      if (doomed && !doomed.killed) {
        try { doomed.kill('SIGKILL'); } catch { /* gone */ }
      }

      const resumeConfig: AntigravityStreamLaunchConfig = {
        ...config,
        resumeSessionId: this.conversationId ?? config.resumeSessionId,
      };
      // A restart is a launch: the project's auto-run commands may have changed
      // since the first one (specs/2026-12-16-autorun-precheck.md).
      await getAutorunGate().assertApproved(session, resumeConfig.projectPath || this.projectRoot);
      await this.spawnWithFallbacks(resumeConfig);
      const kickoff = this.freshConversationPending ? await this.loadFreshKickoff(session) : null;
      if (this.shuttingDown) return;
      this.freshConversationPending = false;
      this.initialized = true;
      this.ready = true;
      recycled = true;
      // Nothing else can get in between: the kickoff goes first, then the
      // turns carried over from the abandoned conversation.
      const carried = this.pendingTurns.splice(0);
      if (kickoff) {
        this.handleMessage(kickoff).catch((err) => {
          this.logger.warn('Kickoff of the replacement Antigravity conversation failed', {
            sessionName: session,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      this.pendingTurns.push(...carried);
      this.dispatchNextTurn();
      this.logBuffer.append(session, 'info', 'Antigravity CLI [stream-json] recycled and ready');
      this.logger.info('Antigravity stream-json runtime recycled', {
        sessionName: session,
        conversationId: this.conversationId,
      });
      this.startHeartbeat(session);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.initialized = false;
      this.stopHeartbeat();
      this.logBuffer.append(session, 'error', `Antigravity recycle failed: ${errMsg}`);
      this.logger.error('Antigravity stream-json recycle failed', { sessionName: session, error: errMsg });
      this.rejectAllPendingTurns(new Error(`Antigravity recycle failed: ${errMsg}`));
    } finally {
      this.recycling = false;
      if (recycled && !this.shuttingDown && config.onRecycled) {
        try {
          config.onRecycled(session);
        } catch (cbErr) {
          this.logger.warn('Antigravity onRecycled callback failed', {
            sessionName: session,
            error: cbErr instanceof Error ? cbErr.message : String(cbErr),
          });
        }
      }
    }
  }

  private async loadFreshKickoff(session: string): Promise<string | null> {
    try {
      return (await this.storedConfig?.loadFreshKickoff?.(session)) ?? null;
    } catch (error) {
      this.logger.warn('Failed to load the kickoff of the replacement Antigravity conversation', {
        sessionName: session,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private rejectAllPendingTurns(error: Error): void {
    const turns = this.pendingTurns.splice(0, this.pendingTurns.length);
    for (const turn of turns) {
      if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
      if (turn.maxTimer) clearTimeout(turn.maxTimer);
      turn.inactivityTimer = null;
      turn.maxTimer = null;
      try {
        turn.reject(error);
      } catch {
        // Never let one caller block teardown
      }
    }
  }

  private recordTokenUsage(session: string, result: Pick<AgentRunResult, 'usage' | 'steps'>): void {
    if (result.usage.input <= 0 && result.usage.output <= 0) return;
    TokenUsageService.getInstance().recordUsage(
      session,
      session,
      result.usage.input,
      result.usage.output,
      this.currentModelString,
      undefined,
      { cachedInput: result.usage.cachedInput ?? 0, steps: result.steps },
    );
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
        // Non-fatal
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
    if (this.signalForwarder) {
      this.detachSignalForwarders();
    }
    const forwarder = (signal: NodeJS.Signals) => {
      if (this.child && !this.child.killed) {
        try { this.child.kill(signal); } catch { /* gone */ }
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
