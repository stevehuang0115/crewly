/**
 * Model API errors that need a plain explanation for the user.
 *
 * @module runtime/model-errors
 */

import type { ModelConfig } from './types.js';

/**
 * What Ollama answers (HTTP 400) when a model without tool support is sent
 * tools, e.g. `registry.ollama.ai/library/llama3:latest does not support tools`.
 */
const TOOLS_UNSUPPORTED_PATTERN = /does not support tools/i;

/**
 * Turn the Ollama "does not support tools" rejection into an error that says
 * what is wrong and what to do. Retrying cannot help: an agent always sends
 * tools.
 *
 * @param error - What the model API call failed with
 * @param model - The model the run used
 * @returns The explanatory error, or undefined for any other failure
 */
export function toToolsUnsupportedError(error: unknown, model: ModelConfig): Error | undefined {
  if (model.provider !== 'ollama') return undefined;
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (!TOOLS_UNSUPPORTED_PATTERN.test(message)) return undefined;
  return new Error(
    `Model ollama/${model.modelId} does not support tools, so it cannot run an agent. Choose a model with tool support.`,
    { cause: error },
  );
}
