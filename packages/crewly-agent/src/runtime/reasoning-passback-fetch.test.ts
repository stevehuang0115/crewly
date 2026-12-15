import { describe, it, expect, vi } from 'vitest';
import { attachReasoning, makeReasoningPassbackFetch, recordFromSse, MAX_REASONING_ENTRIES, type ReasoningStore } from './reasoning-passback-fetch.js';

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
    const store = new Map() as ReasoningStore;
    recordFromSse(
      [
        'data: {"choices":[{"delta":{"reasoning_content":"think "}}]}',
        'data: {"choices":[{"delta":{"reasoning_content":"more","tool_calls":[{"index":0,"id":"call_1"}]}}]}',
        'data: [DONE]',
      ].join('\n'),
      store,
    );
    expect(store.get('call_1')).toEqual({ reasoning_content: 'think more' });
  });

  it('re-attaches stored reasoning to the matching assistant message', () => {
    const out = JSON.parse(attachReasoning(assistantTurn('call_1'), new Map([['call_1', { reasoning_content: 'why' }]]) as ReasoningStore));
    expect(out.messages[1].reasoning_content).toBe('why');
  });

  it('leaves the body alone when nothing is stored or the body is not JSON', () => {
    const body = assistantTurn('call_1');
    expect(attachReasoning(body, new Map())).toBe(body);
    expect(attachReasoning('not json', new Map([['a', { reasoning_content: 'b' }]]) as ReasoningStore)).toBe('not json');
  });

  it('records from a JSON response and rewrites the next request', async () => {
    const store = new Map() as ReasoningStore;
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
    expect(store.get('call_9')).toEqual({ reasoning_content: 'r1' });
    await f('https://x/chat', { method: 'POST', body: assistantTurn('call_9') });
    expect(JSON.parse(seen[1]).messages[1].reasoning_content).toBe('r1');
  });

  const details = [
    { type: 'reasoning.text', text: 'step one', signature: 'sig-a', index: 0 },
    { type: 'reasoning.encrypted', data: 'opaque==', index: 1 },
  ];

  it('OpenRouter JSON: sends reasoning and reasoning_details back unmodified', async () => {
    const store: ReasoningStore = new Map();
    const seen: string[] = [];
    const base = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      seen.push(String(init?.body ?? ''));
      return new Response(
        JSON.stringify({
          choices: [{ message: { reasoning: 'plain', reasoning_details: details, tool_calls: [{ id: 'or_1' }] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const f = makeReasoningPassbackFetch(store, base as unknown as typeof fetch);
    await f('https://x/chat', { method: 'POST', body: '{}' });
    expect(store.get('or_1')).toEqual({ reasoning: 'plain', reasoning_details: details });
    await f('https://x/chat', { method: 'POST', body: assistantTurn('or_1') });
    const msg = JSON.parse(seen[1]).messages[1];
    expect(msg.reasoning_details).toEqual(details);
    expect(msg.reasoning).toBe('plain');
  });

  it('OpenRouter SSE: accumulates delta.reasoning_details and sends them back unmodified', async () => {
    const store: ReasoningStore = new Map();
    const seen: string[] = [];
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'a ', reasoning_details: [details[0]] } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'b', reasoning_details: [details[1]], tool_calls: [{ index: 0, id: 'or_2' }] } }] })}`,
      'data: [DONE]',
    ].join('\n');
    const base = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      seen.push(String(init?.body ?? ''));
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const f = makeReasoningPassbackFetch(store, base as unknown as typeof fetch);
    const res = await f('https://x/chat', { method: 'POST', body: '{}' });
    await res.text();
    await f('https://x/chat', { method: 'POST', body: assistantTurn('or_2') });
    const msg = JSON.parse(seen[1]).messages[1];
    expect(msg.reasoning_details).toEqual(details);
    expect(msg.reasoning).toBe('a b');
  });

  it('keeps the store bounded', () => {
    const store: ReasoningStore = new Map();
    for (let i = 0; i < MAX_REASONING_ENTRIES + 20; i++) {
      recordFromSse(
        `data: {"choices":[{"delta":{"reasoning_content":"r","tool_calls":[{"id":"c${i}"}]}}]}`,
        store,
      );
    }
    expect(store.size).toBe(MAX_REASONING_ENTRIES);
    expect(store.has('c0')).toBe(false);
  });
});
