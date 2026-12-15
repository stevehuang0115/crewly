/**
 * A team's change ledger, read for the nightly retro.
 *
 * A team may change its own SOPs and norms without asking the owner. What
 * keeps that safe is that every change is recorded with the reason for it and
 * what it was meant to improve, the version it replaced is kept, and the
 * retro asks for a verdict a week later: keep it, or take it back.
 *
 * This module only reads. The agent tools write the ledger
 * (`config/skills/_common/team-change.sh`).
 *
 * @module services/team-retro/team-change-ledger
 */

import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { TEAM_CHANGE_CONSTANTS as C } from '../../constants.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a ledger line records. */
export type TeamChangeAction = 'created' | 'updated' | 'retired' | 'kept' | 'reverted';

/** One line of the ledger. */
export interface TeamChange {
	id: string;
	/** ISO time */
	at: string;
	kind: 'sop' | 'norm';
	/** The SOP or norm id */
	target: string;
	/** File, relative to the team's home */
	path: string;
	action: TeamChangeAction;
	by: string;
	reason: string;
	/** What to look at to know the change worked (empty on a verdict) */
	watch: string;
	/** sha256 of the file after this line (empty when the file is gone) */
	afterHash: string;
	/** For a verdict: the change it is about */
	refersTo?: string;
}

/** An SOP or norm file as it is now. */
export interface TeamRuleFile {
	/** Relative to the team's home */
	path: string;
	hash: string;
	modifiedAt: number;
}

/** A change with no verdict yet. */
export interface OpenChange {
	change: TeamChange;
	ageDays: number;
	/** True when it is old enough for a verdict */
	due: boolean;
}

/** What the digest says about the team's own changes. */
export interface TeamChangesInput {
	open: OpenChange[];
	/** Files that differ from their last record, or have none and changed lately */
	unrecorded: TeamRuleFile[];
	normCount: number;
}

/**
 * Parse the ledger. A line that is not a change is skipped, so one bad line
 * never hides the rest.
 *
 * @param text - The ledger file
 * @returns Changes in file order
 */
export function parseLedger(text: string): TeamChange[] {
	const out: TeamChange[] = [];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		try {
			const v = JSON.parse(line) as Partial<TeamChange>;
			if (typeof v.id !== 'string' || typeof v.at !== 'string' || typeof v.path !== 'string' || typeof v.action !== 'string') continue;
			if (!Number.isFinite(Date.parse(v.at))) continue;
			out.push({
				id: v.id,
				at: v.at,
				kind: v.kind === 'norm' ? 'norm' : 'sop',
				target: String(v.target ?? ''),
				path: v.path,
				action: v.action as TeamChangeAction,
				by: String(v.by ?? ''),
				reason: String(v.reason ?? ''),
				watch: String(v.watch ?? ''),
				afterHash: String(v.afterHash ?? ''),
				...(typeof v.refersTo === 'string' ? { refersTo: v.refersTo } : {}),
			});
		} catch {
			// not JSON: skip
		}
	}
	return out;
}

/**
 * Changes that still need a verdict: made by a tool, and neither kept nor
 * reverted since.
 *
 * @param changes - The ledger
 * @param nowMs - Now
 * @returns Oldest first
 */
export function openChanges(changes: readonly TeamChange[], nowMs: number): OpenChange[] {
	const settled = new Set(changes.filter((c) => (c.action === 'kept' || c.action === 'reverted') && c.refersTo).map((c) => c.refersTo));
	return changes
		.filter((c) => (c.action === 'created' || c.action === 'updated' || c.action === 'retired') && !settled.has(c.id))
		.map((change) => {
			const ageDays = Math.max(0, Math.floor((nowMs - Date.parse(change.at)) / DAY_MS));
			return { change, ageDays, due: ageDays >= C.VERDICT_AFTER_DAYS };
		})
		.sort((a, b) => Date.parse(a.change.at) - Date.parse(b.change.at));
}

/**
 * Files changed without a record: the owner editing in the dashboard, or an
 * agent writing the file directly instead of using the tool.
 *
 * @param files - The team's SOP and norm files now
 * @param changes - The ledger
 * @param nowMs - Now
 * @returns Files to look at, newest change first
 */
export function unrecordedFiles(files: readonly TeamRuleFile[], changes: readonly TeamChange[], nowMs: number): TeamRuleFile[] {
	const last = new Map<string, string>();
	for (const c of changes) last.set(c.path, c.afterHash);
	const since = nowMs - C.UNRECORDED_WINDOW_DAYS * DAY_MS;
	return files
		.filter((f) => (last.has(f.path) ? last.get(f.path) !== f.hash : f.modifiedAt >= since))
		.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

/**
 * The Markdown files under a folder of the team's home, with their hashes.
 *
 * @param teamHome - The team's home
 * @param sub - `sops` or `norms`
 * @returns Files (empty when the folder is missing)
 */
export async function listRuleFiles(teamHome: string, sub: string): Promise<TeamRuleFile[]> {
	const out: TeamRuleFile[] = [];
	const walk = async (rel: string, depth: number): Promise<void> => {
		const entries = await fs.readdir(path.join(teamHome, rel), { withFileTypes: true }).catch(() => []);
		for (const e of entries) {
			const child = path.join(rel, e.name);
			if (e.isDirectory() && depth < 3) await walk(child, depth + 1);
			else if (e.isFile() && e.name.endsWith('.md')) {
				const full = path.join(teamHome, child);
				const [buf, st] = await Promise.all([fs.readFile(full).catch(() => null), fs.stat(full).catch(() => null)]);
				if (buf && st) out.push({ path: child.split(path.sep).join('/'), hash: createHash('sha256').update(buf).digest('hex'), modifiedAt: st.mtimeMs });
			}
		}
	};
	await walk(sub, 0);
	return out;
}

/**
 * Read what the retro needs about a team's own changes.
 *
 * @param teamHome - The team's home
 * @param nowMs - Now
 * @returns Open changes, unrecorded files, and the norm count
 */
export async function readTeamChanges(teamHome: string, nowMs: number): Promise<TeamChangesInput> {
	const text = await fs.readFile(path.join(teamHome, C.DIR, C.LEDGER_FILE), 'utf8').catch(() => '');
	const changes = parseLedger(text);
	const [sops, norms] = await Promise.all([listRuleFiles(teamHome, 'sops'), listRuleFiles(teamHome, 'norms')]);
	return { open: openChanges(changes, nowMs), unrecorded: unrecordedFiles([...sops, ...norms], changes, nowMs), normCount: norms.length };
}

/**
 * The digest section about the team's own changes.
 *
 * @param input - Open changes, unrecorded files, norm count
 * @param maxRows - Most rows per list
 * @param dateOf - Formats a time as a local date
 * @returns Markdown lines
 */
export function teamChangeLines(input: TeamChangesInput, maxRows: number, dateOf: (ms: number) => string): string[] {
	const lines: string[] = ['## Changes your team made to its SOPs and norms, with no verdict yet', ''];
	if (input.open.length) {
		const due = input.open.filter((o) => o.due).length;
		lines.push(`${input.open.length} change(s), ${due} due for a verdict (${C.VERDICT_AFTER_DAYS} days or older). For each one due: check its "watch", then keep it or revert it.`, '');
		for (const { change: c, ageDays, due: isDue } of input.open.slice(0, maxRows)) {
			lines.push(`- ${isDue ? 'DUE ' : ''}${c.id}: ${c.action} ${c.kind} "${c.target}" on ${dateOf(Date.parse(c.at))} (${ageDays} day(s) ago, by ${c.by || 'unknown'})`);
			lines.push(`  - Why: ${c.reason || 'not given'}`);
			lines.push(`  - Watch: ${c.watch || 'not given'}`);
		}
		if (input.open.length > maxRows) lines.push(`- and ${input.open.length - maxRows} more: team-changes with action list`);
	} else {
		lines.push('None.');
	}
	lines.push('', `## SOPs and norms changed without a record in the last ${C.UNRECORDED_WINDOW_DAYS} days`, '');
	if (input.unrecorded.length) {
		lines.push('Changed by the owner in the dashboard, or written directly instead of with update-sop / update-team-norm. Read each; if a member did it, save it again with the tool so it has a reason and can be reverted.', '');
		lines.push(...input.unrecorded.slice(0, maxRows).map((f) => `- ${f.path} (changed ${dateOf(f.modifiedAt)})`));
	} else {
		lines.push('None.');
	}
	lines.push('', `## Norms: ${input.normCount} of ${C.NORM_LIMIT}`, '');
	lines.push(input.normCount >= C.NORM_LIMIT
		? 'At the limit: a new norm is refused until one is merged into another or retired (team-changes with action retire).'
		: input.normCount >= C.NORM_LIMIT * 0.7
			? 'Getting long. Prefer extending or merging a norm to adding one.'
			: 'Fine.');
	return [...lines, ''];
}
