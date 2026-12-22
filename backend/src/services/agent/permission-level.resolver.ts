/**
 * Looks up the permission level that applies to a running session
 * (member → team → global default). See `permission-level.ts`.
 *
 * @module services/agent/permission-level.resolver
 */

import { ORCHESTRATOR_SESSION_NAME } from '../../constants.js';
import { StorageService } from '../core/storage.service.js';
import { getSettingsService } from '../settings/settings.service.js';
import { DEFAULT_PERMISSION_LEVEL, effectivePermissionLevel, resolvePermissionLevel, type AgentPermissionLevel } from './permission-level.js';

/**
 * The permission level chosen for a session.
 *
 * The orchestrator is always `full`. A session that is not a team member
 * (a one-off terminal, a probe) gets the global default. Any lookup failure
 * falls back to the global default, then to `full`: a storage error must not
 * stop an agent from starting.
 *
 * @param sessionName - The session about to launch
 * @returns The level chosen for it, before runtime support is considered
 */
export async function resolvePermissionLevelForSession(sessionName: string): Promise<AgentPermissionLevel> {
	if (sessionName === ORCHESTRATOR_SESSION_NAME) return 'full';
	let global: unknown;
	try {
		global = (await getSettingsService().getSettings()).general.agentPermissionLevel;
	} catch {
		global = undefined;
	}
	try {
		const found = await StorageService.getInstance().findMemberBySessionName(sessionName);
		return resolvePermissionLevel({ member: found?.member.permissionLevel, team: found?.team.permissionLevel, global });
	} catch {
		return resolvePermissionLevel({ global }) ?? DEFAULT_PERMISSION_LEVEL;
	}
}

/**
 * The permission level a running session is really at: the chosen level when
 * its runtime can ask, `full` otherwise (and for a session that is not a team
 * member, whose runtime is not known here).
 *
 * @param sessionName - A running session
 * @returns The level in effect
 */
export async function resolveEffectivePermissionLevelForSession(sessionName: string): Promise<AgentPermissionLevel> {
	const chosen = await resolvePermissionLevelForSession(sessionName);
	if (chosen === 'full') return 'full';
	try {
		const found = await StorageService.getInstance().findMemberBySessionName(sessionName);
		return found ? effectivePermissionLevel(chosen, found.member.runtimeType) : 'full';
	} catch {
		return 'full';
	}
}
