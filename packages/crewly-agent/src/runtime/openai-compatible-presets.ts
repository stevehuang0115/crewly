/**
 * OpenAI-compatible hosted-model presets.
 *
 * One generic mechanism (base URL + API key + model id, served through the
 * OpenAI chat-completions client) instead of one hand-written provider per
 * vendor. Each preset lists only models whose official docs confirm tool
 * calling, each with the docs page that was read. Docs were read 2026-12-15;
 * none of these endpoints was called live (no keys).
 *
 * Users can still type any other model id for a preset provider: the preset
 * list only drives the dropdowns.
 *
 * @module services/agent/crewly-agent/openai-compatible-presets
 */

import type { ModelProvider } from './types.js';

/** A model whose vendor docs confirm tool (function) calling. */
export interface CompatiblePresetModel {
  /** Model id as sent to the vendor API. */
  id: string;
  /** Display label. */
  label: string;
  /** Docs page that lists the model and confirms tool calling. */
  docsUrl: string;
}

/** Connection details for one OpenAI-compatible vendor. */
export interface CompatiblePreset {
  /** Provider id used in `provider/model` strings. */
  provider: ProviderId;
  /** Display name. */
  label: string;
  /** Default base URL, or null when the vendor needs a per-account URL. */
  defaultBaseUrl: string | null;
  /** Hint shown when `defaultBaseUrl` is null. */
  baseUrlTemplate?: string;
  /** Env var that overrides the base URL. */
  baseUrlEnvVar: string;
  /** Env var carrying the API key. */
  apiKeyEnvVar: string;
  /** Docs page for the endpoint. */
  docsUrl: string;
  /** Models confirmed to support tool calling. */
  models: CompatiblePresetModel[];
}

/** Provider ids served through the generic OpenAI-compatible mechanism. */
export const OPENAI_COMPATIBLE_PROVIDERS = ['qwen', 'kimi', 'glm', 'minimax', 'openrouter'] as const;

/** One of {@link OPENAI_COMPATIBLE_PROVIDERS}. */
export type ProviderId = (typeof OPENAI_COMPATIBLE_PROVIDERS)[number];

/** Presets keyed by provider id. */
export const OPENAI_COMPATIBLE_PRESETS: Record<ProviderId, CompatiblePreset> = {
  qwen: {
    provider: 'qwen',
    label: 'Qwen (Alibaba Cloud Model Studio)',
    defaultBaseUrl: null,
    baseUrlTemplate: 'https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    baseUrlEnvVar: 'QWEN_BASE_URL',
    apiKeyEnvVar: 'QWEN_API_KEY',
    docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/text-generation',
    models: [
      { id: 'qwen4-max', label: 'Qwen4 Max', docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/text-generation-model' },
      { id: 'qwen3.7-plus', label: 'Qwen3.7 Plus', docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/text-generation-model' },
      { id: 'qwen-plus', label: 'Qwen Plus', docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/text-generation-model' },
      { id: 'qwen-flash', label: 'Qwen Flash', docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/text-generation-model' },
    ],
  },
  kimi: {
    provider: 'kimi',
    label: 'Kimi (Moonshot)',
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    baseUrlEnvVar: 'KIMI_BASE_URL',
    apiKeyEnvVar: 'KIMI_API_KEY',
    docsUrl: 'https://platform.kimi.ai/docs/guide/use-kimi-api-to-complete-tool-calls.md',
    models: [
      { id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro', docsUrl: 'https://platform.kimi.ai/docs/guide/use-kimi-api-to-complete-tool-calls.md' },
    ],
  },
  glm: {
    provider: 'glm',
    label: 'GLM (Z.ai)',
    defaultBaseUrl: 'https://api.z.ai/api/paas/v4',
    baseUrlEnvVar: 'GLM_BASE_URL',
    apiKeyEnvVar: 'GLM_API_KEY',
    docsUrl: 'https://docs.z.ai/guides/capabilities/function-calling.md',
    models: [
      { id: 'glm-5.4', label: 'GLM-5.4', docsUrl: 'https://docs.z.ai/guides/llm/glm-5.4.md' },
      { id: 'glm-4.7', label: 'GLM-4.7', docsUrl: 'https://docs.z.ai/guides/capabilities/thinking-mode.md' },
    ],
  },
  minimax: {
    provider: 'minimax',
    label: 'MiniMax',
    defaultBaseUrl: 'https://api.minimax.io/v1',
    baseUrlEnvVar: 'MINIMAX_BASE_URL',
    apiKeyEnvVar: 'MINIMAX_API_KEY',
    docsUrl: 'https://platform.minimax.io/docs/api-reference/text-openai-api.md',
    models: [
      { id: 'MiniMax-M4', label: 'MiniMax M4', docsUrl: 'https://platform.minimax.io/docs/guides/text-generation.md' },
    ],
  },
  openrouter: {
    provider: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    baseUrlEnvVar: 'OPENROUTER_BASE_URL',
    apiKeyEnvVar: 'OPENROUTER_API_KEY',
    docsUrl: 'https://openrouter.ai/docs/api-reference/overview',
    // No verified model ids: the user types any OpenRouter model id.
    models: [],
  },
};

/**
 * Type guard for the generic OpenAI-compatible providers.
 *
 * @param provider - Any model provider
 * @returns True when the provider is served by the generic mechanism
 */
export function isOpenAiCompatibleProvider(provider: string): provider is ProviderId {
  return (OPENAI_COMPATIBLE_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * Resolve the base URL for a preset provider from the environment.
 *
 * @param provider - A preset provider id
 * @param env - Environment to read (defaults to process.env)
 * @returns Base URL without a trailing slash
 * @throws Error naming the env var when the vendor needs a URL and none is set
 */
export function resolveCompatibleBaseUrl(
  provider: ProviderId,
  env: Record<string, string | undefined> = process.env,
): string {
  const preset = OPENAI_COMPATIBLE_PRESETS[provider];
  const raw = (env[preset.baseUrlEnvVar] ?? '').trim() || preset.defaultBaseUrl;
  if (!raw) {
    throw new Error(
      `${preset.label} needs a base URL. Set ${preset.baseUrlEnvVar} (Settings > API keys), ` +
      `for example ${preset.baseUrlTemplate ?? 'https://...'}.`,
    );
  }
  return raw.replace(/\/+$/, '');
}

/**
 * List the dropdown entries for all presets (`provider/model` ids).
 *
 * @returns Entries shaped like SUPPORTED_MODELS
 */
export function compatibleSupportedModels(): Array<{ id: string; label: string; provider: ModelProvider }> {
  return OPENAI_COMPATIBLE_PROVIDERS.flatMap((p) =>
    OPENAI_COMPATIBLE_PRESETS[p].models.map((m) => ({
      id: `${p}/${m.id}`,
      label: m.label,
      provider: p as ModelProvider,
    })),
  );
}
