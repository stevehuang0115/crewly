/**
 * Crewly Plugin settings API — mounted at `/api/crewly-plugins`.
 *
 * - GET    /:id/settings           — values, schema, defaults
 * - PUT    /:id/settings           — { values: { key: value } } (owner only)
 * - GET    /:id/prompts            — every prompt with its override state
 * - GET    /:id/prompts/:name      — one prompt
 * - PUT    /:id/prompts/:name      — { text } save an override (owner only)
 * - DELETE /:id/prompts/:name      — remove the override (owner only)
 *
 * Writes are owner only: a prompt override changes what every later run is
 * told to do, so an agent must not be able to set one.
 *
 * @module controllers/crewly-plugin/crewly-plugin.routes
 */

import { Router, type Request, type Response } from 'express';
import { ownerOnly } from '../../middleware/caller-identity.middleware.js';
import { PluginDataError, PluginSettingsService, getSharedPluginSettingsService } from '../../services/crewly-plugin/plugin-settings.service.js';

const OWNER_ONLY = Object.freeze({
	success: false,
	error: 'owner_only',
	message: 'Only the owner can change plugin settings and prompts.',
});

/**
 * Wraps a handler: a PluginDataError becomes 400, anything else 500.
 *
 * @param fn - The handler body
 * @returns An Express handler
 */
function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
	return async (req: Request, res: Response): Promise<void> => {
		try {
			await fn(req, res);
		} catch (error) {
			if (error instanceof PluginDataError) {
				res.status(400).json({ success: false, error: error.message });
				return;
			}
			res.status(500).json({ success: false, error: error instanceof Error ? error.message : String(error) });
		}
	};
}

/**
 * Creates the plugin settings router.
 *
 * @param service - Store to use; defaults to ~/.crewly/plugin-data
 * @returns Express router
 */
export function createCrewlyPluginRouter(service: PluginSettingsService = getSharedPluginSettingsService()): Router {
	const router = Router();

	router.get('/:id/settings', handle(async (req, res) => {
		res.json({ success: true, data: await service.getSettings(req.params.id) });
	}));

	router.put('/:id/settings', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		const values = req.body?.values;
		if (!values || typeof values !== 'object' || Array.isArray(values)) {
			throw new PluginDataError('Body must be { "values": { ... } }');
		}
		res.json({ success: true, data: { values: await service.setSettings(req.params.id, values) } });
	}));

	router.get('/:id/prompts', handle(async (req, res) => {
		res.json({ success: true, data: await service.listPrompts(req.params.id) });
	}));

	router.get('/:id/prompts/:name', handle(async (req, res) => {
		res.json({ success: true, data: await service.getPrompt(req.params.id, req.params.name) });
	}));

	router.put('/:id/prompts/:name', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		await service.setPromptOverride(req.params.id, req.params.name, req.body?.text);
		res.json({ success: true, data: await service.getPrompt(req.params.id, req.params.name) });
	}));

	router.delete('/:id/prompts/:name', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		await service.resetPrompt(req.params.id, req.params.name);
		res.json({ success: true, data: await service.getPrompt(req.params.id, req.params.name) });
	}));

	return router;
}
