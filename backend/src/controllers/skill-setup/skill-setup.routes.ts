/**
 * Skill setup routes — mounted at `/api/skill-setup` (specs/skill-auto-install.md).
 *
 * @module controllers/skill-setup/skill-setup.routes
 */

import { Router } from 'express';
import { createSkillSetupController, type SkillSetupControllerDeps } from './skill-setup.controller.js';

/**
 * Create the skill setup router.
 *
 * Routes:
 * - GET  /find?query=…&limit=…  — find skills for a need (find-skill)
 * - POST /install               — install + set up in the background (install-skill)
 * - POST /install-github        — install a skill folder from any GitHub repo (install-skill --repo)
 * - POST /create                — scaffold a skill on this machine, refused when one already covers it (create-skill)
 * - POST /check                 — lint, test and scan a skill made on this machine (create-skill --check)
 * - GET  /jobs/:jobId           — install job progress
 * - GET  /status/:id            — installed / set-up state of one skill (checks only)
 * - GET  /catalog               — every marketplace skill with this machine's state
 * - POST /uninstall             — remove a marketplace-installed skill { id } (owner-only)
 *
 * @param deps - Service accessors (tests inject fakes)
 * @returns Express router
 */
export function createSkillSetupRouter(deps: SkillSetupControllerDeps = {}): Router {
	const router = Router();
	const controller = createSkillSetupController(deps);
	router.get('/find', controller.find);
	router.post('/install', controller.install);
	router.post('/install-github', controller.installGithub);
	router.post('/allow-held', controller.allowHeld);
	router.post('/create', controller.create);
	router.post('/check', controller.check);
	router.get('/jobs/:jobId', controller.getJob);
	router.get('/status/:id', controller.status);
	router.get('/catalog', controller.catalog);
	router.post('/uninstall', controller.uninstall);
	return router;
}
