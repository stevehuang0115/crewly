import { mkdtemp, rm, readFile, writeFile, mkdir, readdir } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { PluginDataError, PluginSettingsService } from './plugin-settings.service.js';
import type { PluginSettingsManifest } from './plugin-settings.types.js';

const manifestV1: PluginSettingsManifest = {
	schema: { properties: { clipLength: { type: 'number', minimum: 1, maximum: 60 }, burnCaptions: { type: 'boolean' }, style: { type: 'string', enum: ['calm', 'punchy'] } } },
	defaults: { clipLength: 8, burnCaptions: true, style: 'calm' },
};

describe('PluginSettingsService', () => {
	let dir: string;
	let svc: PluginSettingsService;
	const file = (...p: string[]) => path.join(dir, ...p);

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'plugin-data-'));
		svc = new PluginSettingsService(dir);
	});
	afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

	describe('ids and names', () => {
		it.each(['../x', 'a/b', '', 'A', '.hidden', 'a'.repeat(65), 'x\0y'])('refuses plugin id %j', async (id) => {
			await expect(svc.getSettings(id)).rejects.toThrow(PluginDataError);
			await expect(svc.applyManifest(id, manifestV1)).rejects.toThrow(PluginDataError);
		});
		it.each(['../../etc/passwd', 'a/b', '', '.md', 'a.b'])('refuses prompt name %j', async (name) => {
			await expect(svc.getPrompt('video-studio', name)).rejects.toThrow(PluginDataError);
			await expect(svc.setPromptOverride('video-studio', name, 'x')).rejects.toThrow(PluginDataError);
		});
		it('writes nothing outside its folder for a traversal attempt', async () => {
			await expect(svc.setPromptOverride('video-studio', '../../evil', 'x')).rejects.toThrow();
			await expect(readFile(path.join(dir, '..', 'evil.md'), 'utf8')).rejects.toThrow();
		});
	});

	describe('schema validation', () => {
		it.each(['apiKey', 'api_key', 'openaiToken', 'clientSecret', 'userPassword', 'privateKey'])('refuses secret-looking key %s', (key) => {
			const m: PluginSettingsManifest = { schema: { properties: { [key]: { type: 'string' } } }, defaults: {} };
			expect(() => svc.validateManifest(m)).toThrow(/looks like a secret/);
		});
		it('refuses an unsupported type, a default that does not match, and a default for an unknown key', () => {
			expect(() => svc.validateManifest({ schema: { properties: { a: { type: 'object' as never } } }, defaults: {} })).toThrow();
			expect(() => svc.validateManifest({ ...manifestV1, defaults: { clipLength: 'x' } })).toThrow(/does not match/);
			expect(() => svc.validateManifest({ ...manifestV1, defaults: { nope: 1 } })).toThrow(/unknown/);
		});
		it('accepts a valid manifest', () => { expect(() => svc.validateManifest(manifestV1)).not.toThrow(); });
		it('does not write a secret-keyed manifest', async () => {
			await expect(svc.applyManifest('p', { schema: { properties: { apiKey: { type: 'string' } } }, defaults: {} })).rejects.toThrow();
			await expect(readFile(file('p', 'settings.json'), 'utf8')).rejects.toThrow();
		});
	});

	describe('merge on update', () => {
		it('gives defaults on first install', async () => {
			const r = await svc.applyManifest('video-studio', manifestV1);
			expect(r.values).toEqual({ clipLength: 8, burnCaptions: true, style: 'calm' });
			expect(r.added.sort()).toEqual(['burnCaptions', 'clipLength', 'style']);
		});
		it('survives a simulated update: user values kept, new key gets its default', async () => {
			await svc.applyManifest('video-studio', manifestV1);
			await svc.setSettings('video-studio', { clipLength: 20, style: 'punchy' });
			const v2: PluginSettingsManifest = {
				schema: { properties: { ...manifestV1.schema.properties, language: { type: 'string' } } },
				defaults: { ...manifestV1.defaults, language: 'en' },
			};
			const r = await svc.applyManifest('video-studio', v2);
			expect(r.values).toEqual({ clipLength: 20, burnCaptions: true, style: 'punchy', language: 'en' });
			expect(r.added).toEqual(['language']);
			expect(r.reset).toEqual([]);
		});
		it('keeps a removed key in the file, ignores it, and reports it', async () => {
			await svc.applyManifest('video-studio', manifestV1);
			await svc.setSettings('video-studio', { style: 'punchy' });
			const v2: PluginSettingsManifest = { schema: { properties: { clipLength: manifestV1.schema.properties.clipLength } }, defaults: { clipLength: 8 } };
			const r = await svc.applyManifest('video-studio', v2);
			expect(r.removed.sort()).toEqual(['burnCaptions', 'style']);
			expect(r.values).toEqual({ clipLength: 8 });
			expect(JSON.parse(await readFile(file('video-studio', 'settings.json'), 'utf8')).style).toBe('punchy');
			expect((await svc.getSettings('video-studio')).values).toEqual({ clipLength: 8 });
			// Back again: the user's old value returns.
			await svc.applyManifest('video-studio', manifestV1);
			expect((await svc.getSettings('video-studio')).values.style).toBe('punchy');
		});
		it('resets only the key whose type changed', async () => {
			await svc.applyManifest('video-studio', manifestV1);
			await svc.setSettings('video-studio', { clipLength: 20, style: 'punchy' });
			const v2: PluginSettingsManifest = {
				schema: { properties: { ...manifestV1.schema.properties, clipLength: { type: 'string' } } },
				defaults: { ...manifestV1.defaults, clipLength: '8s' },
			};
			const r = await svc.applyManifest('video-studio', v2);
			expect(r.reset).toEqual(['clipLength']);
			expect(r.values).toEqual({ clipLength: '8s', burnCaptions: true, style: 'punchy' });
		});
		it('does nothing to settings when the plugin has no settings manifest, but still mirrors prompts', async () => {
			await svc.applyManifest('p', undefined, { storyboard: 'hello' });
			await expect(readFile(file('p', 'settings.json'), 'utf8')).rejects.toThrow();
			expect(await svc.resolvePrompt('p', 'storyboard')).toBe('hello');
		});
	});

	describe('setSettings', () => {
		beforeEach(async () => { await svc.applyManifest('video-studio', manifestV1); });
		it('refuses an unknown key, a wrong type, an enum miss and an out-of-range number, writing nothing', async () => {
			for (const patch of [{ nope: 1 }, { clipLength: '8' }, { style: 'loud' }, { clipLength: 999 }, { __proto__x: 1 }, { clipLength: 9, style: 'loud' }]) {
				await expect(svc.setSettings('video-studio', patch)).rejects.toThrow(PluginDataError);
			}
			expect((await svc.getSettings('video-studio')).values.clipLength).toBe(8);
		});
		it('refuses a plugin that has no settings', async () => {
			await expect(svc.setSettings('other', { a: 1 })).rejects.toThrow(/no settings/);
		});
	});

	describe('prompt overrides', () => {
		beforeEach(async () => { await svc.applyManifest('video-studio', undefined, { storyboard: 'default v1' }); });
		it('uses the default until the user edits, then the override', async () => {
			expect(await svc.resolvePrompt('video-studio', 'storyboard')).toBe('default v1');
			await svc.setPromptOverride('video-studio', 'storyboard', 'my text');
			expect(await svc.resolvePrompt('video-studio', 'storyboard')).toBe('my text');
		});
		it('keeps the override across an update and flags "default changed since you edited"', async () => {
			await svc.setPromptOverride('video-studio', 'storyboard', 'my text');
			expect((await svc.getPrompt('video-studio', 'storyboard')).defaultChangedSinceEdit).toBe(false);
			await svc.applyManifest('video-studio', undefined, { storyboard: 'default v2' });
			const p = await svc.getPrompt('video-studio', 'storyboard');
			expect(p.override).toBe('my text');
			expect(p.defaultText).toBe('default v2');
			expect(p.defaultChangedSinceEdit).toBe(true);
		});
		it('does not flag an unchanged default or a prompt the user never edited', async () => {
			await svc.applyManifest('video-studio', undefined, { storyboard: 'default v2' });
			expect((await svc.getPrompt('video-studio', 'storyboard')).defaultChangedSinceEdit).toBe(false);
		});
		it('re-saving after a default change clears the flag; reset removes the override', async () => {
			await svc.setPromptOverride('video-studio', 'storyboard', 'a');
			await svc.applyManifest('video-studio', undefined, { storyboard: 'default v2' });
			await svc.setPromptOverride('video-studio', 'storyboard', 'b');
			expect((await svc.getPrompt('video-studio', 'storyboard')).defaultChangedSinceEdit).toBe(false);
			await svc.resetPrompt('video-studio', 'storyboard');
			expect(await svc.resolvePrompt('video-studio', 'storyboard')).toBe('default v2');
		});
		it('lists prompts, refuses oversize text', async () => {
			await svc.setPromptOverride('video-studio', 'extra', 'x');
			expect((await svc.listPrompts('video-studio')).map((p) => p.name)).toEqual(['extra', 'storyboard']);
			await expect(svc.setPromptOverride('video-studio', 'big', 'x'.repeat(100001))).rejects.toThrow(/too large/);
		});
		it('returns source none for a plugin that does not exist', async () => {
			expect((await svc.getPrompt('ghost', 'x')).source).toBe('none');
			expect(await svc.listPrompts('ghost')).toEqual([]);
			expect(await svc.getSettings('ghost')).toEqual({ values: {}, defaults: {} });
		});
	});

	it('ignores a corrupt settings file instead of throwing', async () => {
		await mkdir(file('p'), { recursive: true });
		await writeFile(file('p', 'settings.json'), 'not json');
		expect((await svc.getSettings('p')).values).toEqual({});
	});
});

describe('PluginSettingsService review fixes', () => {
	let dir: string;
	let svc: PluginSettingsService;
	const file = (...p: string[]) => path.join(dir, ...p);
	const v2: PluginSettingsManifest = { schema: { properties: { burnCaptions: { type: 'boolean' } } }, defaults: { burnCaptions: true } };

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'plugin-fix-'));
		svc = new PluginSettingsService(dir);
	});
	afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

	it('reports a removed key once, not on every update', async () => {
		await svc.applyManifest('p', manifestV1);
		expect((await svc.applyManifest('p', v2)).removed.sort()).toEqual(['clipLength', 'style']);
		expect((await svc.applyManifest('p', v2)).removed).toEqual([]);
		expect(JSON.parse(await readFile(file('p', 'settings.json'), 'utf8')).clipLength).toBe(8);
	});

	it.each([['not json'], ['null'], ['[1,2]'], ['"str"']])('keeps an unreadable settings file (%s) aside instead of overwriting it', async (bad) => {
		await mkdir(file('p'), { recursive: true });
		await writeFile(file('p', 'settings.json'), bad);
		await svc.applyManifest('p', manifestV1);
		const aside = (await readdir(file('p'))).filter((f) => f.startsWith('settings.json.corrupt-'));
		expect(aside).toHaveLength(1);
		expect(await readFile(file('p', aside[0]), 'utf8')).toBe(bad);
		expect((await svc.getSettings('p')).values.clipLength).toBe(8);
	});

	it('keeps an unreadable settings file aside on setSettings too', async () => {
		await svc.applyManifest('p', manifestV1);
		await writeFile(file('p', 'settings.json'), '{oops');
		await svc.setSettings('p', { clipLength: 5 });
		expect((await readdir(file('p'))).some((f) => f.startsWith('settings.json.corrupt-'))).toBe(true);
	});

	it('drops a prompt the new version no longer ships but keeps the user override', async () => {
		await svc.applyManifest('p', undefined, { a: 'A', b: 'B', c: 'C' });
		await svc.setPromptOverride('p', 'b', 'mine');
		await svc.applyManifest('p', undefined, { a: 'A2' });
		const list = await svc.listPrompts('p');
		expect(list.map((x) => x.name).sort()).toEqual(['a', 'b']); // c (no override) is gone
		expect(list.find((x) => x.name === 'b')?.defaultText).toBeUndefined();
		expect(await readdir(file('p', 'prompts-default'))).toEqual(['a.md']);
		expect(await readFile(file('p', 'prompts', 'b.md'), 'utf8')).toBe('mine');
	});

	it('writes nothing when a prompt name is bad', async () => {
		await expect(svc.applyManifest('p', manifestV1, { good: 'x', '../bad': 'y' })).rejects.toBeInstanceOf(PluginDataError);
		await expect(readdir(file('p'))).rejects.toThrow();
	});

	it('does not lose updates when saves run at the same time', async () => {
		await svc.applyManifest('p', manifestV1);
		await Promise.all([
			svc.setSettings('p', { clipLength: 3 }),
			svc.setSettings('p', { burnCaptions: false }),
			svc.setSettings('p', { style: 'punchy' }),
		]);
		expect((await svc.getSettings('p')).values).toEqual({ clipLength: 3, burnCaptions: false, style: 'punchy' });
		expect((await readdir(file('p'))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
	});
});

describe('shared settings service', () => {
	it('returns the same instance every time', async () => {
		const { getSharedPluginSettingsService } = await import('./plugin-settings.service.js');
		expect(getSharedPluginSettingsService()).toBe(getSharedPluginSettingsService());
	});

	it('keeps both an update (applyManifest) and an owner edit made at the same time', async () => {
		const dir = await mkdtemp(path.join(tmpdir(), 'plugin-data-'));
		try {
			const svc = new PluginSettingsService(dir);
			await svc.applyManifest('video-studio', manifestV1, { storyboard: 'v1' });
			const v2: PluginSettingsManifest = {
				schema: { properties: { ...manifestV1.schema.properties, newKey: { type: 'string' } } },
				defaults: { ...manifestV1.defaults, newKey: 'n' },
			};
			await Promise.all([
				svc.applyManifest('video-studio', v2, { storyboard: 'v2' }),
				svc.setSettings('video-studio', { clipLength: 20 }),
			]);
			const s = await svc.getSettings('video-studio');
			expect(s.values.clipLength).toBe(20);
			expect(s.values.newKey).toBe('n');
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
