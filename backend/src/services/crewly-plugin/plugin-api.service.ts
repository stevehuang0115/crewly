/**
 * The plugin API behind `/api/crewly-plugins`: lists plugins merged with this
 * machine's state, runs install and uninstall as background jobs, and sets who
 * handles a plugin board's changes.
 *
 * It reuses `installPlugin`, `uninstallPlugin` and the sidecar helpers; every
 * write that depends on a record re-reads it inside `withPluginLock`.
 *
 * @module services/crewly-plugin/plugin-api.service
 */

import { brand, brandText } from '../../../../config/brand.js';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import path from 'path';
import { existsSync } from 'fs';
import { isOwnSource, makerTeamOf, readOwnFile, withOwnPlugins } from './own-plugins.service.js';
import { treeHash } from '../../../../config/plugins/tree-hash.js';
import { CREWLY_APPS_CONSTANTS, MARKETPLACE_CONSTANTS } from '../../constants.js';
import type { InstalledItemRecord, InstalledItemsManifest, MarketplaceOperationResult } from '../../types/marketplace.types.js';
import type {
  PluginJobView,
  PluginListResponse,
  PluginRequiredSkillView,
  PluginRequirementView,
  PluginSidecarView,
  PluginSkillState,
  PluginSkillView,
  PluginView,
} from './plugin-api.types.js';
import {
  compareVersions,
  type InstallPluginOptions,
  type PluginInstallResult,
  type UninstallPluginOptions,
} from './plugin-installer.service.js';
import type { PluginManifest, PluginRegistryItem } from './plugin-manifest.types.js';
import { getPluginSkillsDir } from './plugin-installer.service.js';
import { permissionGrowth } from './plugin-permissions.js';
import type { PluginRegistryResult } from './plugin-registry.service.js';
import { getDefaultSidecarDeps } from './plugin-sidecar.wiring.js';
import {
  applySidecarOwner,
  resolveSidecarOwner,
  saveSidecarFields,
  withPluginLock,
  type SidecarDeps,
} from './plugin-sidecar.service.js';

/** How many finished jobs are kept for polling. */
export const PLUGIN_JOBS_KEPT = 50;
/** Longest a requirement check may run. */
export const PLUGIN_TOOL_CHECK_TIMEOUT_MS = 5000;
/** Check commands Crewly runs itself: `command -v <name>` or `<name> --version` / `-version` (no shell). */
const SAFE_CHECK = /^(?:command -v ([A-Za-z0-9_.+-]+)|([A-Za-z0-9_.+-]+) (--version|-version))$/;

/** Error the routes turn into an HTTP status. */
export class PluginApiError extends Error {
  /**
   * @param code - Machine-readable code
   * @param status - HTTP status
   * @param message - Text the user can read
   */
  constructor(public readonly code: string, public readonly status: number, message: string) {
    super(message);
    this.name = 'PluginApiError';
  }
}

/** Everything the service touches outside itself. */
export interface PluginApiDeps {
  fetchRegistry(): Promise<PluginRegistryResult>;
  /** Reads a repo-relative file from the registry source. */
  fetchFile(repoRelPath: string): Promise<Buffer>;
  loadManifest(): Promise<InstalledItemsManifest>;
  saveManifest(manifest: InstalledItemsManifest): Promise<void>;
  /** Reads `plugin.json` of an installed plugin; null when it cannot be read. */
  readInstalledManifest(installPath: string): Promise<PluginManifest | null>;
  isSignedIn(): boolean;
  /** Current content hash of an installed skill folder; null when it cannot be read. Optional: without it edits are not detected live. */
  skillContentHash?(skillId: string): string | null;
  /** Display name and description of a skill by id, from its own entry; null when unknown. Optional: names then fall back to null. */
  skillInfo?(skillId: string): Promise<{ name: string; description: string } | null>;
  /** True when a skill folder of this id exists without an install record (the owner's own copy). Optional: without it such a skill reads as not installed. */
  skillFolderExists?(skillId: string): boolean;
  /** Runs a requirement check: true found, false missing, null not run (unsafe command). */
  runToolCheck(command: string): Promise<boolean | null>;
  install(item: PluginRegistryItem, options: InstallPluginOptions): Promise<PluginInstallResult>;
  uninstall(id: string, options: UninstallPluginOptions): Promise<MarketplaceOperationResult>;
  sidecarDeps(): SidecarDeps;
  /** The team that made an own plugin (see own-plugins.service), when one is recorded. */
  makerTeam?(id: string): string | undefined;
  /** Tell a team something (through its lead). Absent in tests that do not care. */
  tellTeam?(team: string, text: string): Promise<boolean>;
  now?(): number;
  idFactory?(): string;
}

/** Internal job record. */
interface JobRecord extends PluginJobView {
  finishedAtMs: number | null;
}

/**
 * Default requirement check: runs only `command -v <name>` and `<name> --version` / `-version`, without a shell.
 * Any other command is not run (returns null) because it comes from a downloaded manifest.
 *
 * @param command - The manifest's `check` string
 * @returns true found, false missing, null not run
 */
export function defaultRunToolCheck(command: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean | null> {
  const m = SAFE_CHECK.exec(command.trim());
  if (!m) return Promise.resolve(null);
  const [file, args] = m[1]
    ? ['/bin/sh', ['-c', 'command -v "$1"', 'sh', m[1]]]
    : [m[2], m[3] ? [m[3]] : []];
  return new Promise((resolve) => {
    execFile(file as string, args as string[], { timeout: PLUGIN_TOOL_CHECK_TIMEOUT_MS, env }, (error) => resolve(!error));
  });
}

/**
 * True when a new version of a plugin asks for nothing the installed one was
 * not already given: no new skill, role, site, host, path, secret or system
 * access, no spending, no new takeover of other skills. The screen's own data
 * collections may change: they live inside the plugin's own screen.
 *
 * @param old - The installed manifest
 * @param next - The offered manifest
 * @returns Whether the update can go in without asking the owner again
 */
export function asksNothingMore(old: PluginManifest, next: PluginManifest): boolean {
  const within = (a: string[] | undefined, b: string[] | undefined) => (a ?? []).every((x) => (b ?? []).includes(x));
  const o = old.permissions ?? {};
  const n = next.permissions ?? {};
  return within(next.skills?.map((k) => k.id), old.skills?.map((k) => k.id))
    && ((o.agentRoles ?? []).includes('*') || within(n.agentRoles, o.agentRoles))
    && within(n.browser?.sites, o.browser?.sites)
    && within(n.network, o.network)
    && within(n.filesystem?.read, o.filesystem?.read)
    && within(n.filesystem?.write, o.filesystem?.write)
    && within(n.secrets, o.secrets)
    && within(n.system, o.system)
    && (!n.spendsMoney || o.spendsMoney === true)
    && JSON.stringify(next.migrates ?? null) === JSON.stringify(old.migrates ?? null);
}

/** Plugin API logic; one instance per process. */
export class PluginApiService {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly manifestCache = new Map<string, PluginManifest>();

  /** @param deps - Injected side effects */
  constructor(private readonly deps: PluginApiDeps) {}

  /**
   * Lists plugins: the registry merged with what is installed here.
   *
   * @returns The plugins, sign-in state and `registryError` when the registry could not be read
   */
  async list(): Promise<PluginListResponse> {
    const [registry, installed] = await Promise.all([this.deps.fetchRegistry(), this.deps.loadManifest()]);
    const byId = new Map(registry.items.map((i) => [i.id, i]));
    const ids = [...new Set([...registry.items.map((i) => i.id), ...installed.items.filter((r) => r.type === 'plugin').map((r) => r.id)])];
    const plugins = await Promise.all(ids.map((id) => this.buildViewSafe(id, byId.get(id), installed)));
    return { plugins, signedIn: this.deps.isSignedIn(), registryError: registry.error };
  }

  /**
   * One plugin, same shape as in `list`.
   *
   * @param id - Plugin id
   * @returns The view
   * @throws PluginApiError 404 when the registry and this machine both do not know the id
   */
  async get(id: string): Promise<{ plugin: PluginView; signedIn: boolean; registryError: string | null }> {
    const [registry, installed] = await Promise.all([this.deps.fetchRegistry(), this.deps.loadManifest()]);
    const item = registry.items.find((i) => i.id === id);
    const record = installed.items.find((r) => r.id === id && r.type === 'plugin');
    if (!item && !record) throw new PluginApiError('not_found', 404, `Plugin ${id} is not in the registry and not installed.`);
    return { plugin: await this.buildView(id, item, installed), signedIn: this.deps.isSignedIn(), registryError: registry.error };
  }

  /**
   * Starts an install or update as a background job.
   *
   * @param id - Plugin id
   * @param body - The version the dialog showed and the optional owner team
   * @returns The job (running)
   * @throws PluginApiError 404 unknown id, 400 missing version, 409 the registry moved on or a job is running
   */
  async startInstall(id: string, body: { version?: unknown; ownerTeam?: unknown }): Promise<PluginJobView> {
    const registry = await this.deps.fetchRegistry();
    const item = registry.items.find((i) => i.id === id);
    if (!item) {
      throw new PluginApiError('not_found', 404, registry.error ? `${registry.error} Plugin ${id} cannot be installed now.` : `Plugin ${id} is not in the registry.`);
    }
    if (typeof body.version !== 'string' || body.version === '') throw new PluginApiError('version_required', 400, 'version is required: send the version the dialog showed.');
    if (body.version !== item.version) {
      throw new PluginApiError('version_moved', 409, `The registry now has version ${item.version}, not ${body.version}. Reload the page and review it first.`);
    }
    if (body.ownerTeam !== undefined && typeof body.ownerTeam !== 'string') throw new PluginApiError('bad_owner', 400, 'ownerTeam must be a team id or name.');
    const picked = body.ownerTeam as string | undefined;
    // Nobody picked a team and none is recorded yet: what the owner changes goes to the team that made the plugin.
    const had = (await this.deps.loadManifest()).items.find((r) => r.id === id && r.type === 'plugin')?.ownerTeam;
    const ownerTeam = picked || (had ? undefined : this.deps.makerTeam?.(id));
    return this.startJob(id, 'install', async () => {
      const result = await this.deps.install(item, ownerTeam ? { ownerTeam } : {});
      if (picked) await this.markOwnerChosen(id);
      if (result.success && !(result as PluginInstallResult).skipped) await this.tellOwnerTeam(id, item, !!had).catch(() => undefined);
      return result;
    });
  }

  /**
   * Starts an uninstall as a background job.
   *
   * @param id - Plugin id
   * @param body - `deleteData` (default false)
   * @returns The job (running)
   * @throws PluginApiError 404 when the plugin is not installed, 409 when a job is running
   */
  async startUninstall(id: string, body: { deleteData?: unknown }): Promise<PluginJobView> {
    if (body.deleteData !== undefined && typeof body.deleteData !== 'boolean') throw new PluginApiError('bad_request', 400, 'deleteData must be true or false.');
    const installed = await this.deps.loadManifest();
    if (!installed.items.some((r) => r.id === id && r.type === 'plugin')) throw new PluginApiError('not_found', 404, `Plugin ${id} is not installed.`);
    return this.startJob(id, 'uninstall', () => this.deps.uninstall(id, { deleteData: body.deleteData === true }));
  }

  /**
   * Reads a job.
   *
   * @param jobId - Id from the start call
   * @returns The job view
   * @throws PluginApiError 404 for an unknown job
   */
  getJob(jobId: string): PluginJobView {
    const job = this.jobs.get(jobId);
    if (!job) throw new PluginApiError('job_not_found', 404, brand`Job ${jobId} was not found (jobs are kept in memory and cleared when Crewly restarts).`);
    return this.publicJob(job);
  }

  /**
   * Sets which team handles a plugin board's changes.
   *
   * @param id - Plugin id
   * @param body - `ownerTeam`
   * @returns The updated plugin view
   * @throws PluginApiError 400 bad body, 404 not installed, 409 no board published yet
   */
  async setOwner(id: string, body: { ownerTeam?: unknown }): Promise<PluginView> {
    if (typeof body.ownerTeam !== 'string' || body.ownerTeam.trim() === '') throw new PluginApiError('bad_request', 400, 'ownerTeam is required.');
    const team = body.ownerTeam.trim();
    await withPluginLock(id, async () => {
      // Read inside the lock: an install or sync may have changed the record since the request arrived.
      const manifest = await this.deps.loadManifest();
      const record = manifest.items.find((r) => r.id === id && r.type === 'plugin');
      if (!record) throw new PluginApiError('not_found', 404, `Plugin ${id} is not installed.`);
      if (!record.pluginAppId) throw new PluginApiError('no_board', 409, 'This plugin has no published board yet, so there is nothing to hand over.');
      const owner = await resolveSidecarOwner(this.deps.sidecarDeps(), record.pluginAppId, team);
      applySidecarOwner(record, owner);
      record.ownerChosen = true;
      const saved = await saveSidecarFields({ loadManifest: this.deps.loadManifest, saveManifest: this.deps.saveManifest }, record);
      if (!saved) throw new PluginApiError('not_found', 404, `Plugin ${id} was removed while the owner was being set.`);
    });
    return (await this.get(id)).plugin;
  }

  /**
   * Hands an installed own plugin's screen to the team that made it, unless
   * the owner picked a team themselves. Run when the team offers the plugin:
   * a screen that went to another team (no team was named at install) is put right.
   *
   * @param id - Plugin id
   * @returns True when the team was changed
   */
  async adoptMaker(id: string): Promise<boolean> {
    const maker = this.deps.makerTeam?.(id);
    if (!maker) return false;
    return withPluginLock(id, async () => {
      const record = (await this.deps.loadManifest()).items.find((r) => r.id === id && r.type === 'plugin');
      if (!record?.pluginAppId || record.ownerChosen || record.ownerTeam === maker) return false;
      const owner = await resolveSidecarOwner(this.deps.sidecarDeps(), record.pluginAppId, maker);
      if (owner.ownerTeam !== maker) return false;
      applySidecarOwner(record, owner);
      return Boolean(await saveSidecarFields({ loadManifest: this.deps.loadManifest, saveManifest: this.deps.saveManifest }, record));
    });
  }

  /**
   * Puts a new version of an installed own plugin to use when the team that
   * made and handles it offers it again and it asks for nothing more than the
   * owner already allowed. Anything else stays the owner's to install.
   *
   * @param id - Plugin id
   * @param team - The offering team
   * @param wasMaker - True when this team was already recorded as its maker before this offer
   * @returns `updated` (the update started), `same` (that version is in use), `not_installed`, or `needs_owner`
   */
  async updateFromMaker(id: string, team: string, wasMaker: boolean): Promise<'updated' | 'same' | 'not_installed' | 'needs_owner'> {
    const record = (await this.deps.loadManifest()).items.find((r) => r.id === id && r.type === 'plugin');
    if (!record) return 'not_installed';
    const item = (await this.deps.fetchRegistry()).items.find((i) => i.id === id);
    if (!item) return 'needs_owner';
    if (item.version === record.version) return 'same';
    if (!wasMaker || record.ownerTeam !== team) return 'needs_owner';
    const [old, next] = await Promise.all([this.deps.readInstalledManifest(record.installPath).catch(() => null), this.latestManifest(item)]);
    if (!old || !next || !asksNothingMore(old, next)) return 'needs_owner';
    this.startJob(id, 'install', async () => {
      const result = await this.deps.install(item, {});
      if (result.success && !(result as PluginInstallResult).skipped) await this.tellOwnerTeam(id, item, true).catch(() => undefined);
      return result;
    });
    return 'updated';
  }

  /** Records that the owner picked the team, so it is not moved later. */
  private async markOwnerChosen(id: string): Promise<void> {
    await withPluginLock(id, async () => {
      const record = (await this.deps.loadManifest()).items.find((r) => r.id === id && r.type === 'plugin');
      if (!record || record.ownerChosen) return;
      record.ownerChosen = true;
      await saveSidecarFields({ loadManifest: this.deps.loadManifest, saveManifest: this.deps.saveManifest }, record);
    });
  }

  private startJob(pluginId: string, kind: 'install' | 'uninstall', run: () => Promise<MarketplaceOperationResult>): PluginJobView {
    for (const j of this.jobs.values()) {
      if (j.pluginId === pluginId && j.state === 'running') throw new PluginApiError('busy', 409, `Plugin ${pluginId} is already being ${j.kind}ed. Wait for it to finish.`);
    }
    const now = this.deps.now ?? Date.now;
    const job: JobRecord = {
      jobId: (this.deps.idFactory ?? randomUUID)(),
      pluginId,
      kind,
      state: 'running',
      startedAt: new Date(now()).toISOString(),
      finishedAt: null,
      result: null,
      error: null,
      finishedAtMs: null,
    };
    this.jobs.set(job.jobId, job);
    void run().then(
      (result) => {
        job.result = result as PluginInstallResult;
        // A skipped update is not a failure of the job, but it is not a plain success either: the result says so.
        job.state = result.success || (result as PluginInstallResult).skipped ? 'done' : 'failed';
        if (job.state === 'failed') job.error = result.message;
      },
      (error: unknown) => {
        job.state = 'failed';
        job.error = error instanceof Error ? error.message : String(error);
      },
    ).finally(() => {
      job.finishedAt = new Date(now()).toISOString();
      job.finishedAtMs = now();
      this.prune();
    });
    return this.publicJob(job);
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((j) => j.finishedAtMs !== null).sort((a, b) => (a.finishedAtMs as number) - (b.finishedAtMs as number));
    for (const j of finished.slice(0, Math.max(0, finished.length - PLUGIN_JOBS_KEPT))) this.jobs.delete(j.jobId);
  }

  private publicJob(job: JobRecord): PluginJobView {
    const { finishedAtMs: _ignored, ...view } = job;
    return { ...view };
  }

  /** The latest manifest from the registry source, cached per version and checksum; null when it cannot be read. */
  private async latestManifest(item: PluginRegistryItem): Promise<PluginManifest | null> {
    const key = `${item.id}@${item.version}@${item.assets?.checksum ?? ''}`;
    const hit = this.manifestCache.get(key);
    if (hit) return hit;
    try {
      const buf = await this.deps.fetchFile(`${item.source}/plugin.json`);
      const manifest = JSON.parse(buf.toString('utf8')) as unknown;
      if (!hasUsableShape(manifest)) return null;
      this.manifestCache.set(key, manifest);
      return manifest;
    } catch {
      return null;
    }
  }

  /** One plugin's view; if anything in it throws, the plugin still shows with its manifest unknown so the rest of the list is unaffected. */
  private async buildViewSafe(id: string, item: PluginRegistryItem | undefined, installed: InstalledItemsManifest): Promise<PluginView> {
    try {
      return await this.buildView(id, item, installed);
    } catch {
      return this.buildView(id, item, installed, true);
    }
  }

  /**
   * Tell the team that handles a plugin's screen that the owner now has it,
   * so they fill it and look at it before the owner finds it empty. Nothing is
   * said for a plugin with no screen or no team.
   *
   * @param id - Plugin id
   * @param item - Its registry entry
   * @param update - True when it was installed before
   */
  private async tellOwnerTeam(id: string, item: PluginRegistryItem, update: boolean): Promise<void> {
    if (!this.deps.tellTeam) return;
    const record = (await this.deps.loadManifest()).items.find((r) => r.id === id && r.type === 'plugin');
    if (!record?.ownerTeam || !record.pluginAppId) return;
    const text = [
      `[PLUGIN ${update ? 'UPDATED' : 'INSTALLED'}] The owner ${update ? 'updated' : 'installed'} the plugin "${item.name}" (${id}) to ${item.version}.`,
      `Its screen is the app ${record.pluginAppId} (${CREWLY_APPS_CONSTANTS.APPS_ORIGIN}/${record.pluginAppId}) and your team handles it: what the owner presses or writes there reaches you as [APP CHANGES].`,
      'Now: 1) fill its data with the app-data skill so the owner never opens an empty screen, 2) read the data back and check each item says what waits for the owner, 3) keep it fresh on a schedule, not by hand.',
      'Do not ask the owner to allow this: the screen is already yours.',
    ].join('\n');
    await this.deps.tellTeam(record.ownerTeam, text);
  }

  /**
   * Put the owner team's name beside its reference, so a screen can say who
   * handles changes without showing an id. A team that cannot be read or is
   * gone leaves the name empty; the reference stays.
   *
   * @param view - The screen block, or null
   * @returns The same block with `ownerTeamName`
   */
  private async withTeamName(view: PluginSidecarView | null): Promise<PluginSidecarView | null> {
    if (!view || !view.ownerTeam) return view;
    const teams = await Promise.resolve().then(() => this.deps.sidecarDeps().listTeams()).catch(() => []);
    const team = teams.find((t) => t.id === view.ownerTeam || t.name === view.ownerTeam);
    return { ...view, ownerTeamName: team?.name ?? null };
  }

  private async buildView(id: string, item: PluginRegistryItem | undefined, installed: InstalledItemsManifest, manifestsUnknown = false): Promise<PluginView> {
    const record = installed.items.find((r) => r.id === id && r.type === 'plugin');
    const readInstalled = record && !manifestsUnknown ? await this.deps.readInstalledManifest(record.installPath).catch(() => null) : null;
    const installedManifest = hasUsableShape(readInstalled) ? readInstalled : null;
    const latest = item && !manifestsUnknown ? await this.latestManifest(item) : null;
    const updateAvailable = !!record && !!item && compareVersions(item.version, record.version) > 0;
    // The installed manifest describes the latest version only when there is no newer one.
    const current = latest ?? (updateAvailable ? null : installedManifest);
    const shown = latest ?? installedManifest;
    const requirements = current ? await this.checkRequirements(current).catch(() => null) : null;
    const skillRefs = shown
      ? shown.skills
      : (item?.metadata.includesSkills ?? []).map((sid) => ({ id: sid, version: '', required: false }));
    const requiredIds = shown && Array.isArray(shown.requires?.skills) ? shown.requires.skills.filter((x): x is string => typeof x === 'string') : [];
    const infos = await Promise.all([...skillRefs.map((s) => s.id), ...requiredIds].map((sid) => this.lookupSkill(sid)));
    const skills: PluginSkillView[] = skillRefs.map((s, i) => ({
      id: s.id,
      required: s.required,
      version: s.version,
      state: skillState(installed, id, s.id, this.deps.skillContentHash, this.deps.skillFolderExists),
      name: infos[i]?.name ?? null,
      description: infos[i]?.description ?? null,
    }));
    const requiresSkills: PluginRequiredSkillView[] = requiredIds.map((sid, i) => ({
      id: sid,
      name: infos[skillRefs.length + i]?.name ?? null,
      description: infos[skillRefs.length + i]?.description ?? null,
    }));
    const latestVersion = item?.version ?? record?.version ?? '';
    return {
      id,
      name: item?.name ?? record?.name ?? id,
      description: item?.description ?? installedManifest?.description ?? '',
      author: item?.author ?? installedManifest?.author ?? '',
      category: item?.category ?? installedManifest?.category ?? '',
      latestVersion,
      installedVersion: record?.version ?? null,
      updateAvailable,
      updateBlockedReason: record?.updateBlockedReason ?? null,
      permissions: current ? (current.permissions ?? {}) : null,
      permissionsAdded: record && updateAvailable ? (latest && installedManifest ? permissionGrowth(installedManifest.permissions, latest.permissions) : null) : [],
      requirements,
      skills,
      requiresSkills,
      icon: typeof shown?.ui?.icon === 'string' ? shown.ui.icon : null,
      sidecar: await this.withTeamName(sidecarView(record, shown, item)),
      inRegistry: !!item,
      license: item?.license ?? shown?.license ?? null,
      official: !!item && !isOwnSource(item.source),
      own: !!item && isOwnSource(item.source),
      openUrl: record?.pluginAppId ? `${CREWLY_APPS_CONSTANTS.APPS_ORIGIN}/${record.pluginAppId}` : null,
      manifestError: shown ? null : manifestsUnknown ? brandText('Crewly could not read this plugin.') : item ? brandText('Crewly could not download or read the plugin file from the registry.') : record ? 'The installed copy of this plugin could not be read.' : null,
    };
  }

  /** A skill's display name and description; never throws. */
  private async lookupSkill(skillId: string): Promise<{ name: string; description: string } | null> {
    if (!this.deps.skillInfo) return null;
    try {
      return await this.deps.skillInfo(skillId);
    } catch {
      return null;
    }
  }

  private async checkRequirements(manifest: PluginManifest): Promise<PluginRequirementView[]> {
    const tools = Array.isArray(manifest.requires?.tools) ? manifest.requires.tools : [];
    return Promise.all(tools.map(async (t): Promise<PluginRequirementView> => {
      const found = await this.deps.runToolCheck(t.check).catch(() => null);
      return { name: t.name, status: found === null ? 'unchecked' : found ? 'ok' : 'missing' };
    }));
  }
}

/** True when a parsed manifest has the parts the list reads, each of the right type. */
function hasUsableShape(m: unknown): m is PluginManifest {
  if (m === null || typeof m !== 'object' || Array.isArray(m)) return false;
  const o = m as Record<string, unknown>;
  if (!Array.isArray(o.skills)) return false;
  for (const s of o.skills) {
    if (s === null || typeof s !== 'object' || typeof (s as { id?: unknown }).id !== 'string') return false;
  }
  if (o.permissions !== undefined && (o.permissions === null || typeof o.permissions !== 'object' || Array.isArray(o.permissions))) return false;
  if (o.requires !== undefined) {
    const r = o.requires;
    if (r === null || typeof r !== 'object' || Array.isArray(r)) return false;
    const tools = (r as { tools?: unknown }).tools;
    if (tools !== undefined) {
      if (!Array.isArray(tools)) return false;
      for (const t of tools) {
        if (t === null || typeof t !== 'object') return false;
        const { name, check } = t as { name?: unknown; check?: unknown };
        if (typeof name !== 'string' || typeof check !== 'string') return false;
      }
    }
  }
  return true;
}

/** What one skill of a plugin is on this machine. */
function skillState(installed: InstalledItemsManifest, pluginId: string, skillId: string, liveHash?: (skillId: string) => string | null, folderExists?: (skillId: string) => boolean): PluginSkillState {
  const rec = installed.items.find((r) => r.id === skillId && r.type === 'skill');
  // No record but a folder: the owner already has their own copy of this skill.
  if (!rec) return folderExists?.(skillId) ? 'yours_already' : 'not_installed';
  if (rec.modified) return 'edited_by_you';
  // `modified` is only set during install/update; compare the folder now, as the installer does.
  if (rec.contentHash && liveHash) {
    const now = liveHash(skillId);
    if (now !== null && now !== rec.contentHash) return 'edited_by_you';
  }
  return rec.installedBy === 'plugin' && rec.plugin === pluginId ? 'brought_by_plugin' : 'yours_already';
}

/** The board block, or null when the plugin has no board. */
function sidecarView(record: InstalledItemRecord | undefined, manifest: PluginManifest | null, item: PluginRegistryItem | undefined): PluginSidecarView | null {
  const hasUi = !!manifest?.ui || !!item?.metadata.hasUi || !!record?.pluginAppId;
  if (!hasUi) return null;
  return {
    appId: record?.pluginAppId ?? null,
    title: manifest?.ui?.title ?? null,
    publishPending: record?.publishPending === true,
    publishError: record?.publishError ?? null,
    ownerTeam: record?.ownerTeam ?? null,
    ownerNotice: record?.ownerNotice ?? null,
    nobodyHandlesChanges: record?.nobodyHandlesChanges === true,
  };
}

/**
 * The two folder checks the real service uses to tell what each skill is on this machine.
 * Both read `getPluginSkillsDir()`, the folder the installer writes to, so they cannot look elsewhere.
 *
 * @returns `skillContentHash` (treeHash checksum of the folder, null when unreadable) and `skillFolderExists`
 */
export function realSkillFolderHooks(): Pick<PluginApiDeps, 'skillContentHash' | 'skillFolderExists'> {
  return {
    skillContentHash: (skillId) => {
      try {
        return treeHash(path.join(getPluginSkillsDir(), skillId)).checksum;
      } catch {
        return null;
      }
    },
    skillFolderExists: (skillId) => {
      try {
        return existsSync(path.join(getPluginSkillsDir(), skillId));
      } catch {
        return false;
      }
    },
  };
}

let shared: PluginApiService | null = null;

/**
 * The process-wide service wired to the real registry, installer and sidecar deps.
 * Imports are lazy so loading the router never loads the Apps stack.
 *
 * @returns The shared service
 */
export function getSharedPluginApiService(): PluginApiService {
  if (shared) return shared;
  shared = new PluginApiService({
    fetchRegistry: async () => withOwnPlugins(await (await import('./plugin-registry.service.js')).fetchPluginRegistryResult()),
    fetchFile: async (rel) => {
      if (isOwnSource(rel)) return readOwnFile(rel);
      const res = await fetch(`${MARKETPLACE_CONSTANTS.PUBLIC_CDN_BASE}/${rel}`, { signal: AbortSignal.timeout(MARKETPLACE_CONSTANTS.GITHUB_FILE_TIMEOUT) });
      if (!res.ok) throw new Error(`${rel}: ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    loadManifest: async () => (await import('../marketplace/marketplace.service.js')).loadManifest(),
    saveManifest: async (m) => (await import('../marketplace/marketplace.service.js')).saveManifest(m),
    readInstalledManifest: async (installPath) => {
      try {
        const { readFile } = await import('fs/promises');
        const path = await import('path');
        return JSON.parse(await readFile(path.join(installPath, 'plugin.json'), 'utf8')) as PluginManifest;
      } catch {
        return null;
      }
    },
    isSignedIn: () => getSidecarDeps().isSignedIn(),
    runToolCheck: defaultRunToolCheck,
    skillInfo: async (skillId) => {
      const registry = await (await import('../marketplace/marketplace.service.js')).fetchRegistry();
      const hit = registry.items.find((i) => i.type === 'skill' && (i.id === skillId));
      return hit && hit.name ? { name: hit.name, description: hit.description ?? '' } : null;
    },
    ...realSkillFolderHooks(),
    install: async (item, options) => {
      const { installPlugin, createDefaultDeps } = await import('./plugin-installer.service.js');
      return installPlugin(item, await createDefaultDeps(), options);
    },
    uninstall: async (id, options) => {
      const { uninstallPlugin, createDefaultDeps } = await import('./plugin-installer.service.js');
      return uninstallPlugin(id, await createDefaultDeps(), options);
    },
    sidecarDeps: () => getSidecarDeps(),
    makerTeam: (id) => makerTeamOf(id),
    tellTeam: async (team, text) => (await import('./plugin-sidecar.wiring.js')).tellTeam(team, text),
  });
  return shared;
}

let sidecar: SidecarDeps | null = null;
/** Real sidecar deps, built on first use. */
function getSidecarDeps(): SidecarDeps {
  if (!sidecar) sidecar = getDefaultSidecarDeps();
  return sidecar;
}
