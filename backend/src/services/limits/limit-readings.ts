/**
 * The vendors' own figures for how much of a subscription's limits is used.
 *
 * Two sources, both files the runtimes themselves produce on this machine:
 *
 * - **Claude Code**: Crewly's status line script
 *   (`config/hooks/limits/claude-statusline.cjs`) writes one file per agent
 *   session with the two windows Claude Code reports to a status line.
 * - **Codex**: each session record (`rollout-*.jsonl`) carries a
 *   `rate_limits` object on its `token_count` events: `primary` and
 *   `secondary`, each with `used_percent`, `window_minutes` and `resets_at`.
 *
 * A window whose reset time has passed is left out: the figure was true for
 * the window before, and nothing has been measured in the new one.
 *
 * Nothing here calls a vendor, and nothing reads a credential.
 *
 * @module services/limits/limit-readings
 */

import { promises as fs } from 'fs';
import path from 'path';
import { LIMITS_CONSTANTS } from '../../constants.js';
import type { LimitMeter, LimitReading } from './limits.types.js';

/** A reading as the status line script writes it. */
interface ClaudeReadingFile {
	at?: unknown;
	configDir?: unknown;
	fiveHour?: { usedPercent?: unknown; resetsAt?: unknown };
	sevenDay?: { usedPercent?: unknown; resetsAt?: unknown };
}

/**
 * One window as a meter, or null when it is malformed or already reset.
 *
 * @param id - Which window
 * @param usedPercent - 0-100
 * @param resetsAtSec - Unix seconds
 * @param nowMs - Now (ms)
 * @returns The meter
 */
export function meterOf(id: LimitMeter['id'], usedPercent: unknown, resetsAtSec: unknown, nowMs: number): LimitMeter | null {
	const used = Number(usedPercent);
	const resets = Number(resetsAtSec);
	if (!Number.isFinite(used) || used < 0 || used > 100) return null;
	if (!Number.isFinite(resets) || resets <= 0 || resets * 1000 <= nowMs) return null;
	return { id, usedPercent: Math.round(used), resetsAt: new Date(resets * 1000).toISOString() };
}

/**
 * Which Claude Code login a config dir is: the account's name when the dir
 * sits under Crewly's accounts root, '' for anything else (the default login).
 *
 * @param configDir - `CLAUDE_CONFIG_DIR` of the session ('' when unset)
 * @param accountsRoot - `<CREWLY_HOME>/claude-accounts`
 * @returns Account name, or ''
 */
export function claudeAccountOfConfigDir(configDir: string, accountsRoot: string): string {
	if (!configDir) return '';
	const rel = path.relative(accountsRoot, configDir);
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
	return rel.split(path.sep)[0] ?? '';
}

/**
 * The latest Claude Code reading per login.
 *
 * @param dir - Where the status line script writes (`<CREWLY_HOME>/runtime/limits/claude`)
 * @param accountsRoot - `<CREWLY_HOME>/claude-accounts`
 * @param nowMs - Now (ms)
 * @returns Reading by account name ('' = the default login)
 */
export async function readClaudeReadings(dir: string, accountsRoot: string, nowMs: number = Date.now()): Promise<Map<string, LimitReading>> {
	const out = new Map<string, LimitReading>();
	let names: string[];
	try {
		names = (await fs.readdir(dir)).filter((n) => n.endsWith('.json'));
	} catch {
		return out;
	}
	for (const name of names) {
		let doc: ClaudeReadingFile;
		try {
			doc = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as ClaudeReadingFile;
		} catch {
			continue;
		}
		const atMs = Number(doc.at) * 1000;
		if (!Number.isFinite(atMs) || atMs <= 0 || nowMs - atMs > LIMITS_CONSTANTS.READING_MAX_AGE_MS) continue;
		const account = claudeAccountOfConfigDir(typeof doc.configDir === 'string' ? doc.configDir : '', accountsRoot);
		const prev = out.get(account);
		if (prev && Date.parse(prev.at) >= atMs) continue;
		const meters = [
			meterOf('five_hour', doc.fiveHour?.usedPercent, doc.fiveHour?.resetsAt, nowMs),
			meterOf('seven_day', doc.sevenDay?.usedPercent, doc.sevenDay?.resetsAt, nowMs),
		].filter((m): m is LimitMeter => m !== null);
		out.set(account, { at: new Date(atMs).toISOString(), meters });
	}
	return out;
}

/** The latest figures of one Codex session record. */
export interface CodexReading extends LimitReading {
	/** Plan as Codex names it (`plus`, `pro`), when it says */
	plan?: string;
}

/**
 * The latest `rate_limits` in the text of a Codex session record.
 *
 * @param text - The record's text, or its end (a first partial line is skipped)
 * @param nowMs - Now (ms)
 * @returns The reading, or null when the text has none
 */
export function codexReadingOfText(text: string, nowMs: number): CodexReading | null {
	const lines = text.split('\n');
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (!line.includes('"rate_limits"')) continue;
		let doc: { timestamp?: unknown; payload?: { rate_limits?: unknown; info?: { rate_limits?: unknown } } };
		try {
			doc = JSON.parse(line) as typeof doc;
		} catch {
			continue; // a line cut by the tail read
		}
		const limits = (doc.payload?.rate_limits ?? doc.payload?.info?.rate_limits) as
			| { primary?: Record<string, unknown>; secondary?: Record<string, unknown>; plan_type?: unknown }
			| undefined;
		const atMs = typeof doc.timestamp === 'string' ? Date.parse(doc.timestamp) : NaN;
		if (!limits || typeof limits !== 'object' || !Number.isFinite(atMs)) continue;
		const meters: LimitMeter[] = [];
		for (const w of [limits.primary, limits.secondary]) {
			const id = w ? LIMITS_CONSTANTS.WINDOW_BY_MINUTES[Number(w['window_minutes'])] : undefined;
			const meter = id && w ? meterOf(id, w['used_percent'], w['resets_at'], nowMs) : null;
			if (meter && !meters.some((m) => m.id === meter.id)) meters.push(meter);
		}
		return {
			at: new Date(atMs).toISOString(),
			meters,
			...(typeof limits.plan_type === 'string' && /^[a-z_]{1,24}$/.test(limits.plan_type) ? { plan: limits.plan_type } : {}),
		};
	}
	return null;
}

/**
 * The latest figures of a Codex session record, read from its end.
 *
 * @param file - The `rollout-*.jsonl` file
 * @param nowMs - Now (ms)
 * @returns The reading, or null (no file, too old, or no figures near the end)
 */
export async function readCodexReading(file: string, nowMs: number = Date.now()): Promise<CodexReading | null> {
	try {
		const stat = await fs.stat(file);
		if (nowMs - stat.mtimeMs > LIMITS_CONSTANTS.READING_MAX_AGE_MS) return null;
		const size = Math.min(stat.size, LIMITS_CONSTANTS.CODEX_TAIL_BYTES);
		const handle = await fs.open(file, 'r');
		try {
			const buf = Buffer.alloc(size);
			await handle.read(buf, 0, size, stat.size - size);
			const reading = codexReadingOfText(buf.toString('utf8'), nowMs);
			return reading && nowMs - Date.parse(reading.at) <= LIMITS_CONSTANTS.READING_MAX_AGE_MS ? reading : null;
		} finally {
			await handle.close();
		}
	} catch {
		return null;
	}
}
