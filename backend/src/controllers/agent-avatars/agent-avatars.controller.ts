/**
 * Agent avatars over HTTP:
 *
 * - `GET /api/agent-avatars`: every avatar of this machine, by agent session
 *   (one read for the whole machine, so the portal asks once, not per agent)
 * - `POST /api/agent-avatars { session, avatar: { type, value } | null }`:
 *   the owner sets one, or takes it away with `null`. Owner only (this
 *   machine's dashboard, or the portal over the relay).
 *
 * @module controllers/agent-avatars/agent-avatars.controller
 */

import { Router, type Request, type Response } from 'express';
import type { ApiContext } from '../types.js';
import { ORCHESTRATOR_SESSION_NAME } from '../../constants.js';
import { rejectNonOwner } from '../../middleware/caller-identity.middleware.js';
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
 * POST /api/agent-avatars: owner only.
 *
 * @param req - Body `{ session, avatar: { type: 'emoji' | 'color' | 'image', value } | null }`
 * @param res - `{ success, data: { session, avatar } }`; a refusal names a `code`
 */
export async function setAgentAvatar(this: ApiContext, req: Request, res: Response): Promise<void> {
	if (rejectNonOwner(req, res, { success: false, error: 'Only the owner changes an agent\'s avatar', code: 'owner_only' })) return;
	try {
		const body = (req.body ?? {}) as { session?: unknown; avatar?: unknown };
		const avatar = await ensureService(this).set(body.session, body.avatar);
		res.json({ success: true, data: { session: body.session, avatar } });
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
