/**
 * Apps a team published: the live apps whose change-wake agent belongs to a
 * team about to be deleted (CREW-735). Deleting the team leaves such an app
 * with a publisher that no longer exists, so the delete says which apps those
 * are instead of letting their changes retry against a dead session.
 *
 * @module services/apps/team-published-apps
 */

import type { AppRegistryEntry } from './apps-registry.service.js';

/** The part of an app the team-delete notice shows. */
export interface TeamPublishedApp {
	appId: string;
	name: string;
	url: string;
	/** The deleted team's session that was woken for this app */
	agentSession: string;
}

/**
 * Live apps whose publisher is one of the given sessions.
 *
 * @param entries - Registry entries
 * @param sessions - Session names and agent ids of the team's members
 * @returns The matching apps, oldest registry order kept; apps gone from Cloud are left out
 *
 * @example
 * ```ts
 * appsPublishedBy(await registry.list(), new Set(['edu-game-milo-13e8d3ca']));
 * ```
 */
export function appsPublishedBy(entries: readonly AppRegistryEntry[], sessions: ReadonlySet<string>): TeamPublishedApp[] {
	const out: TeamPublishedApp[] = [];
	for (const e of entries) {
		if (e.deleted || !e.agentSession || !sessions.has(e.agentSession)) continue;
		out.push({ appId: e.appId, name: e.name, url: e.url, agentSession: e.agentSession });
	}
	return out;
}

/**
 * The lines the orchestrator notice adds for these apps.
 *
 * @param apps - Apps the team published
 * @returns Markdown block, or an empty string when there are none
 */
export function composeTeamAppsNotice(apps: readonly TeamPublishedApp[]): string {
	if (apps.length === 0) return '';
	const lines = apps.map((a) => `- ${a.name} (${a.appId}), changes were woken to ${a.agentSession}`);
	return `\n### Apps this team published (${apps.length}):\n${lines.join('\n')}\nTheir publisher goes away with the team: hand each to another agent (apps transfer) or tell the owner.\n`;
}
