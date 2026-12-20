import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { buildPluginRegistry } from './plugin-registry.js';
import { treeHash } from './tree-hash.js';
import * as validator from '../../backend/src/services/crewly-plugin/plugin-manifest.validator.js';
import type { PluginRegistry } from '../../backend/src/services/crewly-plugin/plugin-manifest.types.js';

const repoRoot = path.resolve(__dirname, '../..');
const NOW = '2026-01-01T00:00:00.000Z';

function manifest(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schemaVersion: 1, id: 'demo', name: 'Demo', version: '1.0.0', description: 'd', author: 'a',
		license: 'MIT', category: 'media', tags: ['x'], crewly: { minVersion: '1.0.0' },
		platforms: ['darwin'], skills: [{ id: 'real-skill', version: '1.0.0', required: true }], ...over,
	};
}

describe('buildPluginRegistry', () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(path.join(os.tmpdir(), 'plugin-reg-'));
		mkdirSync(path.join(root, 'config/skills/agent/marketplace/real-skill'), { recursive: true });
		mkdirSync(path.join(root, 'config/plugins'), { recursive: true });
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function addPlugin(dir: string, m: Record<string, unknown>, extra: Record<string, string> = {}): void {
		mkdirSync(path.join(root, 'config/plugins', dir), { recursive: true });
		writeFileSync(path.join(root, 'config/plugins', dir, 'plugin.json'), JSON.stringify(m));
		for (const [f, c] of Object.entries(extra)) writeFileSync(path.join(root, 'config/plugins', dir, f), c);
	}

	it('allows zero plugins and reports 0 examined', () => {
		const r = buildPluginRegistry(root, null, NOW, validator);
		expect(r.registry.items).toEqual([]);
		expect(r.examined).toBe(0);
	});

	it('lists a valid plugin with the treeHash checksum', () => {
		addPlugin('demo', manifest());
		const r = buildPluginRegistry(root, null, NOW, validator);
		expect(r.skipped).toEqual([]);
		expect(r.examined).toBe(1);
		expect(r.registry.items).toHaveLength(1);
		const item = r.registry.items[0];
		expect(item.type).toBe('plugin');
		expect(item.assets.archive).toBe('config/plugins/demo');
		expect(item.source).toBe('config/plugins/demo');
		expect(item.assets.checksum).toBe(treeHash(path.join(root, 'config/plugins/demo')).checksum);
		expect(item.metadata.includesSkills).toEqual(['real-skill']);
		expect(item.metadata.hasUi).toBe(false);
	});

	it('lists a plugin that comes with a skill of its own, files included; skips one whose folder and manifest disagree', () => {
		const own = { id: 'own-skill', version: '1.0.0', required: true, bundled: true };
		addPlugin('demo', manifest({ skills: [{ id: 'real-skill', version: '1.0.0', required: true }, own] }));
		mkdirSync(path.join(root, 'config/plugins/demo/skills/own-skill'), { recursive: true });
		writeFileSync(path.join(root, 'config/plugins/demo/skills/own-skill/SKILL.md'), '# own\n');
		addPlugin('stray', manifest({ id: 'stray' }));
		mkdirSync(path.join(root, 'config/plugins/stray/skills/unlisted'), { recursive: true });
		writeFileSync(path.join(root, 'config/plugins/stray/skills/unlisted/SKILL.md'), '# x\n');
		addPlugin('empty', manifest({ id: 'empty', skills: [own] }));

		const r = buildPluginRegistry(root, null, NOW, validator);
		expect(r.registry.items.map((i) => i.id)).toEqual(['demo']);
		expect(r.registry.items[0].metadata?.files).toEqual(['plugin.json', 'skills/own-skill/SKILL.md']);
		expect(r.registry.items[0].metadata?.includesSkills).toEqual(['real-skill', 'own-skill']);
		expect(r.skipped.map((x) => x.dir).sort()).toEqual(['empty', 'stray']);
		expect(r.skipped.find((x) => x.dir === 'stray')?.reason).toContain('skills/unlisted/ folder that skills does not list with bundled: true');
		expect(r.skipped.find((x) => x.dir === 'empty')?.reason).toContain('marked bundled but the plugin has no skills/own-skill/ folder');
	});

	it('skips a folder without plugin.json', () => {
		mkdirSync(path.join(root, 'config/plugins/empty'));
		const r = buildPluginRegistry(root, null, NOW, validator);
		expect(r.registry.items).toEqual([]);
		expect(r.skipped).toHaveLength(1);
	});

	it('skips invalid JSON, invalid manifest, unknown skill and id/folder mismatch', () => {
		mkdirSync(path.join(root, 'config/plugins/bad'));
		writeFileSync(path.join(root, 'config/plugins/bad/plugin.json'), '{nope');
		addPlugin('badver', manifest({ id: 'badver', version: 'x' }));
		addPlugin('noskill', manifest({ id: 'noskill', skills: [{ id: 'ghost', version: '1.0.0', required: true }] }));
		addPlugin('other', manifest({ id: 'demo' }));
		const r = buildPluginRegistry(root, null, NOW, validator);
		expect(r.registry.items).toEqual([]);
		expect(r.skipped.map((s) => s.dir).sort()).toEqual(['bad', 'badver', 'noskill', 'other']);
		expect(r.examined).toBe(4);
	});

	it('skips a plugin whose settings schema has a secret-looking key or is missing', () => {
		const s = { schema: 'settings.schema.json', defaults: {} };
		addPlugin('sec', manifest({ id: 'sec', settings: s }), { 'settings.schema.json': '{"properties":{"apiKey":{}}}' });
		addPlugin('miss', manifest({ id: 'miss', settings: s }));
		const r = buildPluginRegistry(root, null, NOW, validator);
		expect(r.registry.items).toEqual([]);
		expect(r.skipped).toHaveLength(2);
	});

	it('keeps lastUpdated when nothing changed and bumps it when it did', () => {
		addPlugin('demo', manifest());
		const first = buildPluginRegistry(root, null, NOW, validator).registry;
		expect(buildPluginRegistry(root, first, 'later', validator).registry.lastUpdated).toBe(NOW);
		writeFileSync(path.join(root, 'config/plugins/demo/README.md'), 'x');
		expect(buildPluginRegistry(root, first, 'later', validator).registry.lastUpdated).toBe('later');
	});
});

describe('committed registries', () => {
	const read = (rel: string): PluginRegistry => JSON.parse(readFileSync(path.join(repoRoot, rel), 'utf-8'));

	it('config/plugins/registry.json is current (guard)', () => {
		const committed = read('config/plugins/registry.json');
		const r = buildPluginRegistry(repoRoot, committed, committed.lastUpdated, validator);
		expect(r.skipped).toEqual([]);
		expect(r.registry).toEqual(committed);
	});

	it('config/skills/registry.json has no plugin entry and still parses as before', () => {
		const skills = JSON.parse(readFileSync(path.join(repoRoot, 'config/skills/registry.json'), 'utf-8'));
		expect(skills.items.length).toBeGreaterThan(0);
		expect(skills.items.filter((i: { type: string }) => i.type === 'plugin')).toHaveLength(0);
		expect(skills.schemaVersion).toBe(2);
		for (const i of skills.items) expect(['skill', 'model', 'role', 'mcp_tool']).toContain(i.type);
	});
});

describe('buildPluginRegistry with the approved spec manifests', () => {
	it('lists video-studio against the real skill folders, including requires.skills outside marketplace', () => {
		const root = mkdtempSync(path.join(os.tmpdir(), 'plugin-spec-'));
		try {
			const dir = path.join(root, 'config/plugins/video-studio');
			mkdirSync(path.join(dir, 'ui'), { recursive: true });
			const fixture = path.join(repoRoot, 'backend/src/services/crewly-plugin/fixtures/video-studio.plugin.json');
			writeFileSync(path.join(dir, 'plugin.json'), readFileSync(fixture, 'utf-8'));
			writeFileSync(path.join(dir, 'settings.schema.json'), '{"properties":{"model":{}}}');
			writeFileSync(path.join(dir, 'ui/index.html'), '<html></html>');
			symlinkSync(path.join(repoRoot, 'config/skills'), path.join(root, 'config/skills'));
			const r = buildPluginRegistry(root, null, NOW, validator);
			expect(r.skipped).toEqual([]);
			expect(r.registry.items.map((i) => i.id)).toEqual(['video-studio']);
			const item = r.registry.items[0];
			expect(item.assets.archive).toBe('config/plugins/video-studio');
			expect(item.assets.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
			expect(item.metadata.includesSkills).toEqual(['flow-generate-video', 'video-clip-judge', 'video-seamless-stitch']);
			expect(item.metadata.hasUi).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('skips a plugin whose checksum check fails', () => {
		const root = mkdtempSync(path.join(os.tmpdir(), 'plugin-sum-'));
		try {
			mkdirSync(path.join(root, 'config/plugins/demo'), { recursive: true });
			mkdirSync(path.join(root, 'config/skills/agent/marketplace/real-skill'), { recursive: true });
			writeFileSync(path.join(root, 'config/plugins/demo/plugin.json'), JSON.stringify(manifest()));
			const refusing = { ...validator, checkPluginChecksum: () => 'plugin registry item has no checksum' };
			const r = buildPluginRegistry(root, null, NOW, refusing);
			expect(r.registry.items).toEqual([]);
			expect(r.skipped[0].reason).toContain('no checksum');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
