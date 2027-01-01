/**
 * Plugin sidecar publishing (specs/2026-12-19-crewly-plugin.md, 2.3, 2.4, 4.5).
 *
 * A plugin's `ui/` folder is published as an app through the existing Apps
 * service. This module owns what happens around that call: signed-out and
 * offline handling (`publishPending`), republishing on update, unpublishing on
 * removal, the owner team and its fallback, and the retry that runs once after
 * sign-in. Every failure ends up in the result or in the installed record
 * (`publishError`); nothing is swallowed. A failure here never fails an install.
 *
 * @module services/crewly-plugin/plugin-sidecar.service
 */

import { brand } from '../../../../config/brand.js';
import path from 'path';
import { createHash } from 'crypto';
import { readFile, readdir } from 'fs/promises';
import { CREWLY_PLUGIN_CONSTANTS } from '../../constants.js';
import type { InstalledItemRecord, InstalledItemsManifest } from '../../types/marketplace.types.js';
import type { PluginManifest } from './plugin-manifest.types.js';
import { runningPackageRoot } from '../../utils/package-root.js';

/** Folder name a screen links the kit under, and where the kit sits in the Crewly package. */
export const PLUGIN_KIT = { LINK_DIR: 'crewly-kit', PACKAGE_DIR: 'config/plugin-kit', FILES: ['crewly-kit.css', 'crewly-kit.js'] } as const;

const SIDECAR = CREWLY_PLUGIN_CONSTANTS.SIDECAR;

/** The slice of the Apps service the sidecar uses. */
export interface SidecarAppsApi {
  publish(
    input: { files: Array<{ path: string; contentBase64: string; contentType?: string }>; name?: string; appId?: string; entry?: string; note?: string },
    caller: Record<string, never>,
  ): Promise<{ appId: string }>;
  setOwner(appId: string, spec: string, caller: Record<string, never>): Promise<unknown>;
  deleteApp(appId: string, caller: Record<string, never>): Promise<unknown>;
}

/** A team as far as owner choice needs it. */
export interface SidecarTeam {
  id?: string;
  name?: string;
  archived?: boolean;
}

/** Everything the sidecar service touches outside itself. */
export interface SidecarDeps {
  apps: SidecarAppsApi;
  /** Teams on this machine. */
  listTeams(): Promise<SidecarTeam[]>;
  /** Team reference of the project's team leader, or null when there is none. */
  fallbackTeam(): Promise<string | null>;
  /** Whether Crewly Cloud is connected right now. */
  isSignedIn(): boolean;
}

/** Owner state recorded with the plugin. */
export interface SidecarOwnerState {
  /** The team the owner step is aimed at; kept even when applying it failed. */
  ownerTeam?: string;
  ownerNotice?: string;
  nobodyHandlesChanges: boolean;
  /** True while the owner step must run again (failed, or no team existed). */
  ownerPending?: boolean;
}

/** Result of one publish attempt. */
export type SidecarOutcome =
  | { status: 'published'; appId: string; owner: SidecarOwnerState; /** Which kit went up beside the screen, when the screen links it. */ kit?: string }
  | { status: 'pending'; reason: string; appId?: string }
  | { status: 'failed'; reason: string; appId?: string };

/** Context of one publish. */
export interface SidecarPublishContext {
  /** App id from an earlier publish: the new files go up as a new version of it. */
  existingAppId?: string | null;
  /** Team chosen at install (name or id). */
  ownerTeam?: string;
}

/**
 * Whether a failure is worth retrying later (signed out, offline, Cloud down).
 *
 * @param error - The error thrown by the Apps service
 * @returns True for connection and sign-in problems, false for permanent ones
 */
export function isRetryableSidecarError(error: unknown): boolean {
  const e = error as { code?: unknown; status?: unknown };
  const code = typeof e?.code === 'string' ? e.code : '';
  const status = typeof e?.status === 'number' ? e.status : 0;
  return ['not_logged_in', 'network', 'NO_INSTANCE'].includes(code) || status >= 500;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function collectUiFiles(root: string, dir = ''): Promise<string[]> {
  const out: string[] = [];
  for (const dirent of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) out.push(...(await collectUiFiles(root, rel)));
    else if (dirent.isFile()) out.push(rel);
  }
  return out.sort();
}

/**
 * Reads the sidecar bundle from an installed plugin folder.
 *
 * @param installDir - Installed plugin folder
 * @param manifest - Plugin manifest (needs `ui`)
 * @returns Publish files relative to the ui folder, and the entry relative to it
 * @throws When the ui folder or entry cannot be read
 */
async function readBundle(installDir: string, manifest: PluginManifest) {
  const ui = manifest.ui;
  if (!ui) throw new Error('the plugin declares no ui');
  const rootRel = path.posix.dirname(ui.entry);
  const root = path.join(installDir, ...rootRel.split('/'));
  const rels = await collectUiFiles(root);
  const entry = path.posix.relative(rootRel, ui.entry);
  if (!rels.includes(entry)) throw new Error(`ui entry ${ui.entry} is missing from the installed plugin`);
  const files = [];
  for (const rel of rels) {
    const ext = path.posix.extname(rel).toLowerCase() as keyof typeof SIDECAR.CONTENT_TYPES;
    const contentType = SIDECAR.CONTENT_TYPES[ext];
    files.push({
      path: rel,
      contentBase64: (await readFile(path.join(root, ...rel.split('/')))).toString('base64'),
      ...(contentType ? { contentType } : {}),
    });
  }
  const kit = await kitFilesFor(files);
  files.push(...kit);
  return { files, entry, kit: kit.length > 0 ? kitStampOf(kit) : undefined };
}

/**
 * The Crewly plugin kit (the IDE's look and its common parts), for a screen
 * that links it. A screen that never names `crewly-kit/` gets nothing added,
 * and a plugin's own file at the same path is kept: the kit is a start, not a
 * rule.
 *
 * @param files - The plugin's own screen files
 * @returns The kit files to publish beside them
 */
async function kitFilesFor(files: Array<{ path: string; contentBase64: string }>) {
  const linked = files.some((f) => /\.html?$/i.test(f.path) && Buffer.from(f.contentBase64, 'base64').toString('utf8').includes(`${PLUGIN_KIT.LINK_DIR}/`));
  if (!linked) return [];
  const out: Array<{ path: string; contentBase64: string; contentType?: string }> = [];
  for (const name of PLUGIN_KIT.FILES) {
    const rel = `${PLUGIN_KIT.LINK_DIR}/${name}`;
    if (files.some((f) => f.path === rel)) continue;
    const contentType = SIDECAR.CONTENT_TYPES[path.posix.extname(name) as keyof typeof SIDECAR.CONTENT_TYPES];
    const data = await readFile(path.join(runningPackageRoot(), PLUGIN_KIT.PACKAGE_DIR, name));
    out.push({ path: rel, contentBase64: data.toString('base64'), ...(contentType ? { contentType } : {}) });
  }
  return out;
}

/**
 * A short name for one state of the kit files: a screen published with an older kit goes up again.
 *
 * @param files - The kit files as published
 * @returns The stamp
 */
function kitStampOf(files: Array<{ path: string; contentBase64: string }>): string {
  const hash = createHash('sha256');
  for (const f of files) hash.update(f.path).update('\0').update(f.contentBase64).update('\0');
  return hash.digest('hex').slice(0, 16);
}

/**
 * Applies the owner team to a published app, falling back when the team is gone.
 *
 * Order: the requested team, else the project's team leader, else nobody. A
 * requested team that no longer exists (or is archived) falls back with a
 * notice. A failed setOwner call is reported in the state, not thrown.
 *
 * @param deps - Injected side effects
 * @param appId - Published app id
 * @param requested - Team chosen earlier (name or id), if any
 * @returns The owner state to store on the plugin record
 */
export async function resolveSidecarOwner(deps: SidecarDeps, appId: string, requested?: string): Promise<SidecarOwnerState> {
  let notice: string | undefined;
  let target: string | null = null;
  try {
    if (requested) {
      const teams = await deps.listTeams();
      const alive = teams.find((t) => !t.archived && (t.id === requested || t.name === requested));
      if (alive) {
        target = requested;
      } else {
        notice = `The owner team "${requested}" no longer exists.`;
      }
    }
    if (!target) {
      const fallback = await deps.fallbackTeam();
      if (fallback) {
        target = fallback;
        if (notice) notice += ` Changes now go to "${fallback}".`;
      }
    }
  } catch (error) {
    // Unreadable teams are unknown: keep the requested team and retry this step later.
    return {
      ...(requested ? { ownerTeam: requested } : {}),
      nobodyHandlesChanges: true,
      ownerPending: true,
      ownerNotice: `${SIDECAR.NOBODY_HANDLES_MESSAGE}: could not read the teams (${describe(error)})`,
    };
  }
  if (!target) {
    // No team yet: stay pending so a team created later gets the changes at the next sync.
    return {
      nobodyHandlesChanges: true,
      ownerPending: true,
      ownerNotice: notice ? `${notice} ${SIDECAR.NOBODY_HANDLES_MESSAGE}.` : SIDECAR.NOBODY_HANDLES_MESSAGE,
    };
  }
  try {
    await deps.apps.setOwner(appId, `${SIDECAR.OWNER_SPEC_PREFIX}${target}`, {});
  } catch (error) {
    return {
      ownerTeam: target,
      nobodyHandlesChanges: true,
      ownerPending: true,
      ownerNotice: `${SIDECAR.NOBODY_HANDLES_MESSAGE}: could not set the owner to "${target}" (${describe(error)})`,
    };
  }
  return { ownerTeam: target, ...(notice ? { ownerNotice: notice } : {}), nobodyHandlesChanges: false };
}

/**
 * Publishes (or republishes) the sidecar of an installed plugin.
 *
 * Signed out: no Apps call is made and the outcome is `pending`. A retryable
 * failure is `pending` with its message; a permanent one is `failed`.
 *
 * @param deps - Injected side effects
 * @param manifest - Plugin manifest (needs `ui`)
 * @param installDir - Installed plugin folder
 * @param ctx - Existing app id (republish) and the chosen owner team
 * @returns What happened; never throws
 */
export async function publishSidecar(
  deps: SidecarDeps,
  manifest: PluginManifest,
  installDir: string,
  ctx: SidecarPublishContext = {},
): Promise<SidecarOutcome> {
  const existing = ctx.existingAppId ?? undefined;
  if (!deps.isSignedIn()) return { status: 'pending', reason: SIDECAR.SIGNED_OUT_MESSAGE, appId: existing };
  let appId: string;
  let kit: string | undefined;
  try {
    const bundle = await readBundle(installDir, manifest);
    kit = bundle.kit;
    const publishWith = (appIdToUse: string | undefined) =>
      deps.apps.publish(
        {
          files: bundle.files,
          entry: bundle.entry,
          name: manifest.ui?.title ?? manifest.name,
          ...(appIdToUse ? { appId: appIdToUse } : {}),
          note: appIdToUse ? `${manifest.name} ${manifest.version}` : undefined,
        },
        {},
      );
    let published: { appId: string };
    try {
      published = await publishWith(existing);
    } catch (error) {
      // The app was deleted in Cloud: nothing to update, so publish a new one.
      if (!existing || (error as { status?: unknown })?.status !== 404) throw error;
      published = await publishWith(undefined);
    }
    appId = published.appId;
  } catch (error) {
    const reason = describe(error);
    return isRetryableSidecarError(error)
      ? { status: 'pending', reason, appId: existing }
      : { status: 'failed', reason, appId: existing };
  }
  return { status: 'published', appId, owner: await resolveSidecarOwner(deps, appId, ctx.ownerTeam), ...(kit ? { kit } : {}) };
}

/**
 * Text for a sidecar that could not be removed: it is still online, and how to remove it.
 *
 * @param appId - Published app id
 * @returns A sentence for the uninstall warning
 */
function removalHint(appId: string): string {
  return `the board app ${appId} is still online; delete it from your Apps list once you are signed in`;
}

/**
 * Removes a published sidecar.
 *
 * @param deps - Injected side effects
 * @param appId - App id from the installed record
 * @returns `ok: false` with the reason when the app could not be removed; never throws
 */
export async function unpublishSidecar(deps: SidecarDeps, appId: string): Promise<{ ok: boolean; error?: string }> {
  if (!deps.isSignedIn()) return { ok: false, error: brand`${removalHint(appId)} (you are signed out of Crewly Cloud)` };
  try {
    await deps.apps.deleteApp(appId, {});
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `${removalHint(appId)} (${describe(error)})` };
  }
}

/**
 * Copies an owner state onto a record. A failed step keeps the chosen team on
 * the record (`ownerPending`), so it is retried instead of forgotten.
 *
 * @param record - The plugin record to update in place
 * @param owner - Result of `resolveSidecarOwner`
 */
export function applySidecarOwner(record: InstalledItemRecord, owner: SidecarOwnerState): void {
  record.ownerTeam = owner.ownerTeam ?? record.ownerTeam;
  record.ownerNotice = owner.ownerNotice;
  record.nobodyHandlesChanges = owner.nobodyHandlesChanges;
  record.ownerPending = owner.ownerPending ? true : undefined;
}

/**
 * Copies a publish outcome onto an installed record.
 *
 * @param record - The plugin record to update in place
 * @param outcome - Result of `publishSidecar`
 */
export function applySidecarOutcome(record: InstalledItemRecord, outcome: SidecarOutcome): void {
  if (outcome.status === 'published') {
    record.pluginAppId = outcome.appId;
    record.publishPending = undefined;
    record.publishError = undefined;
    record.kitStamp = outcome.kit;
    applySidecarOwner(record, outcome.owner);
    return;
  }
  if (outcome.appId) record.pluginAppId = outcome.appId;
  record.publishError = outcome.reason;
  record.publishPending = outcome.status === 'pending' ? true : undefined;
}

/** Where installed records are read and written. */
export interface SidecarStore {
  loadManifest(): Promise<InstalledItemsManifest>;
  saveManifest(manifest: InstalledItemsManifest): Promise<void>;
}

/** Summary of one sync run. */
export interface SidecarSyncResult {
  published: string[];
  stillPending: string[];
  ownerRepointed: string[];
  errors: string[];
}

let inFlight: Promise<SidecarSyncResult> | null = null;

const locks = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` after every earlier job for the same plugin id has finished.
 *
 * The installer (publish + record write) and the sync both take this lock, so
 * an install and a sync of one plugin never publish at the same time and so
 * cannot create two apps.
 *
 * @param pluginId - Plugin id
 * @param fn - The job
 * @returns What `fn` returns
 */
export function withPluginLock<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(pluginId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(pluginId, tail);
  void tail.then(() => {
    if (locks.get(pluginId) === tail) locks.delete(pluginId);
  });
  return run;
}

/** Fields of a record this module owns; everything else is left as the installer wrote it. */
const SIDECAR_FIELDS = ['pluginAppId', 'publishPending', 'publishError', 'kitStamp', 'ownerTeam', 'ownerChosen', 'ownerNotice', 'nobodyHandlesChanges', 'ownerPending'] as const;

/**
 * Writes only the sidecar fields of `source` onto the freshly read record of the same plugin.
 *
 * @param store - Records store
 * @param source - Record carrying the new sidecar fields
 * @returns The record as stored, or undefined when the plugin is no longer installed
 */
export async function saveSidecarFields(store: SidecarStore, source: InstalledItemRecord): Promise<InstalledItemRecord | undefined> {
  const now = await store.loadManifest();
  const target = now.items.find((r) => r.id === source.id && r.type === 'plugin');
  if (!target) return undefined;
  for (const field of SIDECAR_FIELDS) {
    if (source[field] === undefined) delete target[field];
    else (target as unknown as Record<string, unknown>)[field] = source[field];
  }
  await store.saveManifest(now);
  return target;
}

async function readPluginManifest(installPath: string): Promise<PluginManifest> {
  const plugin = JSON.parse(await readFile(path.join(installPath, CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE), 'utf8')) as PluginManifest;
  if (!plugin.ui) throw new Error('the plugin declares no ui');
  return plugin;
}

async function loadPluginRecord(store: SidecarStore, id: string): Promise<InstalledItemRecord | undefined> {
  return (await store.loadManifest()).items.find((r) => r.id === id && r.type === 'plugin');
}

/**
 * A screen that links the kit was published with the kit of that day. When this Crewly carries
 * a newer kit (an upgrade), the screen goes up again so every plugin gets the current look
 * without anyone installing anything.
 */
async function markStaleKit(store: SidecarStore, id: string): Promise<void> {
  const record = await loadPluginRecord(store, id);
  if (!record || !record.pluginAppId || record.publishPending) return;
  let now: string | undefined;
  try {
    now = (await readBundle(record.installPath, await readPluginManifest(record.installPath))).kit;
  } catch {
    return; // an unreadable plugin is the publish step's to report, when it has something to publish
  }
  if (!now || record.kitStamp === now) return;
  record.publishPending = true;
  await saveSidecarFields(store, record);
}

/** Publishes one waiting plugin; re-publishes when it was updated while publishing. */
async function syncPublish(deps: SidecarDeps, store: SidecarStore, id: string, result: SidecarSyncResult): Promise<void> {
  for (let pass = 1; pass <= SIDECAR.MAX_PUBLISH_PASSES; pass++) {
    const record = await loadPluginRecord(store, id);
    if (!record || !record.publishPending) return;
    let plugin: PluginManifest;
    try {
      plugin = await readPluginManifest(record.installPath);
    } catch (error) {
      record.publishError = `could not read the installed plugin: ${describe(error)}`;
      result.errors.push(`${id}: ${record.publishError}`);
      await saveSidecarFields(store, record);
      return;
    }
    const outcome = await publishSidecar(deps, plugin, record.installPath, { existingAppId: record.pluginAppId, ownerTeam: record.ownerTeam });
    const working: InstalledItemRecord = { ...record };
    applySidecarOutcome(working, outcome);
    const stored = await saveSidecarFields(store, working);
    if (outcome.status !== 'published') {
      if (outcome.status === 'pending') result.stillPending.push(id);
      else result.errors.push(`${id}: ${outcome.reason}`);
      return;
    }
    if (!stored) {
      // The plugin was uninstalled while it was publishing: the app just went online with no record, so take it down.
      const down = await unpublishSidecar(deps, outcome.appId);
      if (!down.ok) result.errors.push(`${id}: the plugin was removed while it was publishing, and ${down.error ?? 'its board app could not be taken down'}`);
      return;
    }
    if ((stored.version !== record.version || stored.installPath !== record.installPath)) {
      // Updated while publishing: the app id is saved, the newer files still have to go up as a new version of it.
      stored.publishPending = true;
      await saveSidecarFields(store, stored);
      continue;
    }
    result.published.push(id);
    return;
  }
  result.errors.push(`${id}: the plugin kept changing while it was being published; the newest files go up at the next sync`);
}

/** Runs only the owner step for a published plugin (no republish). */
async function syncOwner(deps: SidecarDeps, store: SidecarStore, id: string, result: SidecarSyncResult): Promise<void> {
  const record = await loadPluginRecord(store, id);
  if (!record || !record.pluginAppId || record.publishPending || !deps.isSignedIn()) return;
  let needed = record.ownerPending === true;
  if (!needed && record.ownerTeam) {
    try {
      const teams = await deps.listTeams();
      needed = !teams.some((t) => !t.archived && (t.id === record.ownerTeam || t.name === record.ownerTeam));
    } catch (error) {
      result.errors.push(`${id}: could not read the teams to check the owner (${describe(error)})`);
      return;
    }
  }
  if (!needed) return;
  const owner = await resolveSidecarOwner(deps, record.pluginAppId, record.ownerTeam);
  const working: InstalledItemRecord = { ...record };
  applySidecarOwner(working, owner);
  await saveSidecarFields(store, working);
  if (owner.ownerPending) result.errors.push(`${id}: ${owner.ownerNotice ?? SIDECAR.NOBODY_HANDLES_MESSAGE}`);
  else result.ownerRepointed.push(id);
}

async function syncOnce(deps: SidecarDeps, store: SidecarStore): Promise<SidecarSyncResult> {
  const result: SidecarSyncResult = { published: [], stillPending: [], ownerRepointed: [], errors: [] };
  const ids = (await store.loadManifest()).items.filter((r) => r.type === 'plugin').map((r) => r.id);
  for (const id of ids) {
    await withPluginLock(id, async () => {
      // The record is read again inside the lock: an install that finished meanwhile is seen, not overwritten.
      await markStaleKit(store, id);
      await syncPublish(deps, store, id, result);
      await syncOwner(deps, store, id, result);
    });
  }
  return result;
}

/**
 * Publishes sidecars that are waiting, retries owner steps that failed, and
 * re-points owners whose team is gone.
 *
 * Call it on backend start and after a Cloud sign-in. Concurrent calls share
 * one run, and a published plugin has `publishPending` cleared, so a sidecar is
 * published once. Only the sidecar fields of a record are written, never the
 * rest, so a concurrent update is not rolled back.
 *
 * @param deps - Injected side effects
 * @param store - Installed-records store
 * @returns What the run did
 */
export function syncSidecars(deps: SidecarDeps, store: SidecarStore): Promise<SidecarSyncResult> {
  if (!inFlight) {
    inFlight = syncOnce(deps, store).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}
