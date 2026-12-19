import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { NORMS, filler, padToLive } from './live-padding.js';

const BARE = ['## Your Identity', '## Your Soul', '## Available Skills', '## Project References', '## Communication\n\n### Reporting Progress', '## Learning from Experience'].join('\n\ntext\n\n');

/** Positions of the given headings, in the order given. */
const positions = (text: string, headings: string[]): number[] => headings.map((h) => `\n${text}`.indexOf(`\n${h}`));

describe('filler', () => {
  it('produces exactly the requested bytes, deterministically', () => {
    for (const n of [1, 80, 5000]) expect(Buffer.byteLength(filler(n, 3))).toBe(n);
    expect(filler(500, 3)).toBe(filler(500, 3));
    expect(filler(500, 3)).not.toBe(filler(500, 4));
    expect(filler(0, 1)).toBe('');
  });
});

describe('padToLive', () => {
  it('inserts the live sections in live order', () => {
    const text = padToLive(BARE, 'developer');
    const at = positions(text, ['## Your Identity', '## Your Previous Knowledge', '## Your Project Knowledge', '## Standing Answers', '## Your Soul', '## Your Self-Model', '## Available Skills', '## Team Norms\n', '## Current Mission Context', '## Project References', '## Why You Are Awake', '## Communication', '## Team Norms & SOPs', '## Learning from Experience']);
    expect(at.every((p) => p >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('carries the norms twice, as live prompts do', () => {
    const count = (text: string, s: string) => text.split(s).length - 1;
    const dev = padToLive(BARE, 'developer');
    expect(NORMS.slice(0, 5).map((n) => count(dev, `# Norm: ${n.title}\n`))).toEqual([2, 2, 2, 2, 2]);
    const lead = padToLive(BARE, 'team-leader');
    expect(NORMS.map((n) => count(lead, `# Norm: ${n.title}\n`))).toEqual([2, 2, 2, 2, 1, 1]);
  });

  it('refuses a prompt with a missing or repeated anchor', () => {
    expect(() => padToLive('## Your Identity\n', 'developer')).toThrow(/found 0 times/);
    expect(() => padToLive(`${BARE}\n## Your Soul\n`, 'developer')).toThrow(/found 2 times/);
  });

  it('is what the frozen files were generated with', () => {
    for (const [file, floor, ceiling] of [['developer.md', 85_700, 104_800], ['team-leader.md', 100_600, 122_900]] as const) {
      const text = fs.readFileSync(path.resolve(fileURLToPath(import.meta.url), '../../../instructions', file), 'utf8');
      expect(text).toContain('## Team Norms & SOPs');
      expect(Buffer.byteLength(text)).toBeGreaterThan(floor);
      expect(Buffer.byteLength(text)).toBeLessThan(ceiling);
    }
  });
});
