import { createHash } from 'crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import type { InstalledItemRecord, InstalledItemsManifest } from '../../types/marketplace.types.js';
import { SkillCatalogService } from '../skill/skill-catalog.service.js';
import type { PluginRegistryItem } from './plugin-manifest.types.js';
import { installPlugin, uninstallPlugin, type PluginInstallerDeps } from './plugin-installer.service.js';
import { PluginSettingsService } from './plugin-settings.service.js';

/**
 * Upgrade path, end to end (spec 4.3 of specs/2026-12-19-crewly-plugin.md).
 *
 * People who already have the three video skills must lose nothing when the
 * video-studio plugin arrives and when it is removed again. The world is a
 * throwaway HOME (never the real ~/.crewly): the three skills sit at
 * `<home>/.crewly/marketplace/skills/<id>/` at the shipped version, and in one
 * variant one of them carries a local edit. The REAL installer, the REAL plugin
 * settings service and the REAL agent catalog generator run; only the network,
 * the marketplace skill installer and the Apps service are replaced.
 */
const ROOT = path.resolve(__dirname, '../../../..');
const SKILL_IDS = ['flow-generate-video', 'video-clip-judge', 'video-seamless-stitch'];
const EDITED_ID = 'video-clip-judge';
const EDIT_TEXT = '\n<!-- my own note: always judge the last frame first -->\n';
const skillSrc = (id: string): string => path.join(ROOT, 'config/skills/agent/marketplace', id);

/** relative path -> sha256 of the bytes, for every file under a folder. */
type Snapshot = Map<string, string>;

interface World {
  home: string;
  skillsDir: string;
  manifestFile: string;
  deps: PluginInstallerDeps;
  item: PluginRegistryItem;
  records: InstalledItemRecord[];
}

/** Hashes every file under `dir`, keyed by its path relative to `base`. */
function snapshotDir(dir: string, base: string = dir, out: Snapshot = new Map()): Snapshot {
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) snapshotDir(full, base, out);
    else out.set(path.relative(base, full), createHash('sha256').update(readFileSync(full)).digest('hex'));
  }
  return out;
}

/** Snapshot of the three skill folders as `<id>/<file>` keys. */
function snapshotSkills(skillsDir: string): Snapshot {
  const out: Snapshot = new Map();
  for (const id of SKILL_IDS) {
    for (const [rel, sum] of snapshotDir(path.join(skillsDir, id))) out.set(`${id}/${rel}`, sum);
  }
  return out;
}

/**
 * Compares two snapshots byte for byte and reports how many files it compared.
 * A comparison that looked at nothing proves nothing, so it throws on zero.
 *
 * @param label - What is being compared, for the message
 * @param before - Snapshot taken first
 * @param after - Snapshot taken later
 * @returns The number of files compared
 * @throws When no file was compared, or when any file differs, appeared or vanished
 */
function compareSnapshots(label: string, before: Snapshot, after: Snapshot): number {
  if (before.size === 0) throw new Error(`${label}: 0 files compared, refusing to report success`);
  const problems: string[] = [];
  for (const [rel, sum] of before) {
    if (!after.has(rel)) problems.push(`missing: ${rel}`);
    else if (after.get(rel) !== sum) problems.push(`changed: ${rel}`);
  }
  for (const rel of after.keys()) if (!before.has(rel)) problems.push(`new: ${rel}`);
  if (problems.length > 0) throw new Error(`${label}: ${problems.join(', ')}`);
  return before.size;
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

const shippedVersion = (id: string): string => /^version:\s*"?([\d.]+)"?/m.exec(readFileSync(path.join(skillSrc(id), 'SKILL.md'), 'utf8'))![1];

/**
 * Builds the home of someone who installed the three video skills by hand:
 * folders at the shipped version, manifest records `installedBy: "user"`.
 * With `edited` the user's copy of one skill has a local edit.
 */
async function makeWorld(edited: boolean): Promise<World> {
  const home = await mkdtemp(path.join(tmpdir(), 'plugin-upgrade-path-'));
  const marketplace = path.join(home, '.crewly', 'marketplace');
  const skillsDir = path.join(marketplace, 'skills');
  const manifestFile = path.join(marketplace, 'manifest.json');
  const settings = new PluginSettingsService(path.join(home, '.crewly', 'plugin-data'));
  const w: World = { home, skillsDir, manifestFile, records: [], item: realItem(), deps: undefined as unknown as PluginInstallerDeps };

  const persist = async (): Promise<void> => {
    await writeFile(manifestFile, JSON.stringify({ schemaVersion: 1, items: w.records }, null, 2));
  };
  const addRecord = (id: string, extras: Partial<InstalledItemRecord>): void => {
    w.records.push({ id, type: 'skill', name: id, version: shippedVersion(id), installedAt: '2026-11-01T00:00:00.000Z', installPath: path.join(skillsDir, id), ...extras });
  };

  w.deps = {
    fetchFile: async (rel) => {
      const file = path.join(ROOT, rel);
      if (!existsSync(file)) throw new Error(`404 ${rel}`);
      return readFileSync(file);
    },
    getSkillItem: async (id) =>
      SKILL_IDS.includes(id) ? { id, version: shippedVersion(id), source: `config/skills/agent/marketplace/${id}`, files: readdirSync(skillSrc(id)).filter((f) => statSync(path.join(skillSrc(id), f)).isFile()) } : null,
    installSkill: async (id, extras) => {
      await copyDir(skillSrc(id), path.join(skillsDir, id));
      addRecord(id, extras as Partial<InstalledItemRecord>);
      await persist();
      return { success: true, message: 'ok' };
    },
    updateSkill: async (id) => {
      await rm(path.join(skillsDir, id), { recursive: true, force: true });
      await copyDir(skillSrc(id), path.join(skillsDir, id));
      w.records.find((r) => r.id === id)!.version = shippedVersion(id);
      await persist();
      return { success: true, message: 'ok' };
    },
    uninstallSkill: async (id) => {
      await rm(path.join(skillsDir, id), { recursive: true, force: true });
      w.records = w.records.filter((r) => r.id !== id);
      await persist();
      return { success: true, message: 'ok' };
    },
    loadManifest: async (): Promise<InstalledItemsManifest> => ({ schemaVersion: 1, items: w.records.map((r) => ({ ...r })) }),
    saveManifest: async (m) => {
      w.records = m.items.map((r) => ({ ...r }));
      await persist();
    },
    refresh: async () => undefined,
    applySettings: (id, m, prompts) => settings.applyManifest(id, m, prompts),
    publishSidecar: async () => ({ published: true, appId: 'mock-app-1', publishPending: false }) as never,
    unpublishSidecar: async () => ({ ok: true }) as never,
    shippedSkillExists: (id) => id === 'remote-browser',
    pluginsDir: path.join(home, '.crewly', 'plugins'),
    dataDir: path.join(home, '.crewly', 'plugin-data'),
    skillsDir,
    platform: 'darwin',
  };

  // The state before the plugin ever existed: skills installed by hand.
  await mkdir(skillsDir, { recursive: true });
  for (const id of SKILL_IDS) {
    await copyDir(skillSrc(id), path.join(skillsDir, id));
    addRecord(id, { installedBy: 'user' });
  }
  if (edited) {
    const file = path.join(skillsDir, EDITED_ID, 'SKILL.md');
    await writeFile(file, readFileSync(file, 'utf8') + EDIT_TEXT);
  }
  await persist();
  return w;
}

/** Runs the real agent catalog generator against the throwaway HOME. */
async function agentCatalog(): Promise<string> {
  const svc = new SkillCatalogService(ROOT);
  const r = await svc.generateAgentCatalog();
  if (!r.success) throw new Error(`catalog generation failed: ${r.error}`);
  return readFile(svc.getAgentCatalogPath(), 'utf8');
}

/** The catalog lines that point at one of the three skills. */
function skillLines(catalog: string): string[] {
  return catalog.split('\n').filter((l) => SKILL_IDS.some((id) => l.includes(id)));
}

/** The module object itself: `import * as os` is a getter-only copy, assigning on it would not reach the catalog service. */
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const osModule = require('node:os') as { homedir: () => string };

describe('upgrade path: the three video skills survive installing and removing video-studio', () => {
  let w: World;
  let savedHomedir: () => string;

  const setup = async (edited: boolean): Promise<void> => {
    w = await makeWorld(edited);
    // tests/setup.ts already points os.homedir() at a per-file temp dir; point it at this world's home instead.
    savedHomedir = osModule.homedir;
    osModule.homedir = () => w.home;
  };

  afterEach(async () => {
    osModule.homedir = savedHomedir;
    await rm(w.home, { recursive: true, force: true });
  });

  it('never touches the real ~/.crewly: the world lives in a temp home', async () => {
    await setup(false);
    expect(w.home.startsWith(tmpdir())).toBe(true);
    expect(w.skillsDir.startsWith(w.home)).toBe(true);
    expect(new SkillCatalogService(ROOT).getAgentCatalogPath().startsWith(w.home)).toBe(true);
  });

  it('refuses to report success when it compared zero files', () => {
    expect(() => compareSnapshots('empty', new Map(), new Map())).toThrow(/0 files compared/);
    expect(() => compareSnapshots('drift', new Map([['a', '1']]), new Map([['a', '2']]))).toThrow(/changed: a/);
    expect(() => compareSnapshots('vanished', new Map([['a', '1']]), new Map())).toThrow(/missing: a/);
    expect(compareSnapshots('same', new Map([['a', '1']]), new Map([['a', '1']]))).toBe(1);
  });

  it('plain upgrade: paths and the agent catalog resolve at every step, skills stay byte-identical', async () => {
    await setup(false);
    const start = snapshotSkills(w.skillsDir);
    const catalogBefore = skillLines(await agentCatalog());
    expect(catalogBefore.length).toBeGreaterThanOrEqual(SKILL_IDS.length);
    let compared = 0;

    const inst = await installPlugin(w.item, w.deps);
    expect(inst.success).toBe(true);
    expect(inst.installedSkills ?? []).toEqual([]);
    expect([...(inst.adoptedSkills ?? [])].sort()).toEqual([...SKILL_IDS].sort());
    expect(inst.modifiedSkills ?? []).toEqual([]);
    for (const id of SKILL_IDS) {
      expect(existsSync(path.join(w.skillsDir, id, 'SKILL.md'))).toBe(true);
      const rec = w.records.find((r) => r.id === id)!;
      expect(rec).toMatchObject({ plugin: 'video-studio', installedBy: 'user', installedAt: '2026-11-01T00:00:00.000Z' });
    }
    compared += compareSnapshots('after install', start, snapshotSkills(w.skillsDir));
    const catalogInstalled = await agentCatalog();
    // same skills, same folders; the only new thing is the plugin note
    for (const id of SKILL_IDS) expect(catalogInstalled).toContain(path.join(w.skillsDir, id));
    expect(skillLines(catalogInstalled).length).toBeGreaterThanOrEqual(catalogBefore.length);
    expect(catalogInstalled).toContain('video-studio');

    const rem = await uninstallPlugin('video-studio', w.deps);
    expect(rem.success).toBe(true);
    for (const id of SKILL_IDS) {
      expect(existsSync(path.join(w.skillsDir, id, 'SKILL.md'))).toBe(true);
      expect(w.records.find((r) => r.id === id)).toBeDefined();
      expect(w.records.find((r) => r.id === id)!.plugin).toBeUndefined();
    }
    compared += compareSnapshots('after removal', start, snapshotSkills(w.skillsDir));
    const catalogAfter = skillLines(await agentCatalog());
    expect(catalogAfter).toEqual(catalogBefore);

    expect(compared).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.info(`upgrade-path (plain): ${compared} files compared`);
  });

  it('edited copy: the user\'s edit is byte-identical through install and removal, flagged as modified', async () => {
    await setup(true);
    const start = snapshotSkills(w.skillsDir);
    const editedFile = path.join(w.skillsDir, EDITED_ID, 'SKILL.md');
    const editedBytes = readFileSync(editedFile);
    expect(editedBytes.toString('utf8')).toContain(EDIT_TEXT.trim());
    let compared = 0;

    const inst = await installPlugin(w.item, w.deps);
    expect(inst.success).toBe(true);
    expect(inst.modifiedSkills).toEqual([EDITED_ID]);
    expect(inst.adoptedSkills ?? []).not.toContain(EDITED_ID);
    expect(w.records.find((r) => r.id === EDITED_ID)).toMatchObject({ plugin: 'video-studio', installedBy: 'user', modified: true });
    expect(Buffer.compare(readFileSync(editedFile), editedBytes)).toBe(0);
    compared += compareSnapshots('after install (edited variant)', start, snapshotSkills(w.skillsDir));
    const catalogInstalled = await agentCatalog();
    for (const id of SKILL_IDS) expect(catalogInstalled).toContain(path.join(w.skillsDir, id));

    const rem = await uninstallPlugin('video-studio', w.deps);
    expect(rem.success).toBe(true);
    for (const id of SKILL_IDS) expect(existsSync(path.join(w.skillsDir, id, 'SKILL.md'))).toBe(true);
    expect(Buffer.compare(readFileSync(editedFile), editedBytes)).toBe(0);
    expect(w.records.find((r) => r.id === EDITED_ID)).toMatchObject({ installedBy: 'user' });
    expect(w.records.find((r) => r.id === EDITED_ID)!.modified).toBeUndefined();
    compared += compareSnapshots('after removal (edited variant)', start, snapshotSkills(w.skillsDir));

    expect(compared).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.info(`upgrade-path (edited): ${compared} files compared`);
  });
});
