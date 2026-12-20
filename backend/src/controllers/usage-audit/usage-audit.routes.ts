/**
 * Routes of the team usage audit (`/api/usage-audit`).
 *
 * @module controllers/usage-audit/usage-audit.routes
 */

import { Router } from 'express';
import { createUsageAuditHandlers, type UsageAuditControllerDeps } from './usage-audit.controller.js';

/**
 * Create the usage audit router.
 *
 * @param deps - Dependencies (default: the backend's)
 * @returns Express router
 */
export function createUsageAuditRouter(deps?: Partial<UsageAuditControllerDeps>): Router {
	const router = Router();
	const h = createUsageAuditHandlers(deps);
	router.get('/', h.get);
	// The only writes: the team's adoption store (same access rule as the read)
	router.post('/adopt', h.adopt);
	router.post('/unadopt', h.unadopt);
	return router;
}
