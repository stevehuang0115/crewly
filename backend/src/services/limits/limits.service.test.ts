import { LimitsService, type LimitsDeps, type LimitsFallbackSnapshot } from './limits.service.js';
import type { LimitReading } from './limits.types.js';

const NOW = Date.parse('2026-12-21T12:00:00Z');

const rt = (runtime: string, label: string, selectable = true, reason?: string) => ({ runtime, label, selectable, ...(reason ? { reason } : {}) });

function snapshot(over: Partial<LimitsFallbackSnapshot> = {}): LimitsFallbackSnapshot {
	return {
		settings: { chain: ['claude-code@main', 'claude-code@key', 'claude-code', 'antigravity-cli', 'antigravity-cli@api', 'crewly-agent', 'codex-cli@second'] },
		runtimes: [
			rt('claude-code', 'Claude Code'),
			rt('gemini-cli', 'Gemini CLI', false, 'Retired'),
			rt('codex-cli', 'Codex'),
			rt('antigravity-cli', 'Antigravity'),
			rt('crewly-agent', 'DeepSeek', false, 'No DeepSeek API key'),
			rt('claude-code@main', 'Claude Code (main)'),
			rt('claude-code@key', 'Claude Code (key)'),
			rt('antigravity-cli@api', 'Antigravity CLI (Gemini API key)'),
			rt('codex-cli@second', 'Codex (second)'),
		],
		exhausted: [],
		overrides: [],
		...over,
	};
}

function deps(over: Partial<LimitsDeps> = {}): LimitsDeps {
	return {
		snapshot: async () => snapshot(),
		claudeAccounts: () => [
			{ target: 'claude-code@main', kind: 'subscription' },
			{ target: 'claude-code@key', kind: 'api_key' },
		],
		runtimeAccounts: () => [{ target: 'codex-cli@second', kind: 'subscription' }],
		teams: async () => [],
		claudeReadings: async () => new Map(),
		codexRecords: () => [],
		codexReading: async () => null,
		spendSince: () => new Map(),
		budgets: () => ({}),
		now: () => NOW,
		...over,
	};
}

const loginsOf = async (d: LimitsDeps, runtime: string) => (await new LimitsService(d).view()).groups.find((g) => g.runtime === runtime)?.logins ?? [];

describe('LimitsService', () => {
	it('groups the logins by runtime, in the order agents use them, and leaves out runtimes the owner cannot use', async () => {
		const view = await new LimitsService(deps()).view();
		expect(view.checkedAt).toBe('2026-12-21T12:00:00.000Z');
		expect(view.groups.map((g) => [g.label, g.logins.map((l) => `${l.position}:${l.target}`)])).toEqual([
			['Claude Code', ['1:claude-code@main', '2:claude-code@key', '3:claude-code']],
			['Codex', ['1:codex-cli@second', '2:codex-cli']],
			['Antigravity', ['1:antigravity-cli', '2:antigravity-cli@api']],
			['DeepSeek', ['1:crewly-agent']],
		]);
	});

	it("uses a runtime's own order when it has one", async () => {
		const d = deps({ snapshot: async () => snapshot({ settings: { chain: ['claude-code@main', 'claude-code'], runtimeChains: { 'claude-code': ['claude-code', 'claude-code@key'] } } }) });
		expect((await loginsOf(d, 'claude-code')).map((l) => l.target)).toEqual(['claude-code', 'claude-code@key', 'claude-code@main']);
	});

	it('says what kind each login is, with the name of its account', async () => {
		const all = (await new LimitsService(deps()).view()).groups.flatMap((g) => g.logins);
		expect(Object.fromEntries(all.map((l) => [l.target, `${l.name}|${l.kind}`]))).toEqual({
			'claude-code@main': 'main|subscription',
			'claude-code@key': 'key|api_key',
			'claude-code': '|subscription',
			'codex-cli@second': 'second|subscription',
			'codex-cli': '|subscription',
			'antigravity-cli': '|subscription',
			'antigravity-cli@api': 'api|api_key',
			'crewly-agent': '|api_key',
		});
	});

	it('says whether a login works: out until its reset, signed out, or not set up with the reason', async () => {
		const d = deps({
			snapshot: async () =>
				snapshot({
					exhausted: [
						{ runtime: 'claude-code@main', until: '2026-12-21T17:00:00.000Z', kind: 'usage_limit' },
						{ runtime: 'claude-code@key', kind: 'billing' },
						{ runtime: 'codex-cli@second', kind: 'login', until: '2026-12-21T17:00:00.000Z' },
					],
				}),
		});
		const view = await new LimitsService(d).view();
		const by = Object.fromEntries(view.groups.flatMap((g) => g.logins).map((l) => [l.target, l]));
		expect(by['claude-code@main']).toMatchObject({ state: 'out', until: '2026-12-21T17:00:00.000Z' });
		expect(by['claude-code@key'].state).toBe('out');
		expect(by['claude-code@key']).not.toHaveProperty('until');
		expect(by['codex-cli@second'].state).toBe('signed_out');
		expect(by['codex-cli@second']).not.toHaveProperty('until');
		expect(by['claude-code'].state).toBe('working');
		expect(by['crewly-agent']).toMatchObject({ state: 'not_set_up', reason: 'No DeepSeek API key' });
	});

	it('counts running agents on the login they are on now', async () => {
		const m = (sessionName: string, runtimeType: string, agentStatus = 'active') => ({ sessionName, runtimeType, agentStatus });
		const d = deps({
			teams: async () => [{ members: [m('a', 'claude-code'), m('b', 'claude-code'), m('c', 'claude-code', 'inactive'), m('d', 'antigravity-cli', 'started'), m('', 'claude-code')] }],
			snapshot: async () => snapshot({ overrides: [{ sessionName: 'a', runtime: 'claude-code@main', primary: 'claude-code', since: '2026-12-21T07:00:00Z' }] }),
		});
		const view = await new LimitsService(d).view();
		const by = Object.fromEntries(view.groups.flatMap((g) => g.logins).map((l) => [l.target, l.agents]));
		expect(by).toMatchObject({ 'claude-code@main': 1, 'claude-code': 1, 'antigravity-cli': 1, 'claude-code@key': 0 });
	});

	it("gives a Claude Code subscription the vendor's figures by account, and an API key none", async () => {
		const reading = (used: number): LimitReading => ({ at: '2026-12-21T11:58:00.000Z', meters: [{ id: 'five_hour', usedPercent: used, resetsAt: '2026-12-21T14:00:00.000Z' }] });
		const d = deps({ claudeReadings: async () => new Map([['main', reading(82)], ['', reading(10)], ['key', reading(99)]]) });
		const logins = await loginsOf(d, 'claude-code');
		expect(logins.map((l) => l.reading?.meters[0]?.usedPercent)).toEqual([82, undefined, 10]);
	});

	it('gives a Codex reading to the login its agent was on when it was taken', async () => {
		const at = (iso: string) => ({ at: iso, plan: 'plus', meters: [{ id: 'five_hour' as const, usedPercent: iso.includes('T11') ? 23 : 95, resetsAt: '2026-12-21T15:00:00.000Z' }] });
		const d = deps({
			codexRecords: () => [
				{ session: 'moved', file: 'after' },
				{ session: 'moved-early', file: 'before' },
				{ session: 'plain', file: 'plain' },
				{ session: 'left-codex', file: 'left' },
				{ session: 'empty', file: 'none' },
			],
			codexReading: async (file) => (file === 'none' ? null : at(file === 'before' ? '2026-12-21T06:00:00.000Z' : file === 'plain' ? '2026-12-21T09:00:00.000Z' : '2026-12-21T11:30:00.000Z')),
			snapshot: async () =>
				snapshot({
					overrides: [
						{ sessionName: 'moved', runtime: 'codex-cli@second', primary: 'codex-cli', since: '2026-12-21T07:00:00Z' },
						{ sessionName: 'moved-early', runtime: 'codex-cli@second', primary: 'codex-cli', since: '2026-12-21T07:00:00Z' },
						{ sessionName: 'left-codex', runtime: 'claude-code', primary: 'codex-cli', since: '2026-12-21T07:00:00Z' },
					],
				}),
		});
		const logins = await loginsOf(d, 'codex-cli');
		expect(logins.map((l) => [l.target, l.plan, l.reading?.at, l.reading?.meters[0]?.usedPercent])).toEqual([
			['codex-cli@second', 'plus', '2026-12-21T11:30:00.000Z', 23],
			// The newest of: taken before the move (06:00), and a session that never moved (09:00).
			['codex-cli', 'plus', '2026-12-21T09:00:00.000Z', 95],
		]);
	});

	it("gives a pay-per-use login what Crewly counted this month, next to the owner's limit", async () => {
		const since: Date[] = [];
		const d = deps({
			spendSince: (s) => {
				since.push(s);
				return new Map([['claude-code@key', 18.404], ['claude-code', 900]]);
			},
			budgets: () => ({ 'claude-code@key': 200 }),
		});
		const view = await new LimitsService(d).view();
		const by = Object.fromEntries(view.groups.flatMap((g) => g.logins).map((l) => [l.target, l.spend]));
		const monthEnd = new Date(NOW);
		monthEnd.setDate(1);
		monthEnd.setHours(0, 0, 0, 0);
		expect(since[0].getTime()).toBe(monthEnd.getTime());
		monthEnd.setMonth(monthEnd.getMonth() + 1);
		expect(by['claude-code@key']).toEqual({ monthUsd: 18.4, limitUsd: 200, resetsAt: monthEnd.toISOString() });
		expect(by['antigravity-cli@api']).toEqual({ monthUsd: 0, resetsAt: monthEnd.toISOString() });
		expect(by['claude-code']).toBeUndefined();
	});

	it('still answers when the readings or the teams cannot be read', async () => {
		const d = deps({
			claudeReadings: async () => Promise.reject(new Error('x')),
			teams: async () => Promise.reject(new Error('x')),
			codexRecords: () => [{ session: 's', file: 'f' }],
			codexReading: async () => Promise.reject(new Error('x')),
		});
		expect((await new LimitsService(d).view()).groups).toHaveLength(4);
	});

	it('shows an on-demand check when it is newer than the files, without windows that have reset since', async () => {
		const fromFile: LimitReading = { at: '2026-12-21T10:00:00.000Z', meters: [{ id: 'seven_day', usedPercent: 99, resetsAt: '2026-12-22T00:00:00.000Z' }] };
		const d = deps({
			claudeReadings: async () => new Map([['', fromFile], ['main', fromFile]]),
			checks: async () => ({
				'claude-code': { at: '2026-12-21T11:00:00.000Z', plan: 'max_20x', meters: [{ id: 'seven_day', usedPercent: 1, resetsAt: '2026-12-22T00:00:00.000Z' }, { id: 'five_hour', usedPercent: 50, resetsAt: '2026-12-21T11:30:00.000Z' }] },
				'claude-code@main': { at: '2026-12-21T09:00:00.000Z', meters: [{ id: 'seven_day', usedPercent: 5, resetsAt: '2026-12-22T00:00:00.000Z' }] },
				'antigravity-cli': { at: '2026-12-21T11:00:00.000Z', meters: [{ id: 'seven_day', usedPercent: 87, resetsAt: '2026-12-22T00:00:00.000Z', label: 'Gemini Models' }] },
			}),
		});
		const claude = await loginsOf(d, 'claude-code');
		const own = claude.find((l) => l.target === 'claude-code');
		expect(own?.reading).toEqual({ at: '2026-12-21T11:00:00.000Z', meters: [{ id: 'seven_day', usedPercent: 1, resetsAt: '2026-12-22T00:00:00.000Z' }] });
		expect(own?.plan).toBe('max_20x');
		expect(claude.find((l) => l.target === 'claude-code@main')?.reading).toEqual(fromFile);
		expect((await loginsOf(d, 'antigravity-cli')).find((l) => l.target === 'antigravity-cli')?.reading?.meters[0]?.label).toBe('Gemini Models');
	});

	it('marks the later of two logins that are signed in to one account', async () => {
		const at = '2026-12-21T11:00:00.000Z';
		const d = deps({
			checks: async () => ({
				'claude-code@main': { at, meters: [], accountKey: 'aaaaaaaaaaaa' },
				'claude-code': { at, meters: [], accountKey: 'aaaaaaaaaaaa' },
				'codex-cli@second': { at, meters: [], accountKey: 'bbbbbbbbbbbb' },
				'codex-cli': { at, meters: [], accountKey: 'cccccccccccc' },
			}),
		});
		expect(Object.fromEntries((await loginsOf(d, 'claude-code')).map((l) => [l.target, l.sameAs]))).toEqual({ 'claude-code@main': undefined, 'claude-code@key': undefined, 'claude-code': 'claude-code@main' });
		expect((await loginsOf(d, 'codex-cli')).some((l) => l.sameAs)).toBe(false);
	});
});
