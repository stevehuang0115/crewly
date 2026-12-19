import { existsSync, readFileSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { treeHashFromEntries } from '../../../../config/plugins/tree-hash.js';
import type { InstalledItemRecord, InstalledItemsManifest } from '../../types/marketplace.types.js';
import type { PluginManifest, PluginRegistryItem } from './plugin-manifest.types.js';
import {
  compareVersions,
  installPlugin,
  uninstallPlugin,
  type PluginInstallerDeps,
  type PluginSkillItem,
} from './plugin-installer.service.js';

/** Shipped skill files per id and version (what the CDN serves). */
function shippedSkillFiles(id: string, version: string): Record<string, string> {
  return { 'SKILL.md': `# ${id} ${version}\n`, 'execute.sh': `echo ${id} ${version}\n` };
}

/** Builds the plugin folder (as entries) with the given skills. */
function pluginEntries(skills: Array<{ id: string; version: string; required?: boolean }>, extra: Partial<PluginManifest> = {}): Map<string, Buffer> {
  const manifest = {
    schemaVersion: 1,
    id: 'video-studio',
    name: 'Video Studio',
    version: '1.0.0',
    description: 'Make short videos.',
    author: 'Crewly',
    license: 'MIT',
    category: 'media',
    tags: ['video'],
    crewly: { minVersion: '1.49.0' },
    platforms: ['darwin', 'linux'],
    skills: skills.map((s) => ({ id: s.id, version: s.version, required: s.required ?? true })),
    migrates: { fromSkills: skills.map((s) => ({ id: s.id, minVersion: s.version })) },
    ...extra,
  };
  const entries = new Map<string, Buffer>();
  entries.set('plugin.json', Buffer.from(JSON.stringify(manifest, null, 2)));
  entries.set('README.md', Buffer.from('# Video Studio\n'));
  return entries;
}

function registryItem(entries: Map<string, Buffer>, overrides: Partial<PluginRegistryItem> = {}): PluginRegistryItem {
  const tree = treeHashFromEntries(entries);
  return {
    id: 'video-studio',
    type: 'plugin',
    name: 'Video Studio',
    description: 'Make short videos.',
    author: 'Crewly',
    version: '1.0.0',
    category: 'media',
    tags: ['video'],
    license: 'MIT',
    source: 'config/plugins/video-studio',
    assets: { archive: 'config/plugins/video-studio', checksum: tree.checksum, sizeBytes: tree.sizeBytes },
    metadata: { files: tree.files } as PluginRegistryItem['metadata'],
    ...overrides,
  };
}

interface World {
  home: string;
  skillsDir: string;
  pluginsDir: string;
  dataDir: string;
  records: InstalledItemRecord[];
  registry: Map<string, PluginSkillItem>;
  /** Plugin folder served by fetchFile. */
  served: Map<string, Buffer>;
  deps: PluginInstallerDeps;
  refreshes: number;
  installCalls: string[];
  updateCalls: string[];
  failUpdate: boolean;
  failSettings: boolean;
  settingsCalls: Array<{ id: string; defaults: unknown; prompts: Record<string, string> }>;
}

async function writeSkillDir(dir: string, files: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
}

async function makeWorld(skills: Array<{ id: string; version: string }>): Promise<World> {
  const home = await mkdtemp(path.join(tmpdir(), 'plugin-installer-test-'));
  const w: World = {
    home,
    skillsDir: path.join(home, 'skills'),
    pluginsDir: path.join(home, 'plugins'),
    dataDir: path.join(home, 'plugin-data'),
    records: [],
    registry: new Map(),
    served: new Map(),
    deps: undefined as unknown as PluginInstallerDeps,
    refreshes: 0,
    installCalls: [],
    updateCalls: [],
    failUpdate: false,
    failSettings: false,
    settingsCalls: [],
  };
  for (const s of skills) {
    w.registry.set(s.id, { id: s.id, version: s.version, source: `config/skills/agent/marketplace/${s.id}`, files: ['SKILL.md', 'execute.sh'] });
  }
  const skillFile = (rel: string): Buffer => {
    // rel: config/skills/agent/marketplace/<id>/<file>
    const [, , , , id, file] = rel.split('/');
    const item = w.registry.get(id);
    if (!item) throw new Error(`404 ${rel}`);
    return Buffer.from(shippedSkillFiles(id, item.version)[file]);
  };
  const installFolder = async (id: string): Promise<void> => {
    await writeSkillDir(path.join(w.skillsDir, id), shippedSkillFiles(id, w.registry.get(id)!.version));
  };
  w.deps = {
    fetchFile: async (rel) => {
      if (rel.startsWith('config/plugins/video-studio/')) {
        const data = w.served.get(rel.slice('config/plugins/video-studio/'.length));
        if (!data) throw new Error(`404 ${rel}`);
        return data;
      }
      return skillFile(rel);
    },
    getSkillItem: async (id) => w.registry.get(id) ?? null,
    installSkill: async (id, extras) => {
      w.installCalls.push(id);
      await installFolder(id);
      w.records.push({ id, type: 'skill', name: id, version: w.registry.get(id)!.version, installedAt: 'now', installPath: path.join(w.skillsDir, id), ...extras });
      return { success: true, message: 'ok' };
    },
    updateSkill: async (id) => {
      w.updateCalls.push(id);
      if (w.failUpdate) return { success: false, message: 'update boom' };
      await rm(path.join(w.skillsDir, id), { recursive: true, force: true });
      await installFolder(id);
      const rec = w.records.find((r) => r.id === id)!;
      rec.version = w.registry.get(id)!.version;
      return { success: true, message: 'ok' };
    },
    uninstallSkill: async (id) => {
      await rm(path.join(w.skillsDir, id), { recursive: true, force: true });
      w.records = w.records.filter((r) => r.id !== id);
      return { success: true, message: 'ok' };
    },
    loadManifest: async (): Promise<InstalledItemsManifest> => ({ schemaVersion: 1, items: w.records.map((r) => ({ ...r })) }),
    saveManifest: async (m) => {
      w.records = m.items.map((r) => ({ ...r }));
    },
    refresh: async () => {
      w.refreshes += 1;
    },
    applySettings: async (id, manifest, prompts) => {
      if (w.failSettings) throw new Error('settings boom');
      w.settingsCalls.push({ id, defaults: manifest.defaults, prompts });
      return {};
    },
    pluginsDir: w.pluginsDir,
    dataDir: w.dataDir,
    skillsDir: w.skillsDir,
    platform: 'darwin',
  };
  return w;
}

/** Installs a user skill the way the old marketplace did (no contentHash). */
async function userHasSkill(w: World, id: string, version: string, files?: Record<string, string>): Promise<void> {
  await writeSkillDir(path.join(w.skillsDir, id), files ?? shippedSkillFiles(id, version));
  w.records.push({ id, type: 'skill', name: id, version, installedAt: 'then', installPath: path.join(w.skillsDir, id), installedBy: 'user' });
}

function serve(w: World, entries: Map<string, Buffer>): PluginRegistryItem {
  w.served = entries;
  return registryItem(entries);
}

const skill = (w: World, id: string): InstalledItemRecord => w.records.find((r) => r.id === id)!;

describe('compareVersions', () => {
  it('compares numerically, not as text', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.9.9', '1.0.0')).toBeLessThan(0);
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
  });
});

describe('installPlugin', () => {
  it('installs a fresh plugin with its skills, refreshing once', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    const item = serve(w, pluginEntries([{ id: 'video-brief', version: '1.0.0' }]));
    const result = await installPlugin(item, w.deps);

    expect(result.success).toBe(true);
    expect(result.installedSkills).toEqual(['video-brief']);
    expect(existsSync(path.join(w.pluginsDir, 'video-studio', 'plugin.json'))).toBe(true);
    expect(skill(w, 'video-brief')).toMatchObject({ plugin: 'video-studio', installedBy: 'plugin' });
    expect(skill(w, 'video-brief').contentHash).toMatch(/^sha256:/);
    expect(w.records.find((r) => r.type === 'plugin')).toMatchObject({ id: 'video-studio', version: '1.0.0', checksum: item.assets.checksum });
    expect(w.refreshes).toBe(1);
  });

  it('adopts an unmodified skill at the minimum version without reinstalling it', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    await userHasSkill(w, 'video-brief', '1.0.0');
    const item = serve(w, pluginEntries([{ id: 'video-brief', version: '1.0.0' }]));
    const result = await installPlugin(item, w.deps);

    expect(result.success).toBe(true);
    expect(result.adoptedSkills).toEqual(['video-brief']);
    expect(w.installCalls).toEqual([]);
    expect(w.updateCalls).toEqual([]);
    expect(skill(w, 'video-brief')).toMatchObject({ plugin: 'video-studio', installedBy: 'user' });
    expect(skill(w, 'video-brief').modified).toBeUndefined();
  });

  it('updates an unmodified skill that is below the minimum version', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.1.0' }]);
    await userHasSkill(w, 'video-brief', '1.0.0', shippedSkillFiles('video-brief', '1.0.0'));
    // The old version is unknown to the registry now; a recorded hash tells it is unedited.
    skill(w, 'video-brief').contentHash = (await import('../../../../config/plugins/tree-hash.js')).treeHash(path.join(w.skillsDir, 'video-brief')).checksum;
    const item = serve(w, pluginEntries([{ id: 'video-brief', version: '1.1.0' }]));
    const result = await installPlugin(item, w.deps);

    expect(result.success).toBe(true);
    expect(w.updateCalls).toEqual(['video-brief']);
    expect(skill(w, 'video-brief')).toMatchObject({ version: '1.1.0', plugin: 'video-studio', installedBy: 'user' });
    expect(readFileSync(path.join(w.skillsDir, 'video-brief', 'SKILL.md'), 'utf8')).toContain('1.1.0');
  });

  it('keeps an edited copy at the minimum version and flags it', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    await userHasSkill(w, 'video-brief', '1.0.0', { ...shippedSkillFiles('video-brief', '1.0.0'), 'SKILL.md': '# my edit\n' });
    skill(w, 'video-brief').contentHash = treeOf(shippedSkillFiles('video-brief', '1.0.0'));
    const result = await installPlugin(serve(w, pluginEntries([{ id: 'video-brief', version: '1.0.0' }])), w.deps);

    expect(result.success).toBe(true);
    expect(result.modifiedSkills).toEqual(['video-brief']);
    expect(skill(w, 'video-brief')).toMatchObject({ modified: true, plugin: 'video-studio', installedBy: 'user' });
    expect(readFileSync(path.join(w.skillsDir, 'video-brief', 'SKILL.md'), 'utf8')).toBe('# my edit\n');
  });

  it('keeps an edited copy BELOW the minimum version: the edit check runs before the update', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.1.0' }]);
    await userHasSkill(w, 'video-brief', '1.0.0', { ...shippedSkillFiles('video-brief', '1.0.0'), 'SKILL.md': '# my edit\n' });
    skill(w, 'video-brief').contentHash = treeOf(shippedSkillFiles('video-brief', '1.0.0'));
    const result = await installPlugin(serve(w, pluginEntries([{ id: 'video-brief', version: '1.1.0' }])), w.deps);

    expect(result.success).toBe(true);
    expect(w.updateCalls).toEqual([]);
    expect(result.modifiedSkills).toEqual(['video-brief']);
    expect(skill(w, 'video-brief')).toMatchObject({ version: '1.0.0', modified: true });
    expect(readFileSync(path.join(w.skillsDir, 'video-brief', 'SKILL.md'), 'utf8')).toBe('# my edit\n');
  });

  it('keeps the user copy when it cannot tell (no recorded hash, version differs from the shipped one)', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.1.0' }]);
    await userHasSkill(w, 'video-brief', '1.0.0');
    const result = await installPlugin(serve(w, pluginEntries([{ id: 'video-brief', version: '1.1.0' }])), w.deps);

    expect(result.modifiedSkills).toEqual(['video-brief']);
    expect(w.updateCalls).toEqual([]);
    expect(skill(w, 'video-brief').version).toBe('1.0.0');
  });

  it('keeps the user copy when there is no recorded hash and the files differ from the shipped ones', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    await userHasSkill(w, 'video-brief', '1.0.0', { 'SKILL.md': '# changed\n', 'execute.sh': 'echo changed\n' });
    const result = await installPlugin(serve(w, pluginEntries([{ id: 'video-brief', version: '1.0.0' }])), w.deps);

    expect(result.modifiedSkills).toEqual(['video-brief']);
    expect(readFileSync(path.join(w.skillsDir, 'video-brief', 'SKILL.md'), 'utf8')).toBe('# changed\n');
  });

  it('a failure halfway leaves no half-installed plugin and restores everything', async () => {
    const w = await makeWorld([
      { id: 'video-brief', version: '1.1.0' },
      { id: 'video-render', version: '1.0.0' },
    ]);
    await userHasSkill(w, 'video-brief', '1.0.0');
    skill(w, 'video-brief').contentHash = treeOf(shippedSkillFiles('video-brief', '1.0.0'));
    const before = JSON.stringify(w.records);
    w.failSettings = true;
    const entries = pluginEntries(
      [
        { id: 'video-brief', version: '1.1.0' },
        { id: 'video-render', version: '1.0.0' },
      ],
      { settings: { schema: 'settings.schema.json', defaults: { language: 'en' } } },
    );
    entries.set('settings.schema.json', Buffer.from(JSON.stringify({ properties: { language: { type: 'string' } } })));
    const result = await installPlugin(serve(w, entries), w.deps);

    expect(result.success).toBe(false);
    expect(result.message).toContain('settings boom');
    expect(w.updateCalls).toEqual(['video-brief']); // the update happened, then was undone
    expect(JSON.stringify(w.records)).toBe(before);
    expect(readFileSync(path.join(w.skillsDir, 'video-brief', 'SKILL.md'), 'utf8')).toContain('1.0.0');
    expect(existsSync(path.join(w.skillsDir, 'video-render'))).toBe(false);
    expect(existsSync(path.join(w.pluginsDir, 'video-studio'))).toBe(false);
    expect(existsSync(path.join(w.pluginsDir, 'video-studio-install-tmp'))).toBe(false);
  });

  it('restores the previous plugin folder when a re-install fails', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    const entries = pluginEntries([{ id: 'video-brief', version: '1.0.0' }]);
    expect((await installPlugin(serve(w, entries), w.deps)).success).toBe(true);
    await writeFile(path.join(w.pluginsDir, 'video-studio', 'marker.txt'), 'old');
    w.failSettings = true;
    const next = pluginEntries([{ id: 'video-brief', version: '1.0.0' }], { version: '1.0.1', settings: { schema: 'settings.schema.json', defaults: {} } });
    next.set('settings.schema.json', Buffer.from('{"properties":{}}'));
    const result = await installPlugin(serve(w, next), w.deps);

    expect(result.success).toBe(false);
    expect(await readFile(path.join(w.pluginsDir, 'video-studio', 'marker.txt'), 'utf8')).toBe('old');
  });

  it('passes the settings schema, defaults and default prompts to the settings service', async () => {
    const w = await makeWorld([]);
    const entries = pluginEntries([], { settings: { schema: 'settings.schema.json', defaults: { language: 'en' } } });
    entries.set('settings.schema.json', Buffer.from(JSON.stringify({ properties: { language: { type: 'string' } } })));
    entries.set('prompts/brief.md', Buffer.from('Write a brief.'));
    const result = await installPlugin(serve(w, entries), w.deps);

    expect(result.success).toBe(true);
    expect(result.settingsApplied).toBe(true);
    expect(w.settingsCalls).toEqual([{ id: 'video-studio', defaults: { language: 'en' }, prompts: { 'brief.md': 'Write a brief.' } }]);
  });

  it('marks the sidecar publish pending when nothing can publish (offline or signed out)', async () => {
    const w = await makeWorld([]);
    const entries = pluginEntries([], { ui: { entry: 'ui/index.html', title: 'Board', icon: 'film', placement: ['dashboard'] } });
    entries.set('ui/index.html', Buffer.from('<html></html>'));
    w.deps.publishSidecar = async () => {
      throw new Error('offline');
    };
    const result = await installPlugin(serve(w, entries), w.deps);

    expect(result.success).toBe(true);
    expect(result.publishPending).toBe(true);
    expect(w.records.find((r) => r.type === 'plugin')).toMatchObject({ publishPending: true });
    expect(w.records.find((r) => r.type === 'plugin')?.pluginAppId).toBeUndefined();
  });

  it('records the app id when the sidecar publishes', async () => {
    const w = await makeWorld([]);
    const entries = pluginEntries([], { ui: { entry: 'ui/index.html', title: 'Board', icon: 'film', placement: ['dashboard'] } });
    entries.set('ui/index.html', Buffer.from('<html></html>'));
    w.deps.publishSidecar = async () => 'app-123';
    const result = await installPlugin(serve(w, entries), w.deps);

    expect(result.publishPending).toBeFalsy();
    expect(w.records.find((r) => r.type === 'plugin')).toMatchObject({ pluginAppId: 'app-123' });
  });

  it('refuses an empty checksum, a checksum mismatch, a missing file list and an unsupported platform', async () => {
    const w = await makeWorld([]);
    const entries = pluginEntries([]);
    const item = serve(w, entries);

    const empty = await installPlugin({ ...item, assets: { ...item.assets, checksum: '' } }, w.deps);
    expect(empty.success).toBe(false);

    w.served = new Map(entries);
    w.served.set('README.md', Buffer.from('tampered'));
    const mismatch = await installPlugin(item, w.deps);
    expect(mismatch.success).toBe(false);
    expect(mismatch.message).toContain('checksum mismatch');

    w.served = entries;
    const noFiles = await installPlugin({ ...item, metadata: {} as PluginRegistryItem['metadata'] }, w.deps);
    expect(noFiles.success).toBe(false);

    const win = await installPlugin(item, { ...w.deps, platform: 'win32' });
    expect(win.success).toBe(false);
    expect(win.message).toContain('win32');
    expect(existsSync(path.join(w.pluginsDir, 'video-studio'))).toBe(false);
  });

  it('refuses a skill that is not in the registry', async () => {
    const w = await makeWorld([]);
    const result = await installPlugin(serve(w, pluginEntries([{ id: 'ghost', version: '1.0.0' }])), w.deps);
    expect(result.success).toBe(false);
    expect(w.records).toEqual([]);
  });
});

describe('uninstallPlugin', () => {
  it('removes plugin-installed skills, keeps adopted ones, and keeps plugin-data by default', async () => {
    const w = await makeWorld([
      { id: 'video-brief', version: '1.0.0' },
      { id: 'video-render', version: '1.0.0' },
    ]);
    await userHasSkill(w, 'video-brief', '1.0.0');
    const entries = pluginEntries([
      { id: 'video-brief', version: '1.0.0' },
      { id: 'video-render', version: '1.0.0' },
    ]);
    expect((await installPlugin(serve(w, entries), w.deps)).success).toBe(true);
    await mkdir(path.join(w.dataDir, 'video-studio'), { recursive: true });
    await writeFile(path.join(w.dataDir, 'video-studio', 'settings.json'), '{"language":"fr"}');
    const unpublished: string[] = [];
    w.deps.unpublishSidecar = async (appId) => {
      unpublished.push(appId);
    };
    w.records.find((r) => r.type === 'plugin')!.pluginAppId = 'app-9';

    const result = await uninstallPlugin('video-studio', w.deps);

    expect(result.success).toBe(true);
    expect(w.records.find((r) => r.id === 'video-render')).toBeUndefined();
    expect(existsSync(path.join(w.skillsDir, 'video-render'))).toBe(false);
    expect(skill(w, 'video-brief')).toBeDefined();
    expect(skill(w, 'video-brief').plugin).toBeUndefined();
    expect(existsSync(path.join(w.skillsDir, 'video-brief'))).toBe(true);
    expect(w.records.find((r) => r.type === 'plugin')).toBeUndefined();
    expect(existsSync(path.join(w.pluginsDir, 'video-studio'))).toBe(false);
    expect(unpublished).toEqual(['app-9']);
    expect(existsSync(path.join(w.dataDir, 'video-studio', 'settings.json'))).toBe(true);
  });

  it('deletes plugin-data only when asked', async () => {
    const w = await makeWorld([]);
    expect((await installPlugin(serve(w, pluginEntries([])), w.deps)).success).toBe(true);
    await mkdir(path.join(w.dataDir, 'video-studio'), { recursive: true });
    await writeFile(path.join(w.dataDir, 'video-studio', 'settings.json'), '{}');

    const result = await uninstallPlugin('video-studio', w.deps, { deleteData: true });
    expect(result.success).toBe(true);
    expect(existsSync(path.join(w.dataDir, 'video-studio'))).toBe(false);
  });

  it('fails for a plugin that is not installed', async () => {
    const w = await makeWorld([]);
    const result = await uninstallPlugin('video-studio', w.deps);
    expect(result.success).toBe(false);
  });
});

/** treeHash of in-memory skill files. */
function treeOf(files: Record<string, string>): string {
  return treeHashFromEntries(new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]))).checksum;
}
