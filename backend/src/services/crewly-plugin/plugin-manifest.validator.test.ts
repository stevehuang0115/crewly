import { existsSync, readFileSync } from 'fs';
import path from 'path';
import {
  validatePluginManifest,
  isPluginManifest,
  findSecretLookingKeys,
  checkPluginChecksum,
  bundledSkillFolders,
} from './plugin-manifest.validator.js';

const SKILLS = new Set(['video-brief', 'video-render', 'video-publish']);
const options = { skillExists: (id: string): boolean => SKILLS.has(id) };

/** A complete, valid manifest (video-studio shaped). */
function full(): Record<string, unknown> {
  return {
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
    skills: [
      { id: 'video-brief', version: '1.0.0', required: true },
      { id: 'video-render', version: '1.0.0', required: false },
    ],
    requires: {
      skills: ['video-publish'],
      tools: [{ name: 'ffmpeg', check: 'ffmpeg -version' }],
    },
    ui: { entry: 'ui/index.html', title: 'Clip board', icon: 'film', placement: ['dashboard'] },
    settings: { schema: 'settings.schema.json', defaults: { language: 'en', clips: { max: 5 } } },
    permissions: {
      agentRoles: ['developer'],
      network: ['example.com'],
      secrets: ['VIDEO_API_KEY'],
      system: ['ffmpeg'],
      spendsMoney: false,
      browser: { sites: ['example.com'] },
      filesystem: { read: ['~/Videos'], write: ['~/Videos/out'] },
      ui: { appData: ['clips'], comments: false },
    },
    migrates: { fromSkills: [{ id: 'video-brief', minVersion: '1.0.0' }] },
  };
}

/** Returns a copy of the full manifest with `mutate` applied. */
function with_(mutate: (m: Record<string, unknown>) => void): Record<string, unknown> {
  const m = full();
  mutate(m);
  return m;
}

/** Fields named in the errors. */
function fields(manifest: unknown): string[] {
  return validatePluginManifest(manifest, options).errors.map((e) => e.field);
}

describe('validatePluginManifest', () => {
  it('accepts a complete manifest', () => {
    const result = validatePluginManifest(full(), options);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('accepts a skills-only manifest (no ui, settings, permissions)', () => {
    const m = full();
    for (const k of ['requires', 'ui', 'settings', 'permissions', 'migrates']) delete m[k];
    expect(validatePluginManifest(m, options)).toEqual({ valid: true, errors: [] });
  });

  it('accepts an empty skills array', () => {
    expect(validatePluginManifest(with_((m) => { m.skills = []; }), options).valid).toBe(true);
  });

  it('rejects a non-object', () => {
    for (const bad of [null, 'x', 3, [], undefined]) {
      expect(validatePluginManifest(bad, options).valid).toBe(false);
    }
  });

  it('rejects a wrong schemaVersion', () => {
    expect(fields(with_((m) => { m.schemaVersion = 2; }))).toEqual(['schemaVersion']);
  });

  it.each(['Video', 'video studio', '-video', '', 7, '../x'])('rejects id %p', (id) => {
    expect(fields(with_((m) => { m.id = id; }))).toEqual(['id']);
  });

  it.each(['name', 'description', 'author', 'license', 'category'])('rejects an empty %s', (field) => {
    expect(fields(with_((m) => { m[field] = ' '; }))).toEqual([field]);
  });

  it.each(['1.0', 'v1.0.0', 1, undefined])('rejects version %p', (version) => {
    expect(fields(with_((m) => { m.version = version; }))).toEqual(['version']);
  });

  it('rejects tags that are not strings', () => {
    expect(fields(with_((m) => { m.tags = [1]; }))).toEqual(['tags']);
  });

  it('rejects a missing or bad crewly.minVersion', () => {
    expect(fields(with_((m) => { delete m.crewly; }))).toEqual(['crewly.minVersion']);
    expect(fields(with_((m) => { m.crewly = { minVersion: '1.49' }; }))).toEqual(['crewly.minVersion']);
  });

  it('rejects empty and unknown platforms', () => {
    expect(fields(with_((m) => { m.platforms = []; }))).toEqual(['platforms']);
    expect(fields(with_((m) => { m.platforms = ['darwin', 'amiga']; }))).toEqual(['platforms[1]']);
  });

  describe('skills', () => {
    it('rejects a missing skills array', () => {
      expect(fields(with_((m) => { delete m.skills; }))).toEqual(['skills']);
    });

    it('rejects a skill that does not exist', () => {
      const f = fields(with_((m) => { m.skills = [{ id: 'ghost', version: '1.0.0', required: true }]; }));
      expect(f).toEqual(['skills[0].id']);
    });

    it('rejects a duplicate skill', () => {
      const s = { id: 'video-brief', version: '1.0.0', required: true };
      expect(fields(with_((m) => { m.skills = [s, s]; }))).toEqual(['skills[1].id']);
    });

    it('rejects a skill folder path', () => {
      const s = { id: 'video-brief', version: '1.0.0', required: true, path: 'skills/video-brief' };
      expect(fields(with_((m) => { m.skills = [s]; }))).toEqual(['skills[0].path']);
    });

    it('accepts a skill that comes with the plugin and is not in the library', () => {
      const own = { id: 'clip-notes', version: '1.0.0', required: true, bundled: true };
      expect(fields(with_((m) => { m.skills = [own]; }))).toEqual([]);
      const opts = (folders: string[]) => ({ skillExists: (id: string) => SKILLS.has(id), bundledSkillFolders: folders });
      expect(validatePluginManifest(with_((m) => { m.skills = [own]; }), opts(['clip-notes'])).errors).toEqual([]);
    });

    it('rejects a bundled skill with no folder, a folder that is not listed, and a bundled id the library has', () => {
      const own = { id: 'clip-notes', version: '1.0.0', required: true, bundled: true };
      const opts = (folders: string[]) => ({ skillExists: (id: string) => SKILLS.has(id), bundledSkillFolders: folders });
      const noFolder = validatePluginManifest(with_((m) => { m.skills = [own]; }), opts([])).errors;
      expect(noFolder).toEqual([{ field: 'skills[0].id', message: 'skill "clip-notes" is marked bundled but the plugin has no skills/clip-notes/ folder with a SKILL.md, skill.json or execute.sh' }]);
      const unlisted = validatePluginManifest(with_((m) => { m.skills = [{ id: 'video-brief', version: '1.0.0', required: true }]; }), opts(['clip-notes'])).errors;
      expect(unlisted).toEqual([{ field: 'skills', message: 'the plugin has a skills/clip-notes/ folder that skills does not list with bundled: true' }]);
      const clash = fields(with_((m) => { m.skills = [{ id: 'video-brief', version: '1.0.0', required: true, bundled: true }]; }));
      expect(clash).toEqual(['skills[0].id']);
      expect(fields(with_((m) => { m.skills = [{ ...own, bundled: 'yes' }]; }))).toContain('skills[0].bundled');
    });

    it('finds the skill folders a plugin comes with', () => {
      expect(
        bundledSkillFolders([
          'plugin.json',
          'ui/index.html',
          'skills/clip-notes/SKILL.md',
          'skills/clip-notes/notes.py',
          'skills/run-only/execute.sh',
          'skills/README.md',
          'skills/empty/docs/SKILL.md',
          'prompts/skills/x/SKILL.md',
        ]),
      ).toEqual(['clip-notes', 'run-only']);
    });

    it('rejects a bad skill id, version and required flag, each by its own field', () => {
      expect(fields(with_((m) => { m.skills = [{ id: 'Bad Id', version: '1.0.0', required: true }]; }))).toEqual(['skills[0].id']);
      expect(fields(with_((m) => { m.skills = [{ id: 'video-brief', version: 'x', required: true }]; }))).toEqual(['skills[0].version']);
      expect(fields(with_((m) => { m.skills = [{ id: 'video-brief', version: '1.0.0', required: 'yes' }]; }))).toEqual(['skills[0].required']);
    });

    it('rejects a non-object skill reference', () => {
      expect(fields(with_((m) => { m.skills = ['video-brief']; }))).toEqual(['skills[0]']);
    });
  });

  describe('requires', () => {
    it('rejects a required skill that does not exist', () => {
      expect(fields(with_((m) => { m.requires = { skills: ['ghost'] }; }))).toEqual(['requires.skills[0]']);
    });

    it('rejects a tool without a check command', () => {
      expect(fields(with_((m) => { m.requires = { tools: [{ name: 'ffmpeg' }] }; }))).toEqual(['requires.tools[0]']);
    });

    it('rejects requires.skills and requires.tools that are not arrays', () => {
      expect(fields(with_((m) => { m.requires = { skills: 'x' }; }))).toEqual(['requires.skills']);
      expect(fields(with_((m) => { m.requires = { tools: 'x' }; }))).toEqual(['requires.tools']);
    });

    it('accepts a required skill that Crewly ships outside the bundled lookup', () => {
      const m = with_((x) => { x.requires = { skills: ['remote-browser'] }; });
      expect(validatePluginManifest(m, options).errors.map((e) => e.field)).toEqual(['requires.skills[0]']);
      const ok = validatePluginManifest(m, { ...options, shippedSkillExists: (id: string) => id === 'remote-browser' });
      expect(ok.errors).toEqual([]);
    });

    it('keeps bundled skills on the bundled lookup only', () => {
      const m = with_((x) => { x.skills = [{ id: 'remote-browser', version: '1.0.0', required: true }]; });
      const r = validatePluginManifest(m, { ...options, shippedSkillExists: () => true });
      expect(r.errors.map((e) => e.field)).toEqual(['skills[0].id']);
    });

    it('rejects a non-object requires', () => {
      expect(fields(with_((m) => { m.requires = 3; }))).toEqual(['requires']);
    });
  });

  describe('ui', () => {
    it.each(['../outside.html', '/etc/passwd', 'C:\\x.html', 'ui/../../x'])('rejects ui.entry %p', (entry) => {
      expect(fields(with_((m) => { m.ui = { entry, title: 'T', placement: ['dashboard'] }; }))).toEqual(['ui.entry']);
    });

    it('rejects ui that is not an object and a non-string ui.icon', () => {
      expect(fields(with_((m) => { m.ui = 'x'; }))).toEqual(['ui']);
      expect(fields(with_((m) => { m.ui = { entry: 'ui/index.html', title: 'T', icon: 3, placement: ['dashboard'] }; }))).toEqual(['ui.icon']);
    });

    it('rejects a missing title and an unknown placement', () => {
      expect(fields(with_((m) => { m.ui = { entry: 'ui/index.html', placement: ['dashboard'] }; }))).toEqual(['ui.title']);
      expect(fields(with_((m) => { m.ui = { entry: 'ui/index.html', title: 'T', placement: ['moon'] }; }))).toEqual(['ui.placement[0]']);
      expect(fields(with_((m) => { m.ui = { entry: 'ui/index.html', title: 'T', placement: [] }; }))).toEqual(['ui.placement']);
    });
  });

  describe('settings', () => {
    it('rejects settings that are not an object', () => {
      expect(fields(with_((m) => { m.settings = 'x'; }))).toEqual(['settings']);
    });

    it('rejects an unsafe schema path and non-object defaults', () => {
      expect(fields(with_((m) => { m.settings = { schema: '../s.json', defaults: {} }; }))).toEqual(['settings.schema']);
      expect(fields(with_((m) => { m.settings = { schema: 's.json', defaults: [] }; }))).toEqual(['settings.defaults']);
    });

    it.each(['apiKey', 'api_key', 'token', 'clientSecret', 'password'])('refuses a secret-looking key %s', (key) => {
      const f = fields(with_((m) => { m.settings = { schema: 's.json', defaults: { [key]: 'x' } }; }));
      expect(f).toEqual([`settings.defaults.${key}`]);
    });

    it('refuses a secret-looking key nested deeper', () => {
      const f = fields(with_((m) => { m.settings = { schema: 's.json', defaults: { a: { b: { authToken: 'x' } } } }; }));
      expect(f).toEqual(['settings.defaults.a.b.authToken']);
    });
  });

  describe('permissions', () => {
    it.each(['agentRoles', 'network', 'secrets', 'system'])('rejects non-string-array %s', (field) => {
      expect(fields(with_((m) => { m.permissions = { [field]: 'x' }; }))).toEqual([`permissions.${field}`]);
    });

    it('rejects each other malformed permission by its own field', () => {
      expect(fields(with_((m) => { m.permissions = { spendsMoney: 'no' }; }))).toEqual(['permissions.spendsMoney']);
      expect(fields(with_((m) => { m.permissions = { browser: { sites: 'a' } }; }))).toEqual(['permissions.browser']);
      expect(fields(with_((m) => { m.permissions = { filesystem: { read: 'a' } }; }))).toEqual(['permissions.filesystem']);
      expect(fields(with_((m) => { m.permissions = { ui: { appData: true } }; }))).toEqual(['permissions.ui']);
      expect(fields(with_((m) => { m.permissions = { ui: { appData: [1] } }; }))).toEqual(['permissions.ui']);
      expect(fields(with_((m) => { m.permissions = { ui: { comments: 'yes' } }; }))).toEqual(['permissions.ui']);
      expect(fields(with_((m) => { m.permissions = 'all'; }))).toEqual(['permissions']);
    });
  });

  describe('migrates', () => {
    it('rejects a malformed migrates block and entry', () => {
      expect(fields(with_((m) => { m.migrates = {}; }))).toEqual(['migrates']);
      expect(fields(with_((m) => { m.migrates = { fromSkills: [{ id: 'video-brief' }] }; }))).toEqual(['migrates.fromSkills[0]']);
    });
  });

  it('reports several problems at once', () => {
    const f = fields(with_((m) => { m.id = 'X'; m.version = 'bad'; m.platforms = []; }));
    expect(f).toEqual(['id', 'version', 'platforms']);
  });
});

describe('isPluginManifest', () => {
  it('narrows only valid manifests', () => {
    expect(isPluginManifest(full(), options)).toBe(true);
    expect(isPluginManifest({}, options)).toBe(false);
  });
});

describe('findSecretLookingKeys', () => {
  it('finds keys at any depth and ignores clean ones', () => {
    const found = findSecretLookingKeys({ ok: 1, nested: [{ apiKey: 'x' }] }, 'root');
    expect(found).toEqual([{ key: 'apiKey', where: 'root.nested[0].apiKey' }]);
  });
});

describe('checkPluginChecksum', () => {
  const good = `sha256:${'a'.repeat(64)}`;

  it('accepts a sha256:<64 hex> checksum', () => {
    expect(checkPluginChecksum({ assets: { checksum: good } })).toBeNull();
  });

  it.each([
    ['a missing assets block', {}],
    ['a missing checksum', { assets: {} }],
    ['an empty checksum', { assets: { checksum: '' } }],
    ['a non-string checksum', { assets: { checksum: 5 } }],
    ['no prefix', { assets: { checksum: 'a'.repeat(64) } }],
    ['too short', { assets: { checksum: 'sha256:abc' } }],
    ['uppercase hex', { assets: { checksum: `sha256:${'A'.repeat(64)}` } }],
    ['not an object', 'x'],
  ])('refuses %s', (_label, item) => {
    expect(checkPluginChecksum(item)).not.toBeNull();
  });
});

describe('the manifests in the approved spec (verbatim fixtures)', () => {
  const repo = path.resolve(__dirname, '../../../..');
  const shipped = (id: string): boolean =>
    ['agent', 'agent/core', 'agent/marketplace'].some((d) => existsSync(path.join(repo, 'config/skills', d, id)));
  const bundled = (id: string): boolean => existsSync(path.join(repo, 'config/skills/agent/marketplace', id));

  it.each(['video-studio', 'rednote'])('%s validates against the real skill folders', (name) => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', `${name}.plugin.json`), 'utf-8'));
    const r = validatePluginManifest(manifest, { skillExists: bundled, shippedSkillExists: shipped });
    expect(r.errors).toEqual([]);
    expect(r.valid).toBe(true);
  });
});
