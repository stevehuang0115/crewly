import { describe, it, expect } from 'vitest';
import {
  OPENAI_COMPATIBLE_PRESETS,
  OPENAI_COMPATIBLE_PROVIDERS,
  compatibleSupportedModels,
  isOpenAiCompatibleProvider,
  resolveCompatibleBaseUrl,
} from './openai-compatible-presets.js';
import { SUPPORTED_MODELS } from './types.js';

describe('openai-compatible presets', () => {
  it('has a docs link on every preset and every preset model (none from memory)', () => {
    let examined = 0;
    for (const provider of OPENAI_COMPATIBLE_PROVIDERS) {
      const preset = OPENAI_COMPATIBLE_PRESETS[provider];
      expect(preset.docsUrl).toMatch(/^https:\/\//);
      examined += 1;
      for (const model of preset.models) {
        expect(model.docsUrl).toMatch(/^https:\/\//);
        examined += 1;
      }
    }
    expect(examined).toBeGreaterThan(OPENAI_COMPATIBLE_PROVIDERS.length);
  });

  it('keeps SUPPORTED_MODELS in step with the presets', () => {
    const expected = compatibleSupportedModels();
    expect(expected.length).toBeGreaterThan(0);
    for (const entry of expected) {
      expect(SUPPORTED_MODELS).toContainEqual(entry);
    }
  });

  it('recognises only the preset providers', () => {
    expect(isOpenAiCompatibleProvider('kimi')).toBe(true);
    expect(isOpenAiCompatibleProvider('deepseek')).toBe(false);
    expect(isOpenAiCompatibleProvider('azure')).toBe(false);
  });

  it('resolves default and overridden base URLs without a trailing slash', () => {
    expect(resolveCompatibleBaseUrl('kimi', {})).toBe('https://api.moonshot.ai/v1');
    expect(resolveCompatibleBaseUrl('kimi', { KIMI_BASE_URL: 'https://api.moonshot.cn/v1///' })).toBe(
      'https://api.moonshot.cn/v1',
    );
  });

  it('throws a clear error naming the env var when Qwen has no base URL', () => {
    expect(() => resolveCompatibleBaseUrl('qwen', {})).toThrow(/QWEN_BASE_URL/);
  });
});
