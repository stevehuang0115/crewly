/**
 * A team's own facts, for the owner to read and change from anywhere:
 *
 * - `GET /api/teams/:id/profile`: name, description, lead(s), the team above
 *   it, its members by name, and the teams it could be put under
 * - `POST /api/teams/:id/profile { name?, description?, parentTeamId? }`: owner
 *   only; changes those and nothing else. Who leads the team has its own route
 *   (`POST /api/teams/:id/lead`).
 *
 * The portal reaches both over the relay. `PUT /api/teams/:id` stays off it:
 * that one also takes members, prompts and permission levels.
 *
 * @module controllers/team/team-profile.controller
 */

import type { Request, Response } from 'express';
import type { ApiContext } from '../types.js';
import type { Team } from '../../types/index.js';
import { CREWLY_CONSTANTS, TEAM_PROFILE_CONSTANTS } from '../../constants.js';
import { rejectNonOwner } from '../../middleware/caller-identity.middleware.js';
import { getTeamLeadIds } from '../../utils/team.utils.js';
import { updateTeam } from './team.controller.js';

/** What the owner may change here. */
export interface TeamProfileChange {
	name?: string;
	description?: string;
	parentTeamId?: string | null;
}

/**
 * The teams under a team, at any depth, and the team itself.
 *
 * @param teams - All teams
 * @param id - The team
 * @returns Their ids
 */
export function teamAndBelow(teams: readonly Team[], id: string): Set<string> {
	const out = new Set([id]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const t of teams) {
			if (t.parentTeamId && out.has(t.parentTeamId) && !out.has(t.id)) {
				out.add(t.id);
				grew = true;
			}
		}
	}
	return out;
}

/**
 * Checks what was sent.
 *
 * @param body - Request body
 * @param team - The team as it is
 * @param teams - All teams
 * @returns The change (only fields that were sent), or why not
 */
export function parseTeamProfile(body: unknown, team: Team, teams: readonly Team[]): { change: TeamProfileChange } | { error: string; code: string } {
	const sent = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
	const change: TeamProfileChange = {};
	if (sent.name !== undefined) {
		const name = typeof sent.name === 'string' ? sent.name.replace(/\s+/g, ' ').trim() : '';
		if (!name || name.length > TEAM_PROFILE_CONSTANTS.MAX_NAME) return { error: `A team name has 1 to ${TEAM_PROFILE_CONSTANTS.MAX_NAME} characters`, code: 'bad_name' };
		if (teams.some((t) => t.id !== team.id && t.name.trim().toLowerCase() === name.toLowerCase())) return { error: `Another team is already called "${name}"`, code: 'name_taken' };
		change.name = name;
	}
	if (sent.description !== undefined) {
		if (typeof sent.description !== 'string' || sent.description.length > TEAM_PROFILE_CONSTANTS.MAX_DESCRIPTION) return { error: `A description has at most ${TEAM_PROFILE_CONSTANTS.MAX_DESCRIPTION} characters`, code: 'bad_description' };
		change.description = sent.description.trim();
	}
	if (sent.parentTeamId !== undefined) {
		if (sent.parentTeamId !== null && typeof sent.parentTeamId !== 'string') return { error: 'parentTeamId is a team id, or null', code: 'bad_parent' };
		if (sent.parentTeamId && (!teams.some((t) => t.id === sent.parentTeamId) || teamAndBelow(teams, team.id).has(sent.parentTeamId))) return { error: 'A team cannot be put under itself, a team below it, or a team that is not here', code: 'bad_parent' };
		change.parentTeamId = sent.parentTeamId || null;
	}
	if (Object.keys(change).length === 0) return { error: 'Send name, description or parentTeamId', code: 'nothing' };
	return { change };
}

const find = async (context: ApiContext, id: string): Promise<{ team: Team | undefined; teams: Team[] }> => {
	const teams = await context.storageService.getTeams();
	// The orchestrator's own team is the machine's, not one the owner made.
	return { teams, team: id === CREWLY_CONSTANTS.AGENT_IDS.ORCHESTRATOR_ID ? undefined : teams.find((t) => t.id === id) };
};

/**
 * GET /api/teams/:id/profile
 *
 * @param req - Request
 * @param res - `{ success, data: { id, name, description, parentTeamId, leads, members, parents } }`
 */
export async function getTeamProfile(this: ApiContext, req: Request, res: Response): Promise<void> {
	try {
		const { team, teams } = await find(this, String(req.params.id));
		if (!team) {
			res.status(404).json({ success: false, error: 'Team not found', code: 'not_found' });
			return;
		}
		const leads = new Set(getTeamLeadIds(team));
		const members = (team.members ?? []).filter((m) => m.sessionName);
		const below = teamAndBelow(teams, team.id);
		res.json({
			success: true,
			data: {
				id: team.id,
				name: team.name,
				description: team.description ?? '',
				parentTeamId: team.parentTeamId ?? null,
				leads: members.filter((m) => leads.has(m.id)).map((m) => m.sessionName),
				members: members.map((m) => ({ session: m.sessionName, name: m.name, role: m.role })),
				parents: teams.filter((t) => !below.has(t.id) && !t.archived && t.id !== CREWLY_CONSTANTS.AGENT_IDS.ORCHESTRATOR_ID).map((t) => ({ id: t.id, name: t.name })),
			},
		});
	} catch (err) {
		res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err), code: 'failed' });
	}
}

/**
 * POST /api/teams/:id/profile: owner only. The save goes the way every team
 * edit goes (`updateTeam`), so it is in the activity log and the team's Slack
 * channel follows a new name.
 *
 * @param req - Body {@link TeamProfileChange}
 * @param res - The saved team; a refusal names a `code`
 */
export async function setTeamProfile(this: ApiContext, req: Request, res: Response): Promise<void> {
	if (rejectNonOwner(req, res, { success: false, error: 'Only the owner changes a team', code: 'owner_only' })) return;
	const { team, teams } = await find(this, String(req.params.id));
	if (!team) {
		res.status(404).json({ success: false, error: 'Team not found', code: 'not_found' });
		return;
	}
	const parsed = parseTeamProfile(req.body, team, teams);
	if ('error' in parsed) {
		res.status(parsed.code === 'name_taken' ? 409 : 400).json({ success: false, ...parsed });
		return;
	}
	req.body = parsed.change;
	await updateTeam.call(this, req, res);
}
