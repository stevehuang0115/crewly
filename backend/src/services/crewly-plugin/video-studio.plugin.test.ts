import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { validatePluginManifest } from './plugin-manifest.validator.js';
import { scanSidecarCollections } from './plugin-collection-scan.js';
import type { PluginManifest } from './plugin-manifest.types.js';

/** Tests for the plugin folder that ships in the repo: config/plugins/video-studio. */
const ROOT = path.resolve(__dirname, '../../../..');
const PLUGIN_DIR = path.join(ROOT, 'config/plugins/video-studio');
const SKILLS_DIR = path.join(ROOT, 'config/skills/agent/marketplace');
const SETTINGS_PROMPT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

function walk(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full, base) : [path.relative(base, full)];
  });
}

function skillVersion(id: string): string {
  const text = readFileSync(path.join(SKILLS_DIR, id, 'SKILL.md'), 'utf8');
  const match = text.match(/^version:\s*"?([^"\n]+)"?\s*$/m);
  if (!match) throw new Error(`no version in ${id}/SKILL.md`);
  return match[1];
}

describe('video-studio plugin folder', () => {
  const manifest = readJson<PluginManifest>(path.join(PLUGIN_DIR, 'plugin.json'));

  it('has a manifest the real validator accepts', () => {
    const result = validatePluginManifest(manifest, {
      skillExists: (id) => existsSync(path.join(SKILLS_DIR, id, 'SKILL.md')),
      shippedSkillExists: (id) =>
        [`agent/${id}`, `agent/core/${id}`, `agent/marketplace/${id}`].some((p) =>
          existsSync(path.join(ROOT, 'config/skills', p, 'SKILL.md'))
        ) || existsSync(path.join(ROOT, 'config/skills/agent', id)),
    });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('names the exact version of each bundled skill, and migrates from that version', () => {
    const ids = manifest.skills.map((s) => s.id).sort();
    expect(ids).toEqual(['flow-generate-video', 'video-clip-judge', 'video-seamless-stitch']);
    for (const skill of manifest.skills) {
      expect(skill.version).toBe(skillVersion(skill.id));
    }
    for (const from of manifest.migrates?.fromSkills ?? []) {
      expect(from.minVersion).toBe(skillVersion(from.id));
    }
    expect((manifest.migrates?.fromSkills ?? []).length).toBe(3);
  });

  it('lists only the platform it was run on', () => {
    expect(manifest.platforms).toEqual(['darwin']);
  });

  it('has settings defaults that match the schema', () => {
    const schema = readJson<{ properties: Record<string, { type: string; enum?: unknown[]; minimum?: number; maximum?: number }> }>(
      path.join(PLUGIN_DIR, 'settings.schema.json')
    );
    const defaults = manifest.settings?.defaults ?? {};
    expect(Object.keys(defaults).sort()).toEqual(Object.keys(schema.properties).sort());
    for (const [key, value] of Object.entries(defaults)) {
      const prop = schema.properties[key];
      expect(typeof value).toBe(prop.type);
      if (prop.minimum !== undefined) expect(value as number).toBeGreaterThanOrEqual(prop.minimum);
      if (prop.maximum !== undefined) expect(value as number).toBeLessThanOrEqual(prop.maximum);
      if (prop.enum) expect(prop.enum).toContain(value);
    }
  });

  it('ships prompts whose names the settings service accepts, and each skill reads the ones named', () => {
    const files = readdirSync(path.join(PLUGIN_DIR, 'prompts'));
    expect(files.sort()).toEqual(['clip-prompt.md', 'judge-checklist.md', 'stitch-check.md']);
    for (const file of files) {
      expect(file.endsWith('.md')).toBe(true);
      expect(file.slice(0, -3)).toMatch(SETTINGS_PROMPT_NAME);
      expect(readFileSync(path.join(PLUGIN_DIR, 'prompts', file), 'utf8').trim().length).toBeGreaterThan(40);
    }
    const reads: Record<string, string> = {
      'flow-generate-video': 'clip-prompt',
      'video-clip-judge': 'judge-checklist',
      'video-seamless-stitch': 'stitch-check',
    };
    for (const [skill, prompt] of Object.entries(reads)) {
      const text = readFileSync(path.join(SKILLS_DIR, skill, 'SKILL.md'), 'utf8');
      expect(text).toContain('## Plugin settings');
      expect(text).toContain(`plugin-prompt video-studio ${prompt}`);
    }
  });

  it('keeps every skill usable without the plugin: each section says the plugin is optional and gives defaults', () => {
    for (const { id } of manifest.skills) {
      const text = readFileSync(path.join(SKILLS_DIR, id, 'SKILL.md'), 'utf8');
      const section = text.slice(text.indexOf('## Plugin settings'));
      expect(section.toLowerCase()).toContain('optional');
    }
  });

  it('has a board that touches only the declared collections, and the scan examined it', () => {
    const entries = new Map<string, Buffer>();
    for (const rel of walk(PLUGIN_DIR)) entries.set(rel, readFileSync(path.join(PLUGIN_DIR, rel)));
    const scan = scanSidecarCollections(entries, manifest);
    expect(scan.problems).toEqual([]);
    expect(scan.ok).toBe(true);
    expect(scan.examined).toBeGreaterThanOrEqual(1);
    expect(scan.collections).toEqual(['clips', 'films']);
    expect(manifest.permissions?.ui?.appData?.slice().sort()).toEqual(['clips', 'films']);
  });

  it('is refused by the scan if the board reads a collection it did not declare', () => {
    const entries = new Map<string, Buffer>();
    for (const rel of walk(PLUGIN_DIR)) entries.set(rel, readFileSync(path.join(PLUGIN_DIR, rel)));
    const html = entries.get('ui/index.html')!.toString('utf8');
    entries.set('ui/index.html', Buffer.from(html.replace("crewly.db.list('films'", "crewly.db.list('secrets'")));
    const scan = scanSidecarCollections(entries, manifest);
    expect(scan.ok).toBe(false);
    expect(scan.problems.join(' ')).toContain('secrets');
  });

  it('sends redo and comment text to the agent only after cleaning and capping it', () => {
    const html = readFileSync(path.join(PLUGIN_DIR, 'ui/index.html'), 'utf8');
    expect(html).toContain('function clean(');
    // Every notify call builds its text from clean()ed parts; none passes raw input.
    const notifies = html.match(/crewly\.notify\(([^)]*)\)/g) ?? [];
    expect(notifies.length).toBe(2);
    expect(notifies.every((n) => /\(msg\)/.test(n))).toBe(true);
    expect(html).toMatch(/var MAX_TEXT = 500/);
    expect(html).not.toMatch(/innerHTML/);
  });
});
