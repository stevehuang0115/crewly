import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseClaudeOutput } from './claude-usage.js';

/** A real `claude -p --output-format json` result, scrubbed. */
const fixture = readFileSync(new URL('./claude-output.fixture.json', import.meta.url), 'utf-8');

describe('parseClaudeOutput', () => {
  it('reads the four token counts of a captured CLI result', () => {
    const report = parseClaudeOutput(fixture);
    expect(report.usage).toEqual({ inputTokens: 2, outputTokens: 4, cacheReadTokens: 12350, cacheWriteTokens: 7285 });
    expect(report.modelIds).toEqual(['claude-opus-5-5']);
    expect(report.isError).toBe(false);
    expect(report.costUsd).toBeCloseTo(0.060838, 6);
    expect(report.turns).not.toBeNull();
  });

  it('falls back to the top-level usage', () => {
    const report = parseClaudeOutput(
      JSON.stringify({
        type: 'result',
        usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
      })
    );
    expect(report.usage).toEqual({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 });
    expect(report.turns).toBeNull();
    expect(report.costUsd).toBeNull();
  });

  it.each([
    ['unreadable output', 'Error: boom'],
    ['no usage', '{"type":"result","result":"done"}'],
    ['a missing field', '{"type":"result","usage":{"input_tokens":5,"output_tokens":5}}'],
    [
      'all zero',
      '{"type":"result","usage":{"input_tokens":0,"output_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}',
    ],
  ])('reports %s as missing, not as zero', (_name, stdout) => {
    expect(parseClaudeOutput(stdout).usage).toBeNull();
  });

  it('marks error results', () => {
    expect(parseClaudeOutput('{"type":"result","is_error":true}').isError).toBe(true);
    expect(parseClaudeOutput('').isError).toBe(true);
  });
});
