/**
 * Routes of the team usage audit (`/api/usage-audit`).
 *
 * @module controllers/usage-audit/usage-audit.routes
 */

import { Router } from 'express';
import { createUsageAuditHandler, type UsageAuditControllerDeps } from './usage-audit.controller.js';

/**
 * Create the usage audit router.
 *
 * @param deps - Dependencies (default: the backend's)
 * @returns Express router
 */
export function createUsageAuditRouter(deps?: Partial<UsageAuditControllerDeps>): Router {
	const router = Router();
	router.get('/', createUsageAuditHandler(deps));
	return router;
}
