/**
 * Usage breakdown for the portal's Limits page (`GET /api/usage/breakdown`):
 * tokens and their cost at API list prices over today / 7 days / this month,
 * grouped by agent, team, login, model or task.
 *
 * Nothing new is tracked here. The figures are folds over what the machine
 * already records:
 * - the token ledger ({@link TokenUsageService}): one event per model turn,
 *   read from each runtime's own records (Claude Code transcripts, Codex
 *   rollouts, Gemini CLI / Antigravity, the in-process agent);
 * - the usage ledger (services/usage-ledger): which ticket or request each
 *   agent's usage belonged to, per hour.
 *
 * Cost is {@link eventCostUsd}, the one cache-aware formula every spend view
 * uses, on the list prices of `monitoring/model-pricing.ts`. It is what the
 * same tokens would cost on the API, not what a subscription was billed. A
 * row is `estimated` when part of it was priced with a rate that is not the
 * model's own (an unlisted model, or a runtime that does not name its model).
 *
 * By task: the usage ledger ties usage to a unit (a ticket, an owner request,
 * a work thread) when the harness knew it. Those units are the rows; the rest
 * of the window's usage is the "no task" row, so the rows sum to the totals.
 * The ledger keeps hours, so a task row can include up to an hour before the
 * window when local midnight is not on a UTC hour.
 *
 * @module services/usage/usage-breakdown.service
 */

import { ORCHESTRATOR_SESSION_NAME, USAGE_BREAKDOWN_CONSTANTS as B, USAGE_CONSTANTS as U } from '../../constants.js';
import { eventCostRateSource, eventCostUsd, eventTokens, type TokenUsageEvent } from '../monitoring/token-usage.service.js';
import { localMidnight } from '../project-tickets/ticket-autopilot-decision.js';
import { runtimeOfEvent, windowDays } from '../spend/spend-ledger.service.js';
import type { UnitRollup } from '../usage-ledger/ledger-rollup.js';
import { modelKeyOf } from './usage-stats.service.js';

/** A window. */
export type BreakdownPeriod = 'today' | '7d' | 'month';
/** A grouping. */
export type BreakdownBy = 'agent' | 'team' | 'login' | 'model' | 'task';

/** Token counts, split the way they are billed. */
export interface BreakdownTokens {
	/** Fresh input (not from the cache) */
	input: number;
	output: number;
	/** Input read from the prompt cache */
	cacheRead: number;
	/** Input written to the prompt cache (0 where the runtime does not tell) */
	cacheWrite: number;
	/** All four together */
	total: number;
}

/** One row of the breakdown. */
export interface BreakdownRow {
	/** Agent session / team id / runtime target / model id / ledger unit id, or a `(…)` key of USAGE_BREAKDOWN_CONSTANTS */
	key: string;
	label: string;
	tokens: BreakdownTokens;
	/** Cost at API list prices (USD) */
	costUsd: number;
	/** Part of the cost was priced with a rate that is not the model's own */
	estimated?: boolean;
	/** One more fact: the agent's team, the model's or login's runtime, the task's ticket id */
	detail?: string;
	/**
	 * by=task: what kind of work the row is (`request`, `conversation`, `ticket`,
	 * `agent_started`, `scheduled`, `coordination`, `follow_up`, `restart`,
	 * `system`, `untracked`). The page groups rows by it.
	 */
	category?: string;
}

/** What `GET /api/usage/breakdown` returns. */
export interface UsageBreakdown {
	period: BreakdownPeriod;
	by: BreakdownBy;
	/** Window start (local midnight), ISO */
	since: string;
	until: string;
	totals: {
		tokens: BreakdownTokens;
		costUsd: number;
		/** Of `costUsd`, the part priced with a rate that is not the model's own */
		estimatedCostUsd: number;
		/** Model turns counted */
		events: number;
	};
	/** Highest cost first */
	rows: BreakdownRow[];
	/** Rows summed into the `(other)` row */
	folded: number;
	/**
	 * by=task: how much of the cost the ledger tied to a task, and the cost of
	 * each category of work (highest first; rows past the cap included).
	 */
	task?: { tasks: number; attributedCostUsd: number; unattributedCostUsd: number; categories: Array<{ key: string; costUsd: number; tokens: number; rows: number }> };
	/** Agents whose runtime reports no token counts and that have none in the window */
	noCounts: Array<{ key: string; label: string; runtime: string }>;
}

/** A team as the breakdown needs it. */
export interface BreakdownTeam {
	id: string;
	name: string;
	members: Array<{ session: string; name: string; runtime?: string }>;
}

/** Collaborators. */
export interface UsageBreakdownDeps {
	/** The token ledger (TokenUsageService) */
	ledger: { forEachEvent(visit: (sessionName: string, event: TokenUsageEvent) => void, since?: Date): void };
	teams: () => Promise<BreakdownTeam[]>;
	/** The usage ledger's units, up to date (asked only for by=task) */
	units: () => Promise<Iterable<UnitRollup>>;
	now?: () => Date;
}

const HOUR_MS = 3_600_000;

/** A row being summed. */
interface Acc {
	key: string;
	label: string;
	detail?: string;
	category?: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costUsd: number;
	estimatedUsd: number;
}

function acc(key: string, label: string, detail?: string): Acc {
	return { key, label, ...(detail ? { detail } : {}), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, estimatedUsd: 0 };
}

/** One usage, split the way it is billed. */
interface Piece {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costUsd: number;
	estimated: boolean;
}

function addPiece(into: Acc, p: Piece, weight = 1): void {
	into.input += p.input * weight;
	into.output += p.output * weight;
	into.cacheRead += p.cacheRead * weight;
	into.cacheWrite += p.cacheWrite * weight;
	into.costUsd += p.costUsd * weight;
	if (p.estimated) into.estimatedUsd += p.costUsd * weight;
}

const roundUsd = (n: number): number => Math.round(n * 10_000) / 10_000;

function tokensOf(a: Pick<Acc, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>): BreakdownTokens {
	const t = { input: Math.round(a.input), output: Math.round(a.output), cacheRead: Math.round(a.cacheRead), cacheWrite: Math.round(a.cacheWrite) };
	return { ...t, total: t.input + t.output + t.cacheRead + t.cacheWrite };
}

function rowOf(a: Acc): BreakdownRow {
	return {
		key: a.key,
		label: a.label,
		tokens: tokensOf(a),
		costUsd: roundUsd(a.costUsd),
		...(a.estimatedUsd > 0 ? { estimated: true } : {}),
		...(a.detail ? { detail: a.detail } : {}),
		...(a.category ? { category: a.category } : {}),
	};
}

/**
 * The first line of a text, cut to the label length.
 *
 * @param text - Task title
 * @returns Short label
 */
export function shortLabel(text: string): string {
	const line = text.split('\n').find((l) => l.trim())?.trim() ?? '';
	return line.length > B.MAX_LABEL_CHARS ? `${line.slice(0, B.MAX_LABEL_CHARS - 1)}…` : line;
}

/**
 * Where a period starts.
 *
 * @param period - `today`, `7d` (7 local days, today included) or `month` (the local calendar month)
 * @param now - Now
 * @returns Local midnight of the period's first day
 */
export function periodStart(period: BreakdownPeriod, now: Date): Date {
	if (period === '7d') return windowDays(now, 7).since;
	if (period === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
	return localMidnight(now);
}

/**
 * Read `period` from a query value.
 *
 * @param raw - Query value
 * @returns The period; the default when absent; null when it is not one
 */
export function parsePeriod(raw: unknown): BreakdownPeriod | null {
	if (raw === undefined || raw === '') return B.DEFAULT_PERIOD as BreakdownPeriod;
	return typeof raw === 'string' && B.PERIODS.includes(raw) ? (raw as BreakdownPeriod) : null;
}

/**
 * Read `by` from a query value.
 *
 * @param raw - Query value
 * @returns The grouping; the default when absent; null when it is not one
 */
export function parseBy(raw: unknown): BreakdownBy | null {
	if (raw === undefined || raw === '') return B.DEFAULT_BY as BreakdownBy;
	return typeof raw === 'string' && B.GROUPINGS.includes(raw) ? (raw as BreakdownBy) : null;
}

/**
 * Token usage and list-price cost, grouped.
 */
export class UsageBreakdownService {
	private readonly now: () => Date;

	/** @param deps - Collaborators */
	constructor(private readonly deps: UsageBreakdownDeps) {
		this.now = deps.now ?? (() => new Date());
	}

	/**
	 * Sum a window.
	 *
	 * @param period - Window
	 * @param by - Grouping
	 * @returns Totals and rows, highest cost first
	 */
	async query(period: BreakdownPeriod, by: BreakdownBy): Promise<UsageBreakdown> {
		const now = this.now();
		const nowMs = now.getTime();
		const since = periodStart(period, now);
		const teams = await this.deps.teams().catch(() => [] as BreakdownTeam[]);

		const teamOf = new Map<string, BreakdownTeam>();
		const nameOf = new Map<string, string>([[ORCHESTRATOR_SESSION_NAME, 'Orc']]);
		for (const t of teams) {
			for (const m of t.members) {
				if (!m.session) continue;
				if (!teamOf.has(m.session)) teamOf.set(m.session, t);
				nameOf.set(m.session, m.name || m.session);
			}
		}

		const totals = acc('', '');
		let events = 0;
		const rows = new Map<string, Acc>();
		const rowFor = (key: string, label: string, detail?: string): Acc => {
			let r = rows.get(key);
			if (!r) {
				r = acc(key, label, detail);
				rows.set(key, r);
			}
			return r;
		};
		const seen = new Set<string>();

		this.deps.ledger.forEachEvent((session, e) => {
			const ms = new Date(e.timestamp).getTime();
			if (!Number.isFinite(ms) || ms > nowMs) return;
			const t = eventTokens(e);
			const costUsd = eventCostUsd(e);
			const model = modelKeyOf(e.model);
			const piece: Piece = {
				input: t.input - t.cachedInput,
				output: t.output,
				cacheRead: t.cachedInput - t.cacheWrite,
				cacheWrite: t.cacheWrite,
				costUsd,
				estimated: model === U.UNKNOWN_MODEL_KEY || eventCostRateSource(model) !== 'exact',
			};
			addPiece(totals, piece);
			events += 1;
			seen.add(session);
			if (by === 'task') return;
			const runtime = runtimeOfEvent(e);
			const team = teamOf.get(session);
			let row: Acc;
			if (by === 'agent') row = rowFor(session, nameOf.get(session) ?? session, team?.name);
			else if (by === 'team') row = team ? rowFor(team.id, team.name) : rowFor(B.NO_TEAM_KEY, 'No team');
			else if (by === 'login') row = rowFor(e.login ?? runtime, e.login ?? runtime, runtime);
			else row = rowFor(model, model === U.UNKNOWN_MODEL_KEY ? U.UNKNOWN_MODEL_LABEL : model.includes('/') ? model.slice(model.indexOf('/') + 1) : model, runtime);
			addPiece(row, piece);
		}, since);

		let task: UsageBreakdown['task'];
		if (by === 'task') {
			const units = await this.deps.units().catch(() => [] as UnitRollup[]);
			const sinceMs = since.getTime();
			const attributed = acc('', '');
			/** Usage no ticket claimed: one sum per agent and kind of start. */
			const loose = new Map<string, Acc>();
			for (const unit of units) {
				for (const e of unit.usage) {
					if (e.hourMs + HOUR_MS <= sinceMs || e.hourMs > nowMs) continue;
					const piece: Piece = {
						input: Math.max(0, e.input - e.cachedInput),
						output: e.output,
						cacheRead: Math.max(0, e.cachedInput - e.cacheWrite),
						cacheWrite: e.cacheWrite,
						costUsd: e.costUsd,
						estimated: modelKeyOf(e.model) === U.UNKNOWN_MODEL_KEY || eventCostRateSource(e.model) !== 'exact',
					};
					if (unit.synthetic) {
						const category = (e.cause && B.NO_TICKET_CATEGORY_BY_CAUSE[e.cause]) || B.UNTRACKED_CATEGORY;
						const key = `${B.NO_TASK_KEY}:${e.agent}:${category}`;
						let row = loose.get(key);
						if (!row) {
							row = { ...acc(key, nameOf.get(e.agent) ?? e.agent, teamOf.get(e.agent)?.name), category };
							loose.set(key, row);
						}
						addPiece(row, piece, e.share);
						continue;
					}
					const title = shortLabel(unit.title || '');
					const row = rowFor(unit.unitId, title || unit.ticketId || unit.unitId, unit.ticketId);
					row.category ??= (unit.rootKind && B.TASK_CATEGORY_BY_ROOT[unit.rootKind]) || B.TASK_CATEGORY_DEFAULT;
					addPiece(row, piece, e.share);
					addPiece(attributed, piece, e.share);
				}
			}
			const tasks = rows.size;
			// What no task took. The token ledger is what the totals are counted from, so the usage the
			// unit ledger holds with no ticket is fitted into it, field by field: the rows still sum to the totals.
			const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'costUsd', 'estimatedUsd'] as const;
			const rest = { ...acc(B.NO_TASK_KEY, 'No task'), category: B.UNTRACKED_CATEGORY as string };
			for (const f of FIELDS) {
				const room = Math.max(0, totals[f] - attributed[f]);
				let held = 0;
				for (const row of loose.values()) held += row[f];
				const fit = held > room && held > 0 ? room / held : 1;
				let given = 0;
				for (const row of loose.values()) {
					row[f] *= fit;
					given += row[f];
				}
				rest[f] = Math.max(0, room - given);
			}
			const counts = (r: Acc): boolean => r.costUsd >= 0.00005 || r.input + r.output + r.cacheRead + r.cacheWrite >= 1;
			for (const row of loose.values()) if (counts(row)) rows.set(row.key, row);
			if (counts(rest)) rows.set(rest.key, rest);
			const byCategory = new Map<string, { key: string; costUsd: number; tokens: number; rows: number }>();
			for (const r of rows.values()) {
				const key = r.category ?? B.UNTRACKED_CATEGORY;
				const c = byCategory.get(key) ?? { key, costUsd: 0, tokens: 0, rows: 0 };
				c.costUsd += r.costUsd;
				c.tokens += tokensOf(r).total;
				c.rows += 1;
				byCategory.set(key, c);
			}
			task = {
				tasks,
				attributedCostUsd: roundUsd(attributed.costUsd),
				unattributedCostUsd: roundUsd(Math.max(0, totals.costUsd - attributed.costUsd)),
				categories: [...byCategory.values()].map((c) => ({ ...c, costUsd: roundUsd(c.costUsd) })).sort((a, b) => b.costUsd - a.costUsd || a.key.localeCompare(b.key)),
			};
		}

		const sorted = [...rows.values()].sort((a, b) => b.costUsd - a.costUsd || a.key.localeCompare(b.key));
		// The "no task" row always stays; the smallest rows past the cap are summed (by=task: one sum per category).
		const kept: Acc[] = [];
		const others = new Map<string, Acc>();
		let folded = 0;
		let listed = 0;
		for (const r of sorted) {
			if (r.key === B.NO_TASK_KEY) kept.push(r);
			else if (listed < B.MAX_ROWS) {
				kept.push(r);
				listed += 1;
			} else {
				const key = r.category ? `${B.OTHER_KEY}:${r.category}` : B.OTHER_KEY;
				let other = others.get(key);
				if (!other) {
					other = { ...acc(key, 'Other'), ...(r.category ? { category: r.category } : {}) };
					others.set(key, other);
				}
				addPiece(other, { ...r, estimated: false });
				other.estimatedUsd += r.estimatedUsd;
				folded += 1;
			}
		}
		kept.push(...others.values());

		const noCounts: UsageBreakdown['noCounts'] = [];
		for (const t of teams) {
			for (const m of t.members) {
				if (m.session && m.runtime && B.NO_COUNT_RUNTIMES.includes(m.runtime) && !seen.has(m.session)) noCounts.push({ key: m.session, label: m.name || m.session, runtime: m.runtime });
			}
		}

		return {
			period,
			by,
			since: since.toISOString(),
			until: now.toISOString(),
			totals: { tokens: tokensOf(totals), costUsd: roundUsd(totals.costUsd), estimatedCostUsd: roundUsd(totals.estimatedUsd), events },
			rows: kept.map(rowOf),
			folded,
			...(task ? { task } : {}),
			noCounts,
		};
	}
}
