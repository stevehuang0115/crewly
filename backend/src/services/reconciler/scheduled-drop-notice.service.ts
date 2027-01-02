/**
 * Tells the owner when a scheduled run is dropped without ever reaching its
 * agent (CREW-2271). One message per schedule inside the repeat window; a
 * message Slack could not take is kept and sent again.
 *
 * @module services/reconciler/scheduled-drop-notice
 */

import { promises as fs } from 'fs';
import path from 'path';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import type { Team } from '../../types/index.js';
import { DIRECT_DELIVERY_CONSTANTS, SCHEDULED_WORK_CONSTANTS } from '../../constants.js';
import { memberAgentId } from '../../utils/member-session-name.utils.js';
import { isSessionPaused, isTeamPausedNow } from '../team/team-pause.registry.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { scheduleKeyOf } from './scheduled-run.js';
import type { Trigger } from '../../types/v2/trigger.types.js';

/** What the notice reads of a trigger. */
export type NoticeTrigger = Pick<Trigger, 'type' | 'createdBy' | 'createdBySession' | 'internal'>;

/** A message for the owner. */
export interface ScheduledDropMessage {
	title: string;
	message: string;
	urgent: boolean;
}

/** What the service needs from the rest of Crewly. */
export interface ScheduledDropNoticeDeps {
	/** Send to the owner; false when it could not be sent */
	notify: (notice: ScheduledDropMessage) => Promise<boolean>;
	/** Teams, to name the agent and the reason */
	getTeams: () => Promise<Team[]>;
	/** A trigger by id, or undefined when it no longer exists */
	trigger: (triggerId: string) => NoticeTrigger | undefined;
	/** File the sent and waiting messages are kept in */
	statePath: string;
	/** Clock (tests) */
	now?: () => number;
}

interface State {
	/** Schedule key to the time the owner was last told */
	sent: Record<string, number>;
	/** Messages that could not be sent yet, by schedule key */
	pending: Record<string, ScheduledDropMessage>;
}

/**
 * Owner notice for dropped scheduled runs.
 */
export class ScheduledDropNoticeService {
	private readonly logger: ComponentLogger = LoggerService.getInstance().createComponentLogger('ScheduledDropNotice');
	private queue: Promise<void> = Promise.resolve();
	private retryTimer: ReturnType<typeof setTimeout> | null = null;

	/** @param deps - Owner channel, team lookup and state file */
	constructor(private readonly deps: ScheduledDropNoticeDeps) {}

	/**
	 * Report a WorkItem that expired. Does nothing unless it is a scheduled run
	 * that was still queued and never delivered. The owner hears about cron
	 * tasks and about triggers no agent made; an agent's own timer is logged.
	 *
	 * @param wi - The item as it was before it was cancelled
	 */
	async dropped(wi: WorkItem): Promise<void> {
		if (wi.status !== 'queued' || wi.metadata?.[DIRECT_DELIVERY_CONSTANTS.DELIVERED_AT_KEY]) return;
		const key = scheduleKeyOf(wi, (id) => this.deps.trigger(id)?.type);
		if (!key) return;
		if (key.startsWith('trigger:') && !this.isForOwner(wi.triggerId as string)) {
			this.logger.info('Scheduled run dropped undelivered; not an owner schedule', { triggerId: wi.triggerId, workItemId: wi.id });
			return;
		}
		const notice = await this.compose(wi);
		await this.serial(async (state) => {
			const last = state.sent[key];
			if (last !== undefined && this.now() - last < SCHEDULED_WORK_CONSTANTS.NOTICE_REPEAT_MS) return;
			state.pending[key] = notice;
		});
		await this.flush();
	}

	/** Send what is waiting; what cannot be sent stays and is retried. */
	async flush(): Promise<void> {
		await this.serial(async (state) => {
			for (const [key, notice] of Object.entries(state.pending)) {
				const sent = await this.deps.notify(notice).catch(() => false);
				if (!sent) continue;
				delete state.pending[key];
				state.sent[key] = this.now();
			}
			if (Object.keys(state.pending).length > 0) this.scheduleRetry();
		});
	}

	/** Stop the retry timer. */
	stop(): void {
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = null;
	}

	/** A trigger whose creator is known and is neither an agent nor Crewly's plumbing. */
	private isForOwner(triggerId: string): boolean {
		const trigger = this.deps.trigger(triggerId);
		if (!trigger || trigger.createdBySession || trigger.internal) return false;
		return !(SCHEDULED_WORK_CONSTANTS.AGENT_TRIGGER_CREATORS as readonly string[]).includes(trigger.createdBy);
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	private scheduleRetry(): void {
		if (this.retryTimer) return;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			void this.flush();
		}, SCHEDULED_WORK_CONSTANTS.NOTICE_RETRY_MS);
		this.retryTimer.unref?.();
	}

	/** Build the one plain message: the task, who it was for and why. */
	private async compose(wi: WorkItem): Promise<ScheduledDropMessage> {
		const teams = await this.deps.getTeams().catch(() => [] as Team[]);
		let who = wi.target ?? 'no agent';
		let reason = 'the agent it was meant for no longer exists';
		for (const team of teams) {
			const member = (team.members ?? []).find(
				(m) => m.sessionName === wi.target || memberAgentId(team.name, m) === wi.target,
			);
			if (!member) continue;
			who = `${member.name} (${team.name})`;
			if (isTeamPausedNow(team) || isSessionPaused(wi.target as string)) reason = 'the team is paused';
			else if (member.lastStartError) reason = `the agent failed to start: ${member.lastStartError.reason}`;
			else if (member.dropoutReason === 'manual') reason = 'the agent was stopped and not started again';
			else reason = 'Crewly could not get it to the agent';
			break;
		}
		const task = (wi.description || wi.title).replace(/\s+/g, ' ').trim().slice(0, SCHEDULED_WORK_CONSTANTS.NOTICE_TASK_CHARS);
		return {
			title: 'A scheduled task was not done',
			message: `"${task}" for ${who} was not delivered in time and has been dropped. Reason: ${reason}.`,
			urgent: false,
		};
	}

	/** Run one read-change-write of the state file at a time. */
	private serial(change: (state: State) => Promise<void>): Promise<void> {
		const run = this.queue.then(async () => {
			let state: State = { sent: {}, pending: {} };
			try {
				state = { ...state, ...(JSON.parse(await fs.readFile(this.deps.statePath, 'utf8')) as Partial<State>) };
			} catch {
				// No file yet (or unreadable): start empty.
			}
			await change(state);
			await fs.mkdir(path.dirname(this.deps.statePath), { recursive: true });
			await fs.writeFile(this.deps.statePath, JSON.stringify(state, null, 2));
		});
		this.queue = run.catch((err: unknown) => {
			this.logger.warn('Could not record a dropped scheduled task', { error: err instanceof Error ? err.message : String(err) });
		});
		return this.queue;
	}
}
