/**
 * A holding folder: downloaded content that waits for the owner.
 *
 * Sealing it takes the executable bit off every file (nothing here runs
 * before the owner answers), drops links, and gives the checksum every answer
 * is stored under. Opening it computes the checksum again, so what is
 * installed is what was checked, and puts the executable bits back.
 *
 * @module services/install-precheck/held-folder
 */

import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

/** One file of a sealed folder. */
export interface HeldFile {
	/** Path inside the folder, with `/` */
	rel: string;
	/** It was executable when it arrived */
	executable: boolean;
}

/** A sealed folder. */
export interface SealedFolder {
	/** sha256 over every file's path, length and content, in path order */
	checksum: string;
	files: HeldFile[];
	/** Links that were removed */
	leftOut: string[];
}

/** How deep a folder is read; deeper content fails the seal instead of going unchecked. */
const MAX_DEPTH = 12;

/**
 * List the files of a folder, in path order.
 *
 * @param dir - Folder
 * @returns Files, and the links found
 * @throws When the folder is unreadable or nested too deep
 */
async function walk(dir: string): Promise<{ files: string[]; links: string[] }> {
	const files: string[] = [];
	const links: string[] = [];
	const visit = async (rel: string, depth: number): Promise<void> => {
		if (depth > MAX_DEPTH) throw new Error(`the folder is nested deeper than ${MAX_DEPTH} levels (${rel})`);
		for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
			const child = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory()) await visit(child, depth + 1);
			else if (e.isFile()) files.push(child);
			else links.push(child);
		}
	};
	await visit('', 0);
	return { files: files.sort(), links: links.sort() };
}

/**
 * The checksum of a list of files in a folder.
 *
 * @param dir - Folder
 * @param rels - File paths, in order
 * @returns sha256 hex
 */
async function hashFiles(dir: string, rels: readonly string[]): Promise<string> {
	const hash = createHash('sha256');
	for (const rel of rels) {
		const content = await fs.readFile(path.join(dir, rel));
		hash.update(`${rel}\0${content.length}\0`).update(content);
	}
	return hash.digest('hex');
}

/**
 * Seal a just-downloaded folder.
 *
 * @param dir - Folder
 * @returns Its checksum, files and removed links
 * @throws When the folder is unreadable, empty, or nested too deep
 */
export async function sealHeldFolder(dir: string): Promise<SealedFolder> {
	const { files, links } = await walk(dir);
	for (const link of links) await fs.rm(path.join(dir, link), { force: true });
	if (!files.length) throw new Error('the download holds no files');
	const held: HeldFile[] = [];
	for (const rel of files) {
		const full = path.join(dir, rel);
		const mode = (await fs.stat(full)).mode;
		held.push({ rel, executable: (mode & 0o111) !== 0 });
		await fs.chmod(full, 0o644);
	}
	return { checksum: await hashFiles(dir, files), files: held, leftOut: links };
}

/**
 * Open a sealed folder for installing: verify it, then restore the
 * executable bits.
 *
 * @param dir - Folder
 * @param files - The files it was sealed with
 * @param checksum - The checksum it was sealed with
 * @throws When a file is gone, was added, or the content changed
 */
export async function openHeldFolder(dir: string, files: readonly HeldFile[], checksum: string): Promise<void> {
	let now: { files: string[]; links: string[] };
	try {
		now = await walk(dir);
	} catch {
		throw new Error('the checked files are gone; ask for the install again');
	}
	const expected = files.map((f) => f.rel).sort();
	const same = now.links.length === 0 && now.files.length === expected.length && now.files.every((f, i) => f === expected[i]);
	if (!same || (await hashFiles(dir, expected)) !== checksum) {
		throw new Error('the held files no longer match what was checked; not installing. Ask for the install again');
	}
	for (const f of files) if (f.executable) await fs.chmod(path.join(dir, f.rel), 0o755);
}
