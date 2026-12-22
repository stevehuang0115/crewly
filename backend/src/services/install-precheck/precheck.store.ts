/**
 * What the owner has answered about third-party content, by the checksum of
 * the content: an answer stands for exactly the files that were shown.
 *
 * @module services/install-precheck/precheck.store
 */

import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteFileSync } from '../../utils/file-io.utils.js';
import type { PrecheckVerdict } from './precheck.rules.js';

/** File under the Crewly home. */
export const PRECHECK_FILE = 'install-precheck.json';
const VERSION = 1;

/** An answer the owner gave about one content. */
export interface PrecheckAnswer {
	/** What it was (skill id) */
	id: string;
	name: string;
	source: string;
	verdict: PrecheckVerdict;
	/** Card it was answered on, or `owner` when the owner confirmed directly */
	decisionId: string;
	at: string;
}

/** Content waiting for the owner. */
export interface PrecheckPending {
	/** Installer that finishes the install (`github`) */
	kind: string;
	id: string;
	name: string;
	source: string;
	verdict: PrecheckVerdict;
	reasons: string[];
	/** Card id ('' until one could be posted) */
	decisionId: string;
	/** Folder holding the checked files */
	dir: string;
	/** What the installer needs to finish (its own shape) */
	install: Record<string, unknown>;
	/** Agents told when the owner answers */
	sessions: string[];
	createdAt: string;
}

/** The file on disk. */
export interface PrecheckState {
	version: number;
	/** By content checksum */
	approved: Record<string, PrecheckAnswer>;
	/** By content checksum */
	declined: Record<string, PrecheckAnswer>;
	/** By content checksum */
	pending: Record<string, PrecheckPending>;
}

/** A state with nothing in it. */
function emptyState(): PrecheckState {
	return { version: VERSION, approved: {}, declined: {}, pending: {} };
}

/** Reads and writes the answers file. */
export class PrecheckStore {
	/** @param file - Absolute path of the file */
	constructor(private readonly file: string) {}

	/**
	 * @param crewlyHome - Crewly home directory
	 * @returns The store of that home
	 */
	static inHome(crewlyHome: string): PrecheckStore {
		return new PrecheckStore(path.join(crewlyHome, PRECHECK_FILE));
	}

	/**
	 * Read the file. Missing, unreadable or of another shape means nothing was
	 * answered.
	 *
	 * @returns The state
	 */
	read(): PrecheckState {
		try {
			const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<PrecheckState>;
			if (raw?.version !== VERSION) return emptyState();
			return { ...emptyState(), ...raw };
		} catch {
			return emptyState();
		}
	}

	/**
	 * Change the file. Synchronous, so two changes cannot interleave.
	 *
	 * @param change - Mutates the state
	 * @throws When the file cannot be written
	 */
	update(change: (state: PrecheckState) => void): void {
		const state = this.read();
		change(state);
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		atomicWriteFileSync(this.file, JSON.stringify(state, null, 2), { mode: 0o600 });
	}
}
