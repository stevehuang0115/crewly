import { describe, it, expect } from 'vitest';
import { toToolsUnsupportedError } from './model-errors.js';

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
