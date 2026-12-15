/**
 * Fetch wrapper for OpenAI-compatible vendors that require `reasoning_content`
 * to be sent back with the assistant turn in multi-turn tool calls (Kimi K3,
 * MiniMax M4, GLM preserved thinking). The AI SDK chat client drops that field,
 * so this wrapper records it from each response (keyed by tool call id) and
 * re-attaches it to the matching assistant message in the next request.
 *
 * @module services/agent/crewly-agent/reasoning-passback-fetch
 */

/** Reasoning fields vendors return on an assistant message and want sent back. */
export const REASONING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_details'] as const;

/** Reasoning fields of one assistant turn, by field name. */
export type ReasoningFields = Record<string, string | unknown[]>;

/** Records reasoning by tool call id across requests of one session. */
export type ReasoningStore = Map<string, ReasoningFields>;

/** Most tool call ids kept in a store; the oldest are dropped first. */
export const MAX_REASONING_ENTRIES = 500;

interface MessageLike {
  reasoning_content?: unknown;
  reasoning?: unknown;
  reasoning_details?: unknown;
  tool_calls?: Array<{ id?: string; index?: number }>;
}

interface ChoiceLike {
  message?: MessageLike;
  delta?: MessageLike;
}

/**
 * Merge one message or delta into the reasoning collected for a turn.
 * Strings are concatenated (streamed deltas); arrays are appended.
 *
 * @param acc - Reasoning collected so far
 * @param part - A message or delta from a response
 */
function collect(acc: ReasoningFields, part: MessageLike | undefined): void {
  if (!part) return;
  for (const field of REASONING_FIELDS) {
    const value = part[field];
    if (typeof value === 'string' && value) {
      const prev = acc[field];
      acc[field] = (typeof prev === 'string' ? prev : '') + value;
    } else if (Array.isArray(value) && value.length > 0) {
      const prev = acc[field];
      acc[field] = [...(Array.isArray(prev) ? prev : []), ...value];
    }
  }
}

/**
 * Store reasoning for each tool call id of one assistant turn.
 *
 * @param store - Reasoning store
 * @param reasoning - Reasoning fields collected for the turn
 * @param ids - Tool call ids of the same assistant turn
 */
function remember(store: ReasoningStore, reasoning: ReasoningFields, ids: string[]): void {
  if (Object.keys(reasoning).length === 0) return;
  for (const id of ids) {
    store.delete(id);
    store.set(id, reasoning);
  }
  while (store.size > MAX_REASONING_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/**
 * Parse an SSE text body and record reasoning against tool call ids.
 *
 * @param text - Full SSE body
 * @param store - Reasoning store
 */
export function recordFromSse(text: string, store: ReasoningStore): void {
  const reasoning: ReasoningFields = {};
  const ids: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const choice = (JSON.parse(payload) as { choices?: ChoiceLike[] }).choices?.[0];
      collect(reasoning, choice?.delta);
      for (const call of choice?.delta?.tool_calls ?? []) if (call.id) ids.push(call.id);
    } catch {
      // Ignore malformed chunks; the AI SDK reports real parse errors itself.
    }
  }
  remember(store, reasoning, ids);
}

/**
 * Re-attach stored reasoning to assistant messages in a request body.
 * Fields are sent back exactly as the vendor returned them.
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
          Object.assign(msg, reasoning);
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
 * Build a fetch that passes reasoning back to the vendor.
 *
 * @param store - Per-session reasoning store
 * @param baseFetch - Underlying fetch (defaults to globalThis.fetch)
 * @returns Fetch-compatible function
 */
export function makeReasoningPassbackFetch(
  store: ReasoningStore,
  baseFetch: typeof fetch = (...args) => globalThis.fetch(...args),
): typeof fetch {
  let pending: Promise<void> = Promise.resolve();
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    // A stream recorded in the background must be finished before the next request reads the store.
    await pending;
    const nextInit = init && typeof init.body === 'string'
      ? { ...init, body: attachReasoning(init.body, store) }
      : init;
    const response = await baseFetch(input, nextInit);
    if (!response.ok || !response.body) return response;
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream')) {
      const [consumer, parser] = response.body.tee();
      pending = new Response(parser).text().then((t) => recordFromSse(t, store)).catch(() => undefined);
      return new Response(consumer, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    if (type.includes('application/json')) {
      const text = await response.clone().text();
      try {
        const choice = (JSON.parse(text) as { choices?: ChoiceLike[] }).choices?.[0];
        const ids = (choice?.message?.tool_calls ?? []).map((c) => c.id).filter((x): x is string => !!x);
        const reasoning: ReasoningFields = {};
        collect(reasoning, choice?.message);
        remember(store, reasoning, ids);
      } catch {
        // Not JSON we understand; leave the response alone.
      }
    }
    return response;
  }) as typeof fetch;
}
