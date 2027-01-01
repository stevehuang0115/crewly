/**
 * The owner's other accounts of runtimes other than Claude Code, as runtime
 * fallback targets `<runtime>@<name>` (Claude Code's own accounts are in
 * claude-accounts.ts):
 *
 * - **Antigravity CLI** (`antigravity-cli@<name>`): another Google login.
 *   agy keeps its login under `$HOME/.gemini/antigravity-cli` and has no flag
 *   or variable that moves it, so an account runs with its own HOME,
 *   `<CREWLY_HOME>/antigravity-accounts/<name>/home`. Every entry of the
 *   owner's home is linked into it (git, ssh, gh and projects keep working
 *   for the agent's shells), except `.gemini`: its `antigravity-cli` folder
 *   links the owner's settings, conversations and skills, but keeps the
 *   login file and the running server's state to itself. On macOS agy also
 *   reads a login from the keychain, which would win over the account's own,
 *   so the account's `Library` links everything but `Keychains`: the owner's
 *   keychain logins (agy's, but also `gh`'s) are out of sight in that HOME.
 *   Sign-in is agy's own (`agy login --no-browser` with that HOME); Crewly
 *   checks it with `agy login --status` in that HOME and never reads it.
 * - **Codex CLI** (`codex-cli@<name>`): its own `CODEX_HOME`,
 *   `<CREWLY_HOME>/codex-accounts/<name>`, signed in with a ChatGPT account
 *   (`codex login --device-auth`) or an OpenAI API key (`codex login
 *   --with-api-key`, stored by Codex in that folder). Conversations are
 *   shared with `~/.codex`; `config.toml` is copied once.
 * - **Crewly Agent** (`crewly-agent@<name>`): a profile — a provider/model
 *   and its own API key (a second DeepSeek key, another provider…), stored
 *   in harness-credentials.json and handed only to sessions on that profile.
 *
 * Add only accounts that the owner owns.
 *
 * @module services/harness/runtime-accounts
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HARNESS_CONSTANTS, RUNTIME_ACCOUNTS_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';
import { API_KEY_ENV_VARS, type ApiKeyProvider } from '../../types/settings.types.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { parseRuntimeTarget, runtimeTarget } from './claude-accounts.js';
import { getHarnessCredentialsStore, type HarnessCredentialsStore } from './harness-credentials.store.js';

const AGY = RUNTIME_ACCOUNTS_CONSTANTS.ANTIGRAVITY;
const CODEX = RUNTIME_ACCOUNTS_CONSTANTS.CODEX;

/** Runtimes (other than Claude Code) that can have more than one account. */
export const ACCOUNT_RUNTIMES: readonly string[] = [RUNTIME_TYPES.ANTIGRAVITY_CLI, RUNTIME_TYPES.CODEX_CLI, RUNTIME_TYPES.CREWLY_AGENT];

/** One account as the API shows it. */
export interface RuntimeAccountInfo {
	/** Runtime id (`antigravity-cli`, `codex-cli`, `crewly-agent`) */
	runtime: string;
	name: string;
	/** Fallback chain entry (`<runtime>@<name>`) */
	target: string;
	/** Signed in (a login is present, or a key is stored) */
	signedIn: boolean;
	/** `api_key`: pay per use; `subscription`: the runtime's own account login; `local`: a model on this computer, no key and no bill */
	kind: 'subscription' | 'api_key' | 'local';
	/** provider/model of a Crewly Agent profile */
	model?: string;
}

/** Where accounts live (injectable for tests). */
export interface RuntimeAccountsLocation {
	crewlyHome?: string;
	/** The owner's home (default: os.homedir()) */
	realHome?: string;
	/** The owner's own CODEX_HOME (default: $CODEX_HOME or ~/.codex) */
	defaultCodexHome?: string;
	credentials?: Partial<
		Pick<
			HarnessCredentialsStore,
			| 'listCodexApiKeyAccounts'
			| 'setCodexApiKeyAccount'
			| 'listCrewlyAgentProfiles'
			| 'getCrewlyAgentProfile'
			| 'setCrewlyAgentProfile'
			| 'clearCrewlyAgentProfile'
		>
	>;
}

/** An invalid account name or runtime. */
export class RuntimeAccountError extends Error {}

/** Crewly Agent model provider → API key provider (env var names). */
const KEY_PROVIDER_OF: Readonly<Record<string, ApiKeyProvider>> = {
	deepseek: 'deepseek',
	google: 'gemini',
	anthropic: 'anthropic',
	openai: 'openai',
	qwen: 'qwen',
	kimi: 'kimi',
	glm: 'glm',
	minimax: 'minimax',
	openrouter: 'openrouter',
};

/**
 * The API key provider of a Crewly Agent model.
 *
 * @param model - provider/model
 * @returns The key provider, or null (unknown provider, or one without a key such as Ollama)
 */
export function keyProviderOfModel(model: string): ApiKeyProvider | null {
	return KEY_PROVIDER_OF[model.split('/')[0] ?? ''] ?? null;
}

/** What a model on the owner's own Ollama starts with. */
const LOCAL_MODEL_PREFIX = 'ollama/';
/** Stored where a profile keeps its key: a local model has none, and the store takes no empty one. */
export const LOCAL_MODEL_KEY = 'local';

/**
 * Whether a model runs on the owner's own Ollama: it takes no API key.
 *
 * @param model - provider/model
 * @returns True for `ollama/<model>`
 */
export function isLocalModel(model: string): boolean {
	return model.startsWith(LOCAL_MODEL_PREFIX) && model.length > LOCAL_MODEL_PREFIX.length;
}

/**
 * Whether a runtime can have more than one account here.
 *
 * @param runtime - Runtime id
 * @returns True for Antigravity CLI, Codex CLI and the Crewly Agent
 */
export function isAccountRuntime(runtime: string): boolean {
	return ACCOUNT_RUNTIMES.includes(runtime);
}

/**
 * Whether a (normalised) name can be an account name.
 *
 * @param name - Candidate
 * @returns True for 1–32 of `a-z0-9_-`, starting with a letter or digit, not a reserved word
 *
 * @example
 * ```ts
 * isValidRuntimeAccountName('work'); // true
 * isValidRuntimeAccountName('api');  // false (antigravity-cli@api is the fallback Gemini key)
 * ```
 */
export function isValidRuntimeAccountName(name: string): boolean {
	return HARNESS_CONSTANTS.CLAUDE.ACCOUNTS.NAME_PATTERN.test(name) && !RUNTIME_ACCOUNTS_CONSTANTS.RESERVED_NAMES.includes(name);
}

/**
 * Validate and normalise an account name.
 *
 * @param raw - Name as given
 * @returns The lower-cased, trimmed name
 * @throws RuntimeAccountError when it is not a valid name
 */
export function requireRuntimeAccountName(raw: unknown): string {
	const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
	if (!isValidRuntimeAccountName(name)) {
		throw new RuntimeAccountError(
			`Account names are 1–32 lower-case letters, digits, "-" or "_" (not ${RUNTIME_ACCOUNTS_CONSTANTS.RESERVED_NAMES.map((r) => `"${r}"`).join(', ')})`,
		);
	}
	return name;
}

/**
 * Validate a runtime that can have accounts.
 *
 * @param raw - Runtime id as given
 * @returns The runtime id
 * @throws RuntimeAccountError for any other runtime
 */
export function requireAccountRuntime(raw: unknown): string {
	const runtime = typeof raw === 'string' ? raw.trim() : '';
	if (!isAccountRuntime(runtime)) throw new RuntimeAccountError(`${runtime || 'That runtime'} cannot have more accounts here`);
	return runtime;
}

/**
 * Whether a chain entry is one of these accounts.
 *
 * @param target - Chain entry
 * @returns True for `antigravity-cli@<name>`, `codex-cli@<name>`, `crewly-agent@<name>` (valid names)
 */
export function isRuntimeAccountTarget(target: string): boolean {
	const { runtime, account } = parseRuntimeTarget(target);
	return isAccountRuntime(runtime) && account !== undefined && isValidRuntimeAccountName(account);
}

// ------------------------------------------------------------- linked homes

/**
 * Link every entry of `source` into `dest` (created when missing), except
 * the ones named. Idempotent: an entry already in `dest` (a link, or a file
 * the runtime wrote there itself) is left alone, so a refresh only adds what
 * the owner created since.
 *
 * @param source - Folder whose entries are linked
 * @param dest - Folder that gets the links
 * @param except - Entry names not linked
 */
function linkEntries(source: string, dest: string, except: readonly string[]): void {
	fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(source);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (except.includes(entry)) continue;
		const at = path.join(dest, entry);
		try {
			fs.lstatSync(at);
			continue;
		} catch {
			// not there yet
		}
		try {
			fs.symlinkSync(path.join(source, entry), at);
		} catch {
			// a race with another launch, or a name the file system refuses
		}
	}
}

/**
 * Directory holding every Antigravity account.
 *
 * @param crewlyHome - CREWLY_HOME
 * @returns Absolute path
 */
export function antigravityAccountsRoot(crewlyHome: string = getCrewlyHomePath()): string {
	return path.join(crewlyHome, AGY.DIR);
}

/**
 * The HOME an Antigravity account runs with.
 *
 * @param account - Account name (valid)
 * @param crewlyHome - CREWLY_HOME
 * @returns Absolute path
 */
export function antigravityAccountHome(account: string, crewlyHome: string = getCrewlyHomePath()): string {
	return path.join(antigravityAccountsRoot(crewlyHome), account, AGY.HOME_SUBDIR);
}

/**
 * agy's own folder inside an account's HOME.
 *
 * @param account - Account name
 * @param crewlyHome - CREWLY_HOME
 * @returns Absolute path
 */
function antigravityAccountCliDir(account: string, crewlyHome?: string): string {
	return path.join(antigravityAccountHome(account, crewlyHome), AGY.GEMINI_DIR, AGY.CLI_DIR);
}

/**
 * Create (or refresh) an Antigravity account's HOME: links to every entry
 * of the owner's home but `.gemini`, which is a real folder linking the
 * owner's `.gemini` entries but `antigravity-cli`, which in turn links the
 * owner's agy entries but the login and server state
 * (RUNTIME_ACCOUNTS_CONSTANTS.ANTIGRAVITY.PRIVATE_ENTRIES). No credential is
 * copied. Run at every launch so new entries of the owner's home show up.
 *
 * @param account - Account name (valid)
 * @param location - CREWLY_HOME and the owner's home (tests)
 * @returns The account's HOME
 */
export function ensureAntigravityAccountHome(account: string, location: RuntimeAccountsLocation = {}): string {
	const realHome = location.realHome ?? os.homedir();
	const home = antigravityAccountHome(account, location.crewlyHome);
	linkEntries(realHome, home, [AGY.GEMINI_DIR, AGY.LIBRARY_DIR]);
	const realLibrary = path.join(realHome, AGY.LIBRARY_DIR);
	if (fs.existsSync(realLibrary)) linkEntries(realLibrary, path.join(home, AGY.LIBRARY_DIR), AGY.HIDDEN_LIBRARY_ENTRIES);
	const realGemini = path.join(realHome, AGY.GEMINI_DIR);
	const gemini = path.join(home, AGY.GEMINI_DIR);
	linkEntries(realGemini, gemini, [AGY.CLI_DIR]);
	linkEntries(path.join(realGemini, AGY.CLI_DIR), path.join(gemini, AGY.CLI_DIR), AGY.PRIVATE_ENTRIES);
	return home;
}

/**
 * Antigravity accounts on this machine.
 *
 * @param location - CREWLY_HOME override
 * @returns Sorted names
 */
export function listAntigravityAccounts(location: RuntimeAccountsLocation = {}): string[] {
	try {
		return fs
			.readdirSync(antigravityAccountsRoot(location.crewlyHome), { withFileTypes: true })
			.filter((e) => e.isDirectory() && isValidRuntimeAccountName(e.name))
			.map((e) => e.name)
			.sort();
	} catch {
		return [];
	}
}

/** What `agy login --status` last said per account HOME (`HOME` → signed in, checked at). */
const agyLoginStatus = new Map<string, { signedIn: boolean; at: number }>();

/**
 * Whether an Antigravity account is signed in: agy's login file exists in
 * its HOME (never read), or `agy login --status` in that HOME last said so
 * ({@link refreshAntigravityAccountLogins}).
 *
 * @param account - Account name
 * @param location - CREWLY_HOME override
 * @returns True when signed in
 */
export function isAntigravityAccountSignedIn(account: string, location: RuntimeAccountsLocation = {}): boolean {
	if (fs.existsSync(path.join(antigravityAccountCliDir(account, location.crewlyHome), AGY.TOKEN_FILE))) return true;
	return agyLoginStatus.get(antigravityAccountHome(account, location.crewlyHome))?.signedIn === true;
}

/**
 * Ask agy whether each Antigravity account is signed in (`agy login
 * --status` with the account's HOME, no Gemini key in the env), at most
 * once per LOGIN_STATUS_TTL_MS per account. Never throws.
 *
 * @param run - Runs `agy login --status` with an env; resolves to its exit code
 * @param location - CREWLY_HOME override
 * @param now - Clock
 */
export async function refreshAntigravityAccountLogins(
	run: (env: NodeJS.ProcessEnv) => Promise<number | null>,
	location: RuntimeAccountsLocation = {},
	now: number = Date.now(),
): Promise<void> {
	for (const account of listAntigravityAccounts(location)) {
		const home = antigravityAccountHome(account, location.crewlyHome);
		const known = agyLoginStatus.get(home);
		if (known && now - known.at < AGY.LOGIN_STATUS_TTL_MS) continue;
		try {
			const env: NodeJS.ProcessEnv = { ...process.env, HOME: ensureAntigravityAccountHome(account, location) };
			delete env.GEMINI_API_KEY;
			agyLoginStatus.set(home, { signedIn: (await run(env)) === 0, at: now });
		} catch {
			// unknown: keep what was known
		}
	}
}

/**
 * Forget what `agy login --status` said about an account (after a sign-in or removal).
 *
 * @param account - Account name
 * @param location - CREWLY_HOME override
 */
export function forgetAntigravityAccountLogin(account: string, location: RuntimeAccountsLocation = {}): void {
	agyLoginStatus.delete(antigravityAccountHome(account, location.crewlyHome));
}

/**
 * The owner's own CODEX_HOME.
 *
 * @param env - Environment
 * @param homeDir - Home dir
 * @returns Absolute path
 */
export function defaultCodexHome(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
	const own = env[HARNESS_CONSTANTS.CODEX.HOME_ENV];
	return own && own.length > 0 ? own : path.join(homeDir, HARNESS_CONSTANTS.CODEX.HOME_DIR);
}

/**
 * Directory holding every Codex account.
 *
 * @param crewlyHome - CREWLY_HOME
 * @returns Absolute path
 */
export function codexAccountsRoot(crewlyHome: string = getCrewlyHomePath()): string {
	return path.join(crewlyHome, CODEX.DIR);
}

/**
 * A Codex account's CODEX_HOME.
 *
 * @param account - Account name (valid)
 * @param crewlyHome - CREWLY_HOME
 * @returns Absolute path
 */
export function codexAccountHome(account: string, crewlyHome: string = getCrewlyHomePath()): string {
	return path.join(codexAccountsRoot(crewlyHome), account);
}

/**
 * Create (or refresh) a Codex account's CODEX_HOME: links to the owner's
 * Codex entries but the login and daemon state, the shared conversation
 * folders (created in the owner's CODEX_HOME when missing, so every account
 * resumes the same conversations), and a copy of `config.toml` the first time.
 * No credential is copied.
 *
 * @param account - Account name (valid)
 * @param location - CREWLY_HOME and the owner's CODEX_HOME (tests)
 * @returns The account's CODEX_HOME
 */
export function ensureCodexAccountHome(account: string, location: RuntimeAccountsLocation = {}): string {
	const source = location.defaultCodexHome ?? defaultCodexHome();
	const dir = codexAccountHome(account, location.crewlyHome);
	const isNew = !fs.existsSync(dir);
	for (const shared of CODEX.SHARED_DIRS) {
		try {
			fs.mkdirSync(path.join(source, shared), { recursive: true });
		} catch {
			// the owner's Codex folder is not writable: the account keeps its own
		}
	}
	linkEntries(source, dir, CODEX.PRIVATE_ENTRIES);
	if (isNew) {
		for (const file of CODEX.COPIED_FILES) {
			try {
				const from = path.join(source, file);
				if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, file));
			} catch {
				// the account starts with Codex's defaults
			}
		}
	}
	return dir;
}

/**
 * Codex accounts on this machine.
 *
 * @param location - CREWLY_HOME override
 * @returns Sorted names
 */
export function listCodexAccounts(location: RuntimeAccountsLocation = {}): string[] {
	try {
		return fs
			.readdirSync(codexAccountsRoot(location.crewlyHome), { withFileTypes: true })
			.filter((e) => e.isDirectory() && isValidRuntimeAccountName(e.name))
			.map((e) => e.name)
			.sort();
	} catch {
		return [];
	}
}

/**
 * Whether a Codex account is signed in: Codex's login file exists in its
 * CODEX_HOME (never read).
 *
 * @param account - Account name
 * @param location - CREWLY_HOME override
 * @returns True when signed in
 */
export function isCodexAccountSignedIn(account: string, location: RuntimeAccountsLocation = {}): boolean {
	return fs.existsSync(path.join(codexAccountHome(account, location.crewlyHome), HARNESS_CONSTANTS.CODEX.AUTH_FILE));
}

/**
 * Codex accounts that run on an OpenAI API key.
 *
 * @param location - Credentials override
 * @returns Names
 */
function codexApiKeyAccounts(location: RuntimeAccountsLocation): string[] {
	try {
		return (location.credentials ?? getHarnessCredentialsStore()).listCodexApiKeyAccounts?.() ?? [];
	} catch {
		return [];
	}
}

/**
 * Crewly Agent profiles.
 *
 * @param location - Credentials override
 * @returns Profiles (with keys: backend only)
 */
function crewlyAgentProfiles(location: RuntimeAccountsLocation): Array<{ name: string; model: string; apiKey: string }> {
	try {
		return (location.credentials ?? getHarnessCredentialsStore()).listCrewlyAgentProfiles?.() ?? [];
	} catch {
		return [];
	}
}

/**
 * Every account of every runtime here, with its login state. Never carries a key.
 *
 * @param location - CREWLY_HOME / credentials overrides
 * @returns Accounts: Antigravity, then Codex, then Crewly Agent profiles
 */
export function describeRuntimeAccounts(location: RuntimeAccountsLocation = {}): RuntimeAccountInfo[] {
	const agy = listAntigravityAccounts(location).map(
		(name): RuntimeAccountInfo => ({
			runtime: RUNTIME_TYPES.ANTIGRAVITY_CLI,
			name,
			target: runtimeTarget(RUNTIME_TYPES.ANTIGRAVITY_CLI, name),
			signedIn: isAntigravityAccountSignedIn(name, location),
			kind: 'subscription',
		}),
	);
	const keyed = new Set(codexApiKeyAccounts(location));
	const codex = listCodexAccounts(location).map(
		(name): RuntimeAccountInfo => ({
			runtime: RUNTIME_TYPES.CODEX_CLI,
			name,
			target: runtimeTarget(RUNTIME_TYPES.CODEX_CLI, name),
			signedIn: isCodexAccountSignedIn(name, location),
			kind: keyed.has(name) ? 'api_key' : 'subscription',
		}),
	);
	const profiles = crewlyAgentProfiles(location).map(
		(p): RuntimeAccountInfo => ({
			runtime: RUNTIME_TYPES.CREWLY_AGENT,
			name: p.name,
			target: runtimeTarget(RUNTIME_TYPES.CREWLY_AGENT, p.name),
			signedIn: true,
			kind: isLocalModel(p.model) ? 'local' : 'api_key',
			model: p.model,
		}),
	);
	return [...agy, ...codex, ...profiles];
}

/**
 * The provider/model of a Crewly Agent profile.
 *
 * @param name - Profile name
 * @param location - Credentials override
 * @returns provider/model, or null when there is no such profile
 */
export function crewlyAgentProfileModel(name: string, location: RuntimeAccountsLocation = {}): string | null {
	return crewlyAgentProfiles(location).find((p) => p.name === name)?.model ?? null;
}

/**
 * Env vars that carry a Crewly Agent profile's key: every name its provider
 * is read under (Gemini answers to two).
 *
 * @param name - Profile name
 * @param location - Credentials override
 * @returns Env vars, or `{}` when there is no such profile
 */
export function crewlyAgentProfileEnv(name: string, location: RuntimeAccountsLocation = {}): Record<string, string> {
	const profile = crewlyAgentProfiles(location).find((p) => p.name === name);
	if (!profile) return {};
	const provider = keyProviderOfModel(profile.model);
	if (!provider) return {};
	return Object.fromEntries(API_KEY_ENV_VARS[provider].map((envVar) => [envVar, profile.apiKey]));
}

/**
 * Env that runs a PTY/stream runtime on one of these accounts:
 * - Antigravity: its HOME (refreshed first);
 * - Codex: its CODEX_HOME (refreshed first) and a blank OPENAI_API_KEY, so
 *   a key from Settings cannot win over the account's own login;
 * - Crewly Agent: its profile's key.
 *
 * @param target - `<runtime>@<name>`
 * @param location - Overrides (tests)
 * @returns Env vars to merge over the session's env; `{}` for anything else
 */
export function runtimeAccountEnv(target: string, location: RuntimeAccountsLocation = {}): Record<string, string> {
	if (!isRuntimeAccountTarget(target)) return {};
	const { runtime, account } = parseRuntimeTarget(target);
	const name = account as string;
	if (runtime === RUNTIME_TYPES.ANTIGRAVITY_CLI) return { HOME: ensureAntigravityAccountHome(name, location) };
	if (runtime === RUNTIME_TYPES.CODEX_CLI) {
		return { [HARNESS_CONSTANTS.CODEX.HOME_ENV]: ensureCodexAccountHome(name, location), OPENAI_API_KEY: '' };
	}
	return crewlyAgentProfileEnv(name, location);
}

/**
 * Remove an account: its folder (Antigravity, Codex: with the login in it)
 * or its profile, and what Crewly stored for it.
 *
 * @param runtime - Runtime id
 * @param name - Account name (valid)
 * @param location - Overrides (tests)
 */
export function removeRuntimeAccount(runtime: string, name: string, location: RuntimeAccountsLocation = {}): void {
	const store = location.credentials ?? getHarnessCredentialsStore();
	if (runtime === RUNTIME_TYPES.ANTIGRAVITY_CLI) {
		forgetAntigravityAccountLogin(name, location);
		// Links only: removing them never touches what they point at.
		fs.rmSync(path.join(antigravityAccountsRoot(location.crewlyHome), name), { recursive: true, force: true });
		return;
	}
	if (runtime === RUNTIME_TYPES.CODEX_CLI) {
		store.setCodexApiKeyAccount?.(name, false);
		fs.rmSync(codexAccountHome(name, location.crewlyHome), { recursive: true, force: true });
		return;
	}
	if (runtime === RUNTIME_TYPES.CREWLY_AGENT) store.clearCrewlyAgentProfile?.(name);
}

/**
 * Whether an account exists here.
 *
 * @param runtime - Runtime id
 * @param name - Account name
 * @param location - Overrides (tests)
 * @returns True when it exists
 */
export function runtimeAccountExists(runtime: string, name: string, location: RuntimeAccountsLocation = {}): boolean {
	return describeRuntimeAccounts(location).some((a) => a.runtime === runtime && a.name === name);
}
