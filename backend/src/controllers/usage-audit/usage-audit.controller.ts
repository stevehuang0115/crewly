/**
 * Team usage audit endpoint (team-leader skill `usage-audit`).
 *
 * - `GET /api/usage-audit?team=<id|name>&since=7d&until=` — where a team's
 *   tokens were wasted and what to change (see usage-audit.service). Read-only.
 *
 * Who may see which team:
 * - the owner, and the orchestrator acting for the owner: any team (`team` required);
 * - a team lead: its own team only (`team` defaults to it); another team is 403;
 * - any other agent: 403 (the audit names every member's waste, which is the lead's to act on);
 * - no credential: 401.
 *
 * @module controllers/usage-audit/usage-audit.controller
 */

import { promises as fs } from 'fs';
import * as path from 'path';
import type { Request, Response } from 'express';
import { USAGE_AUDIT_CONSTANTS as C } from '../../constants.js';
import { getCallerIdentity, isOrchestratorCaller, isOwnerCaller, sendOwnerAuthRequired } from '../../middleware/caller-identity.middleware.js';
import { StorageService } from '../../services/core/storage.service.js';
import { getClaudeDataDir } from '../../services/harness/claude-config.utils.js';
import { getClaudeTranscriptSync } from '../../services/monitoring/claude-transcript-sync.service.js';
import { TaskPoolService } from '../../services/task-pool/task-pool.service.js';
import { UsageAuditService, type AuditTeam, type AuditUnit, type UsageAuditDeps, type UsageAuditReport } from '../../services/usage-audit/usage-audit.service.js';
import { getUsageLedger } from '../../services/usage-ledger/usage-ledger.runtime.js';
import { parseSince } from '../../services/usage-ledger/usage-report.service.js';
import type { Team } from '../../types/index.js';
import { canMemberDelegate } from '../../utils/team.utils.js';
import { readAgentSessionHeader } from '../../utils/agent-caller.utils.js';

/** Dependencies (tests inject fakes). */
export interface UsageAuditControllerDeps {
	teams: () => Promise<Team[]>;
	audit: Pick<UsageAuditService, 'audit'>;
	now?: () => number;
}

/** The team a caller may audit, or why not. */
export type AuditAccess = { team: Team } | { status: number; error: string };

const first = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/**
 * Find a team by id or (case-insensitive) name.
 *
 * @param teams - Teams
 * @param ref - Id or name
 * @returns Team, or undefined
 */
export function findTeam(teams: Team[], ref: string): Team | undefined {
	const lower = ref.toLowerCase();
	return teams.find((t) => t.id === ref) ?? teams.find((t) => t.name.toLowerCase() === lower);
}

/**
 * Decide which team a caller may audit.
 *
 * @param req - Request (caller identity)
 * @param teams - Teams
 * @param ref - Team asked for (id or name), if any
 * @returns The team, or a refusal
 */
export function resolveAuditAccess(req: Request, teams: Team[], ref: string | undefined): AuditAccess {
	if (isOwnerCaller(req) || isOrchestratorCaller(req)) {
		if (!ref) return { status: 400, error: 'team is required (team id or name)' };
		const team = findTeam(teams, ref);
		return team ? { team } : { status: 404, error: `No team "${ref}"` };
	}
	const session = readAgentSessionHeader(req);
	if (!session) {
		return { status: 401, error: 'Not identified: run usage-audit as an agent (CREWLY_SESSION_NAME) or from the dashboard' };
	}
	const own = teams.find((t) => (t.members ?? []).some((m) => m.sessionName === session || m.agentId === session));
	const member = own?.members.find((m) => m.sessionName === session || m.agentId === session);
	if (!own || !member) return { status: 403, error: `${session} is not a member of any team` };
	if (!canMemberDelegate(own, member)) return { status: 403, error: `Only the team lead of ${own.name} may run the usage audit` };
	if (ref) {
		const asked = findTeam(teams, ref);
		if (!asked) return { status: 404, error: `No team "${ref}"` };
		if (asked.id !== own.id) return { status: 403, error: `A team lead may audit only its own team (${own.name})` };
	}
	return { team: own };
}

/**
 * The team as the audit needs it.
 *
 * @param team - Team
 * @returns Audit team
 */
export function toAuditTeam(team: Team): AuditTeam {
	return {
		id: team.id,
		name: team.name,
		members: (team.members ?? []).filter((m) => m.sessionName).map((m) => ({ session: m.sessionName, name: m.name })),
	};
}

/**
 * Skill folder names in a directory.
 *
 * @param dir - Skills directory
 * @returns Names (empty when missing)
 */
async function skillNames(dir: string): Promise<string[]> {
	try {
		return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
	} catch {
		return [];
	}
}

/**
 * The backend's audit: the transcript sync's attributions, the usage
 * ledger, the task pool, and the owner's Claude Code skills (global and the
 * team's projects' `.claude/skills`).
 *
 * @returns Service
 */
export function defaultUsageAuditService(): UsageAuditService {
	const deps: UsageAuditDeps = {
		transcripts: () => getClaudeTranscriptSync().attributedTranscripts(),
		units: async () => {
			const ledger = getUsageLedger();
			await ledger.rollup.refresh(ledger.store);
			const out: AuditUnit[] = [];
			for (const u of ledger.rollup.units.values()) {
				out.push({
					unitId: u.unitId,
					ticketId: u.ticketId,
					title: u.title,
					team: u.team,
					closedAt: u.closedAt,
					closedStatus: u.closedStatus,
					agents: [...u.agents.keys()],
					usage: u.usage.map((e) => ({ hourMs: e.hourMs, agent: e.agent, team: e.team, tokens: (e.input + e.output) * e.share })),
				});
			}
			return out;
		},
		workItems: async () =>
			(await TaskPoolService.getInstance().getAllItems()).map((w) => ({
				id: w.id,
				title: w.title,
				status: w.status,
				target: w.target,
				completedAt: w.completedAt,
				description: w.description,
			})),
		ownerSkills: async (team) => {
			const dirs = [path.join(getClaudeDataDir(), 'skills')];
			const full = (await StorageService.getInstance().getTeams()).find((t) => t.id === team.id);
			const projects = await StorageService.getInstance().getProjects();
			for (const id of full?.projectIds ?? []) {
				const p = projects.find((x) => x.id === id);
				if (p?.path) dirs.push(path.join(p.path, '.claude', 'skills'));
			}
			return [...new Set((await Promise.all(dirs.map(skillNames))).flat())];
		},
	};
	return new UsageAuditService(deps);
}

/** Recent reports, by team and window. */
const cache = new Map<string, { at: number; report: Promise<UsageAuditReport> }>();

/** Forget cached reports (tests). */
export function clearUsageAuditCache(): void {
	cache.clear();
}

/**
 * Build the handler.
 *
 * @param deps - Dependencies (default: the backend's)
 * @returns Express handler for `GET /api/usage-audit`
 */
export function createUsageAuditHandler(deps?: Partial<UsageAuditControllerDeps>) {
	let audit = deps?.audit;
	const teams = deps?.teams ?? (() => StorageService.getInstance().getTeams());
	const now = deps?.now ?? Date.now;
	return async (req: Request, res: Response): Promise<void> => {
		try {
			const identity = getCallerIdentity(req);
			if (identity.kind === 'anonymous') {
				sendOwnerAuthRequired(res, req);
				return;
			}
			const access = resolveAuditAccess(req, await teams(), first(req.query.team));
			if ('error' in access) {
				res.status(access.status).json({ success: false, error: access.error });
				return;
			}
			const at = now();
			const sinceArg = first(req.query.since) ?? C.DEFAULT_SINCE;
			const untilArg = first(req.query.until);
			const sinceMs = parseSince(sinceArg, at);
			const untilMs = untilArg ? parseSince(untilArg, at) : at;
			if (sinceMs === null || untilMs === null || sinceMs >= untilMs) {
				res.status(400).json({ success: false, error: 'since / until must look like 3d, 24h, 1w or an ISO date, with since before until' });
				return;
			}
			if (untilMs - sinceMs > C.MAX_DAYS * 24 * 3_600_000) {
				res.status(400).json({ success: false, error: `At most ${C.MAX_DAYS} days per audit` });
				return;
			}
			audit ??= defaultUsageAuditService();
			const key = `${access.team.id}|${sinceArg}|${untilArg ?? ''}`;
			const hit = cache.get(key);
			let report: Promise<UsageAuditReport>;
			if (hit && at - hit.at < C.CACHE_TTL_MS) {
				report = hit.report;
			} else {
				report = audit.audit({ team: toAuditTeam(access.team), sinceMs, untilMs });
				cache.set(key, { at, report });
				report.catch(() => cache.delete(key));
			}
			res.json({ success: true, data: await report });
		} catch (err) {
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	};
}
