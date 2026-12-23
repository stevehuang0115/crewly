/**
 * Which team an agent is on right now.
 *
 * A running agent's team is written down in several places when its session
 * starts (monitors, the suspend record, the restore state). An agent can be
 * moved to another team while it runs (specs/2026-11-27-move-team-member.md),
 * so anything that restarts it must ask the team configs, not that note.
 *
 * @module utils/member-team
 */

import type { Team } from '../types/index.js';
import { resolveMemberSessionName } from './member-session-name.utils.js';

/**
 * The id of the team that lists an agent now.
 *
 * @param teams - All teams, as stored
 * @param sessionName - The agent's session name
 * @param memberId - Its member id, when known
 * @param recorded - The team noted when the session started
 * @returns The team that lists it. `recorded` when that team still lists it
 *   (also when a second team does), or when no team does
 *
 * @example
 * ```typescript
 * const teamId = currentTeamIdOf(await storage.getTeams(), 'ce-nova-1a2b', 'm1', state.teamId);
 * ```
 */
export function currentTeamIdOf(
  teams: readonly Team[],
  sessionName: string,
  memberId: string | undefined,
  recorded: string | undefined,
): string | undefined {
  const lists = (team: Team): boolean =>
    (team.members ?? []).some(
      (m) => (memberId !== undefined && m.id === memberId) || m.sessionName === sessionName || resolveMemberSessionName(team.name, m) === sessionName,
    );
  const holders = teams.filter(lists);
  if (holders.length === 0) return recorded;
  if (recorded !== undefined && holders.some((t) => t.id === recorded)) return recorded;
  return holders[0].id;
}
