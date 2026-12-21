/**
 * GET /api/task-pool/team-stats: a team's finished tasks and owner answers,
 * recent days against what is on record before (the `team-stats` skill).
 */
import type { Request, Response } from 'express';
import { TaskPoolService } from '../../services/task-pool/task-pool.service.js';
import { StorageService } from '../../services/core/storage.service.js';
import { DecisionService } from '../../services/decisions/decision.service.js';
import { buildTeamStats, type StatsDecision, type StatsWorkItem, type TeamStats } from '../../services/team-stats/team-stats.js';
import { readAgentSessionHeader } from '../../utils/agent-caller.utils.js';

/** A team, as far as the handler needs it. */
interface TeamRow {
  id: string;
  name: string;
  createdAt?: string;
  members?: Array<{ sessionName?: string }>;
}

/** Where the handler reads from; replaced in tests. */
export interface TeamStatsDeps {
  teams: () => Promise<TeamRow[]>;
  workItems: () => Promise<StatsWorkItem[]>;
  decisions: () => Promise<StatsDecision[]>;
  now: () => Date;
}

const defaultDeps: TeamStatsDeps = {
  teams: () => StorageService.getInstance().getTeams(),
  workItems: () => TaskPoolService.getInstance().getAllItems(),
  decisions: async () => (await DecisionService.getInstance()?.listSince(0)) ?? [],
  now: () => new Date(),
};

/**
 * The stats of one team: the one named in `?team=` (id or name), or the
 * calling agent's own.
 *
 * @param caller - Calling agent's session, when an agent calls
 * @param query - `{team?, days?}`
 * @param deps - Data sources
 * @returns The stats, or an error for the caller
 */
export async function teamStatsFor(
  caller: string | undefined,
  query: { team?: unknown; days?: unknown },
  deps: TeamStatsDeps = defaultDeps,
): Promise<{ status: 200; stats: TeamStats } | { status: 400 | 404; error: string }> {
  const teams = await deps.teams();
  const wanted = typeof query.team === 'string' ? query.team.trim() : '';
  const team = wanted
    ? teams.find((t) => t.id === wanted) ?? teams.find((t) => t.name.toLowerCase() === wanted.toLowerCase())
    : teams.find((t) => (t.members ?? []).some((m) => caller && m.sessionName === caller));
  if (!team) {
    const names = teams.map((t) => t.name).join(', ');
    return wanted
      ? { status: 404, error: `No team "${wanted}". Teams: ${names || 'none'}.` }
      : { status: 400, error: `Which team? Pass --team <name or id>. Teams: ${names || 'none'}.` };
  }
  let days: number | undefined;
  if (query.days !== undefined && query.days !== '') {
    days = Number(query.days);
    if (!Number.isInteger(days) || days < 1) return { status: 400, error: 'days must be a whole number of days, 1 or more (default 30).' };
  }
  const [workItems, decisions] = await Promise.all([deps.workItems(), deps.decisions()]);
  const sessions = (team.members ?? []).map((m) => m.sessionName).filter((s): s is string => Boolean(s));
  return {
    status: 200,
    stats: buildTeamStats({ team: { id: team.id, name: team.name, createdAt: team.createdAt, sessions }, workItems, decisions, now: deps.now(), ...(days ? { days } : {}) }),
  };
}

/**
 * Express handler for `GET /api/task-pool/team-stats`.
 *
 * @param req - Request (`?team=`, `?days=`)
 * @param res - Response
 */
export async function getTeamStats(req: Request, res: Response): Promise<void> {
  try {
    const out = await teamStatsFor(readAgentSessionHeader(req) ?? undefined, { team: req.query.team, days: req.query.days });
    if (out.status === 200) res.json({ success: true, data: out.stats });
    else res.status(out.status).json({ success: false, error: out.error });
  } catch (error) {
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : String(error) });
  }
}
