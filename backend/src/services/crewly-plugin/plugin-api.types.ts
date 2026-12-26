/**
 * Response and request types of the plugin API (`/api/crewly-plugins`).
 *
 * The local dashboard pages and the Cloud portal (through the mobile relay)
 * both read these shapes, so a change here is a change for both.
 *
 * @module services/crewly-plugin/plugin-api.types
 */

import type { PluginInstallResult } from './plugin-installer.service.js';
import type { PluginPermissions } from './plugin-manifest.types.js';

/** State of one skill a plugin brings, on this machine. */
export const PLUGIN_SKILL_STATES = ['not_installed', 'yours_already', 'brought_by_plugin', 'edited_by_you'] as const;

/** One of {@link PLUGIN_SKILL_STATES}. */
export type PluginSkillState = (typeof PLUGIN_SKILL_STATES)[number];

/** How a requirement check ended: `unchecked` means Crewly did not run it (unsafe command or unknown manifest). */
export type PluginRequirementStatus = 'ok' | 'missing' | 'unchecked';

/** A tool the plugin needs, with the result of its check. */
export interface PluginRequirementView {
  name: string;
  status: PluginRequirementStatus;
}

/** A skill of the plugin and what it is on this machine. */
export interface PluginSkillView {
  id: string;
  required: boolean;
  /** Version the plugin was tested with. */
  version: string;
  state: PluginSkillState;
  /** Display name from the skill's own entry; null when none is known (callers then make one from the id). */
  name: string | null;
  /** One-line description from the skill's own entry; null when none is known. */
  description: string | null;
}

/** A skill the plugin needs but does not bring (`requires.skills`), with its display name. */
export interface PluginRequiredSkillView {
  id: string;
  name: string | null;
  description: string | null;
}

/** The plugin's board (a Crewly App) as the owner needs to see it. */
export interface PluginSidecarView {
  /** Null until the app is published. */
  appId: string | null;
  title: string | null;
  /** True while the board still waits to be published (offline, signed out). */
  publishPending: boolean;
  publishError: string | null;
  ownerTeam: string | null;
  ownerNotice: string | null;
  nobodyHandlesChanges: boolean;
}

/** One plugin: the registry entry merged with this machine's state. */
export interface PluginView {
  id: string;
  name: string;
  description: string;
  author: string;
  category: string;
  /** Latest version in the registry; the installed version when the registry has no entry. */
  latestVersion: string;
  /** Null when the plugin is not installed. */
  installedVersion: string | null;
  /** True when the registry has a newer version than the installed one. */
  updateAvailable: boolean;
  /** Why the last automatic update was held back, if it was. */
  updateBlockedReason: string | null;
  /** Permissions of the latest version; null when its manifest could not be read. */
  permissions: PluginPermissions | null;
  /**
   * Permissions the latest version asks for that the installed one does not.
   * `[]` when the plugin is not installed, has no update, or both manifests were compared and nothing grew.
   * `null` when an update exists but either manifest could not be read: unknown, never "no new permissions".
   */
  permissionsAdded: string[] | null;
  /** Null when the latest manifest could not be read. */
  requirements: PluginRequirementView[] | null;
  skills: PluginSkillView[];
  /** Skills the plugin needs but does not bring (for example Chrome control). Empty when none or when the manifest is unknown. */
  requiresSkills: PluginRequiredSkillView[];
  /** Icon from the plugin manifest (`ui.icon`); null when none. */
  icon: string | null;
  /** Null when the plugin has no board. */
  sidecar: PluginSidecarView | null;
  /** True when the registry lists this plugin (false for an installed plugin the registry dropped). */
  inRegistry: boolean;
  /** Licence from the registry entry or manifest; null when neither is known. */
  license: string | null;
  /** True for plugins listed in Crewly's own registry (the only kind in the first release). */
  official: boolean;
  /** Made by the owner's own agents and kept on this machine (`own-plugins.service`). */
  own: boolean;
  /** Team that offered an own plugin; its page goes to that team unless the owner picks another. */
  offeredByTeam: string | null;
  /** Address of the published board, once it exists; null before. */
  openUrl: string | null;
  /** Why the manifest could not be read (shown next to "unknown"); null when it was read. */
  manifestError: string | null;
}

/** Body of `GET /api/crewly-plugins`. */
export interface PluginListResponse {
  plugins: PluginView[];
  /** Whether this machine is signed in to Crewly Cloud (the board needs it). */
  signedIn: boolean;
  /** Set when the registry could not be read: `plugins` then holds only what is installed. */
  registryError: string | null;
}

/** Body of `POST /api/crewly-plugins/:id/install`. */
export interface PluginInstallRequest {
  /** The version the dialog showed; refused when the registry has moved on. */
  version: string;
  /** Team that receives the board's changes (id or name). */
  ownerTeam?: string;
}

/** Body of `POST /api/crewly-plugins/:id/uninstall`. */
export interface PluginUninstallRequest {
  /** Also delete the plugin's settings and prompt edits. Default false. */
  deleteData?: boolean;
}

/** Body of `PUT /api/crewly-plugins/:id/owner`. */
export interface PluginOwnerRequest {
  ownerTeam: string;
}

/** Life of a background job. */
export type PluginJobState = 'running' | 'done' | 'failed';

/** Body of `GET /api/crewly-plugins/jobs/:jobId`. */
export interface PluginJobView {
  jobId: string;
  pluginId: string;
  kind: 'install' | 'uninstall';
  state: PluginJobState;
  startedAt: string;
  finishedAt: string | null;
  /** Full installer result once finished; a skipped update or a pending board is read from here. */
  result: PluginInstallResult | null;
  /** Set when `state` is `failed`. */
  error: string | null;
}
