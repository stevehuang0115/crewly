/**
 * Start a stopped agent by its session name, for the owner only.
 *
 * The portal knows an agent by its session name, not by the team and member
 * ids `POST /teams/:teamId/members/:memberId/start` takes, and it reaches this
 * machine over the Cloud relay. This route finds the member and hands over to
 * that same handler, so every rule of a member start still applies. It is the
 * one start the relay carries: an owner whose agent stopped on a machine they
 * are not sitting at can bring it back from the portal (2026-12-27: Aria on
 * steamfun-ops stayed down because the only ways to start her were that
 * machine's own dashboard and a Slack account it did not know as the owner).
 *
 * @module controllers/team/member-start-by-session
 */

import type { Request, Response } from 'express';
import type { ApiContext } from '../types.js';
import type { ApiResponse } from '../../types/index.js';
import { isOwnerCaller } from '../../middleware/caller-identity.middleware.js';
import { startTeamMember } from './team.controller.js';
import { deriveMemberSessionName } from '../../utils/member-session-name.utils.js';

/** Error code of a start asked by anyone but the owner. */
export const START_BY_SESSION_OWNER_ONLY = 'owner_only';

/** A team as far as the lookup reads it. */
interface TeamWithMembers {
  id: string;
  name?: string;
  members: ReadonlyArray<{ id: string; name?: string; sessionName?: string; agentId?: string }>;
}

/**
 * The team and member a session name belongs to.
 *
 * @param teams - Every team on this machine
 * @param sessionName - The agent's session name
 * @returns The two ids, or null when no member has that session
 */
export function findMemberBySession(teams: ReadonlyArray<TeamWithMembers>, sessionName: string): { teamId: string; memberId: string } | null {
  if (!sessionName) return null;
  for (const team of teams) {
    const member = team.members.find((m) => m.sessionName === sessionName);
    if (member) return { teamId: team.id, memberId: member.id };
  }
  // A stopped agent has no stored session name (stopping clears it), and a stopped agent is
  // exactly the one this route is for: find it by its agent id, else by the name it would run under.
  for (const team of teams) {
    const member = team.members.find((m) => !m.sessionName && m.agentId === sessionName);
    if (member) return { teamId: team.id, memberId: member.id };
  }
  for (const team of teams) {
    const member = team.members.find((m) => !m.sessionName && !m.agentId && deriveMemberSessionName(team.name ?? '', m.name ?? '', m.id) === sessionName);
    if (member) return { teamId: team.id, memberId: member.id };
  }
  return null;
}

/** What the handler calls, replaceable in tests. */
export interface StartBySessionDeps {
  isOwner(req: Request): boolean;
  start(this: ApiContext, req: Request, res: Response): Promise<void>;
}

/**
 * Builds the handler of `POST /teams/members/by-session/:sessionName/start`.
 *
 * @param deps - The owner check and the member start (defaults: the real ones)
 * @returns The handler, to bind to the API context
 */
export function createStartMemberBySession(deps: StartBySessionDeps = { isOwner: isOwnerCaller, start: startTeamMember }) {
  return async function startMemberBySession(this: ApiContext, req: Request, res: Response): Promise<void> {
    if (!deps.isOwner(req)) {
      res.status(403).json({ success: false, error: 'Only the owner can start an agent this way', code: START_BY_SESSION_OWNER_ONLY } as ApiResponse);
      return;
    }
    const found = findMemberBySession(await this.storageService.getTeams(), String(req.params.sessionName ?? ''));
    if (!found) {
      res.status(404).json({ success: false, error: 'No agent with that session on this computer', code: 'no_such_agent' } as ApiResponse);
      return;
    }
    req.params.teamId = found.teamId;
    req.params.memberId = found.memberId;
    await deps.start.call(this, req, res);
  };
}
