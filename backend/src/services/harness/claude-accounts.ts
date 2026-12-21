/**
 * The owner's other Claude Code accounts on this machine (issue #942).
 *
 * When the owner's Claude Code account runs out of usage, agents can move to
 * another account of the SAME owner before falling back to other runtimes.
 * Each account has its own config dir and its own login — Crewly never
 * switches accounts inside one login (in-place switching is unreliable
 * upstream, anthropics/claude-code#94195):
 *
 * - config dir: `<CREWLY_HOME>/claude-accounts/<name>/`, passed to Claude as
 *   `CLAUDE_CONFIG_DIR` (its own history, settings and `.claude.json`) — the
 *   only thing that selects the account;
 * - login: Claude Code's own (`claude auth login` with that config dir, which
 *   Crewly relays but never reads). Claude Code keeps it in the config dir
 *   or the keychain; Crewly stores no Claude.ai credential. Accounts signed
 *   in by an older Crewly keep working on the token it saved until they are
 *   signed in natively (claude-token-migration.service.ts).
 *
 * In a fallback chain an account is the entry `claude-code@<name>`; plain
 * `claude-code` is the machine's default login.
 *
 * Add only Claude Code accounts that the owner owns.
 *
 * @module services/harness/claude-accounts
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HARNESS_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { prepareClaudeConfigForCrewlyLogin } from './claude-config.utils.js';
import { cachedClaudeNativeLogin } from './claude-native-login.js';
import { getHarnessCredentialsStore, type HarnessCredentialsStore } from './harness-credentials.store.js';

const ACC = HARNESS_CONSTANTS.CLAUDE.ACCOUNTS;

/** A runtime target: a runtime, optionally on one of the owner's accounts. */
export interface RuntimeTarget {
	/** Runtime id (`claude-code`, `crewly-agent`, …) */
	runtime: string;
	/** Account name, for `claude-code@<name>` */
	account?: string;
}

/** One account as the API shows it. */
export interface ClaudeAccountInfo {
	name: string;
	/** Fallback chain entry (`claude-code@<name>`) */
	target: string;
	/** A login is stored (token) or present in its config dir */
	signedIn: boolean;
	/** `api_key`: runs on an Anthropic API key (pay per use); `subscription`: Claude Code's own login */
	kind: 'subscription' | 'api_key';
	/** Its config dir */
	configDir: string;
}

/** Where accounts live (injectable for tests). */
export interface ClaudeAccountsLocation {
	crewlyHome?: string;
	credentials?: Pick<HarnessCredentialsStore, 'getClaudeAccountToken' | 'listClaudeAccountsWithToken' | 'legacyClaudeTokenEnv'> &
		Partial<Pick<HarnessCredentialsStore, 'getClaudeAccountApiKey' | 'listClaudeApiKeyAccounts'>>;
}

/** An invalid account name. */
export class ClaudeAccountNameError extends Error {}

/**
 * Normalise an account name as written by a person.
 *
 * @param raw - e.g. "Work", " b "
 * @returns The name, lower-cased and trimmed
 */
export function normaliseClaudeAccountName(raw: string): string {
	return raw.trim().toLowerCase();
}

/**
 * Whether a (normalised) name can be an account name.
 *
 * @param name - Candidate
 * @returns True for 1–32 of `a-z0-9_-`, starting with a letter or digit, not a reserved word
 *
 * @example
 * ```ts
 * isValidClaudeAccountName('work'); // true
 * isValidClaudeAccountName('code'); // false (reserved)
 * ```
 */
export function isValidClaudeAccountName(name: string): boolean {
	return ACC.NAME_PATTERN.test(name) && !ACC.RESERVED_NAMES.includes(name);
}

/**
 * Validate and normalise an account name.
 *
 * @param raw - Name as given
 * @returns The normalised name
 * @throws ClaudeAccountNameError when it is not a valid name
 */
export function requireClaudeAccountName(raw: unknown): string {
	const name = typeof raw === 'string' ? normaliseClaudeAccountName(raw) : '';
	if (!isValidClaudeAccountName(name)) {
		throw new ClaudeAccountNameError(
			`Account names are 1–32 lower-case letters, digits, "-" or "_" (not ${ACC.RESERVED_NAMES.map((r) => `"${r}"`).join(', ')})`,
		);
	}
	return name;
}

/**
 * Split a runtime target.
 *
 * @param target - `claude-code`, `claude-code@work`, `crewly-agent`
 * @returns Runtime and account
 *
 * @example
 * ```ts
 * parseRuntimeTarget('claude-code@work'); // { runtime: 'claude-code', account: 'work' }
 * ```
 */
export function parseRuntimeTarget(target: string): RuntimeTarget {
	const at = target.indexOf(ACC.TARGET_SEPARATOR);
	if (at <= 0) return { runtime: target };
	return { runtime: target.slice(0, at), account: target.slice(at + 1) };
}

/**
 * The runtime of a target, without its account.
 *
 * @param target - Runtime target
 * @returns Runtime id
 */
export function baseRuntimeOf(target: string): string {
	return parseRuntimeTarget(target).runtime;
}

/**
 * The account of a target.
 *
 * @param target - Runtime target
 * @returns Account name, or null for a runtime's default login
 */
export function accountOf(target: string): string | null {
	return parseRuntimeTarget(target).account ?? null;
}

/**
 * Build a target.
 *
 * @param runtime - Runtime id
 * @param account - Account name (only Claude Code has accounts)
 * @returns `runtime` or `runtime@account`
 */
export function runtimeTarget(runtime: string, account?: string | null): string {
	return account ? `${runtime}${ACC.TARGET_SEPARATOR}${account}` : runtime;
}

/**
 * Whether a chain entry is one of the owner's Claude Code accounts.
 *
 * @param target - Chain entry
 * @returns True for `claude-code@<valid name>`
 */
export function isClaudeAccountTarget(target: string): boolean {
	const { runtime, account } = parseRuntimeTarget(target);
	return runtime === RUNTIME_TYPES.CLAUDE_CODE && account !== undefined && isValidClaudeAccountName(account);
}

/**
 * Directory holding every account's config dir.
 *
 * @param crewlyHome - CREWLY_HOME
 * @returns Absolute path
 */
export function claudeAccountsRoot(crewlyHome: string = getCrewlyHomePath()): string {
	return path.join(crewlyHome, ACC.DIR);
}

/**
 * An account's config dir (its `CLAUDE_CONFIG_DIR`).
 *
 * @param account - Account name (valid)
 * @param crewlyHome - CREWLY_HOME
 * @returns Absolute path
 */
export function claudeAccountConfigDir(account: string, crewlyHome: string = getCrewlyHomePath()): string {
	return path.join(claudeAccountsRoot(crewlyHome), account);
}

/**
 * Accounts known on this machine: a config dir exists or a token is stored.
 *
 * @param location - CREWLY_HOME / credentials overrides
 * @returns Sorted account names
 */
export function listClaudeAccounts(location: ClaudeAccountsLocation = {}): string[] {
	const names = new Set<string>();
	try {
		for (const entry of fs.readdirSync(claudeAccountsRoot(location.crewlyHome), { withFileTypes: true })) {
			if (entry.isDirectory() && isValidClaudeAccountName(entry.name)) names.add(entry.name);
		}
	} catch {
		// no accounts yet
	}
	try {
		const store = location.credentials ?? getHarnessCredentialsStore();
		for (const name of [...store.listClaudeAccountsWithToken(), ...(store.listClaudeApiKeyAccounts?.() ?? [])]) {
			if (isValidClaudeAccountName(name)) names.add(name);
		}
	} catch {
		// unreadable credentials: directories only
	}
	return [...names].sort();
}

/**
 * The Anthropic API key an account runs on, when it is an API key account
 * (pay per use) rather than a subscription login.
 *
 * @param account - Account name
 * @param location - Credentials override
 * @returns The key, or null
 */
export function claudeAccountApiKey(account: string, location: ClaudeAccountsLocation = {}): string | null {
	try {
		return (location.credentials ?? getHarnessCredentialsStore()).getClaudeAccountApiKey?.(account) ?? null;
	} catch {
		return null;
	}
}

/**
 * Whether an account has a login. An API key account has one while its key
 * is stored. Otherwise Claude Code's own state decides: its
 * credentials file in the account's config dir, or what `claude auth status`
 * last said for that config dir (it also sees a keychain login, which leaves
 * no file; the answer is refreshed by `refreshClaudeNativeLogins`). A token
 * an older Crewly saved still counts until the migration deletes it, because
 * it still works.
 *
 * @param account - Account name
 * @param location - CREWLY_HOME / credentials overrides
 * @returns True when signed in
 */
export function isClaudeAccountSignedIn(account: string, location: ClaudeAccountsLocation = {}): boolean {
	if (claudeAccountApiKey(account, location) !== null) return true;
	if (fs.existsSync(path.join(claudeAccountConfigDir(account, location.crewlyHome), HARNESS_CONSTANTS.CLAUDE.CREDENTIALS_FILE))) return true;
	if (cachedClaudeNativeLogin(account) === true) return true;
	try {
		return (location.credentials ?? getHarnessCredentialsStore()).getClaudeAccountToken(account) !== null;
	} catch {
		return false;
	}
}

/**
 * Every known account with its login state.
 *
 * @param location - CREWLY_HOME / credentials overrides
 * @returns Accounts
 */
export function describeClaudeAccounts(location: ClaudeAccountsLocation = {}): ClaudeAccountInfo[] {
	return listClaudeAccounts(location).map((name) => ({
		name,
		target: runtimeTarget(RUNTIME_TYPES.CLAUDE_CODE, name),
		signedIn: isClaudeAccountSignedIn(name, location),
		kind: claudeAccountApiKey(name, location) !== null ? 'api_key' : 'subscription',
		configDir: claudeAccountConfigDir(name, location.crewlyHome),
	}));
}

/**
 * Env that runs Claude Code on an account: its config dir, which is what
 * selects the account (the login is Claude Code's own, in that dir or the
 * keychain). The default login's credentials are blanked so they cannot win
 * over the account's (an empty value counts as unset for Claude Code).
 *
 * Transition only: an account signed in by an older Crewly still has its
 * saved token handed over (store.legacyClaudeTokenEnv) until its native login
 * is verified and the token deleted; after that the env carries no token.
 *
 * @param account - Account name
 * @param location - CREWLY_HOME / credentials overrides
 * @returns Env vars to merge over the session's env
 *
 * @example
 * ```ts
 * claudeAccountEnv('work'); // { CLAUDE_CONFIG_DIR: '~/.crewly/claude-accounts/work', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: '' }
 * ```
 */
export function claudeAccountEnv(account: string, location: ClaudeAccountsLocation = {}): Record<string, string> {
	// An API key account: the key is the login, handed only to this account's sessions.
	const apiKey = claudeAccountApiKey(account, location);
	if (apiKey) {
		return {
			[HARNESS_CONSTANTS.CLAUDE.CONFIG_DIR_ENV]: claudeAccountConfigDir(account, location.crewlyHome),
			[HARNESS_CONSTANTS.CLAUDE.OAUTH_TOKEN_ENV]: '',
			[HARNESS_CONSTANTS.CLAUDE.API_KEY_ENV]: apiKey,
		};
	}
	let legacy: Record<string, string> = {};
	try {
		legacy = (location.credentials ?? getHarnessCredentialsStore()).legacyClaudeTokenEnv(account);
	} catch {
		legacy = {};
	}
	return {
		[HARNESS_CONSTANTS.CLAUDE.CONFIG_DIR_ENV]: claudeAccountConfigDir(account, location.crewlyHome),
		[HARNESS_CONSTANTS.CLAUDE.OAUTH_TOKEN_ENV]: '',
		[HARNESS_CONSTANTS.CLAUDE.API_KEY_ENV]: '',
		...legacy,
	};
}

/**
 * Create an account's config dir (idempotent). A new dir starts with the
 * owner's own choices from the default login: Claude's `settings.json` and
 * the first-run answers in `.claude.json` (onboarding done, permission mode
 * accepted, theme), so an agent on the account does not stop at a first-run
 * screen the owner already answered. No credential is copied.
 *
 * @param account - Account name (valid)
 * @param options - CREWLY_HOME and the default login's location (tests)
 * @returns The config dir
 */
export function ensureClaudeAccountDir(
	account: string,
	options: { crewlyHome?: string; defaultEnv?: NodeJS.ProcessEnv; homeDir?: string } = {},
): string {
	const dir = claudeAccountConfigDir(account, options.crewlyHome);
	if (fs.existsSync(dir)) return dir;
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const env = options.defaultEnv ?? process.env;
	const home = options.homeDir ?? os.homedir();
	const defaultConfigDir = env[HARNESS_CONSTANTS.CLAUDE.CONFIG_DIR_ENV];
	const defaultDataDir = defaultConfigDir ? defaultConfigDir : path.join(home, HARNESS_CONSTANTS.CLAUDE.DATA_DIR);
	const defaultConfigFile = path.join(defaultConfigDir ? defaultConfigDir : home, HARNESS_CONSTANTS.CLAUDE.CONFIG_FILE);
	try {
		const settings = path.join(defaultDataDir, ACC.SETTINGS_FILE);
		if (fs.existsSync(settings)) fs.copyFileSync(settings, path.join(dir, ACC.SETTINGS_FILE));
	} catch {
		// the account starts with Claude's defaults
	}
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(defaultConfigFile, 'utf-8'));
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			const source = parsed as Record<string, unknown>;
			const copied: Record<string, unknown> = {};
			for (const key of ACC.COPIED_CONFIG_KEYS) if (key in source) copied[key] = source[key];
			if (Object.keys(copied).length > 0) {
				fs.writeFileSync(path.join(dir, HARNESS_CONSTANTS.CLAUDE.CONFIG_FILE), `${JSON.stringify(copied, null, 2)}\n`, {
					mode: HARNESS_CONSTANTS.CREDENTIALS_FILE_MODE,
				});
			}
		}
	} catch {
		// no default config to copy from
	}
	return dir;
}

/**
 * After an account's login: create its dir if needed and record Claude's
 * first-run "onboarding done" answer there (as for the default login).
 *
 * @param account - Account name (valid)
 * @param crewlyHome - CREWLY_HOME
 */
export function prepareClaudeAccountAfterLogin(account: string, crewlyHome?: string): void {
	const dir = ensureClaudeAccountDir(account, { crewlyHome });
	prepareClaudeConfigForCrewlyLogin({}, { env: { [HARNESS_CONSTANTS.CLAUDE.CONFIG_DIR_ENV]: dir } });
}

/**
 * Make an account run on an Anthropic API key: create its dir if needed,
 * store the key, and pre-approve the key in the account's Claude config so an
 * agent does not stop at "Do you want to use this API key?".
 *
 * @param account - Account name (valid)
 * @param apiKey - Anthropic API key (already checked)
 * @param location - CREWLY_HOME / credentials store
 */
export function setClaudeAccountApiKey(
	account: string,
	apiKey: string,
	location: { crewlyHome?: string; credentials?: Pick<HarnessCredentialsStore, 'setClaudeAccountApiKey'> } = {},
): void {
	const dir = ensureClaudeAccountDir(account, { crewlyHome: location.crewlyHome });
	(location.credentials ?? getHarnessCredentialsStore()).setClaudeAccountApiKey(account, apiKey);
	prepareClaudeConfigForCrewlyLogin({ apiKey }, { env: { [HARNESS_CONSTANTS.CLAUDE.CONFIG_DIR_ENV]: dir } });
}

/**
 * Remove an account: what is stored for it (legacy token, API key) and its config dir.
 *
 * @param account - Account name (valid)
 * @param location - CREWLY_HOME / credentials store
 */
export function removeClaudeAccount(account: string, location: { crewlyHome?: string; credentials?: Pick<HarnessCredentialsStore, 'clearClaudeAccount'> } = {}): void {
	(location.credentials ?? getHarnessCredentialsStore()).clearClaudeAccount(account);
	fs.rmSync(claudeAccountConfigDir(account, location.crewlyHome), { recursive: true, force: true });
}
