/**
 * Tests for key sync card text helpers.
 *
 * @module components/Settings/keysync-text.test
 */

import { describe, it, expect } from 'vitest';
import { fingerprintMatches, plainError } from './keysync-text';

describe('plainError', () => {
  it.each([
    ['send: 502 bad_gateway', 'Could not reach Crewly Cloud, will retry.'],
    ['poll: fetch failed', 'Could not reach Crewly Cloud, will retry.'],
    ['send: 429 too_many_requests', 'Crewly Cloud asked us to slow down; retrying.'],
    ['send: 409 recipient_key_mismatch', "This machine's key sync identity changed. Turn off and on again."],
    ['poll: something odd', 'Key sync hit an error. Details are in the Crewly log.'],
  ])('%s', (raw, text) => {
    expect(plainError(raw)).toBe(text);
    expect(plainError(raw)).not.toMatch(/\b(502|429|409)\b/);
  });
});

describe('fingerprintMatches', () => {
  it('ignores case, spaces and dashes, and refuses wrong or empty values', () => {
    expect(fingerprintMatches('jjjj kkkk-llll mmmm', 'JJJJ-KKKK-LLLL-MMMM')).toBe(true);
    expect(fingerprintMatches('JJJJ-KKKK-LLLL-MMMN', 'JJJJ-KKKK-LLLL-MMMM')).toBe(false);
    expect(fingerprintMatches('', '')).toBe(false);
    expect(fingerprintMatches('JJJJ', 'JJJJ-KKKK-LLLL-MMMM')).toBe(false);
  });
});
