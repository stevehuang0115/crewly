import type { PluginManifest, PluginRegistry, PluginRegistryItem } from './plugin-manifest.types.js';
import { validatePluginManifest } from './plugin-manifest.validator.js';

describe('plugin manifest types', () => {
  it('a skills-only manifest satisfies PluginManifest and validates', () => {
    const manifest: PluginManifest = {
      schemaVersion: 1,
      id: 'rednote',
      name: 'RedNote',
      version: '1.0.0',
      description: 'RedNote skills.',
      author: 'Crewly',
      license: 'MIT',
      category: 'media',
      tags: [],
      crewly: { minVersion: '1.49.0' },
      platforms: ['darwin'],
      skills: [],
    };
    expect(validatePluginManifest(manifest, { skillExists: () => true }).valid).toBe(true);
  });

  it('a registry item has type plugin and a checksum', () => {
    const item: PluginRegistryItem = {
      id: 'rednote',
      type: 'plugin',
      name: 'RedNote',
      description: 'RedNote skills.',
      author: 'Crewly',
      tags: [],
      license: 'MIT',
      version: '1.0.0',
      category: 'media',
      source: 'config/plugins/rednote',
      assets: { archive: '', checksum: 'sha256:abc', sizeBytes: 1 },
      metadata: { platforms: ['darwin'], includesSkills: [], hasUi: false, spendsMoney: false },
    };
    const registry: PluginRegistry = {
      schemaVersion: 1,
      lastUpdated: '2026-12-19T00:00:00.000Z',
      cdnBaseUrl: '',
      source: '',
      items: [item],
    };
    expect(registry.items[0].type).toBe('plugin');
  });
});
