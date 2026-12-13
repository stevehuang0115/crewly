import { describe, it, expect } from 'vitest';
import { lacksToolSupport, isUnusableModelId } from './ollama-models';

const noTools = { id: 'ollama/llama3:latest', name: 'llama3:latest', capabilities: ['completion'] };
const tools = { id: 'ollama/qwen2.5:7b', name: 'qwen2.5:7b', capabilities: ['completion', 'tools'] };
const unknown = { id: 'ollama/local', name: 'local' };

describe('lacksToolSupport', () => {
  it('is true only when capabilities are reported without tools', () => {
    expect(lacksToolSupport(noTools)).toBe(true);
    expect(lacksToolSupport(tools)).toBe(false);
    expect(lacksToolSupport(unknown)).toBe(false);
    expect(lacksToolSupport({ ...unknown, capabilities: [] })).toBe(false);
  });
});

describe('isUnusableModelId', () => {
  it('matches the id with or without the latest tag', () => {
    expect(isUnusableModelId('ollama/llama3:latest', [noTools])).toBe(true);
    expect(isUnusableModelId('ollama/llama3', [noTools])).toBe(true);
  });

  it('is false for usable, undiscovered or empty ids', () => {
    expect(isUnusableModelId('ollama/qwen2.5:7b', [noTools, tools])).toBe(false);
    expect(isUnusableModelId('ollama/other', [noTools])).toBe(false);
    expect(isUnusableModelId(undefined, [noTools])).toBe(false);
  });
});
