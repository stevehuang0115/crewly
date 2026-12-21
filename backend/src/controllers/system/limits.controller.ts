/**
 * The Limits view: what each login (a subscription or an API key) has left.
 *
 * - `GET /api/system/limits` — every login by runtime, in the order agents
 *   use them: whether it works, the vendor's own figures where there are any
 *   (Claude Code, Codex), and for a pay-per-use login what Crewly counted
 *   this month next to the owner's limit.
 * - `PUT /api/system/limits/budgets { target, monthlyUsd }` — set a login's
 *   monthly limit in USD; `monthlyUsd: null` clears it (owner only).
 *
 * @module controllers/system/limits.controller
 */

import type { Request, Response, Router } from 'express';
import { LimitsBudgetError } from '../../services/limits/limits-budgets.store.js';
import { clearLimitsCache, getLimitsBudgetsStore, limitsView, LimitsNotReadyError } from '../../services/limits/limits.wiring.js';
import type { LimitsView } from '../../services/limits/limits.types.js';
import { ensureOwnerCaller } from './system-control.controller.js';

/** Dependencies (tests inject fakes). */
export interface LimitsControllerDeps {
	view: () => Promise<LimitsView>;
	setBudget: (target: unknown, monthlyUsd: unknown) => Record<string, number>;
}

/**
 * Set a login's monthly limit and drop the cached view.
 *
 * @param target - Runtime target
 * @param monthlyUsd - USD a month, or null to clear
 * @returns The limits after the change
 */
export function setLimitBudget(target: unknown, monthlyUsd: unknown): Record<string, number> {
	const budgets = getLimitsBudgetsStore().set(target, monthlyUsd);
	clearLimitsCache();
	return budgets;
}

/**
 * Register the routes.
 *
 * @param router - The /api router
 * @param deps - Dependencies (default: the backend's)
 */
export function registerLimitsRoutes(router: Router, deps: LimitsControllerDeps = { view: limitsView, setBudget: setLimitBudget }): void {
	router.get('/system/limits', async (_req: Request, res: Response) => {
		try {
			res.json({ success: true, data: await deps.view() });
		} catch (err) {
			const status = err instanceof LimitsNotReadyError ? 503 : 500;
			res.status(status).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	});

	router.put('/system/limits/budgets', (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'monthly limit change')) return;
		try {
			const body = (req.body ?? {}) as { target?: unknown; monthlyUsd?: unknown };
			res.json({ success: true, data: { budgets: deps.setBudget(body.target, body.monthlyUsd === undefined ? null : body.monthlyUsd) } });
		} catch (err) {
			const status = err instanceof LimitsBudgetError ? 400 : 500;
			res.status(status).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	});
}
