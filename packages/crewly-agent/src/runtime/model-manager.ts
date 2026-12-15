/**
 * Crewly Agent Model Manager
 *
 * Multi-provider model factory that creates AI SDK model instances
 * from configuration. Supports Anthropic, OpenAI, Google, DeepSeek, and
 * Ollama providers.
 *
 * API keys for cloud providers are resolved through the settings service
 * (skill → runtime → global → env var) and injected into process.env so the
 * provider SDKs can pick them up:
 * - ANTHROPIC_API_KEY
 * - OPENAI_API_KEY
 * - GOOGLE_GENERATIVE_AI_API_KEY
 * - DEEPSEEK_API_KEY (DeepSeek; served via OpenAI-compatible API)
 *
 * Ollama runs locally and does not require an API key.
 * Configure the Ollama base URL via OLLAMA_BASE_URL (default: http://localhost:11434).
 *
 * @module services/agent/crewly-agent/model-manager
 */

import type { LanguageModel } from 'ai';
import { type ModelConfig, type ModelProvider, CREWLY_AGENT_DEFAULTS } from './types.js';
/**
 * Standalone runtime resolves API keys from environment variables only — it
 * does not depend on OSS's settings service. Anyone running this binary on
 * a user machine sets keys via env (.env, shell profile, or the harness that
 * spawns the process), keeping the runtime credential-isolated.
 *
 * OSS-side bridging code can still pre-set env vars before spawning the
 * subprocess, which gives users the same "configure key in UI" experience
 * without coupling the runtime to OSS internals.
 */
type ApiKeyProvider = 'gemini' | 'anthropic' | 'openai' | 'deepseek' | ProviderId;

interface SettingsServiceLike {
  getApiKey(provider: ApiKeyProvider, context: { runtime: string }): Promise<string | null>;
}

function getSettingsService(): SettingsServiceLike {
  return {
    getApiKey: async (provider) => {
      switch (provider) {
        case 'gemini':
          return process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? process.env.GEMINI_API_KEY ?? null;
        case 'anthropic':
          return process.env.ANTHROPIC_API_KEY ?? null;
        case 'openai':
          return process.env.OPENAI_API_KEY ?? null;
        case 'deepseek':
          return process.env.DEEPSEEK_API_KEY ?? null;
        default:
          return isOpenAiCompatibleProvider(provider)
            ? process.env[OPENAI_COMPATIBLE_PRESETS[provider].apiKeyEnvVar] ?? null
            : null;
      }
    },
  };
}
import {
  OPENAI_COMPATIBLE_PRESETS,
  isOpenAiCompatibleProvider,
  resolveCompatibleBaseUrl,
  type ProviderId,
} from './openai-compatible-presets.js';
import { makeReasoningPassbackFetch, type ReasoningStore } from './reasoning-passback-fetch.js';
import { teeAndParse, type ParsedDeepseekSse } from './deepseek-sse-transform.js';
import { deepseekTurnKey, prepareDeepseekRequestBody } from './deepseek-models.js';

/**
 * Base URL for DeepSeek's OpenAI-compatible chat completions endpoint.
 * DeepSeek implements /chat/completions only — not /responses — so we
 * must route via the `.chat(modelId)` factory of @ai-sdk/openai's
 * createOpenAI() return value. Extracted per CLAUDE.md no-hardcoded-values rule.
 */
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';

/** Most DeepSeek turns whose reasoning is kept for pass-back; older ones are dropped. */
export const MAX_DEEPSEEK_REASONING_TURNS = 500;

/**
 * Normalize a user-supplied Ollama URL to its OpenAI-compatible `/v1` base URL.
 *
 * Accepts bare host (`http://localhost:11434`), legacy native path
 * (`http://localhost:11434/api`), or an explicit OpenAI-compatible URL
 * (`http://10.0.0.167:11434/v1`). Trailing slashes are stripped.
 *
 * @param rawUrl - Configured `OLLAMA_BASE_URL` or undefined
 * @returns Normalized base URL ending in `/v1`
 */
export function normalizeOllamaBaseUrl(rawUrl?: string): string {
  const trimmed = (rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return CREWLY_AGENT_DEFAULTS.OLLAMA_BASE_URL;
  if (trimmed.endsWith('/v1')) return trimmed;
  if (trimmed.endsWith('/api')) return `${trimmed.slice(0, -4)}/v1`;
  return `${trimmed}/v1`;
}

/**
 * A mistake in the user's configuration (missing key or base URL), as opposed to a
 * failure to load a provider package. Shown to the user exactly as written.
 */
class ProviderConfigError extends Error {}

/**
 * Factory for creating AI SDK language model instances from configuration.
 *
 * Uses dynamic imports to avoid loading provider SDKs that aren't needed,
 * keeping the startup cost minimal when only one provider is used.
 *
 * @example
 * ```typescript
 * const manager = new ModelManager();
 * const model = await manager.getModel({ provider: 'anthropic', modelId: 'claude-sonnet-4-20250514' });
 * ```
 */
export class ModelManager {
  /** Cached provider module references keyed by provider (plus baseURL when dynamic) */
  private providerCache = new Map<string, (modelId: string) => LanguageModel>();

  /**
   * Per-instance buffer of parsed DeepSeek-R1 reasoning_content from in-flight
   * and recently-completed HTTP calls. Each `streamText` call to a DeepSeek
   * model triggers one or more fetch calls (one per agentic step); each fetch
   * appends its parsed reasoning to this buffer. Consumer (agent-runner) reads
   * via `consumeDeepseekReasoning()` after `await streamResult` and the buffer
   * resets to `''` on read.
   *
   * **Concurrency:** AgentRunner uses one ModelManager per session and calls
   * streamText serially per session (the rate limiter enforces this).
   * Cross-session concurrency is not a concern because each AgentRunner gets
   * its own ModelManager via `new ModelManager()` in the constructor.
   */
  private deepseekReasoningBuffer = '';

  /** Reasoning to send back to OpenAI-compatible vendors, keyed by tool call id. */
  private reasoningStore: ReasoningStore = new Map();

  /** Reasoning captured from finished responses, keyed by assistant turn (see deepseekTurnKey). */
  private deepseekReasoningByTurn = new Map<string, string>();

  /** Responses whose turn has not been stored yet; settled before the next request is built. */
  private deepseekPendingTurns: ParsedDeepseekSse[] = [];

  /** Tracks in-flight parsed-SSE handles so we can wait for drain on consume. */
  private deepseekParsedHandles: ParsedDeepseekSse[] = [];

  /**
   * Get an AI SDK language model instance for the given configuration.
   *
   * Resolves API keys from settings (with override chain) and injects them
   * into the environment before creating the model, so provider SDKs can find them.
   *
   * @param config - Model configuration specifying provider and model ID
   * @returns AI SDK LanguageModel instance ready for use with generateText
   * @throws Error if the provider is unknown or the SDK is not installed
   */
  async getModel(config: ModelConfig = CREWLY_AGENT_DEFAULTS.DEFAULT_MODEL): Promise<LanguageModel> {
    // Ensure the provider's API key is in the environment from settings
    await this.ensureApiKeyInEnv(config.provider);

    const providerFn = await this.getProviderFunction(config.provider);
    return providerFn(config.modelId);
  }

  /**
   * Get provider function, using cache for repeated calls.
   *
   * @param provider - Provider name
   * @returns Function that creates a model from a model ID string
   */
  private async getProviderFunction(provider: ModelProvider): Promise<(modelId: string) => LanguageModel> {
    const cacheKey = isOpenAiCompatibleProvider(provider)
      ? `${provider}:${process.env[OPENAI_COMPATIBLE_PRESETS[provider].baseUrlEnvVar] ?? ''}:${process.env[OPENAI_COMPATIBLE_PRESETS[provider].apiKeyEnvVar] ?? ''}`
      : provider === 'ollama'
        ? `ollama:${normalizeOllamaBaseUrl(process.env.OLLAMA_BASE_URL)}:${process.env.OLLAMA_API_KEY ?? ''}`
        : provider;
    const cached = this.providerCache.get(cacheKey);
    if (cached) return cached;

    let providerFn: (modelId: string) => LanguageModel;

    try {
      switch (provider) {
        case 'anthropic': {
          const { anthropic } = await import('@ai-sdk/anthropic');
          providerFn = (modelId: string) => anthropic(modelId);
          break;
        }
        case 'openai': {
          const { openai } = await import('@ai-sdk/openai');
          providerFn = (modelId: string) => openai(modelId);
          break;
        }
        case 'google': {
          const { google } = await import('@ai-sdk/google');
          providerFn = (modelId: string) => google(modelId);
          break;
        }
        case 'ollama': {
          // Route Ollama through its OpenAI-compatible /v1/chat/completions
          // endpoint via @ai-sdk/openai. The legacy `ollama-ai-provider` v1
          // package only implements LanguageModelV1 and fails under AI SDK v6.
          // Must use `.chat(modelId)` (not the bare factory which hits /responses).
          const { createOpenAI } = await import('@ai-sdk/openai');
          const baseURL = normalizeOllamaBaseUrl(process.env.OLLAMA_BASE_URL);
          const customFetch = this.makeDeepseekFetch();
          const ollamaProvider = createOpenAI({
            baseURL,
            apiKey: process.env.OLLAMA_API_KEY || 'ollama',
            fetch: customFetch as unknown as typeof globalThis.fetch,
          });
          providerFn = (modelId: string) => ollamaProvider.chat(modelId);
          break;
        }
        case 'deepseek': {
          // DeepSeek API is OpenAI-compatible — reuse the OpenAI SDK with a custom baseURL.
          // IMPORTANT: must call deepseekProvider.chat(modelId), NOT deepseekProvider(modelId).
          // The bare function-call form on @ai-sdk/openai >=3.x routes to /responses, which
          // DeepSeek does not implement — it only exposes /chat/completions. The .chat factory
          // forces the chat-completions path. See PR #400 review for full trace.
          //
          // **I2 — reasoning_content extraction:**
          // Pass a custom `fetch` that tees the SSE response body. One branch flows
          // through to AI SDK unmodified (zero impact on existing behavior); the other
          // branch is parsed for `delta.reasoning_content` text and accumulated into
          // `this.deepseekReasoningBuffer`, which agent-runner consumes after
          // streamResult drains. See deepseek-sse-transform.ts for the parser.
          const { createOpenAI } = await import('@ai-sdk/openai');
          const customFetch = this.makeDeepseekFetch(true);
          const deepseekProvider = createOpenAI({
            baseURL: DEEPSEEK_BASE_URL,
            apiKey: process.env.DEEPSEEK_API_KEY,
            fetch: customFetch as unknown as typeof globalThis.fetch,
          });
          providerFn = (modelId: string) => deepseekProvider.chat(modelId);
          break;
        }
        default: {
          if (!isOpenAiCompatibleProvider(provider)) {
            throw new Error(`Unknown model provider: ${provider}`);
          }
          // Generic OpenAI-compatible vendor (Qwen, Kimi, GLM, MiniMax, OpenRouter).
          const preset = OPENAI_COMPATIBLE_PRESETS[provider];
          const apiKey = process.env[preset.apiKeyEnvVar];
          if (!apiKey) {
            throw new ProviderConfigError(`${preset.label} API key is not set. Add it in Settings > API keys (${preset.apiKeyEnvVar}).`);
          }
          let baseURL: string;
          try {
            baseURL = resolveCompatibleBaseUrl(provider);
          } catch (cause) {
            throw new ProviderConfigError(cause instanceof Error ? cause.message : String(cause));
          }
          const { createOpenAI } = await import('@ai-sdk/openai');
          const compat = createOpenAI({
            baseURL,
            apiKey,
            fetch: makeReasoningPassbackFetch(this.reasoningStore),
          });
          providerFn = (modelId: string) => compat.chat(modelId);
        }
      }
    } catch (error) {
      if (error instanceof ProviderConfigError) {
        throw new Error(error.message);
      }
      if (error instanceof Error && error.message.startsWith('Unknown model provider:')) {
        throw error;
      }
      throw new Error(
        `Failed to load provider SDK for '${provider}'. Is the package installed? ` +
        `Original error: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    this.providerCache.set(cacheKey, providerFn);
    return providerFn;
  }

  /**
   * Check which providers have API keys configured (settings + env vars).
   *
   * @returns Object indicating which providers are available
   */
  async getAvailableProviders(): Promise<Record<ModelProvider, boolean>> {
    const settingsService = getSettingsService();
    const context = { runtime: 'crewly-agent' };

    const compatKeys = await Promise.all(
      (Object.keys(OPENAI_COMPATIBLE_PRESETS) as ProviderId[]).map(
        async (p) => [p, !!(await settingsService.getApiKey(p, context))] as const,
      ),
    );
    const [geminiKey, anthropicKey, openaiKey, deepseekKey] = await Promise.all([
      settingsService.getApiKey('gemini', context),
      settingsService.getApiKey('anthropic', context),
      settingsService.getApiKey('openai', context),
      settingsService.getApiKey('deepseek', context),
    ]);

    return {
      anthropic: !!anthropicKey,
      openai: !!openaiKey,
      google: !!geminiKey,
      ollama: true, // Ollama runs locally, always "available" if installed
      deepseek: !!deepseekKey,
      ...(Object.fromEntries(compatKeys) as Record<ProviderId, boolean>),
    };
  }

  /**
   * Map model provider name to API key provider name.
   * Only applicable for cloud providers wired through the settings service
   * (anthropic, openai, google, deepseek). Ollama runs locally and is
   * excluded.
   *
   * @param provider - Cloud model provider
   * @returns Corresponding ApiKeyProvider name
   */
  private static providerToApiKeyProvider(provider: Exclude<ModelProvider, 'ollama'>): ApiKeyProvider {
    return provider === 'google' ? 'gemini' : provider;
  }

  /**
   * Ensure the API key for a provider is available in process.env
   * by resolving it from settings if not already present.
   *
   * No-op for 'ollama' (runs locally, no key required). All other providers —
   * including 'deepseek' — flow through the settings service so users can
   * configure them from the UI without touching env vars.
   *
   * @param provider - The model provider
   */
  private async ensureApiKeyInEnv(provider: ModelProvider): Promise<void> {
    if (provider === 'ollama') return; // Ollama is local, no API key needed
    const apiKeyProvider = ModelManager.providerToApiKeyProvider(provider);
    const settingsService = getSettingsService();
    const key = await settingsService.getApiKey(apiKeyProvider, { runtime: 'crewly-agent' });

    if (!key) return;

    // Set env vars so the provider SDKs can find them.
    // Always override — settings keys take priority over stale env vars.
    switch (provider) {
      case 'anthropic':
        process.env.ANTHROPIC_API_KEY = key;
        break;
      case 'openai':
        process.env.OPENAI_API_KEY = key;
        break;
      case 'google':
        process.env.GOOGLE_GENERATIVE_AI_API_KEY = key;
        break;
      case 'deepseek':
        process.env.DEEPSEEK_API_KEY = key;
        break;
      default:
        if (isOpenAiCompatibleProvider(provider)) {
          process.env[OPENAI_COMPATIBLE_PRESETS[provider].apiKeyEnvVar] = key;
        }
    }
  }

  /**
   * Clear the provider cache (useful for testing or reconfiguration).
   * Also clears any buffered DeepSeek reasoning so a fresh test/run starts clean.
   */
  clearCache(): void {
    this.providerCache.clear();
    this.deepseekReasoningBuffer = '';
    this.deepseekParsedHandles = [];
    this.reasoningStore.clear();
    this.deepseekPendingTurns = [];
    this.deepseekReasoningByTurn.clear();
  }

  /**
   * Build the custom fetch wrapper for the DeepSeek provider.
   *
   * Returns a function with the same signature as `globalThis.fetch` that:
   * 1. Calls native fetch with the supplied input/init.
   * 2. If the response is a streaming SSE body, tees it and parses one branch
   *    for `delta.reasoning_content`, accumulating into `this.deepseekReasoningBuffer`.
   * 3. Returns a new Response wrapping the un-tampered passthrough branch as
   *    its body, so AI SDK consumes exactly the bytes DeepSeek sent.
   *
   * If the response is not an SSE stream (e.g. error JSON, no body), it is
   * returned unchanged.
   *
   * **Why a method, not a free function:** the wrapper closes over `this` to
   * append to the per-instance reasoning buffer. Each ModelManager instance
   * has its own buffer (one per AgentRunner per session).
   */
  private makeDeepseekFetch(rewriteRequests = false): (input: unknown, init?: unknown) => Promise<Response> {
    return async (input: unknown, init?: unknown): Promise<Response> => {
      if (rewriteRequests) {
        init = await this.prepareDeepseekInit(init);
      }
      // Cast through `any` because @ai-sdk/openai's fetch type is the standard
      // global fetch shape; we re-export native fetch behavior identically.
      const response: Response = await (globalThis.fetch as any)(input, init);

      // Only intercept successful streaming responses. Non-stream errors
      // (4xx/5xx with JSON body) and empty bodies pass through untouched.
      if (!response.ok || !response.body) return response;
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('text/event-stream')) return response;

      const parsed = teeAndParse(response.body);
      this.deepseekParsedHandles.push(parsed);
      this.deepseekPendingTurns.push(parsed);

      // Wrap into a new Response with the passthrough branch as body.
      // Headers, status, and statusText are copied so AI SDK sees an identical
      // response shape.
      return new Response(parsed.passthroughBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    };
  }

  /**
   * Rewrite an outgoing DeepSeek request: legacy model names, thinking mode and
   * the reasoning pass-back required for tool calls. Non-JSON bodies pass through.
   *
   * @param init - The fetch init the AI SDK built
   * @returns The same init with a rewritten body when it was a JSON string
   */
  private async prepareDeepseekInit(init: unknown): Promise<unknown> {
    const i = init as { body?: unknown } | undefined;
    if (!i || typeof i.body !== 'string') return init;
    const pending = this.deepseekPendingTurns;
    this.deepseekPendingTurns = [];
    for (const h of pending) {
      await h.whenDrained();
      const turn = h.getTurn();
      this.deepseekReasoningByTurn.set(deepseekTurnKey(turn.toolCallIds, turn.content), turn.reasoning);
      // Bounded: a missing entry falls back to thinking off, so dropping the oldest is safe.
      while (this.deepseekReasoningByTurn.size > MAX_DEEPSEEK_REASONING_TURNS) {
        const oldest = this.deepseekReasoningByTurn.keys().next().value;
        if (oldest === undefined) break;
        this.deepseekReasoningByTurn.delete(oldest);
      }
    }
    try {
      const body = JSON.parse(i.body) as Record<string, unknown>;
      return { ...i, body: JSON.stringify(prepareDeepseekRequestBody(body, this.deepseekReasoningByTurn)) };
    } catch {
      return init;
    }
  }

  /**
   * Drain any in-flight DeepSeek SSE parser branches and return the accumulated
   * `reasoning_content` string. Resets the buffer to `''` on each call (consume
   * semantics).
   *
   * **Caller contract:** call AFTER `await streamResult` resolves in agent-runner.
   * The AI SDK consumer branch must have been fully drained for the parser branch
   * (which lags slightly due to tee buffering) to have caught up.
   *
   * **Multi-step accumulation:** if a single `streamText` call made multiple HTTP
   * calls (one per agentic step), reasoning from all steps is concatenated in
   * call order — not separated by step boundary. This matches the user-facing
   * mental model of "what was the model's full chain of thought for this turn."
   *
   * **Returns `null` if no reasoning was captured.** Empty string means a fetch
   * happened but produced no reasoning content (e.g. non-R1 DeepSeek model).
   */
  async consumeDeepseekReasoning(): Promise<string | null> {
    const handles = this.deepseekParsedHandles;
    this.deepseekParsedHandles = [];
    if (handles.length === 0) {
      const buffered = this.deepseekReasoningBuffer;
      this.deepseekReasoningBuffer = '';
      return buffered || null;
    }
    // Wait for all parser branches to finish draining (they should already be
    // done if AI SDK consumer drained, but allow up to one event-loop tick).
    for (const h of handles) {
      if (!h.isDrained()) {
        // Yield once so the parser background reader can flush.
        await new Promise((r) => setImmediate(r));
      }
      this.deepseekReasoningBuffer += h.getReasoning();
    }
    const out = this.deepseekReasoningBuffer;
    this.deepseekReasoningBuffer = '';
    return out || null;
  }
}
