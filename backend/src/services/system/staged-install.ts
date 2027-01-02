/**
 * Staged self-install (specs/auto-update.md "Install").
 *
 * `npm install -g` over the running copy rewrites it file by file, so a kill,
 * sleep or power loss part-way leaves Crewly half installed. Instead:
 *
 * 1. npm installs into a staging prefix next to the live package (same
 *    filesystem; the live copy is not touched);
 * 2. the staged copy is checked file by file;
 * 3. the live directory is renamed aside and the staged one renamed into its
 *    place.
 *
 * POSIX only: Windows cannot rename a directory in use and keeps its deferred
 * in-place install.
 *
 * @module services/system/staged-install
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** File list written into the published package (scripts/write-install-manifest.cjs). */
export const INSTALL_MANIFEST_FILE = 'install-manifest.json';

/** Compiled backend entry, required even without a manifest. */
const BACKEND_ENTRY = 'dist/backend/backend/src/index.js';

/** Only compiled output is compared by size; nothing edits it after install. */
const SIZE_CHECKED_PREFIX = 'dist/';

/** How many missing paths a report names. */
const MISSING_SAMPLE = 5;

/** Result of checking an install on disk. */
export interface InstallHealth {
	/** True only when at least one file was checked and none is missing */
	complete: boolean;
	/** Files and dependencies looked at */
	checked: number;
	/** How many of them are missing or truncated */
	missing: number;
	/** First few missing paths */
	sample: string[];
	/** Whether the package's file list was available */
	hasManifest: boolean;
}

/** Outcome of one npm run. */
export interface NpmRunResult {
	ok: boolean;
	code: number | null;
	outputTail: string;
}

/** Input of {@link stagedInstall}. */
export interface StagedInstallOptions {
	/** Live package root */
	packageRoot: string;
	/** Package name, e.g. `crewly` or `@for1/os` */
	packageName: string;
	/** npm prefix of the live install */
	prefix: string;
	/** What to install, e.g. `crewly@1.2.3` */
	spec: string;
	/** Runs npm with the given arguments */
	runNpm: (args: string[]) => Promise<NpmRunResult>;
}

/** Parsed package.json fields used here. */
interface PackageJson {
	version?: string;
	bin?: string | Record<string, string>;
	dependencies?: Record<string, string>;
	installManifest?: string;
}

/** Read JSON, or null when missing or broken. */
function readJson<T>(file: string): T | null {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
	} catch {
		return null;
	}
}

/** `bin` as a name → relative path map. */
function binEntries(pkg: PackageJson, packageName: string): Record<string, string> {
	if (!pkg.bin) return {};
	if (typeof pkg.bin === 'string') return { [packageName.split('/').pop() as string]: pkg.bin };
	return pkg.bin;
}

/** Whether `name` is installed in the package or in a node_modules above it. */
function hasDependency(packageRoot: string, name: string): boolean {
	let dir = packageRoot;
	for (;;) {
		if (fs.existsSync(path.join(dir, 'node_modules', name, 'package.json'))) return true;
		const parent = path.dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

/**
 * Check that an installed package has its files.
 *
 * With a manifest every listed file must exist (compiled files also with the
 * listed size). Without one (releases before the manifest) only the entry
 * points and direct dependencies are checked. A package that declares a
 * manifest and has none, or an empty one, is incomplete.
 *
 * @param packageRoot - Package directory
 * @param packageName - Package name (for a string `bin`)
 * @returns What was checked and what is missing
 */
export function verifyInstall(packageRoot: string, packageName = 'crewly'): InstallHealth {
	let checked = 0;
	const missing: string[] = [];
	const sizes = new Map<string, number | null>();

	const pkg = readJson<PackageJson>(path.join(packageRoot, 'package.json'));
	checked++;
	if (!pkg) {
		return { complete: false, checked, missing: 1, sample: ['package.json'], hasManifest: false };
	}

	sizes.set(BACKEND_ENTRY, null);
	for (const rel of Object.values(binEntries(pkg, packageName))) sizes.set(path.posix.normalize(rel), null);

	const manifestName = pkg.installManifest ?? INSTALL_MANIFEST_FILE;
	const manifest = readJson<{ files?: Array<{ path: string; size: number }> }>(path.join(packageRoot, manifestName));
	const listed = manifest?.files ?? [];
	const hasManifest = listed.length > 0;
	if (pkg.installManifest && !hasManifest) {
		checked++;
		missing.push(manifestName);
	}
	for (const file of listed) {
		if (file.path === 'package.json') continue;
		sizes.set(file.path, file.path.startsWith(SIZE_CHECKED_PREFIX) ? file.size : null);
	}

	for (const [rel, size] of sizes) {
		checked++;
		try {
			const stat = fs.statSync(path.join(packageRoot, rel));
			if (size !== null && stat.size !== size) missing.push(rel);
		} catch {
			missing.push(rel);
		}
	}
	for (const name of Object.keys(pkg.dependencies ?? {})) {
		checked++;
		if (!hasDependency(packageRoot, name)) missing.push(`node_modules/${name}`);
	}

	return { complete: checked > 0 && missing.length === 0, checked, missing: missing.length, sample: missing.slice(0, MISSING_SAMPLE), hasManifest };
}

/**
 * Where the previous copy sits while the new one moves in. The service
 * wrapper scripts restore from here (`cli/src/commands/service.ts`).
 *
 * @param packageRoot - Live package root
 * @returns Sibling path
 */
export function previousInstallPath(packageRoot: string): string {
	return path.join(path.dirname(packageRoot), `.${path.basename(packageRoot)}.previous`);
}

/**
 * Put the previous copy back when a swap stopped between its two renames.
 *
 * @param packageRoot - Live package root
 * @returns True when something was restored
 */
export function recoverInterruptedSwap(packageRoot: string): boolean {
	const previous = previousInstallPath(packageRoot);
	if (fs.existsSync(path.join(packageRoot, 'package.json')) || !fs.existsSync(path.join(previous, 'package.json'))) return false;
	fs.rmSync(packageRoot, { recursive: true, force: true });
	fs.renameSync(previous, packageRoot);
	return true;
}

/** Whether a process is alive. */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** Delete staging directories whose installer is gone. */
function removeStaleStaging(parent: string, prefix: string): void {
	for (const name of fs.readdirSync(parent)) {
		if (!name.startsWith(prefix)) continue;
		const pid = Number(name.slice(prefix.length));
		if (pid === process.pid || !isAlive(pid)) fs.rmSync(path.join(parent, name), { recursive: true, force: true });
	}
}

/** Create the `<prefix>/bin` links a newer version adds; existing ones stay. */
function linkNewBins(packageRoot: string, prefix: string, packageName: string): void {
	const pkg = readJson<PackageJson>(path.join(packageRoot, 'package.json'));
	if (!pkg) return;
	for (const [name, rel] of Object.entries(binEntries(pkg, packageName))) {
		try {
			const target = path.join(packageRoot, rel);
			fs.chmodSync(target, 0o755);
			const link = path.join(prefix, 'bin', name);
			if (!fs.existsSync(link)) fs.symlinkSync(path.relative(path.dirname(link), target), link);
		} catch {
			// A link that cannot be made leaves the existing commands working.
		}
	}
}

/**
 * Delete the folders and bin links npm renames a package to while replacing it
 * (`.<name>-<8 characters>`). A killed install leaves them behind, and every
 * later `npm install -g` then fails with ENOTEMPTY on that name.
 *
 * @param packageRoot - Installed package directory
 * @param prefix - npm global prefix, to sweep its bin links too
 * @returns How many entries were removed
 */
export function removeNpmLeftovers(packageRoot: string, prefix?: string | null): number {
	const base = path.basename(packageRoot);
	const sweeps: Array<{ dir: string; names: string[] }> = [{ dir: path.dirname(packageRoot), names: [base] }];
	if (prefix) sweeps.push({ dir: path.join(prefix, 'bin'), names: ['crewly', base] });
	let removed = 0;
	for (const { dir, names } of sweeps) {
		const retired = new RegExp(`^\\.(${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})-[A-Za-z0-9]{8}$`);
		try {
			for (const entry of fs.readdirSync(dir)) {
				if (!retired.test(entry)) continue;
				fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
				removed += 1;
			}
		} catch {
			// An unreadable folder leaves npm to report the problem itself.
		}
	}
	return removed;
}

/**
 * Install `spec` beside the live package, check it, then swap it in. Any
 * failure before the swap leaves the live copy untouched.
 *
 * @param options - Live install, target and npm runner
 * @returns ok, or why nothing was changed
 */
export async function stagedInstall(options: StagedInstallOptions): Promise<NpmRunResult> {
	const { packageRoot, packageName, prefix, spec, runNpm } = options;
	const parent = path.dirname(packageRoot);
	const stagingPrefixName = `.${path.basename(packageRoot)}.staging-`;
	const staging = path.join(parent, `${stagingPrefixName}${process.pid}`);
	const fail = (outputTail: string): NpmRunResult => ({ ok: false, code: null, outputTail });
	try {
		recoverInterruptedSwap(packageRoot);
		removeStaleStaging(parent, stagingPrefixName);
		removeNpmLeftovers(packageRoot, prefix);
		fs.mkdirSync(staging, { recursive: true });

		const result = await runNpm(['install', '-g', '--prefix', staging, spec]);
		if (!result.ok) return result;

		const staged = path.join(staging, 'lib', 'node_modules', packageName);
		const health = verifyInstall(staged, packageName);
		if (!health.complete) {
			return fail(`Error: the downloaded copy is incomplete (${health.missing} of ${health.checked} checked files missing, e.g. ${health.sample.join(', ')})`);
		}

		const previous = previousInstallPath(packageRoot);
		fs.rmSync(previous, { recursive: true, force: true });
		fs.renameSync(packageRoot, previous);
		try {
			fs.renameSync(staged, packageRoot);
		} catch (error) {
			fs.renameSync(previous, packageRoot);
			throw error;
		}
		linkNewBins(packageRoot, prefix, packageName);
		fs.rmSync(previous, { recursive: true, force: true });
		return result;
	} catch (error) {
		return fail(`Error: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		try {
			fs.rmSync(staging, { recursive: true, force: true });
		} catch {
			// Swept on the next install.
		}
	}
}

/**
 * Keep a Mac from idle-sleeping while a process runs. Best-effort.
 *
 * @param pid - Process to wait for
 * @param platform - Platform (tests)
 */
export function holdAwake(pid: number | undefined, platform: NodeJS.Platform = process.platform): void {
	if (platform !== 'darwin' || !pid) return;
	try {
		const child = spawn('caffeinate', ['-i', '-w', String(pid)], { stdio: 'ignore', detached: true });
		child.on('error', () => undefined);
		child.unref();
	} catch {
		// Staging makes a sleep harmless; this only avoids the retry.
	}
}
