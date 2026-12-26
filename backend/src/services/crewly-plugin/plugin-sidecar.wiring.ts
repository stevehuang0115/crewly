/**
 * Default dependencies for the plugin sidecar service: the real Apps service,
 * the teams on this machine and the Cloud sign-in state. Kept separate so the
 * installer and the start/sign-in hook share one wiring, and so tests can
 * prove the default path is wired (not only injected mocks).
 *
 * @module services/crewly-plugin/plugin-sidecar.wiring
 */

import { getAppsParts } from '../apps/apps.wiring.js';
import { CloudClientService } from '../cloud/cloud-client.service.js';
import { getTeamLeadIds, type TeamLeadSource } from '../../utils/team.utils.js';
import { syncSidecars, type SidecarDeps, type SidecarSyncResult, type SidecarTeam } from './plugin-sidecar.service.js';

/** A stored team as far as this module reads it. */
type StoredTeam = TeamLeadSource & { id?: string; name?: string; archived?: boolean };

/**
 * Loads the teams from the storage service (lazy, like the Apps wiring).
 *
 * @returns Stored teams
 */
async function loadTeams(): Promise<StoredTeam[]> {
  const { StorageService } = await import('../core/storage.service.js');
  return (await StorageService.getInstance().getTeams()) as unknown as StoredTeam[];
}

/**
 * The team an agent works in.
 *
 * @param session - The agent's session name
 * @returns The team's id (its name when it has none), or null when no live team has that agent
 */
export async function teamOfSession(session: string): Promise<string | null> {
  const team = (await loadTeams()).find((t) => !t.archived && ((t.members ?? []) as Array<{ sessionName?: string }>).some((m) => m.sessionName === session));
  return team ? (team.id ?? team.name ?? null) : null;
}

/**
 * Tell a team something, through its lead (a member when it has no lead).
 * Waits in the queue when that agent is busy or stopped.
 *
 * @param teamRef - Team id or name
 * @param text - What to tell it
 * @returns True when it was delivered or queued
 */
export async function tellTeam(teamRef: string, text: string): Promise<boolean> {
  const team = (await loadTeams()).find((t) => !t.archived && (t.id === teamRef || t.name === teamRef));
  if (!team) return false;
  const members = (team.members ?? []) as Array<{ id: string; sessionName?: string }>;
  const leads = getTeamLeadIds(team);
  const to = members.find((m) => leads.includes(m.id) && m.sessionName) ?? members.find((m) => m.sessionName);
  if (!to?.sessionName) return false;
  const { deliverLocal } = await import('../colleague/colleague.wiring.js');
  const res = await deliverLocal(to.sessionName, text);
  return res.success;
}

/**
 * The default sidecar dependencies.
 *
 * `fallbackTeam` is the id of the first team that is not archived and has a leader, or
 * null when there is none (then the plugin state says nobody handles changes).
 *
 * @returns Deps bound to the real Apps service, teams and Cloud client
 */
export function getDefaultSidecarDeps(): SidecarDeps {
  return {
    apps: getAppsParts().service as unknown as SidecarDeps['apps'],
    async listTeams(): Promise<SidecarTeam[]> {
      return (await loadTeams()).map((t) => ({ id: t.id, name: t.name, archived: t.archived }));
    },
    async fallbackTeam(): Promise<string | null> {
      const team = (await loadTeams()).find((t) => !t.archived && getTeamLeadIds(t).length > 0);
      return team ? (team.id ?? team.name ?? null) : null;
    },
    isSignedIn: () => CloudClientService.getInstance().isConnected(),
  };
}

/**
 * Publishes every plugin sidecar that is waiting (`publishPending`) and
 * re-points owners whose team is gone, using the real Apps service and the
 * installed-items manifest. Safe to call often: concurrent calls share one run
 * and a published sidecar is not published again.
 *
 * @returns The sync summary
 */
export async function runSidecarSync(): Promise<SidecarSyncResult> {
  const market = await import('../marketplace/marketplace.service.js');
  return syncSidecars(getDefaultSidecarDeps(), { loadManifest: market.loadManifest, saveManifest: market.saveManifest });
}

/**
 * Hooks the sidecar sync to backend start and to every Cloud sign-in. Errors
 * are logged by the caller-supplied logger and never stop startup.
 *
 * @param log - Logger with `warn` and `info`
 * @returns A function that removes the sign-in hook
 */
export function startSidecarSync(log: { warn(m: string, d?: unknown): void; info(m: string, d?: unknown): void }): () => void {
  const run = async (): Promise<void> => {
    try {
      const r = await runSidecarSync();
      if (r.published.length || r.errors.length) log.info('Plugin sidecar sync', r);
    } catch (err) {
      log.warn('Plugin sidecar sync failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) });
    }
  };
  const off = CloudClientService.getInstance().onConnected(run);
  if (CloudClientService.getInstance().isConnected()) void run();
  return off;
}
