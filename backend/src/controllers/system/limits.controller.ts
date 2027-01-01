/**
 * The Limits view: what each login (a subscription or an API key) has left.
 *
 * - `GET /api/system/limits` — every login by runtime, in the order agents
 *   use them: whether it works, the vendor's own figures where there are any
 *   (Claude Code, Codex), and for a pay-per-use login what Crewly counted
 *   this month next to the owner's limit.
 * - `PUT /api/system/limits/budgets { target, monthlyUsd }` — set a login's
 *   monthly limit in USD; `monthlyUsd: null` clears it (owner only).
 * - `POST /api/system/limits/check` — ask each runtime's own program what
 *   every subscription has left right now, bring back a login it says works,
 *   and answer with the new view (owner only: the Claude Code check spends a
 *   few tokens per login).
 *
 * @module controllers/system/limits.controller
 */

import type { Request, Response, Router } from 'express';
import { LimitsBudgetError } from '../../services/limits/limits-budgets.store.js';
import { checkLimits, clearLimitsCache, getLimitsBudgetsStore, limitsView, LimitsNotReadyError } from '../../services/limits/limits.wiring.js';
import type { LimitsView } from '../../services/limits/limits.types.js';
import { ensureOwnerCaller } from './system-control.controller.js';

/** A runtime target as the check takes it: `claude-code`, `codex-cli@second`. */
const LIMIT_TARGET_RE = /^[a-z][a-z0-9-]{1,40}(@[A-Za-z0-9._-]{1,64})?$/;

/** Dependencies (tests inject fakes). */
export interface LimitsControllerDeps {
	view: () => Promise<LimitsView>;
	setBudget: (target: unknown, monthlyUsd: unknown) => Record<string, number>;
	/** Ask the vendors' programs now (default: the backend's) */
	check?: (only?: string) => Promise<void>;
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

	router.post('/system/limits/check', async (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'limit check')) return;
		try {
			// `target`: one login only (its own button on the page); left out, every login.
			const target: unknown = (req.body as { target?: unknown } | undefined)?.target;
			if (target !== undefined && (typeof target !== 'string' || !LIMIT_TARGET_RE.test(target))) {
				res.status(400).json({ success: false, error: 'target must be a runtime target' });
				return;
			}
			await (deps.check ?? ((only?: string) => checkLimits({ spend: true, only })))(target);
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
