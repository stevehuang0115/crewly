/**
 * Parser for the JSON that `claude -p --output-format json` prints.
 *
 * Usage is read from what the CLI reports and nothing else. When the CLI
 * reports none, the value is `null`: never 0 and never an estimate, so a
 * broken run cannot pass for a cheap one.
 */

/** Token counts of one run, kept apart because they are priced differently. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** What one CLI invocation reported about itself. */
export interface ClaudeRunReport {
  /** `null` when the CLI reported no tokens. */
  usage: TokenUsage | null;
  /** Exact model ids the CLI billed, e.g. `claude-opus-5-5`. */
  modelIds: string[];
  turns: number | null;
  costUsd: number | null;
  /** True when the output is unreadable or the CLI flagged an error. */
  isError: boolean;
  /** Final reply text of the agent. */
  resultText: string;
}

type Json = Record<string, unknown>;

/** @returns the value as an object, or an empty one. */
const asObject = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

/** @returns the value as a finite number, or `null`. */
const asNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * Add up token counts under the given field names.
 *
 * @param entries - Usage objects (one per model)
 * @param keys - Field names for input, output, cache read and cache write
 * @returns The sums, or `null` when a field is absent or everything is zero
 */
function sumUsage(entries: Json[], keys: [string, string, string, string]): TokenUsage | null {
  if (entries.length === 0) return null;
  const sums = [0, 0, 0, 0];
  for (const entry of entries) {
    for (let i = 0; i < keys.length; i++) {
      const value = asNumber(entry[keys[i]!]);
      if (value === null) return null;
      sums[i]! += value;
    }
  }
  const [inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0] = sums;
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

/**
 * Read the result object of a `claude -p` run.
 *
 * `modelUsage` is preferred over the top-level `usage` because it also covers
 * subagents and side calls.
 *
 * @param stdout - Everything the CLI printed on stdout
 * @returns The report; unreadable output gives `isError` and missing values
 */
export function parseClaudeOutput(stdout: string): ClaudeRunReport {
  let parsed: Json = {};
  try {
    parsed = asObject(JSON.parse(stdout.trim()));
  } catch {
    // Not JSON (crash, partial output): everything stays missing.
  }
  const models = asObject(parsed['modelUsage']);
  const modelIds = Object.keys(models).sort();
  const usage =
    sumUsage(Object.values(models).map(asObject), [
      'inputTokens',
      'outputTokens',
      'cacheReadInputTokens',
      'cacheCreationInputTokens',
    ]) ??
    sumUsage(parsed['usage'] ? [asObject(parsed['usage'])] : [], [
      'input_tokens',
      'output_tokens',
      'cache_read_input_tokens',
      'cache_creation_input_tokens',
    ]);
  return {
    usage,
    modelIds,
    turns: asNumber(parsed['num_turns']),
    costUsd: asNumber(parsed['total_cost_usd']),
    isError: parsed['type'] !== 'result' || parsed['is_error'] === true,
    resultText: typeof parsed['result'] === 'string' ? parsed['result'] : '',
  };
}
