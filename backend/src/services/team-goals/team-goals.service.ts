/**
 * A team's goals, as its owner sets and follows them: what the team is to
 * achieve, each with a few numbers that say how far it is.
 *
 * They are the missions and key results the machine already keeps
 * (`services/v3`), so the agents of the team get them in their prompt and
 * report on them as before. This is the plain part of that system: a goal
 * made here starts no reviews, plans no work and wakes nobody by itself
 * (it has no review schedule).
 *
 * @module services/team-goals/team-goals.service
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { getMissionsDir } from '../v3/mission-paths.js';
import { KRTrackingService } from '../v3/kr-tracking.service.js';
import { createMissionPolicy, isMissionExecutable, isValidMissionStatus, type Mission, type MissionStatus } from '../../types/v2/mission.types.js';
import { computeKRProgress, isKRConfirmed, type KeyResult, type KRStatus } from '../../types/v2/key-result.types.js';
import { atomicWriteJson } from '../../utils/file-io.utils.js';
import { TEAM_GOALS_CONSTANTS } from '../../constants.js';
import { buildGoalContract } from '../project-tickets/ticket-autopilot-contract.js';

/** One number a goal is followed by. */
export interface TeamGoalResult {
	id: string;
	title: string;
	unit: string;
	baseline: number;
	current: number;
	target: number;
	/** 0–100 */
	progress: number;
	status: KRStatus;
	updatedAt: string;
	/** How it is accepted, when the goal is a contract: a number read somewhere, a check, or a workflow's verifier. */
	accepted?: { kind: string; how: string };
	/** The owner confirmed the target and how it is accepted. */
	confirmed: boolean;
	/** At its target on a measurement someone stands behind. */
	reached: boolean;
	/** At its target, but nobody Crewly knows measured it. */
	unmeasured: boolean;
	/** Who took the latest measurement. */
	measuredBy?: string;
}

/** One goal of a team. */
export interface TeamGoal {
	id: string;
	objective: string;
	status: MissionStatus;
	/** Proposed by an agent and not approved by the owner yet. */
	proposed: boolean;
	/** Average of its results (0–100); null when it has none. */
	progress: number | null;
	results: TeamGoalResult[];
	/** Results that say how they are accepted and wait for the owner's yes. */
	toConfirm: number;
	/** Every confirmed result is reached (false without a confirmed result). */
	reached: boolean;
	createdAt: string;
	updatedAt: string;
}

/** A refusal the caller can act on. */
export class TeamGoalError extends Error {
	/**
	 * @param message - What is wrong, in words
	 * @param code - `invalid`, `not_found` or `full`
	 * @param status - HTTP status
	 */
	constructor(
		message: string,
		readonly code: 'invalid' | 'not_found' | 'full',
		readonly status: number,
	) {
		super(message);
		this.name = 'TeamGoalError';
	}
}

/** An id that is safe as a file name. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * A line of the owner's text, trimmed and checked.
 *
 * @param raw - What was sent
 * @param what - Its name in the refusal
 * @param max - Longest allowed
 * @returns The text
 * @throws TeamGoalError when it is empty, too long or no text
 */
function text(raw: unknown, what: string, max: number): string {
	const value = typeof raw === 'string' ? raw.trim() : '';
	if (!value) throw new TeamGoalError(`${what} is required`, 'invalid', 400);
	if (value.length > max) throw new TeamGoalError(`${what} is too long (at most ${max} characters)`, 'invalid', 400);
	return value;
}

/**
 * @param raw - What was sent
 * @param what - Its name in the refusal
 * @returns The number
 * @throws TeamGoalError when it is not a finite number
 */
function number(raw: unknown, what: string): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new TeamGoalError(`${what} must be a number`, 'invalid', 400);
	return raw;
}

/** Reads and changes the goals of teams. */
export class TeamGoalsService {
	private readonly results = KRTrackingService.getInstance();

	/**
	 * A team's goals, newest first; the ones that ended (done, dropped) last.
	 *
	 * @param teamId - The team
	 * @returns Its goals
	 */
	async list(teamId: string): Promise<TeamGoal[]> {
		const missions = (await this.readAll()).filter((m) => m.ownerTeamId === teamId);
		const goals = await Promise.all(missions.map((m) => this.shown(m)));
		const ended = (g: TeamGoal): number => (g.status === 'completed' || g.status === 'cancelled' ? 1 : 0);
		return goals.sort((a, b) => ended(a) - ended(b) || b.createdAt.localeCompare(a.createdAt));
	}

	/**
	 * Set a goal for a team.
	 *
	 * @param teamId - The team
	 * @param objective - What it is to achieve
	 * @returns The goal
	 */
	async create(teamId: string, objective: unknown): Promise<TeamGoal> {
		const words = text(objective, 'The goal', TEAM_GOALS_CONSTANTS.OBJECTIVE_MAX_CHARS);
		const open = (await this.list(teamId)).filter((g) => g.status === 'active' || g.status === 'paused');
		if (open.length >= TEAM_GOALS_CONSTANTS.MAX_OPEN) throw new TeamGoalError(`A team has at most ${TEAM_GOALS_CONSTANTS.MAX_OPEN} open goals`, 'full', 409);
		const now = new Date().toISOString();
		const id = `goal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		// No review schedule: following a goal must not start work (and spend) on its own.
		const policy = { ...createMissionPolicy(id, 'conservative'), executionCadence: undefined };
		const mission: Mission = { id, objective: words, ownerTeamId: teamId, successCriteria: [], currentStrategy: '', activeProjectTaskIds: [], cadence: '', policy, status: 'active', level: 'team', createdAt: now, updatedAt: now, learnings: [], keyResultIds: [] };
		await fs.mkdir(getMissionsDir(), { recursive: true });
		await atomicWriteJson(this.file(id), mission);
		return this.shown(mission);
	}

	/**
	 * Change a goal's words, or whether it is still followed.
	 *
	 * @param teamId - The team
	 * @param goalId - The goal
	 * @param change - `objective`, `status`
	 * @returns The goal
	 */
	async update(teamId: string, goalId: string, change: { objective?: unknown; status?: unknown }): Promise<TeamGoal> {
		const mission = await this.need(teamId, goalId);
		if (change.objective !== undefined) mission.objective = text(change.objective, 'The goal', TEAM_GOALS_CONSTANTS.OBJECTIVE_MAX_CHARS);
		if (change.status !== undefined) {
			if (typeof change.status !== 'string' || !isValidMissionStatus(change.status)) throw new TeamGoalError('Unknown status', 'invalid', 400);
			mission.status = change.status;
		}
		mission.updatedAt = new Date().toISOString();
		await atomicWriteJson(this.file(goalId), mission);
		return this.shown(mission);
	}

	/**
	 * Add a number the goal is followed by.
	 *
	 * @param teamId - The team
	 * @param goalId - The goal
	 * @param input - `title`, `target`, and optionally `baseline` (0) and `unit`
	 * @returns The goal with it
	 */
	async addResult(teamId: string, goalId: string, input: { title?: unknown; target?: unknown; baseline?: unknown; unit?: unknown }): Promise<TeamGoal> {
		const mission = await this.need(teamId, goalId);
		const title = text(input.title, 'The result', TEAM_GOALS_CONSTANTS.RESULT_MAX_CHARS);
		const target = number(input.target, 'The target');
		const baseline = input.baseline === undefined ? 0 : number(input.baseline, 'The starting value');
		if (baseline === target) throw new TeamGoalError('The target must differ from the starting value', 'invalid', 400);
		// The store wants a unit; a plain count has none to show.
		const unit = typeof input.unit === 'string' && input.unit.trim() ? text(input.unit, 'The unit', TEAM_GOALS_CONSTANTS.UNIT_MAX_CHARS) : TEAM_GOALS_CONSTANTS.NO_UNIT;
		if ((await this.results.listByMission(goalId)).length >= TEAM_GOALS_CONSTANTS.MAX_RESULTS) throw new TeamGoalError(`A goal has at most ${TEAM_GOALS_CONSTANTS.MAX_RESULTS} results`, 'full', 409);
		await this.results.create({ missionId: goalId, title, metricType: unit === '%' ? 'percentage' : 'number', baseline, target, unit });
		return this.shown(mission);
	}

	/**
	 * Record where a result is now, or change its target.
	 *
	 * @param teamId - The team
	 * @param goalId - The goal
	 * @param resultId - The result
	 * @param change - `current`, `target`
	 * @param by - Who says so
	 * @returns The goal
	 */
	async updateResult(teamId: string, goalId: string, resultId: string, change: { current?: unknown; target?: unknown }, by: string): Promise<TeamGoal> {
		const mission = await this.need(teamId, goalId);
		const kr = ID.test(resultId) ? await this.results.get(goalId, resultId) : null;
		if (!kr) throw new TeamGoalError('No such result', 'not_found', 404);
		if (change.target !== undefined) {
			const target = number(change.target, 'The target');
			if (target === kr.baseline) throw new TeamGoalError('The target must differ from the starting value', 'invalid', 400);
			// `current` goes along so that the status is worked out against the new target.
			await this.results.update(goalId, resultId, { target, current: kr.current });
		}
		if (change.current !== undefined) await this.results.recordMeasurement(goalId, resultId, number(change.current, 'The value'), by);
		return this.shown(mission);
	}

	/**
	 * Take a result off a goal.
	 *
	 * @param teamId - The team
	 * @param goalId - The goal
	 * @param resultId - The result
	 * @returns The goal
	 */
	async removeResult(teamId: string, goalId: string, resultId: string): Promise<TeamGoal> {
		const mission = await this.need(teamId, goalId);
		if (!ID.test(resultId) || !(await this.results.delete(goalId, resultId))) throw new TeamGoalError('No such result', 'not_found', 404);
		return this.shown(mission);
	}

	/**
	 * The owner's yes to the results of a goal that say how they are accepted.
	 *
	 * @param teamId - The team
	 * @param goalId - The goal
	 * @param by - Who confirms
	 * @returns The goal
	 * @throws TeamGoalError when no result of the goal can be confirmed
	 */
	async confirm(teamId: string, goalId: string, by: string): Promise<TeamGoal> {
		const mission = await this.need(teamId, goalId);
		const waiting = (await this.results.listByMission(goalId)).filter((kr) => kr.verification && !isKRConfirmed(kr)).map((kr) => kr.id);
		if (waiting.length === 0) throw new TeamGoalError('No result of this goal waits for a yes', 'invalid', 409);
		await this.results.confirmForMission(goalId, by, waiting);
		return this.shown(mission);
	}

	/** @param id - A goal's id (checked) @returns Its file */
	private file(id: string): string {
		return path.join(getMissionsDir(), `${id}.json`);
	}

	/**
	 * @param teamId - The team that must own it
	 * @param goalId - The goal
	 * @returns The stored goal
	 * @throws TeamGoalError when that team has no such goal
	 */
	private async need(teamId: string, goalId: string): Promise<Mission> {
		const mission = ID.test(goalId) ? await this.read(this.file(goalId)) : null;
		if (!mission || mission.ownerTeamId !== teamId) throw new TeamGoalError('No such goal', 'not_found', 404);
		return mission;
	}

	/** @param file - A mission's file @returns It, or null when it cannot be read */
	private async read(file: string): Promise<Mission | null> {
		try {
			return JSON.parse(await fs.readFile(file, 'utf-8')) as Mission;
		} catch {
			return null;
		}
	}

	/** @returns Every stored mission that can be read */
	private async readAll(): Promise<Mission[]> {
		const dir = getMissionsDir();
		const names = await fs.readdir(dir).catch(() => [] as string[]);
		const all = await Promise.all(names.filter((n) => n.endsWith('.json')).map((n) => this.read(path.join(dir, n))));
		return all.filter((m): m is Mission => m !== null && typeof m.objective === 'string');
	}

	/**
	 * @param mission - A stored goal
	 * @returns It as the owner reads it, with its results
	 */
	private async shown(mission: Mission): Promise<TeamGoal> {
		const rows = (await this.results.listByMission(mission.id)).sort((a: KeyResult, b: KeyResult) => a.createdAt.localeCompare(b.createdAt));
		const contract = new Map(buildGoalContract({ id: mission.id, objective: mission.objective }, rows).keyResults.map((kr) => [kr.id, kr]));
		const results = rows.map((kr): TeamGoalResult => ({
			id: kr.id,
			title: kr.title,
			unit: kr.unit === TEAM_GOALS_CONSTANTS.NO_UNIT ? '' : kr.unit,
			baseline: kr.baseline,
			current: kr.current,
			target: kr.target,
			progress: Math.round(computeKRProgress(kr)),
			status: kr.status,
			updatedAt: kr.updatedAt,
			...(kr.verification ? { accepted: { kind: kr.verification.kind, how: kr.verification.how } } : {}),
			confirmed: contract.get(kr.id)?.confirmed ?? false,
			reached: contract.get(kr.id)?.reached ?? false,
			unmeasured: contract.get(kr.id)?.unmeasured ?? false,
			...(contract.get(kr.id)?.measuredBy ? { measuredBy: contract.get(kr.id)!.measuredBy } : {}),
		}));
		const agreed = results.filter((r) => r.confirmed);
		return {
			id: mission.id,
			objective: mission.objective,
			status: mission.status,
			proposed: mission.status === 'active' && !isMissionExecutable(mission),
			progress: results.length ? Math.round(results.reduce((sum, r) => sum + r.progress, 0) / results.length) : null,
			results,
			toConfirm: results.filter((r) => r.accepted && !r.confirmed).length,
			reached: agreed.length > 0 && agreed.every((r) => r.reached),
			createdAt: mission.createdAt,
			updatedAt: mission.updatedAt ?? mission.createdAt,
		};
	}
}
