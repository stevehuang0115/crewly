import { RUNTIME_TYPES } from '../../constants.js';
import { setRuntimeFallbackHooks, type RuntimeFallbackHooks } from '../runtime-fallback/effective-runtime.js';
import { ANTIGRAVITY_API_KEY_LOGIN, antigravityStreamLogin, StreamLoginRegistry } from './stream-login-registry.js';

/** Hooks where each session runs on a given target. */
function hooksWith(targets: Record<string, string>): RuntimeFallbackHooks {
	return {
		effectiveRuntime: (_s: string, configured: string) => configured,
		accountFor: () => null,
		targetFor: (s: string) => targets[s] ?? null,
		antigravityApiKeyFor: (s: string) => targets[s] === 'antigravity-cli@api',
		runtimeAccountFor: (s: string) => {
			const t = targets[s];
			if (!t || !t.includes('@') || t.endsWith('@api')) return null;
			const [runtime, account] = t.split('@');
			return { runtime, account };
		},
		beforeDelivery: () => 'deliver',
		reportOutput: () => false,
		takeKickoffNote: () => null,
	} as unknown as RuntimeFallbackHooks;
}

afterEach(() => setRuntimeFallbackHooks(null));

describe('antigravityStreamLogin', () => {
	it('is the Google login unless the agent was moved', () => {
		expect(antigravityStreamLogin('a')).toBe('');
		setRuntimeFallbackHooks(hooksWith({ b: 'antigravity-cli@api', c: 'antigravity-cli@work', d: 'claude-code@main' }));
		expect(antigravityStreamLogin('a')).toBe('');
		expect(antigravityStreamLogin('b')).toBe(ANTIGRAVITY_API_KEY_LOGIN);
		expect(antigravityStreamLogin('c')).toBe('work');
		expect(antigravityStreamLogin('d')).toBe('');
		expect(RUNTIME_TYPES.ANTIGRAVITY_CLI).toBe('antigravity-cli');
	});
});

describe('StreamLoginRegistry', () => {
	it('reuses a process only on the login the agent should be on now', () => {
		const reg = new StreamLoginRegistry();
		reg.started('lyra', '');
		expect(reg.canReuse('lyra', '')).toBe(true);
		// Moved to the Gemini API key while the old process is still up: start it again.
		expect(reg.canReuse('lyra', ANTIGRAVITY_API_KEY_LOGIN)).toBe(false);
		reg.started('lyra', ANTIGRAVITY_API_KEY_LOGIN);
		expect(reg.canReuse('lyra', ANTIGRAVITY_API_KEY_LOGIN)).toBe(true);
		// Back on the Google login once it has usage again.
		expect(reg.canReuse('lyra', '')).toBe(false);
		expect(reg.canReuse('lyra', 'work')).toBe(false);
	});

	it('treats a process it never saw as started on the default login', () => {
		const reg = new StreamLoginRegistry();
		expect(reg.canReuse('x', '')).toBe(true);
		expect(reg.canReuse('x', 'work')).toBe(false);
		reg.started('x', 'work');
		reg.stopped('x');
		expect(reg.canReuse('x', 'work')).toBe(false);
	});
});
