/**
 * Turns a failed model API call into an error that says what went wrong.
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

/**
 * Build the error to throw for a failed stream, carrying what the provider
 * said. The SDK's own rejection is a generic "No output generated".
 *
 * The HTTP status stays in the message: the runner's retry check and the
 * backend's usage-limit rules match on it.
 *
 * @param error - What the stream's `onError` received
 * @param model - The model the run used
 * @returns The error to throw, or undefined when the stream reported nothing
 *
 * @example
 * ```typescript
 * toProviderError(apiCallError, { provider: 'openai', modelId: 'gpt-x' })?.message;
 * // 'Model openai/gpt-x request failed (HTTP 401): Incorrect API key provided'
 * ```
 */
export function toProviderError(error: unknown, model: ModelConfig): Error | undefined {
  if (error === undefined || error === null) return undefined;
  // After its own retries the SDK wraps the API error: the status is on `lastError`.
  const { lastError } = error as { lastError?: unknown };
  const source = (lastError ?? error) as { statusCode?: unknown; message?: unknown; error?: { message?: unknown } };
  const said = [source.message, source.error?.message, source].find(
    (value): value is string => typeof value === 'string' && value.trim() !== '',
  );
  const status = typeof source.statusCode === 'number' ? ` (HTTP ${source.statusCode})` : '';
  return new Error(
    `Model ${model.provider}/${model.modelId} request failed${status}: ${said ?? JSON.stringify(source)}`,
    { cause: error },
  );
}
