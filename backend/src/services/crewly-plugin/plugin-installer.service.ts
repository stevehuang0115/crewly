/**
 * Crewly Plugin installer (specs/2026-12-19-crewly-plugin.md, 4.2, 4.3, 4.5, 4.6).
 *
 * `installPlugin` installs a plugin and the skills it lists as one unit;
 * `uninstallPlugin` removes it. Installing never damages a skill the user
 * already has: an installed skill is checked for edits BEFORE any version
 * update, an edited or unknowable copy is kept, and a failure halfway restores
 * the previous state.
 *
 * All side effects (network, registry, skill install, settings, sidecar) are
 * injected through `PluginInstallerDeps`, so tests run on a temp directory with
 * fakes and the real wiring lives in `createDefaultDeps`.
 *
 * @module services/crewly-plugin/plugin-installer.service
 */

import path from 'path';
import { homedir, tmpdir } from 'os';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { runningPackageRoot } from '../../utils/package-root.js';
import { CREWLY_PLUGIN_CONSTANTS, MARKETPLACE_CONSTANTS } from '../../constants.js';
import { isTreeHashExcluded, treeHash, treeHashFromEntries } from '../../../../config/plugins/tree-hash.js';
import type {
  InstalledItemRecord,
  InstalledItemsManifest,
  MarketplaceItem,
  MarketplaceOperationResult,
} from '../../types/marketplace.types.js';
import type { PluginManifest, PluginRegistryItem } from './plugin-manifest.types.js';
import type { PluginSettingsManifest } from './plugin-settings.types.js';
import { isOwnSource, ownPluginTeam, readOwnFile } from './own-plugins.service.js';
import { permissionGrowth } from './plugin-permissions.js';
import { bundledSkillFolders, checkPluginChecksum, validatePluginManifest } from './plugin-manifest.validator.js';
import { describeScanFailure, scanSidecarCollections } from './plugin-collection-scan.js';
import {
  applySidecarOutcome,
  withPluginLock,
  publishSidecar as publishSidecarWith,
  unpublishSidecar as unpublishSidecarWith,
  type SidecarOutcome,
  type SidecarPublishContext,
} from './plugin-sidecar.service.js';

/** A registry skill as far as the plugin installer needs it. */
export interface PluginSkillItem {
  id: string;
  version: string;
  /** Repo-relative folder the skill ships from. */
  source: string;
  /** Files of the skill folder (metadata.files); defaults apply when absent. */
  files?: string[];
}

/** Everything the installer touches outside its own folder. */
export interface PluginInstallerDeps {
  /** Reads one repo-relative file from the registry source (CDN); rejects when missing. */
  fetchFile(repoRelPath: string): Promise<Buffer>;
  /** Looks a skill up in the public skill registry. */
  getSkillItem(id: string): Promise<PluginSkillItem | null>;
  /** Installs a registry skill, recording who installed it. */
  installSkill(id: string, extras: Partial<InstalledItemRecord>): Promise<MarketplaceOperationResult>;
  /** Updates an installed skill through the normal update path. */
  updateSkill(id: string): Promise<MarketplaceOperationResult>;
  /** Removes an installed skill. */
  uninstallSkill(id: string): Promise<MarketplaceOperationResult>;
  loadManifest(): Promise<InstalledItemsManifest>;
  saveManifest(manifest: InstalledItemsManifest): Promise<void>;
  /** Refreshes skill registrations once, after the whole batch. */
  refresh(): Promise<void>;
  /**
   * Whether Crewly ships a skill with this id (core or marketplace), for `requires.skills`.
   * Absent means unknown: a plugin that requires a skill outside its own list is then refused.
   */
  shippedSkillExists?(id: string): boolean;
  /** Settings merge (T3). Absent when the settings service is not wired. */
  applySettings?(
    pluginId: string,
    manifest: PluginSettingsManifest,
    defaultPrompts: Record<string, string>,
  ): Promise<unknown>;
  /** Publishes (or republishes) the sidecar; reports signed-out and failures in its outcome. */
  publishSidecar?(pluginId: string, manifest: PluginManifest, installDir: string, ctx: SidecarPublishContext): Promise<SidecarOutcome>;
  /** Unpublishes a sidecar; reports a failure instead of throwing. */
  unpublishSidecar?(appId: string): Promise<{ ok: boolean; error?: string }>;
  /** Folder plugins install into (`~/.crewly/marketplace/plugins`). */
  pluginsDir: string;
  /** Folder holding user data per plugin (`~/.crewly/plugin-data`). */
  dataDir: string;
  /** Folder installed skills live in (`~/.crewly/marketplace/skills`). */
  skillsDir: string;
  platform: NodeJS.Platform;
}

/** Options for `uninstallPlugin`. */
export interface UninstallPluginOptions {
  /** Also delete `plugin-data/<id>/` (the owner ticked "delete my settings"). */
  deleteData?: boolean;
}

/** Result of a plugin install. */
export interface PluginInstallResult extends MarketplaceOperationResult {
  /** Skills installed as part of this plugin. */
  installedSkills?: string[];
  /** Skills the user already had that were taken over unchanged. */
  adoptedSkills?: string[];
  /** Skills the user edited (or that we could not compare): kept as they are. */
  modifiedSkills?: string[];
  /** Whether the settings service ran. */
  settingsApplied?: boolean;
  /** True while the sidecar still has to be published (offline, signed out). */
  publishPending?: boolean;
  /** Why the sidecar is not published, when it is not. */
  publishError?: string;
  /** True when no team can receive the sidecar's changes. */
  nobodyHandlesChanges?: boolean;
  /** Owner fallback notice for the plugin page. */
  ownerNotice?: string;
  /** Optional skills that could not be installed or updated (the install went on). */
  failedOptionalSkills?: string[];
  /** True when an update was not applied on purpose (see `message`). */
  skipped?: boolean;
}

/** Options for `installPlugin`. */
export interface InstallPluginOptions {
  /** Auto-update: do not install a version that asks for more permissions (spec 6.2). */
  blockPermissionGrowth?: boolean;
  /** Team that receives the sidecar's changes (name or id); see spec 2.4. */
  ownerTeam?: string;
}

/**
 * Compares two x.y.z versions numerically.
 *
 * @param a - First version
 * @param b - Second version
 * @returns Negative when a < b, 0 when equal, positive when a > b
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Copies a folder tree, returning false when the source does not exist. */
async function copyDir(from: string, to: string): Promise<boolean> {
  if (!existsSync(from)) return false;
  await cp(from, to, { recursive: true });
  return true;
}

/** Safe relative path check for a fetched file name. */
function isSafeRel(rel: string): boolean {
  return !!rel && !rel.startsWith('/') && !rel.startsWith('\\') && !rel.split(/[\\/]/).includes('..');
}

/** Decides whether an installed skill folder still equals what we shipped. */
type EditState = 'unmodified' | 'modified' | 'unknown';

/**
 * Computes the shipped treeHash of a registry skill (fetches its files).
 *
 * @returns The checksum, or null when the shipped copy cannot be fetched
 */
async function shippedHash(deps: PluginInstallerDeps, skill: PluginSkillItem): Promise<string | null> {
  const files = skill.files && skill.files.length > 0 ? skill.files : [...CREWLY_PLUGIN_CONSTANTS.DEFAULT_SKILL_FILES];
  const entries = new Map<string, Buffer>();
  try {
    for (const rel of files) {
      if (!isSafeRel(rel)) return null;
      entries.set(rel, await deps.fetchFile(`${skill.source}/${rel}`));
    }
    return treeHashFromEntries(entries).checksum;
  } catch {
    return null;
  }
}

/**
 * Edit check for an installed skill (spec 4.3). Order matters: this runs
 * before any minVersion update, because the update would overwrite the edits.
 *
 * - a recorded `contentHash` tells an edit exactly;
 * - without one, the folder is unmodified only when the installed version is the
 *   shipped version and the folder hash equals the shipped hash;
 * - anything else is unknown, and unknown is kept.
 */
async function checkEdits(
  deps: PluginInstallerDeps,
  record: InstalledItemRecord,
  skill: PluginSkillItem,
): Promise<EditState> {
  const dir = path.join(deps.skillsDir, record.id);
  let current: string;
  try {
    current = treeHash(dir).checksum;
  } catch {
    return 'unknown';
  }
  if (record.contentHash) {
    return current === record.contentHash ? 'unmodified' : 'modified';
  }
  if (record.version !== skill.version) return 'unknown';
  const shipped = await shippedHash(deps, skill);
  if (shipped === null) return 'unknown';
  return current === shipped ? 'unmodified' : 'unknown';
}

/** Reads `prompts/*` of a staged plugin into a name -> text map. */
async function readDefaultPrompts(stageDir: string): Promise<Record<string, string>> {
  const dir = path.join(stageDir, CREWLY_PLUGIN_CONSTANTS.PROMPTS_DIR);
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const file of await readdir(dir)) {
    // The settings service keys prompts by name without ".md" and rejects a name with a dot, so a key
    // such as "brief.md" would fail the whole settings step. Other files (for example .DS_Store) are not prompts.
    if (!file.endsWith('.md')) continue;
    out[file.slice(0, -3)] = await readFile(path.join(dir, file), 'utf8');
  }
  return out;
}

/**
 * Installs (or updates) a plugin and the skills it lists, as one unit.
 *
 * @param item - The plugin registry item (from the plugin registry file)
 * @param deps - Injected side effects
 * @returns Result with the skills installed, adopted and kept untouched
 */
export async function installPlugin(
  item: PluginRegistryItem,
  deps: PluginInstallerDeps,
  options: InstallPluginOptions = {},
): Promise<PluginInstallResult> {
  const problem = checkPluginChecksum(item);
  if (problem) return { success: false, message: problem };
  const files = item.metadata?.files;
  if (!files || files.length === 0) {
    return { success: false, message: `plugin ${item.id} lists no files in the registry` };
  }

  // 1. Fetch and verify the plugin folder as a whole.
  const entries = new Map<string, Buffer>();
  try {
    for (const rel of files) {
      if (!isSafeRel(rel) || isTreeHashExcluded(path.basename(rel))) return { success: false, message: `unsafe file name in registry: ${rel}` };
      entries.set(rel, await deps.fetchFile(`${item.source}/${rel}`));
    }
  } catch (error) {
    return { success: false, message: `Could not fetch plugin ${item.id}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const fetched = treeHashFromEntries(entries).checksum;
  if (fetched !== item.assets.checksum) {
    return { success: false, message: `plugin ${item.id} checksum mismatch: expected ${item.assets.checksum}, got ${fetched}` };
  }

  // 2. Parse and validate the manifest.
  const manifestBuf = entries.get(CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE);
  if (!manifestBuf) return { success: false, message: `plugin ${item.id} has no ${CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE}` };
  let manifest: PluginManifest;
  try {
    const parsed: unknown = JSON.parse(manifestBuf.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { success: false, message: `plugin ${item.id}: ${CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE} must be a JSON object` };
    }
    manifest = parsed as PluginManifest;
  } catch {
    return { success: false, message: `plugin ${item.id}: ${CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE} is not valid JSON` };
  }
  const skillItems = new Map<string, PluginSkillItem>();
  for (const ref of Array.isArray(manifest.skills) ? manifest.skills : []) {
    const s = await deps.getSkillItem(ref.id);
    if (s) skillItems.set(ref.id, s);
  }
  const validation = validatePluginManifest(manifest, {
    skillExists: (id) => skillItems.has(id),
    bundledSkillFolders: bundledSkillFolders(entries.keys()),
    ...(deps.shippedSkillExists ? { shippedSkillExists: (id: string) => skillItems.has(id) || deps.shippedSkillExists!(id) } : {}),
  });
  if (!validation.valid) {
    return { success: false, message: `plugin ${item.id} is invalid: ${validation.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}` };
  }
  if (manifest.id !== item.id) return { success: false, message: `plugin id mismatch: ${manifest.id} vs ${item.id}` };
  if (!manifest.platforms.includes(deps.platform as PluginManifest['platforms'][number])) {
    return { success: false, message: `plugin ${item.id} does not run on ${deps.platform}` };
  }

  // Spec 2.3: a sidecar that touches an undeclared (or unreadable) collection is not installed.
  if (manifest.ui) {
    const scan = scanSidecarCollections(entries, manifest);
    if (!scan.ok) return { success: false, message: describeScanFailure(item.id, scan) };
  }

  let schema: PluginSettingsManifest['schema'] | null = null;
  if (manifest.settings) {
    const buf = entries.get(manifest.settings.schema);
    if (!buf) return { success: false, message: `plugin ${item.id}: settings schema ${manifest.settings.schema} is missing` };
    try {
      schema = JSON.parse(buf.toString('utf8'));
    } catch {
      return { success: false, message: `plugin ${item.id}: ${manifest.settings.schema} is not valid JSON` };
    }
  }

  // 3. Snapshot what we may change so a failure restores it.
  const before = await deps.loadManifest();
  const previousPluginRecord = before.items.find((r) => r.id === item.id && r.type === 'plugin');
  const backupRoot = await mkdtemp(path.join(tmpdir(), 'crewly-plugin-install-'));
  const failedOptional: string[] = [];
  const touchedSkills: string[] = [];
  const newSkills: string[] = [];
  const backedUp = new Set<string>();
  const finalDir = path.join(deps.pluginsDir, item.id);
  const stageDir = `${finalDir}${CREWLY_PLUGIN_CONSTANTS.INSTALL_STAGE_SUFFIX}`;
  // Sibling of the plugin folder, so the swap never crosses a filesystem (EXDEV).
  const backupDir = `${finalDir}${CREWLY_PLUGIN_CONSTANTS.BACKUP_SUFFIX}`;

  // Spec 6.2: more permissions than the installed version = a new install the owner accepts again.
  if (options.blockPermissionGrowth && previousPluginRecord) {
    const grown = await grownPermissions(previousPluginRecord.installPath, manifest);
    if (grown.length > 0) {
      const reason = grown === UNREADABLE_PERMISSIONS
        ? `Update ${manifest.version} is held: the installed plugin.json could not be read, so its permissions are unknown; install it again to accept the new ones.`
        : `Update ${manifest.version} asks for more permissions (${grown.join(', ')}); install it again to accept them.`;
      const cur = await deps.loadManifest();
      const rec = cur.items.find((r) => r.id === item.id && r.type === 'plugin');
      if (rec) {
        rec.updateBlockedReason = reason;
        await deps.saveManifest(cur);
      }
      await rm(backupRoot, { recursive: true, force: true }).catch(() => {});
      return { success: false, skipped: true, message: reason };
    }
  }
  let finalMoved = false;
  let previousDir: string | null = null;

  const result: PluginInstallResult = {
    success: true,
    message: `Installed plugin ${manifest.name} v${manifest.version}`,
    installedSkills: [],
    adoptedSkills: [],
    modifiedSkills: [],
    settingsApplied: false,
  };

  try {
    await rm(stageDir, { recursive: true, force: true });
    for (const [rel, data] of entries) {
      const target = path.join(stageDir, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, data);
    }

    // 4. Skills, one by one; the edit check comes before any update.
    const migrates = new Map((manifest.migrates?.fromSkills ?? []).map((m) => [m.id, m.minVersion]));
    for (const ref of manifest.skills) {
      if (ref.bundled) {
        await installBundledSkill(ref);
        continue;
      }
      const skill = skillItems.get(ref.id)!;
      const minVersion = migrates.get(ref.id) ?? ref.version;
      const current = (await deps.loadManifest()).items.find((r) => r.id === ref.id && r.type === 'skill');

      if (!current) {
        const r = await deps.installSkill(ref.id, { plugin: item.id, installedBy: 'plugin' });
        if (!r.success) {
          if (ref.required) throw new Error(`skill ${ref.id}: ${r.message}`);
          failedOptional.push(ref.id);
          continue;
        }
        newSkills.push(ref.id);
        result.installedSkills!.push(ref.id);
        await setSkillFields(deps, ref.id, { contentHash: hashOrUndefined(deps, ref.id) });
        continue;
      }

      // Already installed: keep a copy to restore, then decide.
      if (!backedUp.has(ref.id)) {
        if (await copyDir(path.join(deps.skillsDir, ref.id), path.join(backupRoot, ref.id))) backedUp.add(ref.id);
        touchedSkills.push(ref.id);
      }
      const state = await checkEdits(deps, current, skill);
      if (state !== 'unmodified') {
        await setSkillFields(deps, ref.id, { plugin: item.id, installedBy: current.installedBy ?? 'user', modified: true });
        result.modifiedSkills!.push(ref.id);
        continue;
      }
      if (compareVersions(current.version, minVersion) < 0) {
        const r = await deps.updateSkill(ref.id);
        if (!r.success) {
          if (ref.required) throw new Error(`skill ${ref.id}: ${r.message}`);
          // updateItem may have removed the old copy before failing: put folder and record back.
          await restoreSkill(ref.id);
          failedOptional.push(ref.id);
          continue;
        }
      }
      await setSkillFields(deps, ref.id, {
        plugin: item.id,
        installedBy: current.installedBy ?? 'user',
        contentHash: hashOrUndefined(deps, ref.id),
        modified: undefined,
      });
      result.adoptedSkills!.push(ref.id);
    }

    // 6. Put the plugin folder in place (keep the old one until the end).
    await mkdir(deps.pluginsDir, { recursive: true });
    if (existsSync(finalDir)) {
      await rm(backupDir, { recursive: true, force: true });
      previousDir = backupDir;
      await rename(finalDir, previousDir);
    }
    await rename(stageDir, finalDir);
    finalMoved = true;

    // 5. Settings (T3), last of the steps that can fail, from the installed files.
    if (manifest.settings) {
      if (!deps.applySettings || !schema) {
        throw new Error('the plugin has settings but no settings service is available');
      }
      await deps.applySettings(item.id, { schema, defaults: manifest.settings.defaults as PluginSettingsManifest['defaults'] }, await readDefaultPrompts(finalDir));
      result.settingsApplied = true;
    }

    // 7. Record, then publish the sidecar (failure here is not an install failure).
    // One lock per plugin id, shared with the sync: an install and a sync never publish at once, so never two apps.
    await withPluginLock(item.id, async () => {
      const current = (await deps.loadManifest()).items.find((r) => r.id === item.id && r.type === 'plugin') ?? previousPluginRecord;
      const record: InstalledItemRecord = {
        id: item.id,
        type: 'plugin',
        name: manifest.name,
        version: manifest.version,
        installedAt: previousPluginRecord?.installedAt ?? new Date().toISOString(),
        installPath: finalDir,
        checksum: item.assets.checksum,
        pluginAppId: current?.pluginAppId,
        // An own plugin's page belongs to the team that offered it, not to the fallback team.
        ownerTeam: options.ownerTeam ?? current?.ownerTeam ?? (isOwnSource(item.source) ? ownPluginTeam(item.id) : undefined),
        ownerPending: current?.ownerPending,
        nobodyHandlesChanges: current?.nobodyHandlesChanges,
        ownerNotice: current?.ownerNotice,
      };
      if (manifest.ui) {
        let outcome: SidecarOutcome;
        if (deps.publishSidecar) {
          try {
            outcome = await deps.publishSidecar(item.id, manifest, finalDir, {
              existingAppId: current?.pluginAppId,
              ownerTeam: record.ownerTeam,
            });
          } catch (error) {
            outcome = { status: 'pending', reason: error instanceof Error ? error.message : String(error), appId: current?.pluginAppId };
          }
        } else {
          outcome = { status: 'pending', reason: 'no sidecar publisher is wired', appId: current?.pluginAppId };
        }
        applySidecarOutcome(record, outcome);
        result.publishError = record.publishError;
        result.nobodyHandlesChanges = record.nobodyHandlesChanges;
        result.ownerNotice = record.ownerNotice;
      } else if (current?.pluginAppId) {
        // The update dropped the sidecar: take the old app offline, or say why it is still online.
        const removed = deps.unpublishSidecar
          ? await deps.unpublishSidecar(current.pluginAppId).catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
          : { ok: false, error: `the board app ${current.pluginAppId} is still online; no sidecar publisher is wired to remove it` };
        if (removed.ok) {
          record.pluginAppId = undefined;
          record.ownerTeam = options.ownerTeam;
          record.ownerPending = undefined;
          record.nobodyHandlesChanges = undefined;
          record.ownerNotice = undefined;
        } else {
          record.publishError = `This version has no board, and the old board could not be taken down: ${removed.error ?? 'it could not be removed'}`;
          result.publishError = record.publishError;
        }
      }
      result.publishPending = record.publishPending;
      const now = await deps.loadManifest();
      now.items = [...now.items.filter((r) => !(r.id === item.id && r.type === 'plugin')), record];
      await deps.saveManifest(now);
      result.item = record;
    });

    await deps.refresh();
    await rm(backupRoot, { recursive: true, force: true });
    if (previousDir) await rm(previousDir, { recursive: true, force: true }).catch(() => {});
    if (failedOptional.length > 0) result.failedOptionalSkills = failedOptional;
    return result;
  } catch (error) {
    const restoreProblem = await rollback();
    return {
      success: false,
      message: `Installing plugin ${item.id} failed: ${error instanceof Error ? error.message : String(error)}${restoreProblem ? `; ${restoreProblem}` : ''}`,
    };
  }

  /**
   * Installs a skill the plugin comes with: copies `skills/<id>/` of the staged
   * plugin into the installed skills folder. A folder already there that this
   * plugin did not install, or that was edited since, is left as it is.
   */
  async function installBundledSkill(ref: PluginManifest['skills'][number]): Promise<void> {
    const from = path.join(stageDir, CREWLY_PLUGIN_CONSTANTS.BUNDLED_SKILLS_DIR, ref.id);
    const to = path.join(deps.skillsDir, ref.id);
    const current = (await deps.loadManifest()).items.find((r) => r.id === ref.id && r.type === 'skill');
    const record = (): InstalledItemRecord => ({
      id: ref.id,
      type: 'skill',
      name: ref.id,
      version: ref.version,
      installedAt: current?.installedAt ?? new Date().toISOString(),
      installPath: to,
      plugin: item.id,
      installedBy: 'plugin',
      bundled: true,
      contentHash: hashOrUndefined(deps, ref.id),
    });
    const save = async (): Promise<void> => {
      const now = await deps.loadManifest();
      now.items = [...now.items.filter((r) => !(r.id === ref.id && r.type === 'skill')), record()];
      await deps.saveManifest(now);
    };

    if (!existsSync(to)) {
      await mkdir(deps.skillsDir, { recursive: true });
      await cp(from, to, { recursive: true });
      await makeScriptsExecutable(to);
      newSkills.push(ref.id);
      await save();
      result.installedSkills!.push(ref.id);
      return;
    }

    // A folder is already there: keep a copy to restore, then decide.
    if (!backedUp.has(ref.id)) {
      if (await copyDir(to, path.join(backupRoot, ref.id))) backedUp.add(ref.id);
      touchedSkills.push(ref.id);
    }
    const ours = current?.plugin === item.id && current.installedBy === 'plugin' && current.bundled === true;
    if (!ours) {
      // Somebody else's skill with the same id (the owner's own, or another plugin's): never replaced, never claimed.
      result.modifiedSkills!.push(ref.id);
      return;
    }
    const unedited = current.contentHash !== undefined && hashOrUndefined(deps, ref.id) === current.contentHash;
    if (!unedited) {
      await setSkillFields(deps, ref.id, { modified: true });
      result.modifiedSkills!.push(ref.id);
      return;
    }
    await rm(to, { recursive: true, force: true });
    await cp(from, to, { recursive: true });
    await makeScriptsExecutable(to);
    await save();
    result.installedSkills!.push(ref.id);
  }

  /** Puts one skill's folder (from the backup) and its record (from the snapshot) back. */
  async function restoreSkill(id: string): Promise<void> {
    if (backedUp.has(id)) {
      await rm(path.join(deps.skillsDir, id), { recursive: true, force: true }).catch(() => {});
      await copyDir(path.join(backupRoot, id), path.join(deps.skillsDir, id)).catch(() => {});
    }
    const old = before.items.find((r) => r.id === id && r.type === 'skill');
    if (old) {
      const cur = await deps.loadManifest();
      cur.items = [...cur.items.filter((r) => !(r.id === id && r.type === 'skill')), { ...old }];
      await deps.saveManifest(cur);
    }
  }

  /** Restores the manifest, removes new skills, restores edited-in-place skill folders. */
  async function rollback(): Promise<string | null> {
    let restoreProblem: string | null = null;
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    if (finalMoved) await rm(finalDir, { recursive: true, force: true }).catch(() => {});
    if (previousDir && existsSync(previousDir)) {
      try {
        await rename(previousDir, finalDir);
      } catch (e) {
        restoreProblem = `the previous plugin folder could not be restored (kept at ${previousDir}): ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    for (const id of newSkills) await rm(path.join(deps.skillsDir, id), { recursive: true, force: true }).catch(() => {});
    for (const id of backedUp) {
      await rm(path.join(deps.skillsDir, id), { recursive: true, force: true }).catch(() => {});
      await copyDir(path.join(backupRoot, id), path.join(deps.skillsDir, id)).catch(() => {});
    }
    await deps.saveManifest(before).catch(() => {});
    await deps.refresh().catch(() => {});
    await rm(backupRoot, { recursive: true, force: true }).catch(() => {});
    return restoreProblem;
  }
}

/** Marker result of grownPermissions when the installed plugin.json cannot be read (unknown = held). */
const UNREADABLE_PERMISSIONS: string[] = ['installed permissions unreadable'];

/** Permission fields the new manifest adds over the installed plugin.json; unreadable = held (fails closed). */
async function grownPermissions(installPath: string, next: PluginManifest): Promise<string[]> {
  try {
    const old = JSON.parse(await readFile(path.join(installPath, CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE), 'utf8')) as PluginManifest;
    if (old === null || typeof old !== 'object') return UNREADABLE_PERMISSIONS;
    return permissionGrowth(old.permissions, next.permissions);
  } catch {
    return UNREADABLE_PERMISSIONS;
  }
}

/**
 * Marks a bundled skill's `execute.sh` runnable (0o755), as the library installer does.
 * A copy from the staged plugin can lose the exec bit; without it the skill cannot run.
 */
async function makeScriptsExecutable(skillDir: string): Promise<void> {
  const script = path.join(skillDir, 'execute.sh');
  if (existsSync(script)) await chmod(script, 0o755);
}

/** Current treeHash of an installed skill folder, or undefined when it cannot be read. */
function hashOrUndefined(deps: PluginInstallerDeps, id: string): string | undefined {
  try {
    return treeHash(path.join(deps.skillsDir, id)).checksum;
  } catch {
    return undefined;
  }
}

/** Merges fields into an installed skill's record (undefined values delete the field). */
async function setSkillFields(deps: PluginInstallerDeps, id: string, fields: Partial<InstalledItemRecord>): Promise<void> {
  const manifest = await deps.loadManifest();
  const record = manifest.items.find((r) => r.id === id && r.type === 'skill');
  if (!record) return;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) delete (record as unknown as Record<string, unknown>)[key];
    else (record as unknown as Record<string, unknown>)[key] = value;
  }
  await deps.saveManifest(manifest);
}

/**
 * Removes a plugin. Skills the plugin installed go too; skills the user had
 * before (adopted) stay, with the plugin link cleared. `plugin-data/<id>/` is
 * kept unless `deleteData` is set.
 *
 * @param id - Plugin id
 * @param deps - Injected side effects
 * @param options - `deleteData` to also remove the owner's settings and prompts
 * @returns Operation result
 */
export async function uninstallPlugin(
  id: string,
  deps: PluginInstallerDeps,
  options: UninstallPluginOptions = {},
): Promise<MarketplaceOperationResult> {
  // Same per-plugin lock as publish/sync, so a publish in flight finishes (and its app id is recorded) before we read the record.
  return withPluginLock(id, () => uninstallPluginLocked(id, deps, options));
}

/** Body of `uninstallPlugin`; runs inside the per-plugin lock and reads the record afresh. */
async function uninstallPluginLocked(
  id: string,
  deps: PluginInstallerDeps,
  options: UninstallPluginOptions,
): Promise<MarketplaceOperationResult> {
  const manifest = await deps.loadManifest();
  const record = manifest.items.find((r) => r.id === id && r.type === 'plugin');
  if (!record) return { success: false, message: `Plugin ${id} is not installed` };

  const errors: string[] = [];
  const keptEdited: string[] = [];
  for (const skill of manifest.items.filter((r) => r.type === 'skill' && r.plugin === id)) {
    const editedSkill =
      skill.installedBy === 'plugin' &&
      (skill.modified === true || (skill.contentHash !== undefined && hashOrUndefined(deps, skill.id) !== skill.contentHash));
    if (editedSkill) {
      // The owner changed this copy: keep it and make it theirs. The recorded hash goes too: it
      // described the plugin's copy, and left behind it would read as "edited" against nothing.
      await setSkillFields(deps, skill.id, { plugin: undefined, installedBy: undefined, bundled: undefined, modified: undefined, contentHash: undefined });
      keptEdited.push(skill.id);
    } else if (skill.installedBy === 'plugin') {
      const r = await deps.uninstallSkill(skill.id);
      if (!r.success) errors.push(`${skill.id}: ${r.message}`);
    } else {
      await setSkillFields(deps, skill.id, { plugin: undefined, modified: undefined });
    }
  }
  if (errors.length > 0) return { success: false, message: `Could not remove skills of ${id}: ${errors.join('; ')}` };

  let sidecarWarning = '';
  if (record.pluginAppId) {
    const removed = deps.unpublishSidecar
      ? await deps.unpublishSidecar(record.pluginAppId).catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      : { ok: false, error: `the app ${record.pluginAppId} could not be removed: no sidecar publisher is wired` };
    if (!removed.ok) sidecarWarning = ` (${removed.error ?? 'the sidecar app could not be removed'})`;
  }
  await rm(record.installPath, { recursive: true, force: true });
  const after = await deps.loadManifest();
  after.items = after.items.filter((r) => !(r.id === id && r.type === 'plugin'));
  await deps.saveManifest(after);
  if (options.deleteData) await rm(path.join(deps.dataDir, id), { recursive: true, force: true });
  await deps.refresh();
  const keptNote = keptEdited.length > 0 ? `. Kept the skill${keptEdited.length > 1 ? 's' : ''} you edited (${keptEdited.join(', ')}); ${keptEdited.length > 1 ? 'they are' : 'it is'} now your own` : '';
  return { success: true, message: `Uninstalled plugin ${record.name}${options.deleteData ? ' and its settings' : ''}${keptNote}${sidecarWarning}` };
}

/**
 * True when the installed Crewly package ships a skill folder with this id.
 * Anything that cannot be read counts as "no" (the plugin is then refused).
 *
 * @param id - Skill id from `requires.skills`
 * @returns Whether a core or marketplace skill folder of that name exists
 */
export function shippedSkillExistsInPackage(id: string): boolean {
  try {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return false;
    const root = runningPackageRoot();
    return CREWLY_PLUGIN_CONSTANTS.SHIPPED_SKILL_REL_DIRS.some((d: string) => existsSync(path.join(root, d, id)));
  } catch {
    return false;
  }
}

/**
 * The folder where marketplace skills (including a plugin's bundled ones) live: `~/.crewly/marketplace/skills`.
 * One definition shared by the installer and the plugin API so the two cannot drift apart.
 *
 * @returns Absolute path of the skills folder (computed from the current home each call)
 */
export function getPluginSkillsDir(): string {
  return path.join(homedir(), '.crewly', MARKETPLACE_CONSTANTS.DIR_NAME, 'skills');
}

/**
 * Real wiring: CDN fetch, the marketplace installer and the skill registry.
 * Imports are lazy so unit tests of the installer never load the full service graph.
 *
 * @returns Dependencies for `installPlugin` / `uninstallPlugin`
 */
export async function createDefaultDeps(): Promise<PluginInstallerDeps> {
  const market = await import('../marketplace/marketplace.service.js');
  const installer = await import('../marketplace/marketplace-installer.service.js');
  const home = path.join(homedir(), '.crewly');
  const skillItem = async (id: string) => {
    const reg = await market.fetchRegistry();
    return reg.items.find((i: MarketplaceItem) => i.id === id && i.type === 'skill') ?? null;
  };
  return {
    fetchFile: async (rel) => {
      if (isOwnSource(rel)) return readOwnFile(rel);
      const res = await fetch(`${MARKETPLACE_CONSTANTS.PUBLIC_CDN_BASE}/${rel}`, {
        signal: AbortSignal.timeout(MARKETPLACE_CONSTANTS.GITHUB_FILE_TIMEOUT),
      });
      if (!res.ok) throw new Error(`${rel}: ${res.status} ${res.statusText}`);
      return Buffer.from(await res.arrayBuffer());
    },
    getSkillItem: async (id) => {
      const s = await skillItem(id);
      if (!s) return null;
      return {
        id: s.id,
        version: s.version,
        source: s.assets.archive ?? '',
        files: (s.metadata?.files as string[] | undefined) ?? undefined,
      };
    },
    installSkill: async (id, extras) => {
      const s = await skillItem(id);
      if (!s) return { success: false, message: `Skill ${id} is not in the registry` };
      return installer.installItem(s, { skipRefresh: true, recordExtras: extras });
    },
    updateSkill: async (id) => {
      const s = await skillItem(id);
      if (!s) return { success: false, message: `Skill ${id} is not in the registry` };
      return installer.updateItem(s, { skipRefresh: true });
    },
    uninstallSkill: (id) => installer.uninstallItemInternal(id, { skipRefresh: true }),
    loadManifest: market.loadManifest,
    saveManifest: market.saveManifest,
    refresh: installer.refreshSkillRegistrations,
    pluginsDir: path.join(home, MARKETPLACE_CONSTANTS.DIR_NAME, CREWLY_PLUGIN_CONSTANTS.INSTALL_DIR_NAME),
    dataDir: path.join(home, CREWLY_PLUGIN_CONSTANTS.DATA_DIR_NAME),
    skillsDir: getPluginSkillsDir(),
    shippedSkillExists: (id) => shippedSkillExistsInPackage(id),
    applySettings: async (id, m, prompts) => {
      const { getSharedPluginSettingsService } = await import('./plugin-settings.service.js');
      return getSharedPluginSettingsService().applyManifest(id, m, prompts);
    },
    ...(await createSidecarDeps()),
    platform: process.platform,
  };
}

/**
 * Real sidecar wiring: the shared Apps service, the machine's teams and the Cloud connection.
 * Imports are lazy so unit tests never load the Apps stack.
 *
 * @returns `publishSidecar` and `unpublishSidecar` for `PluginInstallerDeps`
 */
export async function createSidecarDeps(): Promise<Pick<PluginInstallerDeps, 'publishSidecar' | 'unpublishSidecar'>> {
  const { getDefaultSidecarDeps } = await import('./plugin-sidecar.wiring.js');
  const sidecar = await getDefaultSidecarDeps();
  return {
    publishSidecar: (_id, manifest, installDir, ctx) => publishSidecarWith(sidecar, manifest, installDir, ctx),
    unpublishSidecar: (appId) => unpublishSidecarWith(sidecar, appId),
  };
}
