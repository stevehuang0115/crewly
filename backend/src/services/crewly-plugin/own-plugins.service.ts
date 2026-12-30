/**
 * Plugins the owner's own agents made. They are in no public registry: each
 * is a folder in `~/.crewly/own-plugins/<id>/` with the same `plugin.json`,
 * listed next to the public ones and installed the same way.
 *
 * Only a plugin that passes every check of the public registry is listed.
 * They are never updated on their own: a new version waits for the owner,
 * because the agents who write them must not put code to use unseen.
 *
 * @module services/crewly-plugin/own-plugins.service
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { CREWLY_PLUGIN_CONSTANTS } from '../../constants.js';
import { pluginItemOf } from '../../../../config/plugins/plugin-registry.js';
import { isTreeHashExcluded } from '../../../../config/plugins/tree-hash.js';
import { runningPackageRoot } from '../../utils/package-root.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { LoggerService } from '../core/logger.service.js';
import type { PluginRegistryItem } from './plugin-manifest.types.js';
import * as validator from './plugin-manifest.validator.js';
import type { PluginRegistryResult } from './plugin-registry.service.js';

const { OWN_DIR_NAME, OWN_SOURCE_PREFIX, ID_PATTERN, MANIFEST_FILE, SHIPPED_SKILL_REL_DIRS } = CREWLY_PLUGIN_CONSTANTS;

/** @returns The folder that holds them */
export function ownPluginsDir(): string {
	return path.join(getCrewlyHomePath(), OWN_DIR_NAME);
}

/**
 * @param source - A registry entry's source, or a file under it
 * @returns True when it is one of the owner's own plugins
 */
export function isOwnSource(source: string): boolean {
	return source.startsWith(OWN_SOURCE_PREFIX);
}

/**
 * Read one file of an own plugin.
 *
 * @param ref - `own:<id>/<path>`
 * @returns The file
 * @throws Error for a path outside the plugin's folder
 */
export async function readOwnFile(ref: string): Promise<Buffer> {
	const [id, ...rest] = ref.slice(OWN_SOURCE_PREFIX.length).split('/');
	const root = path.join(ownPluginsDir(), id);
	const file = path.resolve(root, ...rest);
	if (!ID_PATTERN.test(id) || !file.startsWith(root + path.sep) || !realpathSync(file).startsWith(realpathSync(root) + path.sep)) throw new Error(`${ref}: not a file of the plugin`);
	return readFileSync(file);
}

/**
 * Check a folder and describe it as the registry does.
 *
 * @param dir - Absolute folder
 * @param id - The id it must have
 * @returns The entry, or why there is none
 */
function describe(dir: string, id: string): ReturnType<typeof pluginItemOf> {
	const root = runningPackageRoot();
	const shipped = (skill: string): boolean => ID_PATTERN.test(skill) && SHIPPED_SKILL_REL_DIRS.some((d) => existsSync(path.join(root, d, skill)));
	try {
		return pluginItemOf(dir, id, `${OWN_SOURCE_PREFIX}${id}`, { skillExists: (s) => ID_PATTERN.test(s) && existsSync(path.join(root, 'config/skills/agent/marketplace', s)), shippedSkillExists: shipped }, validator);
	} catch (error) {
		return { item: null, reason: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * The own plugins that can be installed. A folder with a mistake in it is
 * left out and logged.
 *
 * @returns Registry entries
 */
export function listOwnPlugins(): PluginRegistryItem[] {
	const dir = ownPluginsDir();
	if (!existsSync(dir)) return [];
	const items: PluginRegistryItem[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!ID_PATTERN.test(name) || !statSync(path.join(dir, name)).isDirectory()) continue;
		const { item, reason } = describe(path.join(dir, name), name);
		if (item) items.push(item);
		else LoggerService.getInstance().createComponentLogger('OwnPlugins').warn('An own plugin is not listed', { plugin: name, reason });
	}
	return items;
}

/**
 * Put the own plugins in front of the public ones. A public plugin keeps its
 * id: an own one that uses it is left out, so nothing passes for official.
 *
 * @param registry - The public registry as it was read (its error stays: the own ones need no network)
 * @returns Both together
 */
export function withOwnPlugins(registry: PluginRegistryResult): PluginRegistryResult {
	const taken = new Set(registry.items.map((i) => i.id));
	return { ...registry, items: [...listOwnPlugins().filter((i) => !taken.has(i.id)), ...registry.items] };
}

/** Which team made each own plugin. Its name is no plugin id, so it is never listed as one. */
const MAKERS_FILE = '.makers.json';

/** @returns Plugin id to the team that offered it; empty when nothing is recorded or the file cannot be read */
function readMakers(): Record<string, string> {
	try {
		const all = JSON.parse(readFileSync(path.join(ownPluginsDir(), MAKERS_FILE), 'utf-8')) as unknown;
		return all && typeof all === 'object' && !Array.isArray(all) ? (all as Record<string, string>) : {};
	} catch {
		return {};
	}
}

/**
 * Remember which team made an own plugin: what the owner changes on its
 * screen goes to that team, not to whichever team comes first.
 *
 * @param id - Plugin id
 * @param team - The team's id
 */
export function recordMaker(id: string, team: string): void {
	if (!ID_PATTERN.test(id) || !team) return;
	mkdirSync(ownPluginsDir(), { recursive: true });
	writeFileSync(path.join(ownPluginsDir(), MAKERS_FILE), `${JSON.stringify({ ...readMakers(), [id]: team }, null, 2)}\n`);
}

/**
 * The team that made an own plugin.
 *
 * @param id - Plugin id
 * @returns The team's id, or undefined when nobody is recorded
 */
export function makerTeamOf(id: string): string | undefined {
	const team = readMakers()[id];
	return typeof team === 'string' && team ? team : undefined;
}

/**
 * Take a copy of a plugin folder and list it.
 *
 * @param dir - Absolute folder with a `plugin.json`
 * @returns The entry, or what has to be put right first
 */
export function addOwnPlugin(dir: unknown): { ok: true; item: PluginRegistryItem } | { ok: false; reason: string } {
	if (typeof dir !== 'string' || !path.isAbsolute(dir) || !existsSync(path.join(dir, MANIFEST_FILE))) return { ok: false, reason: `dir must be the absolute path of a folder with a ${MANIFEST_FILE}` };
	let id: unknown;
	try {
		id = (JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE), 'utf-8')) as { id?: unknown }).id;
	} catch {
		return { ok: false, reason: `${MANIFEST_FILE} is not valid JSON` };
	}
	if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { ok: false, reason: 'id must be lower-case letters, digits and dashes' };
	const checked = describe(dir, id);
	if (!checked.item) return { ok: false, reason: checked.reason };

	const target = path.join(ownPluginsDir(), id);
	const before = existsSync(target) ? describe(target, id).item : null;
	if (before && before.version === checked.item.version && before.assets.checksum !== checked.item.assets.checksum) return { ok: false, reason: `Version ${before.version} is already listed with other files. Raise "version" in ${MANIFEST_FILE}, so the owner is offered the update.` };
	const stage = `${target}${CREWLY_PLUGIN_CONSTANTS.INSTALL_STAGE_SUFFIX}`;
	mkdirSync(ownPluginsDir(), { recursive: true });
	rmSync(stage, { recursive: true, force: true });
	cpSync(dir, stage, { recursive: true, filter: (from) => from === dir || !isTreeHashExcluded(path.basename(from)) });
	rmSync(target, { recursive: true, force: true });
	renameSync(stage, target);
	return { ok: true, item: checked.item };
}
