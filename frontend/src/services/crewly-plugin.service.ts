/**
 * Crewly Plugin Service
 *
 * Frontend client for `/api/crewly-plugins`: the plugin library (list, detail,
 * install, update, uninstall, owner of changes), plus a plugin's settings and
 * prompts. The wire types mirror backend/src/services/crewly-plugin/plugin-api.types.ts;
 * the page types below are what the pages read, and `toLibraryEntry` / `toDetail` map one to the other.
 *
 * @module services/crewly-plugin
 */

import axios from 'axios';
import { humanizeId } from '../components/Marketplace/plugin-format';

/** How often a running install or uninstall is asked how it is going. */
const JOB_POLL_INTERVAL_MS = 1000;

/** How long to wait for a job before telling the person it is still running. */
const JOB_POLL_TIMEOUT_MS = 10 * 60 * 1000;

/** Where published plugin boards live. */
const APPS_ORIGIN = 'https://apps.crewlyai.com';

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
  /** Icon named in the plugin's manifest, when it has one. */
  icon?: string;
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
  /** Why the registry could not be read, in the server's words. */
  registryError?: string;
}

/** One skill row on the plugin page. */
export interface PluginSkillView {
  id: string;
  /** The skill's own name; falls back to a readable form of the id. */
  name: string;
  description?: string;
  required: boolean;
  state: 'brought' | 'edited' | 'adoptable' | 'not-installed';
  /** The user edited the skill; an update keeps their copy. */
  modified: boolean;
}

/** Who handles changes made in the plugin's page. */
export interface PluginOwnerView {
  ownerTeam?: string;
  ownerNotice?: string;
  nobodyHandlesChanges: boolean;
  ownerPending: boolean;
  /** False until the board exists (signed out, offline or first publish pending); the owner cannot be changed before. */
  boardReady: boolean;
}

/** Permissions a plugin asks for (shape of manifest.permissions). */
export interface PluginPermissionsView {
  agentRoles?: string[];
  browser?: { sites?: string[] };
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
  /** Team that offered an own plugin; preselected in the install dialog. */
  offeredByTeam?: string;
  manifest: PluginManifestView | null;
  manifestError?: string;
  permissions?: PluginPermissionsView;
  /** True when Crewly could not read the permissions: show "unknown", not "none". */
  permissionsUnknown: boolean;
  /** True when Crewly could not check what the plugin needs: show "unknown", not "none". */
  requirementsUnknown: boolean;
  /** What the new version adds; null when Crewly could not compare (never offer a one-tap update then). */
  permissionsAdded: string[] | null;
  requiresSkills: Array<{ id: string; name: string; description?: string }>;
  requiresTools: Array<{ name: string; status: 'ok' | 'missing' | 'unchecked' }>;
  skills: PluginSkillView[];
  owner: PluginOwnerView;
  /** Address of the published board, once it exists. */
  openUrl?: string;
  /** Whether Crewly Cloud is connected right now. */
  signedIn: boolean;
  updateBlockedReason?: string;
}

/** Wire shape of one plugin (see plugin-api.types.ts). */
export interface PluginWireView {
  offeredByTeam?: string | null;
  id: string;
  name: string;
  description: string;
  author: string;
  category: string;
  latestVersion: string;
  installedVersion: string | null;
  updateAvailable: boolean;
  updateBlockedReason: string | null;
  permissions: PluginPermissionsView | null;
  permissionsAdded: string[] | null;
  requirements: Array<{ name: string; status: 'ok' | 'missing' | 'unchecked' }> | null;
  icon?: string | null;
  requiresSkills?: Array<{ id: string; name: string | null; description: string | null }>;
  skills: Array<{ id: string; name?: string | null; description?: string | null; required: boolean; version: string; state: 'not_installed' | 'yours_already' | 'brought_by_plugin' | 'edited_by_you' }>;
  sidecar: {
    appId: string | null;
    title: string | null;
    publishPending: boolean;
    publishError: string | null;
    ownerTeam: string | null;
    ownerNotice: string | null;
    nobodyHandlesChanges: boolean;
  } | null;
  inRegistry: boolean;
  /** Added by the API after the first release; older servers do not send them. */
  license?: string | null;
  official?: boolean;
  openUrl?: string | null;
  manifestError?: string | null;
}

/** Wire shape of the list call. */
export interface PluginWireList {
  plugins: PluginWireView[];
  signedIn: boolean;
  registryError: string | null;
}

/** Wire shape of an install or uninstall job. */
export interface PluginWireJob {
  jobId: string;
  pluginId: string;
  kind: 'install' | 'uninstall';
  state: 'running' | 'done' | 'failed';
  result: { success: boolean; message?: string; skipped?: boolean } | null;
  error: string | null;
}

/** A team the owner can pick. */
export interface PluginTeamChoice {
  id: string;
  /** The team's name, such as "Product". */
  name: string;
  /** The team leader's name, such as "Sam"; people pick by who handles the change. */
  leaderName?: string;
}

/** Teams plus the team the dialog preselects. */
export interface PluginTeamList {
  teams: PluginTeamChoice[];
  defaultTeam: string | null;
}

/** One setting in the schema. */
export interface PluginSettingProperty {
  type: 'string' | 'number' | 'boolean';
  /** Friendly label when the schema has one (JSON-schema title) */
  title?: string;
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
  const text = body?.message ?? body?.error ?? (error instanceof Error ? error.message : String(error));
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
 * Map the wire view of a plugin to the row the list shows.
 *
 * @param p - Wire view
 * @returns List row
 */
export function toLibraryEntry(p: PluginWireView): PluginLibraryEntry {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    author: p.author,
    version: p.latestVersion,
    category: p.category,
    license: p.license ?? 'free',
    official: p.official ?? p.inRegistry,
    hasUi: p.sidecar !== null,
    spendsMoney: Boolean(p.permissions?.spendsMoney),
    includesSkills: p.skills.map((s) => s.id),
    ...(p.icon ? { icon: p.icon } : {}),
    installed: p.installedVersion !== null,
    ...(p.installedVersion !== null ? { installedVersion: p.installedVersion } : {}),
    updateAvailable: p.updateAvailable,
    adoptableSkills: p.skills.filter((s) => s.state === 'yours_already').map((s) => s.id),
    ...(p.sidecar?.appId ? { pluginAppId: p.sidecar.appId } : {}),
    publishPending: Boolean(p.sidecar?.publishPending),
    ...(p.sidecar?.publishError ? { publishError: p.sidecar.publishError } : {}),
  };
}

/**
 * Map the wire view of one plugin to the detail page's data.
 *
 * @param p - Wire view
 * @param signedIn - Whether Crewly Cloud is connected
 * @returns Detail
 */
export function toDetail(p: PluginWireView, signedIn: boolean): PluginDetail {
  const sidecar = p.sidecar;
  return {
    ...toLibraryEntry(p),
    manifest: { id: p.id, name: p.name, version: p.latestVersion, ...(sidecar ? { ui: { entry: '', title: sidecar.title ?? p.name, ...(p.icon ? { icon: p.icon } : {}) } } : {}) },
    ...(p.permissions ? { permissions: p.permissions } : {}),
    permissionsUnknown: p.permissions === null,
    requirementsUnknown: p.requirements === null,
    permissionsAdded: p.permissionsAdded,
    ...(p.offeredByTeam ? { offeredByTeam: p.offeredByTeam } : {}),
    requiresSkills: (p.requiresSkills ?? []).map((r) => ({ id: r.id, name: r.name ?? humanizeId(r.id), ...(r.description ? { description: r.description } : {}) })),
    requiresTools: (p.requirements ?? []).map((r) => ({ name: r.name, status: r.status })),
    skills: p.skills.map((s) => ({
      id: s.id,
      name: s.name ?? humanizeId(s.id),
      ...(s.description ? { description: s.description } : {}),
      required: s.required,
      state: s.state === 'not_installed' ? 'not-installed' : s.state === 'yours_already' ? 'adoptable' : s.state === 'edited_by_you' ? 'edited' : 'brought',
      modified: s.state === 'edited_by_you',
    })),
    owner: {
      ...(sidecar?.ownerTeam ? { ownerTeam: sidecar.ownerTeam } : {}),
      ...(sidecar?.ownerNotice ? { ownerNotice: sidecar.ownerNotice } : {}),
      nobodyHandlesChanges: Boolean(sidecar?.nobodyHandlesChanges),
      ownerPending: false,
      boardReady: Boolean(sidecar?.appId),
    },
    ...(p.openUrl ? { openUrl: p.openUrl } : sidecar?.appId ? { openUrl: `${APPS_ORIGIN}/${sidecar.appId}` } : {}),
    ...(p.manifestError ? { manifestError: p.manifestError } : {}),
    signedIn,
    ...(p.updateBlockedReason ? { updateBlockedReason: p.updateBlockedReason } : {}),
  };
}

/**
 * Turn a finished job into what the dialogs show. A skipped update is not a success.
 *
 * @param job - Finished job
 * @returns Result
 */
function jobResult(job: PluginWireJob): PluginOperationResult {
  if (job.state === 'failed') return { success: false, message: job.error ?? 'The operation failed.' };
  const r = job.result;
  return { success: job.state === 'done' && r?.success !== false && !r?.skipped, message: r?.message ?? '' };
}

/**
 * Start a job and wait for it. The server answers at once with a job id (downloads can be slow).
 *
 * @param start - The request that starts the job
 * @returns What happened, in the server's words
 */
async function runJob(start: () => Promise<{ data: { data: PluginWireJob } }>): Promise<PluginOperationResult> {
  let job: PluginWireJob;
  try {
    job = (await start()).data.data;
  } catch (error) {
    const body = (error as { response?: { status?: number; data?: { message?: string } } })?.response;
    if (body?.status === 409 && body.data?.message) return { success: false, message: body.data.message };
    throw failure(error);
  }
  const deadline = Date.now() + JOB_POLL_TIMEOUT_MS;
  while (job.state === 'running') {
    if (Date.now() > deadline) return { success: false, message: 'This is taking longer than expected. It is still running; reload the page in a minute.' };
    await new Promise((resolve) => setTimeout(resolve, JOB_POLL_INTERVAL_MS));
    try {
      job = await unwrap<PluginWireJob>(() => axios.get(`${API_BASE}/jobs/${encodeURIComponent(job.jobId)}`));
    } catch {
      // One failed poll does not mean the job failed; keep asking until the deadline.
    }
  }
  return jobResult(job);
}

/**
 * List the plugins in the library.
 *
 * @returns The rows and whether the registry was reachable
 */
export async function fetchPlugins(): Promise<PluginLibraryList> {
  const list = await unwrap<PluginWireList>(() => axios.get(API_BASE));
  return {
    items: list.plugins.map(toLibraryEntry),
    registryReachable: list.registryError === null,
    ...(list.registryError ? { registryError: list.registryError } : {}),
  };
}

/**
 * Teams the owner of changes can be chosen from (the dashboard's team list).
 *
 * @returns Teams, with the first one preselected
 */
export async function fetchPluginTeams(): Promise<PluginTeamList> {
  const raw = await unwrap<Array<{ id?: string; name?: string; leaderIds?: string[]; leaderId?: string; members?: Array<{ id?: string; name?: string }> }>>(() => axios.get('/api/teams'));
  const teams: PluginTeamChoice[] = raw
    .filter((t) => t.id || t.name)
    .map((t) => {
      const leaderId = t.leaderIds?.[0] ?? t.leaderId;
      const leader = leaderId ? (t.members ?? []).find((m) => m.id === leaderId) : undefined;
      return {
        id: (t.id ?? t.name) as string,
        name: (t.name ?? t.id) as string,
        ...(leader?.name ? { leaderName: leader.name } : {}),
      };
    });
  const withLead = teams.find((t) => t.leaderName);
  return { teams, defaultTeam: (withLead ?? teams[0])?.id ?? null };
}

/**
 * One plugin's page data.
 *
 * @param id - Plugin id
 * @returns The detail
 */
export async function fetchPluginDetail(id: string): Promise<PluginDetail> {
  const res = await unwrap<{ plugin: PluginWireView; signedIn: boolean }>(() => axios.get(`${API_BASE}/${encodeURIComponent(id)}`));
  return toDetail(res.plugin, res.signedIn);
}

/**
 * Install a plugin, or update it to `version`. The version must be the one the dialog showed.
 *
 * @param id - Plugin id
 * @param version - Version shown to the person
 * @param ownerTeam - Team that handles changes made in the plugin's page
 * @returns The result
 */
export function installPlugin(id: string, version: string, ownerTeam?: string): Promise<PluginOperationResult> {
  return runJob(() => axios.post(`${API_BASE}/${encodeURIComponent(id)}/install`, { version, ...(ownerTeam ? { ownerTeam } : {}) }));
}

/**
 * Update an installed plugin: the same call as install, with the new version.
 *
 * @param id - Plugin id
 * @param version - Version shown to the person
 * @returns The result
 */
export function updatePlugin(id: string, version: string): Promise<PluginOperationResult> {
  return installPlugin(id, version);
}

/**
 * Remove a plugin. Settings stay unless `deleteData` is true.
 *
 * @param id - Plugin id
 * @param deleteData - Also delete settings and edited prompts
 * @returns The result
 */
export function uninstallPlugin(id: string, deleteData = false): Promise<PluginOperationResult> {
  return runJob(() => axios.post(`${API_BASE}/${encodeURIComponent(id)}/uninstall`, { deleteData }));
}

/**
 * Change who handles changes made in the plugin's page.
 *
 * @param id - Plugin id
 * @param team - Team name
 * @returns The new owner view
 */
export async function setPluginOwner(id: string, team: string): Promise<PluginOwnerView> {
  const plugin = await unwrap<PluginWireView>(() => axios.put(`${API_BASE}/${encodeURIComponent(id)}/owner`, { ownerTeam: team }));
  return toDetail(plugin, true).owner;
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
