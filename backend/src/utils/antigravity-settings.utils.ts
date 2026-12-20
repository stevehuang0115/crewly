/**
 * Antigravity CLI (`agy`) user settings — auth provider and trusted workspaces.
 *
 * Antigravity CLI supports two auth modes:
 * - **Google OAuth** (default): no `modelProvider` key (or not `"gemini"`) in
 *   `~/.gemini/antigravity-cli/settings.json`; `agy` uses its Google account
 *   session from `agy login`.
 * - **Gemini API key**: `"modelProvider": "gemini"` in
 *   `~/.gemini/antigravity-cli/settings.json` plus `GEMINI_API_KEY` in the
 *   environment ("Only setting a GEMINI_API_KEY environment variable on its
 *   own has no effect").
 *
 * In both auth modes, Crewly records agent workspace folders in
 * `trustedWorkspaces` (the list agy itself appends to when the user answers
 * its folder-trust screen), so an agent started in a new project does not
 * stop on that screen.
 *
 * The settings file is agy's own: every other key is preserved, and a file
 * that is not a JSON object is never rewritten (the caller refuses to launch
 * instead).
 *
 * @module utils/antigravity-settings
 */

import { promises as fsPromises } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ANTIGRAVITY_CONSTANTS } from '../constants.js';
import { withOperationLock } from './file-io.utils.js';

/** What {@link ensureAntigravitySettings} / {@link ensureAntigravityApiKeyProvider} did. */
export type AntigravityProviderResult =
	/** The file was created or updated */
	| 'written'
	/** Provider and trusted folders were already as required */
	| 'unchanged'
	/** The file exists but is not a JSON object; left untouched */
	| 'unparseable'
	/** Reading or writing failed; nothing changed */
	| 'error';

/**
 * How to handle `modelProvider` when updating `~/.gemini/antigravity-cli/settings.json`:
 * - `gemini`: set `modelProvider: "gemini"` (Gemini API key mode)
 * - `oauth`: remove `modelProvider` if set to `"gemini"` (Google OAuth default backend)
 * - `preserve`: leave `modelProvider` untouched while still merging `trustedWorkspaces`
 */
export type AntigravityProviderMode = 'gemini' | 'oauth' | 'preserve';

/** Minimal logger accepted by this module. */
export interface AntigravitySettingsLogger {
	warn(message: string, meta?: Record<string, unknown>): void;
	info(message: string, meta?: Record<string, unknown>): void;
}

/** Options for {@link ensureAntigravityApiKeyProvider} / {@link ensureAntigravityOAuthProvider}. */
export interface EnsureAntigravityProviderOptions {
	/** Settings file; defaults to `~/.gemini/antigravity-cli/settings.json` */
	settingsPath?: string;
	/** Folders to add to `trustedWorkspaces` (absolute; relative ones are resolved) */
	trustedPaths?: readonly string[];
	logger?: AntigravitySettingsLogger;
}

/** Options for {@link ensureAntigravitySettings}. */
export interface EnsureAntigravitySettingsOptions extends EnsureAntigravityProviderOptions {
	/** How to update `modelProvider` (default: `preserve`) */
	providerMode?: AntigravityProviderMode;
}

/**
 * agy's config directory.
 *
 * @param homeDir - Home directory (injectable for tests)
 * @returns `~/.gemini/antigravity-cli`
 */
export function getAntigravityConfigDir(homeDir: string = os.homedir()): string {
	return path.join(homeDir, ...ANTIGRAVITY_CONSTANTS.CONFIG_DIR_SEGMENTS);
}

/**
 * agy's user settings file.
 *
 * @param homeDir - Home directory (injectable for tests)
 * @returns `~/.gemini/antigravity-cli/settings.json`
 */
export function getAntigravitySettingsPath(homeDir: string = os.homedir()): string {
	return path.join(getAntigravityConfigDir(homeDir), ANTIGRAVITY_CONSTANTS.SETTINGS_FILE);
}

/**
 * Parse agy settings text.
 *
 * @param raw - File content
 * @returns The settings object, `{}` for an empty file, or null when it is not a JSON object
 */
export function parseAntigravitySettings(raw: string): Record<string, unknown> | null {
	if (!raw.trim()) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

/**
 * Whether settings already select the Gemini API key provider.
 *
 * @param settings - Parsed settings
 * @returns True when `modelProvider` is `gemini`
 */
export function hasGeminiProvider(settings: Record<string, unknown>): boolean {
	return settings[ANTIGRAVITY_CONSTANTS.MODEL_PROVIDER_KEY] === ANTIGRAVITY_CONSTANTS.MODEL_PROVIDER_GEMINI;
}

/**
 * Merge `modelProvider` (according to `providerMode`) and `trustedWorkspaces`
 * into agy settings.
 *
 * Pure: returns a new object and whether anything changed. Existing trusted
 * folders keep their order; new ones are appended once.
 *
 * @param settings - Current settings
 * @param trustedPaths - Folders to trust
 * @param providerMode - `'gemini'` forces API-key mode, `'oauth'` clears `modelProvider: "gemini"`, `'preserve'` leaves `modelProvider` untouched (default `'preserve'`)
 * @returns The merged settings and a change flag
 */
export function mergeAntigravitySettings(
	settings: Record<string, unknown>,
	trustedPaths: readonly string[] = [],
	providerMode: AntigravityProviderMode = 'preserve',
): { settings: Record<string, unknown>; changed: boolean } {
	const next: Record<string, unknown> = { ...settings };
	let changed = false;
	if (providerMode === 'gemini' && !hasGeminiProvider(next)) {
		next[ANTIGRAVITY_CONSTANTS.MODEL_PROVIDER_KEY] = ANTIGRAVITY_CONSTANTS.MODEL_PROVIDER_GEMINI;
		changed = true;
	} else if (providerMode === 'oauth' && hasGeminiProvider(next)) {
		delete next[ANTIGRAVITY_CONSTANTS.MODEL_PROVIDER_KEY];
		changed = true;
	}
	const existing = next[ANTIGRAVITY_CONSTANTS.TRUSTED_WORKSPACES_KEY];
	const trusted: string[] = Array.isArray(existing) ? existing.filter((entry): entry is string => typeof entry === 'string') : [];
	const wanted = trustedPaths.filter((p) => typeof p === 'string' && p.length > 0).map((p) => path.resolve(p));
	const additions = wanted.filter((p, index) => !trusted.includes(p) && wanted.indexOf(p) === index);
	if (additions.length > 0 || (existing !== undefined && !Array.isArray(existing))) {
		next[ANTIGRAVITY_CONSTANTS.TRUSTED_WORKSPACES_KEY] = [...trusted, ...additions];
		changed = true;
	}
	return { settings: next, changed };
}

/**
 * Write the file atomically with agy's own mode (0600).
 *
 * @param settingsPath - Target
 * @param settings - Content
 */
async function writeSettingsFile(settingsPath: string, settings: Record<string, unknown>): Promise<void> {
	await fsPromises.mkdir(path.dirname(settingsPath), { recursive: true });
	const tmp = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
	await fsPromises.writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: ANTIGRAVITY_CONSTANTS.SETTINGS_FILE_MODE });
	await fsPromises.rename(tmp, settingsPath);
	await fsPromises.chmod(settingsPath, ANTIGRAVITY_CONSTANTS.SETTINGS_FILE_MODE);
}

/**
 * Update `~/.gemini/antigravity-cli/settings.json` with the requested
 * `providerMode` (`'gemini'`, `'oauth'`, or `'preserve'`) and trust the given
 * folders. Serialized per file so parallel agent launches do not lose each
 * other's trusted folders.
 *
 * @param options - Settings path, folders to trust, providerMode, logger
 * @returns What was done
 */
export async function ensureAntigravitySettings(options: EnsureAntigravitySettingsOptions = {}): Promise<AntigravityProviderResult> {
	const settingsPath = options.settingsPath ?? getAntigravitySettingsPath();
	const providerMode = options.providerMode ?? 'preserve';
	const logger = options.logger;
	return withOperationLock(settingsPath, async () => {
		let settings: Record<string, unknown> = {};
		try {
			const parsed = parseAntigravitySettings(await fsPromises.readFile(settingsPath, 'utf8'));
			if (parsed === null) {
				logger?.warn('Antigravity settings are not a JSON object; not changing them', { settingsPath });
				return 'unparseable';
			}
			settings = parsed;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				logger?.warn('Could not read Antigravity settings', { settingsPath, error: String(error) });
				return 'error';
			}
		}

		const merged = mergeAntigravitySettings(settings, options.trustedPaths ?? [], providerMode);
		if (!merged.changed) return 'unchanged';
		try {
			await writeSettingsFile(settingsPath, merged.settings);
			logger?.info('Antigravity settings updated', { settingsPath, providerMode, trustedPaths: options.trustedPaths?.length ?? 0 });
			return 'written';
		} catch (error) {
			logger?.warn('Could not write Antigravity settings', { settingsPath, error: String(error) });
			return 'error';
		}
	});
}

/**
 * Make agy use the Gemini API key provider, and trust the given folders.
 *
 * @param options - Settings path, folders to trust, logger
 * @returns What was done
 */
export async function ensureAntigravityApiKeyProvider(options: EnsureAntigravityProviderOptions = {}): Promise<AntigravityProviderResult> {
	return ensureAntigravitySettings({ ...options, providerMode: 'gemini' });
}

/**
 * Switch agy back to the default Google OAuth backend (remove
 * `modelProvider: "gemini"` if set), and trust any given folders.
 *
 * @param options - Settings path, folders to trust, logger
 * @returns What was done
 */
export async function ensureAntigravityOAuthProvider(options: EnsureAntigravityProviderOptions = {}): Promise<AntigravityProviderResult> {
	return ensureAntigravitySettings({ ...options, providerMode: 'oauth' });
}

/**
 * Read whether agy is set to the Gemini API key provider (status display).
 *
 * @param settingsPath - Settings file
 * @returns True / false, or null when the file is missing or unreadable
 */
export async function readAntigravityProviderIsGemini(settingsPath: string = getAntigravitySettingsPath()): Promise<boolean | null> {
	try {
		const parsed = parseAntigravitySettings(await fsPromises.readFile(settingsPath, 'utf8'));
		return parsed === null ? null : hasGeminiProvider(parsed);
	} catch {
		return null;
	}
}
