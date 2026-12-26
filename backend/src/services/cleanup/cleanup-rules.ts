/**
 * Storage rules — what the owner lets Crewly clean beyond the janitor's own
 * always-safe work, and what it must never touch.
 *
 * Three tiers (owner decision, 2026-12-26):
 *   1. cleaned without asking: what the disk janitor already removes (landed
 *      worktrees, scratch dirs, old transcripts, temp files, logs);
 *   2. asked once: things that can be made again but cost time — work files a
 *      team declared as intermediate, idle build caches, older image tags.
 *      Each kind has a switch (`autoClean`) that turns "ask" into "do";
 *   3. never: everything else, plus the paths in `protect`.
 *
 * Kept in `<CREWLY_HOME>/cleanup-rules.json`.
 *
 * @module services/cleanup/cleanup-rules
 */

import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { safeReadJson, modifyJsonFile } from '../../utils/file-io.utils.js';

/** File name under CREWLY_HOME. */
export const STORAGE_RULES_FILE = 'cleanup-rules.json';

/** Kinds of things asked about. */
export type SuggestionKind = 'intermediate' | 'build-cache' | 'docker-images';

/** A folder a team declared as intermediate work: safe to delete some days after it was last used. */
export interface IntermediateRule {
	/** Stable id (hash of the path) */
	id: string;
	/** Absolute path */
	path: string;
	/** Days untouched before it is offered */
	afterDays: number;
	/** What it is, in the owner's words ("October video frames") */
	label: string;
	/** Agent session or `owner` */
	declaredBy: string;
	/** ISO time */
	declaredAt: string;
}

/** The rules. */
export interface StorageRules {
	/** Per kind: true cleans without asking */
	autoClean: Record<SuggestionKind, boolean>;
	/** A build cache is offered after this many days untouched */
	buildCacheIdleDays: number;
	/** Days a cleaned item stays restorable */
	trashDays: number;
	/** Declared intermediate folders */
	intermediates: IntermediateRule[];
	/** Paths (and everything under them) never offered or cleaned */
	protect: string[];
}

/** Defaults: ask about everything. */
export const DEFAULT_STORAGE_RULES: StorageRules = Object.freeze({
	autoClean: Object.freeze({ intermediate: false, 'build-cache': false, 'docker-images': false }),
	buildCacheIdleDays: 21,
	trashDays: 7,
	intermediates: [],
	protect: [],
}) as StorageRules;

const clampInt = (v: unknown, min: number, max: number, fallback: number): number => {
	const n = typeof v === 'number' ? Math.round(v) : Number.NaN;
	return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/**
 * Expand a leading `~` and normalise.
 *
 * @param p - Path as written
 * @param home - Home directory
 * @returns Absolute normalised path, or null when it is not absolute
 */
export function expandPath(p: unknown, home: string = os.homedir()): string | null {
	if (typeof p !== 'string' || !p.trim()) return null;
	let out = p.trim();
	if (out === '~') out = home;
	else if (out.startsWith('~/')) out = path.join(home, out.slice(2));
	if (!path.isAbsolute(out)) return null;
	out = path.normalize(out);
	return out.length > 1 && out.endsWith(path.sep) ? out.slice(0, -1) : out;
}

/**
 * True when `child` is `parent` or inside it.
 *
 * @param child - Path
 * @param parent - Possible ancestor
 * @returns Whether it is inside
 */
export function isInside(child: string, parent: string): boolean {
	const rel = path.relative(parent, child);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Folders of the owner's own that are never a cleaning target, relative to home. */
const OWNER_DIRS = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music', 'Library', 'Applications', '.ssh', '.config'];

/**
 * Why a path may not be declared or cleaned, or null when it may.
 * Refused: anything shallow (the home folder, a volume root), the owner's own
 * folders themselves, Crewly's home, and system locations.
 *
 * @param target - Absolute path
 * @param ctx - Home and CREWLY_HOME
 * @returns Reason code, or null when the path is acceptable
 */
export function unsafeTargetReason(target: string, ctx: { home: string; crewlyHome: string }): string | null {
	if (!path.isAbsolute(target)) return 'not_absolute';
	const segments = target.split(path.sep).filter(Boolean);
	if (segments.length < 3) return 'too_shallow';
	if (isInside(ctx.home, target)) return 'contains_home';
	if (isInside(target, ctx.crewlyHome) || isInside(ctx.crewlyHome, target)) return 'crewly_home';
	for (const d of OWNER_DIRS) {
		if (target === path.join(ctx.home, d)) return 'owner_folder';
	}
	// The per-user temp area lives under /var/folders on macOS: not a system location.
	const userTemp = ['/var/folders', '/private/var/folders'].some((t) => isInside(target, t));
	for (const sys of userTemp ? [] : ['/System', '/usr', '/bin', '/sbin', '/etc', '/var', '/private/var', '/private/etc', '/opt', '/Library', '/Applications', '/boot', '/dev', '/proc']) {
		if (isInside(target, sys)) return 'system_path';
	}
	return null;
}

/**
 * Id of a declared folder.
 *
 * @param p - Absolute path
 * @returns 12 hex characters
 */
export function ruleId(p: string): string {
	return createHash('sha1').update(p).digest('hex').slice(0, 12);
}

/**
 * Make rules out of whatever is on disk or was sent.
 *
 * @param raw - Parsed JSON
 * @param home - Home directory (for `~`)
 * @returns Valid rules
 */
export function normaliseRules(raw: unknown, home: string = os.homedir()): StorageRules {
	const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const ac = (r.autoClean && typeof r.autoClean === 'object' ? r.autoClean : {}) as Record<string, unknown>;
	const intermediates: IntermediateRule[] = [];
	const seen = new Set<string>();
	for (const item of Array.isArray(r.intermediates) ? r.intermediates : []) {
		const it = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
		const p = expandPath(it.path, home);
		if (!p || seen.has(p)) continue;
		seen.add(p);
		intermediates.push({
			id: ruleId(p),
			path: p,
			afterDays: clampInt(it.afterDays, 1, 3650, 30),
			label: typeof it.label === 'string' && it.label.trim() ? it.label.trim().slice(0, 120) : path.basename(p),
			declaredBy: typeof it.declaredBy === 'string' && it.declaredBy ? it.declaredBy.slice(0, 120) : 'owner',
			declaredAt: typeof it.declaredAt === 'string' ? it.declaredAt : new Date(0).toISOString(),
		});
	}
	const protect: string[] = [];
	for (const item of Array.isArray(r.protect) ? r.protect : []) {
		const p = expandPath(item, home);
		if (p && !protect.includes(p)) protect.push(p);
	}
	return {
		autoClean: {
			intermediate: ac.intermediate === true,
			'build-cache': ac['build-cache'] === true,
			'docker-images': ac['docker-images'] === true,
		},
		buildCacheIdleDays: clampInt(r.buildCacheIdleDays, 1, 365, DEFAULT_STORAGE_RULES.buildCacheIdleDays),
		trashDays: clampInt(r.trashDays, 0, 90, DEFAULT_STORAGE_RULES.trashDays),
		intermediates,
		protect,
	};
}

/**
 * Read the rules.
 *
 * @param crewlyHome - CREWLY_HOME
 * @returns Rules (defaults when the file is missing or broken)
 */
export async function readStorageRules(crewlyHome: string): Promise<StorageRules> {
	const raw = await safeReadJson<unknown>(path.join(crewlyHome, STORAGE_RULES_FILE), null).catch(() => null);
	return normaliseRules(raw);
}

/**
 * Change the rules under the file lock.
 *
 * @param crewlyHome - CREWLY_HOME
 * @param change - Returns the new rules from the current ones
 * @returns The rules as saved
 */
export async function updateStorageRules(crewlyHome: string, change: (rules: StorageRules) => StorageRules): Promise<StorageRules> {
	let saved: StorageRules = normaliseRules(null);
	await modifyJsonFile<unknown, StorageRules>(path.join(crewlyHome, STORAGE_RULES_FILE), null, (current) => {
		saved = normaliseRules(change(normaliseRules(current)));
		return saved;
	});
	return saved;
}
