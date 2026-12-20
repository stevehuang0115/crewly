import { describe, it, expect } from 'vitest';
import { describePermissions, describeRequirements, humanizeId, joinNames, licenseLabel } from './plugin-format';

describe('describePermissions', () => {
  it('returns nothing without permissions', () => {
    expect(describePermissions(undefined)).toEqual([]);
    expect(describePermissions({})).toEqual([]);
  });

  it('lists every kind, with money highlighted and the page row last', () => {
    const rows = describePermissions({
      network: ['flow.google.com'],
      filesystem: { read: ['video/'], write: ['video/'] },
      secrets: ['FLOW_TOKEN'],
      system: ['ffmpeg'],
      spendsMoney: true,
      ui: { comments: true },
    });
    expect(rows.map((r) => r.text)).toEqual([
      'Open flow.google.com',
      'Read files in video/',
      'Write files in video/',
      'Use the saved secret FLOW_TOKEN',
      'Use the program ffmpeg',
      'Spend money',
      'Show a page on Crewly Cloud',
    ]);
    expect(rows.find((r) => r.key === 'money')?.spendsMoney).toBe(true);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });

  it('does not list money when spendsMoney is false', () => {
    expect(describePermissions({ spendsMoney: false })).toEqual([]);
  });

  it('uses the given note for the money row', () => {
    const rows = describePermissions({ spendsMoney: true }, 'Uses Flow credits.');
    expect(rows[0].note).toBe('Uses Flow credits.');
  });
});

describe('describeRequirements', () => {
  it('is empty when nothing is needed', () => {
    expect(describeRequirements({ requiresSkills: [], requiresTools: [] })).toEqual([]);
  });
  it('names skills and programs', () => {
    expect(describeRequirements({ requiresSkills: ['chrome'], requiresTools: [{ name: 'ffmpeg' }] })).toEqual([
      'Skills: chrome.',
      'Programs on your machine: ffmpeg.',
    ]);
  });
});

describe('joinNames', () => {
  it('joins zero, one, two and three names', () => {
    expect(joinNames([])).toBe('');
    expect(joinNames(['a'])).toBe('a');
    expect(joinNames(['a', 'b'])).toBe('a and b');
    expect(joinNames(['a', 'b', 'c'])).toBe('a, b and c');
  });
});

describe('humanizeId and licenseLabel', () => {
  it('makes a skill id readable', () => {
    expect(humanizeId('flow-generate-video')).toBe('Flow generate video');
    expect(humanizeId('')).toBe('');
  });
  it('prints Free for official or free plugins', () => {
    expect(licenseLabel({ license: 'MIT', official: true })).toBe('Free');
    expect(licenseLabel({ license: 'free' })).toBe('Free');
    expect(licenseLabel({ license: 'MIT', official: false })).toBe('MIT');
  });
});
