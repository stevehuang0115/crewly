import { permissionGrowth } from './plugin-permissions.js';

describe('permissionGrowth', () => {
  it('is empty for the same permissions', () => {
    const p = { network: ['a.com'], spendsMoney: true };
    expect(permissionGrowth(p, { ...p })).toEqual([]);
  });
  it('is empty when permissions shrink or are dropped', () => {
    expect(permissionGrowth({ network: ['a.com', 'b.com'], spendsMoney: true }, { network: ['a.com'] })).toEqual([]);
    expect(permissionGrowth({ secrets: ['k'] }, undefined)).toEqual([]);
  });
  it('reports every field that grew, spendsMoney included', () => {
    const grown = permissionGrowth(
      { network: ['a.com'], filesystem: { read: ['~/x'] } },
      { network: ['a.com', 'b.com'], filesystem: { read: ['~/x'], write: ['~/y'] }, spendsMoney: true, ui: { comments: true } },
    );
    expect(grown).toEqual(['network', 'filesystem.write', 'spendsMoney', 'ui.comments']);
  });
  it('treats a first permission as growth from nothing', () => {
    expect(permissionGrowth(undefined, { browser: { sites: ['x.com'] } })).toEqual(['browser.sites']);
  });
});
