/**
 * Settings Type Definitions
 *
 * Types for managing Crewly application settings including
 * runtime preferences, chat settings, and skill configurations.
 *
 * @module types/settings.types
 */

import { brandText } from '../../../config/brand.js';
import { ANTIGRAVITY_CONSTANTS, CREWLY_AGENT_MANAGED_COMMAND } from '../constants.js';

/**
 * Available AI runtime options
 */
export type AIRuntime = 'claude-code' | 'gemini-cli' | 'codex-cli' | 'opencode-cli' | 'antigravity-cli' | 'crewly-agent';

/**
 * Array of all valid AI runtimes
 */
export const AI_RUNTIMES: readonly AIRuntime[] = [
  'claude-code',
  'gemini-cli',
  'codex-cli',
  'opencode-cli',
  'antigravity-cli',
  'crewly-agent',
] as const;

/**
 * General application settings
 */
export interface GeneralSettings {
  /** Default AI runtime for new agents */
  defaultRuntime: AIRuntime;

  /** Whether to auto-start the orchestrator on application launch */
  autoStartOrchestrator: boolean;

  /**
   * Whether the hung-session watchdog auto-restarts the orchestrator when its
   * session is hung (alive but claiming work without ever heartbeating). When
   * false, the hang is still detected + surfaced on `/health` but not recovered.
   */
  autoRecoverHungOrchestrator: boolean;

  /** Agent check-in interval in minutes */
  checkInIntervalMinutes: number;

  /** Maximum concurrent agents allowed */
  maxConcurrentAgents: number;

  /** Enable verbose logging */
  verboseLogging: boolean;

  /** Whether to auto-resume agent sessions on restart */
  autoResumeOnRestart: boolean;

  /** Whether to post a "back online" message to the owner's channel after a restart */
  announceOnBoot: boolean;

  /**
   * Keep this machine on the latest npm release automatically: install it in
   * a quiet window and restart gracefully (specs/auto-update.md). Only acts
   * on npm installs — never on a dev checkout. `CREWLY_AUTO_UPDATE=0` forces
   * it off regardless of this value. Optional so older settings files merge
   * to the default (on).
   */
  autoUpdate?: boolean;

  /**
   * macOS only: hold a power assertion (`caffeinate -i -s`) while the backend
   * runs so the Mac does not idle-sleep on the power adapter. Does not change
   * system power settings; the display may still sleep; lid-closed and battery
   * behaviour stay as macOS decides. No-op on other platforms. Optional so
   * older settings files merge to the default (on).
   */
  keepAwakeOnPower?: boolean;

  /**
   * Start a fresh Claude Code conversation (with a saved handover) when a team
   * member gets a task unrelated to its previous one, instead of carrying the
   * whole history into every turn. Never applies to the orchestrator.
   * `CREWLY_FRESH_TASK_CONVERSATION=0` forces it off regardless of this value.
   * Optional so older settings files merge to the default (on).
   */
  freshConversationPerTask?: boolean;

  /**
   * How much agents may do without asking the owner, for agents and teams
   * that set no level of their own: `full` (never ask — the default),
   * `ask-risky` or `ask-all`. See services/agent/permission-level.ts.
   */
  agentPermissionLevel?: 'full' | 'ask-risky' | 'ask-all';

  /**
   * Send each team lead a weekly `[USAGE AUDIT]` reminder, and one when its
   * team's daily tokens jump, to run the usage-audit skill.
   * `CREWLY_USAGE_AUDIT_REMINDERS=0` forces it off regardless of this value.
   * Optional so older settings files merge to the default (on).
   */
  usageAuditReminders?: boolean;

  /**
   * Send each team lead a nightly `[TEAM RETRO]` when its team worked that
   * day: wiki upkeep, lessons from what failed, member model tiers, SOPs.
   * `CREWLY_TEAM_RETRO=0` forces it off regardless of this value.
   * Optional so older settings files merge to the default (on).
   */
  teamRetro?: boolean;

  /** Per-runtime CLI init commands. Key = runtime type, value = CLI command string */
  runtimeCommands: Record<AIRuntime, string>;

  /** Minutes of inactivity before an agent is automatically suspended (0 = disabled) */
  agentIdleTimeoutMinutes: number;

  /** Max concurrently running agents while the machine is under resource pressure (orchestrator exempt). Default 6. */
  pressureMaxRunningAgents?: number;

  /** Idle timeout in minutes while under resource pressure (0 = use the normal timeout). Default 10. */
  pressureIdleTimeoutMinutes?: number;

  /** Enable proactive context compaction based on cumulative terminal output volume */
  enableProactiveCompact: boolean;

  /**
   * Enable threshold-driven context compaction at RED (85%) / CRITICAL (95%).
   *
   * When `false` (default), the wrapper does NOT trigger `/compact` based on
   * context-percent thresholds — the runtime (Claude Code, etc.) handles its
   * own internal compaction. The threshold path remains as opt-in safety net
   * for users who want wrapper-driven compaction on top of native compaction.
   *
   * Per spec 2026-05-05-compact-fix-AB-followup: aligns wrapper behavior with
   * Steve's user-position decision — "Claude Code self-compacts internally,
   * external compact is unnecessary".
   */
  enableThresholdCompact: boolean;

  /** Enable Self Evolution mode — orchestrator monitors for errors and self-triages */
  enableSelfEvolution: boolean;

  /** Enable token usage tracking for agent sessions */
  tokenTracking: boolean;

  /** Enable the auditor agent (quality observer that monitors agents and writes audit reports).
   *  When disabled, the auditor PTY session is not started and all audit scheduling is skipped. */
  enableAuditor: boolean;

  /**
   * Cadence (in minutes) at which idle agents are scanned and auto-claimed
   * to the next available WorkItem.
   *
   * Spec 2026-05-06-task-management-v1-deprecation.md: V3 task-pool is
   * the operational backbone, and `AgentAutoClaimService` is the single
   * autonomy loop. The polling tick is a safety net on top of the
   * event-driven `agent:idle` trigger.
   *
   * - `0` disables polling entirely (events-only — instant on idle).
   * - `> 0` runs a periodic scan every N minutes.
   * - Default `5` (a reasonable balance between responsiveness and
   *   token spend; the event path still fires immediately on idle).
   */
  autonomyTickIntervalMinutes: number;

  /**
   * Base URL of the local or LAN Ollama server for `crewly-agent` `ollama/*`
   * models (e.g. `http://localhost:11434` or `http://10.0.0.167:11434`).
   * Optional; defaults to `OLLAMA_BASE_URL` env var or `http://localhost:11434`.
   */
  ollamaBaseUrl?: string;

  /**
   * Base URL overrides for the hosted open-model providers (qwen, kimi, glm,
   * minimax, openrouter), keyed by provider id. Empty or missing means the
   * preset default (Qwen has none: the user must enter theirs).
   */
  compatibleBaseUrls?: Record<string, string>;
}

/**
 * Chat interface settings
 */
export interface ChatSettings {
  /** Show raw terminal output in chat messages */
  showRawTerminalOutput: boolean;

  /** Enable typing indicator when agent is processing */
  enableTypingIndicator: boolean;

  /** Maximum number of messages to keep in history */
  maxMessageHistory: number;

  /** Auto-scroll to newest messages */
  autoScrollToBottom: boolean;

  /** Show timestamps on messages */
  showTimestamps: boolean;
}

/**
 * Skills system settings
 */
export interface SkillsSettings {
  /** Custom skills directory path */
  skillsDirectory: string;

  /** Enable browser automation capabilities */
  enableBrowserAutomation: boolean;

  /** Browser runtime profile used when generating MCP browser config */
  browserProfile?: {
    headless: boolean;
    stealth: boolean;
    humanDelayMinMs: number;
    humanDelayMaxMs: number;
  };

  /** Enable script execution */
  enableScriptExecution: boolean;

  /** Timeout for skill execution in milliseconds */
  skillExecutionTimeoutMs: number;
}

// ============================================================================
// API Key Management Types
// ============================================================================

/**
 * Supported AI provider names for API key management.
 *
 * Note: 'deepseek' is served via the OpenAI-compatible endpoint at
 * https://api.deepseek.com/v1, but is configured as a distinct provider
 * so users can save a separate API key in Settings. See
 * services/agent/crewly-agent/model-manager.ts for the runtime wiring.
 */
export type ApiKeyProvider =
  | 'gemini'
  | 'anthropic'
  | 'openai'
  | 'deepseek'
  | 'qwen'
  | 'kimi'
  | 'glm'
  | 'minimax'
  | 'openrouter';

/**
 * Array of all valid API key providers
 */
export const API_KEY_PROVIDERS: readonly ApiKeyProvider[] = [
  'gemini',
  'anthropic',
  'openai',
  'deepseek',
  'qwen',
  'kimi',
  'glm',
  'minimax',
  'openrouter',
] as const;

/**
 * Environment variable names for each provider's API key
 */
export const API_KEY_ENV_VARS: Record<ApiKeyProvider, string[]> = {
  gemini: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  qwen: ['QWEN_API_KEY'],
  kimi: ['KIMI_API_KEY'],
  glm: ['GLM_API_KEY'],
  minimax: ['MINIMAX_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
} as const;

/**
 * Hosted open-model providers served through an OpenAI-compatible endpoint.
 * Each one has a base URL the user may override in Settings (regions differ;
 * Qwen has no default because its URL contains the account's workspace id).
 * Must stay in step with packages/crewly-agent/src/runtime/openai-compatible-presets.ts
 * (a test compares the two).
 */
export const COMPATIBLE_BASE_URL_ENV_VARS: Readonly<Record<string, string>> = {
  qwen: 'QWEN_BASE_URL',
  kimi: 'KIMI_BASE_URL',
  glm: 'GLM_BASE_URL',
  minimax: 'MINIMAX_BASE_URL',
  openrouter: 'OPENROUTER_BASE_URL',
};

/**
 * Default base URL per hosted open-model provider (null: the user must enter
 * one). Mirrors the runtime preset table; a test compares the two.
 */
export const COMPATIBLE_DEFAULT_BASE_URLS: Readonly<Record<string, string | null>> = {
  qwen: null,
  kimi: 'https://api.moonshot.ai/v1',
  glm: 'https://api.z.ai/api/paas/v4',
  minimax: 'https://api.minimax.io/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

/**
 * Configuration for an API key override at runtime or skill level
 */
export interface ApiKeyConfig {
  /** The actual API key value (encrypted at rest) */
  key: string;

  /** Whether this uses the global key or a custom override */
  source: 'global' | 'custom';
}

/**
 * Key sync switch (CREW-1393). Off by default: a machine with no sync works
 * exactly as before.
 */
export interface KeySyncSettings {
  /** True once the owner turned key sync on for this machine */
  enabled: boolean;
}

/**
 * API Keys settings with global keys and per-level overrides
 *
 * Override resolution order: skill → runtime → global → env var fallback
 */
export interface ApiKeysSettings {
  /** Global API keys available system-wide */
  global: {
    gemini?: string;
    anthropic?: string;
    openai?: string;
    deepseek?: string;
    qwen?: string;
    kimi?: string;
    glm?: string;
    minimax?: string;
    openrouter?: string;
  };

  /** Per-runtime API key overrides (e.g. "gemini-cli", "crewly-agent") */
  runtimeOverrides?: {
    [runtimeType: string]: {
      gemini?: ApiKeyConfig;
      anthropic?: ApiKeyConfig;
      openai?: ApiKeyConfig;
      deepseek?: ApiKeyConfig;
      qwen?: ApiKeyConfig;
      kimi?: ApiKeyConfig;
      glm?: ApiKeyConfig;
      minimax?: ApiKeyConfig;
      openrouter?: ApiKeyConfig;
    };
  };

  /** Per-skill API key overrides (e.g. "nano-banana-image") */
  skillOverrides?: {
    [skillName: string]: {
      gemini?: ApiKeyConfig;
      anthropic?: ApiKeyConfig;
      openai?: ApiKeyConfig;
      deepseek?: ApiKeyConfig;
      qwen?: ApiKeyConfig;
      kimi?: ApiKeyConfig;
      glm?: ApiKeyConfig;
      minimax?: ApiKeyConfig;
      openrouter?: ApiKeyConfig;
    };
  };
}

/**
 * Context for resolving an API key through the override chain
 */
export interface ApiKeyResolutionContext {
  /** Runtime type requesting the key (e.g. "gemini-cli", "crewly-agent") */
  runtime?: string;

  /** Skill name requesting the key (e.g. "nano-banana-image") */
  skill?: string;
}

/**
 * Complete Crewly settings
 */
export interface CrewlySettings {
  /** General application settings */
  general: GeneralSettings;

  /** Chat interface settings */
  chat: ChatSettings;

  /** Skills system settings */
  skills: SkillsSettings;

  /** API key management settings */
  apiKeys?: ApiKeysSettings;

  /** Settings API key sync across machines (CREW-1393); off unless the owner turned it on */
  keySync?: KeySyncSettings;

}

/**
 * Partial settings for updates
 */
export interface UpdateSettingsInput {
  /** Partial general settings */
  general?: Partial<GeneralSettings>;

  /** Partial chat settings */
  chat?: Partial<ChatSettings>;

  /** Partial skills settings */
  skills?: Partial<SkillsSettings>;

  /** Partial API keys settings */
  apiKeys?: Partial<ApiKeysSettings>;

  /** Partial key sync settings */
  keySync?: Partial<KeySyncSettings>;

}

/**
 * Settings validation result
 */
export interface SettingsValidationResult {
  /** Whether the settings are valid */
  valid: boolean;

  /** Array of validation error messages */
  errors: string[];
}

// ============================================================================
// Settings Constants
// ============================================================================

/**
 * Minimum values for numeric settings
 */
export const SETTINGS_CONSTRAINTS = {
  MIN_CHECK_IN_INTERVAL: 1,
  MIN_MAX_CONCURRENT_AGENTS: 1,
  MIN_MAX_MESSAGE_HISTORY: 10,
  MIN_SKILL_EXECUTION_TIMEOUT: 1000,
} as const;

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Type guard to check if a string is a valid AI runtime
 *
 * @param value - The string to check
 * @returns True if the value is a valid AI runtime
 *
 * @example
 * ```typescript
 * if (isValidAIRuntime(input)) {
 *   // input is typed as AIRuntime
 * }
 * ```
 */
export function isValidAIRuntime(value: string): value is AIRuntime {
  return AI_RUNTIMES.includes(value as AIRuntime);
}

/**
 * Get default settings with all sensible values
 *
 * @returns Complete Crewly settings with default values
 *
 * @example
 * ```typescript
 * const defaults = getDefaultSettings();
 * console.log(defaults.general.defaultRuntime); // 'claude-code'
 * ```
 */
export function getDefaultSettings(): CrewlySettings {
  return {
    general: {
      defaultRuntime: 'claude-code',
      autoStartOrchestrator: true,
      autoRecoverHungOrchestrator: true,
      checkInIntervalMinutes: 5,
      maxConcurrentAgents: 10,
      verboseLogging: false,
      autoResumeOnRestart: true,
      announceOnBoot: true,
      autoUpdate: true,
      keepAwakeOnPower: true,
      freshConversationPerTask: true,
      usageAuditReminders: true,
      teamRetro: true,
      runtimeCommands: {
        'claude-code': 'claude --dangerously-skip-permissions',
        'gemini-cli': 'gemini --yolo',
        'codex-cli': 'codex -a never -s danger-full-access',
        // `--auto` approves every permission request that is not explicitly
        // denied in opencode.json — the OpenCode equivalent of the danger /
        // yolo flags above (issue #306).
        'opencode-cli': 'opencode --auto',
        // Approves tool calls and file edits; the Gemini API key provider is
        // forced separately (specs/antigravity-runtime.md).
        'antigravity-cli': ANTIGRAVITY_CONSTANTS.LAUNCH_COMMAND,
        // The managed external binary (PR #599). NOT 'crewly-agent-in-process'
        // — that stale sentinel shelled out to a non-existent command and
        // exited 127 (issue #693).
        'crewly-agent': CREWLY_AGENT_MANAGED_COMMAND,
      },
      agentIdleTimeoutMinutes: 30,
      pressureMaxRunningAgents: 6,
      pressureIdleTimeoutMinutes: 10,
      enableProactiveCompact: false,
      enableThresholdCompact: false,
      enableSelfEvolution: false,
      tokenTracking: false,
      enableAuditor: false,
      autonomyTickIntervalMinutes: 5,
    },
    chat: {
      showRawTerminalOutput: false,
      enableTypingIndicator: true,
      maxMessageHistory: 1000,
      autoScrollToBottom: true,
      showTimestamps: true,
    },
    skills: {
      skillsDirectory: '',
      enableBrowserAutomation: true,
      browserProfile: {
        headless: true,
        stealth: false,
        humanDelayMinMs: 300,
        humanDelayMaxMs: 1200,
      },
      enableScriptExecution: true,
      skillExecutionTimeoutMs: 60000,
    },
    apiKeys: {
      global: {},
      runtimeOverrides: {},
      skillOverrides: {},
    },
    keySync: { enabled: false },
  };
}

/**
 * Validate settings and return validation result
 *
 * @param settings - The settings to validate
 * @returns Validation result with valid flag and any errors
 *
 * @example
 * ```typescript
 * const result = validateSettings(settings);
 * if (!result.valid) {
 *   console.error('Validation errors:', result.errors);
 * }
 * ```
 */
export function validateSettings(settings: CrewlySettings): SettingsValidationResult {
  const errors: string[] = [];

  // Validate general settings
  if (!isValidAIRuntime(settings.general.defaultRuntime)) {
    errors.push(`Invalid default runtime: ${settings.general.defaultRuntime}`);
  }

  if (typeof settings.general.autoStartOrchestrator !== 'boolean') {
    errors.push('autoStartOrchestrator must be a boolean');
  }

  if (typeof settings.general.autoResumeOnRestart !== 'boolean') {
    errors.push('autoResumeOnRestart must be a boolean');
  }

  if (settings.general.autoUpdate !== undefined && typeof settings.general.autoUpdate !== 'boolean') {
    errors.push('autoUpdate must be a boolean');
  }

  if (settings.general.keepAwakeOnPower !== undefined && typeof settings.general.keepAwakeOnPower !== 'boolean') {
    errors.push('keepAwakeOnPower must be a boolean');
  }

  if (settings.general.freshConversationPerTask !== undefined && typeof settings.general.freshConversationPerTask !== 'boolean') {
    errors.push('freshConversationPerTask must be a boolean');
  }

  if (settings.general.agentPermissionLevel !== undefined && !['full', 'ask-risky', 'ask-all'].includes(settings.general.agentPermissionLevel)) {
    errors.push('agentPermissionLevel must be full, ask-risky or ask-all');
  }

  if (settings.general.usageAuditReminders !== undefined && typeof settings.general.usageAuditReminders !== 'boolean') {
    errors.push('usageAuditReminders must be a boolean');
  }

  if (settings.general.ollamaBaseUrl !== undefined && settings.general.ollamaBaseUrl !== '') {
    if (typeof settings.general.ollamaBaseUrl !== 'string') {
      errors.push('ollamaBaseUrl must be a string');
    } else {
      try {
        const parsed = new URL(settings.general.ollamaBaseUrl.trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          errors.push('ollamaBaseUrl must use http:// or https://');
        }
      } catch {
        errors.push('ollamaBaseUrl must be a valid URL');
      }
    }
  }
  if (settings.general.compatibleBaseUrls !== undefined) {
    const urls = settings.general.compatibleBaseUrls;
    if (typeof urls !== 'object' || urls === null || Array.isArray(urls)) {
      errors.push('compatibleBaseUrls must be an object');
    } else {
      for (const [provider, value] of Object.entries(urls)) {
        if (!(provider in COMPATIBLE_BASE_URL_ENV_VARS)) {
          errors.push(`compatibleBaseUrls has an unknown provider '${provider}'`);
          continue;
        }
        if (value === '' || value === undefined) continue;
        if (typeof value !== 'string') {
          errors.push(`compatibleBaseUrls.${provider} must be a string`);
          continue;
        }
        try {
          const parsed = new URL(value.trim());
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            errors.push(`compatibleBaseUrls.${provider} must use http:// or https://`);
          }
        } catch {
          errors.push(`compatibleBaseUrls.${provider} must be a valid URL`);
        }
      }
    }
  }
  if (settings.general.teamRetro !== undefined && typeof settings.general.teamRetro !== 'boolean') {
    errors.push('teamRetro must be a boolean');
  }

  if (settings.general.checkInIntervalMinutes < SETTINGS_CONSTRAINTS.MIN_CHECK_IN_INTERVAL) {
    errors.push(`Check-in interval must be at least ${SETTINGS_CONSTRAINTS.MIN_CHECK_IN_INTERVAL} minute`);
  }

  if (settings.general.maxConcurrentAgents < SETTINGS_CONSTRAINTS.MIN_MAX_CONCURRENT_AGENTS) {
    errors.push(`Max concurrent agents must be at least ${SETTINGS_CONSTRAINTS.MIN_MAX_CONCURRENT_AGENTS}`);
  }

  if (typeof settings.general.agentIdleTimeoutMinutes === 'number' && settings.general.agentIdleTimeoutMinutes < 0) {
    errors.push('agentIdleTimeoutMinutes must be >= 0 (0 disables idle suspension)');
  }

  if (typeof settings.general.pressureMaxRunningAgents === 'number' && settings.general.pressureMaxRunningAgents < 1) {
    errors.push('pressureMaxRunningAgents must be >= 1');
  }

  if (typeof settings.general.pressureIdleTimeoutMinutes === 'number' && settings.general.pressureIdleTimeoutMinutes < 0) {
    errors.push('pressureIdleTimeoutMinutes must be >= 0');
  }

  if (typeof settings.general.autonomyTickIntervalMinutes !== 'number' || settings.general.autonomyTickIntervalMinutes < 0) {
    errors.push('autonomyTickIntervalMinutes must be a number >= 0 (0 disables the polling tick — events still fire)');
  }

  if (typeof settings.general.enableProactiveCompact !== 'boolean') {
    errors.push('enableProactiveCompact must be a boolean');
  }

  if (typeof settings.general.enableThresholdCompact !== 'boolean') {
    errors.push('enableThresholdCompact must be a boolean');
  }

  if (typeof settings.general.enableSelfEvolution !== 'undefined' && typeof settings.general.enableSelfEvolution !== 'boolean') {
    errors.push('enableSelfEvolution must be a boolean');
  }

  // Validate runtimeCommands
  if (settings.general.runtimeCommands) {
    for (const runtime of AI_RUNTIMES) {
      const cmd = settings.general.runtimeCommands[runtime];
      if (typeof cmd !== 'string' || cmd.trim().length === 0) {
        errors.push(`Runtime command for ${runtime} must be a non-empty string`);
      }
    }
  }

  // Validate chat settings
  if (settings.chat.maxMessageHistory < SETTINGS_CONSTRAINTS.MIN_MAX_MESSAGE_HISTORY) {
    errors.push(`Max message history must be at least ${SETTINGS_CONSTRAINTS.MIN_MAX_MESSAGE_HISTORY}`);
  }

  // Validate skills settings
  if (settings.skills.skillExecutionTimeoutMs < SETTINGS_CONSTRAINTS.MIN_SKILL_EXECUTION_TIMEOUT) {
    errors.push(`Skill execution timeout must be at least ${SETTINGS_CONSTRAINTS.MIN_SKILL_EXECUTION_TIMEOUT}ms`);
  }

  if (settings.skills.browserProfile) {
    if (typeof settings.skills.browserProfile.headless !== 'boolean') {
      errors.push('skills.browserProfile.headless must be a boolean');
    }
    if (typeof settings.skills.browserProfile.stealth !== 'boolean') {
      errors.push('skills.browserProfile.stealth must be a boolean');
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Deep merge settings with partial updates
 *
 * Creates a new settings object without modifying the originals.
 *
 * @param existing - The existing settings
 * @param updates - Partial updates to apply
 * @returns New settings object with updates applied
 *
 * @example
 * ```typescript
 * const updated = mergeSettings(current, {
 *   general: { defaultRuntime: 'gemini-cli' },
 * });
 * ```
 */
export function mergeSettings(
  existing: CrewlySettings,
  updates: UpdateSettingsInput
): CrewlySettings {
  const existingApiKeys = existing.apiKeys ?? { global: {} };
  // A masked value (`••••••••abcd`) is what GET /api/settings showed, sent
  // back by a client that saved the whole object: keep the stored key
  // instead of overwriting it with its mask (#1012).
  const updatedApiKeys = updates.apiKeys ? restoreMaskedApiKeys(existingApiKeys, updates.apiKeys) : undefined;

  // Deep merge runtimeCommands with defaults so new runtimes (e.g. crewly-agent)
  // always have commands even when loaded from old settings files.
  const defaultRuntimeCommands = getDefaultSettings().general.runtimeCommands;
  const mergedRuntimeCommands = {
    ...defaultRuntimeCommands,
    ...existing.general.runtimeCommands,
    ...updates.general?.runtimeCommands,
  };

  return {
    general: { ...existing.general, ...updates.general, runtimeCommands: mergedRuntimeCommands },
    chat: { ...existing.chat, ...updates.chat },
    skills: { ...existing.skills, ...updates.skills },
    apiKeys: updatedApiKeys
      ? {
          global: { ...existingApiKeys.global, ...updatedApiKeys.global },
          runtimeOverrides: { ...existingApiKeys.runtimeOverrides, ...updatedApiKeys.runtimeOverrides },
          skillOverrides: { ...existingApiKeys.skillOverrides, ...updatedApiKeys.skillOverrides },
        }
      : existingApiKeys,
    ...(existing.keySync || updates.keySync
      ? { keySync: { enabled: false, ...existing.keySync, ...updates.keySync } }
      : {}),
  };
}

/**
 * Check if a partial settings object has any defined values
 *
 * @param settings - The partial settings to check
 * @returns True if any section has defined values
 */
export function hasSettingsUpdates(settings: UpdateSettingsInput): boolean {
  if (settings.general && Object.keys(settings.general).length > 0) {
    return true;
  }
  if (settings.chat && Object.keys(settings.chat).length > 0) {
    return true;
  }
  if (settings.skills && Object.keys(settings.skills).length > 0) {
    return true;
  }
  if (settings.apiKeys && Object.keys(settings.apiKeys).length > 0) {
    return true;
  }
  if (settings.keySync && Object.keys(settings.keySync).length > 0) {
    return true;
  }
  return false;
}

/**
 * Check if a string is a valid API key provider
 *
 * @param value - The string to check
 * @returns True if the value is a valid API key provider
 */
export function isValidApiKeyProvider(value: string): value is ApiKeyProvider {
  return API_KEY_PROVIDERS.includes(value as ApiKeyProvider);
}

/** The character masked API keys are made of (see {@link maskApiKey}). */
export const API_KEY_MASK_CHAR = '•';

/**
 * Whether a value is a masked API key as {@link maskApiKey} produces it,
 * not a real key. Real provider keys never start with `•`.
 *
 * @param value - Candidate key
 * @returns True for a mask
 *
 * @example
 * isMaskedApiKey('••••••••abcd') // true
 * isMaskedApiKey('sk-live-abcd') // false
 */
export function isMaskedApiKey(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(API_KEY_MASK_CHAR.repeat(4));
}

/**
 * Replace every masked key in an API-keys update with the stored key for
 * the same slot (global, runtime override, skill override). A masked value
 * with nothing stored behind it is dropped. The input is not modified.
 *
 * @param existing - Stored API keys
 * @param update - Incoming partial update
 * @returns The update with real keys only
 */
export function restoreMaskedApiKeys(
  existing: ApiKeysSettings,
  update: Partial<ApiKeysSettings>,
): Partial<ApiKeysSettings> {
  const result: Partial<ApiKeysSettings> = { ...update };

  if (update.global) {
    const global: ApiKeysSettings['global'] = { ...update.global };
    for (const provider of API_KEY_PROVIDERS) {
      if (!isMaskedApiKey(global[provider])) continue;
      const stored = existing.global?.[provider];
      if (stored) global[provider] = stored;
      else delete global[provider];
    }
    result.global = global;
  }

  for (const field of ['runtimeOverrides', 'skillOverrides'] as const) {
    const incoming = update[field];
    if (!incoming) continue;
    const restored: NonNullable<ApiKeysSettings[typeof field]> = {};
    for (const [scope, overrides] of Object.entries(incoming)) {
      const copy = { ...overrides };
      for (const provider of API_KEY_PROVIDERS) {
        const config = copy[provider];
        if (!config || !isMaskedApiKey(config.key)) continue;
        copy[provider] = { ...config, key: existing[field]?.[scope]?.[provider]?.key ?? '' };
      }
      restored[scope] = copy;
    }
    result[field] = restored;
  }

  return result;
}

/**
 * Mask an API key for safe display, showing only the last 4 characters
 *
 * @param key - The API key to mask
 * @returns Masked key string (e.g. "••••••••abcd")
 */
export function maskApiKey(key: string): string {
  if (!key || key.length <= 4) {
    return API_KEY_MASK_CHAR.repeat(4);
  }
  return API_KEY_MASK_CHAR.repeat(8) + key.slice(-4);
}

/**
 * Resolve an API key through the override chain: skill → runtime → global → env var
 *
 * @param provider - The API key provider
 * @param apiKeysSettings - The API keys settings
 * @param context - Resolution context with optional runtime and skill
 * @returns The resolved API key or undefined if not found
 */
export function resolveApiKey(
  provider: ApiKeyProvider,
  apiKeysSettings: ApiKeysSettings | undefined,
  context?: ApiKeyResolutionContext
): string | undefined {
  // 1. Check skill-level override
  if (context?.skill && apiKeysSettings?.skillOverrides?.[context.skill]) {
    const override = apiKeysSettings.skillOverrides[context.skill][provider];
    if (override && override.source === 'custom' && override.key) {
      return override.key;
    }
  }

  // 2. Check runtime-level override
  if (context?.runtime && apiKeysSettings?.runtimeOverrides?.[context.runtime]) {
    const override = apiKeysSettings.runtimeOverrides[context.runtime][provider];
    if (override && override.source === 'custom' && override.key) {
      return override.key;
    }
  }

  // 3. Check global setting
  if (apiKeysSettings?.global?.[provider]) {
    return apiKeysSettings.global[provider];
  }

  // 4. Fall back to environment variable
  const envVarNames = API_KEY_ENV_VARS[provider];
  for (const envVar of envVarNames) {
    const value = process.env[envVar];
    if (value) {
      return value;
    }
  }

  return undefined;
}

/**
 * Create a masked copy of API keys settings for safe API responses
 *
 * @param apiKeys - The API keys settings to mask
 * @returns Masked copy safe for API responses
 */
export function maskApiKeysSettings(apiKeys: ApiKeysSettings): ApiKeysSettings {
  const masked: ApiKeysSettings = { global: {}, runtimeOverrides: {}, skillOverrides: {} };

  // Mask global keys
  for (const provider of API_KEY_PROVIDERS) {
    if (apiKeys.global[provider]) {
      masked.global[provider] = maskApiKey(apiKeys.global[provider]!);
    }
  }

  // Mask runtime overrides
  if (apiKeys.runtimeOverrides) {
    for (const [runtime, overrides] of Object.entries(apiKeys.runtimeOverrides)) {
      masked.runtimeOverrides![runtime] = {};
      for (const provider of API_KEY_PROVIDERS) {
        if (overrides[provider]) {
          masked.runtimeOverrides![runtime][provider] = {
            ...overrides[provider]!,
            key: overrides[provider]!.key ? maskApiKey(overrides[provider]!.key) : '',
          };
        }
      }
    }
  }

  // Mask skill overrides
  if (apiKeys.skillOverrides) {
    for (const [skill, overrides] of Object.entries(apiKeys.skillOverrides)) {
      masked.skillOverrides![skill] = {};
      for (const provider of API_KEY_PROVIDERS) {
        if (overrides[provider]) {
          masked.skillOverrides![skill][provider] = {
            ...overrides[provider]!,
            key: overrides[provider]!.key ? maskApiKey(overrides[provider]!.key) : '',
          };
        }
      }
    }
  }

  return masked;
}

/**
 * Get the display name for an AI runtime
 *
 * @param runtime - The AI runtime
 * @returns Human-readable display name
 */
export function getAIRuntimeDisplayName(runtime: AIRuntime): string {
  switch (runtime) {
    case 'claude-code':
      return 'Claude Code';
    case 'gemini-cli':
      return 'Gemini CLI';
    case 'codex-cli':
      return 'Codex CLI';
    case 'opencode-cli':
      return 'OpenCode CLI';
    case 'antigravity-cli':
      return 'Antigravity CLI';
    case 'crewly-agent':
      return brandText('Crewly Agent');
    default:
      return runtime;
  }
}
