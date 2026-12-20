/**
 * Tests for the automatic usage-audit reminders: weekly slots (spread,
 * persisted, caught up after a restart), the jump check, and who is told.
 * The clock is a plain number the tests move.
 */

import { USAGE_AUDIT_TRIGGER_CONSTANTS as C } from '../../constants.js';
import type { Team, TeamMember } from '../../types/index.js';
import {
	currentWeeklySlot,
	jumpMessage,
	jumpRatio,
	teamUsageFromEvents,
	UsageAuditReminderService,
	weeklyMessage,
	weeklyOffset,
	type ReminderState,
	type TeamUsageWindow,
	type UsageAuditReminderDeps,
} from './usage-audit-reminder.service.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const m = (over: Partial<TeamMember>) => ({ id: 'x', name: 'X', sessionName: 'x', role: 'developer', agentStatus: 'active', workingStatus: 'idle', ...over }) as TeamMember;
const team = (id: string, over: Partial<Team> = {}): Team =>
	({
		id,
		name: id.toUpperCase(),
		leaderIds: [`${id}-lead`],
		members: [m({ id: `${id}-lead`, name: 'Lead', sessionName: `${id}-lead`, role: 'team-leader' }), m({ id: `${id}-dev`, sessionName: `${id}-dev` })],
		...over,
	}) as Team;

function harness(teams: Team[], usage: Record<string, TeamUsageWindow>, start = Date.parse('2026-12-07T00:00:00Z')) {
	let now = start;
	let state: ReminderState = { teams: {} };
	const sent: Array<{ session: string; text: string; key: string }> = [];
	let deliverOk = true;
	let enabled = true;
	const deps: UsageAuditReminderDeps = {
		teams: async () => teams,
		usage: async () => new Map(Object.entries(usage)),
		deliver: async (session, text, key) => {
			if (deliverOk) sent.push({ session, text, key });
			return deliverOk;
		},
		readState: async () => JSON.parse(JSON.stringify(state)) as ReminderState,
		writeState: async (s) => {
			state = JSON.parse(JSON.stringify(s)) as ReminderState;
		},
		enabled: async () => enabled,
		tlSkillsPath: '/skills/team-leader',
		now: () => now,
	};
	return {
		/** A new service each time: proves state is read from the store, as after a restart. */
		tick: () => new UsageAuditReminderService(deps).tick(),
		advance: (ms: number) => {
			now += ms;
		},
		at: () => now,
		sent,
		state: () => state,
		failDelivery: (v: boolean) => {
			deliverOk = !v;
		},
		setEnabled: (v: boolean) => {
			enabled = v;
		},
	};
}

const QUIET: TeamUsageWindow = { last24h: 10_000_000, prevDays: 70_000_000 };

describe('weekly slots', () => {
	it('spreads teams over the week and is stable', () => {
		const offsets = ['a', 'b', 'c', 'd', 'e', 'f'].map(weeklyOffset);
		expect(new Set(offsets).size).toBe(6);
		expect(offsets.every((o) => o >= 0 && o < C.WEEKLY_INTERVAL_MS)).toBe(true);
		expect(weeklyOffset('a')).toBe(offsets[0]);
	});

	it('finds the most recent slot', () => {
		const now = Date.parse('2026-12-07T00:00:00Z');
		const slot = currentWeeklySlot('t', now);
		expect(slot).toBeLessThanOrEqual(now);
		expect(now - slot).toBeLessThan(C.WEEKLY_INTERVAL_MS);
		expect(currentWeeklySlot('t', slot)).toBe(slot);
		expect(currentWeeklySlot('t', slot + C.WEEKLY_INTERVAL_MS + 1)).toBe(slot + C.WEEKLY_INTERVAL_MS);
	});
});

describe('UsageAuditReminderService', () => {
	it('sends a new team its first weekly reminder at its slot, once a week, across restarts', async () => {
		const h = harness([team('ce')], { ce: QUIET });
		await h.tick();
		expect(h.sent).toHaveLength(0); // first seen: waits for its slot
		const next = currentWeeklySlot('ce', h.at()) + C.WEEKLY_INTERVAL_MS;
		h.advance(next - h.at() - HOUR);
		await h.tick();
		expect(h.sent).toHaveLength(0);
		h.advance(HOUR);
		await h.tick();
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0]).toMatchObject({ session: 'ce-lead', key: 'usage-audit:ce' });
		expect(h.sent[0].text).toMatch(/^\[USAGE AUDIT\] Weekly usage audit for team CE/);
		h.advance(HOUR);
		await h.tick();
		h.advance(3 * DAY);
		await h.tick();
		expect(h.sent).toHaveLength(1);
		// Backend down over the next slot: caught up on the first tick after.
		h.advance(5 * DAY);
		await h.tick();
		expect(h.sent).toHaveLength(2);
	});

	it('retries a failed delivery, and skips a week with no usage without sending', async () => {
		const h = harness([team('ce'), team('idle')], { ce: QUIET });
		await h.tick();
		h.advance(C.WEEKLY_INTERVAL_MS + HOUR);
		h.failDelivery(true);
		await h.tick();
		expect(h.sent).toHaveLength(0);
		expect(h.state().teams.ce.weeklySlotAt).toBeUndefined();
		expect(h.state().teams.idle.weeklySlotAt).toBeDefined(); // handled: nothing to audit
		h.failDelivery(false);
		h.advance(HOUR);
		await h.tick();
		expect(h.sent.map((s) => s.session)).toEqual(['ce-lead']);
	});

	it('tells only teams with a lead session, not archived or paused ones, and nothing when off', async () => {
		const noLead = team('nl', { leaderIds: [], members: [m({ id: 'w', sessionName: 'nl-w', role: 'developer' })] });
		const teams = [team('ce'), team('arch', { archived: true }), team('paused', { paused: { at: 'x' } as unknown as Team['paused'] }), noLead];
		const usage = Object.fromEntries(['ce', 'arch', 'paused', 'nl'].map((k) => [k, { last24h: 100_000_000, prevDays: 70_000_000 }]));
		const h = harness(teams, usage);
		h.setEnabled(false);
		await h.tick();
		expect(h.sent).toHaveLength(0);
		h.setEnabled(true);
		await h.tick();
		expect(h.sent.map((s) => s.session)).toEqual(['ce-lead']); // the jump
	});

	it('sends a jump at most once a day, checks every few hours, and ignores small teams', async () => {
		const usage: Record<string, TeamUsageWindow> = {
			ce: { last24h: 300_000_000, prevDays: 7 * 100_000_000 }, // 3x
			small: { last24h: 15_000_000, prevDays: 7 * 1_000_000 }, // 15x, under the floor
			steady: { last24h: 150_000_000, prevDays: 7 * 100_000_000 }, // 1.5x
		};
		const h = harness([team('ce'), team('small'), team('steady')], usage);
		const r = await h.tick();
		expect(r.jumps).toEqual(['ce']);
		expect(h.sent[0].text).toContain('[USAGE AUDIT] jump: team CE used 300M tokens in the last 24h, 3x its 7-day daily average (100M)');
		expect(h.sent[0].text).toContain('--since 24h --text');
		expect(h.sent[0].text).toContain('--since 7d --text');
		h.advance(HOUR); // check not due yet
		expect((await h.tick()).jumps).toEqual([]);
		h.advance(C.JUMP_CHECK_INTERVAL_MS); // due, but within the cooldown
		expect((await h.tick()).jumps).toEqual([]);
		h.advance(C.JUMP_COOLDOWN_MS);
		expect((await h.tick()).jumps).toEqual(['ce']);
	});

	it('forgets teams that are gone', async () => {
		const h = harness([team('ce')], {});
		await h.tick();
		expect(Object.keys(h.state().teams)).toEqual(['ce']);
		const h2 = harness([], {});
		await h2.tick();
		expect(h2.state().teams).toEqual({});
	});
});

describe('helpers', () => {
	it('computes a jump ratio only above the floor and the multiplier', () => {
		expect(jumpRatio({ last24h: 300_000_000, prevDays: 700_000_000 })).toBe(3);
		expect(jumpRatio({ last24h: 200_000_000, prevDays: 700_000_000 })).toBeNull(); // exactly 2x
		expect(jumpRatio({ last24h: C.JUMP_MIN_TOKENS - 1, prevDays: 7 })).toBeNull();
		expect(jumpRatio({ last24h: 300_000_000, prevDays: 0 })).toBeNull(); // no baseline
	});

	it('sums ledger events per team: last 24h and the days before', () => {
		const now = Date.parse('2026-12-08T00:00:00Z');
		const events: Array<[string, number, number]> = [
			['ce-dev', now - HOUR, 10],
			['ce-lead', now - 2 * DAY, 5],
			['ce-dev', now - 9 * DAY, 1000], // too old
			['stranger', now - HOUR, 99],
			['tt-lead', now - 3 * DAY, 7],
		];
		const visit = jest.fn((fn: (s: string, at: number, t: number) => void, _since: Date) => events.forEach(([s, at, t]) => fn(s, at, t)));
		const out = teamUsageFromEvents([team('ce'), team('tt')], visit, now);
		expect(out.get('ce')).toEqual({ last24h: 10, prevDays: 5 });
		expect(out.get('tt')).toEqual({ last24h: 0, prevDays: 7 });
		expect(visit.mock.calls[0][1]).toEqual(new Date(now - 8 * DAY));
	});

	it('writes messages that start with the prefix and ask for one owner line only when something changed', () => {
		const w = weeklyMessage('CE', 500_000_000, '/s');
		expect(w.startsWith('[USAGE AUDIT] Weekly')).toBe(true);
		expect(w).toContain('bash /s/usage-audit/execute.sh --since 7d --text');
		expect(w).toContain('--adopt <proposal id>');
		expect(w).toContain('ONE short line with `reply`');
		expect(w).toContain('If nothing changed, send nothing.');
		expect(jumpMessage('CE', { last24h: 3, prevDays: 7 }, 3, '/s')).toMatch(/^\[USAGE AUDIT\] jump: team CE/);
	});
});
