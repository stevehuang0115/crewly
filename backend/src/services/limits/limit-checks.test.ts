/**
 * Tests for the on-demand limit checks: the parsers, the runner and the store.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
	accountKeyOf,
	antigravityCheckOfUsage,
	claudeAccountOfStatus,
	claudeCheckOfStream,
	codexCheckOfAnswer,
	LimitChecker,
	LimitChecksStore,
	type LimitCheckerDeps,
} from './limit-checks.js';

const NOW = Date.parse('2027-01-01T12:00:00Z');
const LATER_S = Date.parse('2027-01-02T00:00:00Z') / 1000;
const PAST_S = Date.parse('2026-12-31T00:00:00Z') / 1000;

const event = (info: unknown): string => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info });

describe('claudeCheckOfStream', () => {
	it('reads each window as a percentage and whether the turn was allowed', () => {
		const text = ['{"type":"system","subtype":"init"}', event({ status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.01, resetsAt: LATER_S }, five_hour: { utilization: 0.4, resetsAt: LATER_S } } }), '{"type":"result"}'].join('\n');
		expect(claudeCheckOfStream(text, NOW)).toEqual({
			allowed: true,
			meters: [
				{ id: 'five_hour', usedPercent: 40, resetsAt: '2027-01-02T00:00:00.000Z' },
				{ id: 'seven_day', usedPercent: 1, resetsAt: '2027-01-02T00:00:00.000Z' },
			],
		});
	});

	it('says a refused login is not allowed, and leaves out a window that has reset', () => {
		const got = claudeCheckOfStream(event({ status: 'rejected', unifiedWindows: { seven_day: { utilization: 1, resetsAt: LATER_S }, five_hour: { utilization: 0.2, resetsAt: PAST_S } } }), NOW);
		expect(got).toEqual({ allowed: false, meters: [{ id: 'seven_day', usedPercent: 100, resetsAt: '2027-01-02T00:00:00.000Z' }] });
	});

	it('treats a warning as allowed', () => {
		expect(claudeCheckOfStream(event({ status: 'allowed_warning', unifiedWindows: {} }), NOW)).toEqual({ allowed: true, meters: [] });
	});

	it('is null when the stream says nothing about limits', () => {
		expect(claudeCheckOfStream('{"type":"result"}\nnot json "rate_limit_event"', NOW)).toBeNull();
	});
});

describe('claudeAccountOfStatus', () => {
	it('gives the plan and a hash of the account, never the address', () => {
		const got = claudeAccountOfStatus(JSON.stringify({ loggedIn: true, email: 'Owner@Example.com', orgId: 'org-1', planTier: 'max_20x', subscriptionType: 'max' }));
		expect(got).toEqual({ plan: 'max_20x', accountKey: accountKeyOf('owner@example.com', 'org-1') });
		expect(JSON.stringify(got)).not.toContain('example');
	});

	it('is empty when signed out or unreadable', () => {
		expect(claudeAccountOfStatus(JSON.stringify({ loggedIn: false, email: 'a@b.c' }))).toEqual({});
		expect(claudeAccountOfStatus('Not logged in')).toEqual({});
	});
});

describe('accountKeyOf', () => {
	it('is the same for the same account and differs for another', () => {
		expect(accountKeyOf('a@b.c', 'org')).toBe(accountKeyOf(' A@B.C ', 'org'));
		expect(accountKeyOf('a@b.c', 'org')).not.toBe(accountKeyOf('x@b.c', 'org'));
		expect(accountKeyOf('a@b.c')).toMatch(/^[0-9a-f]{12}$/);
		expect(accountKeyOf(undefined, '')).toBeUndefined();
	});
});

describe('codexCheckOfAnswer', () => {
	const answer = (over: Record<string, unknown> = {}) => ({
		ordinaryUsageAllowed: true,
		accountId: 'acct-1',
		rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: LATER_S }, secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: LATER_S }, planType: 'plus', rateLimitReachedType: null, ...over },
	});

	it('reads both windows, the plan and a hash of the account', () => {
		expect(codexCheckOfAnswer(answer(), NOW)).toEqual({
			allowed: true,
			plan: 'plus',
			accountKey: accountKeyOf('acct-1'),
			meters: [
				{ id: 'five_hour', usedPercent: 12, resetsAt: '2027-01-02T00:00:00.000Z' },
				{ id: 'seven_day', usedPercent: 3, resetsAt: '2027-01-02T00:00:00.000Z' },
			],
		});
	});

	it('is not allowed once a limit is reached', () => {
		expect(codexCheckOfAnswer(answer({ rateLimitReachedType: 'secondary' }), NOW)?.allowed).toBe(false);
	});

	it('is null without limits', () => {
		expect(codexCheckOfAnswer(null, NOW)).toBeNull();
		expect(codexCheckOfAnswer({ accountId: 'x' }, NOW)).toBeNull();
	});
});

describe('antigravityCheckOfUsage', () => {
	const usage = (groups: unknown): string => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
	const bucket = (id: string, window: string, left: number) => ({ id, window, remaining_fraction: left, reset_time: '2027-01-02T00:00:00Z' });

	it('reads what is used of each window, per group of models', () => {
		const text = usage([
			{ name: 'Gemini Models', buckets: [bucket('gemini-weekly', 'weekly', 0.13), bucket('gemini-5h', 'five_hour', 0.97)] },
			{ name: 'Claude and GPT models', buckets: [bucket('other-weekly', 'weekly', 1)] },
		]);
		expect(antigravityCheckOfUsage(text, NOW)).toEqual({
			allowed: true,
			meters: [
				{ id: 'seven_day', usedPercent: 87, resetsAt: '2027-01-02T00:00:00.000Z', label: 'Gemini Models' },
				{ id: 'five_hour', usedPercent: 3, resetsAt: '2027-01-02T00:00:00.000Z', label: 'Gemini Models' },
				{ id: 'seven_day', usedPercent: 0, resetsAt: '2027-01-02T00:00:00.000Z', label: 'Claude and GPT models' },
			],
		});
	});

	it('is not allowed when every window is used up', () => {
		expect(antigravityCheckOfUsage(usage([{ name: 'Gemini Models', buckets: [bucket('w', 'weekly', 0)] }]), NOW)?.allowed).toBe(false);
	});

	it('is null for anything else', () => {
		expect(antigravityCheckOfUsage('Not signed in', NOW)).toBeNull();
		expect(antigravityCheckOfUsage(usage([]), NOW)).toBeNull();
		expect(antigravityCheckOfUsage(usage([{ name: 'G', buckets: [bucket('x', 'monthly', 0.5)] }]), NOW)).toBeNull();
	});
});

describe('LimitChecker', () => {
	const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
	function deps(over: Partial<LimitCheckerDeps> = {}): LimitCheckerDeps {
		return {
			run: jest.fn(async () => ok('')) as unknown as LimitCheckerDeps['run'],
			askCodex: jest.fn(async () => null),
			resolve: (command) => `/bin/${command}`,
			scratchDir: path.join(os.tmpdir(), 'crewly-limit-check-test'),
			now: () => NOW,
			...over,
		};
	}

	it('asks Codex for its rate limits with the login env', async () => {
		const askCodex = jest.fn(async () => ({ rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: LATER_S } } }));
		const got = await new LimitChecker(deps({ askCodex })).codex({ CODEX_HOME: '/x' });
		expect(askCodex).toHaveBeenCalledWith('/bin/codex', 'account/rateLimits/read', expect.objectContaining({ env: { CODEX_HOME: '/x' } }));
		expect(got).toEqual({ at: '2027-01-01T12:00:00.000Z', meters: [{ id: 'five_hour', usedPercent: 5, resetsAt: '2027-01-02T00:00:00.000Z' }] });
	});

	it('runs `agy usage --json`', async () => {
		const run = jest.fn(async () => ok(JSON.stringify({ command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'w', window: 'weekly', remaining_fraction: 0.5, reset_time: '2027-01-02T00:00:00Z' }] }] } } })));
		const got = await new LimitChecker(deps({ run: run as unknown as LimitCheckerDeps['run'] })).antigravity({});
		expect(run.mock.calls[0]?.slice(0, 2)).toEqual(['/bin/agy', ['usage', '--json']]);
		expect(got?.meters).toEqual([{ id: 'seven_day', usedPercent: 50, resetsAt: '2027-01-02T00:00:00.000Z', label: 'Gemini Models' }]);
	});

	it('runs one Claude Code turn and reads the account next to it', async () => {
		const run = jest.fn(async (_bin: string, args: readonly string[]) =>
			args[0] === 'auth'
				? ok(JSON.stringify({ loggedIn: true, email: 'a@b.c', orgId: 'o', planTier: 'max_5x' }))
				: ok(event({ status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: LATER_S } } })),
		);
		const got = await new LimitChecker(deps({ run: run as unknown as LimitCheckerDeps['run'] })).claude({});
		expect(got).toEqual({ at: '2027-01-01T12:00:00.000Z', allowed: true, plan: 'max_5x', accountKey: accountKeyOf('a@b.c', 'o'), meters: [{ id: 'seven_day', usedPercent: 50, resetsAt: '2027-01-02T00:00:00.000Z' }] });
		expect(run.mock.calls.some(([, args]) => args.includes('stream-json') && args.includes('haiku'))).toBe(true);
	});

	it('is null when the program is missing or says nothing', async () => {
		const missing = new LimitChecker(deps({ resolve: () => null }));
		expect(await missing.codex({})).toBeNull();
		expect(await missing.antigravity({})).toBeNull();
		expect(await missing.claude({})).toBeNull();
		const silent = new LimitChecker(deps());
		expect(await silent.codex({})).toBeNull();
		expect(await silent.antigravity({})).toBeNull();
		expect(await silent.claude({})).toBeNull();
	});
});

describe('LimitChecksStore', () => {
	it('keeps new checks over old ones and forgets checks that are too old', async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), 'crewly-limit-checks-'));
		try {
			const store = new LimitChecksStore(home);
			expect(await store.all()).toEqual({});
			const now = new Date().toISOString();
			await store.merge({ 'codex-cli': { at: now, meters: [], plan: 'plus' }, old: { at: '2020-01-01T00:00:00.000Z', meters: [] } });
			await store.merge({ 'antigravity-cli': { at: now, meters: [] } });
			expect(Object.keys(await store.all()).sort()).toEqual(['antigravity-cli', 'codex-cli']);
			expect((await store.all())['codex-cli']?.plan).toBe('plus');
		} finally {
			await fs.rm(home, { recursive: true, force: true });
		}
	});
});
