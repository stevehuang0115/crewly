/**
 * Browser scripts API (`/api/browser-scripts`).
 *
 * Anyone on the machine may read the library and run records. Agents may
 * submit a script and change one; both leave it waiting for the owner. Only
 * the owner approves, turns down, pauses for good, resumes, runs by hand,
 * removes, and flips the stop-all switch.
 *
 * Only GET and POST are used, so the portal can reach every route over the
 * relay's REST passthrough.
 *
 * @module controllers/browser-scripts/browser-scripts.routes
 */

import { Router, type Request, type Response } from 'express';
import { callerAgentSession, getCallerIdentity, isOwnerCaller, ownerOnly, ownerOrVerifiedAgent } from '../../middleware/caller-identity.middleware.js';
import { BrowserScriptInvalidError } from '../../services/browser-scripts/browser-script-review.js';
import { BrowserScriptError, BrowserScriptService } from '../../services/browser-scripts/browser-script.service.js';

/** 403 for an agent on the owner's side of browser scripts. */
const OWNER_ONLY_SCRIPTS = Object.freeze({
	success: false,
	code: 'agent_not_owner',
	error: 'Only the owner can approve, resume, run, remove or stop browser scripts. An agent can submit a script (POST /api/browser-scripts) and the owner is asked.',
});

type Handler = (service: BrowserScriptService, req: Request, res: Response) => Promise<unknown>;

/**
 * Run a handler against the service and answer with its value or its error.
 *
 * @param fn - The handler
 * @returns Express handler
 */
function handle(fn: Handler) {
	return async (req: Request, res: Response): Promise<void> => {
		const service = BrowserScriptService.getInstance();
		if (!service) {
			res.status(503).json({ success: false, code: 'not_started', error: 'Browser scripts are not running on this machine yet.' });
			return;
		}
		try {
			res.json({ success: true, data: await fn(service, req, res) });
		} catch (err) {
			if (err instanceof BrowserScriptInvalidError) {
				res.status(400).json({ success: false, code: 'invalid', error: err.message, problems: err.problems });
			} else if (err instanceof BrowserScriptError) {
				res.status(err.status).json({ success: false, code: err.code, error: err.message });
			} else {
				res.status(500).json({ success: false, code: 'error', error: err instanceof Error ? err.message : String(err) });
			}
		}
	};
}

/** Who is submitting: the owner, or the agent session. */
const submitter = (req: Request): string => (isOwnerCaller(req) ? 'owner' : callerAgentSession(req) ?? 'unknown');

/**
 * The browser-scripts router.
 *
 * @returns Express router
 */
export function createBrowserScriptsRouter(): Router {
	const router = Router();
	const owner = ownerOnly(OWNER_ONLY_SCRIPTS);
	const author = ownerOrVerifiedAgent('Submitting a browser script');

	router.get('/', handle((s) => s.list()));
	router.post('/', author, handle((s, req) => s.submit(req.body, submitter(req))));
	// Before `/:id`.
	router.post('/stop-all', owner, handle(async (s, req) => ({ stopped: await s.setStopped((req.body as { stopped?: unknown })?.stopped !== false) })));

	router.get('/:id', handle((s, req) => s.get(req.params.id)));
	router.post('/:id', author, handle((s, req) => s.update(req.params.id, req.body, submitter(req))));
	router.post('/:id/approve', owner, handle((s, req) => {
		const hash = (req.body as { hash?: unknown })?.hash;
		if (typeof hash !== 'string' || !hash) throw new BrowserScriptError(400, 'hash_required', 'Send the hash of the version you are approving.');
		return s.approve(req.params.id, hash, getCallerIdentity(req).kind === 'relay-owner' ? 'portal' : 'dashboard');
	}));
	router.post('/:id/reject', owner, handle((s, req) => s.reject(req.params.id)));
	// Anyone may stop a script; only the owner starts it again.
	router.post('/:id/pause', author, handle((s, req) => s.pause(req.params.id, isOwnerCaller(req) ? 'Paused by you' : `Paused by ${submitter(req)}`)));
	router.post('/:id/resume', owner, handle((s, req) => s.resume(req.params.id)));
	router.post('/:id/run', owner, handle((s, req) => s.runNow(req.params.id)));
	router.post('/:id/delete', owner, handle(async (s, req) => {
		await s.remove(req.params.id);
		return { removed: true };
	}));
	router.get('/:id/runs', handle((s, req) => s.runs(req.params.id)));
	router.get('/:id/runs/:runId', handle((s, req) => s.run(req.params.id, req.params.runId)));
	return router;
}
