/**
 * Tests for the cached Limits view.
 */

import { getRuntimeFallbackService } from '../runtime-fallback/runtime-fallback.service.js';
import { LimitsService } from './limits.service.js';
import type { LimitCheck } from './limit-checks.js';
import { clearLimitsCache, limitsView, runLimitChecks, type CheckLimitsDeps } from './limits.wiring.js';

jest.mock('../runtime-fallback/runtime-fallback.service.js', () => ({ getRuntimeFallbackService: jest.fn() }));

describe('limitsView', () => {
	it('is built again as soon as the order or a login changed, and kept otherwise', async () => {
		let revision = 1;
		(getRuntimeFallbackService as jest.Mock).mockReturnValue({ revision: () => revision, snapshot: jest.fn() });
		const build = jest.spyOn(LimitsService.prototype, 'view').mockImplementation(async () => ({ checkedAt: String(revision), groups: [] }));
		clearLimitsCache();
		try {
			expect((await limitsView()).checkedAt).toBe('1');
			await limitsView();
			expect(build).toHaveBeenCalledTimes(1);
			revision = 2;
			expect((await limitsView()).checkedAt).toBe('2');
			expect(build).toHaveBeenCalledTimes(2);
		} finally {
			build.mockRestore();
			clearLimitsCache();
		}
	});
});

describe('runLimitChecks', () => {
	const check = (allowed: boolean): LimitCheck => ({ at: '2027-01-01T12:00:00.000Z', meters: [], allowed });
	function deps(over: Partial<CheckLimitsDeps> = {}): CheckLimitsDeps & { merged: Array<Record<string, LimitCheck>> } {
		const merged: Array<Record<string, LimitCheck>> = [];
		return {
			merged,
			targets: async () => ['claude-code', 'claude-code@work', 'codex-cli', 'antigravity-cli', 'crewly-agent'],
			checker: { claude: jest.fn(async () => check(true)), codex: jest.fn(async () => check(true)), antigravity: jest.fn(async () => null) },
			envOf: (target) => ({ TARGET: target }),
			store: { merge: async (c) => void merged.push(c) },
			marked: async () => [],
			provenBack: jest.fn(async () => true),
			recheck: jest.fn(async () => false),
			changed: jest.fn(),
			...over,
		};
	}

	it('asks Codex and Antigravity without spending, and leaves Claude Code alone', async () => {
		const d = deps();
		const found = await runLimitChecks({ spend: false }, d);
		expect(d.checker.claude).not.toHaveBeenCalled();
		expect(d.checker.codex).toHaveBeenCalledWith({ TARGET: 'codex-cli' });
		expect(d.checker.antigravity).toHaveBeenCalledWith({ TARGET: 'antigravity-cli' });
		expect(Object.keys(found)).toEqual(['codex-cli']);
		expect(d.merged).toEqual([found]);
		expect(d.changed).toHaveBeenCalled();
	});

	it('asks every Claude Code login too when the owner asked', async () => {
		const d = deps();
		const found = await runLimitChecks({ spend: true }, d);
		expect(d.checker.claude).toHaveBeenCalledTimes(2);
		expect(Object.keys(found).sort()).toEqual(['claude-code', 'claude-code@work', 'codex-cli']);
	});

	it('brings back a marked login the vendor says works, and no other', async () => {
		const d = deps({
			marked: async () => ['claude-code@work', 'codex-cli', 'antigravity-cli'],
			checker: { claude: jest.fn(async () => check(true)), codex: jest.fn(async () => check(false)), antigravity: jest.fn(async () => null) },
		});
		await runLimitChecks({ spend: true }, d);
		expect((d.provenBack as jest.Mock).mock.calls).toEqual([['claude-code@work']]);
		// Codex answered "not allowed": it stays. Antigravity gave no answer: it is probed.
		expect((d.recheck as jest.Mock).mock.calls).toEqual([['antigravity-cli']]);
	});

	it('probes a marked API key when the owner asked, never on the timer', async () => {
		const asked = deps({ marked: async () => ['claude-code@key'] });
		await runLimitChecks({ spend: true }, asked);
		expect((asked.recheck as jest.Mock).mock.calls).toEqual([['claude-code@key']]);
		const timer = deps({ marked: async () => ['claude-code@key'] });
		await runLimitChecks({ spend: false }, timer);
		expect(timer.recheck).not.toHaveBeenCalled();
	});

	it('asks about one login only when it is named, marked or not, and says what the press came to', async () => {
		const said = jest.fn();
		const d = deps({ marked: async () => ['claude-code@work', 'claude-code@key'], said });
		const found = await runLimitChecks({ spend: true, only: 'claude-code@work' }, d);
		expect(Object.keys(found)).toEqual(['claude-code@work']);
		expect((d.checker.claude as jest.Mock).mock.calls).toEqual([[{ TARGET: 'claude-code@work' }]]);
		expect(d.checker.codex).not.toHaveBeenCalled();
		expect((d.provenBack as jest.Mock).mock.calls).toEqual([['claude-code@work']]);
		expect(d.recheck).not.toHaveBeenCalled();
		expect(said).toHaveBeenCalledWith({ only: 'claude-code@work', answered: ['claude-code@work'], back: ['claude-code@work'] });

		// An API key is no subscription the programs report on: naming it probes it.
		const key = deps({ marked: async () => ['claude-code@work', 'claude-code@key'], recheck: jest.fn(async () => true), said });
		expect(await runLimitChecks({ spend: true, only: 'claude-code@key' }, key)).toEqual({});
		expect(key.checker.claude).not.toHaveBeenCalled();
		expect((key.recheck as jest.Mock).mock.calls).toEqual([['claude-code@key']]);
		expect(said).toHaveBeenLastCalledWith({ only: 'claude-code@key', answered: [], back: ['claude-code@key'] });
	});

	it('says nothing in the log for the timer\'s rounds', async () => {
		const said = jest.fn();
		await runLimitChecks({ spend: false }, deps({ said }));
		expect(said).not.toHaveBeenCalled();
	});

	it('stores nothing when no program answered', async () => {
		const d = deps({ checker: { claude: jest.fn(async () => null), codex: jest.fn(async () => null), antigravity: jest.fn(async () => null) } });
		expect(await runLimitChecks({ spend: true }, d)).toEqual({});
		expect(d.merged).toEqual([]);
	});
});
