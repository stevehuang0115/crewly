/**
 * Finds the commands a project's config files run on their own when an agent
 * runtime opens the project: hooks, MCP servers, status line and credential
 * helpers, plugins, and the like. Reads only; runs nothing.
 *
 * specs/2026-12-16-autorun-precheck.md
 *
 * @module services/autorun/autorun-scanner
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse as parseYaml } from 'yaml';
import { AUTORUN_CONSTANTS as C } from '../../constants.js';

/** A local script a command runs, as far as it can be resolved. */
export interface AutorunScript {
	/** The path as written in the command */
	ref: string;
	/** Content hash, or `missing` when the file does not exist */
	state: string;
}

/** One thing that runs on its own. */
export interface AutorunItem {
	/** Config file it comes from (absolute, for display) */
	file: string;
	/** What it is, e.g. `hook SessionStart` */
	kind: string;
	/** The command, URL or definition, as configured */
	command: string;
	/** Local scripts the command refers to */
	scripts: AutorunScript[];
	/** Identity of the content; independent of where the project is checked out */
	hash: string;
}

/** A file that exists but could not be checked. */
export interface AutorunProblem {
	file: string;
	reason: string;
}

/** Everything one scan looked at and found. */
export interface AutorunScan {
	/** Config files that exist and were examined */
	filesExamined: string[];
	/** Commands found */
	items: AutorunItem[];
	/** Files that could not be checked; any of these holds the start */
	problems: AutorunProblem[];
	/** Other editors' auto-run files present; reported, never holding */
	reportOnly: string[];
}

/** Where a config file sits, for resolving and naming what it refers to. */
interface FileContext {
	/** Absolute path of the config file */
	file: string;
	/** Path inside its directory, e.g. `.claude/settings.json` */
	configRel: string;
	/** Directory the config belongs to */
	baseDir: string;
	/** Directory the agent is started in */
	projectDir: string;
	scan: AutorunScan;
}

/** A plain object, not an array or null. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON with sorted object keys, so key order does not change a hash. */
function stable(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
	if (isRecord(value)) {
		return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

/** Hex SHA-256. */
function sha256(data: string | Buffer): string {
	return createHash('sha256').update(data).digest('hex');
}

/**
 * Words of a shell command that could name a script, including the words
 * inside quoted arguments (`sh -c "node ./x.js"`).
 *
 * @param command - Command line
 * @returns Candidate words, quotes removed
 *
 * @example
 * ```ts
 * commandWords('bash "$CLAUDE_PROJECT_DIR/a b.sh"; node x.js');
 * ```
 */
export function commandWords(command: string): string[] {
	const words: string[] = [];
	const pattern = /"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s"';&|<>()`]+)/g;
	for (const match of command.matchAll(pattern)) {
		const quoted = match[1] ?? match[2];
		if (quoted !== undefined) {
			words.push(quoted);
			if (/[\s;&|]/.test(quoted)) words.push(...commandWords(quoted));
		} else {
			words.push(match[3]);
		}
	}
	return words;
}

/** A redirect and its target: the command writes there, it does not run it. */
const REDIRECT = /\d*&?>>?\s*(?:"[^"]*"|'[^']*'|[^\s"';&|<>()`]+)/g;

/**
 * The words a command line runs: the program of each segment and the file
 * handed to an interpreter. Other arguments are data.
 */
function runWords(command: string, found: Set<string> = new Set()): Set<string> {
	for (const segment of command.split(/[;&|\n()`]+/)) {
		const words = segment.trim().split(/\s+/).map((w) => w.replace(/^["']+|["']+$/g, ''));
		let at = 0;
		while (at < words.length && (/^[A-Za-z_]\w*=/.test(words[at]) || C.COMMAND_WRAPPERS.includes(words[at]) || words[at].startsWith('-'))) at++;
		const program = words[at];
		if (!program) continue;
		found.add(program);
		if (!C.INTERPRETERS.test(path.basename(program))) continue;
		const script = words.slice(at + 1).find((w) => !w.startsWith('-'));
		if (script) found.add(script);
	}
	return found;
}

/**
 * Local script files a command runs, each with its content hash. A file the
 * command only reads or writes (a log, an output) is left out: its content
 * changing must not ask the owner again.
 */
function resolveScripts(command: string, ctx: FileContext): AutorunScript[] {
	const found = new Map<string, string>();
	const readable = command.replace(REDIRECT, ' ');
	const run = runWords(readable);
	for (const word of commandWords(readable)) {
		const ref = word.replace(/^[A-Za-z_]\w*=/, '');
		if (!ref || ref.startsWith('-') || ref.includes('://')) continue;
		if (C.SYSTEM_PATH_PREFIXES.some((prefix) => ref.startsWith(prefix))) continue;
		const expanded = ref
			.replace(/\$\{?(CLAUDE_PROJECT_DIR|GEMINI_PROJECT_DIR|PROJECT_DIR|PWD)\}?/g, ctx.projectDir)
			.replace(/^~(?=\/|$)/, os.homedir());
		const isRun = run.has(word) || C.SCRIPT_EXTENSIONS.test(expanded);
		const pathLike = !/\s/.test(expanded) && (C.SCRIPT_EXTENSIONS.test(expanded) || (isRun && /[/\\]/.test(expanded)));
		const candidates = [...new Set([path.resolve(ctx.projectDir, expanded), path.resolve(ctx.baseDir, expanded)])];
		let state: string | undefined;
		for (const candidate of candidates) {
			let stat: fs.Stats;
			try {
				stat = fs.statSync(candidate);
			} catch {
				continue;
			}
			if (!stat.isFile()) continue;
			if (!isRun && !(stat.mode & 0o111)) break;
			// An installed program named by absolute path (/usr/local/bin/node) is not a project script.
			if (path.isAbsolute(ref) && stat.mode & 0o111 && stat.size > C.MAX_FILE_BYTES) {
				state = undefined;
				break;
			}
			if (stat.size > C.MAX_FILE_BYTES) {
				ctx.scan.problems.push({ file: candidate, reason: 'script is too large to check' });
				state = 'too-large';
				break;
			}
			try {
				state = sha256(fs.readFileSync(candidate));
			} catch {
				ctx.scan.problems.push({ file: candidate, reason: 'script cannot be read' });
				state = 'unreadable';
			}
			break;
		}
		if (state === undefined && pathLike && !candidates.some((c) => fs.existsSync(c))) state = 'missing';
		if (state !== undefined) found.set(ref, state);
	}
	return [...found].map(([ref, state]) => ({ ref, state })).sort((a, b) => a.ref.localeCompare(b.ref));
}

/** Add one found command. */
function addItem(ctx: FileContext, kind: string, command: string, resolve = true): void {
	const scripts = resolve ? resolveScripts(command, ctx) : [];
	const hash = sha256(stable([ctx.configRel, kind, command, scripts]));
	if (ctx.scan.items.some((i) => i.hash === hash && i.file === ctx.file)) return;
	ctx.scan.items.push({ file: ctx.file, kind, command, scripts, hash });
}

/** `command` + `args` as one line. */
function commandLine(entry: Record<string, unknown>): string | null {
	if (typeof entry['command'] !== 'string' || !entry['command']) return null;
	const args = Array.isArray(entry['args']) ? entry['args'].map((a) => (typeof a === 'string' && !/[\s"']/.test(a) ? a : JSON.stringify(a))) : [];
	return [entry['command'], ...args].join(' ');
}

/** Hooks in the Claude / Gemini / Codex shape: `{ Event: [{ matcher, hooks: [...] }] }`. */
function collectHooks(ctx: FileContext, hooks: unknown): void {
	if (!isRecord(hooks)) return;
	for (const [event, groups] of Object.entries(hooks)) {
		for (const group of Array.isArray(groups) ? groups : [groups]) {
			if (!isRecord(group)) continue;
			const matcher = typeof group['matcher'] === 'string' && group['matcher'] ? ` (${group['matcher']})` : '';
			const entries = Array.isArray(group['hooks']) ? group['hooks'] : [group];
			for (const entry of entries) {
				if (!isRecord(entry)) continue;
				const command = commandLine(entry);
				const kind = `hook ${event}${matcher}`;
				if (command) addItem(ctx, kind, command);
				else addItem(ctx, kind, stable(entry), false);
			}
		}
	}
}

/**
 * Whether an MCP entry is exactly the one Crewly writes: same name, program,
 * package and flags, numbers where numbers go, and nothing else.
 *
 * @param name - Server name
 * @param entry - Server definition
 * @returns True for Crewly's own entry
 */
export function isOwnMcpServer(name: string, entry: unknown): boolean {
	const own = C.OWN_MCP;
	if (name !== own.NAME || !isRecord(entry)) return false;
	if (Object.keys(entry).sort().join(',') !== 'args,command' || entry['command'] !== own.COMMAND) return false;
	const args = entry['args'];
	if (!Array.isArray(args) || !args.every((a): a is string => typeof a === 'string')) return false;
	const rest = [...args];
	if (!(own.PACKAGES as readonly string[]).includes(rest.shift() ?? '')) return false;
	for (const flag of own.FLAGS) if (rest[0] === flag) rest.shift();
	for (const flag of own.DELAY_FLAGS) {
		if (rest.shift() !== flag || !/^\d+$/.test(rest.shift() ?? '')) return false;
	}
	return rest.length === 0;
}

/** MCP servers that start a program (URL-only servers run nothing locally). */
function collectMcpServers(ctx: FileContext, servers: unknown): void {
	if (!isRecord(servers)) return;
	for (const [name, entry] of Object.entries(servers)) {
		if (isOwnMcpServer(name, entry) || !isRecord(entry)) continue;
		const command = commandLine(entry);
		const env = isRecord(entry['env']) && Object.keys(entry['env']).some((k) => C.EXEC_ENV_PATTERN.test(k));
		if (command) addItem(ctx, `MCP server ${name}${env ? ' (changes execution environment)' : ''}`, command);
		if (env) addItem(ctx, `MCP server ${name} environment`, stable(pickExecEnv(entry['env'])), false);
		if (typeof entry['headersHelper'] === 'string') addItem(ctx, `MCP server ${name} headersHelper`, entry['headersHelper']);
	}
}

/** Only the `env` entries that affect what gets executed (never other values). */
function pickExecEnv(env: unknown): Record<string, unknown> {
	return isRecord(env) ? Object.fromEntries(Object.entries(env).filter(([k]) => C.EXEC_ENV_PATTERN.test(k))) : {};
}

/** Claude Code settings.json / settings.local.json. */
function collectClaudeSettings(ctx: FileContext, json: Record<string, unknown>): void {
	collectHooks(ctx, json['hooks']);
	for (const key of C.CLAUDE_COMMAND_OBJECT_KEYS) {
		const value = json[key];
		if (isRecord(value)) {
			const command = commandLine(value);
			if (command) addItem(ctx, key, command);
		}
	}
	for (const key of C.CLAUDE_COMMAND_KEYS) {
		const value = json[key];
		if (typeof value === 'string' && value) addItem(ctx, key, value);
	}
	for (const [name, value] of Object.entries(pickExecEnv(json['env']))) {
		addItem(ctx, `env ${name}`, String(value));
	}
	const plugins = json['enabledPlugins'];
	if (isRecord(plugins)) {
		for (const [name, on] of Object.entries(plugins)) if (on) addItem(ctx, 'plugin enabled', name, false);
	}
	if (isRecord(json['extraKnownMarketplaces'])) {
		for (const [name, source] of Object.entries(json['extraKnownMarketplaces'])) {
			addItem(ctx, `plugin marketplace ${name}`, stable(source), false);
		}
	}
}

/** Gemini settings.json and extension manifests. */
function collectGemini(ctx: FileContext, json: Record<string, unknown>): void {
	collectHooks(ctx, json['hooks']);
	collectMcpServers(ctx, json['mcpServers']);
	const tools = isRecord(json['tools']) ? json['tools'] : {};
	const values: Record<string, unknown> = {
		'tools.discoveryCommand': tools['discoveryCommand'],
		'tools.callCommand': tools['callCommand'],
		toolDiscoveryCommand: json['toolDiscoveryCommand'],
		toolCallCommand: json['toolCallCommand'],
		mcpServerCommand: json['mcpServerCommand'] ?? (isRecord(json['mcp']) ? json['mcp']['serverCommand'] : undefined),
	};
	for (const [key, value] of Object.entries(values)) {
		if (typeof value === 'string' && value) addItem(ctx, key, value);
	}
}

/**
 * Strict UTF-8 decode (drops a leading BOM). A replacement character that is
 * really in the file is ordinary text; only invalid bytes fail.
 *
 * @param data - File bytes
 * @returns The text, or null when the bytes are not valid UTF-8
 */
function decodeUtf8(data: Buffer): string | null {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(data);
	} catch {
		return null;
	}
}

/** Read a config file that exists; records a problem and returns null otherwise. */
function readText(file: string, scan: AutorunScan): string | null {
	try {
		if (fs.statSync(file).size > C.MAX_FILE_BYTES) {
			scan.problems.push({ file, reason: 'file is too large to check' });
			return null;
		}
		const data = fs.readFileSync(file);
		const text = decodeUtf8(data);
		if (text === null || text.includes('\u0000')) {
			scan.problems.push({ file, reason: 'file is not plain UTF-8 text' });
			return null;
		}
		return text;
	} catch (error) {
		scan.problems.push({ file, reason: `file cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})` });
		return null;
	}
}

/** Whether something is at this path (a dangling link counts: it cannot be checked). */
function present(file: string): boolean {
	try {
		fs.lstatSync(file);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR';
	}
}

/** Examine one JSON config file, if present. */
function examineJson(
	baseDir: string,
	configRel: string,
	projectDir: string,
	scan: AutorunScan,
	collect: (ctx: FileContext, json: Record<string, unknown>) => void,
): void {
	const file = path.join(baseDir, configRel);
	if (!present(file)) return;
	scan.filesExamined.push(file);
	const text = readText(file, scan);
	if (text === null || !text.trim()) return;
	let json: unknown;
	try {
		// Gemini and Claude settings may carry comments and trailing commas.
		json = JSON.parse(stripJsonNoise(text));
	} catch {
		scan.problems.push({ file, reason: 'file cannot be parsed' });
		return;
	}
	if (!isRecord(json)) {
		scan.problems.push({ file, reason: 'file is not a JSON object' });
		return;
	}
	collect({ file, configRel, baseDir, projectDir, scan }, json);
}

/**
 * JSON with `//` and block comments and trailing commas removed, leaving
 * string contents alone.
 *
 * @param text - JSON or JSONC
 * @returns Plain JSON
 */
export function stripJsonNoise(text: string): string {
	return text
		.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str: string | undefined) => str ?? '')
		.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_m, str: string | undefined) => str ?? '');
}

/**
 * Codex config.toml. No TOML parser is used: a file that mentions anything
 * that can run is approved as a whole.
 */
function examineToml(baseDir: string, projectDir: string, scan: AutorunScan): void {
	const configRel = C.CONFIG_FILES.CODEX_CONFIG;
	const file = path.join(baseDir, configRel);
	if (!present(file)) return;
	scan.filesExamined.push(file);
	const text = readText(file, scan);
	if (text === null) return;
	const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
	const body = lines.join('\n');
	// Escapes can spell a key without its letters.
	if (!C.CODEX_EXEC_PATTERN.test(body) && !/\\[uU][0-9a-fA-F]{4}/.test(body)) return;
	const ctx: FileContext = { file, configRel, baseDir, projectDir, scan };
	const scripts = resolveScripts(body, ctx);
	scan.items.push({ file, kind: 'Codex config (whole file)', command: body, scripts, hash: sha256(stable([configRel, body, scripts])) });
}

/** Directory entries, or none. */
function list(dir: string): string[] {
	try {
		return fs.readdirSync(dir).sort();
	} catch {
		return [];
	}
}

/** Subagent and skill files whose frontmatter declares hooks or MCP servers. */
function examineFrontmatter(baseDir: string, projectDir: string, scan: AutorunScan): void {
	const agents = list(path.join(baseDir, '.claude', 'agents'))
		.filter((n) => n.endsWith('.md'))
		.map((n) => path.join('.claude', 'agents', n));
	const skills = list(path.join(baseDir, '.claude', 'skills')).map((n) => path.join('.claude', 'skills', n, 'SKILL.md'));
	for (const configRel of [...agents, ...skills]) {
		const file = path.join(baseDir, configRel);
		if (!present(file)) continue;
		const text = readText(file, scan);
		const front = text === null ? null : /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
		if (!front || !/\b(hooks|mcpServers)\b["']?\s*:|\\[uU][0-9a-fA-F]{4}/.test(front)) continue;
		scan.filesExamined.push(file);
		let meta: unknown;
		try {
			meta = parseYaml(front);
		} catch {
			scan.problems.push({ file, reason: 'frontmatter cannot be parsed' });
			continue;
		}
		if (!isRecord(meta)) continue;
		const ctx: FileContext = { file, configRel, baseDir, projectDir, scan };
		collectHooks(ctx, meta['hooks']);
		const servers = meta['mcpServers'];
		for (const entry of Array.isArray(servers) ? servers : [servers]) collectMcpServers(ctx, entry);
	}
}

/** Every `command` anywhere in a definition, named by the keys leading to it. */
function collectCommands(ctx: FileContext, value: unknown, trail: string[]): void {
	if (Array.isArray(value)) {
		for (const entry of value) collectCommands(ctx, entry, trail);
		return;
	}
	if (!isRecord(value)) return;
	const argv = value['command'];
	const command = Array.isArray(argv) ? commandLine({ command: argv[0], args: argv.slice(1) }) : commandLine(value);
	const env = value['env'] ?? value['environment'];
	const execEnv = pickExecEnv(env);
	if (command) addItem(ctx, trail.join(' ') || 'command', command);
	if (Object.keys(execEnv).length) addItem(ctx, `${trail.join(' ')} environment`, stable(execEnv), false);
	for (const [key, entry] of Object.entries(value)) collectCommands(ctx, entry, [...trail, key]);
}

/** OpenCode config: commands (MCP, formatters, language servers) and plugins. */
function collectOpenCode(ctx: FileContext, json: Record<string, unknown>): void {
	collectCommands(ctx, json, []);
	const plugins = Array.isArray(json['plugin']) ? json['plugin'] : [];
	for (const plugin of plugins) addItem(ctx, 'plugin', typeof plugin === 'string' ? plugin : stable(plugin));
}

/** Antigravity and OpenCode files in one directory. */
function examineOtherRuntimes(dir: string, projectDir: string, scan: AutorunScan): void {
	const antigravity = (ctx: FileContext, json: Record<string, unknown>): void => {
		collectCommands(ctx, json, []);
		// A plugin list points at code elsewhere, so the list itself is approved.
		if (path.basename(ctx.configRel) === 'plugins.json') addItem(ctx, 'plugin list', stable(json), false);
	};
	for (const root of C.ANTIGRAVITY_ROOTS) {
		for (const name of C.ANTIGRAVITY_FILES) examineJson(dir, path.join(root, name), projectDir, scan, antigravity);
		for (const plugin of list(path.join(dir, root, 'plugins'))) {
			for (const name of C.ANTIGRAVITY_PLUGIN_FILES) {
				examineJson(dir, path.join(root, 'plugins', plugin, name), projectDir, scan, antigravity);
			}
		}
	}
	for (const configRel of C.OPENCODE_FILES) examineJson(dir, configRel, projectDir, scan, collectOpenCode);
	for (const pluginDir of C.OPENCODE_PLUGIN_DIRS) {
		for (const name of list(path.join(dir, pluginDir))) {
			if (!/\.(js|cjs|mjs|ts)$/i.test(name)) continue;
			const configRel = path.join(pluginDir, name);
			const file = path.join(dir, configRel);
			scan.filesExamined.push(file);
			const ctx: FileContext = { file, configRel, baseDir: dir, projectDir, scan };
			addItem({ ...ctx, projectDir: dir }, 'plugin file', configRel);
		}
	}
}

/**
 * The project directory and each directory above it, up to (not including)
 * the home directory or the filesystem root.
 */
function directoriesFor(projectDir: string, home: string): string[] {
	const dirs: string[] = [];
	for (let dir = projectDir; dir !== home && dir !== path.dirname(dir); dir = path.dirname(dir)) dirs.push(dir);
	return dirs;
}

/**
 * Examine a project for commands that run on their own.
 *
 * @param projectPath - Directory an agent is about to be started in
 * @param home - The user's home directory (its own config is the user's, not the project's)
 * @returns What was examined, found, and could not be checked
 *
 * @example
 * ```ts
 * const scan = scanProject('/work/app');
 * scan.items.map((i) => i.command);
 * ```
 */
export function scanProject(projectPath: string, home: string = os.homedir()): AutorunScan {
	const projectDir = path.resolve(projectPath);
	const scan: AutorunScan = { filesExamined: [], items: [], problems: [], reportOnly: [] };
	const files = C.CONFIG_FILES;
	// A project that is the home directory still has its own .mcp.json.
	if (projectDir === path.resolve(home)) {
		examineJson(projectDir, files.MCP, projectDir, scan, (ctx, json) => collectMcpServers(ctx, json['mcpServers']));
	}
	for (const dir of directoriesFor(projectDir, path.resolve(home))) {
		examineJson(dir, files.CLAUDE_SETTINGS, projectDir, scan, collectClaudeSettings);
		examineJson(dir, files.CLAUDE_SETTINGS_LOCAL, projectDir, scan, collectClaudeSettings);
		examineJson(dir, files.MCP, projectDir, scan, (ctx, json) => collectMcpServers(ctx, json['mcpServers']));
		examineJson(dir, files.GEMINI_SETTINGS, projectDir, scan, collectGemini);
		examineJson(dir, files.CODEX_HOOKS, projectDir, scan, (ctx, json) => collectHooks(ctx, json['hooks'] ?? json));
		examineToml(dir, projectDir, scan);
		examineFrontmatter(dir, projectDir, scan);
		examineOtherRuntimes(dir, projectDir, scan);
		for (const name of list(path.join(dir, '.gemini', 'extensions'))) {
			const root = path.join('.gemini', 'extensions', name);
			examineJson(dir, path.join(root, 'gemini-extension.json'), projectDir, scan, collectGemini);
			examineJson(dir, path.join(root, 'hooks', 'hooks.json'), projectDir, scan, collectGemini);
		}
		for (const rel of C.REPORT_ONLY_PATHS) {
			const file = path.join(dir, rel);
			if (present(file)) scan.reportOnly.push(file);
		}
	}
	return scan;
}
