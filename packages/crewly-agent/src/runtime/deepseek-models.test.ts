import { describe, it, expect } from 'vitest';
import {
  DEEPSEEK_DEFAULT_MODEL_ID,
  deepseekTurnKey,
  prepareDeepseekRequestBody,
  resolveDeepseekModel,
} from './deepseek-models.js';

describe('resolveDeepseekModel', () => {
  it('uses deepseek-flash as the default id', () => {
    expect(DEEPSEEK_DEFAULT_MODEL_ID).toBe('deepseek-flash');
  });

  it('maps saved deepseek-chat to flash with thinking off', () => {
    expect(resolveDeepseekModel('deepseek-chat')).toEqual({ apiModel: 'deepseek-flash', thinking: 'disabled', legacy: true });
  });

  it('maps saved deepseek-reasoner to flash with thinking on', () => {
    expect(resolveDeepseekModel('deepseek-reasoner')).toEqual({ apiModel: 'deepseek-flash', thinking: 'enabled', legacy: true });
  });

  it('tolerates the provider prefix and the retired v4-flash alias', () => {
    expect(resolveDeepseekModel('deepseek/deepseek-chat').apiModel).toBe('deepseek-flash');
    expect(resolveDeepseekModel('deepseek-v4-flash').apiModel).toBe('deepseek-flash');
  });

  it('passes current and unknown ids through unchanged', () => {
    expect(resolveDeepseekModel('deepseek-v4-pro')).toEqual({ apiModel: 'deepseek-v4-pro', legacy: false });
    expect(resolveDeepseekModel('deepseek-flash').legacy).toBe(false);
    expect(resolveDeepseekModel('something-else').apiModel).toBe('something-else');
  });
});

describe('deepseekTurnKey', () => {
  it('keys tool turns by first tool-call id and others by text', () => {
    expect(deepseekTurnKey(['a', 'b'], 'x')).toBe('t:a');
    expect(deepseekTurnKey([], 'hello')).toBe('c:hello');
  });
});

describe('prepareDeepseekRequestBody', () => {
  const tools = [{ type: 'function', function: { name: 'f' } }];
  const history = (extra: Record<string, unknown> = {}) => ({
    model: 'deepseek-flash',
    tools,
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1' }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
    ],
    ...extra,
  });

  it('attaches captured reasoning to earlier assistant turns when tools are present', () => {
    const out = prepareDeepseekRequestBody(history(), new Map([['t:call_1', 'because']]));
    expect((out.messages as any[])[1].reasoning_content).toBe('because');
    expect(out.thinking).toBeUndefined();
  });

  it('falls back to thinking disabled when an assistant turn has no captured reasoning', () => {
    const out = prepareDeepseekRequestBody(history(), new Map());
    expect(out.thinking).toEqual({ type: 'disabled' });
    expect((out.messages as any[]).some((m) => 'reasoning_content' in m)).toBe(false);
  });

  it('leaves requests without tools alone', () => {
    const body = { model: 'deepseek-flash', messages: [{ role: 'assistant', content: 'hi' }] };
    expect(prepareDeepseekRequestBody(body, new Map())).toEqual(body);
  });

  it('forces thinking off for deepseek-chat and does not touch messages', () => {
    const out = prepareDeepseekRequestBody(history({ model: 'deepseek-chat' }), new Map());
    expect(out.model).toBe('deepseek-flash');
    expect(out.thinking).toEqual({ type: 'disabled' });
    expect((out.messages as any[])[1].reasoning_content).toBeUndefined();
  });

  it('maps deepseek-reasoner to flash with thinking enabled and passes reasoning back', () => {
    const out = prepareDeepseekRequestBody(history({ model: 'deepseek-reasoner' }), new Map([['t:call_1', 'r']]));
    expect(out.model).toBe('deepseek-flash');
    expect(out.thinking).toEqual({ type: 'enabled' });
    expect((out.messages as any[])[1].reasoning_content).toBe('r');
  });

  it('does not mutate the input body', () => {
    const body = history();
    const copy = JSON.stringify(body);
    prepareDeepseekRequestBody(body, new Map([['t:call_1', 'r']]));
    expect(JSON.stringify(body)).toBe(copy);
  });

  it('matches text-only assistant turns by their text', () => {
    const body = { model: 'deepseek-flash', tools, messages: [{ role: 'assistant', content: 'hello' }, { role: 'user', content: 'x' }] };
    const out = prepareDeepseekRequestBody(body, new Map([['c:hello', 'why']]));
    expect((out.messages as any[])[0].reasoning_content).toBe('why');
  });
});
