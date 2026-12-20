/**
 * Team usage audit endpoint (team-leader skill `usage-audit`).
 *
 * - `GET /api/usage-audit?team=<id|name>&since=7d&until=` — where a team's
 *   tokens were wasted and what to change (see usage-audit.service). Read-only.
 * - `POST /api/usage-audit/adopt` `{ proposal, team?, since?, until? }` — record
 *   that the lead adopted a proposal (by id, or every proposal under a norm
 *   id), with its baseline from the audit of that window; later audits report
 *   `followUps`. The only write: the team's private adoption store.
 * - `POST /api/usage-audit/unadopt` `{ proposal, team? }` — forget adoptions
 *   (the norm was reverted), by proposal id or norm id.
 *
 * Who may see (and record adoptions for) which team:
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
import { adoptionsFor, UsageAuditService, type AuditTeam, type AuditUnit, type UsageAuditDeps, type UsageAuditReport } from '../../services/usage-audit/usage-audit.service.js';
import { getUsageLedger } from '../../services/usage-ledger/usage-ledger.runtime.js';
import { UsageAuditAdoptionStore } from '../../services/usage-audit/usage-audit-adoptions.store.js';
import { getCrewlyHomePath } from '../../services/core/crewly-home.utils.js';
import { parseSince } from '../../services/usage-ledger/usage-report.service.js';
import type { Team } from '../../types/index.js';
import { canMemberDelegate } from '../../utils/team.utils.js';
import { readAgentSessionHeader } from '../../utils/agent-caller.utils.js';

/** Dependencies (tests inject fakes). */
export interface UsageAuditControllerDeps {
	teams: () => Promise<Team[]>;
	audit: Pick<UsageAuditService, 'audit'>;
	/** The per-team adoption store */
	adoptions: Pick<UsageAuditAdoptionStore, 'add' | 'remove'>;
	now?: () => number;
}

let defaultStore: UsageAuditAdoptionStore | null = null;

/**
 * The backend's adoption store (under CREWLY_HOME).
 *
 * @returns Store
 */
export function defaultAdoptionStore(): UsageAuditAdoptionStore {
	defaultStore ??= new UsageAuditAdoptionStore(getCrewlyHomePath());
	return defaultStore;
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
		adoptions: (teamId) => defaultAdoptionStore().list(teamId),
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
 * Forget one team's cached reports (its adoptions changed).
 *
 * @param teamId - Team id
 */
function forgetTeam(teamId: string): void {
	for (const key of [...cache.keys()]) if (key.startsWith(`${teamId}|`)) cache.delete(key);
}

/** A parsed window, or why not. */
type WindowArgs = { sinceArg: string; untilArg?: string; sinceMs: number; untilMs: number } | { error: string };

/**
 * Parse `since` / `until`.
 *
 * @param sinceRaw - since (default {@link C.DEFAULT_SINCE})
 * @param untilRaw - until (default now)
 * @param at - Now (ms)
 * @returns Window, or an error
 */
function parseWindow(sinceRaw: unknown, untilRaw: unknown, at: number): WindowArgs {
	const sinceArg = first(sinceRaw) ?? C.DEFAULT_SINCE;
	const untilArg = first(untilRaw);
	const sinceMs = parseSince(sinceArg, at);
	const untilMs = untilArg ? parseSince(untilArg, at) : at;
	if (sinceMs === null || untilMs === null || sinceMs >= untilMs) {
		return { error: 'since / until must look like 3d, 24h, 1w or an ISO date, with since before until' };
	}
	if (untilMs - sinceMs > C.MAX_DAYS * 24 * 3_600_000) return { error: `At most ${C.MAX_DAYS} days per audit` };
	return { sinceArg, ...(untilArg ? { untilArg } : {}), sinceMs, untilMs };
}

/**
 * Who is recording an adoption, in words for the store.
 *
 * @param req - Request
 * @returns `owner`, `orchestrator` or the agent's session
 */
function actorOf(req: Request): string {
	if (isOwnerCaller(req)) return 'owner';
	if (isOrchestratorCaller(req)) return 'orchestrator';
	return readAgentSessionHeader(req) ?? 'unknown';
}

/**
 * Build the handlers.
 *
 * @param deps - Dependencies (default: the backend's)
 * @returns Express handlers: `get` (`GET /api/usage-audit`), `adopt` and `unadopt` (POST)
 */
export function createUsageAuditHandlers(deps?: Partial<UsageAuditControllerDeps>) {
	let audit = deps?.audit;
	const teams = deps?.teams ?? (() => StorageService.getInstance().getTeams());
	const now = deps?.now ?? Date.now;
	const store = (): Pick<UsageAuditAdoptionStore, 'add' | 'remove'> => deps?.adoptions ?? defaultAdoptionStore();

	/** The audit of a team and window, from the cache when fresh. */
	const report = (team: Team, w: Exclude<WindowArgs, { error: string }>, at: number): Promise<UsageAuditReport> => {
		audit ??= defaultUsageAuditService();
		const key = `${team.id}|${w.sinceArg}|${w.untilArg ?? ''}`;
		const hit = cache.get(key);
		if (hit && at - hit.at < C.CACHE_TTL_MS) return hit.report;
		const r = audit.audit({ team: toAuditTeam(team), sinceMs: w.sinceMs, untilMs: w.untilMs });
		cache.set(key, { at, report: r });
		r.catch(() => cache.delete(key));
		return r;
	};

	/** Identity and team checks shared by every route; null when a response was sent. */
	const access = async (req: Request, res: Response, ref: unknown): Promise<Team | null> => {
		const identity = getCallerIdentity(req);
		if (identity.kind === 'anonymous') {
			sendOwnerAuthRequired(res, req);
			return null;
		}
		const a = resolveAuditAccess(req, await teams(), first(ref));
		if ('error' in a) {
			res.status(a.status).json({ success: false, error: a.error });
			return null;
		}
		return a.team;
	};

	const fail = (res: Response, err: unknown): void => {
		res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
	};

	return {
		get: async (req: Request, res: Response): Promise<void> => {
			try {
				const team = await access(req, res, req.query.team);
				if (!team) return;
				const at = now();
				const w = parseWindow(req.query.since, req.query.until, at);
				if ('error' in w) {
					res.status(400).json({ success: false, error: w.error });
					return;
				}
				res.json({ success: true, data: await report(team, w, at) });
			} catch (err) {
				fail(res, err);
			}
		},

		adopt: async (req: Request, res: Response): Promise<void> => {
			try {
				const body = (req.body ?? {}) as Record<string, unknown>;
				const team = await access(req, res, body.team);
				if (!team) return;
				const ref = first(body.proposal);
				if (!ref) {
					res.status(400).json({ success: false, error: 'proposal is required (a proposal id or a norm id from the audit)' });
					return;
				}
				const at = now();
				const w = parseWindow(body.since, body.until, at);
				if ('error' in w) {
					res.status(400).json({ success: false, error: w.error });
					return;
				}
				const r = await report(team, w, at);
				const entries = adoptionsFor(r, ref, actorOf(req), new Date(at).toISOString());
				if (entries.length === 0) {
					const ids = [...r.proposals.teamLead, ...r.proposals.askOwner].map((p) => (p.normId ? `${p.id} (norm ${p.normId})` : p.id));
					res.status(404).json({
						success: false,
						error: `No proposal "${ref}" in the audit of the last ${w.sinceArg}. Proposals: ${ids.join(', ') || 'none'}`,
					});
					return;
				}
				const saved = await store().add(team.id, entries);
				forgetTeam(team.id);
				res.json({ success: true, data: { team: { id: team.id, name: team.name }, ...saved } });
			} catch (err) {
				fail(res, err);
			}
		},

		unadopt: async (req: Request, res: Response): Promise<void> => {
			try {
				const body = (req.body ?? {}) as Record<string, unknown>;
				const team = await access(req, res, body.team);
				if (!team) return;
				const ref = first(body.proposal);
				if (!ref) {
					res.status(400).json({ success: false, error: 'proposal is required (a proposal id or a norm id)' });
					return;
				}
				const removed = await store().remove(team.id, ref);
				forgetTeam(team.id);
				res.json({ success: true, data: { team: { id: team.id, name: team.name }, removed } });
			} catch (err) {
				fail(res, err);
			}
		},
	};
}

/**
 * Build the read handler (`GET /api/usage-audit`).
 *
 * @param deps - Dependencies (default: the backend's)
 * @returns Express handler
 */
export function createUsageAuditHandler(deps?: Partial<UsageAuditControllerDeps>) {
	return createUsageAuditHandlers(deps).get;
}
