import { PLUGIN_SKILL_STATES } from './plugin-api.types.js';

describe('plugin-api.types', () => {
  it('lists the four skill states the pages show', () => {
    expect([...PLUGIN_SKILL_STATES]).toEqual(['not_installed', 'yours_already', 'brought_by_plugin', 'edited_by_you']);
  });
});
