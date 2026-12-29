/**
 * `/api/team-goals`: a team's goals for the owner's screens.
 *
 * - `GET  /:teamId`: the team's goals with their results (any caller).
 * - `POST /:teamId { objective }`: set one.
 * - `POST /:teamId/:goalId { objective?, status? }`: change one.
 * - `POST /:teamId/:goalId/results { title, target, baseline?, unit? }`: add a result.
 * - `POST /:teamId/:goalId/confirm`: the owner's yes to the results an agent proposed.
 * - `POST /:teamId/:goalId/results/:resultId { current?, target? }`, or `{ remove: true }`.
 *
 * Writes are the owner's. An agent of the team may record where a result is
 * now (`{ current }`), which is how a team keeps its numbers up.
 *
 * @module controllers/team-goals/team-goals.controller
 */

import { Router, type Request, type Response } from 'express';
import type { ApiContext } from '../types.js';
import { getCallerIdentity, isOwnerCaller, rejectNonOwner } from '../../middleware/caller-identity.middleware.js';
import { TeamGoalError, TeamGoalsService, type TeamGoal } from '../../services/team-goals/team-goals.service.js';
import { LoggerService } from '../../services/core/logger.service.js';

const OWNER_ONLY = { success: false, error: "Only the owner sets a team's goals", code: 'owner_only' } as const;

/**
 * Answer with a result, or with why not.
 *
 * @param res - Response
 * @param work - What to do
 * @param status - HTTP status of a success
 */
async function answer(res: Response, work: () => Promise<TeamGoal | TeamGoal[]>, status = 200): Promise<void> {
	try {
		const data = await work();
		res.status(status).json({ success: true, data });
	} catch (err) {
		if (err instanceof TeamGoalError) {
			res.status(err.status).json({ success: false, error: err.message, code: err.code });
			return;
		}
		LoggerService.getInstance().createComponentLogger('TeamGoals').error('Team goals request failed', { error: err instanceof Error ? err.message : String(err) });
		res.status(500).json({ success: false, error: 'Could not read or save the goals', code: 'failed' });
	}
}

/**
 * The router.
 *
 * @param context - API context (the teams of this machine)
 * @param service - Reads and changes goals
 * @returns Express router for `/api/team-goals`
 */
export function createTeamGoalsRouter(context: ApiContext, service: TeamGoalsService = new TeamGoalsService()): Router {
	const router = Router();
	const team = async (id: string): Promise<{ id: string }> => {
		const found = (await context.storageService.getTeams()).find((t) => t.id === id);
		if (!found) throw new TeamGoalError('No such team on this machine', 'not_found', 404);
		return { id: found.id };
	};

	router.get('/:teamId', (req: Request, res: Response) => answer(res, async () => service.list((await team(req.params.teamId)).id)));

	router.post('/:teamId', async (req: Request, res: Response) => {
		if (rejectNonOwner(req, res, OWNER_ONLY)) return;
		await answer(res, async () => service.create((await team(req.params.teamId)).id, req.body?.objective), 201);
	});

	router.post('/:teamId/:goalId', async (req: Request, res: Response) => {
		if (rejectNonOwner(req, res, OWNER_ONLY)) return;
		await answer(res, async () => service.update((await team(req.params.teamId)).id, req.params.goalId, req.body ?? {}));
	});

	router.post('/:teamId/:goalId/confirm', async (req: Request, res: Response) => {
		if (rejectNonOwner(req, res, OWNER_ONLY)) return;
		await answer(res, async () => service.confirm((await team(req.params.teamId)).id, req.params.goalId, 'owner'));
	});

	router.post('/:teamId/:goalId/results', async (req: Request, res: Response) => {
		if (rejectNonOwner(req, res, OWNER_ONLY)) return;
		await answer(res, async () => service.addResult((await team(req.params.teamId)).id, req.params.goalId, req.body ?? {}), 201);
	});

	router.post('/:teamId/:goalId/results/:resultId', async (req: Request, res: Response) => {
		const { teamId, goalId, resultId } = req.params;
		const body = (req.body ?? {}) as { current?: unknown; target?: unknown; remove?: unknown };
		const caller = getCallerIdentity(req);
		const agent = !isOwnerCaller(req) && caller.kind === 'agent' && caller.session ? caller.session : null;
		const measuring = body.current !== undefined && body.target === undefined && body.remove === undefined;
		const sessions = agent && measuring ? ((await context.storageService.getTeams()).find((t) => t.id === teamId)?.members ?? []).map((m) => m.sessionName) : [];
		if (!(agent && sessions.includes(agent)) && rejectNonOwner(req, res, OWNER_ONLY)) return;
		await answer(res, async () => {
			const { id } = await team(teamId);
			return body.remove === true ? service.removeResult(id, goalId, resultId) : service.updateResult(id, goalId, resultId, body, agent ?? 'owner');
		});
	});

	return router;
}
