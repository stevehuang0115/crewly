/**
 * Usage breakdown for the portal's Limits page.
 *
 * - `GET /api/usage/breakdown?period=today|7d|month&by=agent|team|login|model|task`
 *   — tokens (fresh input, output, cache reads, cache writes) and their cost
 *   at API list prices, in total and per row. Owner only; read only.
 *
 * @module controllers/usage/usage-breakdown.controller
 */

import type { Request, Response, Router } from 'express';

import { USAGE_BREAKDOWN_CONSTANTS } from '../../constants.js';
import { StorageService } from '../../services/core/storage.service.js';
import { TokenUsageService } from '../../services/monitoring/token-usage.service.js';
import { getUsageLedger } from '../../services/usage-ledger/usage-ledger.runtime.js';
import { parseBy, parsePeriod, UsageBreakdownService, type UsageBreakdown } from '../../services/usage/usage-breakdown.service.js';
import { formatError } from '../../utils/format-error.js';
import { ensureOwnerCaller } from '../system/system-control.controller.js';

/** Dependencies (tests inject a fake). */
export interface UsageBreakdownControllerDeps {
	service: () => Pick<UsageBreakdownService, 'query'>;
	/** Clock of the answer cache */
	now?: () => number;
}

let defaultService: UsageBreakdownService | null = null;

/**
 * The backend's breakdown service, built from the process singletons.
 *
 * @returns Service
 */
export function getUsageBreakdownService(): UsageBreakdownService {
	if (!defaultService) {
		defaultService = new UsageBreakdownService({
			ledger: TokenUsageService.getInstance(),
			teams: async () =>
				(await StorageService.getInstance().getTeams()).map((t) => ({
					id: t.id,
					name: t.name,
					members: (t.members ?? []).map((m) => ({ session: m.sessionName, name: m.name, runtime: m.runtimeType })),
				})),
			units: async () => {
				const ledger = getUsageLedger();
				await ledger.recorder.flush();
				await ledger.rollup.refresh(ledger.store);
				return ledger.rollup.units.values();
			},
		});
	}
	return defaultService;
}

/**
 * Register the route.
 *
 * @param router - The /api router
 * @param deps - Dependencies (default: the backend's)
 */
export function registerUsageBreakdownRoutes(router: Router, deps: UsageBreakdownControllerDeps = { service: getUsageBreakdownService }): void {
	const clock = deps.now ?? Date.now;
	/** Last answer per period and grouping: a page switches back and forth. */
	const cache = new Map<string, { at: number; answer: Promise<UsageBreakdown> }>();

	router.get('/usage/breakdown', async (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'usage breakdown read')) return;
		const period = parsePeriod(req.query.period);
		const by = parseBy(req.query.by);
		if (!period || !by) {
			res.status(400).json({
				success: false,
				code: 'invalid',
				error: `period must be one of ${USAGE_BREAKDOWN_CONSTANTS.PERIODS.join(', ')}; by must be one of ${USAGE_BREAKDOWN_CONSTANTS.GROUPINGS.join(', ')}`,
			});
			return;
		}
		try {
			const key = `${period}|${by}`;
			let hit = cache.get(key);
			if (!hit || clock() - hit.at >= USAGE_BREAKDOWN_CONSTANTS.CACHE_MS) {
				const answer = deps.service().query(period, by);
				hit = { at: clock(), answer };
				cache.set(key, hit);
				// A failed answer is not kept.
				answer.catch(() => cache.delete(key));
			}
			res.json({ success: true, data: await hit.answer });
		} catch (error) {
			res.status(500).json({ success: false, code: 'failed', error: formatError(error) });
		}
	});
}
