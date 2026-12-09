/**
 * Which skills are actually used.
 *
 * Nothing recorded skill use, so nobody (a team lead least of all) could
 * tell a skill that carries the team from one that was added once and never
 * run again. Every skill script that calls the Crewly API through the shared
 * `api_call` now names itself in an `X-Crewly-Skill` header; the backend
 * counts a run per (agent, skill) at most once a minute, since one run of a
 * script often makes several calls.
 *
 * What this cannot see: a skill that never calls the Crewly API (an
 * instructions-only skill, a third-party script). For those, "no recorded
 * use" means "unknown", and every reader of this data must say so.
 *
 * Counts are kept per day for {@link U.KEEP_DAYS} days in one small JSON
 * file under the Crewly home, written at most every {@link U.FLUSH_MS}.
 *
 * @module services/skill/skill-usage.service
 */

import * as path from 'path';
import { SKILL_USAGE_CONSTANTS as U } from '../../constants.js';
import { atomicWriteJson, safeReadJson } from '../../utils/file-io.utils.js';
import { LoggerService } from '../core/logger.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Persisted use of one skill. */
export interface SkillUsageEntry {
	/** Runs per UTC day (YYYY-MM-DD) */
	days: Record<string, number>;
	/** When each agent last ran it (ms) */
	sessions: Record<string, number>;
	lastAt: number;
}

/** Persisted file. */
export interface SkillUsageFile {
	skills: Record<string, SkillUsageEntry>;
	/** When recording started on this machine (ms). "No run" before this means nothing. */
	since?: number;
}

/** Use of one skill over a window. */
export interface SkillUsageSummary {
	skill: string;
	runs: number;
	/** Agents that ran it in the window */
	sessions: string[];
	lastAt: number;
}

/** Injectable dependencies. */
export interface SkillUsageDeps {
	/** The JSON file */
	file: string;
	read?: (file: string) => Promise<SkillUsageFile | null>;
	write?: (file: string, data: SkillUsageFile) => Promise<void>;
	now?: () => number;
}

/**
 * A skill name fit to record: a folder name, nothing else.
 *
 * @param raw - Header value
 * @returns The name, or null
 */
export function validSkillName(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	const name = raw.trim();
	return name.length > 0 && name.length <= U.MAX_NAME_LENGTH && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && name !== '_common' ? name : null;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Counts skill runs. */
export class SkillUsageService {
	private data: SkillUsageFile | null = null;
	private loading: Promise<SkillUsageFile> | null = null;
	private readonly lastCounted = new Map<string, number>();
	private dirty = false;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private readonly read: (file: string) => Promise<SkillUsageFile | null>;
	private readonly write: (file: string, data: SkillUsageFile) => Promise<void>;
	private readonly now: () => number;
	private readonly logger = LoggerService.getInstance().createComponentLogger('SkillUsage');

	/**
	 * @param deps - File and injectable I/O
	 */
	constructor(private readonly deps: SkillUsageDeps) {
		this.read = deps.read ?? ((file) => safeReadJson<SkillUsageFile | null>(file, null));
		this.write = deps.write ?? ((file, data) => atomicWriteJson(file, data));
		this.now = deps.now ?? Date.now;
	}

	/**
	 * Record that an agent ran a skill. A second call for the same agent and
	 * skill within {@link U.RUN_WINDOW_MS} is the same run.
	 *
	 * @param skill - Skill folder name (validated)
	 * @param session - The calling agent, or undefined
	 * @returns True when a run was counted
	 */
	async record(skill: string, session: string | undefined): Promise<boolean> {
		const name = validSkillName(skill);
		if (!name) return false;
		const now = this.now();
		const who = session || U.UNKNOWN_SESSION;
		const key = `${who}|${name}`;
		const last = this.lastCounted.get(key);
		if (last !== undefined && now - last < U.RUN_WINDOW_MS) return false;
		this.lastCounted.set(key, now);
		if (this.lastCounted.size > U.MAX_RECENT_KEYS) {
			for (const [k, at] of this.lastCounted) if (now - at >= U.RUN_WINDOW_MS) this.lastCounted.delete(k);
		}
		const data = await this.load();
		const entry = (data.skills[name] ??= { days: {}, sessions: {}, lastAt: 0 });
		const day = dayOf(now);
		entry.days[day] = (entry.days[day] ?? 0) + 1;
		entry.sessions[who] = now;
		entry.lastAt = now;
		this.dirty = true;
		this.scheduleFlush();
		return true;
	}

	/**
	 * Use per skill since a time, most used first.
	 *
	 * @param sinceMs - Start of the window
	 * @param sessions - Only runs by these agents count toward `sessions`, and a skill none of them ran is left out (omit for everyone)
	 * @returns Summaries
	 */
	async summary(sinceMs: number, sessions?: ReadonlySet<string>): Promise<SkillUsageSummary[]> {
		const data = await this.load();
		const firstDay = dayOf(sinceMs);
		const out: SkillUsageSummary[] = [];
		for (const [skill, e] of Object.entries(data.skills)) {
			const who = Object.entries(e.sessions).filter(([s, at]) => at >= sinceMs && (!sessions || sessions.has(s))).map(([s]) => s);
			if (sessions && who.length === 0) continue;
			const runs = Object.entries(e.days).filter(([d]) => d >= firstDay).reduce((n, [, c]) => n + c, 0);
			if (runs === 0) continue;
			out.push({ skill, runs, sessions: who, lastAt: e.lastAt });
		}
		return out.sort((a, b) => b.runs - a.runs || a.skill.localeCompare(b.skill));
	}

	/**
	 * When a skill was last run by anyone.
	 *
	 * @param skill - Skill folder name
	 * @returns Time (ms), or null when no run was ever recorded
	 */
	async lastUsedAt(skill: string): Promise<number | null> {
		return (await this.load()).skills[skill]?.lastAt || null;
	}

	/**
	 * When recording started on this machine. A skill with no recorded run is
	 * only known to be idle for as long as recording has been on.
	 *
	 * @returns Time (ms)
	 */
	async recordingSince(): Promise<number> {
		return (await this.load()).since ?? this.now();
	}

	/** Write pending counts now (shutdown, tests). */
	async flush(): Promise<void> {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (!this.dirty || !this.data) return;
		this.dirty = false;
		const cutoff = dayOf(this.now() - U.KEEP_DAYS * DAY_MS);
		for (const [skill, e] of Object.entries(this.data.skills)) {
			for (const d of Object.keys(e.days)) if (d < cutoff) delete e.days[d];
			if (Object.keys(e.days).length === 0) delete this.data.skills[skill];
		}
		await this.write(this.deps.file, this.data).catch((err) => this.logger.warn('Could not write skill usage', { error: err instanceof Error ? err.message : String(err) }));
	}

	private scheduleFlush(): void {
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.flush();
		}, U.FLUSH_MS);
		this.timer.unref?.();
	}

	private load(): Promise<SkillUsageFile> {
		if (this.data) return Promise.resolve(this.data);
		this.loading ??= this.read(this.deps.file)
			.catch(() => null)
			.then((d) => {
				this.data = d && typeof d === 'object' && d.skills && typeof d.skills === 'object' ? d : { skills: {} };
				if (typeof this.data.since !== 'number') {
					this.data.since = this.now();
					this.dirty = true;
					this.scheduleFlush();
				}
				return this.data;
			});
		return this.loading;
	}
}

let usageSingleton: SkillUsageService | null = null;

/**
 * Create the process-wide service (the composition root calls this once).
 *
 * @param crewlyHome - The Crewly home directory
 * @returns The service
 */
export function initSkillUsageService(crewlyHome: string): SkillUsageService {
	usageSingleton = new SkillUsageService({ file: path.join(crewlyHome, U.FILE) });
	return usageSingleton;
}

/**
 * The process-wide service, when it was created.
 *
 * @returns The service, or null before startup wired it
 */
export function getSkillUsageService(): SkillUsageService | null {
	return usageSingleton;
}
