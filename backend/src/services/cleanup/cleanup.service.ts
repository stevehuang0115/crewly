/**
 * Cleanup service — the owner's view of what agents left on this machine and
 * the one place they agree to cleaning.
 *
 * The disk janitor already removes what is safe without asking. This service
 * adds what the owner could not see or do before:
 *   - a record of what was cleaned (`storage-history.json`), so "46 GB cleaned
 *     this week" is a fact and not a guess;
 *   - suggestions: things that can be made again but cost time, each with what
 *     goes, how big it is and how long it sat unused (see cleanup-rules.ts);
 *   - cleaning the ones the owner picked, into a trash they can undo from
 *     (cleanup-trash.ts);
 *   - the rules: per kind "do it without asking", declared intermediate
 *     folders, protected paths.
 *
 * @module services/cleanup/cleanup.service
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { safeReadJson, modifyJsonFile } from '../../utils/file-io.utils.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { diskUsageBytes } from '../worktree/worktree-janitor.git.js';
import { olderRegistryTags } from '../worktree/docker-reclaim.js';
import {
	expandPath,
	isInside,
	readStorageRules,
	ruleId,
	unsafeTargetReason,
	updateStorageRules,
	type IntermediateRule,
	type StorageRules,
	type SuggestionKind,
} from './cleanup-rules.js';
import { canRestore, listTrash, moveToTrash, purgeTrash, restoreFromTrash, type TrashEntry } from './cleanup-trash.js';

/** History file under CREWLY_HOME. */
export const STORAGE_HISTORY_FILE = 'storage-history.json';
const HISTORY_DAYS = 90;
const DAY_MS = 86_400_000;
/** Smallest things worth the owner's attention. */
const MIN_INTERMEDIATE_BYTES = 50 * 1024 ** 2;
const MIN_CACHE_BYTES = 200 * 1024 ** 2;
const MIN_DOCKER_BYTES = 500 * 1024 ** 2;
/** Suggestions are costly to compute (du, docker): reuse them this long. */
const SUGGESTION_TTL_MS = 10 * 60 * 1000;
/** How deep a project is searched for build caches. */
const CACHE_SEARCH_DEPTH = 4;

/**
 * Folders that only hold what a build makes again. Deliberately not `dist`,
 * `build` or `node_modules`: those may be what is running.
 */
export const BUILD_CACHE_DIRS: ReadonlyArray<string> = Object.freeze([
	'.next/cache',
	'.turbo',
	'.parcel-cache',
	'node_modules/.cache',
	'.gradle',
	'.pytest_cache',
	'.mypy_cache',
	'.ruff_cache',
]);

/** One cleaning in the record. */
export interface StorageHistoryEntry {
	/** ISO time */
	at: string;
	/** `auto`: the janitor or an "always" rule; `owner`: the owner agreed */
	by: 'auto' | 'owner';
	/** Bytes by kind */
	freed: Record<string, number>;
	/** What it was, for an owner cleaning */
	label?: string;
}

/** Something the owner is asked about. */
export interface StorageSuggestion {
	/** Stable id for this exact set of paths */
	id: string;
	/** Kind */
	kind: SuggestionKind;
	/** What it is */
	label: string;
	/** Project folder or declared folder it belongs to */
	where: string | null;
	/** Folders that would go */
	paths: string[];
	/** Image tags that would go (docker) */
	images: string[];
	/** Size in bytes */
	bytes: number;
	/** Days since anything in it changed; null when unknown (docker) */
	idleDays: number | null;
	/** Whether it can be put back from the trash */
	restorable: boolean;
	/** The owner's rule cleans this kind without asking */
	auto: boolean;
}

/** Injected for tests. */
export interface CleanupServiceOptions {
	crewlyHome?: string;
	home?: string;
	now?: () => number;
	sizeOf?: (p: string) => Promise<number | null>;
	/** Registered project folders */
	projectRoots?: () => Promise<string[]>;
	/** Runs docker; null disables the docker kind */
	docker?: ((args: string[]) => Promise<string>) | null;
	/** Free and total bytes of the watched volume */
	disk?: () => Promise<{ freeBytes: number | null; totalBytes: number | null; level: string }>;
}

const defaultDocker = (args: string[]): Promise<string> =>
	new Promise((resolve, reject) => {
		execFile('docker', args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
			if (err) reject(err);
			else resolve(String(stdout));
		});
	});

/**
 * Bytes of a docker size string (`1.2GB`, `340MB`, `12kB`).
 *
 * @param text - Size as docker prints it
 * @returns Bytes (0 when unreadable)
 */
export function parseDockerSize(text: string): number {
	const m = /^([\d.]+)\s*([kKMGT]?)i?B$/.exec(text.trim());
	if (!m) return 0;
	const unit = { '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[m[2]] ?? 1;
	return Math.round(Number.parseFloat(m[1]) * unit);
}

/**
 * Totals of the record since a time.
 *
 * @param entries - History
 * @param sinceMs - Start (ms epoch)
 * @param by - Only entries by this actor (all when omitted)
 * @returns Total bytes and bytes by kind
 */
export function historyTotals(
	entries: StorageHistoryEntry[],
	sinceMs: number,
	by?: 'auto' | 'owner',
): { bytes: number; byKind: Record<string, number> } {
	const byKind: Record<string, number> = {};
	let bytes = 0;
	for (const e of entries) {
		if (Date.parse(e.at) < sinceMs || (by && e.by !== by)) continue;
		for (const [k, v] of Object.entries(e.freed)) {
			if (!(v > 0)) continue;
			byKind[k] = (byKind[k] ?? 0) + v;
			bytes += v;
		}
	}
	return { bytes, byKind };
}

/** Newest change time of a folder: itself and its direct children. */
async function newestMtimeMs(dir: string): Promise<number | null> {
	try {
		let newest = (await fs.promises.stat(dir)).mtimeMs;
		for (const name of await fs.promises.readdir(dir)) {
			const st = await fs.promises.lstat(path.join(dir, name)).catch(() => null);
			if (st && st.mtimeMs > newest) newest = st.mtimeMs;
		}
		return newest;
	} catch {
		return null;
	}
}

/**
 * Build-cache folders of a project, a few levels deep. Does not descend into
 * `.git`, `node_modules` (except its `.cache`) or a cache it found.
 *
 * @param root - Project folder
 * @returns Absolute paths
 */
export async function findBuildCaches(root: string): Promise<string[]> {
	const found: string[] = [];
	const walk = async (dir: string, depth: number): Promise<void> => {
		for (const rel of BUILD_CACHE_DIRS) {
			const p = path.join(dir, rel);
			const st = await fs.promises.lstat(p).catch(() => null);
			if (st?.isDirectory()) found.push(p);
		}
		if (depth >= CACHE_SEARCH_DEPTH) return;
		const names = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const d of names) {
			if (!d.isDirectory() || d.name === '.git' || d.name === 'node_modules') continue;
			const child = path.join(dir, d.name);
			if (found.some((f) => isInside(child, f))) continue;
			await walk(child, depth + 1);
		}
	};
	await walk(root, 0);
	return found;
}

const suggestionId = (kind: string, parts: string[]): string =>
	createHash('sha1').update([kind, ...[...parts].sort()].join('\n')).digest('hex').slice(0, 12);

/**
 * The owner's view of storage on this machine.
 */
export class CleanupService {
	private static instance: CleanupService | null = null;
	private cache: { at: number; list: StorageSuggestion[] } | null = null;
	private inFlight: Promise<StorageSuggestion[]> | null = null;

	constructor(private readonly opts: CleanupServiceOptions = {}) {}

	/** @returns The shared instance (reads the disk through the janitor) */
	static getInstance(): CleanupService {
		if (!CleanupService.instance) {
			CleanupService.instance = new CleanupService({
				disk: async () => {
					const { WorktreeJanitorService } = await import('../worktree/worktree-janitor.service.js');
					const d = await WorktreeJanitorService.getInstance().diskStatus();
					return { freeBytes: d.freeBytes, totalBytes: d.totalBytes, level: d.level };
				},
			});
		}
		return CleanupService.instance;
	}

	/** Drop the shared instance (tests). */
	static resetInstance(): void {
		CleanupService.instance = null;
	}

	private get crewlyHome(): string {
		return this.opts.crewlyHome ?? getCrewlyHomePath();
	}

	private get home(): string {
		return this.opts.home ?? os.homedir();
	}

	private now(): number {
		return this.opts.now ? this.opts.now() : Date.now();
	}

	private sizeOf(p: string): Promise<number | null> {
		return (this.opts.sizeOf ?? diskUsageBytes)(p);
	}

	private historyPath(): string {
		return path.join(this.crewlyHome, STORAGE_HISTORY_FILE);
	}

	/**
	 * Add one cleaning to the record. Entries that freed nothing are not kept;
	 * entries older than 90 days are dropped. Never throws.
	 *
	 * @param entry - What was cleaned
	 */
	async record(entry: Omit<StorageHistoryEntry, 'at'> & { at?: string }): Promise<void> {
		const freed: Record<string, number> = {};
		for (const [k, v] of Object.entries(entry.freed)) if (v > 0) freed[k] = Math.round(v);
		if (Object.keys(freed).length === 0) return;
		const at = entry.at ?? new Date(this.now()).toISOString();
		const cutoff = this.now() - HISTORY_DAYS * DAY_MS;
		try {
			await modifyJsonFile<{ entries: StorageHistoryEntry[] }, { entries: StorageHistoryEntry[] }>(this.historyPath(), { entries: [] }, (data) => {
				const kept = (Array.isArray(data?.entries) ? data.entries : []).filter((e) => Date.parse(e.at) >= cutoff);
				kept.push({ at, by: entry.by, freed, ...(entry.label ? { label: entry.label } : {}) });
				return { entries: kept };
			});
		} catch {
			// the record is a convenience, never a reason to fail a cleaning
		}
	}

	/** @returns The record, oldest first */
	async history(): Promise<StorageHistoryEntry[]> {
		const data = await safeReadJson<{ entries: StorageHistoryEntry[] }>(this.historyPath(), { entries: [] }).catch(() => ({ entries: [] }));
		return Array.isArray(data?.entries) ? data.entries : [];
	}

	/** @returns The rules */
	rules(): Promise<StorageRules> {
		return readStorageRules(this.crewlyHome);
	}

	/**
	 * Replace the owner-set parts of the rules.
	 *
	 * @param patch - Any of autoClean, buildCacheIdleDays, trashDays, protect, intermediates
	 * @returns The rules as saved
	 */
	async setRules(patch: Partial<StorageRules>): Promise<StorageRules> {
		const saved = await updateStorageRules(this.crewlyHome, (cur) => ({
			...cur,
			...patch,
			autoClean: { ...cur.autoClean, ...(patch.autoClean ?? {}) },
			intermediates: (patch.intermediates ?? cur.intermediates).filter(
				(r) => unsafeTargetReason(r.path, { home: this.home, crewlyHome: this.crewlyHome }) === null,
			),
		}));
		this.cache = null;
		return saved;
	}

	/**
	 * A team says "this folder is intermediate work: it can go N days after it
	 * was last used". Declaring never deletes anything — the folder is then
	 * offered to the owner (or cleaned, when the owner's rule says so).
	 *
	 * @param input - Folder, days, label and who declares
	 * @returns The rule, or a reason it was refused
	 */
	async declareIntermediate(input: { path: unknown; afterDays?: unknown; label?: unknown; declaredBy: string }): Promise<
		{ ok: true; rule: IntermediateRule } | { ok: false; error: string }
	> {
		const p = expandPath(input.path, this.home);
		if (!p) return { ok: false, error: 'not_absolute' };
		const reason = unsafeTargetReason(p, { home: this.home, crewlyHome: this.crewlyHome });
		if (reason) return { ok: false, error: reason };
		const st = await fs.promises.lstat(p).catch(() => null);
		if (!st?.isDirectory()) return { ok: false, error: 'not_a_folder' };
		if (await fs.promises.lstat(path.join(p, '.git')).then(() => true, () => false)) return { ok: false, error: 'is_a_repository' };
		const current = await this.rules();
		if (current.protect.some((x) => isInside(p, x) || isInside(x, p))) return { ok: false, error: 'protected' };
		const rule: IntermediateRule = {
			id: ruleId(p),
			path: p,
			afterDays: typeof input.afterDays === 'number' && input.afterDays >= 1 ? Math.round(input.afterDays) : 30,
			label: typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 120) : path.basename(p),
			declaredBy: input.declaredBy,
			declaredAt: new Date(this.now()).toISOString(),
		};
		await updateStorageRules(this.crewlyHome, (cur) => ({
			...cur,
			intermediates: [...cur.intermediates.filter((r) => r.path !== p), rule],
		}));
		this.cache = null;
		return { ok: true, rule };
	}

	/**
	 * What could be cleaned with the owner's yes. Cached for ten minutes.
	 *
	 * @param fresh - Recompute now
	 * @returns Suggestions, biggest first
	 */
	async suggestions(fresh = false): Promise<StorageSuggestion[]> {
		if (!fresh && this.cache && this.now() - this.cache.at < SUGGESTION_TTL_MS) return this.cache.list;
		if (this.inFlight) return this.inFlight;
		this.inFlight = this.compute()
			.then((list) => {
				this.cache = { at: this.now(), list };
				return list;
			})
			.finally(() => {
				this.inFlight = null;
			});
		return this.inFlight;
	}

	private async compute(): Promise<StorageSuggestion[]> {
		const rules = await this.rules();
		const now = this.now();
		const guard = { home: this.home, crewlyHome: this.crewlyHome };
		const isProtected = (p: string): boolean => rules.protect.some((x) => isInside(p, x) || isInside(x, p));
		const out: StorageSuggestion[] = [];

		for (const rule of rules.intermediates) {
			if (unsafeTargetReason(rule.path, guard) || isProtected(rule.path)) continue;
			const newest = await newestMtimeMs(rule.path);
			if (newest === null) continue;
			const idleDays = Math.floor((now - newest) / DAY_MS);
			if (idleDays < rule.afterDays) continue;
			const bytes = (await this.sizeOf(rule.path)) ?? 0;
			if (bytes < MIN_INTERMEDIATE_BYTES) continue;
			out.push({
				id: suggestionId('intermediate', [rule.path]),
				kind: 'intermediate',
				label: rule.label,
				where: rule.path,
				paths: [rule.path],
				images: [],
				bytes,
				idleDays,
				restorable: await canRestore(this.crewlyHome, rule.path),
				auto: rules.autoClean.intermediate,
			});
		}

		const roots = await (this.opts.projectRoots ?? defaultProjectRoots)().catch(() => [] as string[]);
		const seenRoots = new Set<string>();
		for (const root of roots) {
			if (!root || seenRoots.has(root) || isProtected(root)) continue;
			seenRoots.add(root);
			const picked: Array<{ path: string; bytes: number; idleDays: number }> = [];
			for (const cache of await findBuildCaches(root)) {
				if (unsafeTargetReason(cache, guard) || isProtected(cache)) continue;
				const newest = await newestMtimeMs(cache);
				if (newest === null) continue;
				const idleDays = Math.floor((now - newest) / DAY_MS);
				if (idleDays < rules.buildCacheIdleDays) continue;
				const bytes = (await this.sizeOf(cache)) ?? 0;
				if (bytes > 0) picked.push({ path: cache, bytes, idleDays });
			}
			const bytes = picked.reduce((n, p) => n + p.bytes, 0);
			if (bytes < MIN_CACHE_BYTES) continue;
			let restorable = true;
			for (const p of picked) restorable = restorable && (await canRestore(this.crewlyHome, p.path));
			out.push({
				id: suggestionId('build-cache', picked.map((p) => p.path)),
				kind: 'build-cache',
				label: path.basename(root),
				where: root,
				paths: picked.map((p) => p.path),
				images: [],
				bytes,
				idleDays: Math.min(...picked.map((p) => p.idleDays)),
				restorable,
				auto: rules.autoClean['build-cache'],
			});
		}

		const docker = this.opts.docker === undefined ? defaultDocker : this.opts.docker;
		if (docker) {
			const listing = await docker(['images', '--format', '{{.Repository}} {{.Tag}} {{.Size}}']).catch(() => '');
			const sizes = new Map<string, number>();
			for (const line of listing.split('\n')) {
				const [repo, tag, size] = line.trim().split(/\s+/);
				if (repo && tag && size) sizes.set(`${repo}:${tag}`, parseDockerSize(size));
			}
			const older = olderRegistryTags(listing);
			const bytes = older.reduce((n, ref) => n + (sizes.get(ref) ?? 0), 0);
			if (older.length > 0 && bytes >= MIN_DOCKER_BYTES) {
				out.push({
					id: suggestionId('docker-images', older),
					kind: 'docker-images',
					label: `${older.length}`,
					where: null,
					paths: [],
					images: older,
					bytes,
					idleDays: null,
					restorable: false,
					auto: rules.autoClean['docker-images'],
				});
			}
		}
		return out.sort((a, b) => b.bytes - a.bytes);
	}

	/**
	 * Clean the suggestions the owner picked. Each id must be one of the
	 * current suggestions: nothing else can be named for deletion.
	 *
	 * @param ids - Suggestion ids
	 * @param by - Who decided
	 * @returns Bytes freed, the trash entries made, and what failed
	 */
	async clean(
		ids: string[],
		by: 'auto' | 'owner' = 'owner',
	): Promise<{ freedBytes: number; restorableBytes: number; trash: TrashEntry[]; unknown: string[]; failed: Array<{ path: string; error: string }> }> {
		const current = await this.suggestions();
		const rules = await this.rules();
		const result = { freedBytes: 0, restorableBytes: 0, trash: [] as TrashEntry[], unknown: [] as string[], failed: [] as Array<{ path: string; error: string }> };
		for (const id of ids) {
			const s = current.find((x) => x.id === id);
			if (!s) {
				result.unknown.push(id);
				continue;
			}
			let freed = 0;
			if (s.kind === 'docker-images') {
				const docker = this.opts.docker === undefined ? defaultDocker : this.opts.docker;
				const listing = docker ? await docker(['images', '--format', '{{.Repository}} {{.Tag}} {{.Size}}']).catch(() => '') : '';
				const sizes = new Map<string, number>();
				for (const line of listing.split('\n')) {
					const [repo, tag, size] = line.trim().split(/\s+/);
					if (repo && tag && size) sizes.set(`${repo}:${tag}`, parseDockerSize(size));
				}
				for (const ref of s.images) {
					const ok = docker ? await docker(['rmi', ref]).then(() => true, () => false) : false;
					if (ok) freed += sizes.get(ref) ?? 0;
					else result.failed.push({ path: ref, error: 'in use or already gone' });
				}
			} else {
				const paths: Array<{ path: string; bytes: number }> = [];
				for (const p of s.paths) paths.push({ path: p, bytes: (await this.sizeOf(p)) ?? 0 });
				const outcome = await moveToTrash(this.crewlyHome, { label: s.label, paths, keepDays: rules.trashDays, now: this.now() });
				if (outcome.entry) {
					result.trash.push(outcome.entry);
					result.restorableBytes += outcome.entry.bytes;
					freed += outcome.entry.bytes;
				}
				freed += outcome.deletedBytes;
				result.failed.push(...outcome.failed);
			}
			result.freedBytes += freed;
			await this.record({ by, freed: { [s.kind]: freed }, label: s.label });
		}
		this.cache = null;
		return result;
	}

	/**
	 * Put a cleaning back.
	 *
	 * @param id - Trash entry id
	 * @returns What was restored, or null when there is no such entry
	 */
	async restore(id: string): Promise<{ restored: string[]; left: Array<{ path: string; error: string }> } | null> {
		const r = await restoreFromTrash(this.crewlyHome, id);
		this.cache = null;
		return r;
	}

	/**
	 * After a janitor pass: put what it freed in the record, empty expired
	 * trash (all of it when the disk is low), and clean the kinds the owner
	 * set to "without asking". Never throws.
	 *
	 * @param pass - What the pass freed and whether the disk is low
	 */
	async afterPass(pass: { freed: Record<string, number>; lowDisk: boolean }): Promise<void> {
		try {
			await this.record({ by: 'auto', freed: pass.freed });
			await purgeTrash(this.crewlyHome, { all: pass.lowDisk, now: this.now() });
			const rules = await this.rules();
			if (!Object.values(rules.autoClean).some(Boolean)) return;
			const auto = (await this.suggestions(pass.lowDisk)).filter((s) => s.auto);
			if (auto.length > 0) await this.clean(auto.map((s) => s.id), 'auto');
		} catch {
			// next pass
		}
	}

	/**
	 * Everything the storage page shows.
	 *
	 * @param fresh - Recompute the suggestions now
	 * @returns Disk, the week's automatic cleaning, suggestions, trash and rules
	 */
	async overview(fresh = false): Promise<{
		disk: { freeBytes: number | null; totalBytes: number | null; level: string };
		auto: { weekBytes: number; byKind: Record<string, number> };
		ownerWeekBytes: number;
		suggestions: StorageSuggestion[];
		suggestBytes: number;
		trash: TrashEntry[];
		trashBytes: number;
		rules: StorageRules;
	}> {
		const [disk, history, suggestions, trash, rules] = await Promise.all([
			this.opts.disk ? this.opts.disk() : Promise.resolve({ freeBytes: null, totalBytes: null, level: 'unknown' }),
			this.history(),
			this.suggestions(fresh),
			listTrash(this.crewlyHome),
			this.rules(),
		]);
		const since = this.now() - 7 * DAY_MS;
		const auto = historyTotals(history, since, 'auto');
		return {
			disk,
			auto: { weekBytes: auto.bytes, byKind: auto.byKind },
			ownerWeekBytes: historyTotals(history, since, 'owner').bytes,
			suggestions,
			suggestBytes: suggestions.reduce((n, s) => n + s.bytes, 0),
			trash,
			trashBytes: trash.reduce((n, t) => n + t.bytes, 0),
			rules,
		};
	}
}

/** Registered project folders, from the projects store. */
async function defaultProjectRoots(): Promise<string[]> {
	const { StorageService: ProjectStore } = await import('../core/storage.service.js'); // the projects store
	const projects = await ProjectStore.getInstance().getProjects();
	return projects.map((p: { path?: string }) => p.path).filter((p): p is string => typeof p === 'string' && p.length > 0);
}
