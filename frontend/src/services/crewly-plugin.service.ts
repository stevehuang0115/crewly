/**
 * Crewly Plugin Service
 *
 * Frontend client for `/api/crewly-plugins`: the plugin library (list, detail,
 * install, update, uninstall, owner of changes), plus a plugin's settings and
 * prompts. The view types mirror backend/src/services/crewly-plugin/plugin-library.service.ts.
 *
 * @module services/crewly-plugin
 */

import axios from 'axios';

/** Base URL for plugin API requests */
const API_BASE = '/api/crewly-plugins';

/** One row of the plugin list. */
export interface PluginLibraryEntry {
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  category: string;
  license: string;
  official: boolean;
  hasUi: boolean;
  spendsMoney: boolean;
  includesSkills: string[];
  installed: boolean;
  installedVersion?: string;
  updateAvailable: boolean;
  /** Skills of this plugin the user already has from before. */
  adoptableSkills: string[];
  pluginAppId?: string;
  publishPending: boolean;
  publishError?: string;
}

/** Result of the list call. */
export interface PluginLibraryList {
  items: PluginLibraryEntry[];
  /** False when the registry could not be read: show an error, not "no plugins". */
  registryReachable: boolean;
}

/** One skill row on the plugin page. */
export interface PluginSkillView {
  id: string;
  required: boolean;
  state: 'installed' | 'adoptable' | 'not-installed';
  /** The user edited the skill; an update keeps their copy. */
  modified: boolean;
}

/** Who handles changes made in the plugin's page. */
export interface PluginOwnerView {
  ownerTeam?: string;
  ownerNotice?: string;
  nobodyHandlesChanges: boolean;
  ownerPending: boolean;
}

/** Permissions a plugin asks for (shape of manifest.permissions). */
export interface PluginPermissionsView {
  network?: string[];
  filesystem?: { read?: string[]; write?: string[] };
  secrets?: string[];
  spendsMoney?: boolean;
  system?: string[];
  ui?: { appData?: string[]; comments?: boolean };
}

/** The slice of plugin.json the page shows. */
export interface PluginManifestView {
  id: string;
  name: string;
  version: string;
  ui?: { entry: string; title: string; icon?: string; placement?: string[] };
}

/** One plugin's page. */
export interface PluginDetail extends PluginLibraryEntry {
  manifest: PluginManifestView | null;
  manifestError?: string;
  permissions?: PluginPermissionsView;
  requiresSkills: string[];
  requiresTools: Array<{ name: string }>;
  skills: PluginSkillView[];
  owner: PluginOwnerView;
  /** Address of the published board, once it exists. */
  openUrl?: string;
  /** Whether Crewly Cloud is connected right now. */
  signedIn: boolean;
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
  defaultTeam: string | null;
}

/** One setting in the schema. */
export interface PluginSettingProperty {
  type: 'string' | 'number' | 'boolean';
  description?: string;
  enum?: Array<string | number | boolean>;
  minimum?: number;
  maximum?: number;
}

/** A setting value. */
export type PluginSettingValue = string | number | boolean;

/** Settings of one plugin. */
export interface PluginSettingsView {
  values: Record<string, PluginSettingValue>;
  defaults: Record<string, PluginSettingValue>;
  schema?: { properties: Record<string, PluginSettingProperty> };
}

/** One prompt of a plugin. */
export interface PluginPromptStatus {
  name: string;
  source: 'override' | 'default' | 'none';
  overridden: boolean;
  defaultChangedSinceEdit: boolean;
  override?: string;
  defaultText?: string;
}

/** Result of install, update and uninstall. */
export interface PluginOperationResult {
  success: boolean;
  message: string;
}

/**
 * Pull the server's own message out of a failed request, so the page can show it.
 *
 * @param error - The thrown value
 * @returns A short readable message
 */
function failure(error: unknown): Error {
  const body = (error as { response?: { data?: { error?: string; message?: string } } })?.response?.data;
  const text = body?.error ?? body?.message ?? (error instanceof Error ? error.message : String(error));
  return new Error(text);
}

/**
 * Run a request and unwrap the `{success, data}` envelope.
 *
 * @param run - The request
 * @returns The data
 */
async function unwrap<T>(run: () => Promise<{ data: { data: T } }>): Promise<T> {
  try {
    return (await run()).data.data;
  } catch (error) {
    throw failure(error);
  }
}

/**
 * Run an install, update or uninstall request. A refused operation (HTTP 400) is a result, not a throw.
 *
 * @param run - The request
 * @returns What happened, in the server's words
 */
async function operation(run: () => Promise<unknown>): Promise<PluginOperationResult> {
  try {
    const res = (await run()) as { data: { success: boolean; message?: string } };
    return { success: res.data.success, message: res.data.message ?? '' };
  } catch (error) {
    const body = (error as { response?: { status?: number; data?: { success?: boolean; message?: string } } })?.response;
    if (body?.status === 400 && body.data) {
      return { success: false, message: body.data.message ?? 'The operation failed.' };
    }
    throw failure(error);
  }
}

/**
 * List the plugins in the library.
 *
 * @returns The rows and whether the registry was reachable
 */
export function fetchPlugins(): Promise<PluginLibraryList> {
  return unwrap(() => axios.get(API_BASE));
}

/**
 * Teams the owner of changes can be chosen from.
 *
 * @returns Teams and the preselected one
 */
export function fetchPluginTeams(): Promise<PluginTeamList> {
  return unwrap(() => axios.get(`${API_BASE}/teams`));
}

/**
 * One plugin's page data.
 *
 * @param id - Plugin id
 * @returns The detail
 */
export function fetchPluginDetail(id: string): Promise<PluginDetail> {
  return unwrap(() => axios.get(`${API_BASE}/${encodeURIComponent(id)}`));
}

/**
 * Install a plugin.
 *
 * @param id - Plugin id
 * @param ownerTeam - Team that handles changes made in the plugin's page
 * @returns The result
 */
export function installPlugin(id: string, ownerTeam?: string): Promise<PluginOperationResult> {
  return operation(() => axios.post(`${API_BASE}/${encodeURIComponent(id)}/install`, { ownerTeam }));
}

/**
 * Update an installed plugin.
 *
 * @param id - Plugin id
 * @returns The result
 */
export function updatePlugin(id: string): Promise<PluginOperationResult> {
  return operation(() => axios.post(`${API_BASE}/${encodeURIComponent(id)}/update`, {}));
}

/**
 * Remove a plugin. Its skills stay; settings stay unless `deleteData` is true.
 *
 * @param id - Plugin id
 * @param deleteData - Also delete settings and edited prompts
 * @returns The result
 */
export function uninstallPlugin(id: string, deleteData = false): Promise<PluginOperationResult> {
  return operation(() => axios.post(`${API_BASE}/${encodeURIComponent(id)}/uninstall`, { deleteData }));
}

/**
 * Change who handles changes made in the plugin's page.
 *
 * @param id - Plugin id
 * @param team - Team name
 * @returns The new owner view
 */
export function setPluginOwner(id: string, team: string): Promise<PluginOwnerView> {
  return unwrap(() => axios.put(`${API_BASE}/${encodeURIComponent(id)}/owner`, { team }));
}

/**
 * Read a plugin's settings.
 *
 * @param id - Plugin id
 * @returns Values, defaults and the schema
 */
export function fetchPluginSettings(id: string): Promise<PluginSettingsView> {
  return unwrap(() => axios.get(`${API_BASE}/${encodeURIComponent(id)}/settings`));
}

/**
 * Save a plugin's settings.
 *
 * @param id - Plugin id
 * @param values - New values
 * @returns The stored values
 */
export async function savePluginSettings(
  id: string,
  values: Record<string, PluginSettingValue>,
): Promise<Record<string, PluginSettingValue>> {
  const data = await unwrap<{ values: Record<string, PluginSettingValue> }>(() =>
    axios.put(`${API_BASE}/${encodeURIComponent(id)}/settings`, { values }),
  );
  return data.values;
}

/**
 * List a plugin's prompts.
 *
 * @param id - Plugin id
 * @returns Prompt statuses
 */
export function fetchPluginPrompts(id: string): Promise<PluginPromptStatus[]> {
  return unwrap(() => axios.get(`${API_BASE}/${encodeURIComponent(id)}/prompts`));
}

/**
 * Save the user's edit of a prompt.
 *
 * @param id - Plugin id
 * @param name - Prompt name
 * @param text - New text
 * @returns The prompt's status
 */
export function savePluginPrompt(id: string, name: string, text: string): Promise<PluginPromptStatus> {
  return unwrap(() =>
    axios.put(`${API_BASE}/${encodeURIComponent(id)}/prompts/${encodeURIComponent(name)}`, { text }),
  );
}

/**
 * Drop the user's edit of a prompt and go back to the shipped text.
 *
 * @param id - Plugin id
 * @param name - Prompt name
 * @returns The prompt's status
 */
export function resetPluginPrompt(id: string, name: string): Promise<PluginPromptStatus> {
  return unwrap(() => axios.delete(`${API_BASE}/${encodeURIComponent(id)}/prompts/${encodeURIComponent(name)}`));
}
