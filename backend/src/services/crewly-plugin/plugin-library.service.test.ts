import { readFileSync } from 'fs';
import path from 'path';
import type { InstalledItemRecord, InstalledItemsManifest } from '../../types/marketplace.types.js';
import type { PluginRegistryItem } from './plugin-manifest.types.js';

jest.mock('./plugin-installer.service.js', () => {
	const actual = jest.requireActual('./plugin-installer.service.js');
	return { ...actual, installPlugin: jest.fn(), uninstallPlugin: jest.fn(), createDefaultDeps: jest.fn() };
});

import { installPlugin, uninstallPlugin, type PluginInstallerDeps } from './plugin-installer.service.js';
import {
	PluginLibraryError,
	getPluginDetail,
	installPluginById,
	listPluginTeams,
	listPlugins,
	setPluginOwner,
	uninstallPluginById,
	updatePluginById,
	type PluginLibraryDeps,
} from './plugin-library.service.js';
import type { SidecarDeps } from './plugin-sidecar.service.js';

const MANIFEST_TEXT = readFileSync(path.join(__dirname, 'fixtures', 'video-studio.plugin.json'), 'utf8');

const ITEM: PluginRegistryItem = {
	id: 'video-studio',
	type: 'plugin',
	name: 'Video Studio',
	description: 'Make films',
	author: 'Crewly Team',
	version: '1.1.0',
	category: 'video',
	tags: [],
	license: 'MIT',
	source: 'config/plugins/video-studio',
	assets: { archive: 'x', checksum: 'sha256:abc', sizeBytes: 1 },
	metadata: { platforms: ['darwin'], includesSkills: ['flow-generate-video', 'video-clip-judge', 'video-seamless-stitch'], hasUi: true, spendsMoney: true },
} as PluginRegistryItem;

function skill(id: string, extra: Partial<InstalledItemRecord> = {}): InstalledItemRecord {
	return { id, type: 'skill', name: id, version: '1.0.0', installedAt: 'x', installPath: `/s/${id}`, ...extra } as InstalledItemRecord;
}
function pluginRec(extra: Partial<InstalledItemRecord> = {}): InstalledItemRecord {
	return { id: 'video-studio', type: 'plugin', name: 'Video Studio', version: '1.0.0', installedAt: 'x', installPath: '/p/video-studio', ...extra } as InstalledItemRecord;
}

interface Harness {
	deps: PluginLibraryDeps;
	state: { manifest: InstalledItemsManifest; reachable: boolean; items: PluginRegistryItem[]; signedIn: boolean };
	sidecar: SidecarDeps;
}

function harness(records: InstalledItemRecord[] = []): Harness {
	const state = { manifest: { schemaVersion: 1, items: records } as InstalledItemsManifest, reachable: true, items: [ITEM], signedIn: true };
	const installer = {
		fetchFile: async () => Buffer.from(MANIFEST_TEXT),
		loadManifest: async () => JSON.parse(JSON.stringify(state.manifest)),
		saveManifest: async (m: InstalledItemsManifest) => { state.manifest = JSON.parse(JSON.stringify(m)); },
	} as unknown as PluginInstallerDeps;
	const sidecar: SidecarDeps = {
		apps: { publish: jest.fn(), setOwner: jest.fn(async () => undefined), deleteApp: jest.fn() } as unknown as SidecarDeps['apps'],
		listTeams: async () => [{ id: 't1', name: 'Product Team' }, { id: 't2', name: 'Old', archived: true }],
		fallbackTeam: async () => 'Product Team',
		isSignedIn: () => state.signedIn,
	};
	const deps: PluginLibraryDeps = {
		fetchRegistry: async () => ({ items: state.reachable ? state.items : [], reachable: state.reachable }),
		installerDeps: async () => installer,
		sidecarDeps: async () => sidecar,
		readText: async () => MANIFEST_TEXT,
	};
	return { deps, state, sidecar };
}

describe('plugin-library.service', () => {
	beforeEach(() => jest.clearAllMocks());

	describe('listPlugins', () => {
		it('lists a not-installed plugin and counts the skills the user already has', async () => {
			const h = harness([skill('flow-generate-video'), skill('video-clip-judge'), skill('video-seamless-stitch')]);
			const list = await listPlugins(h.deps);
			expect(list.registryReachable).toBe(true);
			expect(list.items).toHaveLength(1);
			expect(list.items[0].installed).toBe(false);
			expect(list.items[0].adoptableSkills).toEqual(['flow-generate-video', 'video-clip-judge', 'video-seamless-stitch']);
		});

		it('does not count a skill the plugin itself installed as adoptable, and flags an update', async () => {
			const h = harness([pluginRec(), skill('flow-generate-video', { plugin: 'video-studio' })]);
			const [row] = (await listPlugins(h.deps)).items;
			expect(row.installed).toBe(true);
			expect(row.installedVersion).toBe('1.0.0');
			expect(row.updateAvailable).toBe(true);
			expect(row.adoptableSkills).toEqual([]);
		});

		it('says the registry is unreachable instead of showing an empty library, and still lists installed plugins', async () => {
			const h = harness([pluginRec({ pluginAppId: 'app1' })]);
			h.state.reachable = false;
			const list = await listPlugins(h.deps);
			expect(list.registryReachable).toBe(false);
			expect(list.items.map((r) => r.id)).toEqual(['video-studio']);
			expect(list.items[0].pluginAppId).toBe('app1');
		});

		it('returns an empty list with reachable true for an empty registry', async () => {
			const h = harness();
			h.state.items = [];
			expect(await listPlugins(h.deps)).toEqual({ items: [], registryReachable: true });
		});
	});

	describe('getPluginDetail', () => {
		it('shows permissions, requirements and skills for a plugin that is not installed', async () => {
			const h = harness([skill('video-clip-judge')]);
			const d = await getPluginDetail(h.deps, 'video-studio');
			expect(d.permissions?.spendsMoney).toBe(true);
			expect(d.requiresSkills).toEqual(['remote-browser']);
			expect(d.requiresTools.map((t) => t.name)).toEqual(['ffmpeg', 'python3']);
			expect(d.skills.map((s) => [s.id, s.state])).toEqual([
				['flow-generate-video', 'not-installed'],
				['video-clip-judge', 'adoptable'],
				['video-seamless-stitch', 'not-installed'],
			]);
			expect(d.openUrl).toBeUndefined();
		});

		it('builds the open link from the app id and reports the owner, a modified skill and the sign-in state', async () => {
			const h = harness([
				pluginRec({ pluginAppId: 'app9', ownerTeam: 'Product Team', nobodyHandlesChanges: false }),
				skill('video-clip-judge', { plugin: 'video-studio', modified: true }),
			]);
			h.state.signedIn = false;
			const d = await getPluginDetail(h.deps, 'video-studio');
			expect(d.openUrl).toBe('https://apps.crewlyai.com/app9');
			expect(d.owner.ownerTeam).toBe('Product Team');
			expect(d.skills.find((s) => s.id === 'video-clip-judge')).toMatchObject({ state: 'installed', modified: true });
			expect(d.signedIn).toBe(false);
		});

		it('carries a failed publish and nobody-handles state so the page can show them', async () => {
			const h = harness([pluginRec({ publishPending: true, publishError: 'offline', nobodyHandlesChanges: true, ownerPending: true })]);
			const d = await getPluginDetail(h.deps, 'video-studio');
			expect(d).toMatchObject({ publishPending: true, publishError: 'offline' });
			expect(d.owner).toMatchObject({ nobodyHandlesChanges: true, ownerPending: true });
		});

		it('says nobody handles changes when an installed plugin has no owner team', async () => {
			const h = harness([pluginRec({ pluginAppId: 'app9' })]);
			const d = await getPluginDetail(h.deps, 'video-studio');
			expect(d.owner.nobodyHandlesChanges).toBe(true);
		});

		it('reports an unreadable manifest instead of throwing', async () => {
			const h = harness([pluginRec()]);
			h.deps.readText = async () => { throw new Error('ENOENT'); };
			const d = await getPluginDetail(h.deps, 'video-studio');
			expect(d.manifest).toBeNull();
			expect(d.manifestError).toMatch(/could not be read/);
		});

		it('404s for an unknown plugin', async () => {
			await expect(getPluginDetail(harness().deps, 'nope')).rejects.toMatchObject({ status: 404 });
		});
	});

	describe('listPluginTeams', () => {
		it('drops archived teams and names the default', async () => {
			expect(await listPluginTeams(harness().deps)).toEqual({ teams: [{ id: 't1', name: 'Product Team' }], defaultTeam: 'Product Team' });
		});
	});

	describe('install / update / uninstall', () => {
		it('installs with the chosen team', async () => {
			(installPlugin as jest.Mock).mockResolvedValue({ success: true, message: 'ok' });
			const h = harness();
			await installPluginById(h.deps, 'video-studio', { ownerTeam: 'Product Team' });
			expect((installPlugin as jest.Mock).mock.calls[0][2]).toEqual({ ownerTeam: 'Product Team' });
		});

		it('fails with 502 when the registry is unreachable, installing nothing', async () => {
			const h = harness();
			h.state.reachable = false;
			await expect(installPluginById(h.deps, 'video-studio')).rejects.toMatchObject({ status: 502 });
			expect(installPlugin).not.toHaveBeenCalled();
		});

		it('refuses a second install and an unknown plugin', async () => {
			expect((await installPluginById(harness([pluginRec()]).deps, 'video-studio')).success).toBe(false);
			await expect(installPluginById(harness().deps, 'nope')).rejects.toMatchObject({ status: 404 });
			expect(installPlugin).not.toHaveBeenCalled();
		});

		it('updates only when the registry is newer', async () => {
			(installPlugin as jest.Mock).mockResolvedValue({ success: true, message: 'updated' });
			const h = harness([pluginRec({ version: '1.1.0' })]);
			const same = await updatePluginById(h.deps, 'video-studio');
			expect(same).toMatchObject({ success: true, skipped: true });
			expect(installPlugin).not.toHaveBeenCalled();
			const h2 = harness([pluginRec()]);
			await updatePluginById(h2.deps, 'video-studio');
			expect(installPlugin).toHaveBeenCalledTimes(1);
		});

		it('refuses to update a plugin that is not installed', async () => {
			expect((await updatePluginById(harness().deps, 'video-studio')).success).toBe(false);
		});

		it('passes deleteData only when it is exactly true', async () => {
			(uninstallPlugin as jest.Mock).mockResolvedValue({ success: true, message: 'gone' });
			const h = harness([pluginRec()]);
			await uninstallPluginById(h.deps, 'video-studio');
			await uninstallPluginById(h.deps, 'video-studio', { deleteData: true });
			expect((uninstallPlugin as jest.Mock).mock.calls.map((c) => c[2])).toEqual([{ deleteData: false }, { deleteData: true }]);
		});
	});

	describe('setPluginOwner', () => {
		it('sets the owner on the published app and keeps the other fields of the record', async () => {
			const h = harness([pluginRec({ pluginAppId: 'app1', publishPending: false })]);
			const owner = await setPluginOwner(h.deps, 'video-studio', 'Product Team');
			expect(owner.ownerTeam).toBe('Product Team');
			expect(owner.ownerPending).toBe(false);
			expect(h.sidecar.apps.setOwner).toHaveBeenCalled();
			expect(h.state.manifest.items[0]).toMatchObject({ pluginAppId: 'app1', ownerTeam: 'Product Team', version: '1.0.0' });
		});

		it('stores the choice as pending when the board is not published yet', async () => {
			const h = harness([pluginRec()]);
			const owner = await setPluginOwner(h.deps, 'video-studio', 'Product Team');
			expect(owner).toMatchObject({ ownerTeam: 'Product Team', ownerPending: true });
			expect(h.sidecar.apps.setOwner).not.toHaveBeenCalled();
		});

		it('rejects an unknown or archived team and a plugin that is not installed', async () => {
			const h = harness([pluginRec()]);
			await expect(setPluginOwner(h.deps, 'video-studio', 'Ghosts')).rejects.toMatchObject({ status: 400 });
			await expect(setPluginOwner(h.deps, 'video-studio', 'Old')).rejects.toMatchObject({ status: 400 });
			await expect(setPluginOwner(harness().deps, 'video-studio', 'Product Team')).rejects.toBeInstanceOf(PluginLibraryError);
		});

		it('runs two owner changes one after the other (per-plugin lock) and ends on the last one', async () => {
			const h = harness([pluginRec({ pluginAppId: 'app1' })]);
			h.sidecar.listTeams = async () => [{ id: 't1', name: 'Product Team' }, { id: 't3', name: 'Marketing' }];
			await Promise.all([setPluginOwner(h.deps, 'video-studio', 'Product Team'), setPluginOwner(h.deps, 'video-studio', 'Marketing')]);
			expect(h.state.manifest.items[0].ownerTeam).toBe('Marketing');
		});
	});
});
