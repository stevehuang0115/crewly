import { describe, it, expect } from 'vitest';
import { describeRole, describeAddedPermission, describePath, describePermissions, describeRequirements, siteHost, humanizeId, joinNames, licenseLabel } from './plugin-format';

describe('describePermissions', () => {
  it('returns nothing without permissions', () => {
    expect(describePermissions(undefined)).toEqual([]);
    expect(describePermissions({})).toEqual([]);
  });

  it('lists every kind, with money highlighted and the page row last', () => {
    const rows = describePermissions({
      agentRoles: ['developer'],
      browser: { sites: ['https://flow.google.com/*'] },
      network: ['api.example.com'],
      filesystem: { read: ['$PROJECT/video/**', '$PROJECT/notes/**'], write: ['$PROJECT/video/**', '$PROJECT/out/**'] },
      secrets: ['FLOW_TOKEN'],
      system: ['ffmpeg'],
      spendsMoney: true,
      ui: { comments: true },
    });
    expect(rows.map((r) => r.text)).toEqual([
      'Work with team members whose role is developer',
      'Open flow.google.com in your browser',
      'Connect to api.example.com',
      "Read and write files in your project's video folder",
      "Read files in your project's notes folder",
      "Write files in your project's out folder",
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
    expect(describeRequirements({
      requiresSkills: [{ id: 'chrome-control', name: 'Chrome control' }],
      requiresTools: [{ name: 'ffmpeg', status: 'ok' }, { name: 'sox', status: 'missing' }, { name: 'git', status: 'unchecked' }],
    })).toEqual([
      'Chrome control',
      'ffmpeg: you already have it',
      'sox: not found on this machine',
      'git: not checked',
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

describe('permission coverage', () => {
  /** Every key the backend validator accepts (PluginPermissions). Keep in step with plugin.types. */
  const SAMPLE: Record<string, unknown> = {
    agentRoles: ['developer'],
    browser: { sites: ['https://a.example/*'] },
    network: ['b.example'],
    filesystem: { read: ['$PROJECT/x/**'] },
    secrets: ['TOKEN'],
    spendsMoney: true,
    system: ['ffmpeg'],
    ui: { appData: ['notes'], comments: true },
  };
  it('gives every accepted key at least one row', () => {
    for (const [key, value] of Object.entries(SAMPLE)) {
      const rows = describePermissions({ [key]: value } as never);
      expect(rows.length, key).toBeGreaterThan(0);
      expect(rows.some((r) => r.key.startsWith('other:')), key).toBe(false);
    }
  });
  it('shows an unknown key as a generic row, never nothing', () => {
    const rows = describePermissions({ teleport: true } as never);
    expect(rows).toHaveLength(1);
    expect(rows[0].key).toBe('other:teleport');
  });
  it('words ui app data and comments in the page row note', () => {
    const row = describePermissions({ ui: { appData: ['a'], comments: true } })[0];
    expect(row.note).toMatch(/keeps its own information/);
    expect(row.note).toMatch(/comment/);
  });
});

describe('siteHost, describePath, describeAddedPermission', () => {
  it('reads the host out of a site pattern', () => {
    expect(siteHost('https://flow.google.com/*')).toBe('flow.google.com');
    expect(siteHost('flow.google.com')).toBe('flow.google.com');
  });
  it('says a path in words', () => {
    expect(describePath('$PROJECT/video/**')).toBe("your project's video folder");
    expect(describePath('$PROJECT/**')).toBe('your project');
  });
  it('words every growth field and falls back for unknown ones', () => {
    expect(describeAddedPermission('browser.sites')).toBe('open more sites in your browser');
    expect(describeAddedPermission('mystery')).toBe('more access (mystery)');
  });
});

describe('describeRole', () => {
  it('says anyone on the team for "*"', () => {
    expect(describeRole('*')).toBe('Work with anyone on your team');
    expect(describePermissions({ agentRoles: ['*'] })[0].text).toBe('Work with anyone on your team');
  });

  it('reads hyphenated and short role ids as plain words', () => {
    expect(describeRole('team-leader')).toBe('Work with team members whose role is team leader');
    expect(describeRole('qa')).toBe('Work with team members whose role is QA');
    expect(describeRole('sales')).toBe('Work with team members whose role is sales');
    expect(describeRole('developer')).toBe('Work with team members whose role is developer');
  });
});
