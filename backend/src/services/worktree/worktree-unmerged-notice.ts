/**
 * Unmerged-worktree notice — the janitor keeps a worktree whose commits never
 * reached the default branch, and until now it did so silently. Such work piles
 * up on disk and, worse, gets deployed from branches that never reach main.
 * This module decides who is told, what they are told, and remembers that they
 * were told (once per worktree per `UNMERGED_NOTICE_INTERVAL_MS`).
 *
 * The owner is never told directly: the lead of the team that owns the
 * worktree is (the orchestrator when no team can be found).
 *
 * @module services/worktree/worktree-unmerged-notice
 */

import { WORKTREE_JANITOR_CONSTANTS } from '../../constants.js';
import { formatBytes } from './worktree-janitor.git.js';
import { heldWorktreeNoticeLine, type HeldTicketMatch } from '../project-tickets/ticket-hold.js';

/** Facts about one kept, unmerged worktree. */
export interface UnmergedWorktreeFacts {
	/** Worktree path */
	path: string;
	/** Branch, or null when HEAD is detached */
	branch: string | null;
	/** Commits reachable from HEAD but not from the default branch */
	commitsNotOnMain: number;
	/** The default ref the commits were counted against (e.g. `origin/main`) */
	defaultRef: string;
	/** True when the branch exists on origin with all of these commits */
	pushed: boolean;
	/** Size on disk in bytes, or null when unknown */
	sizeBytes: number | null;
}

/** Persisted state: worktree path -> epoch ms of the last notice. */
export type UnmergedNoticeState = Record<string, number>;

/**
 * Whether a worktree may be reported now.
 *
 * @param state - Notice state
 * @param worktreePath - Worktree path
 * @param newestCommitMs - Epoch ms of the newest commit, or null when unknown
 * @param now - Current epoch ms
 * @returns True when the newest commit is old enough and the worktree was not reported within the interval
 */
export function shouldNotifyUnmerged(
	state: UnmergedNoticeState,
	worktreePath: string,
	newestCommitMs: number | null,
	now: number,
): boolean {
	if (newestCommitMs === null || now - newestCommitMs < WORKTREE_JANITOR_CONSTANTS.UNMERGED_NOTICE_MIN_AGE_MS) return false;
	const last = state[worktreePath];
	return last === undefined || now - last >= WORKTREE_JANITOR_CONSTANTS.UNMERGED_NOTICE_INTERVAL_MS;
}

/**
 * Drop entries too old to matter, so the state file does not grow forever.
 *
 * @param state - Notice state
 * @param now - Current epoch ms
 * @returns A pruned copy
 */
export function pruneUnmergedState(state: UnmergedNoticeState, now: number): UnmergedNoticeState {
	const out: UnmergedNoticeState = {};
	for (const [p, at] of Object.entries(state)) {
		if (now - at < WORKTREE_JANITOR_CONSTANTS.UNMERGED_NOTICE_INTERVAL_MS) out[p] = at;
	}
	return out;
}

/**
 * The short plain-English message to a team lead. When a ticket put this
 * work on hold, the notice says so and asks only for the close — never
 * "merge it" (crewly#1369: the plain notice became a new ticket and a
 * "merge?" card although the owner had said "do not merge").
 *
 * @param f - Worktree facts
 * @param hold - The held ticket naming this branch / worktree, if any
 * @returns Message text
 */
export function buildUnmergedNotice(f: UnmergedWorktreeFacts, hold?: HeldTicketMatch | null): string {
	const branch = f.branch ? `branch ${f.branch}` : 'detached HEAD (no branch)';
	const pushed = f.branch ? (f.pushed ? 'pushed' : 'NOT pushed') : 'NOT pushed (no branch)';
	const size = f.sizeBytes !== null ? `, ${formatBytes(f.sizeBytes)} on disk` : '';
	const n = f.commitsNotOnMain;
	if (hold) {
		return (
			`Worktree with unmerged work: ${f.path} (${branch}) has ${n} commit${n === 1 ? '' : 's'} not on ${f.defaultRef}, ${pushed}${size}. ` +
			heldWorktreeNoticeLine(hold)
		);
	}
	return (
		`Worktree with unmerged work: ${f.path} (${branch}) has ${n} commit${n === 1 ? '' : 's'} not on ${f.defaultRef}, ${pushed}${size}. ` +
		'Please merge it to main (or tell me why to drop it), make sure main matches what is live, then remove the worktree.'
	);
}

/** A team as the owner lookup sees it. */
type NoticeTeam = import('../../types/index.js').Team;

/**
 * The single team a list of clues points at.
 *
 * @param found - One entry per clue
 * @returns The team, or null when there are no clues or they disagree
 */
function onlyTeam(found: Array<NoticeTeam | undefined>): NoticeTeam | null {
	const ids = new Map(found.filter((t): t is NoticeTeam => !!t).map((t) => [t.id, t]));
	return ids.size === 1 ? [...ids.values()][0] : null;
}

/**
 * The team of a member, by session name.
 *
 * @param teams - Teams to search
 * @param session - Session name, if any
 * @returns The team, or undefined
 */
function teamOfSession(teams: NoticeTeam[], session: string | null | undefined): NoticeTeam | undefined {
	return session ? teams.find((t) => (t.members ?? []).some((m) => m.sessionName === session)) : undefined;
}

/**
 * The team owning the ticket the worktree folder or branch names (`wt-crew257`,
 * `ava-crew-2105`, `fix/crew-2105-x`), or a ticket whose `branch` field is this branch.
 *
 * @param projectPaths - Roots of the projects holding the worktree
 * @param teams - All live teams
 * @param name - Folder name, lower case
 * @param branch - Branch, lower case, or ''
 * @returns The team, or null
 */
async function ticketTeam(projectPaths: string[], teams: NoticeTeam[], name: string, branch: string): Promise<NoticeTeam | null> {
	try {
		const { ProjectTicketService } = await import('../project-tickets/project-ticket.service.js');
		const found: Array<NoticeTeam | undefined> = [];
		for (const p of projectPaths) {
			for (const t of (await ProjectTicketService.getInstance().list(p)).tickets) {
				const m = /^([a-z]+)-(\d+)$/i.exec(t.id);
				const named = !!m && new RegExp(`(^|[^a-z0-9])(wt-)?${m[1]}-?${m[2]}(?![0-9])`, 'i').test(`${name} ${branch}`);
				const field = typeof t.extra?.branch === 'string' && t.extra.branch.trim().toLowerCase() === branch && branch !== '';
				if (named || field) found.push(teams.find((team) => team.id === t.team) ?? teamOfSession(teams, t.assignee));
			}
		}
		return onlyTeam(found);
	} catch {
		return null;
	}
}

/**
 * The team of the WorkItem the worktree was made for (folder or `wi/<id>` branch).
 *
 * @param teams - All live teams
 * @param worktreePath - The worktree
 * @param name - Folder name, lower case
 * @param branch - Branch, lower case, or ''
 * @returns The team, or null
 */
async function workItemTeam(teams: NoticeTeam[], worktreePath: string, name: string, branch: string): Promise<NoticeTeam | null> {
	try {
		const { TaskPoolService } = await import('../task-pool/task-pool.service.js');
		const found = (await TaskPoolService.getInstance().getAllItems())
			.filter((wi) => {
				const id = wi.id.toLowerCase();
				const recorded = (wi.metadata?.worktree as { path?: string } | undefined)?.path;
				return id === name || branch === `wi/${id}` || recorded === worktreePath;
			})
			.map((wi) => teamOfSession(teams, wi.target));
		return onlyTeam(found);
	} catch {
		return null;
	}
}

/**
 * The team of the member named in the folder or branch (`leo-2066`, `quinn-due-tz`).
 *
 * @param teams - Teams on the project
 * @param name - Folder name, lower case
 * @param branch - Branch, lower case, or ''
 * @returns The team, or null when no name or more than one team matches
 */
function memberTeam(teams: NoticeTeam[], name: string, branch: string): NoticeTeam | null {
	const words = new Set(`${name} ${branch}`.split(/[^a-z0-9]+/).filter(Boolean));
	return onlyTeam(teams.flatMap((t) => (t.members ?? []).filter((m) => words.has((m.name ?? '').trim().toLowerCase())).map(() => t)));
}

/**
 * Session names to tell about a worktree: the lead of the team that owns it.
 * The owner is, in order: the team of the ticket or WorkItem the worktree or
 * branch belongs to; the team of the member named in it; the only team on the
 * project. With several teams and no clue there is no owner.
 *
 * @param repoMain - Main worktree path of the repo
 * @param worktreePath - The worktree
 * @param branch - Its branch, or null when HEAD is detached
 * @returns Session names, empty when no owner / lead is found (the caller tells the orchestrator)
 */
export async function defaultResolveLeadSessions(repoMain: string, worktreePath: string, branch: string | null = null): Promise<string[]> {
	try {
		const { StorageService } = await import('../core/storage.service.js');
		const { getTeamLeads } = await import('../../utils/team.utils.js');
		const { canonicalPath, isPathInside } = await import('./worktree-janitor.git.js');
		const storage = StorageService.getInstance();
		const main = canonicalPath(repoMain);
		const projects = (await storage.getProjects()).filter((p) => {
			if (!p?.path) return false;
			const pp = canonicalPath(p.path);
			return pp === main || isPathInside(worktreePath, pp);
		});
		if (projects.length === 0) return [];
		const ids = new Set(projects.map((p) => p.id));
		const all = (await storage.getTeams()).filter((t) => !t.archived);
		const onProject = all.filter((t) => (t.projectIds ?? []).some((id) => ids.has(id)));
		const name = (worktreePath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '').toLowerCase();
		const ref = (branch ?? '').toLowerCase();
		const owner =
			(await ticketTeam(projects.map((p) => p.path), all, name, ref)) ??
			(await workItemTeam(all, worktreePath, name, ref)) ??
			memberTeam(onProject, name, ref) ??
			(onProject.length === 1 ? onProject[0] : null);
		const lead = owner ? getTeamLeads(owner).find((m) => m.sessionName) : undefined;
		return lead?.sessionName ? [lead.sessionName] : [];
	} catch {
		// storage unavailable — caller falls back to the orchestrator
	}
	return [];
}
