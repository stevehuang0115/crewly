import { describe, expect, it } from 'vitest';
import { doneSince, findPlaces, greetingOf, matchedOldName, PLACES } from './today.utils';

describe('today.utils', () => {
  it('greets by the hour', () => {
    expect([greetingOf(8), greetingOf(13), greetingOf(21)]).toEqual(['Good morning', 'Good afternoon', 'Good evening']);
  });

  it('keeps only what finished today, newest first', () => {
    const since = Date.parse('2026-12-22T00:00:00Z');
    const tickets = [
      { id: 'a', title: 'Old', completedAt: '2026-12-21T23:00:00Z' },
      { id: 'b', title: 'Early', completedAt: '2026-12-22T01:00:00Z' },
      { id: 'c', title: 'Late', completedAt: '2026-12-22T09:00:00Z' },
      { id: 'd', title: 'No time', completedAt: null },
    ];
    expect(doneSince(tickets as never, since).map((d) => d.title)).toEqual(['Late', 'Early']);
  });

  it('finds a page under the name it had before', () => {
    expect(findPlaces('dashboard').map((p) => p.name)).toEqual(['Today']);
    expect(matchedOldName(PLACES[0], 'dashboard')).toBe('dashboard');
    expect(matchedOldName(PLACES[0], 'tod')).toBeNull();
    expect(findPlaces('quota').map((p) => p.href)).toEqual(['/usage']);
    expect(findPlaces('')).toHaveLength(PLACES.length);
  });
});
