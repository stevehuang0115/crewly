/**
 * Crewly Plugin settings API — mounted at `/api/crewly-plugins`.
 *
 * - GET    /                       — plugin list { items, registryReachable }
 * - GET    /teams                  — teams for the change-handler picker
 * - GET    /:id                    — one plugin's detail
 * - POST   /:id/install            — { ownerTeam? } (owner only)
 * - POST   /:id/update             — (owner only)
 * - POST   /:id/uninstall          — { deleteData? } (owner only)
 * - PUT    /:id/owner              — { team } who handles changes (owner only)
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
import {
	PluginLibraryError,
	createDefaultLibraryDeps,
	getPluginDetail,
	installPluginById,
	listPluginTeams,
	listPlugins,
	setPluginOwner,
	uninstallPluginById,
	updatePluginById,
	type PluginLibraryDeps,
} from '../../services/crewly-plugin/plugin-library.service.js';
import { PluginDataError, PluginSettingsService, getSharedPluginSettingsService } from '../../services/crewly-plugin/plugin-settings.service.js';

const OWNER_ONLY = Object.freeze({
	success: false,
	error: 'owner_only',
	message: 'Only the owner can install, remove or change plugins, their settings and prompts.',
});

/**
 * Wraps a handler: a PluginDataError becomes 400, a PluginLibraryError its own status, anything else 500.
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
			if (error instanceof PluginLibraryError) {
				res.status(error.status).json({ success: false, error: error.message });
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
 * @param library - Library dependencies; defaults to the real registry, installer and sidecar wiring
 * @returns Express router
 */
export function createCrewlyPluginRouter(
	service: PluginSettingsService = getSharedPluginSettingsService(),
	library: PluginLibraryDeps = createDefaultLibraryDeps(),
): Router {
	const router = Router();

	router.get('/', handle(async (_req, res) => {
		res.json({ success: true, data: await listPlugins(library) });
	}));

	router.get('/teams', handle(async (_req, res) => {
		res.json({ success: true, data: await listPluginTeams(library) });
	}));

	router.get('/:id', handle(async (req, res) => {
		res.json({ success: true, data: await getPluginDetail(library, req.params.id) });
	}));

	router.post('/:id/install', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		const ownerTeam = typeof req.body?.ownerTeam === 'string' && req.body.ownerTeam ? req.body.ownerTeam : undefined;
		const result = await installPluginById(library, req.params.id, ownerTeam ? { ownerTeam } : {});
		res.status(result.success ? 200 : 400).json({ success: result.success, data: result, message: result.message });
	}));

	router.post('/:id/update', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		const result = await updatePluginById(library, req.params.id);
		res.status(result.success ? 200 : 400).json({ success: result.success, data: result, message: result.message });
	}));

	router.post('/:id/uninstall', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		const result = await uninstallPluginById(library, req.params.id, { deleteData: req.body?.deleteData === true });
		res.status(result.success ? 200 : 400).json({ success: result.success, data: result, message: result.message });
	}));

	router.put('/:id/owner', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		const team = req.body?.team;
		if (typeof team !== 'string' || !team) throw new PluginLibraryError('Body must be { "team": "<team>" }');
		res.json({ success: true, data: await setPluginOwner(library, req.params.id, team) });
	}));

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
