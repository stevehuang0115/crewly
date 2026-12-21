/**
 * Types for a Crewly Plugin: the `plugin.json` manifest and its registry entry
 * (specs/2026-12-19-crewly-plugin.md, sections 1.3 and 4.1).
 *
 * A plugin names library skills by id, may come with skills of its own
 * (`skills/<id>/`, marked `bundled`), and has optional settings, prompts and a
 * sidecar UI. A manifest with only `skills` is valid.
 *
 * @module services/crewly-plugin/plugin-manifest.types
 */

/** Platforms a plugin may declare. */
export type PluginPlatform = 'darwin' | 'linux' | 'win32';

/** Where a plugin sidecar page may be shown: the local dashboard, the Cloud portal. */
export type PluginUiPlacement = 'dashboard' | 'portal';

/** A skill a plugin installs and depends on. */
export interface PluginSkillRef {
  /** Skill id: a library skill (folder under config/skills/agent/marketplace), or the folder name under the plugin's `skills/` when `bundled`. */
  id: string;
  /** Skill version the plugin was tested with. */
  version: string;
  /** When false the plugin still works if the skill is not installed. */
  required: boolean;
  /**
   * True when the skill's files come with the plugin, in `skills/<id>/` of the
   * plugin folder, and are not in the skill library. Installed with the plugin
   * into the folder installed skills live in.
   */
  bundled?: boolean;
}

/** A tool that must exist on the machine, with a shell command that proves it. */
export interface PluginToolRequirement {
  name: string;
  check: string;
}

/** What the plugin needs before it can run. */
export interface PluginRequires {
  skills?: string[];
  tools?: PluginToolRequirement[];
}

/** Sidecar page declaration. */
export interface PluginUi {
  /** Entry file relative to the plugin folder, e.g. `ui/index.html`. */
  entry: string;
  title: string;
  icon?: string;
  placement: PluginUiPlacement[];
}

/** Settings declaration: a JSON Schema file and default values. */
export interface PluginSettings {
  /** Schema file relative to the plugin folder. */
  schema: string;
  defaults: Record<string, unknown>;
}

/** Permissions the plugin asks the owner to accept at install time. */
export interface PluginPermissions {
  agentRoles?: string[];
  browser?: { sites?: string[] };
  network?: string[];
  filesystem?: { read?: string[]; write?: string[] };
  /** Names of secrets the plugin reads. Values are never stored in settings. */
  secrets?: string[];
  spendsMoney?: boolean;
  system?: string[];
  ui?: { appData?: string[]; comments?: boolean };
}

/** Standalone skills this plugin takes over from already installed copies. */
export interface PluginMigration {
  fromSkills: Array<{ id: string; minVersion: string }>;
}

/** The `plugin.json` manifest. */
export interface PluginManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  version: string;
  author: string;
  license: string;
  category: string;
  tags: string[];
  crewly: { minVersion: string };
  platforms: PluginPlatform[];
  skills: PluginSkillRef[];
  requires?: PluginRequires;
  ui?: PluginUi;
  settings?: PluginSettings;
  permissions?: PluginPermissions;
  migrates?: PluginMigration;
}

/** Facts a registry reader can show without downloading the plugin. */
export interface PluginRegistryMetadata {
  platforms: PluginPlatform[];
  includesSkills: string[];
  hasUi: boolean;
  spendsMoney: boolean;
  /** Every file of the plugin folder (the CDN cannot list a folder); the installer fetches these. */
  files?: string[];
}

/** One entry of `config/plugins/registry.json` (spec 4.1). */
export interface PluginRegistryItem {
  id: string;
  type: 'plugin';
  name: string;
  description: string;
  author: string;
  version: string;
  category: string;
  tags: string[];
  license: string;
  /** Repo-relative plugin folder, e.g. `config/plugins/video-studio`. */
  source: string;
  /** `checksum` is the treeHash of the source folder, `sha256:<hex>`. */
  assets: { archive: string; checksum: string; sizeBytes: number };
  metadata: PluginRegistryMetadata;
}

/** The plugin registry file. Old clients never fetch it. */
export interface PluginRegistry {
  schemaVersion: number;
  lastUpdated: string;
  cdnBaseUrl: string;
  source: string;
  items: PluginRegistryItem[];
}

/** One validation failure: where it is and what is wrong. */
export interface PluginValidationError {
  /** JSON path of the offending field, e.g. `skills[0].id`. */
  field: string;
  message: string;
}

/** Result of validating a manifest. */
export interface PluginValidationResult {
  valid: boolean;
  errors: PluginValidationError[];
}
