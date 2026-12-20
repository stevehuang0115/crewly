/**
 * What the dashboard's Crewly Plugins tab needs (specs/2026-12-19-crewly-plugin.md, 2.2, 2.3, 4.4, 4.5):
 * the plugin list, one plugin's detail, install / update / remove, the team that
 * handles changes, and the teams to choose from.
 *
 * The service holds no state. Everything that touches the machine comes in
 * through `PluginLibraryDeps`, so it is tested without a network or a home folder.
 * Every write that depends on a stored record re-reads it inside `withPluginLock`.
 * A failed step is returned as a state the page can show (`publishError`,
 * `ownerPending`, `registryReachable: false`), never as a silent success.
 *
 * @module services/crewly-plugin/plugin-library
 */

import path from 'path';
import { readFile } from 'fs/promises';
import { CREWLY_APPS_CONSTANTS, CREWLY_PLUGIN_CONSTANTS } from '../../constants.js';
import type { InstalledItemRecord, MarketplaceOperationResult } from '../../types/marketplace.types.js';
import type { PluginManifest, PluginPermissions, PluginRegistryItem } from './plugin-manifest.types.js';
import {
	compareVersions,
	createDefaultDeps,
	installPlugin,
	uninstallPlugin,
	type PluginInstallResult,
	type PluginInstallerDeps,
} from './plugin-installer.service.js';
import { fetchPluginRegistryStatus, type PluginRegistryStatus } from './plugin-registry.service.js';
import {
	applySidecarOwner,
	resolveSidecarOwner,
	saveSidecarFields,
	withPluginLock,
	type SidecarDeps,
	type SidecarStore,
} from './plugin-sidecar.service.js';

/** Everything the library touches outside itself. */
export interface PluginLibraryDeps {
	/** Reads the public plugin registry and says whether it was reachable. */
	fetchRegistry(): Promise<PluginRegistryStatus>;
	/** Real installer wiring (or a fake in tests). */
	installerDeps(): Promise<PluginInstallerDeps>;
	/** Teams, team leader and Cloud sign-in state. */
	sidecarDeps(): Promise<SidecarDeps>;
	/** Reads a local text file (the installed plugin.json). */
	readText(file: string): Promise<string>;
}

/** The change-handler state shown on a plugin page. */
export interface PluginOwnerView {
	ownerTeam?: string;
	ownerNotice?: string;
	nobodyHandlesChanges: boolean;
	ownerPending: boolean;
}

/** One row of the plugin list. */
export interface PluginLibraryEntry {
	id: string;
	name: string;
	description: string;
	author: string;
	version: string;
	category: string;
	license: string;
	/** Always true in slice 1: only official plugins are listed. */
	official: boolean;
	hasUi: boolean;
	spendsMoney: boolean;
	/** Skill ids the plugin brings. */
	includesSkills: string[];
	installed: boolean;
	installedVersion?: string;
	updateAvailable: boolean;
	/** Skills of this plugin the user already has from before (spec 4.3). */
	adoptableSkills: string[];
	/** Sidecar state, so the list and the Cloud portal can show it. */
	pluginAppId?: string;
	publishPending: boolean;
	publishError?: string;
}

/** Result of the list call. */
export interface PluginLibraryList {
	items: PluginLibraryEntry[];
	/** False when the registry could not be read: the page shows an error, not "no plugins". */
	registryReachable: boolean;
}

/** One skill row on the plugin page. */
export interface PluginSkillView {
	id: string;
	required: boolean;
	/** `installed`, `adoptable` (user already has it) or `not-installed`. */
	state: 'installed' | 'adoptable' | 'not-installed';
	/** The user edited the skill; an update keeps their copy. */
	modified: boolean;
}

/** One plugin's page. */
export interface PluginDetail extends PluginLibraryEntry {
	/** The manifest; null when it could not be read (`manifestError` says why). */
	manifest: PluginManifest | null;
	manifestError?: string;
	permissions?: PluginPermissions;
	requiresSkills: string[];
	requiresTools: Array<{ name: string }>;
	skills: PluginSkillView[];
	owner: PluginOwnerView;
	/** `https://apps.crewlyai.com/<appId>` once published, else absent. */
	openUrl?: string;
	/** Whether Crewly Cloud is connected right now (the board needs it). */
	signedIn: boolean;
	/** Why the update is held back, when it is. */
	updateBlockedReason?: string;
}

/** A team the owner can pick. */
export interface PluginTeamChoice {
	id: string;
	name: string;
}

/** Teams plus the team the dialog preselects. */
export interface PluginTeamList {
	teams: PluginTeamChoice[];
	/** The project's team leader's team, or null when there is none. */
	defaultTeam: string | null;
}

/** A failure the caller maps to an HTTP status. */
export class PluginLibraryError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 404 | 502 = 400,
	) {
		super(message);
		this.name = 'PluginLibraryError';
	}
}

/**
 * Real wiring: the public registry, the installer's own deps, the Apps and team wiring.
 *
 * @returns Library dependencies
 */
export function createDefaultLibraryDeps(): PluginLibraryDeps {
	return {
		fetchRegistry: () => fetchPluginRegistryStatus(),
		installerDeps: () => createDefaultDeps(),
		sidecarDeps: async () => (await import('./plugin-sidecar.wiring.js')).getDefaultSidecarDeps(),
		readText: (file) => readFile(file, 'utf8'),
	};
}

/** Installed plugin record by id, or undefined. */
function pluginRecord(items: InstalledItemRecord[], id: string): InstalledItemRecord | undefined {
	return items.find((r) => r.id === id && r.type === 'plugin');
}

/** Skill ids the user has that do not belong to this plugin (adoptable on install). */
function adoptable(items: InstalledItemRecord[], pluginId: string, skillIds: string[]): string[] {
	return skillIds.filter((sid) => items.some((r) => r.type === 'skill' && r.id === sid && r.plugin !== pluginId));
}

/** Builds one list row from a registry item and the installed records. */
function entryFromRegistry(item: PluginRegistryItem, items: InstalledItemRecord[]): PluginLibraryEntry {
	const record = pluginRecord(items, item.id);
	const skillIds = item.metadata?.includesSkills ?? [];
	return {
		id: item.id,
		name: item.name,
		description: item.description,
		author: item.author,
		version: item.version,
		category: item.category,
		license: item.license,
		official: true,
		hasUi: Boolean(item.metadata?.hasUi),
		spendsMoney: Boolean(item.metadata?.spendsMoney),
		includesSkills: skillIds,
		installed: Boolean(record),
		...(record ? { installedVersion: record.version } : {}),
		updateAvailable: Boolean(record && compareVersions(item.version, record.version) > 0),
		adoptableSkills: record ? [] : adoptable(items, item.id, skillIds),
		...(record?.pluginAppId ? { pluginAppId: record.pluginAppId } : {}),
		publishPending: Boolean(record?.publishPending),
		...(record?.publishError ? { publishError: record.publishError } : {}),
	};
}

/** A row for an installed plugin the registry does not list (registry unreachable, or plugin withdrawn). */
function entryFromRecord(record: InstalledItemRecord, items: InstalledItemRecord[]): PluginLibraryEntry {
	return {
		id: record.id,
		name: record.name,
		description: '',
		author: '',
		version: record.version,
		category: '',
		license: '',
		official: true,
		hasUi: Boolean(record.pluginAppId),
		spendsMoney: false,
		includesSkills: items.filter((r) => r.type === 'skill' && r.plugin === record.id).map((r) => r.id),
		installed: true,
		installedVersion: record.version,
		updateAvailable: false,
		adoptableSkills: [],
		...(record.pluginAppId ? { pluginAppId: record.pluginAppId } : {}),
		publishPending: Boolean(record.publishPending),
		...(record.publishError ? { publishError: record.publishError } : {}),
	};
}

/**
 * Lists the registry's plugins merged with what is installed here.
 *
 * @param deps - Library dependencies
 * @returns The rows and whether the registry could be read
 */
export async function listPlugins(deps: PluginLibraryDeps): Promise<PluginLibraryList> {
	const [registry, installer] = await Promise.all([deps.fetchRegistry(), deps.installerDeps()]);
	const { items } = await installer.loadManifest();
	const rows = registry.items.map((item) => entryFromRegistry(item, items));
	for (const record of items.filter((r) => r.type === 'plugin')) {
		if (!rows.some((r) => r.id === record.id)) rows.push(entryFromRecord(record, items));
	}
	return { items: rows, registryReachable: registry.reachable };
}

/** Reads the manifest of an installed plugin from disk or of a listed one from the source. */
async function readManifest(
	deps: PluginLibraryDeps,
	installer: PluginInstallerDeps,
	record: InstalledItemRecord | undefined,
	item: PluginRegistryItem | undefined,
): Promise<{ manifest: PluginManifest | null; error?: string }> {
	try {
		if (record) {
			const text = await deps.readText(path.join(record.installPath, CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE));
			return { manifest: JSON.parse(text) as PluginManifest };
		}
		if (item) {
			const buf = await installer.fetchFile(`${item.source}/${CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE}`);
			return { manifest: JSON.parse(buf.toString('utf8')) as PluginManifest };
		}
	} catch (error) {
		return { manifest: null, error: `The plugin's details could not be read: ${error instanceof Error ? error.message : String(error)}` };
	}
	return { manifest: null, error: 'The plugin is not in the registry.' };
}

/**
 * One plugin's page: manifest, permissions, skills with their state, owner and open link.
 *
 * @param deps - Library dependencies
 * @param id - Plugin id
 * @returns The detail
 * @throws PluginLibraryError (404) when the plugin is neither listed nor installed
 */
export async function getPluginDetail(deps: PluginLibraryDeps, id: string): Promise<PluginDetail> {
	const [registry, installer, sidecar] = await Promise.all([deps.fetchRegistry(), deps.installerDeps(), deps.sidecarDeps()]);
	const { items } = await installer.loadManifest();
	const record = pluginRecord(items, id);
	const item = registry.items.find((r) => r.id === id);
	if (!record && !item) throw new PluginLibraryError(`Plugin ${id} was not found`, 404);
	const entry = item ? entryFromRegistry(item, items) : entryFromRecord(record as InstalledItemRecord, items);
	const { manifest, error } = await readManifest(deps, installer, record, item);
	const skills: PluginSkillView[] = (manifest?.skills ?? []).map((s) => {
		const have = items.find((r) => r.type === 'skill' && r.id === s.id);
		const state: PluginSkillView['state'] = !have ? 'not-installed' : have.plugin === id ? 'installed' : record ? 'installed' : 'adoptable';
		return { id: s.id, required: s.required !== false, state, modified: Boolean(have?.modified) };
	});
	const detail: PluginDetail = {
		...entry,
		manifest,
		...(error ? { manifestError: error } : {}),
		...(manifest?.permissions ? { permissions: manifest.permissions } : {}),
		includesSkills: manifest ? manifest.skills.map((s) => s.id) : entry.includesSkills,
		hasUi: manifest ? Boolean(manifest.ui) : entry.hasUi,
		requiresSkills: manifest?.requires?.skills ?? [],
		requiresTools: (manifest?.requires?.tools ?? []).map((t) => ({ name: t.name })),
		skills,
		owner: {
			...(record?.ownerTeam ? { ownerTeam: record.ownerTeam } : {}),
			...(record?.ownerNotice ? { ownerNotice: record.ownerNotice } : {}),
			nobodyHandlesChanges: Boolean(record) && (Boolean(record?.nobodyHandlesChanges) || !record?.ownerTeam),
			ownerPending: Boolean(record?.ownerPending),
		},
		...(record?.pluginAppId ? { openUrl: `${CREWLY_APPS_CONSTANTS.APPS_ORIGIN}/${record.pluginAppId}` } : {}),
		signedIn: sidecar.isSignedIn(),
		...(record?.updateBlockedReason ? { updateBlockedReason: record.updateBlockedReason } : {}),
	};
	return detail;
}

/**
 * The teams to choose from and the default (the project's team leader's team).
 *
 * @param deps - Library dependencies
 * @returns Teams and the preselected one
 */
export async function listPluginTeams(deps: PluginLibraryDeps): Promise<PluginTeamList> {
	const sidecar = await deps.sidecarDeps();
	const [teams, defaultTeam] = await Promise.all([sidecar.listTeams(), sidecar.fallbackTeam()]);
	return {
		teams: teams
			.filter((t) => !t.archived && (t.id || t.name))
			.map((t) => ({ id: t.id ?? (t.name as string), name: t.name ?? (t.id as string) })),
		defaultTeam,
	};
}

/** Finds a listed plugin or fails with the reason: unreachable registry is 502, unknown id 404. */
async function requireListed(deps: PluginLibraryDeps, id: string): Promise<PluginRegistryItem> {
	const registry = await deps.fetchRegistry();
	if (!registry.reachable) {
		throw new PluginLibraryError('The plugin list could not be reached. Check your connection and try again.', 502);
	}
	const item = registry.items.find((r) => r.id === id);
	if (!item) throw new PluginLibraryError(`Plugin ${id} is not in the registry`, 404);
	return item;
}

/**
 * Installs a plugin. The installer verifies the folder, brings the skills and settings
 * and publishes the board; a board that could not be published comes back as
 * `publishPending` / `publishError` in the result, not as a failure.
 *
 * @param deps - Library dependencies
 * @param id - Plugin id
 * @param options - `ownerTeam`: who handles changes made in the plugin's page
 * @returns The installer's result
 * @throws PluginLibraryError when the registry is unreachable (502) or the plugin unknown (404)
 */
export async function installPluginById(
	deps: PluginLibraryDeps,
	id: string,
	options: { ownerTeam?: string } = {},
): Promise<PluginInstallResult> {
	const item = await requireListed(deps, id);
	const installer = await deps.installerDeps();
	const { items } = await installer.loadManifest();
	if (pluginRecord(items, id)) return { success: false, message: `${item.name} is already installed. Use Update to get a newer version.` };
	return installPlugin(item, installer, options.ownerTeam ? { ownerTeam: options.ownerTeam } : {});
}

/**
 * Updates an installed plugin to the registry's newer version. Settings and prompt edits are kept by the installer.
 *
 * @param deps - Library dependencies
 * @param id - Plugin id
 * @returns The installer's result
 * @throws PluginLibraryError when the registry is unreachable (502) or the plugin unknown (404)
 */
export async function updatePluginById(deps: PluginLibraryDeps, id: string): Promise<PluginInstallResult> {
	const item = await requireListed(deps, id);
	const installer = await deps.installerDeps();
	const { items } = await installer.loadManifest();
	const record = pluginRecord(items, id);
	if (!record) return { success: false, message: `${item.name} is not installed.` };
	if (compareVersions(item.version, record.version) <= 0) {
		return { success: true, skipped: true, message: `${item.name} is already up to date (${record.version}).` };
	}
	return installPlugin(item, installer);
}

/**
 * Removes a plugin. The plugin's own skills go; skills the user had before stay.
 *
 * @param deps - Library dependencies
 * @param id - Plugin id
 * @param options - `deleteData` also removes the user's settings and edited prompts
 * @returns Operation result
 */
export async function uninstallPluginById(
	deps: PluginLibraryDeps,
	id: string,
	options: { deleteData?: boolean } = {},
): Promise<MarketplaceOperationResult> {
	return uninstallPlugin(id, await deps.installerDeps(), { deleteData: Boolean(options.deleteData) });
}

/**
 * Changes the team that handles changes made in the plugin's page.
 *
 * Runs inside the plugin lock and re-reads the record there, so it cannot
 * overwrite an install, update or sync that is running. When the board is not
 * published yet the choice is stored and applied by the next sync (`ownerPending`).
 *
 * @param deps - Library dependencies
 * @param id - Plugin id
 * @param team - Team name or id, chosen from `listPluginTeams`
 * @returns The new owner state
 * @throws PluginLibraryError when the plugin is not installed (404) or the team is unknown (400)
 */
export async function setPluginOwner(deps: PluginLibraryDeps, id: string, team: string): Promise<PluginOwnerView> {
	const [installer, sidecar] = await Promise.all([deps.installerDeps(), deps.sidecarDeps()]);
	const store: SidecarStore = { loadManifest: installer.loadManifest, saveManifest: installer.saveManifest };
	return withPluginLock(id, async () => {
		const record = pluginRecord((await installer.loadManifest()).items, id);
		if (!record) throw new PluginLibraryError(`Plugin ${id} is not installed`, 404);
		const teams = await sidecar.listTeams();
		if (!teams.some((t) => !t.archived && (t.id === team || t.name === team))) {
			throw new PluginLibraryError(`Team "${team}" was not found`, 400);
		}
		if (record.pluginAppId) {
			applySidecarOwner(record, await resolveSidecarOwner(sidecar, record.pluginAppId, team));
		} else {
			record.ownerTeam = team;
			record.ownerNotice = undefined;
			record.ownerPending = true;
		}
		const saved = await saveSidecarFields(store, record);
		if (!saved) throw new PluginLibraryError(`Plugin ${id} is not installed`, 404);
		return {
			...(saved.ownerTeam ? { ownerTeam: saved.ownerTeam } : {}),
			...(saved.ownerNotice ? { ownerNotice: saved.ownerNotice } : {}),
			nobodyHandlesChanges: Boolean(saved.nobodyHandlesChanges) || !saved.ownerTeam,
			ownerPending: Boolean(saved.ownerPending),
		};
	});
}
