/**
 * Harness credentials store — the harness logins Crewly itself holds.
 *
 * An Anthropic API key has to reach agents somehow, so it lives here, in
 * `<crewlyHome>/harness-credentials.json` with mode 0600. Crewly no longer
 * saves Claude.ai sign-in tokens: Claude Code stores its own login (config
 * dir or keychain) and Anthropic's rules say developers may not collect or
 * store those. Older versions did save a `claude setup-token` token here
 * (`claude.oauthToken`, `claudeAccounts.<name>.oauthToken`); that data is
 * only read to keep an account working until the owner signs it in again,
 * then deleted (services/harness/claude-token-migration.service.ts). Codex
 * writes its own credentials (`$CODEX_HOME/auth.json`), so nothing is stored
 * for it unless a future flow needs the key. Antigravity CLI reads its Gemini
 * API key only from the environment, so Crewly keeps that key here too.
 *
 * {@link harnessEnvForAgents} turns the stored credentials into the env vars
 * injected into agent PTYs (and adds the user npm prefix to PATH).
 *
 * Secrets are never logged, never returned by the REST API and never put in
 * an error message.
 *
 * @module services/harness/harness-credentials.store
 */

import * as fs from 'fs';
import * as path from 'path';
import { ANTIGRAVITY_CONSTANTS, HARNESS_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { buildHarnessPath } from './harness-exec.utils.js';

/** Stored credentials. Every field is optional. */
export interface HarnessCredentials {
	claude?: {
		/** LEGACY, read-only: token an older Crewly saved from `claude setup-token`; removed by the migration */
		oauthToken?: string;
		/** Anthropic API key (exported as ANTHROPIC_API_KEY) */
		anthropicApiKey?: string;
		updatedAt?: string;
	};
	codex?: {
		/** OpenAI API key — only kept if a flow needs it (Codex stores its own login) */
		openaiApiKey?: string;
		updatedAt?: string;
	};
	antigravity?: {
		/** Gemini API key Antigravity CLI runs with (exported as GEMINI_API_KEY to antigravity-cli agents only) */
		geminiApiKey?: string;
		updatedAt?: string;
	};
	/**
	 * The owner's other Claude Code accounts (issue #942), keyed by account
	 * name. Each token goes only to sessions running on that account.
	 */
	claudeAccounts?: Record<string, { oauthToken?: string; updatedAt?: string }>;
	/**
	 * The owner's Claude Code accounts that run on an Anthropic API key (pay
	 * per use) instead of a subscription login, keyed by account name. Each
	 * key goes only to sessions running on that account. Kept apart from
	 * `claudeAccounts`, which the token migration prunes.
	 */
	claudeApiKeyAccounts?: Record<string, { apiKey?: string; updatedAt?: string }>;
	/**
	 * The Gemini API key Antigravity CLI falls back to (the
	 * `antigravity-cli@api` runtime fallback target) when the Google
	 * subscription login runs out. It goes only to sessions the fallback
	 * moved there, with `modelProvider: "gemini"` for that session alone;
	 * unlike `antigravity.geminiApiKey` it never switches agy as a whole.
	 */
	antigravityFallbackApiKey?: { apiKey?: string; updatedAt?: string };
	/**
	 * The owner's Codex accounts that run on an OpenAI API key, keyed by
	 * account name. Only a marker: Codex keeps the key itself, in that
	 * account's own `CODEX_HOME/auth.json` (`codex login --with-api-key`).
	 */
	codexApiKeyAccounts?: Record<string, { updatedAt?: string }>;
	/**
	 * Crewly Agent profiles (`crewly-agent@<name>` fallback targets): a
	 * provider/model and the API key it runs on, keyed by profile name. Each
	 * key goes only to sessions running on that profile.
	 */
	crewlyAgentProfiles?: Record<string, { model?: string; apiKey?: string; updatedAt?: string }>;
}

/** A Crewly Agent profile as stored (the key never leaves the backend). */
export interface CrewlyAgentProfileRecord {
	name: string;
	/** provider/model */
	model: string;
	apiKey: string;
}

/** Which stored Claude credential is active. */
export type StoredClaudeCredential = 'oauth_token' | 'api_key' | null;

/**
 * Whether a value is a non-empty string.
 *
 * @param value - Candidate
 * @returns True for a string with non-whitespace content
 */
function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Reads and writes `harness-credentials.json`.
 *
 * Reads the file on every call (no cache), so the CLI and a running backend
 * always see each other's writes.
 */
export class HarnessCredentialsStore {
	/**
	 * @param filePath - Credentials file; defaults to `<crewlyHome>/harness-credentials.json`
	 *   (resolved per call so `CREWLY_HOME` changes in tests are honoured)
	 */
	constructor(private readonly filePath?: string) {}

	/**
	 * Absolute path of the credentials file.
	 *
	 * @returns The path
	 */
	getFilePath(): string {
		return this.filePath ?? path.join(getCrewlyHomePath(), HARNESS_CONSTANTS.CREDENTIALS_FILE);
	}

	/**
	 * Read the stored credentials.
	 *
	 * @returns The credentials; an empty object when the file is missing or unreadable
	 */
	read(): HarnessCredentials {
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(this.getFilePath(), 'utf-8'));
			return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as HarnessCredentials) : {};
		} catch {
			return {};
		}
	}

	/**
	 * Write credentials atomically with mode 0600.
	 *
	 * The temp file is created with 0600 before any secret is written to it,
	 * then renamed over the target, and the target is chmod-ed again in case
	 * it pre-existed with a wider mode.
	 *
	 * @param credentials - Full credentials object
	 */
	write(credentials: HarnessCredentials): void {
		const file = this.getFilePath();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
		const fd = fs.openSync(tmp, 'w', HARNESS_CONSTANTS.CREDENTIALS_FILE_MODE);
		try {
			fs.writeSync(fd, `${JSON.stringify(credentials, null, 2)}\n`);
		} finally {
			fs.closeSync(fd);
		}
		fs.chmodSync(tmp, HARNESS_CONSTANTS.CREDENTIALS_FILE_MODE);
		fs.renameSync(tmp, file);
		fs.chmodSync(file, HARNESS_CONSTANTS.CREDENTIALS_FILE_MODE);
	}

	/**
	 * Store an Anthropic API key. Replaces a stored OAuth token.
	 *
	 * @param key - Anthropic API key
	 * @throws Error when the key is empty
	 */
	setAnthropicApiKey(key: string): void {
		if (!isNonEmptyString(key)) throw new Error('Anthropic API key is empty');
		const current = this.read();
		this.write({ ...current, claude: { anthropicApiKey: key.trim(), updatedAt: new Date().toISOString() } });
	}

	/**
	 * Store an OpenAI API key (only when a flow needs Crewly to hold it).
	 *
	 * @param key - OpenAI API key
	 * @throws Error when the key is empty
	 */
	setOpenaiApiKey(key: string): void {
		if (!isNonEmptyString(key)) throw new Error('OpenAI API key is empty');
		const current = this.read();
		this.write({ ...current, codex: { openaiApiKey: key.trim(), updatedAt: new Date().toISOString() } });
	}

	/**
	 * Store the Gemini API key Antigravity CLI runs with.
	 *
	 * @param key - Gemini API key
	 * @throws Error when the key is empty
	 */
	setAntigravityGeminiApiKey(key: string): void {
		if (!isNonEmptyString(key)) throw new Error('Gemini API key is empty');
		const current = this.read();
		this.write({ ...current, antigravity: { geminiApiKey: key.trim(), updatedAt: new Date().toISOString() } });
	}

	/**
	 * The stored Antigravity Gemini API key.
	 *
	 * @returns The key, or null when none is stored
	 */
	getAntigravityGeminiApiKey(): string | null {
		const key = this.read().antigravity?.geminiApiKey;
		return isNonEmptyString(key) ? key : null;
	}

	/**
	 * Forget the stored Antigravity key.
	 */
	clearAntigravity(): void {
		const current = this.read();
		if (!current.antigravity) return;
		const next: HarnessCredentials = { ...current };
		delete next.antigravity;
		this.write(next);
	}

	/**
	 * Forget the stored Claude credential.
	 */
	clearClaude(): void {
		const current = this.read();
		if (!current.claude) return;
		const next: HarnessCredentials = { ...current };
		delete next.claude;
		this.write(next);
	}

	/**
	 * LEGACY: the token an older Crewly saved for one of the owner's other
	 * Claude Code accounts (never written any more).
	 *
	 * @param account - Account name
	 * @returns The token, or null when none is stored
	 */
	getClaudeAccountToken(account: string): string | null {
		const token = this.read().claudeAccounts?.[account]?.oauthToken;
		return isNonEmptyString(token) ? token : null;
	}

	/**
	 * Account names with a stored token.
	 *
	 * @returns Names
	 */
	listClaudeAccountsWithToken(): string[] {
		const accounts = this.read().claudeAccounts ?? {};
		return Object.keys(accounts).filter((name) => isNonEmptyString(accounts[name]?.oauthToken));
	}

	/**
	 * The Anthropic API key one of the owner's Claude Code accounts runs on.
	 *
	 * @param account - Account name
	 * @returns The key, or null when the account is not an API key account
	 */
	getClaudeAccountApiKey(account: string): string | null {
		const key = this.read().claudeApiKeyAccounts?.[account]?.apiKey;
		return isNonEmptyString(key) ? key : null;
	}

	/**
	 * Account names that run on an API key.
	 *
	 * @returns Names
	 */
	listClaudeApiKeyAccounts(): string[] {
		const accounts = this.read().claudeApiKeyAccounts ?? {};
		return Object.keys(accounts).filter((name) => isNonEmptyString(accounts[name]?.apiKey));
	}

	/**
	 * Make an account run on an Anthropic API key (replaces its earlier key).
	 *
	 * @param account - Account name
	 * @param key - Anthropic API key
	 * @throws Error when the key is empty
	 */
	setClaudeAccountApiKey(account: string, key: string): void {
		if (!isNonEmptyString(key)) throw new Error('Anthropic API key is empty');
		const current = this.read();
		this.write({
			...current,
			claudeApiKeyAccounts: { ...(current.claudeApiKeyAccounts ?? {}), [account]: { apiKey: key.trim(), updatedAt: new Date().toISOString() } },
		});
	}

	/**
	 * The Gemini API key Antigravity CLI falls back to (pay per use).
	 *
	 * @returns The key, or null when none is stored
	 */
	getAntigravityFallbackApiKey(): string | null {
		const key = this.read().antigravityFallbackApiKey?.apiKey;
		return isNonEmptyString(key) ? key : null;
	}

	/**
	 * Store the Gemini API key Antigravity CLI falls back to (replaces an earlier one).
	 *
	 * @param key - Gemini API key
	 * @throws Error when the key is empty
	 */
	setAntigravityFallbackApiKey(key: string): void {
		if (!isNonEmptyString(key)) throw new Error('Gemini API key is empty');
		this.write({ ...this.read(), antigravityFallbackApiKey: { apiKey: key.trim(), updatedAt: new Date().toISOString() } });
	}

	/** Forget the Gemini API key Antigravity CLI falls back to. */
	clearAntigravityFallbackApiKey(): void {
		const current = this.read();
		if (!current.antigravityFallbackApiKey) return;
		const next = { ...current };
		delete next.antigravityFallbackApiKey;
		this.write(next);
	}

	/**
	 * Codex account names that run on an OpenAI API key.
	 *
	 * @returns Names
	 */
	listCodexApiKeyAccounts(): string[] {
		return Object.keys(this.read().codexApiKeyAccounts ?? {});
	}

	/**
	 * Record (or forget) that a Codex account runs on an API key. The key
	 * itself is Codex's, in the account's CODEX_HOME.
	 *
	 * @param account - Account name
	 * @param apiKey - True to mark it, false to forget it
	 */
	setCodexApiKeyAccount(account: string, apiKey: boolean): void {
		const current = this.read();
		const marks = { ...(current.codexApiKeyAccounts ?? {}) };
		if (apiKey) marks[account] = { updatedAt: new Date().toISOString() };
		else if (marks[account]) delete marks[account];
		else return;
		const next: HarnessCredentials = { ...current, codexApiKeyAccounts: marks };
		if (Object.keys(marks).length === 0) delete next.codexApiKeyAccounts;
		this.write(next);
	}

	/**
	 * Every Crewly Agent profile with a model and a key.
	 *
	 * @returns Profiles, sorted by name
	 */
	listCrewlyAgentProfiles(): CrewlyAgentProfileRecord[] {
		const profiles = this.read().crewlyAgentProfiles ?? {};
		return Object.keys(profiles)
			.sort()
			.flatMap((name) => {
				const p = profiles[name];
				return p && isNonEmptyString(p.model) && isNonEmptyString(p.apiKey) ? [{ name, model: p.model, apiKey: p.apiKey }] : [];
			});
	}

	/**
	 * One Crewly Agent profile.
	 *
	 * @param name - Profile name
	 * @returns The profile, or null
	 */
	getCrewlyAgentProfile(name: string): CrewlyAgentProfileRecord | null {
		return this.listCrewlyAgentProfiles().find((p) => p.name === name) ?? null;
	}

	/**
	 * Save a Crewly Agent profile (replaces one of the same name).
	 *
	 * @param name - Profile name
	 * @param model - provider/model
	 * @param apiKey - The provider's API key
	 * @throws Error when the model or key is empty
	 */
	setCrewlyAgentProfile(name: string, model: string, apiKey: string): void {
		if (!isNonEmptyString(model) || !isNonEmptyString(apiKey)) throw new Error('A profile needs a model and an API key');
		const current = this.read();
		this.write({
			...current,
			crewlyAgentProfiles: {
				...(current.crewlyAgentProfiles ?? {}),
				[name]: { model: model.trim(), apiKey: apiKey.trim(), updatedAt: new Date().toISOString() },
			},
		});
	}

	/**
	 * Forget a Crewly Agent profile.
	 *
	 * @param name - Profile name
	 */
	clearCrewlyAgentProfile(name: string): void {
		const current = this.read();
		if (!current.crewlyAgentProfiles?.[name]) return;
		const profiles = { ...current.crewlyAgentProfiles };
		delete profiles[name];
		const next: HarnessCredentials = { ...current, crewlyAgentProfiles: profiles };
		if (Object.keys(profiles).length === 0) delete next.crewlyAgentProfiles;
		this.write(next);
	}

	/**
	 * Forget what is stored for one of the owner's other Claude Code accounts
	 * (its legacy token and its API key). A key goes away with its last entry.
	 *
	 * @param account - Account name
	 */
	clearClaudeAccount(account: string): void {
		const current = this.read();
		if (!current.claudeAccounts?.[account] && !current.claudeApiKeyAccounts?.[account]) return;
		const next: HarnessCredentials = { ...current };
		if (current.claudeAccounts?.[account]) {
			const accounts = { ...current.claudeAccounts };
			delete accounts[account];
			if (Object.keys(accounts).length > 0) next.claudeAccounts = accounts;
			else delete next.claudeAccounts;
		}
		if (current.claudeApiKeyAccounts?.[account]) {
			const keys = { ...current.claudeApiKeyAccounts };
			delete keys[account];
			if (Object.keys(keys).length > 0) next.claudeApiKeyAccounts = keys;
			else delete next.claudeApiKeyAccounts;
		}
		this.write(next);
	}

	/**
	 * LEGACY: the default login's token an older Crewly saved.
	 *
	 * @returns The token, or null
	 */
	getLegacyClaudeOauthToken(): string | null {
		const token = this.read().claude?.oauthToken;
		return isNonEmptyString(token) ? token : null;
	}

	/**
	 * Delete the default login's legacy token. The `claude` key is removed
	 * when nothing but bookkeeping is left (a stored API key stays).
	 */
	clearLegacyClaudeOauthToken(): void {
		const current = this.read();
		if (!current.claude || !('oauthToken' in current.claude)) return;
		const { oauthToken: _removed, ...rest } = current.claude;
		const next: HarnessCredentials = { ...current };
		if (isNonEmptyString(rest.anthropicApiKey)) next.claude = rest;
		else delete next.claude;
		this.write(next);
	}

	/**
	 * Remove what an older Crewly left for Claude sign-in tokens once no token
	 * is stored: empty `claudeAccounts` entries or object, an empty
	 * `claude.oauthToken`, and a `claude` object holding nothing but
	 * bookkeeping. A stored API key and every other key stay untouched. Does
	 * nothing (and does not rewrite the file) when there is nothing to remove.
	 */
	pruneLegacyClaudeKeys(): void {
		const current = this.read();
		const next: HarnessCredentials = { ...current };
		let changed = false;
		if (next.claudeAccounts) {
			const kept = Object.fromEntries(Object.entries(next.claudeAccounts).filter(([, v]) => isNonEmptyString(v?.oauthToken)));
			if (Object.keys(kept).length !== Object.keys(next.claudeAccounts).length || Object.keys(kept).length === 0) {
				changed = true;
				if (Object.keys(kept).length > 0) next.claudeAccounts = kept;
				else delete next.claudeAccounts;
			}
		}
		if (next.claude && !isNonEmptyString(next.claude.oauthToken)) {
			const { oauthToken: _unused, updatedAt: _stamp, ...rest } = next.claude;
			if (Object.keys(rest).length === 0) {
				delete next.claude;
				changed = true;
			} else if ('oauthToken' in next.claude) {
				next.claude = { ...rest, ...(next.claude.updatedAt ? { updatedAt: next.claude.updatedAt } : {}) };
				changed = true;
			}
		}
		if (changed) this.write(next);
	}

	/**
	 * Env that keeps an account working with the token an older Crewly saved
	 * for it. LEGACY, transition only: empty once the account's native login
	 * is verified and the token deleted. This is the only place the token is
	 * handed to a Claude Code process.
	 *
	 * @param account - Named account; null = the default login
	 * @returns `{ CLAUDE_CODE_OAUTH_TOKEN }`, or `{}` when no token is stored
	 */
	legacyClaudeTokenEnv(account: string | null): Record<string, string> {
		const token = account ? this.getClaudeAccountToken(account) : this.getLegacyClaudeOauthToken();
		return token ? { [HARNESS_CONSTANTS.CLAUDE.OAUTH_TOKEN_ENV]: token } : {};
	}

	/**
	 * Which Claude credential Crewly holds (never the value).
	 *
	 * @returns `oauth_token`, `api_key` or null
	 */
	getClaudeCredentialKind(): StoredClaudeCredential {
		const claude = this.read().claude;
		if (isNonEmptyString(claude?.oauthToken)) return 'oauth_token';
		if (isNonEmptyString(claude?.anthropicApiKey)) return 'api_key';
		return null;
	}

	/**
	 * Env vars to inject into agent sessions.
	 *
	 * Always sets PATH (user npm prefix bin first, see harness-exec.utils).
	 * Adds `ANTHROPIC_API_KEY` when Crewly holds one (and, during the token
	 * migration only, the legacy token of the default login). Nothing is added for Codex: it reads its own
	 * `auth.json`.
	 *
	 * For an `antigravity-cli` session it also adds the stored Gemini key as
	 * `GEMINI_API_KEY` (Antigravity reads the key only from the environment)
	 * and `AGY_CLI_DISABLE_AUTO_UPDATE`. The key is scoped to that runtime on
	 * purpose: in a Gemini CLI session an unexpected GEMINI_API_KEY brings up
	 * Gemini's "Existing API key detected" dialog for Google-login users.
	 *
	 * @param baseEnv - Environment whose PATH is extended (defaults to process.env)
	 * @param runtimeType - Runtime the session will run, when known
	 * @returns Env map to merge into the agent's spawn env
	 */
	harnessEnvForAgents(baseEnv: NodeJS.ProcessEnv = process.env, runtimeType?: string): Record<string, string> {
		const env: Record<string, string> = { PATH: buildHarnessPath(baseEnv.PATH) };
		const stored = this.read();
		const claude = stored.claude;
		const legacy = this.legacyClaudeTokenEnv(null);
		if (Object.keys(legacy).length > 0) {
			Object.assign(env, legacy);
		} else if (isNonEmptyString(claude?.anthropicApiKey)) {
			env[HARNESS_CONSTANTS.CLAUDE.API_KEY_ENV] = claude.anthropicApiKey;
		}
		if (runtimeType === RUNTIME_TYPES.ANTIGRAVITY_CLI) {
			env[ANTIGRAVITY_CONSTANTS.DISABLE_AUTO_UPDATE_ENV] = ANTIGRAVITY_CONSTANTS.DISABLE_AUTO_UPDATE_VALUE;
			const key = stored.antigravity?.geminiApiKey;
			if (isNonEmptyString(key)) env[ANTIGRAVITY_CONSTANTS.API_KEY_ENV] = key;
		}
		return env;
	}
}

/** Process-wide default store (path resolved per call from CREWLY_HOME). */
const defaultStore = new HarnessCredentialsStore();

/**
 * The default credentials store.
 *
 * @returns Store backed by `<crewlyHome>/harness-credentials.json`
 */
export function getHarnessCredentialsStore(): HarnessCredentialsStore {
	return defaultStore;
}

/**
 * Env vars to inject into agent sessions, from the default store.
 *
 * Never throws: a broken credentials file yields just the PATH.
 *
 * @param baseEnv - Environment whose PATH is extended (defaults to process.env)
 * @param runtimeType - Runtime the session will run (adds runtime-scoped vars such as Antigravity's key)
 * @returns Env map (PATH plus any credential env var)
 *
 * @example
 * ```ts
 * const env = { ...identityEnv, ...harnessEnvForAgents(process.env, 'antigravity-cli') };
 * ```
 */
export function harnessEnvForAgents(baseEnv: NodeJS.ProcessEnv = process.env, runtimeType?: string): Record<string, string> {
	try {
		return defaultStore.harnessEnvForAgents(baseEnv, runtimeType);
	} catch {
		return { PATH: buildHarnessPath(baseEnv.PATH) };
	}
}
