/**
 * DeepSeek model-id handling.
 *
 * DeepSeek's current API ids are `deepseek-flash` and `deepseek-v4-pro`
 * (api-docs.deepseek.com, 2026-12). Both think by default. The legacy names
 * `deepseek-chat` (non-thinking) and `deepseek-reasoner` (thinking) are not in
 * the current docs and DeepSeek announced their retirement, but they are still
 * what older saved settings contain. They are mapped to the matching current
 * id and thinking mode before the request leaves Crewly.
 */

/** Current default DeepSeek model id (without the `deepseek/` provider prefix). */
export const DEEPSEEK_DEFAULT_MODEL_ID = 'deepseek-flash';

/** Thinking switch sent to the API as `thinking.type`. */
export type DeepseekThinkingMode = 'enabled' | 'disabled';

/** Result of resolving a model id to what is actually sent to DeepSeek. */
export interface ResolvedDeepseekModel {
  /** Model id to send in the request body. */
  apiModel: string;
  /** Explicit thinking mode to force, or `undefined` to keep the API default (on). */
  thinking?: DeepseekThinkingMode;
  /** True when the id was a legacy name that got mapped. */
  legacy: boolean;
}

/** Legacy saved names and what they map to. */
const LEGACY_DEEPSEEK_MODELS: Readonly<Record<string, ResolvedDeepseekModel>> = Object.freeze({
  // deepseek-chat never thought: keep it non-thinking so tool calls need no reasoning pass-back.
  'deepseek-chat': { apiModel: 'deepseek-flash', thinking: 'disabled', legacy: true },
  // deepseek-reasoner always thought.
  'deepseek-reasoner': { apiModel: 'deepseek-flash', thinking: 'enabled', legacy: true },
  // Retired aliases DeepSeek still accepts (served by the Flash model).
  'deepseek-v4-flash': { apiModel: 'deepseek-flash', legacy: true },
});

/**
 * Resolve a saved DeepSeek model id to the id and thinking mode to send.
 * A `deepseek/` provider prefix is tolerated. Unknown ids pass through unchanged.
 *
 * @param modelId - Model id from settings or config
 * @returns The id to send and any forced thinking mode
 */
export function resolveDeepseekModel(modelId: string): ResolvedDeepseekModel {
  const bare = modelId.replace(/^deepseek\//, '');
  return LEGACY_DEEPSEEK_MODELS[bare] ?? { apiModel: bare, legacy: false };
}

/** Minimal shape of a chat message in a request body. */
interface RequestMessage {
  role?: string;
  content?: unknown;
  tool_calls?: Array<{ id?: string }>;
  reasoning_content?: string;
}

/**
 * Key that ties an assistant message in a request to the response that produced it.
 * Tool-calling turns are keyed by their first tool-call id, others by their text.
 *
 * @param toolCallIds - Tool-call ids of the turn (may be empty)
 * @param content - Text content of the turn
 * @returns Lookup key
 */
export function deepseekTurnKey(toolCallIds: string[], content: string): string {
  return toolCallIds.length > 0 ? `t:${toolCallIds[0]}` : `c:${content}`;
}

/** Flatten a message's content (string or parts array) to plain text. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('');
  }
  return '';
}

/**
 * Prepare a chat-completions request body for DeepSeek's current API.
 *
 * - Maps legacy model names to the current id and forces the matching thinking mode.
 * - Thinking is on by default, and when a request carries `tools` DeepSeek returns
 *   400 unless the `reasoning_content` of EVERY earlier assistant message is sent
 *   back. Reasoning captured from earlier responses is attached here. If any
 *   assistant message has no captured reasoning (history restored after a restart,
 *   or compacted), thinking is turned off for that request instead of failing.
 *
 * @param body - Parsed request body (not mutated)
 * @param reasoningByTurn - Reasoning captured per turn key, see {@link deepseekTurnKey}
 * @returns A new body object ready to serialize
 */
export function prepareDeepseekRequestBody(
  body: Record<string, unknown>,
  reasoningByTurn: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };
  if (typeof out.model === 'string') {
    const resolved = resolveDeepseekModel(out.model);
    out.model = resolved.apiModel;
    if (resolved.thinking) out.thinking = { type: resolved.thinking };
  }
  const thinking = out.thinking as { type?: string } | undefined;
  const hasTools = Array.isArray(out.tools) && out.tools.length > 0;
  if (!hasTools || thinking?.type === 'disabled' || !Array.isArray(out.messages)) return out;

  let missing = false;
  const messages = (out.messages as RequestMessage[]).map((m) => {
    if (m?.role !== 'assistant') return m;
    const ids = (m.tool_calls ?? []).map((c) => c.id).filter((id): id is string => !!id);
    const reasoning = reasoningByTurn.get(deepseekTurnKey(ids, messageText(m.content)));
    if (reasoning === undefined) {
      missing = true;
      return m;
    }
    return { ...m, reasoning_content: reasoning };
  });
  if (missing) {
    out.thinking = { type: 'disabled' };
    out.messages = (out.messages as RequestMessage[]).map((m) => {
      if (m?.reasoning_content === undefined) return m;
      const { reasoning_content: _drop, ...rest } = m;
      return rest;
    });
  } else {
    out.messages = messages;
  }
  return out;
}
