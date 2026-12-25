/**
 * Agent avatars over HTTP:
 *
 * - `GET /api/agent-avatars`: every avatar of this machine, by agent session
 *   (one read for the whole machine, so the portal asks once, not per agent)
 * - `POST /api/agent-avatars { session, avatar: { type, value } | null }`:
 *   the owner sets one, or takes it away with `null`. Owner only (this
 *   machine's dashboard, or the portal over the relay).
 * - `POST /api/agent-avatars { team, avatar }`: a team's logo, kept beside the
 *   avatars under `team.<team id>`. The owner sets any team's; an agent sets
 *   its own team's (`team: true`, or the team's id or name), the
 *   orchestrator any team's.
 *
 * @module controllers/agent-avatars/agent-avatars.controller
 */

import { Router, type Request, type Response } from 'express';
import type { ApiContext } from '../types.js';
import { AGENT_AVATAR_CONSTANTS, ORCHESTRATOR_SESSION_NAME } from '../../constants.js';
import type { Team } from '../../types/index.js';
import { getCallerIdentity, isOwnerCaller, rejectNonOwner } from '../../middleware/caller-identity.middleware.js';
import { AgentAvatarError, AgentAvatarService } from '../../services/agent/agent-avatar.service.js';
import { LoggerService } from '../../services/core/logger.service.js';

let service: AgentAvatarService | null = null;

/**
 * Put a service in place (tests), or clear it with null.
 *
 * @param next - The service, or null
 */
export function setAgentAvatarService(next: AgentAvatarService | null): void {
	service = next;
}

/**
 * The avatar service, built on first use. A session is an agent of this
 * machine when a team member runs under it, or it is the orchestrator's.
 *
 * @param context - API context (team storage)
 * @returns The service
 */
function ensureService(context: ApiContext): AgentAvatarService {
	if (!service) {
		service = new AgentAvatarService({
			isKnownAgent: async (session) => {
				if (session === ORCHESTRATOR_SESSION_NAME || session.startsWith(`${ORCHESTRATOR_SESSION_NAME}-`)) return true;
				const teams = await context.storageService.getTeams();
				if (session.startsWith(AGENT_AVATAR_CONSTANTS.TEAM_KEY_PREFIX)) return teams.some((team) => teamLogoKey(team.id) === session);
				return teams.some((team) => (team.members ?? []).some((m) => m.sessionName === session || m.agentId === session));
			},
		});
	}
	return service;
}

/**
 * GET /api/agent-avatars
 *
 * @param _req - Request
 * @param res - `{ success, data: { avatars: { [session]: { type, value } } } }`
 */
export async function listAgentAvatars(this: ApiContext, _req: Request, res: Response): Promise<void> {
	try {
		res.json({ success: true, data: { avatars: await ensureService(this).list() } });
	} catch (err) {
		res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
	}
}

/**
 * Where a team's logo is kept among the avatars.
 *
 * @param teamId - The team
 * @returns Its key
 */
export function teamLogoKey(teamId: string): string {
	return `${AGENT_AVATAR_CONSTANTS.TEAM_KEY_PREFIX}${teamId}`;
}

/** Whether a session is the orchestrator's. */
function isOrchestrator(session: string): boolean {
	return session === ORCHESTRATOR_SESSION_NAME || session.startsWith(`${ORCHESTRATOR_SESSION_NAME}-`);
}

/**
 * The team a logo request is about, when its caller may set it.
 *
 * @param teams - This machine's teams
 * @param wanted - Team id or name; `true` for the calling agent's own team
 * @param caller - The calling agent's session, or null for the owner
 * @returns The team
 * @throws AgentAvatarError when there is no such team, or it is not the agent's
 */
function teamForLogo(teams: readonly Team[], wanted: unknown, caller: string | null): Team {
	const mine = caller ? teams.filter((t) => (t.members ?? []).some((m) => m.sessionName === caller || m.agentId === caller)) : [];
	if (wanted === true) {
		if (mine.length === 1) return mine[0];
		throw new AgentAvatarError(mine.length === 0 ? 'You are in no team: name the team' : 'You are in several teams: name the team', 'unknown_agent', 404);
	}
	const text = typeof wanted === 'string' ? wanted.trim().toLowerCase() : '';
	const team = teams.find((t) => t.id.toLowerCase() === text) ?? teams.find((t) => t.name.trim().toLowerCase() === text);
	if (!text || !team) throw new AgentAvatarError('No such team on this machine', 'unknown_agent', 404);
	if (caller && !isOrchestrator(caller) && !mine.includes(team)) throw new AgentAvatarError("An agent sets only its own team's logo", 'not_allowed', 403);
	return team;
}

/**
 * POST /api/agent-avatars: owner only, but for a team's logo.
 *
 * @param req - Body `{ session | team, avatar: { type: 'emoji' | 'color' | 'image', value } | null }`
 * @param res - `{ success, data: { session, avatar } }` (a team's `session` is its key); a refusal names a `code`
 */
export async function setAgentAvatar(this: ApiContext, req: Request, res: Response): Promise<void> {
	const body = (req.body ?? {}) as { session?: unknown; team?: unknown; avatar?: unknown };
	const identity = getCallerIdentity(req);
	// An agent may set a team's logo; everything else here is the owner's.
	const agent = body.team !== undefined && !isOwnerCaller(req) && identity.kind === 'agent' && typeof identity.session === 'string' ? identity.session : null;
	if (!agent && rejectNonOwner(req, res, { success: false, error: 'Only the owner changes an agent\'s avatar', code: 'owner_only' })) return;
	try {
		const session = body.team !== undefined ? teamLogoKey(teamForLogo(await this.storageService.getTeams(), body.team, agent).id) : body.session;
		const avatar = await ensureService(this).set(session, body.avatar);
		res.json({ success: true, data: { session, avatar } });
	} catch (err) {
		if (err instanceof AgentAvatarError) {
			res.status(err.status).json({ success: false, error: err.message, code: err.code });
			return;
		}
		LoggerService.getInstance().createComponentLogger('AgentAvatars').error('Setting an avatar failed', { error: err instanceof Error ? err.message : String(err) });
		res.status(500).json({ success: false, error: 'Failed to save the avatar', code: 'failed' });
	}
}

/**
 * The agent-avatars router.
 *
 * @param context - API context
 * @returns Express router for /api/agent-avatars
 */
export function createAgentAvatarRouter(context: ApiContext): Router {
	const router = Router();
	router.get('/', listAgentAvatars.bind(context));
	router.post('/', setAgentAvatar.bind(context));
	return router;
}
