/**
 * Fetch wrapper for OpenAI-compatible vendors that require `reasoning_content`
 * to be sent back with the assistant turn in multi-turn tool calls (Kimi K3,
 * MiniMax M4, GLM preserved thinking). The AI SDK chat client drops that field,
 * so this wrapper records it from each response (keyed by tool call id) and
 * re-attaches it to the matching assistant message in the next request.
 *
 * @module services/agent/crewly-agent/reasoning-passback-fetch
 */

/** Records reasoning by tool call id across requests of one session. */
export type ReasoningStore = Map<string, string>;

interface ChoiceLike {
  message?: { reasoning_content?: string; tool_calls?: Array<{ id?: string }> };
  delta?: { reasoning_content?: string; tool_calls?: Array<{ index?: number; id?: string }> };
}

/**
 * Store reasoning for each tool call id found in one parsed choice.
 *
 * @param store - Reasoning store
 * @param reasoning - Accumulated reasoning text
 * @param ids - Tool call ids of the same assistant turn
 */
function remember(store: ReasoningStore, reasoning: string, ids: string[]): void {
  if (!reasoning) return;
  for (const id of ids) store.set(id, reasoning);
}

/**
 * Parse an SSE text body and record reasoning against tool call ids.
 *
 * @param text - Full SSE body
 * @param store - Reasoning store
 */
export function recordFromSse(text: string, store: ReasoningStore): void {
  let reasoning = '';
  const ids: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const choice = (JSON.parse(payload) as { choices?: ChoiceLike[] }).choices?.[0];
      if (typeof choice?.delta?.reasoning_content === 'string') reasoning += choice.delta.reasoning_content;
      for (const call of choice?.delta?.tool_calls ?? []) if (call.id) ids.push(call.id);
    } catch {
      // Ignore malformed chunks; the AI SDK reports real parse errors itself.
    }
  }
  remember(store, reasoning, ids);
}

/**
 * Re-attach stored reasoning to assistant messages in a request body.
 *
 * @param body - Raw JSON request body
 * @param store - Reasoning store
 * @returns Possibly rewritten body
 */
export function attachReasoning(body: string, store: ReasoningStore): string {
  if (store.size === 0) return body;
  try {
    const json = JSON.parse(body) as { messages?: Array<Record<string, unknown>> };
    if (!Array.isArray(json.messages)) return body;
    let changed = false;
    for (const msg of json.messages) {
      if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue;
      for (const call of msg.tool_calls as Array<{ id?: string }>) {
        const reasoning = call.id ? store.get(call.id) : undefined;
        if (reasoning) {
          msg.reasoning_content = reasoning;
          changed = true;
          break;
        }
      }
    }
    return changed ? JSON.stringify(json) : body;
  } catch {
    return body;
  }
}

/**
 * Build a fetch that passes reasoning_content back to the vendor.
 *
 * @param store - Per-session reasoning store
 * @param baseFetch - Underlying fetch (defaults to globalThis.fetch)
 * @returns Fetch-compatible function
 */
export function makeReasoningPassbackFetch(
  store: ReasoningStore,
  baseFetch: typeof fetch = (...args) => globalThis.fetch(...args),
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const nextInit = init && typeof init.body === 'string'
      ? { ...init, body: attachReasoning(init.body, store) }
      : init;
    const response = await baseFetch(input, nextInit);
    if (!response.ok || !response.body) return response;
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream')) {
      const [consumer, parser] = response.body.tee();
      void new Response(parser).text().then((t) => recordFromSse(t, store)).catch(() => undefined);
      return new Response(consumer, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    if (type.includes('application/json')) {
      const text = await response.clone().text();
      try {
        const choice = (JSON.parse(text) as { choices?: ChoiceLike[] }).choices?.[0];
        const ids = (choice?.message?.tool_calls ?? []).map((c) => c.id).filter((x): x is string => !!x);
        remember(store, choice?.message?.reasoning_content ?? '', ids);
      } catch {
        // Not JSON we understand; leave the response alone.
      }
    }
    return response;
  }) as typeof fetch;
}
