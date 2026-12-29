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
import { atomicWriteFile, atomicWriteJson, safeReadJson, withOperationLock } from '../../utils/file-io.utils.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { STANDARD_DEFAULT_CALIBRATION_ROUNDS, STANDARD_MAX_ITEMS, compareCalibration, confirmationHolds, confirmedPartOf, readStandardContent, standardStateOf, type CalibrationMiss } from './workflow-standard.js';
import { FEEDBACK_KEPT, summarizeFeedback } from './workflow-standard-feedback.js';
import type { StandardFeedback, StandardPack, WorkflowDefinition, WorkflowStandardState } from './workflow.types.js';

/** File name of a pack inside its folder. */
export const STANDARD_FILE_NAME = 'standard.yaml';
/** Folder of the packs under a project's `.crewly` or under the Crewly home. */
export const STANDARDS_DIR_NAME = 'standards';
/** The calibration records, beside the pack. */
export const CALIBRATION_FILE_NAME = 'calibration.json';
/** The owner's decisions on finished work, beside the pack. */
export const FEEDBACK_FILE_NAME = 'feedback.json';
/** Most calibration tries kept in the file. */
export const CALIBRATION_ATTEMPTS_KEPT = 200;

/** One try of a verifier at calibration. */
export interface CalibrationAttempt {
  packVersion: number;
  by: string;
  at: string;
  round: number;
  passed: boolean;
  missed: CalibrationMiss[];
}

/** What a verifier is told about a try. */
export interface CalibrationResult {
  passed: boolean;
  round: number;
  maxRounds: number;
  triesLeft: number;
  missed: CalibrationMiss[];
  packVersion: number;
  /** A passing record already existed; nothing was written */
  already?: boolean;
}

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
    public readonly code: 'no-pack-needed' | 'bad-id' | 'not-complete' | 'nothing-to-confirm' | 'not-confirmed' | 'bad-scores' | 'out-of-tries',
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
    const pack = await this.load(folder);
    const state = standardStateOf(def, pack, this.now(), folder);
    if (!pack) return state;
    const entries = await this.feedback(folder);
    return entries.length > 0 ? { ...state, feedback: summarizeFeedback(def, entries, pack.version) } : state;
  }

  /** The owner's decisions kept in a pack folder, oldest first. */
  private async feedback(folder: string): Promise<StandardFeedback[]> {
    const raw = await safeReadJson<{ feedback?: StandardFeedback[] }>(path.join(folder, FEEDBACK_FILE_NAME), {});
    return Array.isArray(raw.feedback) ? raw.feedback.filter((f) => f && typeof f === 'object' && typeof f.runId === 'string' && (f.verdict === 'accepted' || f.verdict === 'rejected')) : [];
  }

  /**
   * Keeps the owner's decision on a finished piece beside the team's pack, so
   * later runs are briefed with it. With `keep`, an accepted piece also
   * becomes a good example of the pack: the criteria and the examples with a
   * known score stay as the owner confirmed them, so the confirmation holds
   * and verifiers calibrated on the pack stay calibrated.
   *
   * @param def - A workflow whose standard is a pack
   * @param teamId - The team
   * @param input - The decision, who recorded it, and the run's score at the time
   * @returns The kept decision, whether the piece became a good example, and the state after it
   * @throws WorkflowStandardError `no-pack-needed`, or `nothing-to-confirm` when the team has no pack
   */
  async addFeedback(
    def: WorkflowDefinition,
    teamId: string,
    input: Omit<StandardFeedback, 'id' | 'at' | 'packVersion'> & { keep?: boolean },
  ): Promise<{ feedback: StandardFeedback; kept: boolean; state: WorkflowStandardState }> {
    if (def.schemaVersion !== 2 || def.standard?.kind !== 'exemplars') {
      throw new WorkflowStandardError('no-pack-needed', 'This workflow keeps no standard pack: the decision is kept with the run only');
    }
    const folder = await this.folderOf(def.id, teamId);
    const file = path.join(folder, STANDARD_FILE_NAME);
    const { keep, ...rest } = input;
    const result = await withOperationLock(file, async () => {
      const pack = await this.load(folder);
      if (!pack) throw new WorkflowStandardError('nothing-to-confirm', 'This team has no standard pack for this workflow yet');
      const at = this.now().toISOString();
      const feedback: StandardFeedback = { ...rest, id: `fb-${this.now().getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, at, packVersion: pack.version };
      const all = [...(await this.feedback(folder)), feedback].slice(-FEEDBACK_KEPT);
      await mkdir(folder, { recursive: true });
      await atomicWriteJson(path.join(folder, FEEDBACK_FILE_NAME), { schemaVersion: 1, feedback: all });

      // A good example more. Not with `confirm: every-version` (it would undo the owner's yes),
      // not for a decision an agent passed on, and not twice for the same link.
      let kept = false;
      const canKeep =
        keep === true && !feedback.relayed && feedback.verdict === 'accepted' && !!feedback.title && !!feedback.ref &&
        def.standard?.confirm !== 'every-version' && pack.exemplars.length < STANDARD_MAX_ITEMS && !pack.exemplars.some((e) => e.ref === feedback.ref);
      if (canKeep) {
        const ids = new Set([...pack.exemplars.map((e) => e.id), ...pack.anchors.map((a) => a.id), ...pack.criteria.map((c) => c.id)]);
        let n = pack.exemplars.length + 1;
        while (ids.has(`owner-${n}`)) n += 1;
        const next: StandardPack = {
          ...pack,
          version: pack.version + 1,
          exemplars: [...pack.exemplars, { id: `owner-${n}`, title: feedback.title!, ref: feedback.ref!, why: feedback.note || `Accepted by the owner on ${at.slice(0, 10)}.` }],
          updatedAt: at,
        };
        await atomicWriteFile(file, stringifyYaml(next));
        kept = true;
        return { feedback, kept, from: pack.version, to: next.version };
      }
      return { feedback, kept, from: pack.version, to: pack.version };
    });
    // What the verifiers proved (their scores of the known examples) is unchanged: carry it to the new version.
    if (result.kept) {
      const calibration = path.join(folder, CALIBRATION_FILE_NAME);
      await withOperationLock(calibration, async () => {
        const attempts = await this.attempts(folder);
        const carried = attempts.filter((a) => a.packVersion === result.from && a.passed).map((a) => ({ ...a, packVersion: result.to }));
        if (carried.length > 0) await atomicWriteJson(calibration, { schemaVersion: 1, attempts: [...attempts, ...carried].slice(-CALIBRATION_ATTEMPTS_KEPT) });
      });
    }
    return { feedback: result.feedback, kept: result.kept, state: await this.state(def, teamId) };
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

  /** The calibration records of a pack folder. */
  private async attempts(folder: string): Promise<CalibrationAttempt[]> {
    const raw = await safeReadJson<{ attempts?: CalibrationAttempt[] }>(path.join(folder, CALIBRATION_FILE_NAME), {});
    return Array.isArray(raw.attempts) ? raw.attempts : [];
  }

  /**
   * Who is calibrated on the pack as it is now.
   *
   * @param def - Workflow
   * @param teamId - Team
   * @returns The pack version and the verifiers with a passing record on it
   */
  async calibrationOf(def: WorkflowDefinition, teamId: string): Promise<{ packVersion: number; calibrated: Array<{ by: string; at: string }> }> {
    if (def.schemaVersion !== 2 || def.standard?.kind !== 'exemplars') return { packVersion: 0, calibrated: [] };
    const folder = await this.folderOf(def.id, teamId);
    const pack = await this.load(folder);
    if (!pack) return { packVersion: 0, calibrated: [] };
    const passed = (await this.attempts(folder)).filter((a) => a.packVersion === pack.version && a.passed);
    return { packVersion: pack.version, calibrated: passed.map((a) => ({ by: a.by, at: a.at })) };
  }

  /**
   * A verifier hands in its scores of the pack's examples with a known
   * score. Crewly compares, counts the try and keeps the record; the known
   * scores are never part of the answer.
   *
   * @param def - Workflow
   * @param teamId - Team
   * @param scores - `{ <example id>: <score> }`
   * @param by - Who scored (from the caller's identity)
   * @returns The result of this try
   * @throws WorkflowStandardError when the pack is not confirmed, the scores are unusable, or the tries are used up
   */
  async calibrate(def: WorkflowDefinition, teamId: string, scores: unknown, by: string): Promise<CalibrationResult> {
    if (def.schemaVersion !== 2 || def.standard?.kind !== 'exemplars') {
      throw new WorkflowStandardError('no-pack-needed', 'This workflow keeps no standard pack: there is nothing to calibrate against');
    }
    const folder = await this.folderOf(def.id, teamId);
    const file = path.join(folder, CALIBRATION_FILE_NAME);
    return withOperationLock(file, async (): Promise<CalibrationResult> => {
      const pack = await this.load(folder);
      const state = standardStateOf(def, pack, this.now(), folder);
      if (!pack || state.state !== 'ready') throw new WorkflowStandardError('not-confirmed', 'The standard pack is not confirmed by the owner yet, so nobody can calibrate against it', state);
      const maxRounds = def.calibration?.maxRounds ?? STANDARD_DEFAULT_CALIBRATION_ROUNDS;
      const all = await this.attempts(folder);
      const mine = all.filter((a) => a.packVersion === pack.version && a.by === by);
      const done = mine.find((a) => a.passed);
      if (done) return { passed: true, round: done.round, maxRounds, triesLeft: 0, missed: [], packVersion: pack.version, already: true };
      if (mine.length >= maxRounds) {
        throw new WorkflowStandardError(
          'out-of-tries',
          def.calibration?.onFail === 'fail'
            ? `${by} is not calibrated after ${maxRounds} ${maxRounds === 1 ? 'try' : 'tries'}: end the run as failed and report it to the owner`
            : `${by} is not calibrated after ${maxRounds} ${maxRounds === 1 ? 'try' : 'tries'}: stop and ask the owner to look at the examples and the criteria`,
        );
      }
      const compared = compareCalibration(def, pack.anchors, scores);
      if (compared.problems.length > 0) throw new WorkflowStandardError('bad-scores', `These scores cannot be compared: ${compared.problems.join('; ')}`);
      const round = mine.length + 1;
      const attempt: CalibrationAttempt = { packVersion: pack.version, by, at: this.now().toISOString(), round, passed: compared.passed, missed: compared.missed };
      await mkdir(folder, { recursive: true });
      await atomicWriteJson(file, { schemaVersion: 1, attempts: [...all, attempt].slice(-CALIBRATION_ATTEMPTS_KEPT) });
      return { passed: compared.passed, round, maxRounds, triesLeft: compared.passed ? 0 : maxRounds - round, missed: compared.missed, packVersion: pack.version };
    });
  }
}
