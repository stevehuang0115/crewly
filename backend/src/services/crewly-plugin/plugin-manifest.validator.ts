/**
 * Validates a `plugin.json` manifest (specs/2026-12-19-crewly-plugin.md, 1.3 and 6).
 *
 * Pure: it reads nothing from disk. Whether a referenced skill exists is
 * answered by the `skillExists` callback, so the repo generator, the installer
 * and tests can each supply their own lookup. Every failure names its field.
 *
 * @module services/crewly-plugin/plugin-manifest.validator
 */

import { brand } from '../../../../config/brand.js';
import { CREWLY_PLUGIN_CONSTANTS } from '../../constants.js';
import type {
  PluginManifest,
  PluginValidationError,
  PluginValidationResult,
} from './plugin-manifest.types.js';

/** Options for validatePluginManifest. */
export interface ValidatePluginOptions {
  /** Returns true when a marketplace skill (bundled in `skills[]`) with this id exists. */
  skillExists: (skillId: string) => boolean;
  /**
   * Returns true when Crewly ships a skill with this id anywhere (agent/<id>,
   * agent/core/<id> or agent/marketplace/<id>). Used for `requires.skills`.
   * Defaults to `skillExists` when omitted.
   */
  shippedSkillExists?: (skillId: string) => boolean;
  /**
   * Ids of the skill folders the plugin comes with (`skills/<id>/`), from
   * {@link bundledSkillFolders}. When given, every `bundled` skill must have a
   * folder and every folder must be listed as `bundled`. When omitted the
   * folders are not examined.
   */
  bundledSkillFolders?: readonly string[];
}

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const MIN_VERSION = /^\d+\.\d+\.\d+$/;

/** True for a non-null, non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for a non-empty string. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** True for an array holding only strings. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** True for a relative path that stays inside the plugin folder. */
function isSafeRelativePath(value: unknown): boolean {
  if (!isNonEmptyString(value)) return false;
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false;
  return !value.split(/[\\/]/).includes('..');
}

/**
 * Collects the names of keys at every depth of a JSON Schema's `properties`
 * (and of a defaults object) so a secret-looking key is found wherever it sits.
 */
function collectKeys(value: unknown, into: Array<{ key: string; where: string }>, where: string): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => collectKeys(v, into, `${where}[${i}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    into.push({ key, where: `${where}.${key}` });
    collectKeys(child, into, `${where}.${key}`);
  }
}

/**
 * Validates a parsed `plugin.json`.
 *
 * Rules: required string fields; ids and referenced skill ids match the id
 * pattern and exist; platforms and placements come from the closed lists; file
 * paths stay inside the plugin folder; permissions have the declared shape;
 * a settings key that looks like a secret (token, secret, password, apiKey) is
 * refused, because secrets are never stored in settings. A manifest with only
 * `skills` is valid.
 *
 * @param manifest - Parsed JSON (unknown shape)
 * @param options - Skill lookup
 * @returns `{ valid, errors }`; errors name the offending field
 *
 * @example
 * ```typescript
 * const result = validatePluginManifest(json, { skillExists: (id) => ids.has(id) });
 * if (!result.valid) throw new Error(result.errors.map((e) => e.message).join('; '));
 * ```
 */
export function validatePluginManifest(
  manifest: unknown,
  options: ValidatePluginOptions
): PluginValidationResult {
  const errors: PluginValidationError[] = [];
  const fail = (field: string, message: string): void => {
    errors.push({ field, message });
  };

  if (!isRecord(manifest)) {
    return { valid: false, errors: [{ field: '', message: 'manifest must be a JSON object' }] };
  }
  const m = manifest;

  if (m.schemaVersion !== CREWLY_PLUGIN_CONSTANTS.MANIFEST_SCHEMA_VERSION) {
    fail('schemaVersion', `schemaVersion must be ${CREWLY_PLUGIN_CONSTANTS.MANIFEST_SCHEMA_VERSION}`);
  }
  if (!isNonEmptyString(m.id) || !CREWLY_PLUGIN_CONSTANTS.ID_PATTERN.test(m.id)) {
    fail('id', 'id must be lowercase letters, digits and hyphens, starting with a letter or digit');
  }
  for (const field of ['name', 'description', 'author', 'license', 'category'] as const) {
    if (!isNonEmptyString(m[field])) fail(field, `${field} must be a non-empty string`);
  }
  if (typeof m.version !== 'string' || !SEMVER.test(m.version)) {
    fail('version', 'version must be a semantic version such as 1.0.0');
  }
  if (!isStringArray(m.tags)) {
    fail('tags', 'tags must be an array of strings');
  }

  if (!isRecord(m.crewly) || typeof m.crewly.minVersion !== 'string' || !MIN_VERSION.test(m.crewly.minVersion)) {
    fail('crewly.minVersion', 'crewly.minVersion must be a version such as 1.49.0');
  }

  const platforms = CREWLY_PLUGIN_CONSTANTS.PLATFORMS as readonly string[];
  if (!Array.isArray(m.platforms) || m.platforms.length === 0) {
    fail('platforms', 'platforms must be a non-empty array');
  } else {
    m.platforms.forEach((p, i) => {
      if (typeof p !== 'string' || !platforms.includes(p)) {
        fail(`platforms[${i}]`, `platform must be one of ${platforms.join(', ')}`);
      }
    });
  }

  validateSkills(m.skills, options, fail);
  validateRequires(m.requires, options, fail);
  validateUi(m.ui, fail);
  validateSettings(m.settings, fail);
  validatePermissions(m.permissions, fail);
  validateMigrates(m.migrates, fail);

  return { valid: errors.length === 0, errors };
}

/** Validates `skills[]`: shape, id pattern, existence and duplicates. */
function validateSkills(
  skills: unknown,
  options: ValidatePluginOptions,
  fail: (field: string, message: string) => void
): void {
  if (!Array.isArray(skills)) {
    fail('skills', 'skills must be an array');
    return;
  }
  const seen = new Set<string>();
  const bundledIds = new Set<string>();
  skills.forEach((s, i) => {
    const at = `skills[${i}]`;
    if (!isRecord(s)) {
      fail(at, 'skill reference must be an object');
      return;
    }
    if (s.path !== undefined) {
      fail(`${at}.path`, `a skill is named by id; one that comes with the plugin lives in ${CREWLY_PLUGIN_CONSTANTS.BUNDLED_SKILLS_DIR}/<id>/ and is marked bundled. Remove path`);
    }
    if (s.bundled !== undefined && typeof s.bundled !== 'boolean') {
      fail(`${at}.bundled`, 'bundled must be true or false');
    }
    const bundled = s.bundled === true;
    if (!isNonEmptyString(s.id) || !CREWLY_PLUGIN_CONSTANTS.ID_PATTERN.test(s.id)) {
      fail(`${at}.id`, 'skill id must be lowercase letters, digits and hyphens');
    } else if (seen.has(s.id)) {
      fail(`${at}.id`, `skill "${s.id}" is listed twice`);
    } else {
      seen.add(s.id);
      if (bundled) {
        bundledIds.add(s.id);
        if (options.skillExists(s.id)) {
          fail(`${at}.id`, `the skill library already has a skill "${s.id}"; name it without bundled, or give the plugin's own skill another id`);
        } else if (options.bundledSkillFolders && !options.bundledSkillFolders.includes(s.id)) {
          fail(`${at}.id`, `skill "${s.id}" is marked bundled but the plugin has no ${CREWLY_PLUGIN_CONSTANTS.BUNDLED_SKILLS_DIR}/${s.id}/ folder with a SKILL.md, skill.json or execute.sh`);
        }
      } else if (!options.skillExists(s.id)) {
        fail(`${at}.id`, `skill "${s.id}" does not exist in the marketplace skills`);
      }
    }
    if (typeof s.version !== 'string' || !SEMVER.test(s.version)) {
      fail(`${at}.version`, 'skill version must be a semantic version');
    }
    if (typeof s.required !== 'boolean') {
      fail(`${at}.required`, 'required must be true or false');
    }
  });
  for (const folder of options.bundledSkillFolders ?? []) {
    if (!bundledIds.has(folder)) {
      fail('skills', `the plugin has a ${CREWLY_PLUGIN_CONSTANTS.BUNDLED_SKILLS_DIR}/${folder}/ folder that skills does not list with bundled: true`);
    }
  }
}

/**
 * Finds the skills a plugin folder comes with: every `skills/<id>/` that holds
 * a `SKILL.md`, `skill.json` or `execute.sh` directly.
 *
 * @param files - Paths of the plugin's files, relative to the plugin folder, with `/`
 * @returns Skill ids, sorted
 *
 * @example
 * ```typescript
 * bundledSkillFolders(['plugin.json', 'skills/clip-notes/SKILL.md']); // ['clip-notes']
 * ```
 */
export function bundledSkillFolders(files: Iterable<string>): string[] {
  const ids = new Set<string>();
  const prefix = `${CREWLY_PLUGIN_CONSTANTS.BUNDLED_SKILLS_DIR}/`;
  for (const rel of files) {
    if (!rel.startsWith(prefix)) continue;
    const [id, name, ...rest] = rel.slice(prefix.length).split('/');
    if (id && name && rest.length === 0 && CREWLY_PLUGIN_CONSTANTS.BUNDLED_SKILL_MARKER_FILES.includes(name)) ids.add(id);
  }
  return [...ids].sort();
}

/** Validates `requires.skills` (must exist) and `requires.tools`. */
function validateRequires(
  requires: unknown,
  options: ValidatePluginOptions,
  fail: (field: string, message: string) => void
): void {
  if (requires === undefined) return;
  if (!isRecord(requires)) {
    fail('requires', 'requires must be an object');
    return;
  }
  if (requires.skills !== undefined) {
    if (!isStringArray(requires.skills)) {
      fail('requires.skills', 'requires.skills must be an array of skill ids');
    } else {
      requires.skills.forEach((id, i) => {
        if (!(options.shippedSkillExists ?? options.skillExists)(id)) {
          fail(`requires.skills[${i}]`, brand`skill "${id}" is not a skill Crewly ships`);
        }
      });
    }
  }
  if (requires.tools !== undefined) {
    if (!Array.isArray(requires.tools)) {
      fail('requires.tools', 'requires.tools must be an array');
    } else {
      requires.tools.forEach((t, i) => {
        if (!isRecord(t) || !isNonEmptyString(t.name) || !isNonEmptyString(t.check)) {
          fail(`requires.tools[${i}]`, 'each tool needs a name and a check command');
        }
      });
    }
  }
}

/** Validates the optional `ui` block. */
function validateUi(ui: unknown, fail: (field: string, message: string) => void): void {
  if (ui === undefined) return;
  if (!isRecord(ui)) {
    fail('ui', 'ui must be an object');
    return;
  }
  if (!isSafeRelativePath(ui.entry)) {
    fail('ui.entry', 'ui.entry must be a relative path inside the plugin folder');
  }
  if (!isNonEmptyString(ui.title)) fail('ui.title', 'ui.title must be a non-empty string');
  if (ui.icon !== undefined && typeof ui.icon !== 'string') fail('ui.icon', 'ui.icon must be a string');
  const placements = CREWLY_PLUGIN_CONSTANTS.UI_PLACEMENTS as readonly string[];
  if (!Array.isArray(ui.placement) || ui.placement.length === 0) {
    fail('ui.placement', 'ui.placement must be a non-empty array');
  } else {
    ui.placement.forEach((p, i) => {
      if (typeof p !== 'string' || !placements.includes(p)) {
        fail(`ui.placement[${i}]`, `placement must be one of ${placements.join(', ')}`);
      }
    });
  }
}

/** Validates the optional `settings` block, including the secret-key rule. */
function validateSettings(settings: unknown, fail: (field: string, message: string) => void): void {
  if (settings === undefined) return;
  if (!isRecord(settings)) {
    fail('settings', 'settings must be an object');
    return;
  }
  if (!isSafeRelativePath(settings.schema)) {
    fail('settings.schema', 'settings.schema must be a relative path inside the plugin folder');
  }
  if (!isRecord(settings.defaults)) {
    fail('settings.defaults', 'settings.defaults must be an object');
    return;
  }
  for (const { key, where } of findSecretLookingKeys(settings.defaults, 'settings.defaults')) {
    fail(where, `settings key "${key}" looks like a secret; secrets are never stored in settings, declare it under permissions.secrets`);
  }
}

/**
 * Finds object keys, at any depth, that look like a secret (token, secret,
 * password, apiKey). Used on the defaults here and on the settings schema file
 * by the registry generator.
 *
 * @param value - Parsed JSON (defaults object or settings schema)
 * @param where - Path prefix used in the returned locations
 * @returns Offending keys with their JSON paths
 */
export function findSecretLookingKeys(value: unknown, where: string): Array<{ key: string; where: string }> {
  const keys: Array<{ key: string; where: string }> = [];
  collectKeys(value, keys, where);
  return keys.filter(({ key }) => CREWLY_PLUGIN_CONSTANTS.SECRET_KEY_PATTERN.test(key));
}

/** Validates the optional `permissions` block shape. */
function validatePermissions(permissions: unknown, fail: (field: string, message: string) => void): void {
  if (permissions === undefined) return;
  if (!isRecord(permissions)) {
    fail('permissions', 'permissions must be an object');
    return;
  }
  for (const field of ['agentRoles', 'network', 'secrets', 'system'] as const) {
    if (permissions[field] !== undefined && !isStringArray(permissions[field])) {
      fail(`permissions.${field}`, `permissions.${field} must be an array of strings`);
    }
  }
  if (permissions.spendsMoney !== undefined && typeof permissions.spendsMoney !== 'boolean') {
    fail('permissions.spendsMoney', 'permissions.spendsMoney must be true or false');
  }
  if (permissions.browser !== undefined) {
    if (!isRecord(permissions.browser) || (permissions.browser.sites !== undefined && !isStringArray(permissions.browser.sites))) {
      fail('permissions.browser', 'permissions.browser must be { sites: string[] }');
    }
  }
  if (permissions.filesystem !== undefined) {
    const fs = permissions.filesystem;
    if (
      !isRecord(fs) ||
      (fs.read !== undefined && !isStringArray(fs.read)) ||
      (fs.write !== undefined && !isStringArray(fs.write))
    ) {
      fail('permissions.filesystem', 'permissions.filesystem must be { read?: string[]; write?: string[] }');
    }
  }
  if (permissions.ui !== undefined) {
    const ui = permissions.ui;
    if (
      !isRecord(ui) ||
      (ui.appData !== undefined && !isStringArray(ui.appData)) ||
      (ui.comments !== undefined && typeof ui.comments !== 'boolean')
    ) {
      fail('permissions.ui', 'permissions.ui must be { appData?: string[] (collection names); comments?: boolean }');
    }
  }
}

/** Validates the optional `migrates` block. */
function validateMigrates(migrates: unknown, fail: (field: string, message: string) => void): void {
  if (migrates === undefined) return;
  if (!isRecord(migrates) || !Array.isArray(migrates.fromSkills)) {
    fail('migrates', 'migrates must be { fromSkills: [{ id, minVersion }] }');
    return;
  }
  migrates.fromSkills.forEach((s, i) => {
    if (
      !isRecord(s) ||
      !isNonEmptyString(s.id) ||
      !CREWLY_PLUGIN_CONSTANTS.ID_PATTERN.test(s.id) ||
      typeof s.minVersion !== 'string' ||
      !SEMVER.test(s.minVersion)
    ) {
      fail(`migrates.fromSkills[${i}]`, 'each entry needs a skill id and a minVersion');
    }
  });
}

/**
 * Type guard: validates, then narrows to PluginManifest.
 *
 * @param manifest - Parsed JSON
 * @param options - Skill lookup
 * @returns true when the manifest is valid
 */
export function isPluginManifest(manifest: unknown, options: ValidatePluginOptions): manifest is PluginManifest {
  return validatePluginManifest(manifest, options).valid;
}

/**
 * Checks a plugin registry item's checksum (spec 4.6). T2's installer calls
 * this same function, so a registry entry without a real checksum is never installed.
 *
 * @param item - A registry item (or anything with an `assets.checksum`)
 * @returns A problem description, or null when the checksum is `sha256:<64 hex>`
 */
export function checkPluginChecksum(item: unknown): string | null {
  const assets = isRecord(item) ? item.assets : undefined;
  const checksum = isRecord(assets) ? assets.checksum : undefined;
  if (checksum === undefined || checksum === null || checksum === '') {
    return 'plugin registry item has no checksum';
  }
  if (typeof checksum !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(checksum)) {
    return 'plugin checksum must be sha256:<64 hex characters>';
  }
  return null;
}
