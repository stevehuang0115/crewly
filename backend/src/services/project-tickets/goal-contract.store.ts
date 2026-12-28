/**
 * Reads and writes a project's goal contract in the OKR store
 * (specs/2026-12-28-goal-contract.md): the project's active missions and
 * their key results.
 *
 * @module services/project-tickets/goal-contract.store
 */

import * as path from 'path';
import { promises as fs } from 'fs';
import { TICKET_AUTOPILOT_CONSTANTS } from '../../constants.js';
import { atomicWriteJson, safeReadJson } from '../../utils/file-io.utils.js';
import { isMission, type Mission } from '../../types/v2/mission.types.js';
import { readKRVerification, isKRConfirmed, type KeyResult, type KRVerification } from '../../types/v2/key-result.types.js';
import { getMissionsDir } from '../v3/mission-paths.js';
import { KRTrackingService } from '../v3/kr-tracking.service.js';
import { ProjectTicketError } from './project-ticket.service.js';
import { activeProjectMissions } from './ticket-autopilot-goal.js';
import { buildGoalContract, viewContract, type ContractTicket, type ContractView } from './ticket-autopilot-contract.js';

/** One proposed key result, checked. */
export interface ProposedKeyResult {
  title: string;
  baseline: number;
  target: number;
  unit: string;
  verification: KRVerification;
}

/** A checked proposal. */
export interface KeyResultsProposal {
  objective: string;
  keyResults: ProposedKeyResult[];
}

/** What the store needs of a project. */
export interface ContractProject {
  id: string;
  name: string;
}

/** The subset of the KR service the store uses. */
export type ContractKRs = Pick<KRTrackingService, 'listByMission' | 'create' | 'delete' | 'confirmForMission'>;

/** Dependencies (all optional; defaults are the real stores). */
export interface GoalContractStoreDeps {
  missionsDir?: () => string;
  krs?: () => ContractKRs;
  /** Records a measurement (default: the OKR store) */
  measure?: (missionId: string, krId: string, value: number, source: string, note: string, by: string) => Promise<unknown>;
  now?: () => Date;
}

/** Source written on a measurement that came from a workflow run's verdict. */
export const WORKFLOW_RUN_MEASUREMENT_SOURCE = 'workflow-run';

/** One key result a workflow run's score was written to. */
export interface WorkflowScoreWrite {
  missionId: string;
  krId: string;
  title: string;
  value: number;
}

/**
 * Check a proposal an agent sent.
 *
 * @param raw - Request body
 * @returns The proposal
 * @throws ProjectTicketError(400) naming everything that is wrong
 */
export function readKeyResultsProposal(raw: unknown): KeyResultsProposal {
  const C = TICKET_AUTOPILOT_CONSTANTS;
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const objective = typeof b.objective === 'string' ? b.objective.replace(/\s+/g, ' ').trim() : '';
  const list = Array.isArray(b.keyResults) ? b.keyResults : [];
  const problems: string[] = [];
  if (list.length === 0) problems.push('keyResults is required: one to ' + C.CONTRACT_MAX_PROPOSED + ' key results');
  if (list.length > C.CONTRACT_MAX_PROPOSED) problems.push(`at most ${C.CONTRACT_MAX_PROPOSED} key results; pick the ones that say the goal is reached`);
  const keyResults: ProposedKeyResult[] = [];
  const seen = new Set<string>();
  list.slice(0, C.CONTRACT_MAX_PROPOSED).forEach((item, i) => {
    const n = `keyResults[${i}]`;
    const o = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const title = typeof o.title === 'string' ? o.title.replace(/\s+/g, ' ').trim() : '';
    const unit = typeof o.unit === 'string' ? o.unit.replace(/\s+/g, ' ').trim() : '';
    if (!title) problems.push(`${n}.title is required`);
    else if (title.length > 200) problems.push(`${n}.title is longer than 200 characters`);
    else if (seen.has(title.toLowerCase())) problems.push(`${n}.title repeats another key result`);
    seen.add(title.toLowerCase());
    if (typeof o.baseline !== 'number' || !Number.isFinite(o.baseline)) problems.push(`${n}.baseline must be a number: where it is now`);
    if (typeof o.target !== 'number' || !Number.isFinite(o.target)) problems.push(`${n}.target must be a number`);
    if (typeof o.baseline === 'number' && o.baseline === o.target) problems.push(`${n}: baseline and target are the same, so it is already reached`);
    if (!unit) problems.push(`${n}.unit is required (visitors, %, videos, points)`);
    const v = readKRVerification(o.verify ?? o.verification);
    if (!v.value) problems.push(...v.errors.map((e) => `${n}: ${e.replace(/^verification\b/, 'verify')}`));
    if (title && unit && v.value && typeof o.baseline === 'number' && typeof o.target === 'number') {
      keyResults.push({ title, baseline: o.baseline, target: o.target, unit, verification: v.value });
    }
  });
  if (problems.length > 0) throw new ProjectTicketError(400, `The key results were not saved: ${problems.join('; ')}`);
  return { objective, keyResults };
}

/** The project's goal contract in the OKR store. */
export class GoalContractStore {
  constructor(private readonly deps: GoalContractStoreDeps = {}) {}

  private dir(): string {
    return this.deps.missionsDir ? this.deps.missionsDir() : getMissionsDir();
  }

  private krs(): ContractKRs {
    return this.deps.krs ? this.deps.krs() : KRTrackingService.getInstance();
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /** The project's active missions, oldest first. */
  private async missions(projectId: string): Promise<Mission[]> {
    let files: string[] = [];
    try {
      files = (await fs.readdir(this.dir())).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    const all: Mission[] = [];
    for (const f of files.sort()) {
      const m = await safeReadJson<unknown>(path.join(this.dir(), f), null);
      if (isMission(m)) all.push(m);
    }
    return activeProjectMissions(all, projectId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Write a workflow run's score into the key results that are accepted by
   * that workflow (`verify.kind: workflow`, same `workflowId`).
   *
   * - With `minScore`, the key result counts runs: a run that scored at
   *   least that adds one, once per run.
   * - Without it, the key result is the score of the latest run.
   *
   * @param projectIds - Projects of the team that ran the workflow
   * @param run - The run (id, workflow)
   * @param score - The run's score
   * @param by - The verifier whose verdict it is
   * @returns What was written
   */
  async recordWorkflowScore(projectIds: readonly string[], run: { runId: string; workflowId: string }, score: number, by: string): Promise<WorkflowScoreWrite[]> {
    const measure =
      this.deps.measure ?? ((missionId: string, krId: string, value: number, source: string, note: string, who: string) => KRTrackingService.getInstance().recordMeasurement(missionId, krId, value, source, note, who));
    const written: WorkflowScoreWrite[] = [];
    const mark = `run ${run.runId}`;
    for (const projectId of new Set(projectIds)) {
      for (const m of await this.missions(projectId)) {
        for (const kr of await this.krs().listByMission(m.id)) {
          const v = kr.verification;
          if (v?.kind !== 'workflow' || v.workflowId !== run.workflowId) continue;
          let value: number;
          if (typeof v.minScore === 'number') {
            if (score < v.minScore) continue;
            // One run counts once, however many verdicts it gets.
            if (kr.measurements.some((x) => x.source === WORKFLOW_RUN_MEASUREMENT_SOURCE && typeof x.note === 'string' && x.note.startsWith(mark))) continue;
            value = kr.current + 1;
          } else {
            value = score;
          }
          await measure(m.id, kr.id, value, WORKFLOW_RUN_MEASUREMENT_SOURCE, `${mark} of ${run.workflowId} scored ${score}`, by);
          written.push({ missionId: m.id, krId: kr.id, title: kr.title, value });
        }
      }
    }
    return written;
  }

  /**
   * Where the project's contract stands.
   *
   * @param project - Project
   * @param tickets - Its tickets (to tell who worked on a key result)
   * @returns The view; state `none` when the project has no goal in the OKR store
   */
  async viewOf(project: ContractProject, tickets: readonly ContractTicket[] = []): Promise<ContractView> {
    const goals = [];
    for (const m of await this.missions(project.id)) {
      goals.push(buildGoalContract({ id: m.id, objective: m.objective }, await this.krs().listByMission(m.id), tickets));
    }
    return viewContract(goals);
  }

  /**
   * Save proposed key results on the project's goal. Confirmed key results
   * stay; the earlier unconfirmed ones are replaced by this proposal.
   *
   * @param project - Project
   * @param proposal - Checked proposal
   * @param by - Who proposes (session name)
   * @param teamId - Team that owns the goal when one has to be created
   * @returns The goal and the key results now waiting for the owner
   * @throws ProjectTicketError(400) when there is no goal yet and none was given
   */
  async propose(project: ContractProject, proposal: KeyResultsProposal, by: string, teamId: string): Promise<{ missionId: string; objective: string; keyResults: KeyResult[] }> {
    const existing = await this.missions(project.id);
    let mission = existing[0];
    if (!mission) {
      if (!proposal.objective) throw new ProjectTicketError(400, 'objective is required: this project has no goal in the OKR store yet, so say the goal in one sentence');
      const at = this.now().toISOString();
      const id = `goal-${project.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)}-${this.now().getTime()}`;
      const created = {
        id,
        objective: proposal.objective.slice(0, 500),
        ownerTeamId: teamId,
        projectId: project.id,
        level: 'project',
        status: 'active',
        successCriteria: [],
        activeProjectTaskIds: [],
        currentStrategy: '',
        createdAt: at,
        updatedAt: at,
        createdBy: by,
      };
      await fs.mkdir(this.dir(), { recursive: true });
      await atomicWriteJson(path.join(this.dir(), `${id}.json`), created);
      mission = created as unknown as Mission;
    }
    const krs = this.krs();
    const current = await krs.listByMission(mission.id);
    const kept = new Set<string>();
    for (const kr of current) {
      if (isKRConfirmed(kr)) kept.add(kr.title.replace(/\s+/g, ' ').trim().toLowerCase());
      else await krs.delete(mission.id, kr.id);
    }
    const saved: KeyResult[] = [];
    for (const p of proposal.keyResults) {
      if (kept.has(p.title.toLowerCase())) continue;
      saved.push(
        await krs.create({
          missionId: mission.id,
          title: p.title,
          metricType: 'number',
          baseline: p.baseline,
          target: p.target,
          unit: p.unit,
          measurementSource: 'manual',
          verification: p.verification,
        }),
      );
    }
    return { missionId: mission.id, objective: mission.objective, keyResults: saved };
  }

  /**
   * Record the owner's yes to a goal's key results.
   *
   * @param missionId - Goal
   * @param by - Who confirmed
   * @param only - Just these key results
   * @returns How many were confirmed
   */
  async confirm(missionId: string, by: string, only?: readonly string[]): Promise<number> {
    return (await this.krs().confirmForMission(missionId, by, only)).confirmed.length;
  }
}
