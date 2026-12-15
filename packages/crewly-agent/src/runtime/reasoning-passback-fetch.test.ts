import { describe, it, expect, vi } from 'vitest';
import { attachReasoning, makeReasoningPassbackFetch, recordFromSse } from './reasoning-passback-fetch.js';

const assistantTurn = (id: string) =>
  JSON.stringify({
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: id, content: 'ok' },
    ],
  });

describe('reasoning passback', () => {
  it('records reasoning from an SSE stream by tool call id', () => {
    const store = new Map<string, string>();
    recordFromSse(
      [
        'data: {"choices":[{"delta":{"reasoning_content":"think "}}]}',
        'data: {"choices":[{"delta":{"reasoning_content":"more","tool_calls":[{"index":0,"id":"call_1"}]}}]}',
        'data: [DONE]',
      ].join('\n'),
      store,
    );
    expect(store.get('call_1')).toBe('think more');
  });

  it('re-attaches stored reasoning to the matching assistant message', () => {
    const out = JSON.parse(attachReasoning(assistantTurn('call_1'), new Map([['call_1', 'why']])));
    expect(out.messages[1].reasoning_content).toBe('why');
  });

  it('leaves the body alone when nothing is stored or the body is not JSON', () => {
    const body = assistantTurn('call_1');
    expect(attachReasoning(body, new Map())).toBe(body);
    expect(attachReasoning('not json', new Map([['a', 'b']]))).toBe('not json');
  });

  it('records from a JSON response and rewrites the next request', async () => {
    const store = new Map<string, string>();
    const seen: string[] = [];
    const base = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      seen.push(String(init?.body ?? ''));
      return new Response(
        JSON.stringify({ choices: [{ message: { reasoning_content: 'r1', tool_calls: [{ id: 'call_9' }] } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const f = makeReasoningPassbackFetch(store, base as unknown as typeof fetch);
    await f('https://x/chat', { method: 'POST', body: '{}' });
    expect(store.get('call_9')).toBe('r1');
    await f('https://x/chat', { method: 'POST', body: assistantTurn('call_9') });
    expect(JSON.parse(seen[1]).messages[1].reasoning_content).toBe('r1');
  });
});
