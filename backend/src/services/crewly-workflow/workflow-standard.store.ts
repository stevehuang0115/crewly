/**
 * Where standard packs are kept, and the only code that writes them
 * (specs/2026-12-28-crewly-workflow-standard.md).
 *
 * A pack is one folder per team and workflow:
 * - `<project>/.crewly/standards/<team id>/<workflow id>/` when the team works on exactly one project,
 * - `<crewly home>/standards/<team id>/<workflow id>/` otherwise.
 *
 * In it: `standard.yaml` (criteria, examples, anchors, version, who confirmed),
 * and the agents' own `exemplars/` and `calibration/` folders.
 *
 * @module services/crewly-workflow/workflow-standard.store
 */

import { mkdir, readFile } from 'fs/promises';
import path from 'path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { atomicWriteFile, withOperationLock } from '../../utils/file-io.utils.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { confirmationHolds, confirmedPartOf, readStandardContent, standardStateOf } from './workflow-standard.js';
import type { StandardPack, WorkflowDefinition, WorkflowStandardState } from './workflow.types.js';

/** File name of a pack inside its folder. */
export const STANDARD_FILE_NAME = 'standard.yaml';
/** Folder of the packs under a project's `.crewly` or under the Crewly home. */
export const STANDARDS_DIR_NAME = 'standards';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** What the store needs from outside. */
export interface WorkflowStandardStoreDeps {
  /** Folders of the projects a team works on. Without it every pack is kept under the Crewly home. */
  projectPathsOf?(teamId: string): Promise<string[]>;
  /** The Crewly home (default: the real one). */
  homeDir?: string;
  now?: () => Date;
}

/** A pack could not be saved or confirmed; `code` says why. */
export class WorkflowStandardError extends Error {
  constructor(
    public readonly code: 'no-pack-needed' | 'bad-id' | 'not-complete' | 'nothing-to-confirm',
    message: string,
    public readonly state?: WorkflowStandardState,
  ) {
    super(message);
    this.name = 'WorkflowStandardError';
  }
}

/** Reads and writes the standard packs of this machine. */
export class WorkflowStandardStore {
  constructor(private readonly deps: WorkflowStandardStoreDeps = {}) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /**
   * The folder a team's pack for a workflow is kept in.
   *
   * @param workflowId - The workflow
   * @param teamId - The team
   * @returns Absolute path
   */
  async folderOf(workflowId: string, teamId: string): Promise<string> {
    if (!SAFE_ID.test(workflowId) || !SAFE_ID.test(teamId)) throw new WorkflowStandardError('bad-id', 'The workflow id or the team id cannot be used as a folder name');
    const projects = this.deps.projectPathsOf ? await this.deps.projectPathsOf(teamId).catch(() => []) : [];
    const base = projects.length === 1 ? path.join(projects[0], '.crewly') : this.deps.homeDir ?? getCrewlyHomePath();
    return path.join(base, STANDARDS_DIR_NAME, teamId, workflowId);
  }

  private async load(folder: string): Promise<StandardPack | undefined> {
    let text: string;
    try {
      text = await readFile(path.join(folder, STANDARD_FILE_NAME), 'utf8');
    } catch {
      return undefined;
    }
    try {
      const raw = parseYaml(text) as Partial<StandardPack> | null;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      return {
        ...raw,
        schemaVersion: 1,
        workflowId: String(raw.workflowId ?? ''),
        teamId: String(raw.teamId ?? ''),
        version: typeof raw.version === 'number' ? raw.version : 0,
        status: raw.status === 'confirmed' ? 'confirmed' : 'draft',
        criteria: Array.isArray(raw.criteria) ? raw.criteria : [],
        exemplars: Array.isArray(raw.exemplars) ? raw.exemplars : [],
        anchors: Array.isArray(raw.anchors) ? raw.anchors : [],
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      };
    } catch {
      // A file that is not YAML is a pack nobody can use: the state says it is missing.
      return undefined;
    }
  }

  /**
   * Where a workflow's standard stands for a team.
   *
   * @param def - A valid workflow
   * @param teamId - The team
   * @returns The state; `not-needed` or `in-file` when the workflow keeps no pack
   */
  async state(def: WorkflowDefinition, teamId: string): Promise<WorkflowStandardState> {
    if (def.schemaVersion !== 2 || def.standard?.kind !== 'exemplars') return standardStateOf(def, undefined, this.now());
    const folder = await this.folderOf(def.id, teamId);
    return standardStateOf(def, await this.load(folder), this.now(), folder);
  }

  /**
   * Saves the criteria, examples and anchors of a team's pack. What cannot be
   * read is left out and named in the returned state, so a pack can be built
   * up over several saves. A change to what the owner confirmed makes the
   * pack a draft again.
   *
   * @param def - A valid workflow with a standard of kind `exemplars`
   * @param teamId - The team
   * @param raw - The content: `{ criteria, exemplars, anchors, source? }`
   * @param by - Who saves it, for the record
   * @returns The state after the save
   */
  async save(def: WorkflowDefinition, teamId: string, raw: unknown, by: string): Promise<WorkflowStandardState> {
    if (def.schemaVersion !== 2 || def.standard?.kind !== 'exemplars') {
      throw new WorkflowStandardError('no-pack-needed', 'This workflow keeps no standard pack: its standard is the list of checks in the file');
    }
    const folder = await this.folderOf(def.id, teamId);
    const file = path.join(folder, STANDARD_FILE_NAME);
    return withOperationLock(file, async () => {
      const before = await this.load(folder);
      const content = readStandardContent(def, raw);
      const at = this.now().toISOString();
      const pack: StandardPack = {
        schemaVersion: 1,
        workflowId: def.id,
        teamId,
        version: (before?.version ?? 0) + 1,
        status: 'draft',
        criteria: content.criteria,
        exemplars: content.exemplars,
        anchors: content.anchors,
        source: { ...(content.source ?? {}), by: content.source?.by ?? by, at: content.source?.at ?? at },
        ...(before?.confirmed ? { confirmed: before.confirmed } : {}),
        updatedAt: at,
      };
      const keeps = before?.status === 'confirmed' && def.standard?.confirm !== 'every-version' && content.problems.length === 0 && confirmationHolds(pack);
      if (keeps) pack.status = 'confirmed';
      else delete pack.confirmed;
      await mkdir(folder, { recursive: true });
      await atomicWriteFile(file, stringifyYaml(pack));
      const state = standardStateOf(def, pack, this.now(), folder);
      // Problems of what was sent, not only of what could be kept.
      const told: WorkflowStandardState = content.problems.length > 0 ? { ...state, state: 'incomplete', canRun: false, problems: content.problems } : state;
      return told;
    });
  }

  /**
   * Records the owner's yes to a team's pack as it is now.
   *
   * @param def - A valid workflow with a standard of kind `exemplars`
   * @param teamId - The team
   * @param by - Fingerprint of the owner's credential
   * @returns The state after it
   */
  async confirm(def: WorkflowDefinition, teamId: string, by: string): Promise<WorkflowStandardState> {
    if (def.schemaVersion !== 2 || def.standard?.kind !== 'exemplars') {
      throw new WorkflowStandardError('no-pack-needed', 'This workflow keeps no standard pack: there is nothing to confirm');
    }
    const folder = await this.folderOf(def.id, teamId);
    const file = path.join(folder, STANDARD_FILE_NAME);
    return withOperationLock(file, async (): Promise<WorkflowStandardState> => {
      const pack = await this.load(folder);
      if (!pack) throw new WorkflowStandardError('nothing-to-confirm', 'This team has no standard pack for this workflow yet');
      const current = standardStateOf(def, pack, this.now(), folder);
      if (current.state === 'incomplete') throw new WorkflowStandardError('not-complete', 'The pack is not complete, so it cannot be confirmed', current);
      if (current.state === 'ready') return current;
      const next: StandardPack = { ...pack, status: 'confirmed', confirmed: { version: pack.version, by, at: this.now().toISOString(), ...confirmedPartOf(pack) } };
      await atomicWriteFile(file, stringifyYaml(next));
      return standardStateOf(def, next, this.now(), folder);
    });
  }
}
