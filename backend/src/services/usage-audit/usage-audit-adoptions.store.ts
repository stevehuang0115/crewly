/**
 * Which usage-audit proposals a team lead adopted, per team, on this
 * machine: `<CREWLY_HOME>/teams/<teamId>/usage-audit-adoptions.json`
 * (mode 0600 — it names members and their waste).
 *
 * Each adoption keeps the measure the proposal targets and its daily value
 * over the audit window it was adopted from (the baseline). Every later
 * audit compares the current daily value with it (`followUps`), so a norm
 * that made things worse is noticed and reverted.
 *
 * @module services/usage-audit/usage-audit-adoptions.store
 */

import { promises as fs } from 'fs';
import * as path from 'path';
import { USAGE_AUDIT_CONSTANTS as C } from '../../constants.js';
import { atomicWriteJson, safeReadJson } from '../../utils/file-io.utils.js';

/** One adopted proposal. */
export interface UsageAuditAdoption {
	/** The proposal's id in the report it was adopted from */
	proposalId: string;
	/** The team norm it was written under (`update-team-norm --normId`) */
	normId?: string;
	/** The finding it came from */
	findingId: string;
	/** Key of the measure in `report.measures` */
	measureKey: string;
	/** What is measured, in words */
	metric: string;
	/** Daily tokens of the measure over the baseline window */
	baselineDailyTokens: number;
	/** The audit window the baseline was taken from */
	baselineWindow: { since: string; until: string; days: number };
	/** When it was adopted (ISO) */
	adoptedAt: string;
	/** Who recorded it (session, `owner` or `orchestrator`) */
	adoptedBy: string;
}

/** The file's shape. */
interface AdoptionFile {
	version: 1;
	adoptions: UsageAuditAdoption[];
}

const EMPTY: AdoptionFile = { version: 1, adoptions: [] };

/**
 * Reads and writes the per-team adoption files.
 */
export class UsageAuditAdoptionStore {
	/** Serialises writes per file (read → change → write) */
	private readonly chains = new Map<string, Promise<unknown>>();

	/**
	 * @param crewlyHome - CREWLY_HOME
	 */
	constructor(private readonly crewlyHome: string) {}

	/**
	 * Path of a team's adoption file.
	 *
	 * @param teamId - Team id
	 * @returns Absolute path
	 * @throws Error when the id could leave the teams directory
	 */
	pathFor(teamId: string): string {
		if (!teamId || teamId.includes('/') || teamId.includes('\\') || teamId === '.' || teamId === '..') {
			throw new Error(`Invalid team id "${teamId}"`);
		}
		return path.join(this.crewlyHome, C.TEAMS_DIR, teamId, C.ADOPTIONS_FILE);
	}

	/**
	 * A team's adoptions, oldest first.
	 *
	 * @param teamId - Team id
	 * @returns Adoptions (empty when none)
	 */
	async list(teamId: string): Promise<UsageAuditAdoption[]> {
		const file = await safeReadJson<AdoptionFile>(this.pathFor(teamId), EMPTY);
		return Array.isArray(file?.adoptions) ? file.adoptions : [];
	}

	/**
	 * Record adoptions. One already recorded for the same proposal id is kept
	 * as it was (its baseline must not move) and reported back unchanged.
	 *
	 * @param teamId - Team id
	 * @param entries - New adoptions
	 * @returns Which were added and which were already there
	 */
	async add(teamId: string, entries: UsageAuditAdoption[]): Promise<{ added: UsageAuditAdoption[]; existing: UsageAuditAdoption[] }> {
		return this.modify(teamId, (current) => {
			const added: UsageAuditAdoption[] = [];
			const existing: UsageAuditAdoption[] = [];
			for (const e of entries) {
				const old = current.find((a) => a.proposalId === e.proposalId);
				if (old) existing.push(old);
				else {
					current.push(e);
					added.push(e);
				}
			}
			return { next: current.slice(-C.MAX_ADOPTIONS), result: { added, existing } };
		});
	}

	/**
	 * Forget adoptions (the lead reverted the norm): by proposal id, or every
	 * adoption under a norm id.
	 *
	 * @param teamId - Team id
	 * @param ref - Proposal id or norm id
	 * @returns The removed adoptions
	 */
	async remove(teamId: string, ref: string): Promise<UsageAuditAdoption[]> {
		return this.modify(teamId, (current) => {
			const gone = current.filter((a) => a.proposalId === ref || a.normId === ref);
			return { next: current.filter((a) => !gone.includes(a)), result: gone };
		});
	}

	/**
	 * Read, change and write a team's file, one change at a time.
	 *
	 * @param teamId - Team id
	 * @param change - Returns the new list and the result
	 * @returns The result
	 */
	private async modify<R>(teamId: string, change: (current: UsageAuditAdoption[]) => { next: UsageAuditAdoption[]; result: R }): Promise<R> {
		const file = this.pathFor(teamId);
		const prev = this.chains.get(file) ?? Promise.resolve();
		const run = prev.catch(() => undefined).then(async () => {
			const { next, result } = change([...(await this.list(teamId))]);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await atomicWriteJson<AdoptionFile>(file, { version: 1, adoptions: next }, { mode: C.ADOPTIONS_FILE_MODE });
			return result;
		});
		this.chains.set(file, run);
		return run;
	}
}
