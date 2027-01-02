/**
 * `crewly doctor` — environment health report.
 *
 * Answers "why does this install not work?" in one screen: where the package
 * lives, which node runs it, whether the native modules (node-pty,
 * better-sqlite3) are built and loadable, whether the C++ toolchain needed to
 * rebuild them is present (server-install finding 11), and — on Linux — whether
 * the user service will survive logout.
 *
 * It also checks what agents need to do anything at all (#779): the jq and
 * curl the skills call, at least one AI runtime (Claude Code / Codex / Antigravity / Gemini
 * CLI) that is installed AND logged in, and that the skill marketplace the
 * installer uses is reachable. Every failure names the command that fixes it,
 * and any failure makes the command exit non-zero instead of claiming a pass.
 *
 * @module cli/commands/doctor
 */

import { brand, brandText, brandUrl } from '../../../config/brand.js';
import { runningPackageName } from '../../../config/package-name.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import chalk from 'chalk';
import { CREWLY_CONSTANTS, MARKETPLACE_CONSTANTS } from '../../../config/index.js';
import { resolvePackageRoot } from '../utils/package-root.js';
import { checkNativeToolchain, detectLinuxLibc, isOnPath, prebuildLibcProblem } from '../utils/native-toolchain.js';
import {
	nodePtyNativeDirs,
	resolveNodePtyDir,
	SPAWN_HELPER_NAME,
} from '../../../backend/src/services/session/pty/node-pty-install.utils.js';
import { checkRuntimeAuth, type RuntimeAuthStatus } from '../utils/runtime-auth.js';
import { getLingerState } from './service.js';
import { formatReportLines, type InputGuardReport } from '../../../backend/src/services/system/input-guard-release-check.js';
import { REQUIRED_SYSTEM_TOOLS, type SystemToolInfo } from './onboard.js';

/** Severity of a doctor line. */
export type DoctorStatus = 'ok' | 'warn' | 'fail';

/** One line of the report. */
export interface DoctorCheck {
	/** Short label (e.g. "node-pty"). */
	name: string;
	status: DoctorStatus;
	/** Detail shown after the label. */
	detail: string;
	/** Optional remediation printed indented under the line. */
	hint?: string;
}

/** Injection points so the report is testable without a real install. */
export interface DoctorDeps {
	/** Package root override (defaults to {@link resolvePackageRoot}). */
	packageRoot?: string | null;
	/** Attempts to load a native module by name; throws when it cannot. */
	tryLoad?: (moduleName: string, packageRoot: string) => void;
	/** PATH lookup for the toolchain check. */
	which?: (bin: string) => boolean;
	/** Platform override. */
	platform?: NodeJS.Platform;
	/** Home directory override. */
	homeDir?: string;
	/** Linger lookup (Linux only). */
	lingerState?: () => Promise<'yes' | 'no' | null>;
	/** Effective user id lookup (defaults to `process.getuid`; absent on Windows). */
	getuid?: () => number;
	/** Environment override (defaults to `process.env`). */
	env?: NodeJS.ProcessEnv;
	/** Reachability probe for the marketplace check (defaults to an HTTPS GET). */
	probeUrl?: UrlProbe;
	/**
	 * Returns the path of a node-pty `spawn-helper` that exists but is not
	 * executable (every PTY spawn then fails with `posix_spawnp failed`), or null.
	 */
	findBrokenSpawnHelper?: (packageRoot: string) => string | null;
}

/** Result of probing one URL. */
export interface UrlProbeResult {
	ok: boolean;
	/** `HTTP 200`, `ENOTFOUND`, `timeout`, ... */
	detail: string;
}

/** Fetches a URL and reports whether it answered 2xx. Never throws. */
export type UrlProbe = (url: string, timeoutMs: number) => Promise<UrlProbeResult>;

/** Timeout for each marketplace reachability probe (ms). */
const MARKETPLACE_PROBE_TIMEOUT_MS = 5_000;

/**
 * Marketplace sources the installer and `crewly install` fetch skills from
 * (see `fetchRegistry` in utils/marketplace.ts).
 */
const MARKETPLACE_SOURCES = [
	{ label: 'GitHub skills registry', url: MARKETPLACE_CONSTANTS.PUBLIC_REGISTRY_URL },
	{ label: 'crewlyai.com registry', url: `${brandUrl(MARKETPLACE_CONSTANTS.PREMIUM_BASE_URL)}${MARKETPLACE_CONSTANTS.PREMIUM_REGISTRY_ENDPOINT}` },
] as const;

/**
 * System tools the agent skills call. jq comes from onboarding's required
 * list (#768); curl is how every skill reaches the Crewly API.
 */
export const DOCTOR_SYSTEM_TOOLS: readonly SystemToolInfo[] = [
	...REQUIRED_SYSTEM_TOOLS,
	{
		displayName: 'curl',
		command: 'curl',
		versionFlag: '--version',
		reason: 'Agent skills call the Crewly API with curl.',
		install: { macos: 'brew install curl', linux: 'sudo apt-get install -y curl   (Fedora: sudo dnf install -y curl)', windows: 'curl ships with Windows 10 and later (C:\\Windows\\System32\\curl.exe); check PATH' },
	},
];

/**
 * Fresh-install checks for the Claude Code runtime (Mia's pre-validation,
 * 2026-09-23): Claude refuses `--dangerously-skip-permissions` as root unless
 * `IS_SANDBOX=1`. Its first-run / login check lives in utils/runtime-auth.ts.
 */
const CLAUDE_SETUP = {
	/** Env var that lets Claude accept the permissions flag under root. */
	SANDBOX_ENV: 'IS_SANDBOX',
	BIN: 'claude',
} as const;

/** Native modules whose loadability decides whether Crewly can start. */
const NATIVE_MODULES = ['node-pty', 'better-sqlite3'] as const;

/**
 * Default native-module loader: a CJS `require` anchored at the package root
 * so the resolver finds the package's own `node_modules/`.
 *
 * @param moduleName - Bare module name
 * @param packageRoot - Crewly package root
 */
function defaultTryLoad(moduleName: string, packageRoot: string): void {
	const req = createRequire(pathToFileURL(path.join(packageRoot, 'package.json')).href);
	req(moduleName);
}

/**
 * Default spawn-helper check: look in every directory node-pty loads its
 * binding from for a `spawn-helper` without the exec bit.
 *
 * @param packageRoot - Crewly package root
 * @returns The non-executable helper, or null
 */
function defaultFindBrokenSpawnHelper(packageRoot: string): string | null {
	if (process.platform === 'win32') return null;
	const req = createRequire(pathToFileURL(path.join(packageRoot, 'package.json')).href);
	const dir = resolveNodePtyDir((request) => req.resolve(request));
	if (!dir) return null;
	for (const nativeDir of nodePtyNativeDirs(dir)) {
		const helper = path.join(nativeDir, SPAWN_HELPER_NAME);
		if (!fs.existsSync(helper)) continue;
		try {
			fs.accessSync(helper, fs.constants.X_OK);
		} catch {
			return helper;
		}
	}
	return null;
}

/**
 * Fix hint for a native module that does not load.
 *
 * node-pty normally loads a prebuilt binary (#778); when it does not, either
 * the install is incomplete (reinstall) or this platform has no usable
 * prebuild (musl, glibc < 2.28, 32-bit ARM) and it has to be compiled.
 *
 * @param mod - Module name
 * @param packageRoot - Crewly package root
 * @param prebuildProblem - Why the prebuild cannot run on this host, if known
 * @returns One-line hint
 */
export function nativeModuleHint(mod: string, packageRoot: string, prebuildProblem: string | null = null): string {
	if (mod === 'node-pty') {
		const compile = `install a C++ compiler, make and python3, then: cd ${packageRoot} && npm rebuild node-pty --build-from-source`;
		return prebuildProblem
			? `No usable prebuilt binary here (${prebuildProblem}) — ${compile}`
			: `Reinstall (npm i -g crewly) to restore the prebuilt binary. On platforms without one (Alpine/musl, glibc < 2.28), ${compile}`;
	}
	return `Rebuild with: cd ${packageRoot} && npm rebuild ${mod}`;
}

/**
 * Default URL probe: HTTPS GET with a timeout; the body is discarded.
 *
 * @param url - URL to fetch
 * @param timeoutMs - Timeout
 * @returns Whether it answered 2xx, and why not
 */
export async function defaultProbeUrl(url: string, timeoutMs: number): Promise<UrlProbeResult> {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
		await res.body?.cancel().catch(() => undefined);
		return { ok: res.ok, detail: `HTTP ${res.status}` };
	} catch (error) {
		const err = error as { name?: string; message?: string; cause?: { code?: string } };
		if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return { ok: false, detail: `timeout after ${Math.round(timeoutMs / 1000)}s` };
		return { ok: false, detail: err?.cause?.code ?? err?.message ?? String(error) };
	}
}

/**
 * Checks for the runtimes: one line per installed runtime, plus a `runtime`
 * line that fails when none is installed and logged in.
 *
 * @param statuses - Claude, Codex, Antigravity, Gemini login state
 * @returns Checks
 */
export function runtimeChecks(statuses: readonly RuntimeAuthStatus[]): DoctorCheck[] {
	const checks: DoctorCheck[] = [];
	for (const rt of statuses) {
		if (!rt.installed) continue;
		if (rt.loggedIn) {
			checks.push({ name: rt.id, status: 'ok', detail: rt.detail });
		} else if (rt.id === 'claude' && rt.detail.startsWith('installed but never set up')) {
			// Wording from #782, kept so the first-run hint stays recognisable.
			checks.push({
				name: rt.id,
				status: 'warn',
				detail: 'installed but never set up — Claude agents will stop at its theme and login screens',
				hint: 'Run `claude` once in a terminal, choose a theme and log in, then start the team.',
			});
		} else {
			checks.push({ name: rt.id, status: 'warn', detail: rt.detail, hint: rt.fix });
		}
	}
	const ready = statuses.filter((rt) => rt.loggedIn);
	if (ready.length > 0) {
		checks.push({ name: 'runtime', status: 'ok', detail: `ready: ${ready.map((rt) => rt.displayName).join(', ')}` });
	} else {
		// Installed-but-logged-out first: finishing a login is the shortest fix.
		// A retired runtime (Gemini CLI) is only suggested when already installed.
		const ordered = statuses
			.filter((rt) => rt.installed || !rt.retired)
			.sort((a, b) => Number(b.installed) - Number(a.installed));
		checks.push({
			name: 'runtime',
			status: 'fail',
			detail: `no AI runtime is installed and logged in — agents cannot start (${statuses.map((rt) => `${rt.displayName}: ${rt.detail}`).join('; ')})`,
			hint: `Set up one: ${ordered.map((rt) => `${rt.displayName}: ${rt.fix}`).join('  |  ')}`,
		});
	}
	return checks;
}

/**
 * Marketplace reachability check.
 *
 * @param probe - URL probe
 * @returns One check: ok (all sources), warn (some), fail (none)
 */
export async function marketplaceCheck(probe: UrlProbe): Promise<DoctorCheck> {
	const results = await Promise.all(
		MARKETPLACE_SOURCES.map(async (source) => ({ ...source, result: await probe(source.url, MARKETPLACE_PROBE_TIMEOUT_MS) })),
	);
	const up = results.filter((r) => r.result.ok);
	const down = results.filter((r) => !r.result.ok);
	const describe = (list: typeof results): string => list.map((r) => `${r.label} ${r.url}: ${r.result.detail}`).join('; ');
	if (down.length === 0) {
		return { name: 'marketplace', status: 'ok', detail: `reachable (${up.map((r) => r.label).join(', ')})` };
	}
	const fixHint = `Check the network / proxy / firewall, then test with: curl -fsSI ${down[0].url}  — and retry: crewly install --all`;
	if (up.length === 0) {
		return {
			name: 'marketplace',
			status: 'fail',
			detail: `unreachable — skills cannot be installed or updated (${describe(down)})`,
			hint: fixHint,
		};
	}
	return { name: 'marketplace', status: 'warn', detail: `partly reachable — ${describe(down)}`, hint: fixHint };
}

/**
 * Build the list of checks without printing anything.
 *
 * @param deps - Injection points
 * @returns Ordered checks
 */
export async function collectDoctorChecks(deps: DoctorDeps = {}): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	const platform = deps.platform ?? process.platform;
	const homeDir = deps.homeDir ?? os.homedir();
	const packageRoot = deps.packageRoot === undefined ? resolvePackageRoot() : deps.packageRoot;

	// 1. Package root
	if (!packageRoot) {
		checks.push({
			name: 'package',
			status: 'fail',
			detail: brandText('could not locate the Crewly package root'),
			hint: `Reinstall with: npm install -g ${runningPackageName()}`,
		});
		return checks;
	}
	let version = 'unknown';
	// The name the package was installed under: it is published under two.
	let packageName = 'crewly';
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf-8')) as { name?: string; version?: string };
		version = manifest.version ?? 'unknown';
		if (typeof manifest.name === 'string' && manifest.name) packageName = manifest.name;
	} catch {
		// keep the defaults
	}
	checks.push({ name: 'package', status: 'ok', detail: `${packageName} ${version} at ${packageRoot}` });

	// 2. Node
	checks.push({ name: 'node', status: 'ok', detail: `${process.version} (${process.execPath}, ${process.platform}-${process.arch})` });

	// 2b. User — Claude Code agents cannot launch as root. Other runtimes
	// (e.g. Codex on a server) do run as root, so this only fails when claude
	// is installed; otherwise it is a warning.
	const env = deps.env ?? process.env;
	const which = deps.which ?? isOnPath;
	const claudeInstalled = which(CLAUDE_SETUP.BIN);
	const uid = (deps.getuid ?? process.getuid)?.();
	if (uid === 0 && env[CLAUDE_SETUP.SANDBOX_ENV] !== '1') {
		checks.push({
			name: 'user',
			status: claudeInstalled ? 'fail' : 'warn',
			detail: 'running as root — Claude Code refuses to start agents under root/sudo',
			hint: brandText('Run Crewly as a normal (non-root) user.'),
		});
	} else {
		checks.push({ name: 'user', status: 'ok', detail: uid === 0 ? `root, allowed by ${CLAUDE_SETUP.SANDBOX_ENV}=1` : 'not root' });
	}

	// 2c. System tools the skills call (jq, curl)
	for (const tool of DOCTOR_SYSTEM_TOOLS) {
		if (which(tool.command)) {
			checks.push({ name: tool.displayName, status: 'ok', detail: 'found' });
		} else {
			checks.push({
				name: tool.displayName,
				status: 'fail',
				detail: `not found — ${tool.reason}`,
				hint: platform === 'darwin' ? tool.install.macos : platform === 'win32' ? tool.install.windows : tool.install.linux,
			});
		}
	}

	// 3. Native modules
	const tryLoad = deps.tryLoad ?? defaultTryLoad;
	for (const mod of NATIVE_MODULES) {
		try {
			tryLoad(mod, packageRoot);
		} catch (error) {
			const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
			checks.push({
				name: mod,
				status: 'fail',
				detail: `cannot load — ${reason}`,
				hint: nativeModuleHint(mod, packageRoot, prebuildLibcProblem(process.platform, detectLinuxLibc())),
			});
			continue;
		}
		const brokenHelper = mod === 'node-pty'
			? (deps.findBrokenSpawnHelper ?? defaultFindBrokenSpawnHelper)(packageRoot)
			: null;
		if (brokenHelper) {
			checks.push({
				name: mod,
				status: 'fail',
				detail: 'loads, but its spawn-helper is not executable — every agent terminal will fail with "posix_spawnp failed"',
				hint: `chmod +x ${brokenHelper}`,
			});
		} else {
			checks.push({ name: mod, status: 'ok', detail: 'loads' });
		}
	}

	// 4. Build toolchain (forced: report even when currently built, as a warning)
	const toolchain = checkNativeToolchain({ packageRoot, which: deps.which, force: true });
	if (toolchain.missing.length === 0) {
		checks.push({ name: 'toolchain', status: 'ok', detail: 'g++, make, python3 available for native rebuilds' });
	} else if (toolchain.nodePty.prebuilt && !toolchain.nodePty.built) {
		// node-pty runs from its prebuilt binary; upgrades fetch a new one.
		checks.push({
			name: 'toolchain',
			status: 'ok',
			detail: `not needed — node-pty uses its prebuilt ${process.platform}-${process.arch} binary (missing ${toolchain.missing.join(', ')})`,
		});
	} else {
		const needsBuild = !toolchain.nodePty.built && !toolchain.nodePty.prebuilt;
		checks.push({
			name: 'toolchain',
			status: needsBuild ? 'fail' : 'warn',
			detail: `missing ${toolchain.missing.join(', ')} — node-pty ${needsBuild ? `cannot be compiled${toolchain.nodePty.prebuildProblem ? ` (its prebuild cannot run here: ${toolchain.nodePty.prebuildProblem})` : ''}` : 'cannot be rebuilt on upgrade'}`,
			hint: toolchain.installHint,
		});
	}

	// 4b. AI runtimes: at least one installed AND logged in. Claude's first-run
	// check (#782) is part of its login check.
	checks.push(...runtimeChecks(checkRuntimeAuth({ which, homeDir, env })));

	// 4c. Marketplace the installer and `crewly install` fetch skills from
	checks.push(await marketplaceCheck(deps.probeUrl ?? defaultProbeUrl));

	// 5. Service environment
	const serviceEnv = path.join(homeDir, CREWLY_CONSTANTS.PATHS.CREWLY_HOME, 'service.env');
	checks.push({
		name: 'service.env',
		status: 'ok',
		detail: fs.existsSync(serviceEnv) ? `present (${serviceEnv})` : `not present (optional; create ${serviceEnv} for DEFAULT_RUNTIME, CREWLY_API_TOKEN, ...)`,
	});

	// 6. Linger (Linux user services die at logout without it)
	if (platform === 'linux') {
		const linger = await (deps.lingerState ?? getLingerState)();
		if (linger === 'yes') {
			checks.push({ name: 'linger', status: 'ok', detail: 'enabled — user service survives logout' });
		} else if (linger === 'no') {
			checks.push({
				name: 'linger',
				status: 'warn',
				detail: 'disabled — the service stops when your session ends',
				hint: `loginctl enable-linger ${os.userInfo().username}`,
			});
		} else {
			checks.push({ name: 'linger', status: 'warn', detail: 'unknown (loginctl unavailable)' });
		}
	}

	return checks;
}

/**
 * Render one check as a coloured line (plus optional hint line).
 *
 * @param check - The check
 * @returns Lines to print
 */
export function formatDoctorCheck(check: DoctorCheck): string[] {
	const icon = check.status === 'ok' ? chalk.green('✓') : check.status === 'warn' ? chalk.yellow('⚠') : chalk.red('✗');
	const lines = [`${icon} ${chalk.bold(check.name.padEnd(14))} ${check.detail}`];
	if (check.hint) lines.push(chalk.gray(`    → ${check.hint}`));
	return lines;
}

/**
 * `crewly doctor` entry point. Prints the report and sets a non-zero exit
 * code when any check failed; "All checks passed" only when nothing failed
 * or warned.
 *
 * @param deps - Injection points (tests); the CLI passes none
 */
export async function doctorCommand(deps: DoctorDeps = {}): Promise<void> {
	console.log(chalk.blue(brandText('Crewly Doctor')));
	console.log(chalk.gray('='.repeat(50)));

	const checks = await collectDoctorChecks(deps);
	for (const check of checks) {
		for (const line of formatDoctorCheck(check)) console.log(line);
	}

	const failed = checks.filter((c) => c.status === 'fail').length;
	const warned = checks.filter((c) => c.status === 'warn').length;
	console.log('');
	if (failed > 0) {
		console.log(chalk.red(`${failed} problem(s) found${warned ? `, ${warned} warning(s)` : ''}.`));
		process.exitCode = 1;
	} else if (warned > 0) {
		console.log(chalk.yellow(`No blocking problems, ${warned} warning(s).`));
	} else {
		console.log(chalk.green('All checks passed.'));
	}
}

/** Options of `crewly doctor --input-guard`. */
export interface InputGuardOptions {
	/** Build to classify with (package root, dist, or dist/backend) */
	build?: string;
	/** Backend port override */
	port?: number | string;
	/** Fetch override (tests) */
	fetchImpl?: typeof fetch;
}

/**
 * `crewly doctor --input-guard [--build <path>]`: ask the running backend to
 * classify every live agent's input box (from its real terminal buffers) with
 * the given build's guard, and print one row per agent. Exit code 1 when an
 * idle agent reads as unknown, 2 when the check could not be run
 * (specs/2026-10-04-release-input-guard-check.md).
 *
 * @param options - Build and test hooks
 * @returns The process exit code (also set on `process.exitCode`)
 */
export async function inputGuardCommand(options: InputGuardOptions = {}): Promise<number> {
	const port = options.port ?? process.env.WEB_PORT ?? '8787';
	const doFetch = options.fetchImpl ?? fetch;
	console.log(chalk.blue(brandText('Crewly input-guard check')));
	let report: InputGuardReport;
	try {
		const res = await doFetch(`http://localhost:${port}/api/system/input-guard-check`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(options.build ? { build: path.resolve(options.build) } : {}),
		});
		const body = (await res.json().catch(() => ({}))) as { success?: boolean; data?: InputGuardReport; error?: string };
		if (!res.ok || !body.success || !body.data) {
			console.log(chalk.red(`Could not run the check: ${body.error ?? `HTTP ${res.status}`}`));
			process.exitCode = 2;
			return 2;
		}
		report = body.data;
	} catch (error) {
		console.log(chalk.red(brand`Could not reach the Crewly backend on port ${port}: ${error instanceof Error ? error.message : String(error)}`));
		process.exitCode = 2;
		return 2;
	}
	for (const line of formatReportLines(report)) {
		console.log(line.startsWith('FAIL') ? chalk.red(line) : line.startsWith('WARN') ? chalk.yellow(line) : line);
	}
	const agents = report.agents.filter((a) => a.kind !== 'fixture');
	const screens = report.agents.length - agents.length;
	const fails = agents.filter((a) => a.verdict === 'fail').length;
	const screenFails = report.agents.filter((a) => a.kind === 'fixture' && a.verdict === 'fail').length;
	const code = report.ok ? 0 : 1;
	if (report.unavailable) console.log(chalk.yellow('Not checked: this build has no input-guard script.'));
	else if (report.ok) console.log(chalk.green(`Input guard OK for ${agents.length} agent(s)${screens > 0 ? ` and ${screens} known screen(s)` : ''}.`));
	else if (fails > 0) console.log(chalk.red(`${fails} idle agent(s) read as unknown: do not restart onto this build.`));
	else if (screenFails > 0) console.log(chalk.red(`${screenFails} known screen(s) misread: do not restart onto this build.`));
	else console.log(chalk.red('The check failed: do not restart onto this build.'));
	process.exitCode = code;
	return code;
}
