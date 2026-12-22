/**
 * Agent Permissions Controller
 *
 * The permission-ask hook (`config/hooks/agent-permission/ask.sh`) calls this
 * while Claude Code shows a permission dialog (or is about to show the
 * agent's multiple-choice question). The request is held until the owner
 * answers the decision card, the wait runs out, or the hook goes away
 * (specs/2026-12-22-agent-permission-levels.md).
 *
 * The tool input is reduced to a command, a file path or the question text
 * before anything else sees it, and its values are never logged.
 *
 * @module controllers/agent-permissions/agent-permissions.controller
 */

import type { Request, Response } from 'express';
import { PERMISSION_ASK_CONSTANTS } from '../../constants.js';
import { getCallerIdentity, isVerifiedAgent } from '../../middleware/caller-identity.middleware.js';
import type { AgentPermissionLevel } from '../../services/agent/permission-level.js';
import { resolveEffectivePermissionLevelForSession } from '../../services/agent/permission-level.resolver.js';
import { LoggerService } from '../../services/core/logger.service.js';
import { getPermissionAsks, type PermissionAnswer, type PermissionAskInput } from '../../services/permissions/permission-ask.service.js';
import { isPlainObject, reduceToolInput } from '../../services/permissions/permission-input.js';

/** Collaborators of the ask route (replaced in tests). */
export interface AskPermissionDeps {
	/** The permission-ask service, once it runs */
	asks: () => { ask(input: PermissionAskInput): Promise<PermissionAnswer | null> } | null;
	/** The permission level a session is really at */
	levelOf: (agentSession: string) => Promise<AgentPermissionLevel>;
}

const DEFAULT_DEPS: AskPermissionDeps = {
	asks: () => getPermissionAsks(),
	levelOf: (agentSession) => resolveEffectivePermissionLevelForSession(agentSession),
};

/**
 * Build the handler of POST /api/agent-permissions/ask.
 *
 * - 401 for a caller that is nobody; 403 for the owner or an agent whose
 *   session is not proven — only the agent's own hook may ask
 * - 400 for a bad `kind`, `toolName` or `toolInput`; 413 for a `toolInput`
 *   over {@link PERMISSION_ASK_CONSTANTS.MAX_INPUT_BYTES}
 * - 200 `{ success: true, answer }` otherwise. `answer` is null when there
 *   is nothing to hand to Claude Code: the agent is at the `full` level, the
 *   owner did not answer within the wait, or the owner cannot be asked. The
 *   terminal dialog then handles it.
 *
 * The agent session is the caller's verified identity, never a body field.
 *
 * @param deps - Collaborators (defaults: the running services)
 * @returns Express handler; body `{ kind: 'permission' | 'question', toolName: string, toolInput: object }`
 */
export function createAskPermissionHandler(deps: AskPermissionDeps = DEFAULT_DEPS): (req: Request, res: Response) => Promise<void> {
	const logger = LoggerService.getInstance().createComponentLogger('AgentPermissions');
	return async (req, res) => {
		const C = PERMISSION_ASK_CONSTANTS;
		const identity = getCallerIdentity(req);
		if (!isVerifiedAgent(identity) || !identity.session) {
			const known = identity.kind !== 'anonymous';
			res.status(known ? 403 : 401).json({ success: false, error: known ? 'only an agent\'s own permission hook may ask' : 'agent credentials required' });
			return;
		}
		const agentSession = identity.session;

		const body = (isPlainObject(req.body) ? req.body : {}) as { kind?: unknown; toolName?: unknown; toolInput?: unknown };
		if (body.kind !== 'permission' && body.kind !== 'question') {
			res.status(400).json({ success: false, error: 'kind must be permission or question' });
			return;
		}
		if (typeof body.toolName !== 'string' || !C.TOOL_NAME_PATTERN.test(body.toolName)) {
			res.status(400).json({ success: false, error: 'invalid toolName' });
			return;
		}
		if (!isPlainObject(body.toolInput)) {
			res.status(400).json({ success: false, error: 'toolInput must be an object' });
			return;
		}
		if (Buffer.byteLength(JSON.stringify(body.toolInput), 'utf-8') > C.MAX_INPUT_BYTES) {
			res.status(413).json({ success: false, error: 'toolInput is too large' });
			return;
		}
		if (body.kind === 'question' && body.toolName !== C.QUESTION_TOOL) {
			res.status(400).json({ success: false, error: `a question comes from ${C.QUESTION_TOOL}` });
			return;
		}
		const kind = body.kind;
		const toolName = body.toolName;
		const toolInput = reduceToolInput(toolName, body.toolInput);

		const noAnswer = (): void => {
			res.json({ success: true, answer: null });
		};
		try {
			// A stray hook of an agent that is not asking must not create cards.
			if ((await deps.levelOf(agentSession)) === 'full') return noAnswer();
			const asks = deps.asks();
			if (!asks) return noAnswer();

			// A long poll: the owner may take many minutes.
			req.socket?.setTimeout?.(0);
			req.setTimeout?.(0);
			res.setTimeout?.(0);
			const gone = new AbortController();
			let answered = false;
			// The hook going away before an answer means the owner used the
			// terminal dialog, or the agent stopped: the card is withdrawn.
			res.on('close', () => {
				if (!answered) gone.abort();
			});
			const answer = await asks.ask({ agentSession, kind, toolName, toolInput, signal: gone.signal });
			answered = true;
			if (gone.signal.aborted || res.writableEnded) return;
			res.json({ success: true, answer });
		} catch (err) {
			logger.warn('Permission ask failed — the terminal dialog handles it', { agentSession, tool: toolName, error: err instanceof Error ? err.message : String(err) });
			if (!res.headersSent) noAnswer();
		}
	};
}

/** POST /api/agent-permissions/ask with the running services. */
export const askAgentPermission = createAskPermissionHandler();
