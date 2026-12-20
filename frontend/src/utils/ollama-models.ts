/**
 * Which discovered local models can run an agent.
 *
 * @module utils/ollama-models
 */

import type { OllamaModelInfo } from '../services/settings.service';

/** Capability Ollama lists (`/api/tags`) for a model that accepts tools. */
const TOOLS_CAPABILITY = 'tools';

/** Shown where a model that cannot run an agent is typed or listed. */
export const NO_TOOL_SUPPORT_HINT = 'No tool support, so this model cannot run an agent.';

/**
 * Whether a model is known to reject tools. A server that reports no
 * capabilities (LM Studio, vLLM, older Ollama) leaves it unknown: false.
 *
 * @param model - Discovered model
 * @returns True only when capabilities are reported and tools is not one
 */
export function lacksToolSupport(model: OllamaModelInfo): boolean {
  const { capabilities } = model;
  return Array.isArray(capabilities) && capabilities.length > 0 && !capabilities.includes(TOOLS_CAPABILITY);
}

/**
 * Whether a model id names a discovered model that cannot run an agent.
 *
 * @param modelId - Selected or typed model id, e.g. `ollama/llama3:latest`
 * @param models - Discovered models
 * @returns True when the matching model lacks tool support
 */
export function isUnusableModelId(modelId: string | undefined, models: OllamaModelInfo[]): boolean {
  if (!modelId) return false;
  // Ollama treats a name without a tag as `:latest`.
  return models.some((m) => (m.id === modelId || m.id === `${modelId}:latest`) && lacksToolSupport(m));
}
