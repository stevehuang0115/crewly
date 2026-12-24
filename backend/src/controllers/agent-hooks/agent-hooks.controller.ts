/**
 * Agent Hooks Controller
 *
 * Receives Claude Code agent-status hook events from
 * `config/hooks/agent-status/report.sh` (#815). The hook sends only an event
 * name, a notification type, a tool-use id, a subagent id and its session
 * (X-Agent-Session); anything else in the body is ignored and never stored
 * or logged (the one exception: a PreToolUse's `toolInput` slice, reduced at once by the
 * owner board's normalizer and never kept raw, crewly#1247). Events feed both the waiting-on-human signal and the runtime
 * turn state (specs/2026-10-02-restart-busy-and-resume.md).
 *
 * @module controllers/agent-hooks/agent-hooks.controller
 */

import type { Request, Response } from 'express';
import { AGENT_STATUS_HOOK_CONSTANTS, CREDENTIAL_GUARD_CONSTANTS, ORCHESTRATOR_SESSION_NAME, OWNER_HOOK_MESSAGE_CONSTANTS, TEAM_ROSTER_CONSTANTS, TL_DELEGATION_CONSTANTS, TRACE_CONSTANTS, TURN_STATE_CONSTANTS } from '../../constants.js';
import { TeamRosterService } from '../../services/team-roster/team-roster.service.js';
import { TlDelegationService } from '../../services/tl-delegation/tl-delegation.service.js';
import { CredentialGuardAlertService } from '../../services/monitoring/credential-guard-alerts.js';
import { recordHookEvent } from '../../services/monitoring/agent-hook-state.js';
import { AgentTurnStateService, type TurnHookIds } from '../../services/monitoring/agent-turn-state.js';
import { traceSubagentSendBack } from '../../services/trace/trace-recorder.js';
import { noteLongCommand, takeLongCommandNote } from '../../services/messaging/long-command-note.js';
import { HOOK_NOTE_JOIN_RESERVE, buildOwnerHookNote, defaultOverflowWriter, joinHookNotes, takeOwnerHookMessage } from '../../services/messaging/owner-hook-message.js';
import { urgentHookNoteFor } from '../../services/messaging/urgent-message.js';
import { WindDownService } from '../../services/system/wind-down.service.js';
import { ToolTimingService } from '../../services/trace/tool-timing.service.js';
import { getBoardActivity } from '../../services/board/board-activity.tracker.js';
import { parseToolInput } from '../../services/board/board-activity.normalizer.js';
import { reportRuntimeWorking } from '../../services/runtime-fallback/effective-runtime.js';
import { liftUsageLimit } from '../../services/runtime-fallback/usage-limit-state.js';

/** Header the hook identifies its session with (same as the skills' lib.sh). */
const SESSION_HEADER = 'x-agent-session';

/**
 * POST /api/agent-hooks
 *
 * Validates the session header and the two identifier fields against fixed
 * allowlists, then records the signal.
 *
 * - 400 when the session header is missing or malformed, the event is not one
 *   the hook is registered for, or the notification type is unknown
 * - 202 with `{ recorded: boolean }` otherwise (false: the event says nothing
 *   about waiting or turns, e.g. an idle prompt)
 * - `toolUseId` / `agentId` are optional; anything but a plain identifier is a 400
 * - `source` (SessionStart) must be startup / resume / clear / compact
 * - A `SessionStart` of the orchestrator after a `compact` or `clear` answers the team roster as
 *   `additionalContext` (the context just lost the prompt that carried it; specs/2026-10-10-team-roster.md)
 * - `SubagentSendBack` (from the subagent guard) is recorded in the session's
 *   run trace only; 202 with `recorded` = whether the session had a trace
 *
 * @param req - Express request; body `{ event: string, notificationType?: string, toolName?: string }`. A
 *   `PostToolUse` with `toolName` may answer `additionalContext`: the next owner message waiting in the
 *   agent's queue (main agent only — a PostToolUse with `agentId` is a subagent's tool call, whose
 *   context the agent never sees), then the team-lead nudge (crewly#1083); at most one owner message,
 *   total size capped
 * @param res - Express response
 */
export function receiveAgentHook(req: Request, res: Response): void {
	const C = AGENT_STATUS_HOOK_CONSTANTS;
	const rawSession = req.headers[SESSION_HEADER];
	const sessionName = typeof rawSession === 'string' ? rawSession : '';
	if (!C.SESSION_NAME_PATTERN.test(sessionName)) {
		res.status(400).json({ success: false, error: 'missing or invalid X-Agent-Session' });
		return;
	}

	const body = (req.body ?? {}) as { event?: unknown; notificationType?: unknown; toolUseId?: unknown; agentId?: unknown; source?: unknown; toolName?: unknown };
	const event = typeof body.event === 'string' ? body.event : '';
	// The subagent guard (#852) sent a no-op subagent back: a trace event only
	// (autonomy metrics, #984); it says nothing about waiting on a human.
	if (event === TRACE_CONSTANTS.SUBAGENT_SENDBACK_HOOK_EVENT) {
		res.status(202).json({ success: true, recorded: traceSubagentSendBack(sessionName) });
		return;
	}
	// The credential guard blocked this agent (specs/2026-10-04-agent-credential-
	// isolation.md, layer 4): a WARN, and the owner hears once per agent per day.
	// Only the rule id and runtime label are read; anything else is ignored.
	if (event === CREDENTIAL_GUARD_CONSTANTS.BLOCKED_EVENT) {
		const raw = req.body as { rule?: unknown; runtime?: unknown };
		const rule = typeof raw.rule === 'string' && CREDENTIAL_GUARD_CONSTANTS.RULE_PATTERN.test(raw.rule) ? raw.rule : null;
		if (!rule) {
			res.status(400).json({ success: false, error: 'invalid rule' });
			return;
		}
		const runtime = typeof raw.runtime === 'string' && CREDENTIAL_GUARD_CONSTANTS.RUNTIME_PATTERN.test(raw.runtime) ? raw.runtime : undefined;
		const outcome = CredentialGuardAlertService.getInstance().record({ sessionName, rule, runtime });
		res.status(202).json({ success: true, recorded: true, notified: outcome.notified });
		return;
	}
	if (!(C.EVENTS as readonly string[]).includes(event)) {
		res.status(400).json({ success: false, error: 'unsupported event' });
		return;
	}

	let notificationType: string | undefined;
	if (body.notificationType !== undefined) {
		if (
			typeof body.notificationType !== 'string' ||
			!(C.KNOWN_NOTIFICATION_TYPES as readonly string[]).includes(body.notificationType)
		) {
			res.status(400).json({ success: false, error: 'unsupported notificationType' });
			return;
		}
		notificationType = body.notificationType;
	}

	const ids: TurnHookIds = {};
	for (const key of ['toolUseId', 'agentId'] as const) {
		const value = body[key];
		if (value === undefined) continue;
		if (typeof value !== 'string' || !TURN_STATE_CONSTANTS.ID_PATTERN.test(value)) {
			res.status(400).json({ success: false, error: `invalid ${key}` });
			return;
		}
		ids[key] = value;
	}
	if (body.source !== undefined) {
		if (typeof body.source !== 'string' || !(TURN_STATE_CONSTANTS.SESSION_START_SOURCES as readonly string[]).includes(body.source)) {
			res.status(400).json({ success: false, error: 'invalid source' });
			return;
		}
		ids.source = body.source;
	}

	let toolName: string | undefined;
	if (body.toolName !== undefined) {
		if (typeof body.toolName !== 'string' || !TL_DELEGATION_CONSTANTS.TOOL_NAME_PATTERN.test(body.toolName)) {
			res.status(400).json({ success: false, error: 'invalid toolName' });
			return;
		}
		toolName = body.toolName;
	}

	// Tool timing: pair PreToolUse with PostToolUse / PostToolUseFailure by tool-use id and
	// record one `tool.call` (names and numbers only; the command is read once for the
	// skill name and never kept).
	try {
		const timing = ToolTimingService.getInstance();
		if (event === 'PreToolUse' && ids.toolUseId && toolName) {
			const raw = (req.body as { toolInput?: { command?: unknown } }).toolInput?.command;
			timing.onStart({ session: sessionName, toolUseId: ids.toolUseId, toolName, ...(typeof raw === 'string' ? { command: raw } : {}), at: Date.now() });
		} else if ((event === 'PostToolUse' || event === 'PostToolUseFailure') && ids.toolUseId) {
			// A subagent's command does not hold the main agent's turn the same way.
			if (!ids.agentId) noteLongCommand(sessionName, toolName, timing.runningFor(sessionName, ids.toolUseId, Date.now()));
			timing.onEnd(sessionName, ids.toolUseId, event === 'PostToolUseFailure', Date.now());
		}
	} catch {
		// timing must never break a hook
	}
	// A failed tool call is not a state change the board, the turn state or the notes care about.
	if (event === 'PostToolUseFailure') {
		res.status(202).json({ success: true, recorded: false });
		return;
	}
	// Owner board (crewly#1247): what the agent is doing. The tool input slice (PreToolUse
	// only) is reduced to a path / command name / host here and never stored raw.
	try {
		getBoardActivity().recordHook(sessionName, event, {
			...(toolName ? { toolName } : {}),
			...(event === 'PreToolUse' ? { toolInput: parseToolInput((req.body as { toolInput?: unknown }).toolInput) } : {}),
			...(ids.toolUseId ? { toolUseId: ids.toolUseId } : {}),
			...(notificationType ? { notificationType } : {}),
			...(ids.agentId ? { isSubagent: true } : {}),
		});
	} catch {
		// the board must never break a hook
	}
	// The model just produced a tool call, which it cannot do while its account
	// is out of usage: a stale out-of-usage mark on that account is cleared.
	if (event === 'PreToolUse') reportRuntimeWorking(sessionName);
	const signal = recordHookEvent(sessionName, event, notificationType);
	const turnChanged = AgentTurnStateService.getInstance().recordHook(sessionName, event, ids);
	// A finished turn or tool call means the runtime is working again: lift a
	// usage-limit state now instead of holding the agent until the parsed reset.
	if (event === 'Stop' || event === 'PostToolUse') liftUsageLimit(sessionName);
	const recorded = signal !== null || turnChanged;
	// The orchestrator's context was just compacted or cleared: the roster in
	// its start prompt is gone, so hand it back (never blocks: no note on failure).
	if (
		event === 'SessionStart' &&
		sessionName === ORCHESTRATOR_SESSION_NAME &&
		ids.source !== undefined &&
		(TEAM_ROSTER_CONSTANTS.REINJECT_SOURCES as readonly string[]).includes(ids.source)
	) {
		void TeamRosterService.getInstance()
			.renderForPrompt()
			.catch(() => '')
			.then((roster) => {
				res.status(202).json({ success: true, recorded, ...(roster ? { additionalContext: roster } : {}) });
			});
		return;
	}
	// A PostToolUse with a tool name may come back with notes the hook hands
	// to Claude Code as additionalContext: an owner message waiting in the
	// queue (handed over at this tool boundary instead of at the end of the
	// turn) and the team-lead execution nudge (crewly#1083). Never blocks: no
	// note on any failure.
	if (event === 'PostToolUse' && toolName) {
		let ownerNote: Promise<string | null> = Promise.resolve(null);
		if (!ids.agentId) {
			try {
				// A wind-down note (Crewly is shutting down / restarting) goes first.
				// The owner note gets the room the other notes leave, so the
				// owner's text is fitted (or pointed to) instead of sliced.
				const windDown = WindDownService.getInstance()?.noteForHook(sessionName) ?? null;
				const ceiling = OWNER_HOOK_MESSAGE_CONSTANTS.MAX_CONTEXT_CHARS - HOOK_NOTE_JOIN_RESERVE;
				const room = ceiling - (windDown ? windDown.length + 2 : 0);
				// One message per call: an owner message first; an urgent lead/delegator
				// message (CREW-844) at the next call when none is waiting for the owner.
				const owner = takeOwnerHookMessage(sessionName);
				if (owner) {
					// A team lead with members is told to stop and answer now, with the
					// members free to take the request; everyone else gets the usual note.
					ownerNote = TlDelegationService.getInstance()
						.ownerAnswerNoteFor(sessionName, owner)
						.catch(() => null)
						.then((leadNote) =>
							joinHookNotes(
								[windDown, buildOwnerHookNote(owner, room, { overflow: defaultOverflowWriter(sessionName), ...(leadNote ? { leadNote } : {}) })],
								ceiling,
							),
						)
						.catch(() => null);
				} else {
					ownerNote = Promise.resolve(joinHookNotes([windDown, urgentHookNoteFor(sessionName, process.env, undefined, room)], ceiling));
				}
			} catch {
				ownerNote = Promise.resolve(null);
			}
		}
		void Promise.all([
			ownerNote,
			TlDelegationService.getInstance()
				.observeToolUse(sessionName, toolName)
				.catch(() => null),
		]).then(([owner, note]) => {
			// A subagent's boundary would hand the note to the subagent.
			const longCommand = ids.agentId ? null : takeLongCommandNote(sessionName);
			const additionalContext = joinHookNotes([owner, note, longCommand]);
			res.status(202).json({ success: true, recorded, ...(additionalContext ? { additionalContext } : {}) });
		});
		return;
	}
	res.status(202).json({ success: true, recorded });
}
