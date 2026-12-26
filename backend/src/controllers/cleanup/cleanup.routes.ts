/**
 * Cleanup Routes — the owner's storage page and its actions, mounted at
 * `/api/cleanup`.
 *
 * - `GET  /`               — disk, what was cleaned this week, what could be
 *                            cleaned with a yes, the trash, the rules (`?fresh=1` recomputes)
 * - `POST /clean`          — { ids: string[] } clean these suggestions (owner only)
 * - `POST /restore`        — { id } put a cleaning back from the trash (owner only)
 * - `PUT  /rules`          — change the rules (owner only)
 * - `POST /intermediates`  — { path, afterDays?, label? } a team declares a
 *                            folder as intermediate work (owner or agent).
 *                            Declaring deletes nothing.
 *
 * Deleting is the owner's: an agent may only say what is safe to offer.
 *
 * @module controllers/cleanup/cleanup.routes
 */

import { Router, type Request, type Response } from 'express';
import { CleanupService } from '../../services/cleanup/cleanup.service.js';
import { callerAgentSession, isOwnerCaller, ownerOnly } from '../../middleware/caller-identity.middleware.js';

const OWNER_ONLY = Object.freeze({
	success: false,
	error: 'owner_only',
	message: 'Only the owner can clean storage, restore from the trash or change the cleanup rules. You can declare a folder as intermediate work with POST /cleanup/intermediates.',
});

const fail = (res: Response, error: unknown): void => {
	res.status(500).json({ success: false, error: error instanceof Error ? error.message : String(error) });
};

/**
 * Create the cleanup router.
 *
 * @param getService - Service accessor (tests inject their own)
 * @returns Express router for /api/cleanup
 *
 * @example
 * ```typescript
 * router.use('/cleanup', createCleanupRouter());
 * ```
 */
export function createCleanupRouter(getService: () => CleanupService = () => CleanupService.getInstance()): Router {
	const router = Router();

	router.get('/', async (req: Request, res: Response) => {
		try {
			res.json({ success: true, data: await getService().overview(req.query.fresh === '1') });
		} catch (error) {
			fail(res, error);
		}
	});

	router.post('/clean', ownerOnly(OWNER_ONLY), async (req: Request, res: Response) => {
		try {
			const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x: unknown): x is string => typeof x === 'string').slice(0, 100) : [];
			if (ids.length === 0) {
				res.status(400).json({ success: false, error: 'ids_required' });
				return;
			}
			res.json({ success: true, data: await getService().clean(ids, 'owner') });
		} catch (error) {
			fail(res, error);
		}
	});

	router.post('/restore', ownerOnly(OWNER_ONLY), async (req: Request, res: Response) => {
		try {
			const id = typeof req.body?.id === 'string' ? req.body.id : '';
			const result = id ? await getService().restore(id) : null;
			if (!result) {
				res.status(404).json({ success: false, error: 'not_in_trash' });
				return;
			}
			res.json({ success: true, data: result });
		} catch (error) {
			fail(res, error);
		}
	});

	router.put('/rules', ownerOnly(OWNER_ONLY), async (req: Request, res: Response) => {
		try {
			const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
			const patch: Record<string, unknown> = {};
			for (const key of ['autoClean', 'buildCacheIdleDays', 'trashDays', 'protect', 'intermediates']) {
				if (body[key] !== undefined) patch[key] = body[key];
			}
			res.json({ success: true, data: await getService().setRules(patch) });
		} catch (error) {
			fail(res, error);
		}
	});

	router.post('/intermediates', async (req: Request, res: Response) => {
		try {
			const session = callerAgentSession(req);
			if (!isOwnerCaller(req) && !session) {
				res.status(403).json(OWNER_ONLY);
				return;
			}
			const result = await getService().declareIntermediate({
				path: req.body?.path,
				afterDays: req.body?.afterDays,
				label: req.body?.label,
				declaredBy: session ?? 'owner',
			});
			if (!result.ok) {
				res.status(400).json({ success: false, error: result.error });
				return;
			}
			res.json({ success: true, data: result.rule });
		} catch (error) {
			fail(res, error);
		}
	});

	return router;
}
