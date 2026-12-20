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

import path from 'path';
import { readFile, readdir } from 'fs/promises';
import { CREWLY_PLUGIN_CONSTANTS } from '../../constants.js';
import type { InstalledItemRecord, InstalledItemsManifest } from '../../types/marketplace.types.js';
import type { PluginManifest } from './plugin-manifest.types.js';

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
  ownerTeam?: string;
  ownerNotice?: string;
  nobodyHandlesChanges: boolean;
}

/** Result of one publish attempt. */
export type SidecarOutcome =
  | { status: 'published'; appId: string; owner: SidecarOwnerState }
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
  return { files, entry };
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
    return { nobodyHandlesChanges: true, ownerNotice: `${SIDECAR.NOBODY_HANDLES_MESSAGE}: could not read the teams (${describe(error)})` };
  }
  if (!target) {
    return { nobodyHandlesChanges: true, ownerNotice: notice ? `${notice} ${SIDECAR.NOBODY_HANDLES_MESSAGE}.` : SIDECAR.NOBODY_HANDLES_MESSAGE };
  }
  try {
    await deps.apps.setOwner(appId, `${SIDECAR.OWNER_SPEC_PREFIX}${target}`, {});
  } catch (error) {
    return { nobodyHandlesChanges: true, ownerNotice: `${SIDECAR.NOBODY_HANDLES_MESSAGE}: could not set the owner to "${target}" (${describe(error)})` };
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
  try {
    const bundle = await readBundle(installDir, manifest);
    const published = await deps.apps.publish(
      {
        files: bundle.files,
        entry: bundle.entry,
        name: manifest.ui?.title ?? manifest.name,
        ...(existing ? { appId: existing } : {}),
        note: existing ? `${manifest.name} ${manifest.version}` : undefined,
      },
      {},
    );
    appId = published.appId;
  } catch (error) {
    const reason = describe(error);
    return isRetryableSidecarError(error)
      ? { status: 'pending', reason, appId: existing }
      : { status: 'failed', reason, appId: existing };
  }
  return { status: 'published', appId, owner: await resolveSidecarOwner(deps, appId, ctx.ownerTeam) };
}

/**
 * Removes a published sidecar.
 *
 * @param deps - Injected side effects
 * @param appId - App id from the installed record
 * @returns `ok: false` with the reason when the app could not be removed; never throws
 */
export async function unpublishSidecar(deps: SidecarDeps, appId: string): Promise<{ ok: boolean; error?: string }> {
  if (!deps.isSignedIn()) return { ok: false, error: `${SIDECAR.SIGNED_OUT_MESSAGE}: the app ${appId} could not be removed` };
  try {
    await deps.apps.deleteApp(appId, {});
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `the app ${appId} could not be removed: ${describe(error)}` };
  }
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
    record.ownerTeam = outcome.owner.ownerTeam;
    record.ownerNotice = outcome.owner.ownerNotice;
    record.nobodyHandlesChanges = outcome.owner.nobodyHandlesChanges;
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

async function syncOnce(deps: SidecarDeps, store: SidecarStore): Promise<SidecarSyncResult> {
  const result: SidecarSyncResult = { published: [], stillPending: [], ownerRepointed: [], errors: [] };
  const manifest = await store.loadManifest();
  // Write one record back against a fresh read, so an install running meanwhile is not overwritten.
  const persist = async (record: InstalledItemRecord): Promise<void> => {
    const now = await store.loadManifest();
    now.items = now.items.map((r) => (r.id === record.id && r.type === 'plugin' ? record : r));
    await store.saveManifest(now);
  };
  for (const record of manifest.items.filter((r) => r.type === 'plugin')) {
    if (record.publishPending) {
      let plugin: PluginManifest;
      try {
        plugin = JSON.parse(await readFile(path.join(record.installPath, CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE), 'utf8')) as PluginManifest;
        if (!plugin.ui) throw new Error('the plugin declares no ui');
      } catch (error) {
        record.publishError = `could not read the installed plugin: ${describe(error)}`;
        result.errors.push(`${record.id}: ${record.publishError}`);
        await persist(record);
        continue;
      }
      const outcome = await publishSidecar(deps, plugin, record.installPath, { existingAppId: record.pluginAppId, ownerTeam: record.ownerTeam });
      applySidecarOutcome(record, outcome);
      if (outcome.status === 'published') result.published.push(record.id);
      else if (outcome.status === 'pending') result.stillPending.push(record.id);
      else result.errors.push(`${record.id}: ${outcome.reason}`);
      await persist(record);
    } else if (record.pluginAppId && record.ownerTeam && deps.isSignedIn()) {
      const alive = (await deps.listTeams().catch(() => null))?.some((t) => !t.archived && (t.id === record.ownerTeam || t.name === record.ownerTeam));
      if (alive === false) {
        const owner = await resolveSidecarOwner(deps, record.pluginAppId, record.ownerTeam);
        record.ownerTeam = owner.ownerTeam;
        record.ownerNotice = owner.ownerNotice;
        record.nobodyHandlesChanges = owner.nobodyHandlesChanges;
        result.ownerRepointed.push(record.id);
        await persist(record);
      }
    }
  }
  return result;
}

/**
 * Publishes sidecars that are waiting and re-points owners whose team is gone.
 *
 * Call it on backend start and after a Cloud sign-in. Concurrent calls share
 * one run, and a published plugin has `publishPending` cleared, so a sidecar is
 * published once.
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
