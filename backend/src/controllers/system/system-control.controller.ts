/**
 * Owner-only Upgrade / Restart endpoints
 * (specs/2026-10-01-upgrade-restart-controls.md).
 *
 * - `GET  /api/system/update-status`  — versions, install kind, relauncher, busy agents, progress
 * - `POST /api/system/upgrade { when }` — npm global installs only; 409 on a source checkout
 * - `POST /api/system/restart { when, graceSeconds? }` — graceful drained restart that always comes back;
 *   `now` first tells the agents to wind down (wait up to graceSeconds, default 180)
 * - `POST /api/system/shutdown { graceSeconds? }` — wind the agents down, stop them and Crewly; it stays down
 *   (default grace 300 s, max 900)
 * - `POST /api/system/wind-down/skip` — stop waiting for the agents and go ahead
 *
 * An agent may POST upgrade / restart with `when: 'idle'` right after the owner
 * asked that agent for it in a message (services/system/owner-asked.ts).
 * Otherwise owner only (#999): agents get 403 and a caller without an owner
 * credential (dashboard session, relay, API token) gets 401. Non-loopback
 * callers still need the API token (the global API-token middleware in front
 * of `/api`).
 *
 * @module controllers/system/system-control
 */

import type { Request, Response, Router } from 'express';
import { SAFE_RESTART, SYSTEM_CONTROL_CONSTANTS, TICKET_CONSTANTS } from '../../constants.js';
import { readAgentSessionHeader } from '../../utils/agent-caller.utils.js';
import { getCallerIdentity, rejectNonOwner } from '../../middleware/caller-identity.middleware.js';
import { getOwnerMessageWatchdog } from '../../services/messaging/owner-message-watchdog.service.js';
import { findOwnerAsk, type OwnerAskCandidate, type OwnerAskKind } from '../../services/system/owner-asked.js';
import { getClientAddress } from '../../middleware/api-token.middleware.js';
import { LoggerService } from '../../services/core/logger.service.js';
import {
	SystemControlService,
	type SystemActionWhen,
	type SystemActionAccepted,
	type SystemActionRefusal,
} from '../../services/system/system-control.service.js';

const logger = LoggerService.getInstance().createComponentLogger('SystemControl');

/**
 * Let only the owner through: agents get 403, a caller with no owner
 * credential 401 (#999 — a missing `X-Agent-Session` is not the owner).
 *
 * @param req - Request
 * @param res - Response
 * @param action - What was attempted (log)
 * @returns True when the caller may proceed
 */
export function ensureOwnerCaller(req: Request, res: Response, action: string): boolean {
	const refused = rejectNonOwner(req, res, {
		success: false,
		code: SYSTEM_CONTROL_CONSTANTS.CODES.OWNER_ONLY,
		error: SYSTEM_CONTROL_CONSTANTS.MESSAGES.OWNER_ONLY,
	});
	if (refused) {
		logger.warn(`Refused ${action} from a non-owner caller`, {
			agentSession: readAgentSessionHeader(req),
			kind: getCallerIdentity(req).kind,
			address: getClientAddress(req),
		});
	}
	return !refused;
}

/**
 * Who pressed the button, for the logs and the progress record.
 *
 * @param req - Request
 * @returns e.g. `dashboard from 192.168.1.20`, `phone (relay)`, `api from 127.0.0.1`
 */
export function describeActor(req: Pick<Request, 'headers' | 'socket'>): string {
	const header = (name: string): string | undefined => {
		const v = req.headers[name];
		return Array.isArray(v) ? v[0] : v;
	};
	const identity = getCallerIdentity(req as Request);
	if (identity.kind === 'relay-owner' || header(TICKET_CONSTANTS.CLIENT_HEADER) === TICKET_CONSTANTS.MOBILE_CLIENT) return 'phone (relay)';
	const who = identity.via === 'owner-session' ? 'dashboard' : 'api';
	const address = getClientAddress(req as Request);
	return address ? `${who} from ${address}` : who;
}

/**
 * Parse the `when` body field (default `idle`).
 *
 * @param body - Request body
 * @returns The value, or null when invalid
 */
export function parseWhen(body: unknown): SystemActionWhen | null {
	const raw = body && typeof body === 'object' ? (body as { when?: unknown }).when : undefined;
	if (raw === undefined || raw === null || raw === '') return 'idle';
	return (SYSTEM_CONTROL_CONSTANTS.WHEN_VALUES as readonly unknown[]).includes(raw) ? (raw as SystemActionWhen) : null;
}

/**
 * Parse the optional `graceSeconds` body field.
 *
 * @param body - Request body
 * @returns The seconds, undefined when absent, 'invalid' when not a number in range
 */
export function parseGraceSeconds(body: unknown): number | undefined | 'invalid' {
	const raw = body && typeof body === 'object' ? (body as { graceSeconds?: unknown }).graceSeconds : undefined;
	if (raw === undefined || raw === null || raw === '') return undefined;
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > SAFE_RESTART.WIND_DOWN_MAX_GRACE_SECONDS) return 'invalid';
	return Math.floor(raw);
}

/**
 * The service, or a 503.
 *
 * @param res - Response
 * @returns The service or null (answered)
 */
function serviceOr503(res: Response): SystemControlService | null {
	const svc = SystemControlService.getInstance();
	if (!svc) {
		res.status(503).json({
			success: false,
			code: SYSTEM_CONTROL_CONSTANTS.CODES.UNAVAILABLE,
			error: SYSTEM_CONTROL_CONSTANTS.MESSAGES.UNAVAILABLE,
		});
	}
	return svc;
}

/**
 * Send an accepted / refused action answer.
 *
 * @param res - Response
 * @param result - Service answer
 */
function sendResult(res: Response, result: SystemActionAccepted | SystemActionRefusal): void {
	if (result.ok) {
		res.status(202).json({ success: true, data: { action: result.action, escalated: result.escalated === true } });
		return;
	}
	res.status(result.httpStatus).json({ success: false, code: result.code, error: result.error });
}

/**
 * GET /api/system/update-status[?refresh=1]
 *
 * @param req - Request
 * @param res - `{ success, data: UpdateStatus }`
 */
export async function getUpdateStatus(req: Request, res: Response): Promise<void> {
	if (!ensureOwnerCaller(req, res, 'update-status')) return;
	const svc = serviceOr503(res);
	if (!svc) return;
	try {
		const refresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
		res.json({ success: true, data: await svc.getStatus({ refresh }) });
	} catch (error) {
		logger.error('update-status failed', { error: error instanceof Error ? error.message : String(error) });
		res.status(500).json({ success: false, error: 'Could not read the update status' });
	}
}

/**
 * The owner message that lets this agent start the action: one the owner
 * wrote to it, still unanswered, recent, and asking for exactly this
 * (see owner-asked.ts). Never throws.
 *
 * @param kind - upgrade or restart
 * @param session - The calling agent's session, when known
 * @returns The message, or null
 */
function ownerAskHeldBy(kind: OwnerAskKind, session: string | undefined): OwnerAskCandidate | null {
	if (!session) return null;
	try {
		const owed = getOwnerMessageWatchdog()?.owedBy(session) ?? [];
		return findOwnerAsk(kind, owed, Date.now());
	} catch (error) {
		logger.warn('Could not read the owner messages an agent holds', { agentSession: session, error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/**
 * Shared body of the two POSTs.
 *
 * @param kind - upgrade or restart
 * @param req - Request
 * @param res - Response
 */
async function handleAction(kind: 'upgrade' | 'restart', req: Request, res: Response): Promise<void> {
	// An agent gets through only on the owner's own, just-written request.
	const identity = getCallerIdentity(req);
	const ownerAsk = identity.kind === 'agent' ? ownerAskHeldBy(kind, identity.session) : null;
	if (identity.kind === 'agent' && !ownerAsk) {
		logger.warn(`Refused ${kind} from an agent: no fresh owner message asks for it`, { agentSession: identity.session, via: identity.via });
		res.status(403).json({ success: false, code: SYSTEM_CONTROL_CONSTANTS.CODES.OWNER_ONLY, error: SYSTEM_CONTROL_CONSTANTS.MESSAGES.AGENT_NEEDS_OWNER_ASK });
		return;
	}
	if (!ownerAsk && !ensureOwnerCaller(req, res, kind)) return;
	const grace = parseGraceSeconds(req.body);
	if (grace === 'invalid') {
		res.status(400).json({ success: false, code: SYSTEM_CONTROL_CONSTANTS.CODES.BAD_REQUEST, error: '`graceSeconds` must be a number from 0 to 900' });
		return;
	}
	const when = parseWhen(req.body);
	if (!when) {
		res.status(400).json({ success: false, code: SYSTEM_CONTROL_CONSTANTS.CODES.BAD_REQUEST, error: "`when` must be 'idle' or 'now'" });
		return;
	}
	const force = (req.body as { force?: unknown } | undefined)?.force === true;
	if (ownerAsk && (when !== 'idle' || force || grace !== undefined)) {
		res.status(403).json({ success: false, code: SYSTEM_CONTROL_CONSTANTS.CODES.OWNER_ONLY, error: SYSTEM_CONTROL_CONSTANTS.MESSAGES.AGENT_IDLE_ONLY });
		return;
	}
	const svc = serviceOr503(res);
	if (!svc) return;
	if (ownerAsk && svc.getAction()?.ownerMessageKey === ownerAsk.key) {
		res.status(409).json({ success: false, code: SYSTEM_CONTROL_CONSTANTS.CODES.ALREADY_DONE, error: SYSTEM_CONTROL_CONSTANTS.MESSAGES.ALREADY_DONE });
		return;
	}
	const actor = ownerAsk ? `the owner's message to ${identity.session}` : describeActor(req);
	try {
		const result = kind === 'upgrade' ? await svc.requestUpgrade({ when, actor, ...(force ? { force: true } : {}), ...(ownerAsk ? { ownerMessageKey: ownerAsk.key } : {}) }) : await svc.requestRestart({ when, actor, ...(grace !== undefined ? { graceSeconds: grace } : {}), ...(ownerAsk ? { ownerMessageKey: ownerAsk.key } : {}) });
		logger.info(`POST /api/system/${kind}`, {
			when,
			requestedBy: actor,
			accepted: result.ok,
			...(result.ok ? { actionId: result.action.id, escalated: result.escalated === true } : { code: result.code, error: result.error }),
		});
		sendResult(res, result);
	} catch (error) {
		logger.error(`${kind} request failed`, { error: error instanceof Error ? error.message : String(error), requestedBy: actor });
		res.status(500).json({ success: false, error: `Could not start the ${kind}` });
	}
}

/**
 * POST /api/system/upgrade `{ when: 'idle' | 'now' }`
 *
 * @param req - Request
 * @param res - 202 `{ success, data: { action } }`, or 400/403/409/502/503
 */
export function postUpgrade(req: Request, res: Response): Promise<void> {
	return handleAction('upgrade', req, res);
}

/**
 * POST /api/system/restart `{ when: 'idle' | 'now' }`
 *
 * @param req - Request
 * @param res - 202 `{ success, data: { action } }`, or 400/403/409/503
 */
export function postRestart(req: Request, res: Response): Promise<void> {
	return handleAction('restart', req, res);
}

/**
 * POST /api/system/shutdown `{ graceSeconds?: number }`
 *
 * Owner only. Tells every running agent to wind down, waits, stops the agents
 * and the backend, and leaves a marker so no supervisor relaunches Crewly.
 *
 * @param req - Request
 * @param res - 202 `{ success, data: { action } }`, or 400/403/409/503
 */
export async function postShutdown(req: Request, res: Response): Promise<void> {
	if (!ensureOwnerCaller(req, res, 'shutdown')) return;
	const grace = parseGraceSeconds(req.body);
	if (grace === 'invalid') {
		res.status(400).json({ success: false, code: SYSTEM_CONTROL_CONSTANTS.CODES.BAD_REQUEST, error: '`graceSeconds` must be a number from 0 to 900' });
		return;
	}
	const svc = serviceOr503(res);
	if (!svc) return;
	const actor = describeActor(req);
	try {
		const result = await svc.requestShutdown({ actor, ...(grace !== undefined ? { graceSeconds: grace } : {}) });
		logger.info('POST /api/system/shutdown', {
			requestedBy: actor,
			accepted: result.ok,
			...(result.ok ? { actionId: result.action.id } : { code: result.code, error: result.error }),
		});
		sendResult(res, result);
	} catch (error) {
		logger.error('shutdown request failed', { error: error instanceof Error ? error.message : String(error), requestedBy: actor });
		res.status(500).json({ success: false, error: 'Could not start the shutdown' });
	}
}

/**
 * POST /api/system/wind-down/skip
 *
 * Owner only. Stops waiting for the agents during a wind-down.
 *
 * @param req - Request
 * @param res - 202 `{ success, data: { skipped: true } }`, or 409 when no wind-down is running
 */
export function postWindDownSkip(req: Request, res: Response): void {
	if (!ensureOwnerCaller(req, res, 'wind-down-skip')) return;
	const svc = serviceOr503(res);
	if (!svc) return;
	if (!svc.skipWindDown(describeActor(req))) {
		res.status(409).json({ success: false, code: SYSTEM_CONTROL_CONSTANTS.CODES.NOT_WINDING_DOWN, error: 'No wind-down is running.' });
		return;
	}
	res.status(202).json({ success: true, data: { skipped: true } });
}

/**
 * POST /api/system/input-guard-check `{ build?: string }`
 *
 * Classifies every live agent's input box with the given build's guard (see
 * specs/2026-10-04-release-input-guard-check.md). Owner only.
 *
 * @param req - Request
 * @param res - `{ success, data: InputGuardReport }`
 */
export async function postInputGuardCheck(req: Request, res: Response): Promise<void> {
	if (!ensureOwnerCaller(req, res, 'input-guard-check')) return;
	const svc = serviceOr503(res);
	if (!svc) return;
	const raw = (req.body as { build?: unknown } | undefined)?.build;
	if (raw !== undefined && (typeof raw !== 'string' || raw.trim() === '')) {
		res.status(400).json({ success: false, code: SYSTEM_CONTROL_CONSTANTS.CODES.BAD_REQUEST, error: '`build` must be a path' });
		return;
	}
	try {
		const report = await svc.runInputGuardCheck(typeof raw === 'string' ? raw : undefined);
		if (!report) {
			res.status(503).json({ success: false, code: SYSTEM_CONTROL_CONSTANTS.CODES.UNAVAILABLE, error: 'The input-guard check is not available on this install.' });
			return;
		}
		res.json({ success: true, data: report });
	} catch (error) {
		logger.error('input-guard-check failed', { error: error instanceof Error ? error.message : String(error) });
		res.status(500).json({ success: false, error: 'Could not run the input-guard check' });
	}
}

/**
 * Register the routes on an `/api` router.
 *
 * @param router - Router mounted at `/api`
 */
export function registerSystemControlRoutes(router: Router): void {
	router.get('/system/update-status', (req, res) => void getUpdateStatus(req, res));
	router.post('/system/upgrade', (req, res) => void postUpgrade(req, res));
	router.post('/system/restart', (req, res) => void postRestart(req, res));
	router.post('/system/shutdown', (req, res) => void postShutdown(req, res));
	router.post('/system/wind-down/skip', (req, res) => postWindDownSkip(req, res));
	router.post('/system/input-guard-check', (req, res) => void postInputGuardCheck(req, res));
}
