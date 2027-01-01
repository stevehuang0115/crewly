/**
 * Tests for the runtime-fallback / smoke-test endpoints.
 */

import { HarnessApiKeyError } from '../../services/harness/harness-api-key.service.js';
import express from 'express';
import request from 'supertest';
import { registerRuntimeFallbackRoutes, type RuntimeFallbackControllerDeps } from './runtime-fallback.controller.js';
import { RuntimeFallbackSettingsError } from '../../services/runtime-fallback/runtime-fallback.types.js';
import { OwnerLoginInputError } from '../../services/harness/harness-relogin.service.js';
import { agentAuthHeaders, ownerUnlessAgentForTests, relayAuthHeaders } from '../../middleware/caller-identity.testing.js';
import { sealForTests } from '../../services/harness/sealed-key-box.testing.js';

function app(deps: RuntimeFallbackControllerDeps): express.Express {
	const a = express();
	a.use(ownerUnlessAgentForTests);
	a.use(express.json());
	const router = express.Router();
	registerRuntimeFallbackRoutes(router, deps);
	a.use('/api', router);
	return a;
}

const snapshot = { settings: { chain: ['claude-code'] }, runtimes: [], exhausted: [], overrides: [] };

describe('runtime-fallback routes', () => {
	const fallback = {
		snapshot: jest.fn(async () => snapshot as never),
		updateSettings: jest.fn((patch: unknown) => {
			if ((patch as { chain?: unknown }).chain === 'bad') throw new RuntimeFallbackSettingsError('chain must be a list of runtimes');
			return snapshot.settings as never;
		}),
	};
	const job = { jobId: 'smoke-1', runtime: 'crewly-agent', state: 'running' as const, startedAt: 'now' };
	const result = { runtime: 'crewly-agent', passed: true, steps: [], durationMs: 1 };
	const smoke = {
		start: jest.fn((runtime: string) => {
			if (runtime !== 'crewly-agent') throw new Error(`Unknown runtime: ${runtime}`);
			return { job, done: Promise.resolve(result) };
		}),
		get: jest.fn((id: string) => (id === 'smoke-1' ? { ...job, state: 'done' as const, result } : null)),
	};
	const deps: RuntimeFallbackControllerDeps = { fallback: () => fallback, smoke: () => smoke };

	it('GET /system/runtime-fallback returns the snapshot', async () => {
		const res = await request(app(deps)).get('/api/system/runtime-fallback');
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ success: true, data: { ...snapshot, claudeAccounts: [], runtimeAccounts: [], antigravityApiKey: false } });
	});

	it('returns 503 before the service is wired', async () => {
		const res = await request(app({ ...deps, fallback: () => null })).get('/api/system/runtime-fallback');
		expect(res.status).toBe(503);
	});

	it('PUT /system/runtime-fallback/settings validates', async () => {
		expect((await request(app(deps)).put('/api/system/runtime-fallback/settings').send({ chain: ['claude-code'] })).status).toBe(200);
		const bad = await request(app(deps)).put('/api/system/runtime-fallback/settings').send({ chain: 'bad' });
		expect(bad.status).toBe(400);
		expect(bad.body.error).toBe('chain must be a list of runtimes');
	});

	it('asks about Terms again when the owner re-adds a runtime they did not agree to', async () => {
		let settings = { chain: ['claude-code'], memberChains: {} as Record<string, string[]> };
		const fb = {
			snapshot: jest.fn(async () => snapshot as never),
			getSettings: jest.fn(() => settings as never),
			updateSettings: jest.fn((patch: { chain: string[] }) => {
				settings = { ...settings, chain: patch.chain };
				return settings as never;
			}),
		};
		const terms = {
			supports: (r: string) => r === 'antigravity-cli',
			blockedReason: (r: string) => (r === 'antigravity-cli' ? "Terms not accepted: You chose Don't agree" : null),
			reportTermsScreen: jest.fn(async () => null),
		};
		const a = app({ ...deps, fallback: () => fb, terms: () => terms });
		await request(a).put('/api/system/runtime-fallback/settings').send({ chain: ['claude-code', 'antigravity-cli'] });
		expect(terms.reportTermsScreen).toHaveBeenCalledWith('antigravity-cli', { source: 'chain', ownerInitiated: true });
		// Already in the chain: saving again does not re-ask.
		await request(a).put('/api/system/runtime-fallback/settings').send({ chain: ['claude-code', 'antigravity-cli'] });
		expect(terms.reportTermsScreen).toHaveBeenCalledTimes(1);
	});

	it('Test is owner-initiated (a Terms screen then asks again)', async () => {
		smoke.start.mockClear();
		await request(app(deps)).post('/api/system/runtime-smoke-test').send({ runtime: 'crewly-agent' });
		expect(smoke.start).toHaveBeenCalledWith('crewly-agent', { ownerInitiated: true });
	});

	it('POST /system/runtime-smoke-test starts a job, or waits for it', async () => {
		const started = await request(app(deps)).post('/api/system/runtime-smoke-test').send({ runtime: 'crewly-agent' });
		expect(started.status).toBe(202);
		expect(started.body.data.jobId).toBe('smoke-1');
		const waited = await request(app(deps)).post('/api/system/runtime-smoke-test?wait=1').send({ runtime: 'crewly-agent' });
		expect(waited.body.data).toMatchObject({ state: 'done', result: { passed: true } });
		const bad = await request(app(deps)).post('/api/system/runtime-smoke-test').send({ runtime: 'nope' });
		expect(bad.status).toBe(400);
	});

	describe('Antigravity CLI fallback Gemini API key', () => {
		const makeKey = () => {
			let saved = false;
			return {
				has: jest.fn(() => saved),
				set: jest.fn(async (key: unknown) => {
					if (key === 'bad') throw new HarnessApiKeyError('invalid_key', 'The Gemini API rejected this key');
					saved = true;
				}),
				clear: jest.fn(() => {
					saved = false;
				}),
			};
		};

		it('saves the key without echoing it and puts the target right after Antigravity CLI', async () => {
			const key = makeKey();
			const updateSettings = jest.fn((patch: unknown) => patch as never);
			const getSettings = jest.fn(() => ({ chain: ['claude-code', 'antigravity-cli', 'crewly-agent'], memberChains: {} }) as never);
			const server = app({ ...deps, fallback: () => ({ ...fallback, updateSettings, getSettings, invalidateAvailability: jest.fn() }), antigravityApiKey: () => key });
			const ok = await request(server).put('/api/system/runtime-fallback/antigravity-api-key').send({ apiKey: 'AIza-secret-value' });
			expect(ok.status).toBe(200);
			expect(key.set).toHaveBeenCalledWith('AIza-secret-value');
			expect(updateSettings).toHaveBeenCalledWith({ chain: ['claude-code', 'antigravity-cli', 'antigravity-cli@api', 'crewly-agent'] });
			expect(ok.body.data.antigravityApiKey).toBe(true);
			expect(JSON.stringify(ok.body)).not.toContain('AIza-secret-value');
			const bad = await request(server).put('/api/system/runtime-fallback/antigravity-api-key').send({ apiKey: 'bad' });
			expect(bad.status).toBe(400);
			expect(bad.body.error).toBe('The Gemini API rejected this key');
		});

		it('removes the key and the target, but not while an agent runs on it', async () => {
			const key = makeKey();
			await key.set('x');
			const updateSettings = jest.fn((patch: unknown) => patch as never);
			const getSettings = jest.fn(() => ({ chain: ['antigravity-cli', 'antigravity-cli@api'], memberChains: { m1: ['antigravity-cli@api'] } }) as never);
			const busySnapshot = jest.fn(async () => ({ ...snapshot, overrides: [{ sessionName: 'lyra-1', runtime: 'antigravity-cli@api' }] }) as never);
			const busy = app({ ...deps, fallback: () => ({ ...fallback, snapshot: busySnapshot, updateSettings, getSettings }), antigravityApiKey: () => key });
			expect((await request(busy).delete('/api/system/runtime-fallback/antigravity-api-key')).status).toBe(409);
			expect(key.clear).not.toHaveBeenCalled();
			const idle = app({ ...deps, fallback: () => ({ ...fallback, updateSettings, getSettings }), antigravityApiKey: () => key });
			const res = await request(idle).delete('/api/system/runtime-fallback/antigravity-api-key');
			expect(res.status).toBe(200);
			expect(updateSettings).toHaveBeenCalledWith({ chain: ['antigravity-cli'], memberChains: { m1: null } });
			expect(key.clear).toHaveBeenCalled();
			expect(res.body.data.antigravityApiKey).toBe(false);
		});
	});

	describe('an API key from the portal, over the Cloud relay', () => {
		const base = '/api/system/runtime-fallback';
		const setup = () => {
			const setApiKey = jest.fn(async () => undefined);
			const setCodexApiKey = jest.fn(async () => undefined);
			const set = jest.fn(async () => undefined);
			const server = app({
				...deps,
				fallback: () => ({ ...fallback, addToChains: jest.fn(), invalidateAvailability: jest.fn() }),
				accounts: () => ({ list: () => [], ensure: jest.fn(), remove: jest.fn(), setApiKey, startLogin: jest.fn() as never }),
				runtimeAccounts: () => ({ list: () => [], ensure: jest.fn(), remove: jest.fn(), startLogin: jest.fn() as never, setCodexApiKey, setProfile: jest.fn(async () => undefined) }),
				antigravityApiKey: () => ({ has: () => true, set, clear: jest.fn() }),
			});
			return { server, setApiKey, setCodexApiKey, set };
		};

		it('takes a sealed key for each runtime, opened for that login only', async () => {
			const { server, setApiKey, setCodexApiKey, set } = setup();
			const relay = relayAuthHeaders();
			const box = (await request(server).get(`${base}/key-box`).set(relay)).body.data;
			const claude = await request(server).post(`${base}/claude-accounts/work/api-key`).set(relay).send({ sealedKey: await sealForTests(box, 'claude-code', 'work', 'sk-ant-secret-value') });
			expect(claude.status).toBe(201);
			expect(setApiKey).toHaveBeenCalledWith('work', 'sk-ant-secret-value');
			expect(JSON.stringify(claude.body)).not.toContain('secret-value');
			const codex = await request(server).post(`${base}/runtime-accounts`).set(relay).send({ runtime: 'codex-cli', name: 'paid', sealedKey: await sealForTests(box, 'codex-cli', 'paid', 'sk-codex') });
			expect(codex.status).toBe(201);
			expect(setCodexApiKey).toHaveBeenCalledWith('paid', 'sk-codex');
			expect((await request(server).post(`${base}/antigravity-api-key`).set(relay).send({ sealedKey: await sealForTests(box, 'antigravity-cli', '', 'AIza-x') })).status).toBe(200);
			expect(set).toHaveBeenCalledWith('AIza-x');
			setApiKey.mockClear();
			expect((await request(server).post(`${base}/claude-accounts/other/api-key`).set(relay).send({ sealedKey: await sealForTests(box, 'claude-code', 'work', 'sk-ant-secret-value') })).status).toBe(400);
			expect(setApiKey).not.toHaveBeenCalled();
		});

		it('refuses a key in the open, and gives an agent nothing to seal with', async () => {
			const { server, setApiKey, setCodexApiKey, set } = setup();
			const relay = relayAuthHeaders();
			for (const [path, body] of [['claude-accounts/work/api-key', {}], ['runtime-accounts', { runtime: 'codex-cli', name: 'paid' }], ['antigravity-api-key', {}]] as const) {
				const res = await request(server).post(`${base}/${path}`).set(relay).send({ ...body, apiKey: 'sk-open' });
				expect(res.status).toBe(400);
				expect(res.body.error).toContain('encrypted');
			}
			for (const fn of [setApiKey, setCodexApiKey, set]) expect(fn).not.toHaveBeenCalled();
			expect((await request(server).get(`${base}/key-box`).set(agentAuthHeaders('dev-1'))).status).toBe(403);
		});
	});

	describe('Claude Code accounts (#942)', () => {
		const makeAccounts = () => {
			const names = new Set<string>(['work']);
			return {
				names,
				list: jest.fn(() => [...names].map((name) => ({ name, target: `claude-code@${name}`, signedIn: name === 'work', kind: 'subscription' as const, configDir: `/x/${name}` }))),
				ensure: jest.fn((name: string) => void names.add(name)),
				remove: jest.fn((name: string) => void names.delete(name)),
				startLogin: jest.fn(() => ({ status: 'started' as const, harnessId: 'claude-code' as const, account: 'b', dmAvailable: true })),
			};
		};

		it('adds an account that runs on an API key, never echoing the key, and reports a rejected key', async () => {
			const accounts = makeAccounts();
			const setApiKey = jest.fn(async (name: string, key: unknown) => {
				if (key === 'bad') throw new HarnessApiKeyError('invalid_key', 'Anthropic rejected this API key');
				accounts.names.add(name);
			});
			const invalidateAvailability = jest.fn();
			const server = app({ ...deps, fallback: () => ({ ...fallback, invalidateAvailability }), accounts: () => ({ ...accounts, setApiKey }) });
			const ok = await request(server).post('/api/system/runtime-fallback/claude-accounts/api/api-key').send({ apiKey: 'sk-ant-secret-value' });
			expect(ok.status).toBe(201);
			expect(setApiKey).toHaveBeenCalledWith('api', 'sk-ant-secret-value');
			expect(invalidateAvailability).toHaveBeenCalled();
			expect(ok.body.data.claudeAccounts.map((a: { name: string }) => a.name)).toContain('api');
			expect(JSON.stringify(ok.body)).not.toContain('sk-ant-secret-value');
			const bad = await request(server).post('/api/system/runtime-fallback/claude-accounts/api/api-key').send({ apiKey: 'bad' });
			expect(bad.status).toBe(400);
			expect(bad.body.error).toBe('Anthropic rejected this API key');
			expect((await request(server).post('/api/system/runtime-fallback/claude-accounts/Bad%20Name/api-key').send({ apiKey: 'x' })).status).toBe(400);
		});

		it('lists accounts in the snapshot without their folder', async () => {
			const accounts = makeAccounts();
			const res = await request(app({ ...deps, accounts: () => accounts })).get('/api/system/runtime-fallback');
			expect(res.body.data.claudeAccounts).toEqual([{ name: 'work', target: 'claude-code@work', signedIn: true, kind: 'subscription' }]);
		});

		it('adds an account and starts its phone sign-in', async () => {
			const accounts = makeAccounts();
			const invalidateAvailability = jest.fn();
			const res = await request(app({ ...deps, fallback: () => ({ ...fallback, invalidateAvailability }), accounts: () => accounts }))
				.post('/api/system/runtime-fallback/claude-accounts')
				.send({ name: ' B ' });
			expect(res.status).toBe(201);
			expect(accounts.ensure).toHaveBeenCalledWith('b');
			expect(accounts.startLogin).toHaveBeenCalledWith('claude-code', { account: 'b', requestedBy: 'dashboard', quiet: true });
			expect(invalidateAvailability).toHaveBeenCalled();
			expect(res.body.data.login).toMatchObject({ account: 'b', target: 'claude-code@b', status: 'started', inPage: true, next: 'Open the link below and sign in with that account.' });
		});

		it('refuses an invalid or reserved name', async () => {
			const accounts = makeAccounts();
			for (const name of ['../x', 'code', '', 'a b']) {
				const res = await request(app({ ...deps, accounts: () => accounts })).post('/api/system/runtime-fallback/claude-accounts').send({ name });
				expect(res.status).toBe(400);
			}
			expect(accounts.startLogin).not.toHaveBeenCalled();
		});

		it('signs a known account in again, 404 for an unknown one', async () => {
			const accounts = makeAccounts();
			expect((await request(app({ ...deps, accounts: () => accounts })).post('/api/system/runtime-fallback/claude-accounts/work/login')).status).toBe(202);
			expect((await request(app({ ...deps, accounts: () => accounts })).post('/api/system/runtime-fallback/claude-accounts/nope/login')).status).toBe(404);
		});

		it('shows the sign-in on the page even without Slack', async () => {
			const accounts = { ...makeAccounts(), startLogin: jest.fn(() => ({ status: 'started' as const, harnessId: 'claude-code' as const, dmAvailable: false })) };
			const res = await request(app({ ...deps, accounts: () => accounts })).post('/api/system/runtime-fallback/claude-accounts').send({ name: 'b' });
			expect(res.body.data.login.inPage).toBe(true);
			expect(res.body.data.login.next).not.toMatch(/Slack/);
		});

		it('removes an account and takes it out of every fallback order', async () => {
			const accounts = makeAccounts();
			let settings = { chain: ['claude-code', 'claude-code@work', 'crewly-agent'], memberChains: { m1: ['claude-code@work'], m2: ['claude-code@work', 'crewly-agent'] } as Record<string, string[]> };
			const fb = {
				snapshot: jest.fn(async () => snapshot as never),
				getSettings: jest.fn(() => settings as never),
				updateSettings: jest.fn((patch: typeof settings) => {
					settings = patch;
					return settings as never;
				}),
			};
			const res = await request(app({ ...deps, fallback: () => fb, accounts: () => accounts })).delete('/api/system/runtime-fallback/claude-accounts/work');
			expect(res.status).toBe(200);
			expect(fb.updateSettings).toHaveBeenCalledWith({ chain: ['claude-code', 'crewly-agent'], memberChains: { m1: null, m2: ['crewly-agent'] } });
			expect(accounts.remove).toHaveBeenCalledWith('work');
		});

		it('refuses to remove an account an agent runs on', async () => {
			const accounts = makeAccounts();
			const busy = { ...snapshot, overrides: [{ sessionName: 'dev-1', runtime: 'claude-code@work' }] };
			const fb = { ...fallback, snapshot: jest.fn(async () => busy as never) };
			const res = await request(app({ ...deps, fallback: () => fb, accounts: () => accounts })).delete('/api/system/runtime-fallback/claude-accounts/work');
			expect(res.status).toBe(409);
			expect(res.body.error).toContain('dev-1');
			expect(accounts.remove).not.toHaveBeenCalled();
		});
	});

	describe('dashboard sign-ins', () => {
		const view = { state: 'awaiting_user' as const, url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234', needsInput: false, message: null, screen: null };
		const makeLogins = () => ({
			status: jest.fn(() => view),
			submit: jest.fn((_h: string, _a: string | null, code: string) => {
				if (code === 'late') throw new OwnerLoginInputError('not_active', 'This sign-in has already finished. Start it again.');
				return { ...view, state: 'verifying' as const };
			}),
			cancel: jest.fn(() => ({ ...view, state: 'cancelled' as const, url: null, userCode: null })),
		});

		it('shows how a sign-in is going, for the account in the route', async () => {
			const logins = makeLogins();
			const res = await request(app({ ...deps, logins: () => logins })).get('/api/system/runtime-fallback/logins/codex-cli/work');
			expect(res.status).toBe(200);
			expect(res.body.data).toEqual(view);
			expect(logins.status).toHaveBeenCalledWith('codex-cli', 'work');
			expect((await request(app({ ...deps, logins: () => logins })).get('/api/system/runtime-fallback/logins/claude-code/b')).status).toBe(200);
			expect(logins.status).toHaveBeenLastCalledWith('claude-code', 'b');
		});

		it('refuses other runtimes and bad names', async () => {
			const logins = makeLogins();
			const server = app({ ...deps, logins: () => logins });
			expect((await request(server).get('/api/system/runtime-fallback/logins/crewly-agent/work')).status).toBe(400);
			expect((await request(server).get('/api/system/runtime-fallback/logins/codex-cli/Bad%20Name')).status).toBe(400);
			expect(logins.status).not.toHaveBeenCalled();
			expect((await request(app(deps)).get('/api/system/runtime-fallback/logins/codex-cli/work')).status).toBe(503);
		});

		it('types a pasted code in, refuses an empty one, and says when the sign-in has ended', async () => {
			const logins = makeLogins();
			const server = app({ ...deps, logins: () => logins });
			const ok = await request(server).post('/api/system/runtime-fallback/logins/claude-code/b/code').send({ code: '  abc#def  ' });
			expect(ok.status).toBe(200);
			expect(logins.submit).toHaveBeenCalledWith('claude-code', 'b', 'abc#def');
			expect(ok.body.data.state).toBe('verifying');
			expect((await request(server).post('/api/system/runtime-fallback/logins/claude-code/b/code').send({ code: ' ' })).status).toBe(400);
			const late = await request(server).post('/api/system/runtime-fallback/logins/claude-code/b/code').send({ code: 'late' });
			expect(late.status).toBe(409);
			expect(late.body.code).toBe('not_active');
		});

		it('starts, follows and cancels the main sign-in of a runtime (`_main`)', async () => {
			const logins = { ...makeLogins(), startMain: jest.fn(() => ({ status: 'started' as const, harnessId: 'codex-cli' as never, dmAvailable: true })) };
			const server = app({ ...deps, logins: () => logins });
			const started = await request(server).post('/api/system/runtime-fallback/logins/codex-cli/_main');
			expect(started.status).toBe(200);
			expect(logins.startMain).toHaveBeenCalledWith('codex-cli');
			expect(started.body.data).toEqual({ status: 'started', progress: view });
			expect(logins.status).toHaveBeenCalledWith('codex-cli', null);
			expect((await request(server).get('/api/system/runtime-fallback/logins/antigravity-cli/_main')).status).toBe(200);
			expect(logins.status).toHaveBeenLastCalledWith('antigravity-cli', null);
			await request(server).post('/api/system/runtime-fallback/logins/claude-code/_main/code').send({ code: 'abc' });
			expect(logins.submit).toHaveBeenCalledWith('claude-code', null, 'abc');
			await request(server).delete('/api/system/runtime-fallback/logins/claude-code/_main');
			expect(logins.cancel).toHaveBeenCalledWith('claude-code', null);
		});

		it('starts only main sign-ins, only for runtimes that have one', async () => {
			const logins = {
				...makeLogins(),
				startMain: jest.fn(() => ({ status: 'no_broker_login' as const, harnessId: 'claude-code' as never, message: 'Claude Code is not installed here.' })),
			};
			const server = app({ ...deps, logins: () => logins });
			expect((await request(server).post('/api/system/runtime-fallback/logins/codex-cli/work')).status).toBe(400);
			expect((await request(server).post('/api/system/runtime-fallback/logins/opencode-cli/_main')).status).toBe(400);
			expect((await request(server).get('/api/system/runtime-fallback/logins/crewly-agent/_main')).status).toBe(400);
			expect(logins.startMain).not.toHaveBeenCalled();
			const refused = await request(server).post('/api/system/runtime-fallback/logins/claude-code/_main');
			expect(refused.status).toBe(400);
			expect(refused.body.error).toBe('Claude Code is not installed here.');
		});

		it('cancels a sign-in', async () => {
			const logins = makeLogins();
			const res = await request(app({ ...deps, logins: () => logins })).delete('/api/system/runtime-fallback/logins/antigravity-cli/work');
			expect(res.status).toBe(200);
			expect(res.body.data.state).toBe('cancelled');
			expect(logins.cancel).toHaveBeenCalledWith('antigravity-cli', 'work');
		});
	});

	it('GET /system/runtime-smoke-test/:jobId reads a job', async () => {
		expect((await request(app(deps)).get('/api/system/runtime-smoke-test/smoke-1')).body.data.result.passed).toBe(true);
		expect((await request(app(deps)).get('/api/system/runtime-smoke-test/nope')).status).toBe(404);
	});

	describe('more accounts (Antigravity, Codex, Crewly Agent profiles)', () => {
		const makeAccounts = () => {
			const list: Array<{ runtime: string; name: string; target: string; signedIn: boolean; kind: 'subscription' | 'api_key'; model?: string }> = [];
			return {
				list: jest.fn(() => list),
				ensure: jest.fn((runtime: string, name: string) => {
					list.push({ runtime, name, target: `${runtime}@${name}`, signedIn: false, kind: 'subscription' });
				}),
				remove: jest.fn(),
				startLogin: jest.fn(() => ({ status: 'started', harnessId: 'antigravity-cli', dmAvailable: true }) as never),
				setCodexApiKey: jest.fn(async (_name: string, key: unknown) => {
					if (key === 'bad') throw new HarnessApiKeyError('invalid_key', 'OpenAI rejected this API key');
				}),
				setProfile: jest.fn(async () => undefined),
			};
		};
		const makeFallback = (overrides: Array<{ runtime: string; sessionName: string }> = []) => ({
			snapshot: jest.fn(async () => ({ ...snapshot, overrides }) as never),
			updateSettings: jest.fn((patch: unknown) => patch as never),
			getSettings: jest.fn(() => ({ chain: ['claude-code', 'codex-cli@work', 'crewly-agent'], memberChains: { m1: ['codex-cli@work'] } }) as never),
			invalidateAvailability: jest.fn(),
			addToChains: jest.fn(() => true),
		});

		it('adds an Antigravity account and starts its sign-in on the page', async () => {
			const accounts = makeAccounts();
			const fb = makeFallback();
			const res = await request(app({ ...deps, fallback: () => fb, runtimeAccounts: () => accounts }))
				.post('/api/system/runtime-fallback/runtime-accounts')
				.send({ runtime: 'antigravity-cli', name: 'Work' });
			expect(res.status).toBe(201);
			expect(accounts.ensure).toHaveBeenCalledWith('antigravity-cli', 'work');
			expect(accounts.startLogin).toHaveBeenCalledWith('antigravity-cli', { account: 'work', requestedBy: 'dashboard', quiet: true });
			expect(res.body.data.login).toMatchObject({ account: 'work', target: 'antigravity-cli@work', inPage: true });
			expect(res.body.data.runtimeAccounts).toEqual([expect.objectContaining({ target: 'antigravity-cli@work' })]);
			expect(fb.addToChains).not.toHaveBeenCalled();
		});

		it("takes a model on the owner's own Ollama without a key, and says why one cannot run", async () => {
			const accounts = makeAccounts();
			const fb = makeFallback();
			const post = (body: object) => request(app({ ...deps, fallback: () => fb, runtimeAccounts: () => accounts })).post('/api/system/runtime-fallback/runtime-accounts').send({ runtime: 'crewly-agent', name: 'gpt-oss', ...body });
			expect((await post({ model: 'ollama/gpt-oss:20b' })).status).toBe(201);
			expect(accounts.setProfile).toHaveBeenCalledWith('gpt-oss', 'ollama/gpt-oss:20b', undefined);
			expect(fb.addToChains).toHaveBeenCalledWith('crewly-agent@gpt-oss');
			accounts.setProfile.mockRejectedValueOnce(new HarnessApiKeyError('invalid_key', 'Ollama has no model "x"'));
			const refused = await post({ model: 'ollama/x' });
			expect(refused.status).toBe(400);
			expect(refused.body.error).toContain('no model');
			expect((await post({ model: 'deepseek/deepseek-flash' })).status).toBe(400);
		});

		it('rejects a reserved name, an unknown runtime, and a profile without a model or key', async () => {
			const server = app({ ...deps, fallback: () => makeFallback(), runtimeAccounts: () => makeAccounts() });
			const post = (body: object) => request(server).post('/api/system/runtime-fallback/runtime-accounts').send(body);
			expect((await post({ runtime: 'antigravity-cli', name: 'api' })).status).toBe(400);
			expect((await post({ runtime: 'opencode-cli', name: 'work' })).status).toBe(400);
			expect((await post({ runtime: 'crewly-agent', name: 'ds2', apiKey: 'sk-123456789' })).status).toBe(400);
			expect((await post({ runtime: 'crewly-agent', name: 'ds2', model: 'ollama/llama3', apiKey: 'sk-123456789' })).status).toBe(400);
			expect((await post({ runtime: 'crewly-agent', name: 'ds2', model: 'deepseek/deepseek-chat' })).status).toBe(400);
		});

		it('saves a Crewly Agent profile without echoing its key and puts it in the order', async () => {
			const accounts = makeAccounts();
			const fb = makeFallback();
			const res = await request(app({ ...deps, fallback: () => fb, runtimeAccounts: () => accounts }))
				.post('/api/system/runtime-fallback/runtime-accounts')
				.send({ runtime: 'crewly-agent', name: 'ds2', model: 'deepseek/deepseek-chat', apiKey: 'sk-secret-value' });
			expect(res.status).toBe(201);
			expect(accounts.setProfile).toHaveBeenCalledWith('ds2', 'deepseek/deepseek-chat', 'sk-secret-value');
			expect(fb.addToChains).toHaveBeenCalledWith('crewly-agent@ds2');
			expect(JSON.stringify(res.body)).not.toContain('sk-secret-value');
		});

		it('signs a Codex account in with an API key, or answers 400 on a bad key', async () => {
			const accounts = makeAccounts();
			const fb = makeFallback();
			const server = app({ ...deps, fallback: () => fb, runtimeAccounts: () => accounts });
			const ok = await request(server).post('/api/system/runtime-fallback/runtime-accounts').send({ runtime: 'codex-cli', name: 'work', apiKey: 'sk-good-key' });
			expect(ok.status).toBe(201);
			expect(accounts.setCodexApiKey).toHaveBeenCalledWith('work', 'sk-good-key');
			expect(accounts.startLogin).not.toHaveBeenCalled();
			expect(fb.addToChains).toHaveBeenCalledWith('codex-cli@work');
			const bad = await request(server).post('/api/system/runtime-fallback/runtime-accounts').send({ runtime: 'codex-cli', name: 'w2', apiKey: 'bad' });
			expect(bad.status).toBe(400);
			expect(bad.body.error).toBe('OpenAI rejected this API key');
		});

		it('signs an existing account in again; 404 for an unknown one; a profile has no sign-in', async () => {
			const accounts = makeAccounts();
			accounts.ensure('codex-cli', 'work');
			const server = app({ ...deps, fallback: () => makeFallback(), runtimeAccounts: () => accounts });
			expect((await request(server).post('/api/system/runtime-fallback/runtime-accounts/codex-cli/work/login')).status).toBe(202);
			expect((await request(server).post('/api/system/runtime-fallback/runtime-accounts/codex-cli/other/login')).status).toBe(404);
			expect((await request(server).post('/api/system/runtime-fallback/runtime-accounts/crewly-agent/ds2/login')).status).toBe(400);
		});

		it('removes an account from every order, but not while an agent runs on it', async () => {
			const accounts = makeAccounts();
			const busy = app({ ...deps, fallback: () => makeFallback([{ runtime: 'codex-cli@work', sessionName: 's1' }]), runtimeAccounts: () => accounts });
			expect((await request(busy).delete('/api/system/runtime-fallback/runtime-accounts/codex-cli/work')).status).toBe(409);
			expect(accounts.remove).not.toHaveBeenCalled();
			const fb = makeFallback();
			const idle = app({ ...deps, fallback: () => fb, runtimeAccounts: () => accounts });
			expect((await request(idle).delete('/api/system/runtime-fallback/runtime-accounts/codex-cli/work')).status).toBe(200);
			expect(fb.updateSettings).toHaveBeenCalledWith({ chain: ['claude-code', 'crewly-agent'], memberChains: { m1: null } });
			expect(accounts.remove).toHaveBeenCalledWith('codex-cli', 'work');
		});

		it('takes a removed account out of its runtime\'s own order too', async () => {
			const accounts = makeAccounts();
			const fb = makeFallback();
			fb.getSettings.mockReturnValue({
				chain: ['claude-code'],
				memberChains: {},
				runtimeChains: { 'codex-cli': ['codex-cli@work', 'codex-cli'], 'claude-code': ['claude-code'] },
			} as never);
			const idle = app({ ...deps, fallback: () => fb, runtimeAccounts: () => accounts });
			expect((await request(idle).delete('/api/system/runtime-fallback/runtime-accounts/codex-cli/work')).status).toBe(200);
			expect(fb.updateSettings).toHaveBeenCalledWith({
				chain: ['claude-code'],
				memberChains: {},
				runtimeChains: { 'codex-cli': ['codex-cli'], 'claude-code': ['claude-code'] },
			});
		});
	});
});
