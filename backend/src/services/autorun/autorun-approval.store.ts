/**
 * What the owner has said about auto-run commands: which were allowed, which
 * were refused, and which cards are still open. Kept in the Crewly home, never
 * in the project it is about.
 *
 * specs/2026-12-16-autorun-precheck.md
 *
 * @module services/autorun/autorun-approval.store
 */

import * as fs from 'fs';
import * as path from 'path';
import { AUTORUN_CONSTANTS as C } from '../../constants.js';
import { atomicWriteFileSync } from '../../utils/file-io.utils.js';

/** One answer of the owner about one command. */
export interface AutorunAnswer {
	kind: string;
	command: string;
	decisionId: string;
	at: string;
}

/** A card that has not been answered yet. */
export interface AutorunPending {
	/** Empty while the card is not posted yet */
	decisionId: string;
	/** Directory the held agents start in */
	projectPath?: string;
	/** Unreadable files on the card, by problem hash */
	problems?: string[];
	/** Commands shown on the card */
	items: Array<{ hash: string; kind: string; command: string }>;
	/** Agents waiting on it */
	sessions: string[];
}

/** The file on disk. */
export interface AutorunState {
	version: number;
	/** By content hash */
	approved: Record<string, AutorunAnswer>;
	/** By content hash */
	declined: Record<string, AutorunAnswer>;
	/** By card key */
	pending: Record<string, AutorunPending>;
}

/** A state with nothing in it. */
function emptyState(): AutorunState {
	return { version: C.APPROVALS_VERSION, approved: {}, declined: {}, pending: {} };
}

/** Reads and writes the approvals file. */
export class AutorunApprovalStore {
	/** @param file - Absolute path of the approvals file */
	constructor(private readonly file: string) {}

	/**
	 * @param crewlyHome - Crewly home directory
	 * @returns The store of that home
	 */
	static inHome(crewlyHome: string): AutorunApprovalStore {
		return new AutorunApprovalStore(path.join(crewlyHome, C.APPROVALS_FILE));
	}

	/**
	 * Read the file. Missing, unreadable or of another shape means nothing is
	 * approved.
	 *
	 * @returns The state
	 */
	read(): AutorunState {
		try {
			const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<AutorunState>;
			if (raw?.version !== C.APPROVALS_VERSION) return emptyState();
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
	update(change: (state: AutorunState) => void): void {
		const state = this.read();
		change(state);
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		atomicWriteFileSync(this.file, JSON.stringify(state, null, 2), { mode: 0o600 });
	}
}
