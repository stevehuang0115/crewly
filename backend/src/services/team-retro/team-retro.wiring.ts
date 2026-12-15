/**
 * Nightly team retro — the real dependencies.
 *
 * Delivery is the usage-audit reminders' delivery: a running lead gets the
 * message as a system turn (held while busy, out of usage or capped); a lead
 * that is not running gets it on its persistent queue for its next start and
 * is never started for this. A newer retro for the same team replaces an
 * older one still queued.
 *
 * @module services/team-retro/team-retro.wiring
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { CREWLY_CONSTANTS, MEMORY_CONSTANTS, TEAM_RETRO_CONSTANTS as C, USAGE_AUDIT_CONSTANTS } from '../../constants.js';
import type { Team } from '../../types/index.js';
import { safeReadJson, atomicWriteJson, ensureDir } from '../../utils/file-io.utils.js';
import { findPackageRoot } from '../../utils/package-root.js';
import { LoggerService } from '../core/logger.service.js';
import { StorageService } from '../core/storage.service.js';
import { withQueueMeta } from '../messaging/queue-priority.js';
import { SubAgentMessageQueue } from '../messaging/sub-agent-message-queue.service.js';
import { buildTierReport } from '../model-tiers/tier-usage-report.js';
import { TokenUsageService } from '../monitoring/token-usage.service.js';
import { noteSystemTurn } from '../people/acting-for.service.js';
import { getSessionBackendSync } from '../session/session-backend.factory.js';
import { getSettingsService } from '../settings/settings.service.js';
import { noteScheduledTurn } from '../slack/slack-auto-working.service.js';
import { TaskPoolService } from '../task-pool/task-pool.service.js';
import { createReminderDelivery, type ReminderRegistration } from '../usage-audit/usage-audit-reminder.wiring.js';
import { teamUsageFromEvents } from '../usage-audit/usage-audit-reminder.service.js';
import { eventTokens } from '../monitoring/token-usage.service.js';
import { getSkillUsageService } from '../skill/skill-usage.service.js';
import { loadManifest } from '../marketplace/marketplace.service.js';
import { TeamRetroService, type RetroPaths, type RetroSkillRow, type RetroSkillsInput, type RetroSopFile, type RetroState } from './team-retro.service.js';
import { readTeamChanges } from './team-change-ledger.js';

/**
 * Whether the retro is on: the env switch (`0` / `false` / `off`) wins, then
 * `general.teamRetro` (default on).
 *
 * @param env - Environment
 * @param setting - The setting's value (undefined = default)
 * @returns True when on
 */
export function teamRetroEnabled(env: NodeJS.ProcessEnv, setting: boolean | undefined): boolean {
	const v = env[C.ENV_SWITCH]?.trim().toLowerCase();
	if (v === '0' || v === 'false' || v === 'off') return false;
	return setting !== false;
}

/**
 * The Markdown files under a team's SOP folder (any depth).
 *
 * @param dir - The team's sops folder
 * @returns Files with their last-modified time (empty when the folder is missing)
 */
export async function listSopFiles(dir: string): Promise<RetroSopFile[]> {
	const out: RetroSopFile[] = [];
	const walk = async (sub: string, depth: number): Promise<void> => {
		const entries = await fs.readdir(path.join(dir, sub), { withFileTypes: true }).catch(() => []);
		for (const e of entries) {
			const rel = path.join(sub, e.name);
			if (e.isDirectory() && depth < 3) await walk(rel, depth + 1);
			else if (e.isFile() && e.name.endsWith('.md')) {
				const st = await fs.stat(path.join(dir, rel)).catch(() => null);
				if (st) out.push({ name: rel, modifiedAt: st.mtimeMs });
			}
		}
	};
	await walk('', 0);
	return out;
}

/**
 * Write a night's digest and drop nights older than {@link C.KEEP_NIGHTS}.
 *
 * @param retroDir - The team's retros folder
 * @param night - Local date of the night
 * @param markdown - Digest
 * @returns The night's paths
 */
export async function writeNightDigest(retroDir: string, night: string, markdown: string): Promise<RetroPaths> {
	const dir = path.join(retroDir, night);
	await ensureDir(dir);
	await fs.writeFile(path.join(dir, C.DIGEST_FILE), markdown, 'utf-8');
	const nights = (await fs.readdir(retroDir).catch(() => [])).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort();
	for (const old of nights.slice(0, Math.max(0, nights.length - C.KEEP_NIGHTS))) {
		await fs.rm(path.join(retroDir, old), { recursive: true, force: true }).catch(() => undefined);
	}
	return { digest: path.join(dir, C.DIGEST_FILE), draft: path.join(dir, C.DRAFT_FILE), decisions: path.join(dir, C.DECISIONS_FILE) };
}

/**
 * Whether a skill folder has a script whose runs the backend can count: an
 * `execute.sh` that uses the shared library (its `api_call` names the skill).
 *
 * @param dir - Skill folder
 * @returns True when use is recorded for it
 */
export async function skillIsTracked(dir: string): Promise<boolean> {
	const script = await fs.readFile(path.join(dir, 'execute.sh'), 'utf-8').catch(() => null);
	return script !== null && /_common\/lib\.sh/.test(script) && /\bapi_call\b/.test(script);
}

/**
 * The skills added on this machine: made here (`<home>/skills/<id>`) and
 * installed (the marketplace manifest), with when each was last run.
 *
 * @param crewlyHome - The Crewly home
 * @param installed - Installed skills (id and folder)
 * @param lastUsedAt - Last recorded run of a skill folder name
 * @returns Rows
 */
export async function addedSkills(
	crewlyHome: string,
	installed: ReadonlyArray<{ id: string; installPath: string }>,
	lastUsedAt: (folder: string) => Promise<number | null>,
): Promise<RetroSkillRow[]> {
	const rows: RetroSkillRow[] = [];
	const madeRoot = path.join(crewlyHome, 'skills');
	for (const e of await fs.readdir(madeRoot, { withFileTypes: true }).catch(() => [])) {
		const dir = path.join(madeRoot, e.name);
		if (!e.isDirectory() || !(await fs.stat(path.join(dir, 'SKILL.md')).then((s) => s.isFile()).catch(() => false))) continue;
		rows.push({ id: e.name, origin: 'made here', lastUsedAt: await lastUsedAt(e.name), tracked: await skillIsTracked(dir) });
	}
	for (const item of installed) {
		const folder = path.basename(item.installPath);
		rows.push({ id: item.id, origin: 'installed', lastUsedAt: await lastUsedAt(folder), tracked: await skillIsTracked(item.installPath) });
	}
	return rows;
}

/** What the composition root provides. */
export interface TeamRetroWiringInput {
	crewlyHome: string;
	/** The agent registration service, once it runs */
	registration: () => ReminderRegistration | null;
	/** Package root (for the skills paths) */
	packageRoot?: string;
}

/**
 * Build and start the nightly retro.
 *
 * @param input - Composition-root hooks
 * @returns The running service
 */
export function startTeamRetro(input: TeamRetroWiringInput): TeamRetroService {
	const logger = LoggerService.getInstance().createComponentLogger('TeamRetro');
	const statePath = path.join(input.crewlyHome, C.STATE_FILE);
	const storage = StorageService.getInstance();
	const usage = TokenUsageService.getInstance();
	const teamHome = (team: Team): string => path.join(input.crewlyHome, USAGE_AUDIT_CONSTANTS.TEAMS_DIR, team.id);
	const skills = path.join(input.packageRoot ?? findPackageRoot(process.cwd()), 'config', 'skills');
	const deliver = createReminderDelivery({
		isRunning: (session) => {
			try {
				return !!getSessionBackendSync()?.sessionExists(session) || !!input.registration()?.getInProcessRuntime(session);
			} catch {
				return false;
			}
		},
		send: async (session, text) => {
			const reg = input.registration();
			if (!reg) return { success: false };
			return reg.sendMessageToAgent(session, text);
		},
		enqueue: (session, text, supersedeKey) => SubAgentMessageQueue.getInstance().enqueue(session, text, { queueMeta: { supersedeKey } }),
		noteTurn: (session) => {
			noteSystemTurn(session);
			noteScheduledTurn(session);
		},
		withMeta: (session, text, supersedeKey, fn) => withQueueMeta(session, text, { supersedeKey }, fn),
	});
	const service = new TeamRetroService({
		teams: () => storage.getTeams(),
		tokens24h: async (nowMs) => {
			const windows = teamUsageFromEvents(
				await storage.getTeams(),
				(visit, since) => usage.forEachEvent((session, e) => visit(session, Date.parse(e.timestamp), eventTokens(e).total), since),
				nowMs,
			);
			return new Map([...windows].map(([id, w]) => [id, w.last24h]));
		},
		gather: async (team, night, nowMs) => {
			const workItems = await TaskPoolService.getInstance().getAllItems();
			const sopsDir = path.join(teamHome(team), 'sops');
			const projects = (await storage.getProjects().catch(() => [])).filter((p) => (team.projectIds ?? []).includes(p.id));
			const learningFiles: string[] = [];
			for (const p of projects) {
				for (const f of [MEMORY_CONSTANTS.PATHS.WHAT_FAILED_FILE, MEMORY_CONSTANTS.PATHS.WHAT_WORKED_FILE]) {
					const file = path.join(p.path, CREWLY_CONSTANTS.PATHS.CREWLY_HOME, MEMORY_CONSTANTS.PATHS.LEARNING_DIR, f);
					if (await fs.stat(file).then((s) => s.isFile()).catch(() => false)) learningFiles.push(file);
				}
			}
			let skills: RetroSkillsInput | undefined;
			const skillUsage = getSkillUsageService();
			if (skillUsage) {
				const nameOf = new Map((team.members ?? []).filter((m) => m.sessionName).map((m) => [m.sessionName, m.name]));
				const used = (await skillUsage.summary(nowMs - C.SKILL_USE_WINDOW_DAYS * 24 * 60 * 60 * 1000, new Set(nameOf.keys()))).map((u) => ({
					skill: u.skill,
					runs: u.runs,
					members: u.sessions.map((s) => nameOf.get(s) ?? s),
				}));
				const installed = (await loadManifest().catch(() => ({ items: [] as Array<{ id: string; type: string; installPath: string }> }))).items.filter((i) => i.type === 'skill');
				skills = { used, added: await addedSkills(input.crewlyHome, installed, (folder) => skillUsage.lastUsedAt(folder)), recordingSince: await skillUsage.recordingSince() };
			}
			return {
				team,
				night,
				nowMs,
				...(skills ? { skills } : {}),
				report: buildTierReport({ team, forEachEvent: (visit, since) => usage.forEachEvent(visit, since), workItems, now: new Date(nowMs), windowDays: C.USAGE_WINDOW_DAYS }),
				workItems,
				changes: await readTeamChanges(teamHome(team), nowMs).catch(() => undefined),
				sops: await listSopFiles(sopsDir),
				sopsDir,
				learningFiles,
			};
		},
		writeDigest: (team, night, markdown) => writeNightDigest(path.join(teamHome(team), C.RETRO_DIR), night, markdown),
		deliver,
		readState: async () => (await safeReadJson<RetroState | null>(statePath, null)) ?? { teams: {} },
		writeState: (state) => atomicWriteJson(statePath, state),
		enabled: async () => teamRetroEnabled(process.env, (await getSettingsService().getSettings()).general.teamRetro),
		tlSkillsPath: path.join(skills, 'team-leader'),
		agentSkillsPath: path.join(skills, 'agent', 'core'),
		logger,
	});
	service.start();
	return service;
}
