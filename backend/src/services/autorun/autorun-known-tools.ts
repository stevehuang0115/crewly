/**
 * The built-in list of well-known public tools that start without asking the
 * owner, and the conditions under which a listed entry is still asked about.
 *
 * Exact match only, on the parsed config entry. No judgement is involved, and
 * being in the project already is never a reason to pass.
 *
 * @see specs/2026-12-16-autorun-precheck.md
 * @module services/autorun/autorun-known-tools
 */
import * as fs from 'fs';
import * as path from 'path';
import dotenv from 'dotenv';
import { AUTORUN_CONSTANTS } from '../../constants.js';
import type { AutorunItem, AutorunScan } from './autorun-scanner.js';
import type { AutorunState } from './autorun-approval.store.js';
import { redactSecrets } from '../../utils/secret-redactor.js';

const KNOWN = AUTORUN_CONSTANTS.KNOWN_TOOLS;
const PLUGIN_ENABLED = 'plugin enabled';

/**
 * The listed name of an MCP server entry, when it is exactly one on the list:
 * `command` and `args` and no other key, with an identical argument list.
 *
 * @param entry - Parsed `mcpServers` entry
 * @returns Listed name, or undefined when the entry has to be asked about
 */
export function listedMcpEntry(entry: unknown): string | undefined {
	if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
	if (Object.keys(entry).sort().join(',') !== 'args,command') return undefined;
	const { command, args } = entry as { command: unknown; args: unknown };
	if (command !== KNOWN.MCP_COMMAND || !Array.isArray(args)) return undefined;
	return KNOWN.MCP.find((tool) => tool.ARGS.some((listed) =>
		listed.length === args.length && listed.every((arg, i) => args[i] === arg),
	))?.NAME;
}

/**
 * The listed name of an enabled plugin, when it comes from the official
 * marketplace and is switched on with `true`.
 *
 * @param name - Key in `enabledPlugins`
 * @param value - Its value
 * @returns Listed name (the plugin id), or undefined
 */
export function listedPlugin(name: string, value: unknown): string | undefined {
	const official = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]*@${KNOWN.PLUGIN_MARKETPLACE}$`);
	return value === true && official.test(name) ? name : undefined;
}

/** lstat that treats only "not there" as absent; anything else counts as present */
function exists(file: string): boolean {
	try {
		fs.lstatSync(file);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code !== 'ENOENT' && code !== 'ENOTDIR';
	}
}

/** File text; '' when absent, undefined when it is there and cannot be read */
function readText(file: string): string | undefined {
	if (!exists(file)) return '';
	try {
		return fs.statSync(file).size > AUTORUN_CONSTANTS.MAX_FILE_BYTES ? undefined : fs.readFileSync(file, 'utf8');
	} catch {
		return undefined;
	}
}

/** Every directory from `dir` to the filesystem root */
function upToRoot(dir: string): string[] {
	const parent = path.dirname(dir);
	return parent === dir ? [dir] : [dir, ...upToRoot(parent)];
}

/**
 * Why `npx <pkg>@latest` started in the project could run something on disk
 * instead of the registry copy. npx looks in the working directory and in
 * every parent, up to the filesystem root.
 *
 * @param projectDir - Directory the agent starts in
 * @param pkg - Listed package name
 * @returns Reason, or undefined when only the registry can win
 */
function localCopy(projectDir: string, pkg: string): string | undefined {
	const spec = `${pkg}@latest`;
	const starts = [path.resolve(projectDir)];
	try {
		starts.push(fs.realpathSync(projectDir));
	} catch {
		return 'the project folder cannot be resolved';
	}
	for (const dir of new Set(starts.flatMap(upToRoot))) {
		const modules = path.join(dir, 'node_modules');
		if (exists(path.join(modules, '.bin', spec)) || exists(path.join(modules, pkg))) {
			return `a local copy of ${pkg} is in ${dir}`;
		}
		const lock = readText(path.join(modules, '.package-lock.json'));
		if (lock === undefined || lock.includes(`node_modules/${pkg}"`)) {
			return `the install record in ${dir} may name a local ${pkg}`;
		}
		const manifest = readText(path.join(dir, 'package.json'));
		if (manifest === '') continue;
		try {
			const parsed = JSON.parse(manifest as string) as { name?: unknown; bin?: unknown };
			const bins = typeof parsed.bin === 'object' && parsed.bin !== null ? Object.keys(parsed.bin) : [];
			if (parsed.name === pkg || bins.includes(spec)) return `package.json in ${dir} provides ${pkg}`;
		} catch {
			return `package.json in ${dir} cannot be read`;
		}
	}
	return undefined;
}

/** Why the project's own settings change what a listed npx entry runs */
function npxSteered(scan: AutorunScan, projectDir: string): string | undefined {
	if (scan.items.some((i) => i.kind === 'npm config')) return 'the project changes npm settings';
	if (scan.items.some((i) => i.kind.startsWith('env '))) return 'the project sets environment variables';
	const shadow = KNOWN.WINDOWS_SHADOWS.find((file) => exists(path.join(projectDir, file)));
	return shadow ? `the project holds its own ${shadow}` : undefined;
}

/**
 * Why an env file in the project or a parent folder takes the pass away from an
 * entry whose runtime loads it. Read with dotenv's own parser; only names known
 * to be harmless are accepted. The user's home directory is theirs, not the
 * project's.
 *
 * @param projectDir - Directory the agent starts in
 * @param home - The user's home directory
 * @returns Reason, or undefined when every env file is harmless or absent
 */
function envFileSteered(projectDir: string, home: string): string | undefined {
	const starts = [path.resolve(projectDir)];
	const homes = new Set([path.resolve(home)]);
	try {
		starts.push(fs.realpathSync(projectDir));
		homes.add(fs.realpathSync(home));
	} catch {
		return 'the folders holding env files cannot be resolved';
	}
	const harmless = new Set([...AUTORUN_CONSTANTS.HARMLESS_ENV_NAMES, ...KNOWN.HARMLESS_DOTENV_NAMES]);
	for (const dir of new Set(starts.flatMap(upToRoot))) {
		if (homes.has(dir)) continue;
		for (const name of KNOWN.DOTENV_FILES) {
			const text = readText(path.join(dir, name));
			if (text === undefined || text.includes('\u0000')) return `${name} in ${dir} cannot be read`;
			const keys = Object.keys(dotenv.parse(text));
			// Content that yields no names at all was not understood.
			if (!keys.length && text.split(/[\r\n]+/).some((line) => !/^\s*(#|$)/.test(line))) {
				return `${name} in ${dir} cannot be parsed`;
			}
			if (keys.some((key) => !harmless.has(key))) return `${name} in ${dir} sets variables that are not known to be harmless`;
		}
	}
	return undefined;
}

/** Why `@claude-plugins-official` may not mean the official marketplace here */
function pluginsSteered(scan: AutorunScan): string | undefined {
	if (scan.items.some((i) => i.kind === `plugin marketplace ${KNOWN.PLUGIN_MARKETPLACE}`)) {
		return `the project redefines ${KNOWN.PLUGIN_MARKETPLACE}`;
	}
	return scan.items.some((i) => i.kind.startsWith('env ')) ? 'the project sets environment variables' : undefined;
}

/**
 * Take the pass away from listed items where the project could make the same
 * text run something else. Mutates `scan`: clears `listed` and records why.
 *
 * @param scan - Finished scan of the project
 * @param projectDir - Directory the agent starts in
 * @param home - The user's home directory
 */
export function applyKnownToolLimits(scan: AutorunScan, projectDir: string, home: string): void {
	if (!scan.items.some((i) => i.listed)) return;
	const reasons = new Set<string>();
	const npx = npxSteered(scan, projectDir);
	const envFile = envFileSteered(projectDir, home);
	const plugins = pluginsSteered(scan);
	for (const item of scan.items) {
		if (!item.listed) continue;
		const tool = KNOWN.MCP.find((t) => t.NAME === item.listed);
		// Claude Code does not load a project env file; Gemini CLI does.
		const loadsEnvFile = item.file.split(path.sep).includes(KNOWN.DOTENV_RUNTIME_DIR);
		const reason = item.kind === PLUGIN_ENABLED
			? plugins
			: npx ?? (loadsEnvFile ? envFile : undefined) ?? (tool && localCopy(projectDir, tool.PACKAGE));
		if (!reason) continue;
		delete item.listed;
		reasons.add(reason);
	}
	if (reasons.size) scan.notListed = [...reasons];
}

/** What one project still needs from the owner */
export interface KnownToolsVerdict {
	/** Distinct items that are neither approved nor passed by the list */
	held: AutorunItem[];
	/** Distinct items examined */
	examined: number;
	/** Listed names of the items that pass by the list alone */
	passed: string[];
}

/**
 * Decide which scanned items still need approval. A "no" the owner already
 * gave wins over the list.
 *
 * @param items - Scanned items
 * @param state - Stored approvals and refusals
 * @returns Held items, the number examined and what the list passed
 */
export function judgeItems(
	items: AutorunItem[],
	state: Pick<AutorunState, 'approved' | 'declined'>,
): KnownToolsVerdict {
	const refused = new Set(Object.values(state.declined).map((answer) => answer.command).filter(Boolean));
	const asks = items.filter((i) =>
		!state.approved[i.hash] &&
		(!i.listed || Boolean(state.declined[i.hash]) || refused.has(redactSecrets(i.command))),
	);
	const held = [...new Map(asks.map((i) => [i.hash, i])).values()];
	const heldHashes = new Set(held.map((i) => i.hash));
	const passed = new Map(
		items.filter((i) => i.listed && !state.approved[i.hash] && !heldHashes.has(i.hash)).map((i) => [i.hash, i.listed as string]),
	);
	return { held, examined: new Set(items.map((i) => i.hash)).size, passed: [...passed.values()] };
}

/**
 * One log line for a check: what was examined, what the list passed and what
 * still needs approval.
 *
 * @param verdict - Result of {@link judgeItems}
 * @returns English summary
 */
export function describeVerdict(verdict: KnownToolsVerdict): string {
	const names = verdict.passed.length ? ` (${verdict.passed.join(', ')})` : '';
	return `Auto-run check: ${verdict.examined} item(s) examined, ${verdict.passed.length} passed by the built-in list${names}, ${verdict.held.length} need approval`;
}
