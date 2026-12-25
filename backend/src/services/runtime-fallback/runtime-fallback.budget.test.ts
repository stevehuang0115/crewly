/**
 * The owner's monthly limit on a login: it closes the login, moves its agents,
 * holds messages when there is nowhere to go, and opens again only when the
 * limit no longer applies.
 */

import { MemoryRuntimeFallbackStore, normalizeState } from './runtime-fallback.store.js';
import { RuntimeFallbackService, type FallbackAgentInfo, type RuntimeFallbackDeps } from './runtime-fallback.service.js';
import type { OverBudgetLogin } from './runtime-fallback.types.js';

const API = 'antigravity-cli@api';
const UNTIL = '2027-01-01T05:00:00.000Z';
const LIMIT: OverBudgetLogin = { target: API, limitUsd: 200, until: UNTIL };

async function settle(): Promise<void> {
	for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r));
}

const agent = (sessionName: string, over: Partial<FallbackAgentInfo> = {}): FallbackAgentInfo => ({ sessionName, name: sessionName, primary: 'antigravity-cli', memberId: sessionName, isOrchestrator: false, ...over });

function make(opts: { chain?: string[]; enabled?: boolean; orcFollows?: boolean } = {}) {
	const clock = { now: Date.UTC(2026, 11, 25, 13) };
	const over: { list: OverBudgetLogin[] | Error } = { list: [] };
	const agents: Record<string, FallbackAgentInfo> = { luna: agent('luna'), dana: agent('dana'), 'crewly-orc': agent('crewly-orc', { isOrchestrator: true }), eve: agent('eve', { primary: 'claude-code' }) };
	const relaunched: string[] = [];
	const flushed: string[] = [];
	const dms: string[] = [];
	const busy = new Set<string>();
	const on = (primary: string) => ({ runtime: API, primary, reason: 'usage_limit', since: '2026-12-21T18:20:44.000Z' });
	const store = new MemoryRuntimeFallbackStore({
		settings: { enabled: opts.enabled ?? true, orcFollows: opts.orcFollows ?? true, chain: opts.chain ?? ['claude-code', 'antigravity-cli', API], sameRuntimeFirst: true },
		exhausted: { 'antigravity-cli': { runtime: 'antigravity-cli', since: '2026-12-21T18:20:44.000Z', until: '2026-12-30T00:00:00.000Z', ruleId: 'x', switched: [], switchedTo: [], notified: true } },
		overrides: { luna: on('antigravity-cli'), dana: on('antigravity-cli'), 'crewly-orc': on('antigravity-cli') },
	});
	const probe = jest.fn(async () => 'available' as const);
	const deps: RuntimeFallbackDeps = {
		store,
		getAgent: async (s) => agents[s] ?? null,
		listSessions: async () => Object.keys(agents),
		isLive: () => true,
		isBusy: async (s) => busy.has(s),
		getAvailability: async () => (opts.chain ?? ['claude-code', 'antigravity-cli', API]).map((runtime) => ({ runtime, label: runtime, selectable: true })),
		overBudget: () => {
			if (over.list instanceof Error) throw over.list;
			return over.list;
		},
		probe,
		writeHandover: async () => null,
		getActiveWorkItem: async () => null,
		conversation: { get: () => undefined, set: () => undefined, clear: () => undefined },
		relaunch: async (a) => (relaunched.push(a.sessionName), true),
		redeliver: async () => undefined,
		flushQueued: async (s) => void flushed.push(s),
		machineName: () => 'mac-mini',
		notifier: () => ({ sendToOwner: async (t: string) => (dms.push(t), true) }),
		now: () => clock.now,
		sleep: async (ms) => void (clock.now += ms),
		timeZone: 'UTC',
	};
	return { service: new RuntimeFallbackService(deps), clock, over, relaunched, flushed, dms, busy, probe, store };
}

describe('monthly limit of a login', () => {
	it('moves every agent off the login, busy ones too, and tells the owner once', async () => {
		const h = make();
		h.busy.add('luna');
		h.over.list = [LIMIT];
		await h.service.tick();
		await settle();
		expect(h.relaunched.sort()).toEqual(['crewly-orc', 'dana', 'luna']);
		for (const s of ['luna', 'dana', 'crewly-orc']) expect(h.service.targetFor(s)).toBe('claude-code');
		expect(h.store.load().exhausted[API]).toMatchObject({ kind: 'budget', limitUsd: 200, until: UNTIL });
		h.clock.now += 10 * 60_000;
		await h.service.tick();
		await h.service.tick();
		expect(h.dms).toHaveLength(1);
		expect(h.dms[0]).toContain('reached the $200 monthly limit you set');
		expect(h.dms[0]).toContain('3 agents switched to Claude Code');
	});

	it('holds messages when no other login is left, and delivers them when the limit is raised', async () => {
		const h = make({ chain: [API] });
		h.over.list = [LIMIT];
		await h.service.tick();
		await settle();
		expect(h.relaunched).toEqual([]);
		expect(h.service.beforeDelivery('luna', 'antigravity-cli')).toBe('queue');
		expect(h.service.beforeDelivery('eve', 'claude-code')).toBe('deliver');
		h.clock.now += 10 * 60_000;
		await h.service.tick();
		expect(h.dms[0]).toContain('new messages for them wait');
		h.over.list = [];
		await h.service.tick();
		expect(h.service.beforeDelivery('luna', 'antigravity-cli')).toBe('deliver');
		expect(h.flushed.sort()).toEqual(['crewly-orc', 'dana', 'luna']);
	});

	it('holds even with the fallback switched off, and for an orchestrator that does not switch', async () => {
		const off = make({ enabled: false });
		off.over.list = [LIMIT];
		await off.service.tick();
		await settle();
		expect(off.relaunched).toEqual([]);
		expect(off.service.beforeDelivery('luna', 'antigravity-cli')).toBe('queue');
		const orc = make({ orcFollows: false });
		orc.over.list = [LIMIT];
		await orc.service.tick();
		await settle();
		expect(orc.relaunched.sort()).toEqual(['dana', 'luna']);
		expect(orc.service.beforeDelivery('crewly-orc', 'antigravity-cli')).toBe('queue');
	});

	it('is not lifted by a probe, a working agent or a sign-in, nor while the spending is not known', async () => {
		const h = make({ chain: [API] });
		h.over.list = [LIMIT];
		await h.service.tick();
		h.over.list = new Error('not loaded');
		h.clock.now += 2 * 3_600_000;
		h.service.reportWorking('luna');
		await h.service.onAccountLogin('api', 'antigravity-cli');
		await h.service.tick();
		await settle();
		expect(h.store.load().exhausted[API]).toMatchObject({ kind: 'budget' });
	});

	it('is kept across a restart', () => {
		const entry = { runtime: API, since: '2026-12-25T13:00:00.000Z', until: UNTIL, kind: 'budget', limitUsd: 200, ruleId: 'monthly_limit', switched: [], switchedTo: [], notified: true };
		expect(normalizeState({ exhausted: { [API]: entry } }).exhausted[API]).toEqual(entry);
	});
});
