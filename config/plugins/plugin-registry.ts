/**
 * Builds the plugin registry (`config/plugins/registry.json`) from the plugin
 * folders under `config/plugins/<id>/` (specs/2026-12-19-crewly-plugin.md, 4.1).
 *
 * Pure apart from reading the repo: shared by `scripts/generate-plugin-registry.ts`
 * (writes the file) and the guard test (checks the committed file is current).
 * It never touches `config/skills/registry.json`, which old clients read.
 *
 * @module config/plugins/plugin-registry
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { CREWLY_PLUGIN_CONSTANTS, MARKETPLACE_CONSTANTS } from '../constants.js';
import { treeHash } from './tree-hash.js';
import type * as Validator from '../../backend/src/services/crewly-plugin/plugin-manifest.validator.js';
import type { PluginManifest, PluginRegistry, PluginRegistryItem } from '../../backend/src/services/crewly-plugin/plugin-manifest.types.js';

/** Repo-relative folder holding marketplace skills a plugin may reference. */
const SKILLS_REL_DIR = 'config/skills/agent/marketplace';

/** Repo-relative folders of every skill Crewly ships, for `requires.skills`. */
const SHIPPED_SKILL_REL_DIRS = ['config/skills/agent', 'config/skills/agent/core', 'config/skills/agent/marketplace'];

/**
 * The validator functions, passed in because `backend/` is a CommonJS package
 * and a tsx script cannot name-import from it (see scripts/generate-plugin-registry.ts).
 */
export type PluginValidator = Pick<typeof Validator, 'validatePluginManifest' | 'findSecretLookingKeys' | 'checkPluginChecksum' | 'bundledSkillFolders'>;

/** A plugin folder that could not be listed, and why. */
export interface SkippedPlugin {
	dir: string;
	reason: string;
}

/** Result of building the registry. */
export interface BuildPluginRegistryResult {
	registry: PluginRegistry;
	skipped: SkippedPlugin[];
	/** Number of plugin folders examined (listed plus skipped). */
	examined: number;
}

/**
 * Lists one plugin folder, after checking everything an install needs.
 *
 * @param dir - Absolute plugin folder
 * @param name - The folder's name, which must be the plugin's id
 * @param source - Where its files are fetched from, as the registry names it
 * @param skills - Which skills exist outside the plugin
 * @param validator - Manifest validator functions
 * @returns The registry entry, or why there is none
 */
export function pluginItemOf(
	dir: string,
	name: string,
	source: string,
	skills: { skillExists(id: string): boolean; shippedSkillExists(id: string): boolean },
	validator: PluginValidator,
): { item: PluginRegistryItem; reason: '' } | { item: null; reason: string } {
	const { skillExists, shippedSkillExists } = skills;
	const manifestPath = path.join(dir, CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE);
	if (!existsSync(manifestPath)) {
	  return { item: null, reason: `no ${CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE}` };
	}
	let manifest: unknown;
	try {
	  manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
	} catch (err) {
	  return { item: null, reason: `plugin.json is not valid JSON: ${(err as Error).message}` };
	}
	const result = validator.validatePluginManifest(manifest, {
	  skillExists,
	  shippedSkillExists,
	  bundledSkillFolders: validator.bundledSkillFolders(treeHash(dir).files),
	});
	if (!result.valid) {
	  return { item: null, reason: result.errors.map((e) => `${e.field}: ${e.message}`).join('; ') };
	}
	const m = manifest as PluginManifest;
	if (m.id !== name) {
	  return { item: null, reason: `id "${m.id}" must equal the folder name "${name}"` };
	}
	const schemaProblem = checkSettingsSchema(dir, m, validator);
	if (schemaProblem) {
	  return { item: null, reason: schemaProblem };
	}
	const tree = treeHash(dir);
	const item: PluginRegistryItem = {
	  id: m.id,
	  type: 'plugin',
	  name: m.name,
	  description: m.description,
	  author: m.author,
	  version: m.version,
	  category: m.category,
	  tags: m.tags,
	  license: m.license,
	  source,
	  assets: { archive: source, checksum: tree.checksum, sizeBytes: tree.sizeBytes },
	  metadata: {
	    platforms: m.platforms,
	    includesSkills: m.skills.map((s) => s.id),
	    hasUi: m.ui !== undefined,
	    spendsMoney: m.permissions?.spendsMoney === true,
	    files: tree.files,
	  },
	};
	const checksumProblem = validator.checkPluginChecksum(item);
	if (checksumProblem) {
	  return { item: null, reason: checksumProblem };
	}
	return { item, reason: '' };
}

/**
 * Reads every `config/plugins/<id>/plugin.json`, validates it and lists it.
 *
 * Folders without a manifest, with an invalid manifest, or whose `id` differs
 * from the folder name are skipped with a reason, never listed. The checksum is
 * the treeHash of the folder. Zero plugins is a valid result (`items: []`).
 *
 * @param projectRoot - Absolute repo root
 * @param previous - Previously committed registry, to keep `lastUpdated` stable
 * @param nowIso - Timestamp used when the list changed
 * @param validator - Manifest validator functions
 * @returns The registry, the skipped folders and how many folders were examined
 */
export function buildPluginRegistry(
	projectRoot: string,
	previous: PluginRegistry | null,
	nowIso: string,
	validator: PluginValidator
): BuildPluginRegistryResult {
	const pluginsDir = path.join(projectRoot, CREWLY_PLUGIN_CONSTANTS.SOURCE_REL_DIR);
	const skillsDir = path.join(projectRoot, SKILLS_REL_DIR);
	const skillExists = (id: string): boolean => existsSync(path.join(skillsDir, id));
	const shippedSkillExists = (id: string): boolean =>
	  SHIPPED_SKILL_REL_DIRS.some((d) => existsSync(path.join(projectRoot, d, id)));

	const items: PluginRegistryItem[] = [];
	const skipped: SkippedPlugin[] = [];
	const names = existsSync(pluginsDir)
	  ? readdirSync(pluginsDir).filter((n) => statSync(path.join(pluginsDir, n)).isDirectory()).sort()
	  : [];

	for (const name of names) {
	  const { item, reason } = pluginItemOf(path.join(pluginsDir, name), name, `${CREWLY_PLUGIN_CONSTANTS.SOURCE_REL_DIR}/${name}`, { skillExists, shippedSkillExists }, validator);
	  if (!item) {
	    skipped.push({ dir: name, reason });
	    continue;
	  }
	  items.push(item);
	}

	const unchanged = previous !== null && JSON.stringify(previous.items) === JSON.stringify(items);
	const registry: PluginRegistry = {
	  schemaVersion: CREWLY_PLUGIN_CONSTANTS.REGISTRY_SCHEMA_VERSION,
	  lastUpdated: unchanged ? previous.lastUpdated : nowIso,
	  cdnBaseUrl: MARKETPLACE_CONSTANTS.PUBLIC_CDN_BASE,
	  source: 'github',
	  items,
	};
	return { registry, skipped, examined: items.length + skipped.length };
}

/**
 * Checks that the settings schema file exists and holds no secret-looking key.
 *
 * @param dir - Absolute plugin folder
 * @param m - Validated manifest
 * @param validator - Manifest validator functions
 * @returns A problem description, or null when fine (or no settings block)
 */
function checkSettingsSchema(dir: string, m: PluginManifest, validator: PluginValidator): string | null {
	if (!m.settings) return null;
	const file = path.join(dir, m.settings.schema);
	if (!existsSync(file)) return `settings.schema file "${m.settings.schema}" is missing`;
	try {
	  const bad = validator.findSecretLookingKeys(JSON.parse(readFileSync(file, 'utf-8')), 'schema');
	  if (bad.length > 0) return `settings schema has secret-looking key(s): ${bad.map((b) => b.where).join(', ')}`;
	} catch (err) {
	  return `settings schema is not valid JSON: ${(err as Error).message}`;
	}
	return null;
}
