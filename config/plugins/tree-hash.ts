/**
 * treeHash: a content hash of a folder that is identical for a repo checkout
 * and an installed copy of it (specs/2026-12-19-crewly-plugin.md, 4.6).
 *
 * The hash is SHA-256 over lines `<relative path>\0<sha256 of file>\n`, with
 * files sorted bytewise by their `/`-separated path. Directories, timestamps
 * and file modes are not part of it. The ignore list is fixed in code
 * (CREWLY_PLUGIN_CONSTANTS) because an installed folder has no repo .gitignore.
 *
 * Lives under config/ so the registry generator, the backend installer and the
 * CLI all import the same function.
 *
 * @module config/plugins/tree-hash
 */

import { createHash } from 'crypto';
import { lstatSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { CREWLY_PLUGIN_CONSTANTS } from '../constants.js';

/** Result of hashing a folder: the checksum and what was examined. */
export interface TreeHashResult {
	/** `sha256:<hex>` over the file list. */
	checksum: string;
	/** Relative paths that were hashed, sorted. */
	files: string[];
	/** Total size in bytes of the hashed files. */
	sizeBytes: number;
}

/**
 * Tells whether a directory entry is left out of the hash.
 *
 * @param name - File or directory name (not a path)
 * @returns true when the entry is on the fixed ignore list
 */
export function isTreeHashExcluded(name: string): boolean {
	if ((CREWLY_PLUGIN_CONSTANTS.TREE_HASH_EXCLUDED_NAMES as readonly string[]).includes(name)) {
		return true;
	}
	return CREWLY_PLUGIN_CONSTANTS.TREE_HASH_EXCLUDED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/**
 * Lists every hashed file under a folder as `/`-separated relative paths,
 * sorted bytewise. Symlinks are refused so a link cannot pull in outside data.
 *
 * @param root - Absolute folder path
 * @returns Sorted relative file paths
 * @throws Error if the folder holds a symlink
 */
export function listTreeFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string, prefix: string): void => {
		for (const entry of readdirSync(dir)) {
			if (isTreeHashExcluded(entry)) continue;
			const abs = path.join(dir, entry);
			const rel = prefix ? `${prefix}/${entry}` : entry;
			const stat = lstatSync(abs);
			if (stat.isSymbolicLink()) {
				throw new Error(`treeHash refuses symlinks: ${rel}`);
			}
			if (stat.isDirectory()) {
				walk(abs, rel);
			} else if (stat.isFile()) {
				out.push(rel);
			}
		}
	};
	walk(root, '');
	return out.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/**
 * Computes the treeHash of files already held in memory (for example files
 * fetched from the CDN), with the same result `treeHash` gives for a folder
 * holding those files. Entries on the fixed ignore list are skipped.
 *
 * @param entries - Map of `/`-separated relative path to file content
 * @returns The checksum, the files it covers and their total size
 * @throws Error if no entry is hashable (an empty hash proves nothing)
 */
export function treeHashFromEntries(entries: ReadonlyMap<string, Buffer>): TreeHashResult {
	const files = [...entries.keys()]
		.filter((rel) => !rel.split('/').some((part) => isTreeHashExcluded(part)))
		.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
	if (files.length === 0) {
		throw new Error('treeHash found no files');
	}
	const hash = createHash('sha256');
	let sizeBytes = 0;
	for (const rel of files) {
		const data = entries.get(rel) as Buffer;
		sizeBytes += data.length;
		const fileHash = createHash('sha256').update(data).digest('hex');
		hash.update(`${rel}\0${fileHash}\n`);
	}
	return {
		checksum: `${CREWLY_PLUGIN_CONSTANTS.CHECKSUM_PREFIX}${hash.digest('hex')}`,
		files,
		sizeBytes,
	};
}

/**
 * Computes the treeHash of a folder.
 *
 * @param root - Absolute folder path
 * @returns The checksum, the files it covers and their total size
 * @throws Error if the folder holds no hashable file (an empty hash proves nothing)
 *   or holds a symlink
 *
 * @example
 * ```typescript
 * const { checksum, files } = treeHash('/repo/config/plugins/video-studio');
 * ```
 */
export function treeHash(root: string): TreeHashResult {
	const files = listTreeFiles(root);
	if (files.length === 0) {
		throw new Error(`treeHash found no files under ${root}`);
	}
	const entries = new Map<string, Buffer>();
	for (const rel of files) {
		entries.set(rel, readFileSync(path.join(root, ...rel.split('/'))));
	}
	return treeHashFromEntries(entries);
}
