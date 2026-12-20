/**
 * Ranking of agent tool time from `tool.call` trace events (names and
 * numbers only; see tool-timing.service.ts).
 *
 * @module services/trace/tool-ranking
 */

import { TOOL_TIMING_CONSTANTS as T } from '../../constants.js';
import type { TraceEvent } from './trace.types.js';

/** One row: a tool, or a tool running one skill (`Bash · send-message`). */
export interface ToolRankRow {
	tool: string;
	skill?: string;
	calls: number;
	totalMs: number;
	medianMs: number;
	failures: number;
	/** Calls that repeated a failed identical call */
	retries: number;
}

/** One agent's line for the window. */
export interface AgentToolLine {
	session: string;
	calls: number;
	totalMs: number;
	/** The row with the most time */
	top: { tool: string; skill?: string; totalMs: number };
}

/** The ranking answer. */
export interface ToolRanking {
	rows: ToolRankRow[];
	agents: AgentToolLine[];
	totalCalls: number;
	totalMs: number;
	/** Runtimes whose tool calls are not recorded */
	notCovered: string[];
	/** Runtimes whose tool calls are recorded */
	covered: string[];
}

interface Call {
	session: string;
	tool: string;
	skill?: string;
	ms: number;
	failed: boolean;
	retry: boolean;
}

/** Median of a list (the lower middle for an even count: stable and integer). */
function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor((sorted.length - 1) / 2)];
}

/**
 * Rank tools by total time.
 *
 * @param events - Trace events (anything but `tool.call` is ignored)
 * @param options - `since` / `until` (ms, inclusive/exclusive on the event time), `session` filter, `limit` rows
 * @returns Rows by total time (ties by calls), a line per agent, totals, and the coverage lists
 */
export function rankTools(events: TraceEvent[], options: { since?: number; until?: number; session?: string; limit?: number } = {}): ToolRanking {
	const calls: Call[] = [];
	for (const e of events) {
		if (e.type !== 'tool.call') continue;
		const t = Date.parse(e.ts);
		if (options.since !== undefined && t < options.since) continue;
		if (options.until !== undefined && t >= options.until) continue;
		const session = e.refs.session ?? e.actor.session;
		const d = e.data;
		if (!session || !d || typeof d.tool !== 'string' || typeof d.ms !== 'number') continue;
		if (options.session && session !== options.session) continue;
		calls.push({ session, tool: d.tool, ...(typeof d.skill === 'string' ? { skill: d.skill } : {}), ms: d.ms, failed: d.failed === true, retry: d.retry === true });
	}
	const group = <K extends string>(keyOf: (c: Call) => K): Map<K, Call[]> => {
		const m = new Map<K, Call[]>();
		for (const c of calls) {
			const k = keyOf(c);
			const list = m.get(k);
			if (list) list.push(c);
			else m.set(k, [c]);
		}
		return m;
	};
	const row = (list: Call[]): ToolRankRow => ({
		tool: list[0].tool,
		...(list[0].skill ? { skill: list[0].skill } : {}),
		calls: list.length,
		totalMs: list.reduce((a, c) => a + c.ms, 0),
		medianMs: median(list.map((c) => c.ms)),
		failures: list.filter((c) => c.failed).length,
		retries: list.filter((c) => c.retry).length,
	});
	const byTotal = (a: ToolRankRow, b: ToolRankRow): number => b.totalMs - a.totalMs || b.calls - a.calls || a.tool.localeCompare(b.tool) || (a.skill ?? '').localeCompare(b.skill ?? '');
	const rows = [...group((c) => `${c.tool}\0${c.skill ?? ''}`).values()].map(row).sort(byTotal);
	const agents: AgentToolLine[] = [...group((c) => c.session).entries()]
		.map(([session, list]) => {
			const perTool = new Map<string, Call[]>();
			for (const c of list) perTool.set(`${c.tool}\0${c.skill ?? ''}`, [...(perTool.get(`${c.tool}\0${c.skill ?? ''}`) ?? []), c]);
			const best = [...perTool.values()].map(row).sort(byTotal)[0];
			return { session, calls: list.length, totalMs: list.reduce((a, c) => a + c.ms, 0), top: { tool: best.tool, ...(best.skill ? { skill: best.skill } : {}), totalMs: best.totalMs } };
		})
		.sort((a, b) => b.totalMs - a.totalMs || a.session.localeCompare(b.session));
	return {
		rows: rows.slice(0, options.limit ?? rows.length),
		agents,
		totalCalls: calls.length,
		totalMs: calls.reduce((a, c) => a + c.ms, 0),
		covered: [...T.COVERED_RUNTIMES],
		notCovered: [...T.NOT_COVERED_RUNTIMES],
	};
}
