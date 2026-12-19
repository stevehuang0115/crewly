/**
 * Tests for runtime-fallback settings validation and labels.
 */

import {
	RuntimeFallbackSettingsError,
	applySettingsPatch,
	defaultRuntimeFallbackSettings,
	isKnownRuntimeTarget,
	normalizeSettings,
	resolveChainWithSources,
	runtimeLabel,
	runtimeOrderFor,
	runtimeShortLabel,
} from './runtime-fallback.types.js';

describe('runtime fallback settings', () => {
	it('defaults to claude-code → crewly-agent → antigravity-cli', () => {
		expect(defaultRuntimeFallbackSettings()).toMatchObject({
			enabled: true,
			chain: ['claude-code', 'crewly-agent', 'antigravity-cli'],
			memberChains: {},
			orcFollows: true,
			crewlyAgentModel: 'deepseek/deepseek-flash',
			probeIntervalMinutes: 15,
		});
	});

	it('applies a valid patch and drops duplicate chain entries', () => {
		const next = applySettingsPatch(defaultRuntimeFallbackSettings(), {
			chain: ['codex-cli', 'antigravity-cli', 'codex-cli'],
			orcFollows: false,
			memberChains: { m1: ['antigravity-cli'], m2: [] },
			probeIntervalMinutes: 30,
		});
		expect(next.chain).toEqual(['codex-cli', 'antigravity-cli']);
		expect(next.orcFollows).toBe(false);
		expect(next.memberChains).toEqual({ m1: ['antigravity-cli'] });
		expect(next.probeIntervalMinutes).toBe(30);
	});

	it.each([
		[{ chain: ['claude-code', 'nope'] }],
		[{ chain: 'claude-code' }],
		[{ enabled: 'yes' }],
		[{ memberChains: { m1: ['bad'] } }],
		[{ crewlyAgentModel: 'deepseek chat' }],
		[{ probeIntervalMinutes: 1 }],
		[null],
		[['claude-code']],
	])('rejects an invalid patch %j', (patch) => {
		expect(() => applySettingsPatch(defaultRuntimeFallbackSettings(), patch)).toThrow(RuntimeFallbackSettingsError);
	});

	it('normalizes stored settings field by field, keeping defaults for bad fields', () => {
		const s = normalizeSettings({ chain: ['antigravity-cli'], probeIntervalMinutes: 'x', orcFollows: false });
		expect(s.chain).toEqual(['antigravity-cli']);
		expect(s.probeIntervalMinutes).toBe(15);
		expect(s.orcFollows).toBe(false);
		expect(normalizeSettings(undefined)).toEqual(defaultRuntimeFallbackSettings());
	});
});

describe('labels', () => {
	it('calls a DeepSeek Crewly Agent "DeepSeek"', () => {
		expect(runtimeLabel('crewly-agent', 'deepseek/deepseek-chat')).toBe('DeepSeek');
		expect(runtimeLabel('crewly-agent', 'google/gemini-3-flash-preview')).toBe('Crewly Agent');
		expect(runtimeLabel('claude-code')).toBe('Claude Code');
		expect(runtimeShortLabel('claude-code')).toBe('Claude');
		expect(runtimeLabel('mystery')).toBe('mystery');
	});
});

describe('Claude Code accounts in chains (#942)', () => {
	it('accepts account entries of runtimes that have accounts, and refuses others', () => {
		expect(isKnownRuntimeTarget('claude-code@work')).toBe(true);
		expect(isKnownRuntimeTarget('codex-cli@work')).toBe(true);
		expect(isKnownRuntimeTarget('antigravity-cli@work')).toBe(true);
		expect(isKnownRuntimeTarget('crewly-agent@ds2')).toBe(true);
		expect(isKnownRuntimeTarget('antigravity-cli@api')).toBe(true);
		expect(isKnownRuntimeTarget('opencode-cli@work')).toBe(false);
		expect(isKnownRuntimeTarget('codex-cli@api')).toBe(false);
		expect(isKnownRuntimeTarget('claude-code@../x')).toBe(false);
		const next = applySettingsPatch(defaultRuntimeFallbackSettings(), { chain: ['claude-code', 'claude-code@work', 'claude-code@work', 'crewly-agent'] });
		expect(next.chain).toEqual(['claude-code', 'claude-code@work', 'crewly-agent']);
		expect(() => applySettingsPatch(defaultRuntimeFallbackSettings(), { chain: ['claude-code@Bad Name'] })).toThrow(RuntimeFallbackSettingsError);
		expect(applySettingsPatch(defaultRuntimeFallbackSettings(), { memberChains: { m1: ['claude-code@b'] } }).memberChains).toEqual({ m1: ['claude-code@b'] });
	});

	it('labels an account', () => {
		expect(runtimeLabel('claude-code@work')).toBe('Claude Code (work)');
		expect(runtimeShortLabel('claude-code@work')).toBe('Claude (work)');
	});
});

describe('per-runtime orders', () => {
	const base = (patch: Record<string, unknown> = {}) =>
		applySettingsPatch(defaultRuntimeFallbackSettings(), { chain: ['claude-code', 'claude-code@work', 'antigravity-cli', 'antigravity-cli@api', 'crewly-agent'], ...patch });

	it('defaults to no own orders and continuing with the default order', () => {
		expect(defaultRuntimeFallbackSettings()).toMatchObject({ runtimeChains: {}, continueWithDefault: true });
	});

	it('accepts a runtime\'s own logins and refuses another runtime\'s', () => {
		expect(base({ runtimeChains: { 'antigravity-cli': ['antigravity-cli@api', 'antigravity-cli'] } }).runtimeChains).toEqual({
			'antigravity-cli': ['antigravity-cli@api', 'antigravity-cli'],
		});
		expect(() => base({ runtimeChains: { 'antigravity-cli': ['claude-code'] } })).toThrow(RuntimeFallbackSettingsError);
		expect(() => base({ runtimeChains: { nope: ['claude-code'] } })).toThrow(RuntimeFallbackSettingsError);
		expect(base({ runtimeChains: { 'antigravity-cli': null } }).runtimeChains).toEqual({});
	});

	it('takes a runtime\'s order from the default order when it has none (settings from before per-runtime orders)', () => {
		const s = normalizeSettings({ chain: ['antigravity-cli', 'claude-code', 'antigravity-cli@api'], sameRuntimeFirst: true });
		expect(runtimeOrderFor(s, 'antigravity-cli')).toEqual(['antigravity-cli', 'antigravity-cli@api']);
		expect(runtimeOrderFor({ ...s, sameRuntimeFirst: false }, 'antigravity-cli')).toEqual([]);
	});

	it('puts a known login the order leaves out after it', () => {
		const s = base({ runtimeChains: { 'claude-code': ['claude-code@work'] } });
		expect(runtimeOrderFor(s, 'claude-code', ['claude-code', 'claude-code@home', 'antigravity-cli'])).toEqual(['claude-code@work', 'claude-code', 'claude-code@home']);
	});

	it('resolves agent order, then runtime order, then the default order', () => {
		const s = base({ runtimeChains: { 'antigravity-cli': ['antigravity-cli@api', 'antigravity-cli'] }, memberChains: { m9: ['crewly-agent'] } });
		expect(resolveChainWithSources(s, { primary: 'antigravity-cli' })).toEqual([
			{ runtime: 'antigravity-cli@api', source: 'runtime' },
			{ runtime: 'antigravity-cli', source: 'runtime' },
			{ runtime: 'claude-code', source: 'default' },
			{ runtime: 'claude-code@work', source: 'default' },
			{ runtime: 'crewly-agent', source: 'default' },
		]);
		expect(resolveChainWithSources(s, { memberId: 'm9', primary: 'antigravity-cli' })).toEqual([{ runtime: 'crewly-agent', source: 'agent' }]);
		expect(resolveChainWithSources({ ...s, continueWithDefault: false }, { primary: 'antigravity-cli' }).map((e) => e.runtime)).toEqual(['antigravity-cli@api', 'antigravity-cli']);
		// A runtime with no order of its own still has the default order.
		expect(resolveChainWithSources({ ...s, continueWithDefault: false, sameRuntimeFirst: false }, { primary: 'codex-cli' }).map((e) => e.runtime)).toEqual(s.chain);
	});
});
