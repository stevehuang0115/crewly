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
 * - GET    /                       — plugins: registry merged with this machine
 * - POST   /own                    — { dir } list a plugin this machine's agents made (owner or agent)
 * - GET    /jobs/:jobId            — one install or uninstall job
 * - GET    /:id                    — one plugin
 * - POST   /:id/install            — { version, ownerTeam? } starts a job (owner only)
 * - POST   /:id/uninstall          — { deleteData? } starts a job (owner only)
 * - PUT    /:id/owner              — { ownerTeam } who handles board changes (owner only)
 *
 * Writes are owner only: a prompt override changes what every later run is
 * told to do, so an agent must not be able to set one.
 *
 * @module controllers/crewly-plugin/crewly-plugin.routes
 */

import { Router, type Request, type Response } from 'express';
import { callerAgentSession, getCallerIdentity, isOwnerCaller, ownerOnly } from '../../middleware/caller-identity.middleware.js';
import { PluginApiError, type PluginApiService, getSharedPluginApiService } from '../../services/crewly-plugin/plugin-api.service.js';
import { addOwnPlugin, makerTeamOf, recordMaker } from '../../services/crewly-plugin/own-plugins.service.js';
import { teamOfSession } from '../../services/crewly-plugin/plugin-sidecar.wiring.js';
import { PluginDataError, PluginSettingsService, getSharedPluginSettingsService } from '../../services/crewly-plugin/plugin-settings.service.js';

const OWNER_ONLY = Object.freeze({
	success: false,
	error: 'owner_only',
	message: 'Only the owner can change plugins, their settings and prompts.',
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
			if (error instanceof PluginApiError) {
				res.status(error.status).json({ success: false, error: error.code, message: error.message });
				return;
			}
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
export function createCrewlyPluginRouter(
	service: PluginSettingsService = getSharedPluginSettingsService(),
	apiFactory: () => PluginApiService = getSharedPluginApiService,
): Router {
	const router = Router();

	router.get('/', handle(async (_req, res) => {
		res.json({ success: true, data: await apiFactory().list() });
	}));

	// An agent may offer what it made; putting it to use (`install`) stays the owner's.
	router.post('/own', handle(async (req, res) => {
		const { kind } = getCallerIdentity(req);
		if (!isOwnerCaller(req) && kind !== 'agent') {
			res.status(403).json(OWNER_ONLY);
			return;
		}
		const added = addOwnPlugin(req.body?.dir);
		if (!added.ok) throw new PluginApiError('invalid_plugin', 400, added.reason);
		// The team that made it handles what the owner changes on its screen; one already installed under another team is handed over.
		const session = callerAgentSession(req);
		const team = session ? await teamOfSession(session).catch(() => null) : null;
		// A new version from the team that already made and handles it goes in by itself when it asks for nothing more.
		let update: 'updated' | 'same' | 'not_installed' | 'needs_owner' = 'not_installed';
		if (team) {
			const wasMaker = makerTeamOf(added.item.id) === team;
			recordMaker(added.item.id, team);
			await apiFactory().adoptMaker(added.item.id).catch(() => false);
			update = await apiFactory().updateFromMaker(added.item.id, team, wasMaker).catch(() => 'needs_owner' as const);
		}
		const note = update === 'updated'
			? 'This version asks for nothing more than the one in use, so it is being put to use now, without the owner. You will get [PLUGIN UPDATED] when it is in. Tell the owner what changed.'
			: update === 'needs_owner'
				? "Listed in the owner's Toolbox under Plugins. This version asks for more than the one in use (or another team handles it), so it is not in use until the owner updates it there."
				: "Listed in the owner's Toolbox under Plugins. It is not in use until the owner installs it there.";
		res.status(201).json({ success: true, data: { id: added.item.id, name: added.item.name, version: added.item.version, update, note } });
	}));

	// Registered before /:id so "jobs" is never read as a plugin id.
	router.get('/jobs/:jobId', handle(async (req, res) => {
		res.json({ success: true, data: apiFactory().getJob(req.params.jobId) });
	}));

	router.get('/:id', handle(async (req, res) => {
		res.json({ success: true, data: await apiFactory().get(req.params.id) });
	}));

	router.post('/:id/install', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		res.status(202).json({ success: true, data: await apiFactory().startInstall(req.params.id, req.body ?? {}) });
	}));

	router.post('/:id/uninstall', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		res.status(202).json({ success: true, data: await apiFactory().startUninstall(req.params.id, req.body ?? {}) });
	}));

	router.put('/:id/owner', ownerOnly(OWNER_ONLY), handle(async (req, res) => {
		res.json({ success: true, data: await apiFactory().setOwner(req.params.id, req.body ?? {}) });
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
