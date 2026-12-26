import { existsSync, readFileSync, statSync } from 'fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { treeHashFromEntries } from '../../../../config/plugins/tree-hash.js';
import type { InstalledItemRecord, InstalledItemsManifest } from '../../types/marketplace.types.js';
import type { PluginManifest, PluginRegistryItem } from './plugin-manifest.types.js';
import {
  compareVersions,
  installPlugin,
  uninstallPlugin,
  shippedSkillExistsInPackage,
  type PluginInstallerDeps,
  type PluginSkillItem,
} from './plugin-installer.service.js';
import { ownPluginsDir, recordOwnPluginTeam } from './own-plugins.service.js';
import { resolveSidecarOwner, type SidecarDeps } from './plugin-sidecar.service.js';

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
    expect(w.settingsCalls).toEqual([{ id: 'video-studio', defaults: { language: 'en' }, prompts: { brief: 'Write a brief.' } }]);
  });

  it('keys default prompts by name without ".md" and skips files that are not prompts', async () => {
    const w = await makeWorld([]);
    const entries = pluginEntries([], { settings: { schema: 'settings.schema.json', defaults: {} } });
    entries.set('settings.schema.json', Buffer.from(JSON.stringify({ properties: {} })));
    entries.set('prompts/clip-prompt.md', Buffer.from('Clip.'));
    entries.set('prompts/.DS_Store', Buffer.from('junk'));
    entries.set('prompts/notes.txt', Buffer.from('not a prompt'));
    const result = await installPlugin(serve(w, entries), w.deps);

    expect(result.success).toBe(true);
    expect(Object.keys(w.settingsCalls[0].prompts)).toEqual(['clip-prompt']);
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
    expect(result.publishError).toBe('offline');
    expect(w.records.find((r) => r.type === 'plugin')).toMatchObject({ publishPending: true, publishError: 'offline' });
    expect(w.records.find((r) => r.type === 'plugin')?.pluginAppId).toBeUndefined();
  });

  it('records the app id when the sidecar publishes', async () => {
    const w = await makeWorld([]);
    const entries = pluginEntries([], { ui: { entry: 'ui/index.html', title: 'Board', icon: 'film', placement: ['dashboard'] } });
    entries.set('ui/index.html', Buffer.from('<html></html>'));
    w.deps.publishSidecar = async () => ({ status: 'published', appId: 'app-123', owner: { nobodyHandlesChanges: false } });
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

describe('installPlugin: skills that come with the plugin', () => {
  const OWN = { id: 'clip-notes', version: '1.0.0', required: true, bundled: true };

  /** A plugin folder with one library skill and one skill of its own. */
  function withOwnSkill(version = '1.0.0', body = 'v1'): Map<string, Buffer> {
    const entries = pluginEntries([{ id: 'video-brief', version: '1.0.0' }], {
      skills: [{ id: 'video-brief', version: '1.0.0', required: true }, { ...OWN, version }],
      migrates: undefined,
    } as Partial<PluginManifest>);
    entries.set('skills/clip-notes/SKILL.md', Buffer.from(`---\nname: clip-notes\nversion: ${version}\n---\n${body}\n`));
    entries.set('skills/clip-notes/lib/notes.py', Buffer.from(`print("${body}")\n`));
    return entries;
  }
  const ownFile = (w: World, rel: string): string => readFileSync(path.join(w.skillsDir, 'clip-notes', rel), 'utf8');

  it('installs the plugin\'s own skill from the plugin folder, without asking the library', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    const result = await installPlugin(serve(w, withOwnSkill()), w.deps);

    expect(result.success).toBe(true);
    expect(result.installedSkills).toEqual(['video-brief', 'clip-notes']);
    expect(w.installCalls).toEqual(['video-brief']);
    expect(ownFile(w, 'SKILL.md')).toContain('v1');
    expect(ownFile(w, 'lib/notes.py')).toBe('print("v1")\n');
    expect(skill(w, 'clip-notes')).toMatchObject({ type: 'skill', version: '1.0.0', plugin: 'video-studio', installedBy: 'plugin', bundled: true, installPath: path.join(w.skillsDir, 'clip-notes') });
    expect(skill(w, 'clip-notes').contentHash).toMatch(/^sha256:/);
    // The shipped copy stays in the plugin folder: the folder's checksum covers it.
    expect(existsSync(path.join(w.pluginsDir, 'video-studio', 'skills', 'clip-notes', 'SKILL.md'))).toBe(true);
  });

  it('replaces its own unedited copy on an update, and keeps an edited one', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    expect((await installPlugin(serve(w, withOwnSkill()), w.deps)).success).toBe(true);

    const second = await installPlugin(serve(w, withOwnSkill('1.1.0', 'v2')), w.deps);
    expect(second.success).toBe(true);
    expect(second.installedSkills).toContain('clip-notes');
    expect(ownFile(w, 'lib/notes.py')).toBe('print("v2")\n');
    expect(skill(w, 'clip-notes')).toMatchObject({ version: '1.1.0', bundled: true });

    await writeFile(path.join(w.skillsDir, 'clip-notes', 'lib', 'notes.py'), 'print("mine")\n');
    const third = await installPlugin(serve(w, withOwnSkill('1.2.0', 'v3')), w.deps);
    expect(third.success).toBe(true);
    expect(third.modifiedSkills).toEqual(['clip-notes']);
    expect(ownFile(w, 'lib/notes.py')).toBe('print("mine")\n');
    expect(skill(w, 'clip-notes')).toMatchObject({ version: '1.1.0', modified: true });
  });

  it('never replaces or claims a skill with the same id that somebody else put there', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    await userHasSkill(w, 'clip-notes', '0.3.0', { 'SKILL.md': '# my own clip notes\n' });
    const result = await installPlugin(serve(w, withOwnSkill()), w.deps);

    expect(result.success).toBe(true);
    expect(result.modifiedSkills).toEqual(['clip-notes']);
    expect(ownFile(w, 'SKILL.md')).toBe('# my own clip notes\n');
    expect(skill(w, 'clip-notes')).toMatchObject({ version: '0.3.0', installedBy: 'user' });
    expect(skill(w, 'clip-notes').plugin).toBeUndefined();

    expect((await uninstallPlugin('video-studio', w.deps)).success).toBe(true);
    expect(ownFile(w, 'SKILL.md')).toBe('# my own clip notes\n');
  });

  it('keeps a skill the owner edited when the plugin is uninstalled, and hands it to them', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    expect((await installPlugin(serve(w, withOwnSkill()), w.deps)).success).toBe(true);
    await writeFile(path.join(w.skillsDir, 'clip-notes', 'SKILL.md'), '# my edit\n');

    const result = await uninstallPlugin('video-studio', w.deps);
    expect(result.success).toBe(true);
    expect(result.message).toContain('Kept the skill you edited (clip-notes)');
    expect(ownFile(w, 'SKILL.md')).toBe('# my edit\n');
    const rec = skill(w, 'clip-notes');
    expect(rec.plugin).toBeUndefined();
    expect(rec.installedBy).toBeUndefined();
    expect(rec.bundled).toBeUndefined();
  });

  it('also keeps a skill whose record is marked modified', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    expect((await installPlugin(serve(w, withOwnSkill()), w.deps)).success).toBe(true);
    w.records.find((r) => r.id === 'clip-notes')!.modified = true;
    expect((await uninstallPlugin('video-studio', w.deps)).success).toBe(true);
    expect(existsSync(path.join(w.skillsDir, 'clip-notes'))).toBe(true);
  });

  it('keeps an edited LIBRARY skill (not bundled) on uninstall, and still removes an unedited one', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }, { id: 'video-cut', version: '1.0.0' }]);
    const entries = pluginEntries([{ id: 'video-brief', version: '1.0.0' }, { id: 'video-cut', version: '1.0.0' }]);
    expect((await installPlugin(serve(w, entries), w.deps)).success).toBe(true);
    expect(skill(w, 'video-brief').bundled).toBeUndefined();
    await writeFile(path.join(w.skillsDir, 'video-brief', 'SKILL.md'), '# my tweak\n');

    expect((await uninstallPlugin('video-studio', w.deps)).success).toBe(true);
    expect(readFileSync(path.join(w.skillsDir, 'video-brief', 'SKILL.md'), 'utf8')).toBe('# my tweak\n');
    expect(skill(w, 'video-brief').plugin).toBeUndefined();
    expect(skill(w, 'video-brief').installedBy).toBeUndefined();
    expect(skill(w, 'video-brief').contentHash).toBeUndefined();
    expect(existsSync(path.join(w.skillsDir, 'video-cut'))).toBe(false);
  });

  it('makes a bundled execute.sh runnable on install and on update', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    const withScript = (version: string, body: string): Map<string, Buffer> => {
      const e = withOwnSkill(version, body);
      e.set('skills/clip-notes/execute.sh', Buffer.from('#!/bin/bash\necho hi\n'));
      return e;
    };
    expect((await installPlugin(serve(w, withScript('1.0.0', 'v1')), w.deps)).success).toBe(true);
    const mode = (): number => statSync(path.join(w.skillsDir, 'clip-notes', 'execute.sh')).mode & 0o777;
    expect(mode()).toBe(0o755);
    await chmod(path.join(w.skillsDir, 'clip-notes', 'execute.sh'), 0o644);
    // unedited per hash only if content is unchanged; chmod does not change the hash
    expect((await installPlugin(serve(w, withScript('1.1.0', 'v2')), w.deps)).success).toBe(true);
    expect(mode()).toBe(0o755);
  });

  it('removes its own skill with the plugin', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    expect((await installPlugin(serve(w, withOwnSkill()), w.deps)).success).toBe(true);
    expect((await uninstallPlugin('video-studio', w.deps)).success).toBe(true);
    expect(existsSync(path.join(w.skillsDir, 'clip-notes'))).toBe(false);
    expect(w.records.find((r) => r.id === 'clip-notes')).toBeUndefined();
  });

  it('a failure after the copy removes a new skill and puts a replaced one back', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    const settings = { settings: { schema: 'settings.schema.json', defaults: {} } } as Partial<PluginManifest>;
    const failing = (version: string, body: string): Map<string, Buffer> => {
      const entries = withOwnSkill(version, body);
      const manifest = JSON.parse(entries.get('plugin.json')!.toString('utf8'));
      entries.set('plugin.json', Buffer.from(JSON.stringify({ ...manifest, ...settings })));
      entries.set('settings.schema.json', Buffer.from('{"type":"object","properties":{}}'));
      return entries;
    };
    w.failSettings = true;
    const first = await installPlugin(serve(w, failing('1.0.0', 'v1')), w.deps);
    expect(first.success).toBe(false);
    expect(existsSync(path.join(w.skillsDir, 'clip-notes'))).toBe(false);
    expect(w.records).toEqual([]);

    w.failSettings = false;
    expect((await installPlugin(serve(w, withOwnSkill()), w.deps)).success).toBe(true);
    w.failSettings = true;
    const again = await installPlugin(serve(w, failing('1.1.0', 'v2')), w.deps);
    expect(again.success).toBe(false);
    expect(ownFile(w, 'lib/notes.py')).toBe('print("v1")\n');
    expect(skill(w, 'clip-notes')).toMatchObject({ version: '1.0.0', bundled: true });
  });

  it('refuses a plugin whose manifest marks a skill bundled but ships no folder for it, and a folder it does not list', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    const noFolder = withOwnSkill();
    noFolder.delete('skills/clip-notes/SKILL.md');
    const a = await installPlugin(serve(w, noFolder), w.deps);
    expect(a.success).toBe(false);
    expect(a.message).toContain('marked bundled but the plugin has no skills/clip-notes/ folder');

    const unlisted = pluginEntries([{ id: 'video-brief', version: '1.0.0' }]);
    unlisted.set('skills/stray/SKILL.md', Buffer.from('# stray\n'));
    const b = await installPlugin(serve(w, unlisted), w.deps);
    expect(b.success).toBe(false);
    expect(b.message).toContain('skills/stray/ folder that skills does not list with bundled: true');
    expect(existsSync(w.skillsDir)).toBe(false);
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
      return { ok: true };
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

describe('installPlugin: retry-1 fixes', () => {
  const withSettings = (extra: Partial<PluginManifest> = {}): Map<string, Buffer> => {
    const e = pluginEntries([], { settings: { schema: 'settings.schema.json', defaults: { language: 'en' } }, ...extra });
    e.set('settings.schema.json', Buffer.from(JSON.stringify({ properties: { language: { type: 'string' } } })));
    return e;
  };

  it('fails, not skips, a manifest with settings when no settings service is wired', async () => {
    const w = await makeWorld([]);
    delete w.deps.applySettings;
    const result = await installPlugin(serve(w, withSettings()), w.deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain('no settings service');
    expect(existsSync(path.join(w.pluginsDir, 'video-studio'))).toBe(false);
  });

  it('createDefaultDeps wires the SHARED settings service that the router uses', async () => {
    const { createDefaultDeps } = await import('./plugin-installer.service.js');
    const { getSharedPluginSettingsService, PluginSettingsService } = await import('./plugin-settings.service.js');
    const spy = jest.spyOn(getSharedPluginSettingsService(), 'applyManifest').mockResolvedValue({} as never);
    const deps = await createDefaultDeps();
    expect(typeof deps.applySettings).toBe('function');
    await deps.applySettings!('p', { schema: { properties: {} } as never, defaults: {} }, {});
    expect(spy).toHaveBeenCalledTimes(1);
    expect(getSharedPluginSettingsService()).toBe(getSharedPluginSettingsService());
    spy.mockRestore();
    expect(PluginSettingsService).toBeDefined();
  });

  it('an install-time applyManifest and an owner edit at the same time keep both', async () => {
    const { PluginSettingsService } = await import('./plugin-settings.service.js');
    const base = await mkdtemp(path.join(tmpdir(), 'plugin-race-'));
    const svc = new PluginSettingsService(base);
    const schema = { properties: { language: { type: 'string' }, clipLength: { type: 'number' } } } as never;
    await svc.applyManifest('p', { schema, defaults: { language: 'en', clipLength: 5 } } as never, {});
    await Promise.all([
      svc.setSettings('p', { clipLength: 9 }),
      svc.applyManifest('p', { schema, defaults: { language: 'en', clipLength: 5 } } as never, {}),
    ]);
    expect((await svc.getSettings('p')).values.clipLength).toBe(9);
  });

  it('keeps the previous folder in a sibling of the plugin folder (no cross-device rename) and reports a failed restore', async () => {
    const w = await makeWorld([]);
    expect((await installPlugin(serve(w, pluginEntries([])), w.deps)).success).toBe(true);
    await writeFile(path.join(w.pluginsDir, 'video-studio', 'marker.txt'), 'old');
    w.failSettings = true;
    const next = withSettings({ version: '1.0.1' });
    const result = await installPlugin(serve(w, next), w.deps);
    expect(result.success).toBe(false);
    expect(await readFile(path.join(w.pluginsDir, 'video-studio', 'marker.txt'), 'utf8')).toBe('old');
    expect(existsSync(path.join(w.pluginsDir, 'video-studio-backup-tmp'))).toBe(false);
  });

  it('holds back an update that asks for more permissions and records why; same or fewer go through', async () => {
    const w = await makeWorld([]);
    const v1 = pluginEntries([], { permissions: { network: ['a.com'] } });
    expect((await installPlugin(serve(w, v1), w.deps)).success).toBe(true);

    const grow = pluginEntries([], { version: '1.1.0', permissions: { network: ['a.com', 'b.com'], spendsMoney: true } });
    const held = await installPlugin(serve(w, grow), w.deps, { blockPermissionGrowth: true });
    expect(held.success).toBe(false);
    expect(held.skipped).toBe(true);
    const rec = w.records.find((r) => r.type === 'plugin')!;
    expect(rec.version).toBe('1.0.0');
    expect(rec.updateBlockedReason).toMatch(/network.*spendsMoney|spendsMoney/);

    const same = pluginEntries([], { version: '1.1.0', permissions: { network: ['a.com'] } });
    expect((await installPlugin(serve(w, same), w.deps, { blockPermissionGrowth: true })).success).toBe(true);
    expect(w.records.find((r) => r.type === 'plugin')!.version).toBe('1.1.0');

    const shrink = pluginEntries([], { version: '1.2.0', permissions: {} });
    expect((await installPlugin(serve(w, shrink), w.deps, { blockPermissionGrowth: true })).success).toBe(true);
  });

  it('a manifest that parses to null or a non-object gives a clear error', async () => {
    const w = await makeWorld([]);
    const e = pluginEntries([]);
    e.set('plugin.json', Buffer.from('null'));
    const result = await installPlugin(serve(w, e), w.deps);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/plugin\.json/);
  });

  it('continues past a failed optional skill and reports it', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.1.0' }, { id: 'video-extra', version: '1.0.0' }]);
    await userHasSkill(w, 'video-extra', '1.0.0');
    skill(w, 'video-extra').contentHash = treeOf(shippedSkillFiles('video-extra', '1.0.0'));
    w.failUpdate = true;
    const e = pluginEntries([
      { id: 'video-brief', version: '1.1.0', required: true },
      { id: 'video-extra', version: '1.1.0', required: false },
    ]);
    w.registry.get('video-extra')!.version = '1.1.0';
    const result = await installPlugin(serve(w, e), w.deps);
    expect(result.success).toBe(true);
    expect(result.failedOptionalSkills).toEqual(['video-extra']);
  });

  it('rejects a registry file name that the hash ignores (it would be written but never hashed)', async () => {
    const w = await makeWorld([]);
    const e = pluginEntries([]);
    const item = serve(w, e);
    const files = [...(item.metadata as { files: string[] }).files, '.DS_Store'];
    w.served.set('.DS_Store', Buffer.from('junk')); // fetchable, so only the name check can reject it
    const result = await installPlugin({ ...item, metadata: { ...item.metadata, files } as PluginRegistryItem['metadata'] }, w.deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain('unsafe file name in registry: .DS_Store');
  });

  it('retry-3 #1: an unreadable installed plugin.json HOLDS a permission-growing update and changes nothing on disk', async () => {
    const w = await makeWorld([]);
    expect((await installPlugin(serve(w, pluginEntries([], { permissions: { network: ['a.com'] } })), w.deps)).success).toBe(true);
    const installed = path.join(w.pluginsDir, 'video-studio', 'plugin.json');
    await writeFile(installed, '{ not json');
    const grow = pluginEntries([], { version: '1.1.0', permissions: { network: ['a.com', 'b.com'], spendsMoney: true } });
    const held = await installPlugin(serve(w, grow), w.deps, { blockPermissionGrowth: true });
    expect(held.success).toBe(false);
    expect(held.skipped).toBe(true);
    expect(w.records.find((r) => r.type === 'plugin')!.version).toBe('1.0.0');
    expect(w.records.find((r) => r.type === 'plugin')!.updateBlockedReason).toMatch(/could not be read/);
    expect(await readFile(installed, 'utf8')).toBe('{ not json');
  });

  it('retry-3 #2: an optional skill whose update removes the old copy and then fails is restored (folder and record)', async () => {
    const w = await makeWorld([{ id: 'video-extra', version: '1.1.0' }]);
    await userHasSkill(w, 'video-extra', '1.0.0');
    skill(w, 'video-extra').contentHash = treeOf(shippedSkillFiles('video-extra', '1.0.0'));
    w.deps.updateSkill = async (id) => {
      await rm(path.join(w.skillsDir, id), { recursive: true, force: true });
      w.records = w.records.filter((r) => r.id !== id);
      return { success: false, message: 'rename boom' };
    };
    const e = pluginEntries([{ id: 'video-extra', version: '1.1.0', required: false }], { migrates: { fromSkills: [{ id: 'video-extra', minVersion: '1.1.0' }] } });
    const result = await installPlugin(serve(w, e), w.deps);
    expect(result.success).toBe(true);
    expect(result.failedOptionalSkills).toEqual(['video-extra']);
    expect(await readFile(path.join(w.skillsDir, 'video-extra', 'SKILL.md'), 'utf8')).toBe('# video-extra 1.0.0\n');
    expect(skill(w, 'video-extra').version).toBe('1.0.0');
  });

  it('retry-3 #3: the previous plugin folder is backed up in a sibling of the plugin folder, not in os.tmpdir()', async () => {
    const w = await makeWorld([]);
    expect((await installPlugin(serve(w, pluginEntries([])), w.deps)).success).toBe(true);
    await writeFile(path.join(w.pluginsDir, 'video-studio', 'marker.txt'), 'old');
    let seen: string | null = null;
    w.deps.applySettings = async () => {
      const sibling = path.join(w.pluginsDir, 'video-studio-backup-tmp', 'marker.txt');
      seen = existsSync(sibling) ? await readFile(sibling, 'utf8') : null;
      return {};
    };
    const next = pluginEntries([], { version: '1.0.1', settings: { schema: 'settings.schema.json', defaults: {} } });
    next.set('settings.schema.json', Buffer.from(JSON.stringify({ properties: {} })));
    expect((await installPlugin(serve(w, next), w.deps)).success).toBe(true);
    expect(seen).toBe('old');
  });

  it('retry-3 #4: a failed restore of the previous plugin folder is reported in the result message', async () => {
    const w = await makeWorld([]);
    expect((await installPlugin(serve(w, pluginEntries([])), w.deps)).success).toBe(true);
    w.deps.applySettings = async () => {
      await chmod(w.pluginsDir, 0o500); // the rollback can no longer rename into it
      throw new Error('settings boom');
    };
    const next = pluginEntries([], { version: '1.0.1', settings: { schema: 'settings.schema.json', defaults: {} } });
    next.set('settings.schema.json', Buffer.from(JSON.stringify({ properties: {} })));
    let result;
    try {
      result = await installPlugin(serve(w, next), w.deps);
    } finally {
      await chmod(w.pluginsDir, 0o700);
    }
    expect(result.success).toBe(false);
    expect(result.message).toContain('the previous plugin folder could not be restored');
    expect(result.message).toContain('video-studio-backup-tmp');
  });

  it('uninstall clears the modified flag on a skill it hands back to the user', async () => {
    const w = await makeWorld([{ id: 'video-brief', version: '1.0.0' }]);
    await userHasSkill(w, 'video-brief', '1.0.0', { 'SKILL.md': 'my edit', 'execute.sh': 'x' });
    const e = pluginEntries([{ id: 'video-brief', version: '1.0.0' }]);
    expect((await installPlugin(serve(w, e), w.deps)).success).toBe(true);
    expect(skill(w, 'video-brief').modified).toBe(true);
    expect((await uninstallPlugin('video-studio', w.deps)).success).toBe(true);
    expect(skill(w, 'video-brief').modified).toBeUndefined();
  });
});

describe('installPlugin: sidecar publish (T4)', () => {
  const ui = { entry: 'ui/index.html', title: 'Board', icon: 'film', placement: ['dashboard'] } as PluginManifest['ui'];
  const sidecarEntries = (html: string, appData?: string[]): Map<string, Buffer> => {
    const entries = pluginEntries([], { ui, ...(appData ? { permissions: { ui: { appData } } } : {}) } as Partial<PluginManifest>);
    entries.set('ui/index.html', Buffer.from('<html></html>'));
    entries.set('ui/app.js', Buffer.from(html));
    return entries;
  };

  it('refuses an undeclared collection with the file and name, installing nothing', async () => {
    const w = await makeWorld([]);
    const result = await installPlugin(serve(w, sidecarEntries("crewly.db.list('secrets')", ['clips'])), w.deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain('ui/app.js: collection "secrets" is not declared in permissions.ui.appData');
    expect(existsSync(path.join(w.pluginsDir, 'video-studio'))).toBe(false);
    expect(w.records).toEqual([]);
  });

  it('refuses a collection name it cannot read statically', async () => {
    const w = await makeWorld([]);
    const result = await installPlugin(serve(w, sidecarEntries('crewly.db.list(name)', ['clips'])), w.deps);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/ui\/app\.js/);
    expect(w.records).toEqual([]);
  });

  it('accepts a declared collection', async () => {
    const w = await makeWorld([]);
    w.deps.publishSidecar = async () => ({ status: 'published', appId: 'a1', owner: { ownerTeam: 'Product', nobodyHandlesChanges: false } });
    const result = await installPlugin(serve(w, sidecarEntries("crewly.db.list('clips')", ['clips'])), w.deps);
    expect(result.success).toBe(true);
  });

  it('succeeds when publishing fails and says why in the result and the record', async () => {
    const w = await makeWorld([]);
    w.deps.publishSidecar = async () => ({ status: 'failed', reason: 'bundle too big' });
    const result = await installPlugin(serve(w, sidecarEntries("crewly.db.list('clips')", ['clips'])), w.deps);
    expect(result.success).toBe(true);
    expect(result.publishError).toBe('bundle too big');
    expect(w.records.find((r) => r.type === 'plugin')).toMatchObject({ publishError: 'bundle too big' });
  });

  it('signed out: pending with the sign-in message, nothing published', async () => {
    const w = await makeWorld([]);
    w.deps.publishSidecar = async () => ({ status: 'pending', reason: 'Sign in to turn on the board' });
    const result = await installPlugin(serve(w, sidecarEntries("crewly.db.list('clips')", ['clips'])), w.deps);
    expect(result.success).toBe(true);
    expect(result.publishPending).toBe(true);
    expect(w.records.find((r) => r.type === 'plugin')).toMatchObject({ publishPending: true, publishError: 'Sign in to turn on the board' });
  });

  it('with no publisher wired it is pending with a stated reason, not silently published', async () => {
    const w = await makeWorld([]);
    delete w.deps.publishSidecar;
    const result = await installPlugin(serve(w, sidecarEntries("crewly.db.list('clips')", ['clips'])), w.deps);
    expect(result.publishPending).toBe(true);
    expect(result.publishError).toBe('no sidecar publisher is wired');
  });

  it('stores the owner team, reports nobody-handles-changes, and republishes with the existing app id', async () => {
    const w = await makeWorld([]);
    const seen: Array<{ existingAppId?: string | null; ownerTeam?: string | null }> = [];
    w.deps.publishSidecar = async (_id, _m, _d, ctx) => {
      seen.push({ existingAppId: ctx.existingAppId, ownerTeam: ctx.ownerTeam });
      return { status: 'published', appId: ctx.existingAppId ?? 'app-1', owner: { ownerTeam: ctx.ownerTeam, nobodyHandlesChanges: !ctx.ownerTeam, ...(ctx.ownerTeam ? {} : { ownerNotice: 'Nobody is handling changes here' }) } };
    };
    const entries = sidecarEntries("crewly.db.list('clips')", ['clips']);
    const first = await installPlugin(serve(w, entries), w.deps);
    expect(first.nobodyHandlesChanges).toBe(true);
    expect(first.ownerNotice).toBe('Nobody is handling changes here');

    const second = await installPlugin(serve(w, entries), w.deps, { ownerTeam: 'Product' });
    expect(second.nobodyHandlesChanges).toBe(false);
    expect(seen).toEqual([{ existingAppId: undefined, ownerTeam: undefined }, { existingAppId: 'app-1', ownerTeam: 'Product' }]);
    expect(w.records.find((r) => r.type === 'plugin')).toMatchObject({ pluginAppId: 'app-1', ownerTeam: 'Product' });
  });

  it('gives an own plugin\'s page to the team that offered it, not the fallback team', async () => {
    const w = await makeWorld([]);
    const before = process.env.CREWLY_HOME;
    process.env.CREWLY_HOME = w.home;
    try {
      await mkdir(ownPluginsDir(), { recursive: true });
      recordOwnPluginTeam('video-studio', 'flopost');
      const setOwner: Array<{ appId: string; spec: string }> = [];
      const sidecarDeps = {
        apps: { setOwner: async (appId: string, spec: string) => { setOwner.push({ appId, spec }); return {}; } },
        listTeams: async () => [{ id: 'marketing', name: 'Marketing' }, { id: 'flopost', name: 'Flopost' }],
        fallbackTeam: async () => 'marketing',
      } as unknown as SidecarDeps;
      w.deps.publishSidecar = async (_id, _m, _d, ctx) => ({ status: 'published', appId: 'app-1', owner: await resolveSidecarOwner(sidecarDeps, 'app-1', ctx.ownerTeam) });
      const item = serve(w, sidecarEntries("crewly.db.list('clips')", ['clips']));
      const fromRegistry = w.deps.fetchFile;
      w.deps.fetchFile = (rel) => fromRegistry(rel.replace('own:video-studio/', 'config/plugins/video-studio/'));

      await installPlugin({ ...item, source: 'own:video-studio' }, w.deps);

      expect(setOwner).toEqual([{ appId: 'app-1', spec: 'team:flopost' }]);
      expect(w.records.find((r) => r.type === 'plugin')).toMatchObject({ ownerTeam: 'flopost' });
    } finally {
      if (before === undefined) delete process.env.CREWLY_HOME;
      else process.env.CREWLY_HOME = before;
    }
  });

  it('a throwing publisher is recorded as pending with its message', async () => {
    const w = await makeWorld([]);
    w.deps.publishSidecar = async () => {
      throw new Error('apps exploded');
    };
    const result = await installPlugin(serve(w, sidecarEntries("crewly.db.list('clips')", ['clips'])), w.deps);
    expect(result.success).toBe(true);
    expect(result.publishError).toBe('apps exploded');
  });

  it('createDefaultDeps wires publish and unpublish to the Apps service', async () => {
    const wiring = await import('./plugin-sidecar.wiring.js');
    const calls: string[] = [];
    const spy = jest.spyOn(wiring, 'getDefaultSidecarDeps').mockReturnValue({
      apps: {
        publish: async () => {
          calls.push('publish');
          return { appId: 'x' };
        },
        setOwner: async () => ({}),
        deleteApp: async (id: string) => {
          calls.push(`delete:${id}`);
          return {};
        },
      },
      listTeams: async () => [],
      fallbackTeam: async () => null,
      isSignedIn: () => true,
    } as never);
    const { createDefaultDeps } = await import('./plugin-installer.service.js');
    const deps = await createDefaultDeps();
    expect(typeof deps.publishSidecar).toBe('function');
    expect(typeof deps.unpublishSidecar).toBe('function');
    expect(await deps.unpublishSidecar!('app-5')).toEqual({ ok: true });
    expect(calls).toEqual(['delete:app-5']);
    spy.mockRestore();
  });

  it('uninstall tells the owner when the sidecar app could not be removed', async () => {
    const w = await makeWorld([]);
    w.deps.publishSidecar = async () => ({ status: 'published', appId: 'app-9', owner: { nobodyHandlesChanges: false } });
    await installPlugin(serve(w, sidecarEntries("crewly.db.list('clips')", ['clips'])), w.deps);
    w.deps.unpublishSidecar = async () => ({ ok: false, error: 'the app app-9 could not be removed: 500' });
    const result = await uninstallPlugin('video-studio', w.deps);
    expect(result.success).toBe(true);
    expect(result.message).toContain('(the app app-9 could not be removed: 500)');
    delete w.deps.unpublishSidecar;
    w.records.push({ id: 'video-studio', type: 'plugin', name: 'Video Studio', version: '1', installedAt: 'n', installPath: path.join(w.pluginsDir, 'video-studio'), pluginAppId: 'app-9' } as InstalledItemRecord);
    const again = await uninstallPlugin('video-studio', w.deps);
    expect(again.message).toContain('no sidecar publisher is wired');
  });

  it('an update whose manifest dropped ui takes the old board offline and clears the app id', async () => {
    const w = await makeWorld([]);
    w.deps.publishSidecar = async () => ({ status: 'published', appId: 'app-7', owner: { nobodyHandlesChanges: false } });
    await installPlugin(serve(w, sidecarEntries("crewly.db.list('clips')", ['clips'])), w.deps);
    const removed: string[] = [];
    w.deps.unpublishSidecar = async (appId) => { removed.push(appId); return { ok: true }; };
    const res = await installPlugin(serve(w, pluginEntries([], { version: '9.9.9' } as Partial<PluginManifest>)), w.deps);
    expect(res.success).toBe(true);
    expect(removed).toEqual(['app-7']);
    expect(w.records.find((r) => r.type === 'plugin')?.pluginAppId).toBeUndefined();
  });

  it('when that removal fails the app id stays and the record says the old board is still online', async () => {
    const w = await makeWorld([]);
    w.deps.publishSidecar = async () => ({ status: 'published', appId: 'app-7', owner: { nobodyHandlesChanges: false } });
    await installPlugin(serve(w, sidecarEntries("crewly.db.list('clips')", ['clips'])), w.deps);
    w.deps.unpublishSidecar = async () => ({ ok: false, error: 'the board app app-7 is still online; delete it from your Apps list once you are signed in (500)' });
    const res = await installPlugin(serve(w, pluginEntries([], { version: '9.9.9' } as Partial<PluginManifest>)), w.deps);
    expect(res.success).toBe(true);
    const rec = w.records.find((r) => r.type === 'plugin');
    expect(rec?.pluginAppId).toBe('app-7');
    expect(rec?.publishError).toContain('This version has no board, and the old board could not be taken down: the board app app-7 is still online');
    expect(res.publishError).toContain('still online');
  });
});

describe('installPlugin: requires.skills may name shipped core skills (T6)', () => {
  const entriesRequiring = (): Map<string, Buffer> =>
    pluginEntries([{ id: 'flow-generate-video', version: '1.0.0' }], { requires: { skills: ['remote-browser'] } } as Partial<PluginManifest>);

  it('refuses when the shipped-skill check is absent (unknown is not fine)', async () => {
    const w = await makeWorld([{ id: 'flow-generate-video', version: '1.0.0' }]);
    delete w.deps.shippedSkillExists;
    const res = await installPlugin(serve(w, entriesRequiring()), w.deps);
    expect(res.success).toBe(false);
    expect(res.message).toContain('remote-browser');
    expect(w.installCalls).toEqual([]);
  });

  it('refuses when the shipped-skill check says no', async () => {
    const w = await makeWorld([{ id: 'flow-generate-video', version: '1.0.0' }]);
    w.deps.shippedSkillExists = () => false;
    const res = await installPlugin(serve(w, entriesRequiring()), w.deps);
    expect(res.success).toBe(false);
    expect(res.message).toContain('remote-browser');
  });

  it('accepts when the shipped-skill check says yes', async () => {
    const w = await makeWorld([{ id: 'flow-generate-video', version: '1.0.0' }]);
    w.deps.shippedSkillExists = (id) => id === 'remote-browser';
    const res = await installPlugin(serve(w, entriesRequiring()), w.deps);
    expect(res.success).toBe(true);
  });

  it('createDefaultDeps wires the shipped-skill check to the package', async () => {
    const { createDefaultDeps } = await import('./plugin-installer.service.js');
    const deps = await createDefaultDeps();
    expect(deps.shippedSkillExists?.('remote-browser')).toBe(true);
    expect(deps.shippedSkillExists?.('no-such-skill-xyz')).toBe(false);
  });

  it('shippedSkillExistsInPackage refuses unknown and path-like ids', () => {
    expect(shippedSkillExistsInPackage('remote-browser')).toBe(true);
    expect(shippedSkillExistsInPackage('no-such-skill-xyz')).toBe(false);
    expect(shippedSkillExistsInPackage('../package')).toBe(false);
    expect(shippedSkillExistsInPackage('')).toBe(false);
  });
});

