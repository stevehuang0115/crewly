/**
 * What the owner does to a team or an agent from the portal, over the relay:
 *
 * - `POST /api/teams/members/by-session/:sessionName/stop`: stop one agent
 * - `POST /api/teams/members/by-session/:sessionName/permission-level { level }`
 * - `POST /api/teams/:id/permission-level { level }`
 * - `POST /api/teams/members/by-session/:sessionName/name { name }`: what an
 *   agent is called (its session, and so its history, stays the same)
 *
 * `level` is `full`, `ask-risky` or `ask-all`; an empty string follows the
 * level above (the team's for an agent, the global one for a team). Each hands
 * over to the handler the dashboard uses, with a body that holds that one
 * field, so every rule of those still applies and nothing else can ride along.
 * `PUT /api/teams/:id` and the member update stay off the relay.
 *
 * @module controllers/team/owner-controls
 */

import type { Request, Response } from 'express';
import type { ApiContext } from '../types.js';
import type { ApiResponse } from '../../types/index.js';
import { isOwnerCaller } from '../../middleware/caller-identity.middleware.js';
import { findMemberBySession } from './member-start-by-session.controller.js';
import { stopTeamMember, updateTeam, updateTeamMember } from './team.controller.js';

/** Error code of a call by anyone but the owner. */
export const OWNER_CONTROL_OWNER_ONLY = 'owner_only';

/** The levels a request may name; empty follows the level above. */
export const PERMISSION_LEVEL_CHOICES: readonly string[] = ['full', 'ask-risky', 'ask-all', ''];

/**
 * Reads the level out of a request body.
 *
 * @param body - Request body
 * @returns The level (empty = follow the level above), or null when it is not one
 */
export function parseLevel(body: unknown): string | null {
	const level = (body as { level?: unknown } | null | undefined)?.level;
	if (level === null) return '';
	return typeof level === 'string' && PERMISSION_LEVEL_CHOICES.includes(level) ? level : null;
}

/** The longest name an agent can be given. */
export const AGENT_NAME_MAX_CHARS = 40;

/**
 * Reads an agent's new name out of a request body: one line of 1 to
 * {@link AGENT_NAME_MAX_CHARS} characters, without the signs that start a
 * mention or a channel or Slack's markup.
 *
 * @param body - Request body
 * @returns The name, trimmed, or null when it cannot be one
 */
export function parseAgentName(body: unknown): string | null {
	const raw = (body as { name?: unknown } | null | undefined)?.name;
	if (typeof raw !== 'string') return null;
	const name = raw.replace(/\s+/g, ' ').trim();
	if (!name || Array.from(name).length > AGENT_NAME_MAX_CHARS) return null;
	// eslint-disable-next-line no-control-regex
	if (/[@#<>|`*\u0000-\u001f\u007f]/.test(name)) return null;
	return name;
}

/** A handler of the API, bound to its context. */
type Handler = (this: ApiContext, req: Request, res: Response) => Promise<void>;

/** What the handlers call, replaceable in tests. */
export interface OwnerControlDeps {
	isOwner(req: Request): boolean;
	stopMember: Handler;
	updateMember: Handler;
	updateTeam: Handler;
}

const realDeps: OwnerControlDeps = { isOwner: isOwnerCaller, stopMember: stopTeamMember, updateMember: updateTeamMember, updateTeam };

/**
 * Refuses a caller who is not the owner.
 *
 * @param deps - The owner check
 * @param req - Request
 * @param res - Response
 * @returns true when the call was refused
 */
function refuse(deps: OwnerControlDeps, req: Request, res: Response): boolean {
	if (deps.isOwner(req)) return false;
	res.status(403).json({ success: false, error: 'Only the owner can do this', code: OWNER_CONTROL_OWNER_ONLY } as ApiResponse);
	return true;
}

/**
 * Points the request at the member a session name belongs to.
 *
 * @param ctx - API context
 * @param req - Request (its params gain teamId and memberId)
 * @param res - Response
 * @returns false when no member has that session (answered 404)
 */
async function aimAtMember(ctx: ApiContext, req: Request, res: Response): Promise<boolean> {
	const found = findMemberBySession(await ctx.storageService.getTeams(), String(req.params.sessionName ?? ''));
	if (!found) {
		res.status(404).json({ success: false, error: 'No agent with that session on this computer', code: 'no_such_agent' } as ApiResponse);
		return false;
	}
	req.params.teamId = found.teamId;
	req.params.memberId = found.memberId;
	return true;
}

/**
 * Builds the four handlers.
 *
 * @param deps - The owner check and the dashboard's handlers (defaults: the real ones)
 * @returns The handlers, each to bind to the API context
 */
export function createOwnerControls(deps: OwnerControlDeps = realDeps): { stopMemberBySession: Handler; setMemberLevelBySession: Handler; setTeamLevel: Handler; setMemberNameBySession: Handler } {
	return {
		async stopMemberBySession(this: ApiContext, req: Request, res: Response): Promise<void> {
			if (refuse(deps, req, res)) return;
			if (!(await aimAtMember(this, req, res))) return;
			await deps.stopMember.call(this, req, res);
		},
		async setMemberLevelBySession(this: ApiContext, req: Request, res: Response): Promise<void> {
			if (refuse(deps, req, res)) return;
			const level = parseLevel(req.body);
			if (level === null) {
				res.status(400).json({ success: false, error: 'level must be full, ask-risky or ask-all (or empty to follow the team)', code: 'bad_level' } as ApiResponse);
				return;
			}
			if (!(await aimAtMember(this, req, res))) return;
			req.body = { permissionLevel: level };
			await deps.updateMember.call(this, req, res);
		},
		async setTeamLevel(this: ApiContext, req: Request, res: Response): Promise<void> {
			if (refuse(deps, req, res)) return;
			const level = parseLevel(req.body);
			if (level === null) {
				res.status(400).json({ success: false, error: 'level must be full, ask-risky or ask-all (or empty to follow the global default)', code: 'bad_level' } as ApiResponse);
				return;
			}
			req.body = { permissionLevel: level };
			await deps.updateTeam.call(this, req, res);
		},
		async setMemberNameBySession(this: ApiContext, req: Request, res: Response): Promise<void> {
			if (refuse(deps, req, res)) return;
			const name = parseAgentName(req.body);
			if (name === null) {
				res.status(400).json({ success: false, error: `name must be one line of 1 to ${AGENT_NAME_MAX_CHARS} characters without @ # < > | \` *`, code: 'bad_name' } as ApiResponse);
				return;
			}
			const session = String(req.params.sessionName ?? '');
			// Agents are addressed by name: two with one name on a computer could not be told apart.
			const taken = (await this.storageService.getTeams()).some((t) => (t.members ?? []).some((m) => m.sessionName !== session && String(m.name ?? '').trim().toLowerCase() === name.toLowerCase()));
			if (taken) {
				res.status(409).json({ success: false, error: 'Another agent on this computer already has that name', code: 'name_taken' } as ApiResponse);
				return;
			}
			if (!(await aimAtMember(this, req, res))) return;
			req.body = { name };
			await deps.updateMember.call(this, req, res);
		},
	};
}
