import { isRecentSlackTs } from './slack-owner.util.js';

describe('isRecentSlackTs', () => {
  const now = 1_800_000_000_000;

  it('is true within the age limit and false beyond it', () => {
    expect(isRecentSlackTs(String(now / 1000 - 30), 60_000, now)).toBe(true);
    expect(isRecentSlackTs(String(now / 1000 - 90), 60_000, now)).toBe(false);
  });

  it('is false for an unreadable ts', () => {
    expect(isRecentSlackTs('nope', 60_000, now)).toBe(false);
  });
});
