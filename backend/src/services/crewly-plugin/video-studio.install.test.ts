import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import type { InstalledItemRecord, InstalledItemsManifest } from '../../types/marketplace.types.js';
import type { PluginRegistryItem } from './plugin-manifest.types.js';
import { installPlugin, uninstallPlugin, type PluginInstallerDeps } from './plugin-installer.service.js';
import { PluginSettingsService } from './plugin-settings.service.js';

/**
 * Installs the REAL config/plugins/video-studio folder with the REAL installer and
 * settings service on a throwaway home. Only the network (fetchFile reads the repo
 * instead of the CDN), the marketplace skill installer and the Apps service are mocked.
 */
const ROOT = path.resolve(__dirname, '../../../..');
const SKILL_IDS = ['flow-generate-video', 'video-clip-judge', 'video-seamless-stitch'];
const skillSrc = (id: string): string => path.join(ROOT, 'config/skills/agent/marketplace', id);

interface World {
  home: string;
  deps: PluginInstallerDeps;
  settings: PluginSettingsService;
  records: InstalledItemRecord[];
  publishCalls: string[];
  unpublishCalls: string[];
  item: PluginRegistryItem;
}

function realItem(): PluginRegistryItem {
  const reg = JSON.parse(readFileSync(path.join(ROOT, 'config/plugins/registry.json'), 'utf8'));
  const item = (reg.items as PluginRegistryItem[]).find((i) => i.id === 'video-studio');
  if (!item) throw new Error('video-studio is not in config/plugins/registry.json');
  return item;
}

async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = path.join(from, name);
    if (statSync(src).isDirectory()) await copyDir(src, path.join(to, name));
    else await writeFile(path.join(to, name), readFileSync(src));
  }
}

async function makeWorld(): Promise<World> {
  const home = await mkdtemp(path.join(tmpdir(), 'video-studio-install-'));
  const settings = new PluginSettingsService(path.join(home, 'plugin-data'));
  const w: World = { home, settings, records: [], publishCalls: [], unpublishCalls: [], item: realItem(), deps: undefined as unknown as PluginInstallerDeps };
  const skillsDir = path.join(home, 'skills');
  const version = (id: string): string => /^version:\s*"?([\d.]+)"?/m.exec(readFileSync(path.join(skillSrc(id), 'SKILL.md'), 'utf8'))![1];
  w.deps = {
    fetchFile: async (rel) => {
      const file = path.join(ROOT, rel);
      if (!existsSync(file)) throw new Error(`404 ${rel}`);
      return readFileSync(file);
    },
    getSkillItem: async (id) =>
      SKILL_IDS.includes(id) ? { id, version: version(id), source: `config/skills/agent/marketplace/${id}`, files: readdirSync(skillSrc(id)).filter((f) => statSync(path.join(skillSrc(id), f)).isFile()) } : null,
    installSkill: async (id, extras) => {
      await copyDir(skillSrc(id), path.join(skillsDir, id));
      w.records.push({ id, type: 'skill', name: id, version: version(id), installedAt: 'now', installPath: path.join(skillsDir, id), ...extras });
      return { success: true, message: 'ok' };
    },
    updateSkill: async (id) => {
      await rm(path.join(skillsDir, id), { recursive: true, force: true });
      await copyDir(skillSrc(id), path.join(skillsDir, id));
      w.records.find((r) => r.id === id)!.version = version(id);
      return { success: true, message: 'ok' };
    },
    uninstallSkill: async (id) => {
      await rm(path.join(skillsDir, id), { recursive: true, force: true });
      w.records = w.records.filter((r) => r.id !== id);
      return { success: true, message: 'ok' };
    },
    loadManifest: async (): Promise<InstalledItemsManifest> => ({ schemaVersion: 1, items: w.records.map((r) => ({ ...r })) }),
    saveManifest: async (m) => {
      w.records = m.items.map((r) => ({ ...r }));
    },
    refresh: async () => undefined,
    applySettings: (id, m, prompts) => settings.applyManifest(id, m, prompts),
    publishSidecar: async (id) => {
      w.publishCalls.push(id);
      return { published: true, appId: 'mock-app-1', publishPending: false } as never;
    },
    unpublishSidecar: async (id) => {
      w.unpublishCalls.push(id);
      return { ok: true } as never;
    },
    shippedSkillExists: (id) => id === 'remote-browser',
    pluginsDir: path.join(home, 'plugins'),
    dataDir: path.join(home, 'plugin-data'),
    skillsDir,
    platform: 'darwin',
  };
  return w;
}

describe('the shipped video-studio plugin on a throwaway home (real installer, mocked Apps service)', () => {
  let w: World;
  beforeEach(async () => {
    w = await makeWorld();
  });
  afterEach(async () => {
    await rm(w.home, { recursive: true, force: true });
  });

  it('installs fresh: three skills, default settings, default prompts, board published once', async () => {
    const r = await installPlugin(w.item, w.deps);
    expect(r.message).toBeDefined();
    expect(r.success).toBe(true);
    expect(r.installedSkills?.sort()).toEqual([...SKILL_IDS].sort());
    expect(r.settingsApplied).toBe(true);
    const s = await w.settings.getSettings('video-studio');
    expect(s.values).toMatchObject({ flowAccountIndex: 0, model: 'veo-3.1-fast', clipSeconds: 8, creditBudgetPerFilm: 100, maxRedrawsPerClip: 2 });
    for (const name of ['clip-prompt', 'judge-checklist', 'stitch-check']) {
      const p = await w.settings.getPrompt('video-studio', name);
      expect(p.source).toBe('default');
      expect(p.defaultText).toContain(readFileSync(path.join(ROOT, 'config/plugins/video-studio/prompts', `${name}.md`), 'utf8').trim().slice(0, 20));
    }
    expect(w.publishCalls).toEqual(['video-studio']);
  });

  it('adopts skills the user already has at the migration version, keeping them as user-installed', async () => {
    for (const id of SKILL_IDS) await w.deps.installSkill(id, { installedBy: 'user' } as never);
    const r = await installPlugin(w.item, w.deps);
    expect(r.success).toBe(true);
    expect(r.adoptedSkills?.sort()).toEqual([...SKILL_IDS].sort());
    for (const id of SKILL_IDS) {
      const rec = w.records.find((x) => x.id === id)!;
      expect(rec).toMatchObject({ plugin: 'video-studio', installedBy: 'user' });
    }
    // uninstall must leave user-installed skills in place
    const u = await uninstallPlugin('video-studio', w.deps);
    expect(u.success).toBe(true);
    for (const id of SKILL_IDS) expect(existsSync(path.join(w.deps.skillsDir, id, 'SKILL.md'))).toBe(true);
    expect(w.unpublishCalls).toEqual(['mock-app-1']);
  });

  it('a reinstall keeps the settings and the prompt edit the user made', async () => {
    await installPlugin(w.item, w.deps);
    await w.settings.setSettings('video-studio', { clipSeconds: 6 });
    await w.settings.setPromptOverride('video-studio', 'clip-prompt', 'My own clip prompt');
    const r = await installPlugin(w.item, w.deps);
    expect(r.success).toBe(true);
    expect((await w.settings.getSettings('video-studio')).values.clipSeconds).toBe(6);
    const p = await w.settings.getPrompt('video-studio', 'clip-prompt');
    expect(p.overridden).toBe(true);
    expect(p.override).toBe('My own clip prompt');
  });

  it('refuses on a platform it was not run on, and installs nothing', async () => {
    const r = await installPlugin(w.item, { ...w.deps, platform: 'linux' });
    expect(r.success).toBe(false);
    expect(r.message).toContain('does not run on linux');
    expect(w.records).toEqual([]);
    expect(w.publishCalls).toEqual([]);
  });

  it('uninstalls a plugin-installed copy: skills gone, board taken down, user data kept', async () => {
    await installPlugin(w.item, w.deps);
    await w.settings.setSettings('video-studio', { clipSeconds: 5 });
    const u = await uninstallPlugin('video-studio', w.deps);
    expect(u.success).toBe(true);
    expect(w.records).toEqual([]);
    expect(w.unpublishCalls).toEqual(['mock-app-1']);
    expect(existsSync(path.join(w.home, 'plugins', 'video-studio'))).toBe(false);
    expect(await readFile(path.join(w.home, 'plugin-data', 'video-studio', 'settings.json'), 'utf8')).toContain('"clipSeconds": 5');
  });
});
