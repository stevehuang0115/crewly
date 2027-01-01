/**
 * Store for a Crewly Plugin's user settings and prompt overrides.
 *
 * Everything lives under `~/.crewly/plugin-data/<id>/`, outside the install
 * folder, so updating or reinstalling a plugin never touches it:
 *
 *   settings.json          current values (never secrets)
 *   settings-schema.json   copy of the plugin's schema, for validation
 *   prompts/<name>.md      the user's override of a shipped prompt
 *   prompts-default/<name>.md  mirror of the shipped prompt
 *   prompts-meta.json      hash of the default each override was edited from
 */

import { brand } from '../../../../config/brand.js';
import { createHash, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { homedir } from 'os';
import path from 'path';
import { LoggerService } from '../core/logger.service.js';
import { CREWLY_CONSTANTS, CREWLY_PLUGIN_DATA_CONSTANTS as C } from '../../../../config/index.js';
import type {
	PluginSettingProperty,
	PluginSettingValue,
	PluginSettingsManifest,
	PluginSettingsSchema,
	PromptStatus,
	SettingsMergeReport,
} from './plugin-settings.types.js';

/** Thrown for invalid ids, names, keys, values or schemas. */
export class PluginDataError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'PluginDataError';
	}
}

const logger = LoggerService.getInstance().createComponentLogger('PluginSettings');

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** True when `value` is a valid value for the schema property. */
function matchesProperty(prop: PluginSettingProperty, value: unknown): value is PluginSettingValue {
	if (typeof value !== prop.type) return false;
	if (typeof value === 'number' && !Number.isFinite(value)) return false;
	if (typeof value === 'string' && value.length > C.MAX_STRING_LENGTH) return false;
	if (prop.enum && !prop.enum.includes(value as PluginSettingValue)) return false;
	if (typeof value === 'number') {
		if (prop.minimum !== undefined && value < prop.minimum) return false;
		if (prop.maximum !== undefined && value > prop.maximum) return false;
	}
	return true;
}

/** Reads a JSON file, returning `fallback` when it is missing or not valid JSON. */
async function readJson<T>(file: string, fallback: T): Promise<T> {
	try {
		return JSON.parse(await fs.readFile(file, 'utf8')) as T;
	} catch {
		return fallback;
	}
}

/** A settings file that is valid JSON and a plain object, or why it is not. */
type ObjectRead = { kind: 'ok'; value: Record<string, unknown> } | { kind: 'missing' } | { kind: 'corrupt' };

/** Reads a JSON file that must hold a plain object (not null, an array or a scalar). */
async function readJsonObject(file: string): Promise<ObjectRead> {
	const text = await readText(file);
	if (text === undefined) return { kind: 'missing' };
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { kind: 'ok', value: parsed as Record<string, unknown> };
	} catch { /* fall through */ }
	return { kind: 'corrupt' };
}

/** Reads a text file, returning undefined when it cannot be read. */
async function readText(file: string): Promise<string | undefined> {
	try {
		return await fs.readFile(file, 'utf8');
	} catch {
		return undefined;
	}
}

/**
 * Reads and writes one machine's plugin-data folder.
 *
 * @example
 * ```typescript
 * const store = new PluginSettingsService();
 * await store.applyManifest('video-studio', { schema, defaults }, { 'storyboard': 'Write…' });
 * await store.setSettings('video-studio', { clipLength: 8 });
 * ```
 */
export class PluginSettingsService {
	private readonly baseDir: string;
	/** Tail of the write queue for each plugin id: writes to one plugin run one at a time. */
	private readonly queues = new Map<string, Promise<unknown>>();

	/** @param baseDir - Root of all plugin data; defaults to ~/.crewly/plugin-data */
	constructor(baseDir?: string) {
		this.baseDir = baseDir ?? path.join(homedir(), CREWLY_CONSTANTS.PATHS.CREWLY_HOME, C.DIR_NAME);
	}

	/** Refuses anything that is not a plain plugin id. @throws PluginDataError */
	assertPluginId(id: string): void {
		if (typeof id !== 'string' || !C.ID_PATTERN.test(id)) throw new PluginDataError(`Invalid plugin id: ${JSON.stringify(id)}`);
	}

	/** Refuses anything that is not a plain prompt name. @throws PluginDataError */
	assertPromptName(name: string): void {
		if (typeof name !== 'string' || !C.PROMPT_NAME_PATTERN.test(name)) throw new PluginDataError(`Invalid prompt name: ${JSON.stringify(name)}`);
	}

	/**
	 * Checks a settings manifest: key names, types, secret-looking keys and
	 * that every default matches its property.
	 * @throws PluginDataError describing the first problem
	 */
	validateManifest(manifest: PluginSettingsManifest): void {
		const props = manifest?.schema?.properties;
		if (!props || typeof props !== 'object') throw new PluginDataError('settings.schema.properties is required');
		const keys = Object.keys(props);
		if (keys.length > C.MAX_SETTINGS) throw new PluginDataError(`Too many settings (max ${C.MAX_SETTINGS})`);
		for (const key of keys) {
			if (!C.SETTING_KEY_PATTERN.test(key)) throw new PluginDataError(`Invalid setting key: ${key}`);
			if (C.SECRET_KEY_PATTERN.test(key)) {
				throw new PluginDataError(brand`Setting "${key}" looks like a secret; secrets belong in Crewly's key store, not plugin settings`);
			}
			const prop = props[key];
			if (!prop || !['string', 'number', 'boolean'].includes(prop.type)) throw new PluginDataError(`Setting "${key}" has an unsupported type`);
		}
		for (const [key, value] of Object.entries(manifest.defaults ?? {})) {
			if (!props[key]) throw new PluginDataError(`Default for unknown setting "${key}"`);
			if (!matchesProperty(props[key], value)) throw new PluginDataError(`Default for "${key}" does not match its schema`);
		}
	}

	/** Runs `fn` after every earlier write for the same plugin has finished. */
	private serialise<T>(id: string, fn: () => Promise<T>): Promise<T> {
		this.assertPluginId(id);
		const run = (this.queues.get(id) ?? Promise.resolve()).then(fn, fn);
		const tail = run.catch(() => undefined);
		this.queues.set(id, tail);
		void tail.then(() => { if (this.queues.get(id) === tail) this.queues.delete(id); });
		return run;
	}

	/**
	 * Reads the stored settings for a write. A file that is not a JSON object is
	 * renamed aside (never overwritten) and logged, so the user can recover it.
	 */
	private async readStoredForWrite(id: string): Promise<Record<string, unknown>> {
		const file = path.join(this.dir(id), C.SETTINGS_FILE);
		const read = await readJsonObject(file);
		if (read.kind === 'ok') return read.value;
		if (read.kind === 'corrupt') {
			const aside = `${file}${C.CORRUPT_SUFFIX}${Date.now()}`;
			await fs.rename(file, aside);
			logger.warn(`Plugin "${id}" settings were unreadable; kept as ${aside} and started again from defaults`);
		}
		return {};
	}

	/** Absolute path of the plugin's folder. @throws PluginDataError for a bad id */
	private dir(id: string): string {
		this.assertPluginId(id);
		return path.join(this.baseDir, id);
	}

	/** Absolute path of a prompt override or mirrored default. @throws PluginDataError for a bad id or name */
	private promptFile(id: string, kind: 'override' | 'default', name: string): string {
		this.assertPromptName(name);
		return path.join(this.dir(id), kind === 'override' ? C.PROMPTS_DIR : C.DEFAULT_PROMPTS_DIR, `${name}.md`);
	}

	/** Writes a file through a uniquely named temp file, so a reader never sees half a file. */
	private async writeAtomic(file: string, text: string): Promise<void> {
		await fs.mkdir(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
		try {
			await fs.writeFile(tmp, text, 'utf8');
			await fs.rename(tmp, file);
		} catch (err) {
			await fs.rm(tmp, { force: true });
			throw err;
		}
	}

	/**
	 * Called on install and update. Merges the new schema into the existing
	 * settings: new keys get defaults, removed keys stay in the file but are
	 * ignored (and reported once), a key whose type changed resets to its
	 * default, everything else is kept. Mirrors the shipped prompts.
	 * @throws PluginDataError when the manifest is invalid
	 */
	async applyManifest(
		id: string,
		manifest: PluginSettingsManifest | undefined,
		defaultPrompts?: Record<string, string>,
	): Promise<SettingsMergeReport> {
		return this.serialise(id, () => this.applyManifestNow(id, manifest, defaultPrompts));
	}

	private async applyManifestNow(
		id: string,
		manifest: PluginSettingsManifest | undefined,
		defaultPrompts?: Record<string, string>,
	): Promise<SettingsMergeReport> {
		const dir = this.dir(id);
		const report: SettingsMergeReport = { values: {}, added: [], removed: [], reset: [] };
		// Validate everything before the first write: a bad manifest or prompt
		// name must not leave a half-applied update.
		if (manifest) this.validateManifest(manifest);
		for (const [name, text] of Object.entries(defaultPrompts ?? {})) {
			this.assertPromptName(name);
			if (typeof text !== 'string' || Buffer.byteLength(text) > C.MAX_PROMPT_BYTES) throw new PluginDataError(`Prompt "${name}" is missing or too large`);
		}
		if (manifest) {
			const props = manifest.schema.properties;
			const stored = await this.readStoredForWrite(id);
			const next: Record<string, unknown> = { ...stored };
			for (const key of Object.keys(props)) {
				const def = manifest.defaults?.[key];
				if (!(key in stored)) {
					if (def !== undefined) { next[key] = def; report.added.push(key); }
				} else if (typeof stored[key] !== props[key].type) {
					if (def !== undefined) next[key] = def; else delete next[key];
					report.reset.push(key);
				} else if (!matchesProperty(props[key], stored[key])) {
					// Same type but outside the new enum/range: reset only this key.
					if (def !== undefined) next[key] = def; else delete next[key];
					report.reset.push(key);
				}
			}
			// Removed keys stay in the file but are reported only the first time.
			const removedNow = Object.keys(stored).filter((k) => !(k in props));
			const reportedFile = path.join(dir, C.REPORTED_REMOVED_FILE);
			const reported = new Set(await readJson<string[]>(reportedFile, []));
			report.removed = removedNow.filter((k) => !reported.has(k));
			await this.writeAtomic(path.join(dir, C.SETTINGS_FILE), JSON.stringify(next, null, 2) + '\n');
			await this.writeAtomic(path.join(dir, C.SCHEMA_FILE), JSON.stringify(manifest, null, 2) + '\n');
			await this.writeAtomic(reportedFile, JSON.stringify(removedNow, null, 2) + '\n');
			report.values = this.activeValues(next, props);
		}
		if (defaultPrompts) {
			for (const [name, text] of Object.entries(defaultPrompts)) {
				await this.writeAtomic(this.promptFile(id, 'default', name), text);
			}
			// A prompt this version no longer ships: drop its mirror, keep the user's override.
			try {
				for (const f of await fs.readdir(path.join(dir, C.DEFAULT_PROMPTS_DIR))) {
					if (f.endsWith('.md') && !(f.slice(0, -3) in defaultPrompts)) await fs.rm(path.join(dir, C.DEFAULT_PROMPTS_DIR, f), { force: true });
				}
			} catch { /* mirror folder not created yet */ }
		}
		return report;
	}

	/** Values of the keys the schema still has; keys it dropped are left out. */
	private activeValues(all: Record<string, unknown>, props: PluginSettingsSchema['properties']): Record<string, PluginSettingValue> {
		const out: Record<string, PluginSettingValue> = {};
		for (const key of Object.keys(props)) if (key in all) out[key] = all[key] as PluginSettingValue;
		return out;
	}

	/** The user's current values for keys in the schema (removed keys are left out). */
	async getSettings(id: string): Promise<{ values: Record<string, PluginSettingValue>; schema?: PluginSettingsSchema; defaults: Record<string, PluginSettingValue> }> {
		const dir = this.dir(id);
		const read = await readJsonObject(path.join(dir, C.SETTINGS_FILE));
		const stored = read.kind === 'ok' ? read.value : {};
		const manifest = await readJson<PluginSettingsManifest | undefined>(path.join(dir, C.SCHEMA_FILE), undefined);
		if (!manifest) return { values: stored as Record<string, PluginSettingValue>, defaults: {} };
		return { values: this.activeValues(stored, manifest.schema.properties), schema: manifest.schema, defaults: manifest.defaults ?? {} };
	}

	/**
	 * Changes some settings. Every key must exist in the schema and the value
	 * must match its type, enum and range; nothing is written if any is wrong.
	 * @throws PluginDataError for unknown plugin, unknown key or bad value
	 */
	async setSettings(id: string, patch: Record<string, unknown>): Promise<Record<string, PluginSettingValue>> {
		return this.serialise(id, () => this.setSettingsNow(id, patch));
	}

	private async setSettingsNow(id: string, patch: Record<string, unknown>): Promise<Record<string, PluginSettingValue>> {
		const dir = this.dir(id);
		const manifest = await readJson<PluginSettingsManifest | undefined>(path.join(dir, C.SCHEMA_FILE), undefined);
		if (!manifest) throw new PluginDataError(`Plugin "${id}" has no settings`);
		const props = manifest.schema.properties;
		for (const [key, value] of Object.entries(patch)) {
			if (!Object.prototype.hasOwnProperty.call(props, key)) throw new PluginDataError(`Unknown setting "${key}"`);
			if (!matchesProperty(props[key], value)) throw new PluginDataError(`Invalid value for "${key}"`);
		}
		const stored = await this.readStoredForWrite(id);
		const next = { ...stored, ...patch };
		await this.writeAtomic(path.join(dir, C.SETTINGS_FILE), JSON.stringify(next, null, 2) + '\n');
		return this.activeValues(next, props);
	}

	/** Names of the prompts the plugin ships or the user overrides. */
	async listPrompts(id: string): Promise<PromptStatus[]> {
		const dir = this.dir(id);
		const names = new Set<string>();
		for (const sub of [C.PROMPTS_DIR, C.DEFAULT_PROMPTS_DIR]) {
			try {
				for (const f of await fs.readdir(path.join(dir, sub))) if (f.endsWith('.md')) names.add(f.slice(0, -3));
			} catch { /* folder not created yet */ }
		}
		const out: PromptStatus[] = [];
		for (const name of [...names].filter((n) => C.PROMPT_NAME_PATTERN.test(n)).sort()) out.push(await this.getPrompt(id, name));
		return out;
	}

	/** State of one prompt, including "default changed since you edited". */
	async getPrompt(id: string, name: string): Promise<PromptStatus> {
		const override = await readText(this.promptFile(id, 'override', name));
		const defaultText = await readText(this.promptFile(id, 'default', name));
		const meta = await readJson<Record<string, string>>(path.join(this.dir(id), C.PROMPT_META_FILE), {});
		const overridden = override !== undefined;
		const changed = overridden && defaultText !== undefined && meta[name] !== undefined && meta[name] !== sha(defaultText);
		return {
			name,
			overridden,
			source: overridden ? 'override' : defaultText !== undefined ? 'default' : 'none',
			defaultChangedSinceEdit: changed,
			...(overridden ? { override } : {}),
			...(defaultText !== undefined ? { defaultText } : {}),
		};
	}

	/** The text a run should use: the override if present, else the shipped default. */
	async resolvePrompt(id: string, name: string): Promise<string | undefined> {
		const p = await this.getPrompt(id, name);
		return p.override ?? p.defaultText;
	}

	/**
	 * Saves the user's edit and records which default it was made from.
	 * @throws PluginDataError for a bad name or an oversize prompt
	 */
	async setPromptOverride(id: string, name: string, text: string): Promise<void> {
		this.promptFile(id, 'override', name); // refuse a bad id or name before queueing
		return this.serialise(id, () => this.setPromptOverrideNow(id, name, text));
	}

	private async setPromptOverrideNow(id: string, name: string, text: string): Promise<void> {
		if (typeof text !== 'string' || Buffer.byteLength(text) > C.MAX_PROMPT_BYTES) throw new PluginDataError('Prompt text missing or too large');
		const file = this.promptFile(id, 'override', name);
		await this.writeAtomic(file, text);
		const defaultText = await readText(this.promptFile(id, 'default', name));
		await this.updateMeta(id, name, defaultText === undefined ? undefined : sha(defaultText));
	}

	/** Deletes the override so the shipped default applies again. */
	async resetPrompt(id: string, name: string): Promise<void> {
		const file = this.promptFile(id, 'override', name);
		return this.serialise(id, async () => {
			await fs.rm(file, { force: true });
			await this.updateMeta(id, name, undefined);
		});
	}

	/** Records (or clears) the hash of the default a prompt override was edited from. */
	private async updateMeta(id: string, name: string, hash: string | undefined): Promise<void> {
		const file = path.join(this.dir(id), C.PROMPT_META_FILE);
		const meta = await readJson<Record<string, string>>(file, {});
		if (hash === undefined) delete meta[name]; else meta[name] = hash;
		await this.writeAtomic(file, JSON.stringify(meta, null, 2) + '\n');
	}
}

let sharedService: PluginSettingsService | undefined;

/**
 * The one PluginSettingsService of this process. The write queue lives inside
 * each instance, so the installer and the HTTP router must share this one or an
 * install/update and an owner's edit could overwrite each other.
 *
 * @returns The shared service (created on first use)
 */
export function getSharedPluginSettingsService(): PluginSettingsService {
	if (!sharedService) sharedService = new PluginSettingsService();
	return sharedService;
}
