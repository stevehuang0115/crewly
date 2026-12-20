import { describe, it, expect } from 'vitest';
import { toProviderError, toToolsUnsupportedError } from './model-errors.js';

const ollama = { provider: 'ollama', modelId: 'llama3' } as const;
const rejection = new Error('registry.ollama.ai/library/llama3:latest does not support tools');

describe('toToolsUnsupportedError', () => {
  it('names the model and says what to do', () => {
    const error = toToolsUnsupportedError(rejection, ollama);
    expect(error?.message).toBe(
      'Model ollama/llama3 does not support tools, so it cannot run an agent. Choose a model with tool support.',
    );
    expect(error?.cause).toBe(rejection);
  });

  it('accepts a non-Error value', () => {
    expect(toToolsUnsupportedError('x does not support tools', ollama)).toBeInstanceOf(Error);
  });

  it('ignores other failures and other providers', () => {
    expect(toToolsUnsupportedError(new Error('model not found'), ollama)).toBeUndefined();
    expect(toToolsUnsupportedError(undefined, ollama)).toBeUndefined();
    expect(toToolsUnsupportedError(rejection, { provider: 'openai', modelId: 'gpt' })).toBeUndefined();
  });
});

describe('toProviderError', () => {
  const model = { provider: 'openai', modelId: 'gpt-x' } as const;

  it('takes the status and message from the SDK retry wrapper', () => {
    const last = Object.assign(new Error('Rate limit reached'), { statusCode: 429 });
    const wrapped = Object.assign(new Error('Failed after 3 attempts.'), { lastError: last });
    const result = toProviderError(wrapped, model);
    expect(result?.message).toBe('Model openai/gpt-x request failed (HTTP 429): Rate limit reached');
    expect(result?.cause).toBe(wrapped);
  });

  it.each([
    ['a plain string', 'overloaded', 'overloaded'],
    ['a stream error chunk', { type: 'error', error: { message: 'overloaded' } }, 'overloaded'],
    ['an object without a message', { code: 7 }, '{"code":7}'],
  ])('reads %s', (_name, error, said) => {
    expect(toProviderError(error, model)?.message).toBe(`Model openai/gpt-x request failed: ${said}`);
  });

  it('returns undefined when the stream reported nothing', () => {
    expect(toProviderError(undefined, model)).toBeUndefined();
  });
});
