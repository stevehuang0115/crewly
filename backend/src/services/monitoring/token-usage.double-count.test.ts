/**
 * Antigravity steps recorded twice (once in a turn, once from the CLI's files)
 * are removed from the ledger, and Gemini 4 is priced with its cache rate.
 */

import { dropAntigravityDoubleCounts, eventCostUsd, type SessionUsageRecord, type TokenUsageEvent } from './token-usage.service.js';

const STEP = 'antigravity-cli-default';
const at = (s: number): string => new Date(Date.UTC(2026, 11, 24, 10, 0, s)).toISOString();
const step = (s: number, input: number, output: number): TokenUsageEvent => ({ timestamp: at(s), agentId: 'a', input, output, model: STEP });
const turn = (s: number, input: number, output: number, steps: number): TokenUsageEvent => ({ timestamp: at(s), agentId: 'a', input, output, model: 'gemini-4-neon-high', steps, cachedInput: 0 });
const record = (events: TokenUsageEvent[]): SessionUsageRecord => ({ sessionName: 's', agentId: 'a', totalInput: 0, totalOutput: 0, eventCount: events.length, events });

describe('dropAntigravityDoubleCounts', () => {
  it('removes the steps a turn already counts and keeps those of a turn that was cut off', () => {
    const r = record([step(1, 100, 1), turn(2, 100, 1, 1), step(3, 200, 2), step(4, 300, 3), step(5, 40, 4), step(6, 50, 5), step(7, 60, 6), turn(8, 150, 15, 3)]);
    expect(dropAntigravityDoubleCounts([r])).toBe(4);
    expect(r.events.map((e) => [e.model === STEP, e.input])).toEqual([[false, 100], [true, 200], [true, 300], [false, 150]]);
    expect(r).toMatchObject({ eventCount: 4, totalInput: 750, totalOutput: 21 });
  });

  it('removes one step per turn when two turns look the same, and nothing on a second pass', () => {
    const r = record([step(1, 100, 1), turn(2, 100, 1, 1), step(3, 100, 1), turn(4, 100, 1, 1), step(5, 100, 1)]);
    expect(dropAntigravityDoubleCounts([r])).toBe(2);
    expect(r.events).toHaveLength(3);
    expect(dropAntigravityDoubleCounts([record([step(1, 100, 1), step(2, 9, 9)])])).toBe(0);
  });
});

describe('Gemini 4 prices', () => {
  it('prices Neon by its id with the effort, cached input at the cache rate', () => {
    expect(eventCostUsd({ model: 'gemini-4-neon-medium', input: 1_000_000, output: 100_000, cachedInput: 2_000_000 })).toBeCloseTo(3 + 1.5 + 0.3, 6);
    expect(eventCostUsd({ model: 'Gemini 4 Neon (Medium)', input: 1_000_000, output: 0, cachedInput: 0 })).toBeCloseTo(3, 6);
    expect(eventCostUsd({ model: STEP, input: 1_000_000, output: 0, cachedInput: 1_000_000 })).toBeCloseTo(3.15, 6);
  });
});
