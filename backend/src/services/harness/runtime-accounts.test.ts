/**
 * Tests for the owner's other Antigravity / Codex accounts and Crewly Agent profiles.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	describeRuntimeAccounts,
	ensureAntigravityAccountHome,
	ensureCodexAccountHome,
	forgetAntigravityAccountLogin,
	refreshAntigravityAccountLogins,
	isAntigravityAccountSignedIn,
	isCodexAccountSignedIn,
	isRuntimeAccountTarget,
	keyProviderOfModel,
	removeRuntimeAccount,
	requireAccountRuntime,
	requireRuntimeAccountName,
	RuntimeAccountError,
	runtimeAccountEnv,
	isLocalModel,
	LOCAL_MODEL_KEY,
} from './runtime-accounts.js';

describe('runtime-accounts', () => {
	let root: string;
	let crewlyHome: string;
	let realHome: string;
	let codexHome: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-accounts-'));
		crewlyHome = path.join(root, 'crewly');
		realHome = path.join(root, 'home');
		codexHome = path.join(realHome, '.codex');
		fs.mkdirSync(crewlyHome, { recursive: true });
		// The owner's home: git config, ssh, and agy with a login and a running server.
		fs.mkdirSync(path.join(realHome, '.ssh'), { recursive: true });
		fs.writeFileSync(path.join(realHome, '.gitconfig'), '[user]\n');
		const agy = path.join(realHome, '.gemini', 'antigravity-cli');
		fs.mkdirSync(path.join(agy, 'conversations'), { recursive: true });
		fs.mkdirSync(path.join(agy, 'daemon'), { recursive: true });
		fs.writeFileSync(path.join(agy, 'settings.json'), '{}');
		fs.writeFileSync(path.join(agy, 'antigravity-oauth-token'), 'owner-login');
		fs.mkdirSync(path.join(realHome, '.gemini', 'config'), { recursive: true });
		// macOS: the owner's keychain (agy's login can live there too).
		fs.mkdirSync(path.join(realHome, 'Library', 'Keychains'), { recursive: true });
		fs.mkdirSync(path.join(realHome, 'Library', 'Preferences'), { recursive: true });
		// The owner's Codex: a login, a config, skills.
		fs.mkdirSync(path.join(codexHome, 'skills'), { recursive: true });
		fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"owner":true}');
		fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-5"\n');
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	const location = () => ({ crewlyHome, realHome, defaultCodexHome: codexHome });

	describe('names and targets', () => {
		it('normalises names and refuses reserved ones', () => {
			expect(requireRuntimeAccountName(' Work ')).toBe('work');
			expect(() => requireRuntimeAccountName('api')).toThrow(RuntimeAccountError);
			expect(() => requireRuntimeAccountName('a b')).toThrow(RuntimeAccountError);
		});

		it('accepts only runtimes that can have accounts', () => {
			expect(requireAccountRuntime('codex-cli')).toBe('codex-cli');
			expect(() => requireAccountRuntime('claude-code')).toThrow(RuntimeAccountError);
			expect(() => requireAccountRuntime('opencode-cli')).toThrow(RuntimeAccountError);
		});

		it('recognises account targets', () => {
			expect(isRuntimeAccountTarget('antigravity-cli@work')).toBe(true);
			expect(isRuntimeAccountTarget('codex-cli@b')).toBe(true);
			expect(isRuntimeAccountTarget('crewly-agent@ds2')).toBe(true);
			expect(isRuntimeAccountTarget('antigravity-cli@api')).toBe(false);
			expect(isRuntimeAccountTarget('claude-code@work')).toBe(false);
			expect(isRuntimeAccountTarget('codex-cli')).toBe(false);
		});

		it('maps a model to its key provider', () => {
			expect(keyProviderOfModel('deepseek/deepseek-chat')).toBe('deepseek');
			expect(keyProviderOfModel('google/gemini-2.5-pro')).toBe('gemini');
			expect(keyProviderOfModel('ollama/llama3')).toBeNull();
		});
	});

	describe('Antigravity account HOME', () => {
		it('links the owner home but keeps the login and server state to itself', () => {
			const home = ensureAntigravityAccountHome('work', location());
			expect(fs.readlinkSync(path.join(home, '.gitconfig'))).toBe(path.join(realHome, '.gitconfig'));
			expect(fs.readlinkSync(path.join(home, '.ssh'))).toBe(path.join(realHome, '.ssh'));
			const gemini = path.join(home, '.gemini');
			expect(fs.lstatSync(gemini).isSymbolicLink()).toBe(false);
			expect(fs.lstatSync(path.join(gemini, 'config')).isSymbolicLink()).toBe(true);
			const cli = path.join(gemini, 'antigravity-cli');
			expect(fs.lstatSync(cli).isSymbolicLink()).toBe(false);
			expect(fs.readlinkSync(path.join(cli, 'settings.json'))).toBe(path.join(realHome, '.gemini', 'antigravity-cli', 'settings.json'));
			expect(fs.lstatSync(path.join(cli, 'conversations')).isSymbolicLink()).toBe(true);
			expect(fs.existsSync(path.join(cli, 'antigravity-oauth-token'))).toBe(false);
			expect(fs.existsSync(path.join(cli, 'daemon'))).toBe(false);
			expect(isAntigravityAccountSignedIn('work', location())).toBe(false);
		});

		it("keeps the owner's keychain out of sight (a keychain login would win over the account's)", () => {
			const home = ensureAntigravityAccountHome('work', location());
			expect(fs.lstatSync(path.join(home, 'Library')).isSymbolicLink()).toBe(false);
			expect(fs.lstatSync(path.join(home, 'Library', 'Preferences')).isSymbolicLink()).toBe(true);
			expect(fs.existsSync(path.join(home, 'Library', 'Keychains'))).toBe(false);
		});

		it("takes agy's own answer for a login Crewly cannot see", async () => {
			ensureAntigravityAccountHome('kc', location());
			const run = jest.fn(async (env: NodeJS.ProcessEnv) => {
				expect(env.HOME).toBe(path.join(crewlyHome, 'antigravity-accounts', 'kc', 'home'));
				expect(env.GEMINI_API_KEY).toBeUndefined();
				return 0;
			});
			await refreshAntigravityAccountLogins(run, location(), 1_000);
			expect(isAntigravityAccountSignedIn('kc', location())).toBe(true);
			await refreshAntigravityAccountLogins(run, location(), 2_000);
			expect(run).toHaveBeenCalledTimes(1);
			forgetAntigravityAccountLogin('kc', location());
			expect(isAntigravityAccountSignedIn('kc', location())).toBe(false);
		});

		it('picks up entries the owner created since, and its own login', () => {
			const home = ensureAntigravityAccountHome('work', location());
			fs.writeFileSync(path.join(realHome, '.npmrc'), '');
			ensureAntigravityAccountHome('work', location());
			expect(fs.lstatSync(path.join(home, '.npmrc')).isSymbolicLink()).toBe(true);
			fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'account-login');
			expect(isAntigravityAccountSignedIn('work', location())).toBe(true);
			// The owner's own login is untouched.
			expect(fs.readFileSync(path.join(realHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf-8')).toBe('owner-login');
		});

		it('is selected by HOME and removed without touching the owner home', () => {
			const env = runtimeAccountEnv('antigravity-cli@work', location());
			expect(env).toEqual({ HOME: path.join(crewlyHome, 'antigravity-accounts', 'work', 'home') });
			removeRuntimeAccount('antigravity-cli', 'work', { ...location(), credentials: {} });
			expect(fs.existsSync(path.join(crewlyHome, 'antigravity-accounts', 'work'))).toBe(false);
			expect(fs.existsSync(path.join(realHome, '.gitconfig'))).toBe(true);
			expect(fs.existsSync(path.join(realHome, '.gemini', 'antigravity-cli', 'conversations'))).toBe(true);
		});
	});

	describe('Codex account CODEX_HOME', () => {
		it('shares conversations and skills, copies config.toml, never the login', () => {
			const dir = ensureCodexAccountHome('work', location());
			expect(fs.existsSync(path.join(dir, 'auth.json'))).toBe(false);
			expect(fs.lstatSync(path.join(dir, 'config.toml')).isSymbolicLink()).toBe(false);
			expect(fs.readFileSync(path.join(dir, 'config.toml'), 'utf-8')).toContain('gpt-5');
			expect(fs.readlinkSync(path.join(dir, 'skills'))).toBe(path.join(codexHome, 'skills'));
			expect(fs.readlinkSync(path.join(dir, 'sessions'))).toBe(path.join(codexHome, 'sessions'));
			expect(fs.existsSync(path.join(codexHome, 'sessions'))).toBe(true);
			expect(isCodexAccountSignedIn('work', location())).toBe(false);
		});

		it('blanks a Settings OpenAI key so the account login wins', () => {
			expect(runtimeAccountEnv('codex-cli@work', location())).toEqual({ CODEX_HOME: path.join(crewlyHome, 'codex-accounts', 'work'), OPENAI_API_KEY: '' });
		});

		it('removes the account and its API key mark, not the shared conversations', () => {
			ensureCodexAccountHome('work', location());
			const setCodexApiKeyAccount = jest.fn();
			removeRuntimeAccount('codex-cli', 'work', { ...location(), credentials: { setCodexApiKeyAccount } });
			expect(setCodexApiKeyAccount).toHaveBeenCalledWith('work', false);
			expect(fs.existsSync(path.join(crewlyHome, 'codex-accounts', 'work'))).toBe(false);
			expect(fs.existsSync(path.join(codexHome, 'sessions'))).toBe(true);
			expect(fs.existsSync(path.join(codexHome, 'auth.json'))).toBe(true);
		});
	});

	describe('describe and profiles', () => {
		it('lists every account with its state and never a key', () => {
			ensureAntigravityAccountHome('a1', location());
			const codex = ensureCodexAccountHome('c1', location());
			fs.writeFileSync(path.join(codex, 'auth.json'), '{}');
			const credentials = {
				listCodexApiKeyAccounts: () => ['c1'],
				listCrewlyAgentProfiles: () => [{ name: 'ds2', model: 'deepseek/deepseek-chat', apiKey: 'sk-secret' }],
			};
			const accounts = describeRuntimeAccounts({ ...location(), credentials });
			expect(accounts).toEqual([
				{ runtime: 'antigravity-cli', name: 'a1', target: 'antigravity-cli@a1', signedIn: false, kind: 'subscription' },
				{ runtime: 'codex-cli', name: 'c1', target: 'codex-cli@c1', signedIn: true, kind: 'api_key' },
				{ runtime: 'crewly-agent', name: 'ds2', target: 'crewly-agent@ds2', signedIn: true, kind: 'api_key', model: 'deepseek/deepseek-chat' },
			]);
			expect(JSON.stringify(accounts)).not.toContain('sk-secret');
		});

		it('a model on the own Ollama is a login of its own kind, and hands on no key', () => {
			const credentials = { listCrewlyAgentProfiles: () => [{ name: 'gpt-oss', model: 'ollama/gpt-oss:20b', apiKey: LOCAL_MODEL_KEY }] };
			const mine = describeRuntimeAccounts({ credentials } as never).find((a) => a.target === 'crewly-agent@gpt-oss');
			expect(mine).toMatchObject({ kind: 'local', signedIn: true, model: 'ollama/gpt-oss:20b' });
			expect(runtimeAccountEnv('crewly-agent@gpt-oss', { credentials } as never)).toEqual({});
			expect([isLocalModel('ollama/x'), isLocalModel('ollama/'), isLocalModel('deepseek/x')]).toEqual([true, false, false]);
		});

		it("hands a profile's key under every env name of its provider", () => {
			const credentials = { listCrewlyAgentProfiles: () => [{ name: 'g', model: 'google/gemini-2.5-pro', apiKey: 'AIza-k' }] };
			expect(runtimeAccountEnv('crewly-agent@g', { ...location(), credentials })).toEqual({
				GOOGLE_GENERATIVE_AI_API_KEY: 'AIza-k',
				GEMINI_API_KEY: 'AIza-k',
			});
			expect(runtimeAccountEnv('crewly-agent@none', { ...location(), credentials })).toEqual({});
		});
	});
});
