/**
 * Tests for the usage breakdown: totals, the five groupings, the cost at
 * list prices, the "no task" rest and the window starts.
 */
import { USAGE_BREAKDOWN_CONSTANTS as B } from '../../constants.js';
import { eventCostUsd, type TokenUsageEvent } from '../monitoring/token-usage.service.js';
import type { UnitRollup, UsageEntry } from '../usage-ledger/ledger-rollup.js';
import { parseBy, parsePeriod, periodStart, shortLabel, UsageBreakdownService, type BreakdownTeam, type UsageBreakdownDeps } from './usage-breakdown.service.js';

const NOW = new Date(2026, 11, 22, 15, 30, 0);
const at = (day: number, hour = 10): string => new Date(2026, 11, day, hour, 0, 0).toISOString();

type Ev = [session: string, event: TokenUsageEvent];
const ev = (session: string, over: Partial<TokenUsageEvent>): Ev => [session, { timestamp: at(22), agentId: session, input: 0, output: 0, model: 'claude-opus-5-5', ...over }];

const teams: BreakdownTeam[] = [
	{ id: 't-ce', name: 'CE', members: [{ session: 'ce-owen', name: 'Owen', runtime: 'claude-code' }, { session: 'ce-nova', name: 'Nova', runtime: 'gemini-cli' }] },
	{ id: 't-mk', name: 'Marketing', members: [{ session: 'mk-lyra', name: 'Lyra', runtime: 'claude-code' }, { session: 'mk-open', name: 'Opal', runtime: 'opencode-cli' }] },
];

// Opus 5.5: $4 in / $20 out / $0.20 cache read / $5 cache write per 1M.
const owenToday = ev('ce-owen', { input: 1_000_000, cachedInput: 3_000_000, cacheWrite: 1_000_000, output: 100_000 });
const owenOld = ev('ce-owen', { timestamp: at(18), input: 500_000, output: 0 });
const novaToday = ev('ce-nova', { model: 'gemini-4-neon-medium', runtime: 'gemini-cli', input: 2_000_000, cachedInput: 1_000_000, output: 50_000 });
const lyraToday = ev('mk-lyra', { model: 'claude-sonnet-5-5', input: 100_000, output: 10_000, login: 'claude-code@work' });
const orcToday = ev('crewly-orc', { model: '', runtime: 'antigravity-cli', input: 400_000, output: 20_000 });
const lyraLastMonth = ev('mk-lyra', { timestamp: new Date(2026, 10, 30, 9).toISOString(), input: 9_000_000, output: 0 });
const future = ev('ce-owen', { timestamp: new Date(2026, 11, 23, 9).toISOString(), input: 9_000_000, output: 0 });
const ALL = [owenToday, owenOld, novaToday, lyraToday, orcToday, lyraLastMonth, future];

const entry = (over: Partial<UsageEntry>): UsageEntry => ({
	hourMs: new Date(2026, 11, 22, 10).getTime(),
	agent: 'ce-owen',
	model: 'claude-opus-5-5',
	share: 1,
	input: 0,
	cachedInput: 0,
	output: 0,
	cacheWrite: 0,
	budget: 0,
	costUsd: 0,
	attribution: 'recorded',
	...over,
});
const unit = (over: Partial<UnitRollup>): UnitRollup => ({
	unitId: 'u',
	synthetic: false,
	firstMs: 0,
	lastMs: 0,
	agents: new Map(),
	usage: [],
	busy: [],
	ownerMessages: [],
	inferred: false,
	...over,
});

function service(events: Ev[] = ALL, units: UnitRollup[] = [], over: Partial<UsageBreakdownDeps> = {}): UsageBreakdownService {
	return new UsageBreakdownService({
		ledger: {
			forEachEvent: (visit, since) => {
				for (const [s, e] of events) if (!since || new Date(e.timestamp).getTime() >= since.getTime()) visit(s, e);
			},
		},
		teams: async () => teams,
		units: async () => units,
		now: () => NOW,
		...over,
	});
}

const cost = (events: Ev[]): number => events.reduce((sum, [, e]) => sum + eventCostUsd(e), 0);

describe('periodStart', () => {
	it('starts today at local midnight, 7 days six days earlier, the month on its first day', () => {
		expect(periodStart('today', NOW)).toEqual(new Date(2026, 11, 22));
		expect(periodStart('7d', NOW)).toEqual(new Date(2026, 11, 16));
		expect(periodStart('month', NOW)).toEqual(new Date(2026, 11, 1));
	});
});

describe('parsePeriod / parseBy', () => {
	it('takes the known values, defaults when absent and refuses the rest', () => {
		expect(parsePeriod(undefined)).toBe('today');
		expect(parsePeriod('7d')).toBe('7d');
		expect(parsePeriod('year')).toBeNull();
		expect(parsePeriod(['7d'])).toBeNull();
		expect(parseBy(undefined)).toBe('agent');
		expect(parseBy('task')).toBe('task');
		expect(parseBy('project')).toBeNull();
	});
});

describe('shortLabel', () => {
	it('keeps the first line with words and cuts a long one', () => {
		expect(shortLabel('\n  Fix the login page\n\nGoal: …')).toBe('Fix the login page');
		const long = shortLabel('x'.repeat(500));
		expect(long).toHaveLength(B.MAX_LABEL_CHARS);
		expect(long.endsWith('…')).toBe(true);
	});
});

describe('UsageBreakdownService', () => {
	it('sums today: fresh input, output, cache reads and writes apart, at list prices', async () => {
		const out = await service().query('today', 'agent');
		expect(out.since).toBe(new Date(2026, 11, 22).toISOString());
		// Owen 1M fresh + 2M read + 1M write; Nova 2M fresh + 1M read; Lyra 0.1M; Orc 0.4M.
		expect(out.totals.tokens).toEqual({ input: 3_500_000, output: 180_000, cacheRead: 3_000_000, cacheWrite: 1_000_000, total: 7_680_000 });
		expect(out.totals.events).toBe(4);
		expect(out.totals.costUsd).toBeCloseTo(cost([owenToday, novaToday, lyraToday, orcToday]), 3);
		const owen = out.rows.find((r) => r.key === 'ce-owen');
		// 1M x $4 + 0.1M x $20 + 2M x $0.20 + 1M x $5 = $11.40
		expect(owen).toEqual({ key: 'ce-owen', label: 'Owen', detail: 'CE', tokens: { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 1_000_000, total: 4_100_000 }, costUsd: 11.4 });
	});

	it('lists rows highest cost first, names agents, and gives every usage to exactly one row', async () => {
		const out = await service().query('today', 'agent');
		expect(out.rows.map((r) => r.costUsd)).toEqual([...out.rows.map((r) => r.costUsd)].sort((a, b) => b - a));
		expect(out.rows.find((r) => r.key === 'crewly-orc')?.label).toBe('Orc');
		expect(out.rows.reduce((s, r) => s + r.tokens.total, 0)).toBe(out.totals.tokens.total);
		expect(out.rows.reduce((s, r) => s + r.costUsd, 0)).toBeCloseTo(out.totals.costUsd, 3);
	});

	it('marks a cost priced with a rate that is not the model\'s own as an estimate', async () => {
		const out = await service().query('today', 'agent');
		expect(out.rows.find((r) => r.key === 'ce-owen')?.estimated).toBeUndefined();
		expect(out.rows.find((r) => r.key === 'ce-nova')?.estimated).toBe(true);
		expect(out.rows.find((r) => r.key === 'crewly-orc')?.estimated).toBe(true);
		expect(out.totals.estimatedCostUsd).toBeCloseTo(cost([novaToday, orcToday]), 3);
	});

	it('widens to 7 days and to the calendar month, and never counts a later time', async () => {
		const week = await service().query('7d', 'agent');
		expect(week.totals.events).toBe(5);
		expect(week.rows.find((r) => r.key === 'ce-owen')?.tokens.input).toBe(1_500_000);
		const month = await service().query('month', 'agent');
		expect(month.totals.events).toBe(5);
		expect(month.since).toBe(new Date(2026, 11, 1).toISOString());
	});

	it('groups by team, with sessions in no team in one row', async () => {
		const out = await service().query('today', 'team');
		expect(out.rows.map((r) => r.key).sort()).toEqual([B.NO_TEAM_KEY, 't-ce', 't-mk']);
		expect(out.rows.find((r) => r.key === 't-ce')?.label).toBe('CE');
		expect(out.rows.find((r) => r.key === 't-ce')?.tokens.total).toBe(4_100_000 + 3_050_000);
	});

	it('groups by login: the login a session was moved to, else its runtime\'s own', async () => {
		const out = await service().query('today', 'login');
		expect(out.rows.map((r) => r.key).sort()).toEqual(['antigravity-cli', 'claude-code', 'claude-code@work', 'gemini-cli']);
		expect(out.rows.find((r) => r.key === 'claude-code@work')).toMatchObject({ detail: 'claude-code', tokens: { total: 110_000 } });
	});

	it('groups by model, with usage whose model is not recorded in one row', async () => {
		const out = await service().query('today', 'model');
		expect(out.rows.map((r) => r.key).sort()).toEqual(['(unknown-model)', 'claude-opus-5-5', 'claude-sonnet-5-5', 'gemini-4-neon-medium']);
		expect(out.rows.find((r) => r.key === '(unknown-model)')).toMatchObject({ label: 'Unknown model', detail: 'antigravity-cli', estimated: true });
	});

	describe('by task', () => {
		const units = [
			unit({
				unitId: 'tr-1',
				ticketId: 'TKT-12',
				title: '[Implement] Fix the login page\nmore words',
				usage: [
					// Half of Owen's turn at 10:00 belonged to this ticket.
					entry({ input: 4_000_000, cachedInput: 3_000_000, cacheWrite: 1_000_000, output: 100_000, costUsd: 11.4, share: 0.5 }),
					// Before the window.
					entry({ hourMs: new Date(2026, 11, 20, 10).getTime(), input: 1_000_000, costUsd: 4 }),
				],
			}),
			unit({ unitId: 'tr-2', usage: [entry({ agent: 'mk-lyra', model: 'gemini-4-neon-medium', input: 100_000, output: 10_000, costUsd: 0.3 })] }),
			unit({ unitId: '~none:ce-owen', synthetic: true, usage: [entry({ input: 9_000_000, costUsd: 36 })] }),
			unit({ unitId: 'tr-old', title: 'Last week', usage: [entry({ hourMs: new Date(2026, 11, 10, 10).getTime(), input: 1_000_000, costUsd: 4 })] }),
		];

		it('gives usage to the task the ledger tied it to and the rest to "no task"', async () => {
			const out = await service(ALL, units).query('today', 'task');
			expect(out.rows.map((r) => r.key).sort()).toEqual([B.NO_TASK_KEY, `${B.NO_TASK_KEY}:ce-owen:untracked`, 'tr-1', 'tr-2'].sort());
			expect(out.rows.find((r) => r.key === 'tr-1')).toEqual({
				key: 'tr-1',
				label: '[Implement] Fix the login page',
				detail: 'TKT-12',
				category: 'ticket',
				tokens: { input: 500_000, output: 50_000, cacheRead: 1_000_000, cacheWrite: 500_000, total: 2_050_000 },
				costUsd: 5.7,
			});
			expect(out.rows.find((r) => r.key === 'tr-2')).toMatchObject({ key: 'tr-2', label: 'tr-2', costUsd: 0.3, estimated: true });
			expect(out.task).toMatchObject({ tasks: 2, attributedCostUsd: 6, unattributedCostUsd: Math.round((out.totals.costUsd - 6) * 10_000) / 10_000 });
		});

		it('names the agent whose work had no ticket, and never gives it more than the totals hold', async () => {
			const out = await service(ALL, units).query('today', 'task');
			const loose = out.rows.find((r) => r.key === `${B.NO_TASK_KEY}:ce-owen:untracked`);
			// The unit ledger holds $36 with no ticket; the totals leave less than that once the tickets took theirs.
			expect(loose).toMatchObject({ label: 'Owen', detail: 'CE', category: 'untracked' });
			expect(loose!.costUsd).toBeCloseTo(out.totals.costUsd - 6, 3);
		});

		it('sorts work with no ticket by what started it, and tasks by what their run was started by', async () => {
			const mixed = [
				unit({ unitId: 'tr-req', rootKind: 'request', title: '[Request] a', usage: [entry({ input: 100_000, costUsd: 0.4 })] }),
				unit({ unitId: 'tr-own', rootKind: 'owner_message', title: 'a question', usage: [entry({ input: 100_000, costUsd: 0.4 })] }),
				unit({
					unitId: '~none:ce-owen',
					synthetic: true,
					usage: [
						entry({ input: 100_000, costUsd: 0.4, cause: 'scheduled' }),
						entry({ input: 50_000, costUsd: 0.2, cause: 'scheduled' }),
						entry({ input: 100_000, costUsd: 0.4, cause: 'agent_message' }),
						entry({ input: 100_000, costUsd: 0.4, cause: 'something new' }),
					],
				}),
			];
			const out = await service(ALL, mixed).query('today', 'task');
			const category = (key: string): string | undefined => out.rows.find((r) => r.key === key)?.category;
			expect(category('tr-req')).toBe('request');
			expect(category('tr-own')).toBe('conversation');
			expect(out.rows.find((r) => r.key === `${B.NO_TASK_KEY}:ce-owen:scheduled`)).toMatchObject({ category: 'scheduled', costUsd: 0.6 });
			expect(category(`${B.NO_TASK_KEY}:ce-owen:coordination`)).toBe('coordination');
			expect(category(`${B.NO_TASK_KEY}:ce-owen:untracked`)).toBe('untracked');
			// The category sums cover every row, and so the totals.
			expect(out.task!.categories.reduce((sum, c) => sum + c.costUsd, 0)).toBeCloseTo(out.totals.costUsd, 3);
			expect(out.task!.categories.find((c) => c.key === 'scheduled')).toMatchObject({ costUsd: 0.6, rows: 1 });
			expect(out.rows.reduce((sum, r) => sum + r.costUsd, 0)).toBeCloseTo(out.totals.costUsd, 3);
		});

		it('keeps the rows summing to the totals', async () => {
			const out = await service(ALL, units).query('today', 'task');
			expect(out.rows.reduce((s, r) => s + r.tokens.total, 0)).toBe(out.totals.tokens.total);
			expect(out.rows.reduce((s, r) => s + r.costUsd, 0)).toBeCloseTo(out.totals.costUsd, 3);
		});

		it('counts a task\'s earlier hours in a wider window', async () => {
			const out = await service(ALL, units).query('7d', 'task');
			expect(out.rows.find((r) => r.key === 'tr-1')?.costUsd).toBe(9.7);
			expect(out.rows.find((r) => r.key === 'tr-old')).toBeUndefined();
		});

		it('puts everything under "no task" when the ledger cannot be read', async () => {
			const out = await service(ALL, [], { units: async () => Promise.reject(new Error('no ledger')) }).query('today', 'task');
			expect(out.rows.map((r) => r.key)).toEqual([B.NO_TASK_KEY]);
			expect(out.rows[0].costUsd).toBe(out.totals.costUsd);
			expect(out.rows[0].category).toBe('untracked');
			expect(out.task).toMatchObject({ tasks: 0, attributedCostUsd: 0 });
		});

		it('does not ask the ledger for the other groupings', async () => {
			const asked = jest.fn(async () => units);
			await service(ALL, units, { units: asked }).query('today', 'agent');
			expect(asked).not.toHaveBeenCalled();
		});
	});

	it('sums the rows past the cap into one "other" row', async () => {
		const many: Ev[] = Array.from({ length: B.MAX_ROWS + 3 }, (_, i) => ev(`s-${i}`, { input: (i + 1) * 1000 }));
		const out = await service(many).query('today', 'agent');
		expect(out.rows).toHaveLength(B.MAX_ROWS + 1);
		expect(out.folded).toBe(3);
		const other = out.rows[out.rows.length - 1];
		expect(other.key).toBe(B.OTHER_KEY);
		expect(other.tokens.input).toBe(1000 + 2000 + 3000);
		expect(out.rows.reduce((s, r) => s + r.tokens.total, 0)).toBe(out.totals.tokens.total);
	});

	it('names the agents whose runtime reports no token counts', async () => {
		const out = await service().query('today', 'agent');
		expect(out.noCounts).toEqual([{ key: 'mk-open', label: 'Opal', runtime: 'opencode-cli' }]);
	});

	it('answers with zeros when nothing was used, or the teams cannot be read', async () => {
		const out = await service([], [], { teams: async () => Promise.reject(new Error('x')) }).query('today', 'team');
		expect(out.totals).toEqual({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, costUsd: 0, estimatedCostUsd: 0, events: 0 });
		expect(out.rows).toEqual([]);
		expect(out.noCounts).toEqual([]);
	});
});
