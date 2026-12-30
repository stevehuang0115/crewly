/**
 * Storage trash — what the owner agreed to clean stays restorable for a few
 * days.
 *
 * A cleaned folder is moved (a rename, so it is instant and uses no extra
 * space) to `<CREWLY_HOME>/cleanup-trash/<id>/items/<n>` with a manifest that
 * remembers where it came from. A rename only works on the same volume: a
 * folder on another volume cannot be kept and is deleted for good, and the
 * caller says so before the owner agrees. Trash is emptied when its days are
 * up, and at once when the disk is running low — until then the space is not
 * really free.
 *
 * @module services/cleanup/cleanup-trash
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';

/** Directory name under CREWLY_HOME. */
export const STORAGE_TRASH_DIR = 'cleanup-trash';
const MANIFEST = 'manifest.json';

/** One thing moved to the trash. */
export interface TrashItem {
	/** Where it was */
	from: string;
	/** Its name under `items/` */
	name: string;
	/** Size when it was moved */
	bytes: number;
}

/** One cleaning the owner can undo. */
export interface TrashEntry {
	/** Id (folder name) */
	id: string;
	/** What it was, for the list */
	label: string;
	/** ISO time it was cleaned */
	at: string;
	/** ISO time it is deleted for good */
	expiresAt: string;
	/** Total bytes */
	bytes: number;
	/** Items */
	items: TrashItem[];
}

/** Result of moving paths to the trash. */
export interface TrashOutcome {
	/** The entry, when at least one path was kept restorable */
	entry: TrashEntry | null;
	/** Bytes deleted for good (other volume, or `keep` was false) */
	deletedBytes: number;
	/** Paths that could not be removed, with the reason */
	failed: Array<{ path: string; error: string }>;
}

const trashRoot = (crewlyHome: string): string => path.join(crewlyHome, STORAGE_TRASH_DIR);

async function sameVolume(a: string, b: string): Promise<boolean> {
	try {
		const [sa, sb] = await Promise.all([fs.promises.stat(a), fs.promises.stat(b)]);
		return sa.dev === sb.dev;
	} catch {
		return false;
	}
}

/**
 * Whether a path can be kept restorable (it is on CREWLY_HOME's volume).
 *
 * @param crewlyHome - CREWLY_HOME
 * @param target - Path to clean
 * @returns True when a rename into the trash will work
 */
export async function canRestore(crewlyHome: string, target: string): Promise<boolean> {
	return sameVolume(crewlyHome, path.dirname(target));
}

/**
 * Clean paths: move each to the trash, or delete it when it cannot be kept.
 *
 * @param crewlyHome - CREWLY_HOME
 * @param input - Paths with their sizes, a label, how long to keep, and the clock
 * @returns What happened
 */
export async function moveToTrash(
	crewlyHome: string,
	input: { label: string; paths: Array<{ path: string; bytes: number }>; keepDays: number; now?: number },
): Promise<TrashOutcome> {
	const now = input.now ?? Date.now();
	const outcome: TrashOutcome = { entry: null, deletedBytes: 0, failed: [] };
	const id = `${new Date(now).toISOString().slice(0, 10)}-${randomBytes(4).toString('hex')}`;
	const dir = path.join(trashRoot(crewlyHome), id);
	const items: TrashItem[] = [];
	for (const p of input.paths) {
		try {
			await fs.promises.lstat(p.path);
		} catch {
			continue; // already gone
		}
		try {
			if (input.keepDays > 0 && (await canRestore(crewlyHome, p.path))) {
				await fs.promises.mkdir(path.join(dir, 'items'), { recursive: true });
				const name = String(items.length);
				await fs.promises.rename(p.path, path.join(dir, 'items', name));
				items.push({ from: p.path, name, bytes: p.bytes });
			} else {
				await fs.promises.rm(p.path, { recursive: true, force: true });
				outcome.deletedBytes += p.bytes;
			}
		} catch (error) {
			outcome.failed.push({ path: p.path, error: error instanceof Error ? error.message : String(error) });
		}
	}
	if (items.length > 0) {
		const entry: TrashEntry = {
			id,
			label: input.label,
			at: new Date(now).toISOString(),
			expiresAt: new Date(now + input.keepDays * 86_400_000).toISOString(),
			bytes: items.reduce((n, i) => n + i.bytes, 0),
			items,
		};
		await fs.promises.writeFile(path.join(dir, MANIFEST), JSON.stringify(entry, null, 2));
		outcome.entry = entry;
	}
	return outcome;
}

/**
 * What is in the trash, newest first.
 *
 * @param crewlyHome - CREWLY_HOME
 * @returns Entries with a readable manifest
 */
export async function listTrash(crewlyHome: string): Promise<TrashEntry[]> {
	const root = trashRoot(crewlyHome);
	const names = await fs.promises.readdir(root).catch(() => [] as string[]);
	const out: TrashEntry[] = [];
	for (const name of names) {
		try {
			const entry = JSON.parse(await fs.promises.readFile(path.join(root, name, MANIFEST), 'utf8')) as TrashEntry;
			if (entry && entry.id === name && Array.isArray(entry.items)) out.push(entry);
		} catch {
			// not an entry
		}
	}
	return out.sort((a, b) => b.at.localeCompare(a.at));
}

/**
 * Put an entry back where it was. An item whose place is taken again stays in
 * the trash and is reported.
 *
 * @param crewlyHome - CREWLY_HOME
 * @param id - Entry id
 * @returns Paths restored and paths left, or null when there is no such entry
 */
export async function restoreFromTrash(
	crewlyHome: string,
	id: string,
): Promise<{ restored: string[]; left: Array<{ path: string; error: string }> } | null> {
	if (!/^[0-9a-z-]{1,40}$/i.test(id)) return null;
	const dir = path.join(trashRoot(crewlyHome), id);
	let entry: TrashEntry;
	try {
		entry = JSON.parse(await fs.promises.readFile(path.join(dir, MANIFEST), 'utf8')) as TrashEntry;
	} catch {
		return null;
	}
	const restored: string[] = [];
	const left: Array<{ path: string; error: string }> = [];
	const remaining: TrashItem[] = [];
	for (const item of entry.items) {
		try {
			const taken = await fs.promises.lstat(item.from).then(() => true, () => false);
			if (taken) throw new Error('something is there again');
			await fs.promises.mkdir(path.dirname(item.from), { recursive: true });
			await fs.promises.rename(path.join(dir, 'items', item.name), item.from);
			restored.push(item.from);
		} catch (error) {
			left.push({ path: item.from, error: error instanceof Error ? error.message : String(error) });
			remaining.push(item);
		}
	}
	if (remaining.length === 0) {
		await fs.promises.rm(dir, { recursive: true, force: true });
	} else {
		const next: TrashEntry = { ...entry, items: remaining, bytes: remaining.reduce((n, i) => n + i.bytes, 0) };
		await fs.promises.writeFile(path.join(dir, MANIFEST), JSON.stringify(next, null, 2));
	}
	return { restored, left };
}

/**
 * Delete trash for good: entries past their day, or all of it.
 *
 * @param crewlyHome - CREWLY_HOME
 * @param opts - `all` empties it (low disk); `now` is the clock
 * @returns Bytes freed and entries removed
 */
export async function purgeTrash(crewlyHome: string, opts: { all?: boolean; now?: number } = {}): Promise<{ bytes: number; entries: number }> {
	const now = opts.now ?? Date.now();
	let bytes = 0;
	let entries = 0;
	for (const entry of await listTrash(crewlyHome)) {
		if (!opts.all && Date.parse(entry.expiresAt) > now) continue;
		try {
			await fs.promises.rm(path.join(trashRoot(crewlyHome), entry.id), { recursive: true, force: true });
			bytes += entry.bytes;
			entries += 1;
		} catch {
			// next pass
		}
	}
	return { bytes, entries };
}
