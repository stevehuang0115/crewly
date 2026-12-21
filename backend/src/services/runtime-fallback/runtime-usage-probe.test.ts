/**
 * Tests for the usage probe (CLI mocked).
 */

import * as os from 'os';
import {
	classifyClaudeUsageProbe,
	classifyOpenVendorProbe,
	classifyProviderProbe,
	createRuntimeUsageProbe,
	PROBE_LEGACY_DEEPSEEK_MODELS,
	probeDeepseekModel,
	type ProbeFetch,
} from './runtime-usage-probe.js';

describe('classifyClaudeUsageProbe', () => {
	it('reads a usage limit, a normal answer and anything else', () => {
		expect(classifyClaudeUsageProbe({ code: 1, stdout: "You've hit your limit · resets 3pm (UTC)", stderr: '' })).toBe('limited');
		expect(classifyClaudeUsageProbe({ code: 0, stdout: 'OK', stderr: '' })).toBe('available');
		expect(classifyClaudeUsageProbe({ code: 1, stdout: 'Login expired · Please run /login', stderr: '' })).toBe('unknown');
		expect(classifyClaudeUsageProbe({ code: null, stdout: '', stderr: '' })).toBe('unknown');
	});

	it('reads "credit balance is too low" as limited', () => {
		expect(
			classifyClaudeUsageProbe({
				code: 1,
				stdout: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
				stderr: '',
			}),
		).toBe('limited');
	});
});

describe('classifyClaudeUsageProbe print-mode billing', () => {
	it.each([0, 1])('reads "Credit balance too low" as limited at exit %i, with or without "Add funds"', (code) => {
		expect(classifyClaudeUsageProbe({ code, stdout: 'Credit balance too low · Add funds: https://console.anthropic.com', stderr: '' })).toBe('limited');
		expect(classifyClaudeUsageProbe({ code, stdout: 'Credit balance too low', stderr: '' })).toBe('limited');
	});

	it('does not read exit 0 with an unrecognised reply as available', () => {
		expect(classifyClaudeUsageProbe({ code: 0, stdout: 'Something went wrong', stderr: '' })).toBe('unknown');
		expect(classifyClaudeUsageProbe({ code: 0, stdout: '', stderr: '' })).toBe('unknown');
	});
});

describe('createRuntimeUsageProbe', () => {
	const credentials = { harnessEnvForAgents: () => ({}) };

	it('runs one print-mode turn for Claude Code without Crewly secrets in its env', async () => {
		const run = jest.fn(async () => ({ code: 0, stdout: 'OK', stderr: '' }));
		const probe = createRuntimeUsageProbe({
			run,
			env: { PATH: '/usr/bin', CREWLY_API_TOKEN: 'secret', CLAUDECODE: '1' },
			resolveCommand: () => '/usr/local/bin/claude',
			credentials,
			scratchDir: os.tmpdir(),
		});
		await expect(probe('claude-code')).resolves.toBe('available');
		const [binary, args, opts] = run.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
		expect(binary).toBe('/usr/local/bin/claude');
		expect(args).toEqual(expect.arrayContaining(['-p', '--model', 'haiku']));
		expect(opts.env.CREWLY_API_TOKEN).toBeUndefined();
		expect(opts.env.CLAUDECODE).toBeUndefined();
	});

	it('is unsupported for runtimes without a probe, unknown for a missing binary or a crash', async () => {
		const run = jest.fn(async () => {
			throw new Error('boom');
		});
		expect(await createRuntimeUsageProbe({ run, credentials, resolveCommand: () => '/x' })('codex-cli')).toBe('unsupported');
		expect(await createRuntimeUsageProbe({ run, credentials, resolveCommand: () => null })('claude-code')).toBe('unknown');
		expect(await createRuntimeUsageProbe({ run, credentials, resolveCommand: () => '/x', scratchDir: os.tmpdir() })('claude-code')).toBe('unknown');
	});
});

describe('classifyProviderProbe', () => {
	it('reads 2xx as available, 402 / a billing error as limited, anything else as unknown', () => {
		expect(classifyProviderProbe(200, '{}')).toBe('available');
		expect(classifyProviderProbe(402, '{"error":{"message":"Insufficient Balance"}}')).toBe('limited');
		expect(classifyProviderProbe(400, '{"error":{"message":"Your credit balance is too low to access the Anthropic API."}}')).toBe('limited');
		expect(classifyProviderProbe(401, '{"error":{"message":"Authentication Fails"}}')).toBe('unknown');
		expect(classifyProviderProbe(429, 'Rate Limit Reached')).toBe('unknown');
		expect(classifyProviderProbe(500, '')).toBe('unknown');
	});
});

describe('createRuntimeUsageProbe — Crewly Agent (DeepSeek)', () => {
	function fetchReturning(status: number, body: string): jest.Mock & ProbeFetch {
		return jest.fn(async () => ({ status, text: async () => body })) as unknown as jest.Mock & ProbeFetch;
	}

	it('sends one tiny DeepSeek request and reads 402 as still limited', async () => {
		const fetch = fetchReturning(402, '{"error":{"message":"Insufficient Balance"}}');
		const probe = createRuntimeUsageProbe({
			fetch,
			crewlyAgentTargets: async () => [{ provider: 'deepseek', apiKey: 'sk-test', model: 'deepseek-chat' }],
		});
		await expect(probe('crewly-agent')).resolves.toBe('limited');
		expect(fetch).toHaveBeenCalledTimes(1);
		const [url, init] = fetch.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
		expect(url).toBe('https://api.deepseek.com/chat/completions');
		expect(init.headers.authorization).toBe('Bearer sk-test');
		expect(JSON.parse(init.body)).toMatchObject({ model: 'deepseek-flash', max_tokens: 1 });
	});

	it('probes with the current default model when the target names none', async () => {
		const fetch = fetchReturning(200, '{"choices":[]}');
		const probe = createRuntimeUsageProbe({
			fetch,
			crewlyAgentTargets: async () => [{ provider: 'deepseek', apiKey: 'sk-test' }],
		});
		await probe('crewly-agent');
		const [, init] = fetch.mock.calls[0] as [string, { body: string }];
		expect(JSON.parse(init.body)).toMatchObject({ model: 'deepseek-flash' });
	});

	it.each(['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash', 'deepseek/deepseek-chat'])(
		'sends the saved retired name %s as deepseek-flash',
		async (saved) => {
			const fetch = fetchReturning(200, '{"choices":[]}');
			const probe = createRuntimeUsageProbe({
				fetch,
				crewlyAgentTargets: async () => [{ provider: 'deepseek', apiKey: 'sk-test', model: saved }],
			});
			await probe('crewly-agent');
			const [, init] = fetch.mock.calls[0] as [string, { body: string }];
			expect(JSON.parse(init.body).model).toBe('deepseek-flash');
		},
	);

	it.each(['deepseek-v4-pro', 'deepseek-flash'])('sends the current id %s unchanged', async (saved) => {
		const fetch = fetchReturning(200, '{"choices":[]}');
		const probe = createRuntimeUsageProbe({
			fetch,
			crewlyAgentTargets: async () => [{ provider: 'deepseek', apiKey: 'sk-test', model: saved }],
		});
		await probe('crewly-agent');
		const [, init] = fetch.mock.calls[0] as [string, { body: string }];
		expect(JSON.parse(init.body).model).toBe(saved);
	});

	it('agrees with the Crewly Agent request-path mapping', async () => {
		const { resolveDeepseekModel } = await import('../../../../packages/crewly-agent/src/runtime/deepseek-models.js');
		for (const id of ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash', 'deepseek-flash', 'deepseek-v4-pro', 'deepseek/deepseek-reasoner']) {
			expect(probeDeepseekModel(id)).toBe(resolveDeepseekModel(id).apiModel);
		}
		expect(Object.keys(PROBE_LEGACY_DEEPSEEK_MODELS).sort()).toEqual(['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash']);
	});

	it('is available when DeepSeek answers', async () => {
		const probe = createRuntimeUsageProbe({
			fetch: fetchReturning(200, '{"choices":[]}'),
			crewlyAgentTargets: async () => [{ provider: 'deepseek', apiKey: 'sk-test' }],
		});
		await expect(probe('crewly-agent')).resolves.toBe('available');
	});

	it('is unknown without a key, on a network error, and unsupported for a provider without a probe', async () => {
		await expect(createRuntimeUsageProbe({ fetch: fetchReturning(200, ''), crewlyAgentTargets: async () => [] })('crewly-agent')).resolves.toBe('unknown');
		const failing = jest.fn(async () => {
			throw new Error('ECONNRESET');
		}) as unknown as ProbeFetch;
		await expect(
			createRuntimeUsageProbe({ fetch: failing, crewlyAgentTargets: async () => [{ provider: 'deepseek', apiKey: 'k' }] })('crewly-agent'),
		).resolves.toBe('unknown');
		await expect(
			createRuntimeUsageProbe({ fetch: fetchReturning(200, ''), crewlyAgentTargets: async () => [{ provider: 'google', apiKey: 'k' }] })('crewly-agent'),
		).resolves.toBe('unsupported');
	});
});

describe('createRuntimeUsageProbe — Claude Code accounts (#942)', () => {
	it("probes an account with its config dir and token, not the default login's", async () => {
		const run = jest.fn(async () => ({ code: 0, stdout: 'OK', stderr: '' }));
		const probe = createRuntimeUsageProbe({
			run,
			env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-default' },
			resolveCommand: () => '/usr/local/bin/claude',
			credentials: { harnessEnvForAgents: () => ({ CLAUDE_CODE_OAUTH_TOKEN: 'default-token' }) },
			accountEnv: (account) => ({ CLAUDE_CONFIG_DIR: `/acc/${account}`, CLAUDE_CODE_OAUTH_TOKEN: 'b-token', ANTHROPIC_API_KEY: '' }),
			scratchDir: os.tmpdir(),
		});
		await expect(probe('claude-code@b')).resolves.toBe('available');
		const [, , opts] = run.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
		expect(opts.env.CLAUDE_CONFIG_DIR).toBe('/acc/b');
		expect(opts.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('b-token');
		expect('ANTHROPIC_API_KEY' in opts.env).toBe(false);
	});

	it('drops an empty account token instead of passing it', async () => {
		const run = jest.fn(async () => ({ code: 1, stdout: 'Not logged in · Please run /login', stderr: '' }));
		const probe = createRuntimeUsageProbe({
			run,
			env: { PATH: '/usr/bin' },
			resolveCommand: () => '/x',
			credentials: { harnessEnvForAgents: () => ({}) },
			accountEnv: () => ({ CLAUDE_CONFIG_DIR: '/acc/c', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: '' }),
			scratchDir: os.tmpdir(),
		});
		await expect(probe('claude-code@c')).resolves.toBe('unknown');
		const [, , opts] = run.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
		expect('CLAUDE_CODE_OAUTH_TOKEN' in opts.env).toBe(false);
	});
});

describe('open vendors (Qwen, Kimi, GLM, MiniMax, OpenRouter): probe a blocked agent', () => {
	function fetchReturning(status: number, body: string): jest.Mock & ProbeFetch {
		return jest.fn(async () => ({ status, text: async () => body })) as unknown as jest.Mock & ProbeFetch;
	}
	const OK = '{"choices":[{"message":{"content":"x"}}]}';
	const baseUrlOf = (url: string) => url.replace(/\/chat\/completions$/, '');

	interface Case {
		provider: 'qwen' | 'kimi' | 'glm' | 'minimax' | 'openrouter';
		model: string;
		/** Default base URL when the user set none (null: the vendor has none). */
		defaultBase: string | null;
		billing: { status: number; body: string };
		rateLimit: { status: number; body: string };
	}
	const CASES: Case[] = [
		{
			provider: 'qwen',
			model: 'qwen-plus',
			defaultBase: null,
			billing: { status: 400, body: '{"error":{"code":"Arrearage","message":"Access denied, please make sure your account is in good standing."}}' },
			rateLimit: { status: 429, body: '{"error":{"code":"Throttling.RateQuota","message":"Requests rate limit exceeded"}}' },
		},
		{
			provider: 'kimi',
			model: 'kimi-k2',
			defaultBase: 'https://api.moonshot.ai/v1',
			billing: { status: 429, body: '{"error":{"type":"exceeded_current_quota_error","message":"Account balance is insufficient"}}' },
			rateLimit: { status: 429, body: '{"error":{"type":"rate_limit_reached_error","message":"too many requests"}}' },
		},
		{
			provider: 'glm',
			model: 'glm-4.6',
			defaultBase: 'https://api.z.ai/api/paas/v4',
			billing: { status: 429, body: '{"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}' },
			rateLimit: { status: 429, body: '{"error":{"code":"1302","message":"High concurrency"}}' },
		},
		{
			provider: 'minimax',
			model: 'MiniMax-M2',
			defaultBase: 'https://api.minimax.io/v1',
			billing: { status: 200, body: '{"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}' },
			rateLimit: { status: 200, body: '{"base_resp":{"status_code":1002,"status_msg":"rate limit"}}' },
		},
		{
			provider: 'openrouter',
			model: 'z-ai/glm-4.6',
			defaultBase: 'https://openrouter.ai/api/v1',
			billing: { status: 402, body: '{"error":{"code":402,"message":"Insufficient credits"}}' },
			rateLimit: { status: 429, body: '{"error":{"code":429,"message":"rate limited"}}' },
		},
	];
	const BASE = 'https://proxy.example.test/v1';

	function probeFor(c: Case, fetch: ProbeFetch, extra: { apiKey?: string; baseUrl?: string; model?: string } = {}) {
		return createRuntimeUsageProbe({
			fetch,
			crewlyAgentTargets: async () => [
				{ provider: c.provider, apiKey: extra.apiKey ?? 'sk-test', model: extra.model ?? c.model, baseUrl: extra.baseUrl ?? BASE },
			],
		});
	}

	describe.each(CASES)('$provider', (c) => {
		it('a billing error keeps the block (limited)', async () => {
			await expect(probeFor(c, fetchReturning(c.billing.status, c.billing.body))('crewly-agent')).resolves.toBe('limited');
		});

		it('a normal answer clears the block (available), with a 1-token request on the configured model', async () => {
			const fetch = fetchReturning(200, OK);
			await expect(probeFor(c, fetch)('crewly-agent')).resolves.toBe('available');
			expect(fetch).toHaveBeenCalledTimes(1);
			const [, init] = fetch.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
			expect(init.headers.authorization).toBe('Bearer sk-test');
			expect(JSON.parse(init.body)).toMatchObject({ model: c.model, max_tokens: 1 });
		});

		it('a rate limit is not billing: unknown, never clears', async () => {
			await expect(probeFor(c, fetchReturning(c.rateLimit.status, c.rateLimit.body))('crewly-agent')).resolves.toBe('unknown');
		});

		it('a 5xx is unknown', async () => {
			await expect(probeFor(c, fetchReturning(503, 'upstream down'))('crewly-agent')).resolves.toBe('unknown');
		});

		it('a network error is unknown', async () => {
			const fetch = jest.fn(async () => {
				throw new Error('ECONNRESET');
			}) as unknown as ProbeFetch;
			await expect(probeFor(c, fetch)('crewly-agent')).resolves.toBe('unknown');
		});

		it('a missing key is unknown and sends nothing', async () => {
			const fetch = fetchReturning(200, OK);
			await expect(probeFor(c, fetch, { apiKey: '' })('crewly-agent')).resolves.toBe('unknown');
			expect(fetch).not.toHaveBeenCalled();
		});

		it('a missing model is unknown and sends nothing', async () => {
			const fetch = fetchReturning(200, OK);
			const probe = createRuntimeUsageProbe({ fetch, crewlyAgentTargets: async () => [{ provider: c.provider, apiKey: 'sk-test', baseUrl: BASE }] });
			await expect(probe('crewly-agent')).resolves.toBe('unknown');
			expect(fetch).not.toHaveBeenCalled();
		});

		it('a user-set base URL is used as is, and nothing goes to the default address', async () => {
			const fetch = fetchReturning(200, OK);
			await probeFor(c, fetch, { baseUrl: `${BASE}/` })('crewly-agent');
			expect(fetch).toHaveBeenCalledTimes(1);
			const [url] = fetch.mock.calls[0] as [string];
			expect(baseUrlOf(url)).toBe(BASE);
			expect(url.endsWith('/chat/completions')).toBe(true);
			if (c.defaultBase) expect(url.startsWith(c.defaultBase)).toBe(false);
		});

		it('without a user base URL it uses the vendor default, or reads unknown when there is none', async () => {
			const fetch = fetchReturning(200, OK);
			const probe = createRuntimeUsageProbe({ fetch, crewlyAgentTargets: async () => [{ provider: c.provider, apiKey: 'sk-test', model: c.model }] });
			if (c.defaultBase) {
				await expect(probe('crewly-agent')).resolves.toBe('available');
				expect((fetch.mock.calls[0] as [string])[0]).toBe(`${c.defaultBase}/chat/completions`);
			} else {
				await expect(probe('crewly-agent')).resolves.toBe('unknown');
				expect(fetch).not.toHaveBeenCalled();
			}
		});

		it('a base URL that is not http(s) is unknown and sends nothing', async () => {
			const fetch = fetchReturning(200, OK);
			await expect(probeFor(c, fetch, { baseUrl: 'ftp://nope' })('crewly-agent')).resolves.toBe('unknown');
			expect(fetch).not.toHaveBeenCalled();
		});
	});

	it('a 2xx that carries an error body is not a success', () => {
		expect(classifyOpenVendorProbe('openrouter', 200, '{"error":{"code":500,"message":"provider failed"}}')).toBe('unknown');
		expect(classifyOpenVendorProbe('minimax', 200, '{"base_resp":{"status_code":1000}}')).toBe('unknown');
		expect(classifyOpenVendorProbe('kimi', 200, 'not json')).toBe('unknown');
		expect(classifyOpenVendorProbe('glm', 200, '{}')).toBe('unknown');
	});

	it('one blocked target keeps the whole probe limited', async () => {
		const fetch = jest.fn(async (url: string) =>
			url.includes('kimi.test') ? { status: 429, text: async () => CASES[1].billing.body } : { status: 200, text: async () => OK },
		) as unknown as ProbeFetch;
		const probe = createRuntimeUsageProbe({
			fetch,
			crewlyAgentTargets: async () => [
				{ provider: 'kimi', apiKey: 'k', model: 'm', baseUrl: 'https://kimi.test/v1' },
				{ provider: 'glm', apiKey: 'k', model: 'm', baseUrl: 'https://glm.test/v1' },
			],
		});
		await expect(probe('crewly-agent')).resolves.toBe('limited');
	});
});

describe('createRuntimeUsageProbe — Crewly Agent profiles', () => {
	it("probes a profile with its own key, not the agents' providers", async () => {
		const fetch = jest.fn(async () => ({ status: 200, text: async () => '{"choices":[]}' })) as unknown as jest.Mock & ProbeFetch;
		const crewlyAgentTargets = jest.fn(async () => [{ provider: 'openai', apiKey: 'sk-other', model: 'gpt-5' }]);
		const probe = createRuntimeUsageProbe({
			fetch,
			crewlyAgentTargets,
			crewlyAgentProfileTarget: async (name) => (name === 'ds2' ? { provider: 'deepseek', apiKey: 'sk-ds2', model: 'deepseek-chat' } : null),
		});
		await expect(probe('crewly-agent@ds2')).resolves.toBe('available');
		const [url, init] = fetch.mock.calls[0] as [string, { headers: Record<string, string> }];
		expect(url).toBe('https://api.deepseek.com/chat/completions');
		expect(init.headers.authorization).toBe('Bearer sk-ds2');
		expect(crewlyAgentTargets).not.toHaveBeenCalled();
		await expect(probe('crewly-agent@gone')).resolves.toBe('unknown');
	});
});
