/**
 * Tests for the nightly team retro: the nightly slot (spread, persisted,
 * skipped when late or when the team did not work), the digest, and the
 * message. The clock is a plain number the tests move.
 */

import { TEAM_RETRO_CONSTANTS as C } from '../../constants.js';
import type { Team, TeamMember } from '../../types/index.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import type { TeamTierReport } from '../model-tiers/tier-usage-report.js';
import {
	buildRetroDigest,
	currentNightSlot,
	nightLabel,
	nightOffset,
	recurringWork,
	retroMessage,
	sentBackLines,
	TeamRetroService,
	workKind,
	type RetroDigestInput,
	type RetroState,
	type TeamRetroDeps,
} from './team-retro.service.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const m = (over: Partial<TeamMember>) => ({ id: 'x', name: 'X', sessionName: 'x', role: 'developer', agentStatus: 'active', workingStatus: 'idle', ...over }) as TeamMember;
const team = (id: string, over: Partial<Team> = {}): Team =>
	({
		id,
		name: id.toUpperCase(),
		leaderIds: [`${id}-lead`],
		projectIds: [],
		members: [m({ id: `${id}-lead`, name: 'Lead', sessionName: `${id}-lead`, role: 'team-leader' }), m({ id: `${id}-dev`, name: 'Dev', sessionName: `${id}-dev` })],
		...over,
	}) as Team;
const report = (t: Team): TeamTierReport => ({ teamId: t.id, teamName: t.name, windowDays: 7, from: '', to: '', rows: [], totalCostUsd: 0, tierMaps: {} });
const wi = (over: Partial<WorkItem>): WorkItem => ({ id: 'w', type: 'task', title: 'T', status: 'done', createdAt: new Date(0).toISOString(), ...over }) as WorkItem;
const paths = { digest: '/r/digest.md', draft: '/r/draft.md', decisions: '/r/decisions.md' };

/** Local noon of a fixed day: every team's slot of that day (01:00–04:00) is behind it. */
const NOON = new Date(2026, 11, 8, 12, 0, 0, 0).getTime();

function harness(teams: Team[], tokens: Record<string, number>, start = NOON) {
	let now = start;
	let state: RetroState = { teams: {} };
	const sent: Array<{ session: string; text: string; key: string }> = [];
	const digests: Array<{ teamId: string; night: string; markdown: string }> = [];
	let deliverOk = true;
	let enabled = true;
	const deps: TeamRetroDeps = {
		teams: async () => teams,
		tokens24h: async () => new Map(Object.entries(tokens)),
		gather: async (t, night, nowMs): Promise<RetroDigestInput> => ({ team: t, night, nowMs, report: report(t), workItems: [], sops: [], sopsDir: '/sops', learningFiles: [] }),
		writeDigest: async (t, night, markdown) => {
			digests.push({ teamId: t.id, night, markdown });
			return paths;
		},
		deliver: async (session, text, key) => {
			if (deliverOk) sent.push({ session, text, key });
			return deliverOk;
		},
		readState: async () => JSON.parse(JSON.stringify(state)) as RetroState,
		writeState: async (s) => {
			state = JSON.parse(JSON.stringify(s)) as RetroState;
		},
		enabled: async () => enabled,
		tlSkillsPath: '/skills/team-leader',
		agentSkillsPath: '/skills/agent/core',
		now: () => now,
	};
	return {
		/** A new service each time: proves state is read from the store, as after a restart. */
		tick: () => new TeamRetroService(deps).tick(),
		advance: (ms: number) => {
			now += ms;
		},
		setNow: (ms: number) => {
			now = ms;
		},
		now: () => now,
		sent,
		digests,
		state: () => state,
		setDeliverOk: (v: boolean) => {
			deliverOk = v;
		},
		setEnabled: (v: boolean) => {
			enabled = v;
		},
	};
}

/** Tick once to register the teams, then move to just after the team's next slot. */
async function toNextSlot(h: ReturnType<typeof harness>, teamId: string): Promise<number> {
	await h.tick();
	const next = currentNightSlot(teamId, h.now() + DAY);
	h.setNow(next + 5 * 60_000);
	return next;
}

describe('nightly slot', () => {
	it('is between the night start hour and start + spread, local time, and stable per team', () => {
		for (const id of ['a', 'b', 'team-with-a-long-id']) {
			const slot = currentNightSlot(id, NOON);
			const start = new Date(NOON);
			start.setHours(C.NIGHT_START_HOUR, 0, 0, 0);
			expect(slot).toBeGreaterThanOrEqual(start.getTime());
			expect(slot).toBeLessThan(start.getTime() + C.NIGHT_SPREAD_MS);
			expect(nightOffset(id)).toBe(nightOffset(id));
			expect(currentNightSlot(id, slot)).toBe(slot);
		}
	});

	it("before today's slot, the current slot is yesterday's", () => {
		const today = currentNightSlot('a', NOON);
		const before = currentNightSlot('a', today - 1);
		expect(before).toBeLessThan(today);
		expect(nightLabel(before)).toBe('2026-12-07');
		expect(nightLabel(today)).toBe('2026-12-08');
	});
});

describe('TeamRetroService', () => {
	const big = C.MIN_TOKENS_24H * 2;

	it('waits for the first slot after a team is first seen, then sends one retro to the lead', async () => {
		const h = harness([team('a')], { a: big });
		expect(await h.tick()).toEqual([]);
		expect(h.sent).toHaveLength(0);
		const slot = await toNextSlot(h, 'a');
		expect(await h.tick()).toEqual(['a']);
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0].session).toBe('a-lead');
		expect(h.sent[0].key).toBe(`${C.SUPERSEDE_KEY_PREFIX}a`);
		expect(h.sent[0].text.startsWith(C.MESSAGE_PREFIX)).toBe(true);
		expect(h.digests).toEqual([expect.objectContaining({ teamId: 'a', night: nightLabel(slot) })]);
		// The same night is not sent twice, also after a restart.
		h.advance(HOUR);
		expect(await h.tick()).toEqual([]);
		expect(h.sent).toHaveLength(1);
		// The next night is.
		h.advance(DAY);
		expect(await h.tick()).toEqual(['a']);
		expect(h.sent).toHaveLength(2);
	});

	it('sends nothing, and writes no digest, for a team that did not work', async () => {
		const h = harness([team('a')], { a: C.MIN_TOKENS_24H - 1 });
		await toNextSlot(h, 'a');
		expect(await h.tick()).toEqual([]);
		expect(h.sent).toHaveLength(0);
		expect(h.digests).toHaveLength(0);
		expect(h.state().teams.a.slotAt).toBeDefined();
	});

	it('skips a night missed by more than the late limit instead of sending it during the day', async () => {
		const h = harness([team('a')], { a: big });
		const slot = await toNextSlot(h, 'a');
		h.setNow(slot + C.MAX_LATE_MS + 60_000);
		expect(await h.tick()).toEqual([]);
		expect(h.sent).toHaveLength(0);
		expect(h.state().teams.a.slotAt).toBe(slot);
	});

	it('retries a failed delivery on the next tick', async () => {
		const h = harness([team('a')], { a: big });
		await toNextSlot(h, 'a');
		h.setDeliverOk(false);
		expect(await h.tick()).toEqual([]);
		h.setDeliverOk(true);
		h.advance(30 * 60_000);
		expect(await h.tick()).toEqual(['a']);
	});

	it('does nothing when switched off, for a paused or archived team, or a team with no lead session', async () => {
		const noLead = team('c', { leaderIds: [], members: [m({ id: 'c-dev', sessionName: 'c-dev' })] });
		const h = harness([team('a', { paused: true } as unknown as Partial<Team>), team('b', { archived: true } as Partial<Team>), noLead, team('d')], { a: big, b: big, c: big, d: big });
		await toNextSlot(h, 'd');
		h.advance(C.NIGHT_SPREAD_MS);
		h.setEnabled(false);
		expect(await h.tick()).toEqual([]);
		h.setEnabled(true);
		expect(await h.tick()).toEqual(['d']);
	});
});

describe('digest', () => {
	const t = team('a');
	const now = NOON;
	const at = (msAgo: number): string => new Date(now - msAgo).toISOString();

	it('treats titles that differ only by numbers, dates and ids as the same kind of work', () => {
		expect(workKind('Daily report 12/07')).toBe(workKind('Daily report 12/08'));
		expect(workKind('Fix APP-12 login')).toBe(workKind('Fix APP-345 login'));
		expect(workKind('每日汇报 12-07')).toBe('每日汇报');
		expect(workKind('Write the launch post')).not.toBe(workKind('Review the launch post'));
	});

	it('lists work repeated at least the minimum number of times, by this team only', () => {
		const items = [
			wi({ id: '1', title: 'Daily report 12/05', target: 'a-dev', createdAt: at(3 * DAY) }),
			wi({ id: '2', title: 'Daily report 12/06', target: 'a-dev', createdAt: at(2 * DAY) }),
			wi({ id: '3', title: 'Daily report 12/07', target: 'a-lead', createdAt: at(DAY) }),
			wi({ id: '4', title: 'Daily report 12/07', target: 'other-team', createdAt: at(DAY) }),
			wi({ id: '5', title: 'One-off migration', target: 'a-dev', createdAt: at(DAY) }),
			wi({ id: '6', title: 'Daily report 11/01', target: 'a-dev', createdAt: at((C.RECURRING_WINDOW_DAYS + 2) * DAY) }),
		];
		expect(recurringWork(t, items, now)).toEqual([{ kind: 'daily report', count: 3, example: 'Daily report 12/07', members: ['Dev', 'Lead'] }]);
	});

	it('lists work sent back or failed in the last 24 hours with its reason', () => {
		const items = [
			wi({ id: '1', title: 'Publish post', target: 'a-dev', status: 'rejected', statusChangedAt: at(2 * HOUR), error: 'wrong\nimage' }),
			wi({ id: '2', title: 'Old failure', target: 'a-dev', status: 'failed', statusChangedAt: at(2 * DAY) }),
			wi({ id: '3', title: 'Fine', target: 'a-dev', status: 'done', statusChangedAt: at(HOUR) }),
			wi({ id: '4', title: 'Retried', target: 'a-dev', status: 'done', retryCount: 2, statusChangedAt: at(HOUR) } as Partial<WorkItem>),
		];
		expect(sentBackLines(t, items, now)).toEqual(['- Dev: "Retried" (done, retried 2x).', '- Dev: "Publish post" (rejected). Reason: wrong image']);
	});

	it('builds a digest with every section, and says so when a section is empty', () => {
		const md = buildRetroDigest({ team: t, night: '2026-12-08', nowMs: now, report: report(t), workItems: [], sops: [], sopsDir: '/h/teams/a/sops', learningFiles: [] });
		expect(md).toContain('# Team retro digest: A, night of 2026-12-08');
		expect(md).toContain('## Members');
		expect(md).toMatch(/## Sent back or failed in the last 24 hours\n\nNone\./);
		expect(md).toMatch(/## Repeated work[^\n]*\n\nNone\./);
		expect(md).toMatch(/## SOPs the team has \(\/h\/teams\/a\/sops\)\n\nNone yet\./);
		expect(md).toContain('No failure or success log exists');
		const full = buildRetroDigest({
			team: t,
			night: '2026-12-08',
			nowMs: now,
			report: report(t),
			workItems: [],
			sops: [{ name: 'pm/daily-report.md', modifiedAt: now - DAY }],
			sopsDir: '/s',
			learningFiles: ['/p/.crewly/learning/what_failed.md'],
		});
		expect(full).toContain('- pm/daily-report.md (changed 2026-12-07)');
		expect(full).toContain('- /p/.crewly/learning/what_failed.md');
	});
});

describe('digest: skills', () => {
	const t = team('a');
	const base = { team: t, night: '2026-12-08', nowMs: NOON, report: report(t), workItems: [], sops: [], sopsDir: '/s', learningFiles: [] };

	it('has no skills sections when usage is not recorded', () => {
		expect(buildRetroDigest(base)).not.toContain('## Skills');
	});

	it('lists what the team ran, idle skills as merge or retire candidates, and untracked skills as unknown', () => {
		const md = buildRetroDigest({
			...base,
			skills: {
				recordingSince: NOON - 90 * DAY,
				used: [{ skill: 'reply', runs: 12, members: ['Lead', 'Dev'] }],
				added: [
					{ id: 'old-flow', origin: 'made here', lastUsedAt: null, tracked: true },
					{ id: 'gh-acme-x', origin: 'installed', lastUsedAt: NOON - (C.SKILL_IDLE_DAYS + 5) * DAY, tracked: true },
					{ id: 'fresh', origin: 'installed', lastUsedAt: NOON - DAY, tracked: true },
					{ id: 'weekly-report', origin: 'made here', lastUsedAt: null, tracked: false },
				],
			},
		});
		expect(md).toContain('- reply: 12 run(s) (Lead, Dev)');
		expect(md).toContain('- old-flow (made here; never run)');
		expect(md).toMatch(/- gh-acme-x \(installed; last run \d{4}-\d{2}-\d{2}\)/);
		expect(md).not.toContain('- fresh');
		expect(md).toMatch(/Use is unknown for these[^\n]*\n\n- weekly-report \(made here\)/);
	});
});

describe('digest: skills, while recording is younger than the idle window', () => {
	it('says the idle list is not known yet instead of listing every skill as never run', () => {
		const t = team('a');
		const md = buildRetroDigest({
			team: t,
			night: '2026-12-08',
			nowMs: NOON,
			report: report(t),
			workItems: [],
			sops: [],
			sopsDir: '/s',
			learningFiles: [],
			skills: { recordingSince: NOON - 3 * DAY, used: [], added: [{ id: 'old-flow', origin: 'made here', lastUsedAt: null, tracked: true }] },
		});
		expect(md).toContain('Not known yet: skill use has only been recorded since 2026-12-05');
		expect(md).toContain('do not retire a skill for lack of use before then');
		expect(md).not.toContain('- old-flow');
	});
});

describe('digest: the team\'s own changes', () => {
	it('lists changes with no verdict when the ledger was read, and nothing about them otherwise', () => {
		const base = { team: team('a'), night: '2026-12-08', nowMs: NOON, report: report(team('a')), workItems: [], sops: [], sopsDir: '/s', learningFiles: [] };
		expect(buildRetroDigest(base)).not.toContain('no verdict yet');
		const md = buildRetroDigest({
			...base,
			changes: {
				open: [{ ageDays: 8, due: true, change: { id: 'c-9', at: new Date(NOON - 8 * DAY).toISOString(), kind: 'norm', target: 'handoff', path: 'norms/handoff.md', action: 'created', by: 'lead', reason: 'two send-backs', watch: 'send-backs: 2, expect 0', afterHash: 'h' } }],
				unrecorded: [],
				normCount: 3,
			},
		});
		expect(md).toContain('- DUE c-9: created norm "handoff"');
		expect(md).toContain('Watch: send-backs: 2, expect 0');
		expect(md).toContain('## Norms: 3 of');
	});
});

describe('retro message', () => {
	it('names the files, asks for a cheap drafter, and covers wiki, lessons, tiers and SOPs', () => {
		const text = retroMessage(team('a', { optimizeUsage: true } as Partial<Team>), '2026-12-08', paths, '/tl', '/core');
		expect(text.startsWith(`${C.MESSAGE_PREFIX} Nightly retro for team A (2026-12-08)`)).toBe(true);
		for (const p of [paths.digest, paths.draft, paths.decisions]) expect(text).toContain(p);
		expect(text).toContain('cheapest model');
		expect(text).toContain('/tl/wiki-review-proposals/execute.sh');
		expect(text).toContain('/core/update-team-norm/execute.sh');
		expect(text).toContain('/core/update-sop/execute.sh');
		expect(text).toContain('/core/create-skill/execute.sh');
		expect(text).toContain('/core/team-changes/execute.sh');
		expect(text).toContain('For each one marked DUE');
		expect(text).toContain('You do not need the owner for either');
		expect(text).toContain('switching off and uninstalling are the owner');
		expect(text).toContain('/tl/propose-tier-change/execute.sh --submit');
		expect(text).toContain('If nothing changed, send nothing.');
	});

	it('does not tell the lead to change tiers when "Optimize usage" is off', () => {
		const text = retroMessage(team('a'), '2026-12-08', paths, '/tl', '/core');
		expect(text).not.toContain('propose-tier-change');
		expect(text).toContain('"Optimize usage" is off');
	});
});
