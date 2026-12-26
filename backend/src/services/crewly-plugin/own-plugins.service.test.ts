/** Tests for plugins the owner's own agents made: listing, adding and installing one. */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { addOwnPlugin, isOwnSource, listOwnPlugins, ownPluginsDir, ownPluginTeam, readOwnFile, recordOwnPluginTeam, withOwnPlugins } from './own-plugins.service.js';
import { PluginApiService, type PluginApiDeps } from './plugin-api.service.js';

const EXAMPLE = path.resolve(__dirname, '../../../../config/plugins/video-studio');

describe('own plugins', () => {
	let root: string;
	let work: string;
	const before = process.env.CREWLY_HOME;

	const make = (over: Record<string, unknown> = {}, dir = 'orders'): string => {
		const at = path.join(work, dir);
		mkdirSync(path.join(at, 'ui'), { recursive: true });
		const base = JSON.parse(readFileSync(path.join(EXAMPLE, 'plugin.json'), 'utf-8'));
		const { settings: _s, requires: _r, migrates: _m, ...rest } = base;
		writeFileSync(path.join(at, 'plugin.json'), JSON.stringify({ ...rest, id: 'flopost-orders', name: 'Flopost orders', author: 'Pia', version: '1.0.0', platforms: ['darwin', 'linux', 'win32'], skills: [], permissions: { ui: { appData: ['orders'] } }, ui: { entry: 'ui/index.html', title: 'Orders', placement: ['portal'] }, ...over }));
		writeFileSync(path.join(at, 'ui/index.html'), '<h1>Orders</h1>');
		return at;
	};

	beforeEach(() => {
		root = mkdtempSync(path.join(tmpdir(), 'own-plugins-'));
		work = path.join(root, 'work');
		process.env.CREWLY_HOME = path.join(root, 'home');
	});
	afterEach(() => {
		if (before === undefined) delete process.env.CREWLY_HOME;
		else process.env.CREWLY_HOME = before;
		rmSync(root, { recursive: true, force: true });
	});

	it('lists a plugin an agent made, and reads its files', async () => {
		expect(listOwnPlugins()).toEqual([]);
		expect(addOwnPlugin(make())).toMatchObject({ ok: true, item: { id: 'flopost-orders', source: 'own:flopost-orders' } });
		const [item] = listOwnPlugins();
		expect(item).toMatchObject({ name: 'Flopost orders', author: 'Pia', version: '1.0.0' });
		expect(item.metadata.files).toEqual(['plugin.json', 'ui/index.html']);
		expect(isOwnSource(item.source)).toBe(true);
		expect((await readOwnFile(`${item.source}/ui/index.html`)).toString()).toBe('<h1>Orders</h1>');
	});

	it('says what is wrong instead of listing it', () => {
		expect(addOwnPlugin('orders')).toMatchObject({ ok: false });
		expect(addOwnPlugin(make({ id: '../x' }))).toMatchObject({ ok: false, reason: expect.stringContaining('id must be') });
		expect(addOwnPlugin(make({ skills: [{ id: 'no-such-skill', version: '1.0.0', required: true }] }))).toMatchObject({ ok: false, reason: expect.stringContaining('no-such-skill') });
		expect(existsSync(ownPluginsDir())).toBe(false);
	});

	it('wants a new version for new files, so the owner is offered the update', () => {
		const dir = make();
		addOwnPlugin(dir);
		expect(addOwnPlugin(dir).ok).toBe(true);
		writeFileSync(path.join(dir, 'ui/index.html'), '<h1>New</h1>');
		expect(addOwnPlugin(dir)).toMatchObject({ ok: false, reason: expect.stringContaining('Raise "version"') });
		make({ version: '1.1.0' });
		expect(addOwnPlugin(dir)).toMatchObject({ ok: true });
		expect(listOwnPlugins()[0].version).toBe('1.1.0');
	});

	it('never reads outside the plugin, and leaves a broken folder out', async () => {
		addOwnPlugin(make());
		await expect(readOwnFile('own:flopost-orders/../../secret')).rejects.toThrow();
		await expect(readOwnFile('own:../home/x')).rejects.toThrow();
		mkdirSync(path.join(ownPluginsDir(), 'broken'), { recursive: true });
		writeFileSync(path.join(ownPluginsDir(), 'broken/plugin.json'), '{');
		expect(listOwnPlugins().map((i) => i.id)).toEqual(['flopost-orders']);
	});

	it('does not stand in for a public plugin of the same id, and is there when the public list is not', () => {
		addOwnPlugin(make());
		const own = listOwnPlugins()[0];
		const official = { ...own, source: 'config/plugins/flopost-orders', author: 'Crewly Team' };
		expect(withOwnPlugins({ items: [official], error: null }).items).toEqual([official]);
		expect(withOwnPlugins({ items: [], error: 'offline' })).toMatchObject({ items: [{ id: 'flopost-orders' }], error: 'offline' });
	});

	it('shows in the plugin list as the owner\'s own, with what it asks for', async () => {
		addOwnPlugin(make());
		const api = new PluginApiService({
			fetchRegistry: async () => withOwnPlugins({ items: [], error: null }),
			fetchFile: readOwnFile,
			loadManifest: async () => ({ schemaVersion: 1, items: [] }),
			isSignedIn: () => true,
			runToolCheck: async () => true,
		} as unknown as PluginApiDeps);
		const { plugins } = await api.list();
		expect(plugins).toEqual([expect.objectContaining({ id: 'flopost-orders', offeredByTeam: null, own: true, official: false, permissions: { ui: { appData: ['orders'] } } })]);
	});

	it('remembers the offering team across a re-offer, without listing the record as a plugin', () => {
		const dir = make();
		addOwnPlugin(dir);
		expect(ownPluginTeam('flopost-orders')).toBeUndefined();
		recordOwnPluginTeam('flopost-orders', 't-flopost');
		addOwnPlugin(dir);
		expect(ownPluginTeam('flopost-orders')).toBe('t-flopost');
		expect(listOwnPlugins().map((i) => i.id)).toEqual(['flopost-orders']);
		expect(ownPluginTeam('../x')).toBeUndefined();
	});

	it('takes the example plugin that agents are told to copy', () => {
		const copy = path.join(work, 'copy');
		cpSync(EXAMPLE, copy, { recursive: true });
		expect(addOwnPlugin(copy)).toMatchObject({ ok: true });
	});
});
