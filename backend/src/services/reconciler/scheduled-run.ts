/**
 * Scheduled work (CREW-2271): which WorkItems a schedule produced, and which
 * stopped members may be started for them.
 *
 * @module services/reconciler/scheduled-run
 */

import type { WorkItem } from '../../types/v2/work-item.types.js';
import type { TeamMember } from '../../types/index.js';
import { SCHEDULED_WORK_CONSTANTS } from '../../constants.js';
import { isOwnerStopped } from '../agent/owner-stopped.registry.js';
import { isHousekeepingWorkItem } from './reconcile-rules.js';

/** Type of a trigger by id, or undefined when it no longer exists. */
export type TriggerTypeLookup = (triggerId: string) => string | undefined;

/**
 * The schedule a WorkItem is one run of: a cron task, or a trigger that fires
 * on time. Signal triggers (watchers on events) and Crewly's own chores are
 * not scheduled work.
 *
 * @param wi - WorkItem
 * @param triggerType - Looks up a trigger's type (a fired one-time trigger may be gone)
 * @returns A stable key for the schedule, or null when the item is not a scheduled run
 */
export function scheduleKeyOf(wi: WorkItem, triggerType?: TriggerTypeLookup): string | null {
	if (isHousekeepingWorkItem(wi)) return null;
	const meta = (wi.metadata ?? {}) as Record<string, unknown>;
	if (wi.type === 'cron_run' || meta['source'] === 'cron') {
		return `cron:${typeof meta['cronTaskId'] === 'string' ? meta['cronTaskId'] : wi.id}`;
	}
	if (!wi.triggerId) return null;
	return triggerType?.(wi.triggerId) === 'signal' ? null : `trigger:${wi.triggerId}`;
}

/**
 * Whether a stopped member may be started to do its scheduled work. A member
 * someone stopped on purpose, or of a paused team, is left alone.
 *
 * @param member - The stopped member
 * @param agentId - The member's permanent agent id
 * @returns True when nothing says it was stopped on purpose
 */
export function mayStartForSchedule(member: Pick<TeamMember, 'dropoutReason'>, agentId: string): boolean {
	const reason = member.dropoutReason;
	if (reason && (SCHEDULED_WORK_CONSTANTS.STAY_STOPPED_REASONS as readonly string[]).includes(reason)) return false;
	return !isOwnerStopped(agentId);
}
