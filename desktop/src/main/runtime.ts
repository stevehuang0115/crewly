/**
 * The runtime Crewly Desktop ships and keeps on the user's PC.
 *
 * The installer carries four archives (`resources/seed`): Node.js, Git for
 * Windows (Git Bash), jq and the Crewly npm package. On first start they are
 * unpacked into `%LOCALAPPDATA%\Crewly\rt`, outside the install folder, so
 * Crewly keeps running while the app itself is closed or upgraded:
 *
 * ```
 * rt\node\node.exe        Node.js (with npm)
 * rt\git\bin\bash.exe     Git Bash, the shell agents run in
 * rt\bin\jq.exe           jq, used by the skill scripts
 * rt\npm\                 npm prefix: Crewly itself, later the agent CLIs
 * rt\installed.json       what was unpacked, by version
 * ```
 *
 * Nothing is added to the user's PATH. The folders are handed to Crewly's
 * per-user background service through `~/.crewly/service.env`
 * (`CREWLY_PATH_PREPEND`), which the service reads before every launch.
 * After the first start Crewly updates itself inside `rt\npm` as usual; the
 * seed only replaces it when the installer carries a newer version.
 *
 * On macOS (`Crewly.app`) the seed holds Node.js, jq and Crewly as `.tar`
 * archives for one CPU type, unpacked into
 * `~/Library/Application Support/Crewly/rt`:
 *
 * ```
 * rt/node/bin/node        Node.js (with npm)
 * rt/bin/jq               jq
 * rt/npm/                 npm prefix: Crewly in lib/node_modules, commands in bin
 * ```
 *
 * There Crewly is not registered as a background service: the app starts it
 * as its own child and stops it on quit (see `mac-backend.ts`). macOS has
 * bash and git commands of its own, so no shell is shipped.
 *
 * @module desktop/main/runtime
 */

import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { ownBackendPid, startOwnBackend, stopOwnBackend } from './mac-backend';

/** The platforms the desktop app is built for. */
export type DesktopPlatform = 'win32' | 'darwin';

/** Port Crewly listens on unless told otherwise. */
export const DEFAULT_PORT = 8787;

/**
 * The port the app uses.
 *
 * `CREWLY_DESKTOP_PORT` moves it on macOS, where the app starts Crewly
 * itself (used by the build's own test, and to run next to another Crewly).
 * On Windows the background service decides the port, so it is always 8787.
 *
 * @param env - Environment to read
 * @param platform - Platform the app runs on
 * @returns The port
 */
export function desktopPort(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): number {
	if (platform !== 'darwin') return DEFAULT_PORT;
	const asked = Number(env.CREWLY_DESKTOP_PORT);
	return Number.isInteger(asked) && asked >= 1024 && asked <= 65535 ? asked : DEFAULT_PORT;
}

/** Names, paths and timings of the desktop runtime. */
export const RUNTIME = {
	/** Port Crewly listens on */
	PORT: desktopPort(),
	/** Address the window loads */
	URL: `http://localhost:${desktopPort()}`,
	/** Health endpoint polled while Crewly starts */
	HEALTH_PATH: '/api/health',
	/** Folder under %LOCALAPPDATA% that holds the unpacked runtime */
	APP_DIR: 'Crewly',
	/** Runtime folder inside APP_DIR (short on purpose: Windows paths are limited) */
	RT_DIR: 'rt',
	/** Record of what is unpacked, inside the runtime folder */
	STAMP_FILE: 'installed.json',
	/** Versions of the archives, inside the seed folder */
	MANIFEST_FILE: 'manifest.json',
	/** File the background service reads before each launch, in the Crewly home */
	SERVICE_ENV_FILE: 'service.env',
	/** Key whose ';' list of folders the service puts in front of PATH */
	PATH_PREPEND_KEY: 'CREWLY_PATH_PREPEND',
	/** Log of the background service, in `<crewlyHome>/logs` */
	SERVICE_LOG_FILE: 'service.log',
	/** Crewly's CLI entry inside its package */
	CLI_ENTRY: path.join('node_modules', 'crewly', 'dist', 'cli', 'cli', 'src', 'index.js'),
	/** Crewly's CLI entry inside its package folder */
	CLI_IN_PACKAGE: path.join('dist', 'cli', 'cli', 'src', 'index.js'),
	/** macOS: log of the Crewly the app started, next to the app's own log */
	BACKEND_LOG_FILE: 'backend.log',
	/** macOS: record of the Crewly the app started, inside the runtime folder */
	BACKEND_PID_FILE: 'backend.json',
	/** macOS: how long a quit waits for Crewly before asking again, then forcing (ms) */
	QUIT_GRACE_MS: 20_000,
	/** How long Crewly may take to answer after a start (ms) */
	START_TIMEOUT_MS: 240_000,
	/** How long a running Crewly may take to stop (ms) */
	STOP_TIMEOUT_MS: 120_000,
	/** Pause between two checks (ms) */
	POLL_MS: 1_500,
	/** How long one archive may take to unpack (ms) */
	UNPACK_TIMEOUT_MS: 900_000,
	/** How long one CLI call may take (ms) */
	CLI_TIMEOUT_MS: 180_000,
} as const;

/** The parts of the runtime, in the order they are unpacked (a seed without Git, as on macOS, skips it). */
export const COMPONENTS = ['node', 'git', 'jq', 'crewly'] as const;

/** One part of the runtime. */
export type Component = (typeof COMPONENTS)[number];

/** Version of each part: what the installer carries, or what is unpacked. */
export type Versions = Partial<Record<Component, string>>;

/** How many files and folders each archive holds (for the progress bar). */
export type EntryCounts = Partial<Record<Component, number>>;

/** `manifest.json` of the seed: the versions, the entry counts, and on macOS the CPU type it was built for. */
export type Manifest = Versions & { entries?: EntryCounts; arch?: string };

/**
 * How far the unpacking is, over all parts being unpacked.
 *
 * @param parts - The parts being unpacked
 * @param totals - Entries each archive holds
 * @param done - Entries unpacked so far, per part
 * @returns A fraction from 0 to 1, or null when a total is not known
 */
export function unpackProgress(parts: readonly Component[], totals: EntryCounts, done: EntryCounts): number | null {
	let all = 0;
	let finished = 0;
	for (const part of parts) {
		if (part === 'jq') continue; // one file, copied in an instant
		const total = totals[part];
		if (!total || total <= 0) return null;
		all += total;
		finished += Math.min(done[part] ?? 0, total);
	}
	return all > 0 ? finished / all : null;
}

/** Where everything lives on this PC. */
export interface RuntimePaths {
	/** Platform these paths are for */
	platform: DesktopPlatform;
	/** The user's home folder */
	home: string;
	/** Seed folder inside the installed app */
	seed: string;
	/** Unpacked runtime */
	rt: string;
	node: string;
	nodeExe: string;
	git: string;
	bashExe: string;
	bin: string;
	npm: string;
	/** Crewly's package folder inside the npm prefix */
	pkg: string;
	cli: string;
	stamp: string;
	/** macOS: record of the Crewly this app started */
	backendPid: string;
	/** `~/.crewly` */
	crewlyHome: string;
	serviceEnv: string;
	serviceLog: string;
	/** The desktop app's own log */
	desktopLog: string;
}

/**
 * Work out every path from three roots.
 *
 * @param resourcesPath - The installed app's `resources` folder
 * @param localAppData - `%LOCALAPPDATA%`; on macOS `~/Library/Application Support`
 * @param home - The user's home folder
 * @param platform - Platform to lay the paths out for
 * @returns All runtime paths
 */
export function runtimePaths(resourcesPath: string, localAppData: string, home: string = os.homedir(), platform: string = process.platform): RuntimePaths {
	const appDir = path.join(localAppData, RUNTIME.APP_DIR);
	const rt = path.join(appDir, RUNTIME.RT_DIR);
	const npm = path.join(rt, 'npm');
	if (platform === 'darwin') {
		// A Unix npm prefix keeps packages in lib/node_modules and commands in bin.
		const pkg = path.join(npm, 'lib', 'node_modules', 'crewly');
		// The Crewly the app starts gets `home` as its HOME, so its data is always <home>/.crewly.
		const crewlyHome = path.join(home, '.crewly');
		return {
			platform: 'darwin',
			home,
			seed: path.join(resourcesPath, 'seed'),
			rt,
			node: path.join(rt, 'node'),
			nodeExe: path.join(rt, 'node', 'bin', 'node'),
			git: '',
			bashExe: '/bin/bash',
			bin: path.join(rt, 'bin'),
			npm,
			pkg,
			cli: path.join(pkg, RUNTIME.CLI_IN_PACKAGE),
			stamp: path.join(rt, RUNTIME.STAMP_FILE),
			backendPid: path.join(rt, RUNTIME.BACKEND_PID_FILE),
			crewlyHome,
			serviceEnv: path.join(crewlyHome, RUNTIME.SERVICE_ENV_FILE),
			// What the error screen shows and "Open the log folder" opens: the output of the Crewly the app started.
			serviceLog: path.join(appDir, RUNTIME.BACKEND_LOG_FILE),
			desktopLog: path.join(appDir, 'desktop.log'),
		};
	}
	const crewlyHome = process.env.CREWLY_HOME || path.join(home, '.crewly');
	return {
		platform: 'win32',
		home,
		seed: path.join(resourcesPath, 'seed'),
		rt,
		node: path.join(rt, 'node'),
		nodeExe: path.join(rt, 'node', 'node.exe'),
		git: path.join(rt, 'git'),
		bashExe: path.join(rt, 'git', 'bin', 'bash.exe'),
		bin: path.join(rt, 'bin'),
		npm,
		pkg: path.join(npm, 'node_modules', 'crewly'),
		cli: path.join(npm, RUNTIME.CLI_ENTRY),
		stamp: path.join(rt, RUNTIME.STAMP_FILE),
		backendPid: path.join(rt, RUNTIME.BACKEND_PID_FILE),
		crewlyHome,
		serviceEnv: path.join(crewlyHome, RUNTIME.SERVICE_ENV_FILE),
		serviceLog: path.join(crewlyHome, 'logs', RUNTIME.SERVICE_LOG_FILE),
		desktopLog: path.join(appDir, 'desktop.log'),
	};
}

/**
 * Compare two `major.minor.patch` versions (anything after the patch is ignored).
 *
 * @param a - First version
 * @param b - Second version
 * @returns Negative when `a` is older, positive when newer, 0 when equal
 */
export function compareVersions(a: string, b: string): number {
	const parts = (v: string): number[] => v.replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
	const x = parts(a);
	const y = parts(b);
	for (let i = 0; i < 3; i++) {
		if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
	}
	return 0;
}

/**
 * Which parts have to be unpacked.
 *
 * Node.js, Git and jq are replaced whenever the installer carries a different
 * version. Crewly updates itself after the first start, so the seed replaces
 * it only when nothing is installed or the installed copy is older.
 *
 * @param manifest - Versions the installer carries
 * @param stamp - Versions recorded as unpacked
 * @param installedCrewly - Version of the Crewly found in the runtime, or null
 * @returns The parts to unpack, in order
 */
export function componentsToUnpack(manifest: Versions, stamp: Versions, installedCrewly: string | null): Component[] {
	const out: Component[] = [];
	for (const part of COMPONENTS) {
		const want = manifest[part];
		if (!want) continue;
		if (part === 'crewly') {
			if (!installedCrewly || compareVersions(installedCrewly, want) < 0) out.push(part);
		} else if (stamp[part] !== want) {
			out.push(part);
		}
	}
	return out;
}

/**
 * The variables the background service needs to find the shipped tools.
 *
 * @param p - Runtime paths
 * @returns Key/value pairs for `service.env`
 */
export function serviceEnvEntries(p: RuntimePaths): Record<string, string> {
	return {
		// npm first: `crewly` and the agent CLIs installed later live there.
		[RUNTIME.PATH_PREPEND_KEY]: [p.npm, p.node, path.join(p.git, 'cmd'), path.join(p.git, 'bin'), p.bin].join(';'),
		CREWLY_SHELL: p.bashExe,
		CLAUDE_CODE_GIT_BASH_PATH: p.bashExe,
		// Agent CLIs (`npm install -g …`) go next to Crewly, not into the Node.js folder.
		NPM_CONFIG_PREFIX: p.npm,
	};
}

/**
 * Put our entries into the text of a `service.env`, keeping every other line.
 *
 * @param existing - Current file text ('' when there is none)
 * @param entries - Keys to set
 * @returns The new file text
 */
export function mergeServiceEnv(existing: string, entries: Record<string, string>): string {
	const keys = new Set(Object.keys(entries));
	const kept = existing
		.split(/\r?\n/)
		.filter((line) => {
			const eq = line.indexOf('=');
			if (eq <= 0 || line.trim().startsWith('#')) return true;
			return !keys.has(line.slice(0, eq).trim().replace(/^export\s+/, ''));
		});
	while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
	const ours = Object.entries(entries).map(([k, v]) => `${k}=${v}`);
	return [...kept, ...ours, ''].join('\r\n');
}

/**
 * The environment for running Crewly's CLI from the app (same tools as the service gets).
 *
 * @param p - Runtime paths
 * @param base - Environment to extend
 * @returns The child environment
 */
export function cliEnv(p: RuntimePaths, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	if (p.platform === 'darwin') return macEnv(p, base);
	const entries = serviceEnvEntries(p);
	const env: NodeJS.ProcessEnv = { ...base };
	const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path';
	for (const [key, value] of Object.entries(entries)) {
		if (key === RUNTIME.PATH_PREPEND_KEY) env[pathKey] = value + (env[pathKey] ? `;${env[pathKey]}` : '');
		else env[key] = value;
	}
	return env;
}

/** Folders macOS always has, used when the app was started without a PATH. */
const MAC_SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/**
 * The environment of the Crewly the app starts on macOS, and of every CLI call.
 *
 * The shipped Node.js, npm prefix and jq come first on PATH, so Crewly runs
 * on them even when the Mac has a Node.js of its own. An app opened from
 * Finder gets only the system folders on PATH, so the usual places for
 * agent tools the owner installed (`~/.local/bin`, Homebrew) are added at
 * the end.
 *
 * @param p - Runtime paths (macOS)
 * @param base - Environment to extend
 * @returns The child environment
 */
export function macEnv(p: RuntimePaths, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const ours = [path.join(p.npm, 'bin'), path.join(p.node, 'bin'), p.bin];
	const given = (base.PATH ?? '').split(':').filter((dir) => dir !== '');
	const extra = [path.join(p.home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
	const all: string[] = [];
	for (const dir of [...ours, ...(given.length > 0 ? given : MAC_SYSTEM_PATH), ...MAC_SYSTEM_PATH, ...extra]) {
		if (!all.includes(dir)) all.push(dir);
	}
	return {
		...base,
		PATH: all.join(':'),
		HOME: p.home,
		// Agent CLIs (`npm install -g …`) and Crewly's own updates go into the runtime, not into a system folder.
		NPM_CONFIG_PREFIX: p.npm,
		// Electron's own switches must not reach the Node.js we start.
		ELECTRON_RUN_AS_NODE: undefined,
	};
}

/** Read a JSON file, or `{}` when it is missing or broken. */
export function readJson<T extends object>(file: string): T {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
	} catch {
		return {} as T;
	}
}

/**
 * Version of the Crewly installed in the runtime.
 *
 * @param p - Runtime paths
 * @returns The version, or null when Crewly is not there
 */
export function installedCrewlyVersion(p: RuntimePaths): string | null {
	const pkg = readJson<{ version?: string }>(path.join(p.pkg, 'package.json'));
	return pkg.version && fs.existsSync(p.cli) ? pkg.version : null;
}

/** Outcome of a child process. */
export interface RunResult {
	ok: boolean;
	code: number | null;
	output: string;
}

/**
 * Run a program and collect what it printed.
 *
 * @param file - Program
 * @param args - Arguments
 * @param options - Environment and time limit
 * @returns Whether it exited with 0, and its output
 */
export function run(file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; cwd?: string } = {}): Promise<RunResult> {
	return new Promise((resolve) => {
		execFile(
			file,
			[...args],
			{ env: options.env, cwd: options.cwd, timeout: options.timeoutMs ?? RUNTIME.CLI_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) => {
				const raw: unknown = error ? (error as { code?: unknown }).code : 0;
				const code = typeof raw === 'number' ? raw : null;
				resolve({ ok: !error, code, output: `${stdout}${stderr}${error && code === null ? `\n${error.message}` : ''}` });
			},
		);
	});
}

/**
 * Whether something listens on Crewly's port.
 *
 * @param port - Port to check
 * @returns True when a connection is accepted
 */
export function portBusy(port: number = RUNTIME.PORT): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ port, host: '127.0.0.1' });
		const done = (busy: boolean): void => {
			socket.destroy();
			resolve(busy);
		};
		socket.setTimeout(2_000, () => done(false));
		socket.once('connect', () => done(true));
		socket.once('error', () => done(false));
	});
}

/**
 * Whether Crewly answers its health check.
 *
 * @param port - Port to ask
 * @returns True on HTTP 200
 */
export function healthy(port: number = RUNTIME.PORT): Promise<boolean> {
	return new Promise((resolve) => {
		const req = http.get({ host: '127.0.0.1', port, path: RUNTIME.HEALTH_PATH, timeout: 4_000 }, (res) => {
			res.resume();
			resolve(res.statusCode === 200);
		});
		req.once('timeout', () => {
			req.destroy();
			resolve(false);
		});
		req.once('error', () => resolve(false));
	});
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait until a check passes.
 *
 * @param check - Returns true when done
 * @param timeoutMs - Give up after this long
 * @returns Whether the check passed in time
 */
export async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		if (await check()) return true;
		if (Date.now() >= end) return false;
		await sleep(RUNTIME.POLL_MS);
	}
}

/**
 * Run a program that prints one line per item it handles (`tar -v`), and
 * report the running count of lines. Only the end of the output is kept.
 *
 * @param file - Program
 * @param args - Arguments
 * @param timeoutMs - Kill it after this long
 * @param onLines - Called with the number of lines printed so far
 * @returns Whether it exited with 0, and the end of its output
 */
export function runCounting(file: string, args: readonly string[], timeoutMs: number, onLines?: (count: number) => void): Promise<RunResult> {
	return new Promise((resolve) => {
		let lines = 0;
		let tail = '';
		let settled = false;
		const child = spawn(file, [...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		const finish = (result: RunResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const timer = setTimeout(() => {
			child.kill();
			finish({ ok: false, code: null, output: `${tail}\ntimed out after ${Math.round(timeoutMs / 1000)} seconds` });
		}, timeoutMs);
		const onData = (chunk: Buffer): void => {
			const text = chunk.toString('utf-8');
			for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
			tail = (tail + text).slice(-2000);
			onLines?.(lines);
		};
		child.stdout?.on('data', onData);
		child.stderr?.on('data', onData);
		child.once('error', (error) => finish({ ok: false, code: null, output: `${tail}\n${error.message}` }));
		child.once('close', (code) => finish({ ok: code === 0, code, output: tail }));
	});
}

/**
 * File name of a part inside the seed folder.
 *
 * @param part - The part
 * @param platform - Platform of the seed
 * @returns e.g. `node.zip`, `jq.exe` (Windows); `node.tar`, `jq` (macOS)
 */
export function seedFile(part: Component, platform: DesktopPlatform): string {
	if (part === 'jq') return platform === 'darwin' ? 'jq' : 'jq.exe';
	return `${part}.${platform === 'darwin' ? 'tar' : 'zip'}`;
}

/**
 * Unpack a zip archive into an empty folder, with Windows' own `tar.exe`
 * (Windows 10 1803 and later) and PowerShell as the fallback. On macOS the
 * archive is a .tar and the system's `tar` unpacks it.
 *
 * @param archive - The .zip file (.tar on macOS)
 * @param dest - Folder to create and fill
 * @param onEntries - Called with the number of entries unpacked so far
 * @returns Null on success, else what went wrong
 */
export async function unpackZip(archive: string, dest: string, onEntries?: (count: number) => void): Promise<string | null> {
	fs.rmSync(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
	fs.mkdirSync(dest, { recursive: true });
	if (process.platform !== 'win32') {
		// macOS: a .tar (it keeps the run permission and the links npm relies on), with the system's tar.
		const result = await runCounting('/usr/bin/tar', ['-xvf', archive, '-C', dest], RUNTIME.UNPACK_TIMEOUT_MS, onEntries);
		return result.ok ? null : result.output.trim().slice(-600);
	}
	const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
	const tar = path.join(systemRoot, 'System32', 'tar.exe');
	let failure = 'tar.exe is not on this PC';
	if (fs.existsSync(tar)) {
		const result = await runCounting(tar, ['-xvf', archive, '-C', dest], RUNTIME.UNPACK_TIMEOUT_MS, onEntries);
		if (result.ok) return null;
		failure = result.output.trim().slice(-600);
		fs.rmSync(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
		fs.mkdirSync(dest, { recursive: true });
	}
	const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	const result = await run(
		powershell,
		['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'Expand-Archive -LiteralPath $env:CREWLY_ZIP -DestinationPath $env:CREWLY_DEST -Force'],
		{ env: { ...process.env, CREWLY_ZIP: archive, CREWLY_DEST: dest }, timeoutMs: RUNTIME.UNPACK_TIMEOUT_MS },
	);
	return result.ok ? null : `${failure}\n${result.output.trim().slice(-600)}`;
}

/**
 * Replace a runtime folder with the content of an archive: unpack next to it,
 * then swap, so a failed unpack leaves the old folder in place.
 *
 * @param archive - The .zip file
 * @param target - Folder to replace
 * @param onEntries - Called with the number of entries unpacked so far
 * @returns Null on success, else what went wrong
 */
export async function replaceFolder(archive: string, target: string, onEntries?: (count: number) => void): Promise<string | null> {
	const fresh = `${target}.new`;
	const old = `${target}.old`;
	const failure = await unpackZip(archive, fresh, onEntries);
	if (failure) return failure;
	try {
		fs.rmSync(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
		if (fs.existsSync(target)) fs.renameSync(target, old);
		fs.renameSync(fresh, target);
		fs.rmSync(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
		return null;
	} catch (error) {
		return `could not put ${path.basename(target)} in place: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/** A step of the start-up, shown on the splash screen. */
export type Step = 'check' | 'stop' | 'unpack' | 'service' | 'start' | 'ready';

/** Why the start-up stopped. */
export class StartupError extends Error {
	constructor(
		public readonly step: Step,
		message: string,
	) {
		super(message);
		this.name = 'StartupError';
	}
}

/**
 * Run Crewly's CLI with the shipped Node.js.
 *
 * @param p - Runtime paths
 * @param args - CLI arguments
 * @returns The outcome
 */
export async function crewlyCli(p: RuntimePaths, args: readonly string[]): Promise<RunResult> {
	const result = await run(p.nodeExe, [p.cli, ...args], { env: cliEnv(p), cwd: path.dirname(p.cli) });
	// Keep what the CLI said: it is the first thing to read when a start fails.
	try {
		// eslint-disable-next-line no-control-regex
		const plain = result.output.replace(/\u001b\[[0-9;]*m/g, '').trim();
		fs.appendFileSync(p.desktopLog, `${new Date().toISOString()} crewly ${args.join(' ')} -> ${result.ok ? 'ok' : `failed (${result.code})`}\n${plain}\n`);
	} catch {
		// the log is best-effort
	}
	return result;
}

/**
 * Stop a running Crewly and wait for the port to be free.
 *
 * On macOS only the Crewly this app started is stopped; one that runs on its
 * own (an npm install, a launchd service) is never touched.
 *
 * @param p - Runtime paths
 * @returns Whether the port is free
 */
export async function stopCrewly(p: RuntimePaths): Promise<boolean> {
	if (p.platform === 'darwin') {
		await stopOwnBackend(p);
		return ownBackendPid(p) === null;
	}
	if (!(await portBusy())) return true;
	if (fs.existsSync(p.nodeExe) && fs.existsSync(p.cli)) await crewlyCli(p, ['stop']);
	return waitFor(async () => !(await portBusy()), RUNTIME.STOP_TIMEOUT_MS);
}

/**
 * Make sure Crewly is installed, registered as the user's background service
 * and answering. Safe to call on every app start: it does nothing that is
 * already done.
 *
 * - A Crewly that already runs and was not installed by this app (an npm
 *   install) is left alone: the window just opens it.
 * - Parts are unpacked only when missing or outdated; a running Crewly of
 *   ours is stopped first, because Windows cannot replace files in use.
 * - The parts are unpacked side by side: most of the time goes into writing
 *   tens of thousands of small files, which antivirus scans one by one.
 *
 * @param p - Runtime paths
 * @param report - Called at each step, and while unpacking with how far it
 *   is (0 to 1, or null when not known), for the splash screen and the log
 * On macOS there is no background service: the app starts Crewly as its own
 * child and stops it on quit ({@link startOwnBackend}). Any Crewly that
 * already answers and is not that child (an npm install, a launchd service)
 * is left alone and the window just opens it.
 *
 * @returns Nothing; throws {@link StartupError} with the failing step
 */
export async function ensureCrewly(p: RuntimePaths, report: (step: Step, detail?: string, progress?: number | null) => void): Promise<void> {
	report('check');
	const manifest = readJson<Manifest>(path.join(p.seed, RUNTIME.MANIFEST_FILE));
	const stamp = readJson<Versions>(p.stamp);
	const ours = fs.existsSync(p.stamp);
	const mac = p.platform === 'darwin';
	const ownPid = mac ? ownBackendPid(p) : null;
	if (mac ? ownPid === null && (await healthy()) : !ours && (await healthy())) {
		report('ready', 'a Crewly installed another way is already running');
		return;
	}
	const todo = componentsToUnpack(manifest, stamp, installedCrewlyVersion(p));
	if (todo.length > 0) {
		if (mac) {
			if (ownPid !== null) {
				report('stop');
				await stopOwnBackend(p);
			}
		} else if (await portBusy()) {
			report('stop');
			if (!(await stopCrewly(p))) throw new StartupError('stop', `Port ${RUNTIME.PORT} is still in use, so the files cannot be replaced.`);
		}
		fs.mkdirSync(p.rt, { recursive: true });
		const detail = todo.map((part) => `${part} ${manifest[part]}`).join(', ');
		const totals = manifest.entries ?? {};
		const done: EntryCounts = {};
		let shown = -1;
		const tell = (): void => {
			const progress = unpackProgress(todo, totals, done);
			const percent = progress === null ? -1 : Math.floor(progress * 100);
			if (percent === shown) return;
			shown = percent;
			report('unpack', detail, progress);
		};
		report('unpack', detail, unpackProgress(todo, totals, done));
		const failures = await Promise.all(
			todo.map(async (part): Promise<string | null> => {
				let failure: string | null;
				if (part === 'jq') {
					try {
						fs.mkdirSync(p.bin, { recursive: true });
						const jq = seedFile('jq', p.platform);
						fs.copyFileSync(path.join(p.seed, jq), path.join(p.bin, jq));
						if (mac) fs.chmodSync(path.join(p.bin, jq), 0o755);
						failure = null;
					} catch (error) {
						failure = error instanceof Error ? error.message : String(error);
					}
				} else {
					failure = await replaceFolder(path.join(p.seed, seedFile(part, p.platform)), part === 'crewly' ? p.npm : part === 'node' ? p.node : p.git, (count) => {
						done[part] = count;
						tell();
					});
				}
				if (failure) return `${part}: ${failure}`;
				stamp[part] = manifest[part];
				fs.writeFileSync(p.stamp, JSON.stringify(stamp, null, 2));
				return null;
			}),
		);
		const failed = failures.filter((f): f is string => f !== null);
		if (failed.length > 0) throw new StartupError('unpack', failed.join('\n'));
	}
	for (const file of [p.nodeExe, p.bashExe, p.cli]) {
		if (!fs.existsSync(file)) throw new StartupError('check', `A file Crewly needs is missing: ${file}`);
	}
	if (mac) {
		report('start');
		const failure = await startOwnBackend(p);
		if (failure) throw new StartupError('start', failure);
		report('ready');
		return;
	}

	report('service');
	fs.mkdirSync(p.crewlyHome, { recursive: true });
	const before = fs.existsSync(p.serviceEnv) ? fs.readFileSync(p.serviceEnv, 'utf-8') : '';
	const after = mergeServiceEnv(before, serviceEnvEntries(p));
	if (after !== before) fs.writeFileSync(p.serviceEnv, after);
	const supervisor = path.join(p.crewlyHome, 'crewly-supervisor.cjs');
	if (todo.length > 0 || !fs.existsSync(supervisor)) {
		const installed = await crewlyCli(p, ['service', 'install']);
		if (!installed.ok) throw new StartupError('service', installed.output.trim().slice(-1200));
	}

	report('start');
	if (!(await healthy())) {
		if (!(await portBusy())) {
			const started = await crewlyCli(p, ['service', 'start']);
			if (!started.ok) throw new StartupError('start', started.output.trim().slice(-1200));
		}
		if (!(await waitFor(healthy, RUNTIME.START_TIMEOUT_MS))) {
			throw new StartupError('start', `Crewly did not answer on port ${RUNTIME.PORT} within ${Math.round(RUNTIME.START_TIMEOUT_MS / 1000)} seconds.`);
		}
	}
	report('ready');
}

/**
 * The last lines of a log file, for the error screen.
 *
 * @param file - Log file
 * @param lines - How many lines
 * @returns The tail, or '' when the file cannot be read
 */
export function tailFile(file: string, lines = 40): string {
	try {
		const size = fs.statSync(file).size;
		const fd = fs.openSync(file, 'r');
		const length = Math.min(size, 16_384);
		const buffer = Buffer.alloc(length);
		fs.readSync(fd, buffer, 0, length, size - length);
		fs.closeSync(fd);
		return buffer.toString('utf-8').split(/\r?\n/).slice(-lines).join('\n');
	} catch {
		return '';
	}
}
