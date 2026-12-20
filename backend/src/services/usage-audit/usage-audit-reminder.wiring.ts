/**
 * Usage-audit reminders — the real dependencies.
 *
 * Delivery follows the convention for system notices (scheduled checks, the
 * janitor's notices): a reminder never starts a stopped agent. A running
 * lead gets it through the normal agent delivery path
 * (`AgentRegistrationService.sendMessageToAgent`: held while busy, out of
 * usage or capped), marked as a system turn and not owner-authored (no owner
 * priority). A lead that is not running gets it on its persistent message
 * queue, delivered when it next registers. Either way a newer reminder for
 * the same team replaces an older one still queued (`supersedeKey`).
 *
 * @module services/usage-audit/usage-audit-reminder.wiring
 */

import * as path from 'path';
import { USAGE_AUDIT_TRIGGER_CONSTANTS as C } from '../../constants.js';
import { safeReadJson, atomicWriteJson } from '../../utils/file-io.utils.js';
import { findPackageRoot } from '../../utils/package-root.js';
import { LoggerService } from '../core/logger.service.js';
import { StorageService } from '../core/storage.service.js';
import { eventTokens, TokenUsageService } from '../monitoring/token-usage.service.js';
import { withQueueMeta } from '../messaging/queue-priority.js';
import { SubAgentMessageQueue } from '../messaging/sub-agent-message-queue.service.js';
import { noteSystemTurn } from '../people/acting-for.service.js';
import { getSessionBackendSync } from '../session/session-backend.factory.js';
import { getSettingsService } from '../settings/settings.service.js';
import { noteScheduledTurn } from '../slack/slack-auto-working.service.js';
import { teamUsageFromEvents, UsageAuditReminderService, type ReminderState } from './usage-audit-reminder.service.js';

/** The agent-delivery surface used. */
export interface ReminderRegistration {
	sendMessageToAgent(session: string, message: string): Promise<{ success: boolean; queued?: boolean; error?: string }>;
	getInProcessRuntime(session: string): unknown;
}

/** What {@link createReminderDelivery} needs. */
export interface ReminderDeliveryDeps {
	/** The lead's session runs (PTY or in-process) */
	isRunning: (session: string) => boolean;
	/** Deliver to a running agent (normal path) */
	send: (session: string, text: string) => Promise<{ success: boolean; queued?: boolean }>;
	/** Put a message on a stopped agent's persistent queue */
	enqueue: (session: string, text: string, supersedeKey: string) => void;
	/** Mark the coming turn as a system / scheduled one (not an owner message) */
	noteTurn: (session: string) => void;
	/** Run a delivery with queue metadata, so a held copy carries the supersede key */
	withMeta: <T>(session: string, text: string, supersedeKey: string, fn: () => T) => T;
}

/**
 * The reminder delivery: running → normal delivery as a system turn;
 * not running → queued for the next start, never started for this.
 *
 * @param deps - Liveness, send, queue, turn marker
 * @returns `deliver(session, text, supersedeKey)` → delivered or queued
 */
export function createReminderDelivery(deps: ReminderDeliveryDeps): (session: string, text: string, supersedeKey: string) => Promise<boolean> {
	return async (session, text, supersedeKey) => {
		if (!deps.isRunning(session)) {
			deps.enqueue(session, text, supersedeKey);
			return true;
		}
		deps.noteTurn(session);
		const r = await deps.withMeta(session, text, supersedeKey, () => deps.send(session, text));
		return r.success || r.queued === true;
	};
}

/**
 * Whether reminders are on: the env switch (`0` / `false` = off) wins, then
 * `general.usageAuditReminders` (default on).
 *
 * @param env - Environment
 * @param setting - The setting's value (undefined = default)
 * @returns True when on
 */
export function remindersEnabled(env: NodeJS.ProcessEnv, setting: boolean | undefined): boolean {
	const v = env[C.ENV_SWITCH]?.trim().toLowerCase();
	if (v === '0' || v === 'false' || v === 'off') return false;
	return setting !== false;
}

/** What the composition root provides. */
export interface UsageAuditReminderWiringInput {
	crewlyHome: string;
	/** The agent registration service, once it runs */
	registration: () => ReminderRegistration | null;
	/** Package root (for the team-leader skills path) */
	packageRoot?: string;
}

/**
 * Build and start the reminder service.
 *
 * @param input - Composition-root hooks
 * @returns The running service
 */
export function startUsageAuditReminders(input: UsageAuditReminderWiringInput): UsageAuditReminderService {
	const logger = LoggerService.getInstance().createComponentLogger('UsageAuditReminders');
	const statePath = path.join(input.crewlyHome, C.STATE_FILE);
	const storage = StorageService.getInstance();
	const deliver = createReminderDelivery({
		isRunning: (session) => {
			try {
				return !!getSessionBackendSync()?.sessionExists(session) || !!input.registration()?.getInProcessRuntime(session);
			} catch {
				return false;
			}
		},
		send: async (session, text) => {
			const reg = input.registration();
			if (!reg) return { success: false };
			return reg.sendMessageToAgent(session, text);
		},
		enqueue: (session, text, supersedeKey) => SubAgentMessageQueue.getInstance().enqueue(session, text, { queueMeta: { supersedeKey } }),
		noteTurn: (session) => {
			noteSystemTurn(session);
			noteScheduledTurn(session);
		},
		withMeta: (session, text, supersedeKey, fn) => withQueueMeta(session, text, { supersedeKey }, fn),
	});
	const service = new UsageAuditReminderService({
		teams: () => storage.getTeams(),
		usage: async (nowMs) =>
			teamUsageFromEvents(
				await storage.getTeams(),
				(visit, since) => TokenUsageService.getInstance().forEachEvent((session, e) => visit(session, Date.parse(e.timestamp), eventTokens(e).total), since),
				nowMs,
			),
		deliver,
		readState: async () => (await safeReadJson<ReminderState | null>(statePath, null)) ?? { teams: {} },
		writeState: (state) => atomicWriteJson(statePath, state),
		enabled: async () => remindersEnabled(process.env, (await getSettingsService().getSettings()).general.usageAuditReminders),
		tlSkillsPath: path.join(input.packageRoot ?? findPackageRoot(process.cwd()), 'config', 'skills', 'team-leader'),
		logger,
	});
	service.start();
	return service;
}
