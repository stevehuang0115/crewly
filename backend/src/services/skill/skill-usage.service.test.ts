/**
 * Tests for skill usage counts: one run per agent and skill per minute,
 * per-day totals, the team filter, persistence and pruning.
 */

import { SKILL_USAGE_CONSTANTS as U } from '../../constants.js';
import { SkillUsageService, validSkillName, type SkillUsageFile } from './skill-usage.service.js';

const DAY = 24 * 60 * 60 * 1000;

function harness(start = Date.parse('2026-12-09T12:00:00Z'), initial: SkillUsageFile | null = null) {
	let now = start;
	let stored: SkillUsageFile | null = initial;
	let writes = 0;
	const make = (): SkillUsageService =>
		new SkillUsageService({
			file: '/h/skill-usage.json',
			read: async () => (stored ? (JSON.parse(JSON.stringify(stored)) as SkillUsageFile) : null),
			write: async (_f, data) => {
				stored = JSON.parse(JSON.stringify(data)) as SkillUsageFile;
				writes += 1;
			},
			now: () => now,
		});
	return { make, advance: (ms: number) => (now += ms), now: () => now, stored: () => stored, writes: () => writes };
}

describe('validSkillName', () => {
	it('accepts a folder name and nothing else', () => {
		expect(validSkillName('find-skill')).toBe('find-skill');
		expect(validSkillName(' gh-acme-skills-pdf ')).toBe('gh-acme-skills-pdf');
		for (const bad of ['', '_common', '../x', 'a b', 'a/b', 'x'.repeat(U.MAX_NAME_LENGTH + 1), undefined, 3]) expect(validSkillName(bad)).toBeNull();
	});
});

describe('SkillUsageService', () => {
	it('counts several calls of one script run once, and a later run again', async () => {
		const h = harness();
		const svc = h.make();
		expect(await svc.record('reply', 'dev-1')).toBe(true);
		expect(await svc.record('reply', 'dev-1')).toBe(false);
		h.advance(U.RUN_WINDOW_MS - 1);
		expect(await svc.record('reply', 'dev-1')).toBe(false);
		expect(await svc.record('reply', 'dev-2')).toBe(true); // another agent is another run
		h.advance(2);
		expect(await svc.record('reply', 'dev-1')).toBe(true);
		expect(await svc.record('../etc', 'dev-1')).toBe(false);
		const [reply] = await svc.summary(h.now() - DAY);
		expect(reply).toEqual(expect.objectContaining({ skill: 'reply', runs: 3, sessions: ['dev-1', 'dev-2'] }));
	});

	it('summarizes a window, most used first, and can keep to one team', async () => {
		const h = harness();
		const svc = h.make();
		await svc.record('old-skill', 'dev-1');
		h.advance(20 * DAY);
		await svc.record('reply', 'dev-1');
		await svc.record('generate-pdf', 'other-team');
		h.advance(2 * 60_000);
		await svc.record('reply', 'dev-1');
		const all = await svc.summary(h.now() - 14 * DAY);
		expect(all.map((s) => [s.skill, s.runs])).toEqual([
			['reply', 2],
			['generate-pdf', 1],
		]);
		const team = await svc.summary(h.now() - 14 * DAY, new Set(['dev-1']));
		expect(team.map((s) => s.skill)).toEqual(['reply']);
		expect(await svc.lastUsedAt('old-skill')).toBe(h.now() - 20 * DAY - 2 * 60_000);
		expect(await svc.lastUsedAt('never')).toBeNull();
	});

	it('persists across a restart and drops days older than the retention', async () => {
		const h = harness();
		const a = h.make();
		await a.record('reply', 'dev-1');
		await a.flush();
		expect(h.writes()).toBe(1);
		h.advance((U.KEEP_DAYS + 1) * DAY);
		const b = h.make();
		expect(await b.lastUsedAt('reply')).not.toBeNull();
		await b.record('generate-pdf', 'dev-1');
		await b.flush();
		expect(Object.keys(h.stored()?.skills ?? {})).toEqual(['generate-pdf']);
	});

	it('remembers when recording started, across restarts', async () => {
		const h = harness();
		const a = h.make();
		const since = await a.recordingSince();
		expect(since).toBe(h.now());
		await a.flush();
		h.advance(5 * DAY);
		expect(await h.make().recordingSince()).toBe(since);
	});

	it('starts empty from a missing or broken file', async () => {
		const svc = harness(Date.now(), { skills: null } as unknown as SkillUsageFile).make();
		expect(await svc.summary(0)).toEqual([]);
		expect(await svc.record('reply', undefined)).toBe(true);
		expect((await svc.summary(0))[0].sessions).toEqual([U.UNKNOWN_SESSION]);
	});
});
