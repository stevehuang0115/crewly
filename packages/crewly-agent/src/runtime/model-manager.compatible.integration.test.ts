import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { generateText, stepCountIs, tool } from 'ai';
import { z } from 'zod';
import { ModelManager } from './model-manager.js';
import { parseModelId } from './types.js';

/**
 * Runs the real AI SDK client against a mocked OpenAI-compatible endpoint
 * (global fetch is stubbed; no network, no real keys).
 */
const ENV_KEYS = ['KIMI_API_KEY', 'KIMI_BASE_URL', 'QWEN_API_KEY', 'QWEN_BASE_URL'];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('ModelManager with OpenAI-compatible vendors (mocked endpoint)', () => {
  const saved: Record<string, string | undefined> = {};
  let manager: ModelManager;

  beforeEach(() => {
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    manager = new ModelManager();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  it('runs a multi-turn tool call and passes reasoning_content back', async () => {
    process.env.KIMI_API_KEY = 'test-key-not-real';
    const requests: Array<{ url: string; auth: string | null; body: any }> = [];
    let turn = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      requests.push({
        url: String(url),
        auth: new Headers(init.headers).get('authorization'),
        body: JSON.parse(String(init.body)),
      });
      turn += 1;
      if (turn === 1) {
        return jsonResponse({
          id: 'a', object: 'chat.completion', created: 1, model: 'kimi-k3.1-pro',
          choices: [{ index: 0, finish_reason: 'tool_calls', message: {
            role: 'assistant', content: null, reasoning_content: 'I should call the tool',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'add', arguments: '{"a":2,"b":3}' } }],
          } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      }
      return jsonResponse({
        id: 'b', object: 'chat.completion', created: 2, model: 'kimi-k3.1-pro',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'The sum is 5' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }));

    const { provider, modelId } = parseModelId('kimi/kimi-k3.1-pro');
    const model = await manager.getModel({ provider, modelId });
    const result = await generateText({
      model,
      prompt: 'add 2 and 3',
      stopWhen: stepCountIs(4),
      tools: {
        add: tool({
          description: 'add two numbers',
          inputSchema: z.object({ a: z.number(), b: z.number() }),
          execute: async ({ a, b }) => ({ sum: a + b }),
        }),
      },
    });

    expect(result.text).toBe('The sum is 5');
    expect(requests).toHaveLength(2);
    expect(requests[0].url).toBe('https://api.moonshot.ai/v1/chat/completions');
    expect(requests[0].auth).toBe('Bearer test-key-not-real');
    const assistant = requests[1].body.messages.find((m: any) => m.role === 'assistant');
    expect(assistant.reasoning_content).toBe('I should call the tool');
    expect(requests[1].body.messages.some((m: any) => m.role === 'tool')).toBe(true);
  });

  it('surfaces a bad key (401) from the vendor', async () => {
    process.env.KIMI_API_KEY = 'wrong';
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { message: 'Invalid Authentication' } }, 401)));
    const model = await manager.getModel({ provider: 'kimi', modelId: 'kimi-k3.1-pro' });
    await expect(generateText({ model, prompt: 'hi', maxRetries: 0 })).rejects.toThrow(/Invalid Authentication/);
  });

  it('surfaces a wrong base URL (404) with the URL that was called', async () => {
    process.env.KIMI_API_KEY = 'k';
    process.env.KIMI_BASE_URL = 'https://wrong.example.com/v9';
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(String(url));
      return new Response('Not Found', { status: 404 });
    }));
    const model = await manager.getModel({ provider: 'kimi', modelId: 'kimi-k3.1-pro' });
    await expect(generateText({ model, prompt: 'hi', maxRetries: 0 })).rejects.toThrow();
    expect(calls).toEqual(['https://wrong.example.com/v9/chat/completions']);
  });

  it('fails clearly when the API key is missing', async () => {
    await expect(manager.getModel({ provider: 'kimi', modelId: 'kimi-k3.1-pro' })).rejects.toThrow(/^Kimi \(Moonshot\) API key is not set.*KIMI_API_KEY/);
  });

  it('fails clearly when Qwen has no base URL', async () => {
    process.env.QWEN_API_KEY = 'k';
    await expect(manager.getModel({ provider: 'qwen', modelId: 'qwen-plus' })).rejects.toThrow(/^Qwen[^\n]* needs a base URL.*QWEN_BASE_URL/);
  });

  it('rejects an unknown provider instead of falling back to the default model', () => {
    expect(() => parseModelId('moonshot/kimi-k3')).toThrow(/Unknown model provider 'moonshot'/);
  });
});
