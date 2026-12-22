/**
 * Agent Permissions Routes
 *
 * @module controllers/agent-permissions/agent-permissions.routes
 */

import { Router } from 'express';
import { askAgentPermission } from './agent-permissions.controller.js';

/**
 * Create the router for /api/agent-permissions
 * (specs/2026-12-22-agent-permission-levels.md).
 *
 * @returns Express router with POST /ask
 */
export function createAgentPermissionsRouter(): Router {
	const router = Router();
	// POST /api/agent-permissions/ask — the permission-ask hook waits here for the owner's answer
	router.post('/ask', askAgentPermission);
	return router;
}
