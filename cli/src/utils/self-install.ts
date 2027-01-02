/**
 * npm arguments for installing Crewly over itself (`crewly upgrade`,
 * `crewly start --auto-upgrade`).
 *
 * When the global npm folder is not writable (a system Node on Linux), the
 * installer puts Crewly under the user-owned prefix `<crewlyHome>/npm-global`
 * — the same prefix harness installs fall back to. A plain `npm install -g`
 * would then fail with EACCES (or install a second copy elsewhere), so an
 * upgrade must target the prefix the running copy lives in.
 *
 * @module cli/utils/self-install
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { getUserNpmPrefix } from '../../../backend/src/services/harness/harness-exec.utils.js';
import { resolvePackageRoot } from './package-root.js';
import { detectInstall, type InstallInfo } from '../../../backend/src/services/system/auto-update.utils.js';
import { holdAwake, stagedInstall, verifyInstall, type NpmRunResult } from '../../../backend/src/services/system/staged-install.js';
import { runningPackageName } from '../../../config/package-name.js';

/**
 * Resolve symlinks when the path exists.
 *
 * @param p - Path
 * @returns Real path, or the resolved path when it does not exist
 */
function realOrResolved(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

/**
 * Whether a package root lies inside the user npm prefix.
 *
 * @param packageRoot - Crewly package root (null when unknown)
 * @param userPrefix - The user npm prefix
 * @returns True when installed under the prefix
 */
export function isUnderUserPrefix(packageRoot: string | null, userPrefix: string): boolean {
	if (!packageRoot) return false;
	const root = realOrResolved(packageRoot);
	const prefix = realOrResolved(userPrefix);
	return root === prefix || root.startsWith(prefix + path.sep);
}

/**
 * `npm` arguments that install `spec` where the running Crewly lives.
 *
 * @param spec - Package spec, e.g. `crewly@latest`
 * @param packageRoot - Running package root (defaults to the resolved one)
 * @param userPrefix - User npm prefix (defaults to `<crewlyHome>/npm-global`)
 * @returns Arguments for `npm`
 *
 * @example
 * ```ts
 * selfInstallArgs('crewly@latest');
 * // ['install', '-g', 'crewly@latest']                                   (global install)
 * // ['install', '-g', '--prefix', '/home/me/.crewly/npm-global', 'crewly@latest']  (user prefix)
 * ```
 */
export function selfInstallArgs(
	spec: string,
	packageRoot: string | null = resolvePackageRoot(),
	userPrefix: string = getUserNpmPrefix(),
): string[] {
	return isUnderUserPrefix(packageRoot, userPrefix) ? ['install', '-g', '--prefix', userPrefix, spec] : ['install', '-g', spec];
}

/**
 * The live install `crewly upgrade` may swap in place, or null when npm has to
 * install directly (Windows, dev checkout, local dependency).
 *
 * @param packageRoot - Running package root
 * @param platform - Platform (tests)
 * @returns Install info with a root and prefix, or null
 */
export function stageableInstall(
	packageRoot: string | null = resolvePackageRoot(),
	platform: NodeJS.Platform = process.platform,
): (InstallInfo & { packageRoot: string; prefix: string }) | null {
	if (platform === 'win32' || !packageRoot) return null;
	const info = detectInstall(realOrResolved(packageRoot), platform);
	if (info.kind !== 'npm-global' || !info.packageRoot || !info.prefix) return null;
	return { ...info, packageRoot: info.packageRoot, prefix: info.prefix };
}

/**
 * Install `spec` beside the running copy and swap it in (specs/auto-update.md),
 * showing npm's output.
 *
 * @param spec - Package spec, e.g. `crewly@latest`
 * @param install - From {@link stageableInstall}
 * @returns ok, or why nothing was changed
 */
export function stagedSelfInstall(spec: string, install: { packageRoot: string; prefix: string }): Promise<NpmRunResult> {
	return stagedInstall({
		packageRoot: install.packageRoot,
		packageName: runningPackageName(),
		prefix: install.prefix,
		spec,
		runNpm: (args) =>
			new Promise((resolve) => {
				const child = spawn('npm', args, { stdio: 'inherit' });
				holdAwake(child.pid);
				child.on('error', (error) => resolve({ ok: false, code: null, outputTail: error.message }));
				child.on('exit', (code) => resolve({ ok: code === 0, code, outputTail: `npm exited with ${code ?? 'a signal'}` }));
			}),
	});
}

/**
 * Before stopping a working Crewly: say so when its files are incomplete, since
 * it would not start again.
 *
 * @param command - What was asked for, e.g. `crewly stop`
 * @param force - Go ahead anyway
 * @param packageRoot - This package (tests)
 * @returns True when the command must not go ahead
 */
export function refuseIfPartlyInstalled(command: string, force: boolean | undefined, packageRoot: string | null = resolvePackageRoot()): boolean {
	if (!packageRoot) return false;
	const info = detectInstall(realOrResolved(packageRoot), process.platform);
	if (info.kind !== 'npm-global' || !info.packageRoot) return false;
	const health = verifyInstall(info.packageRoot, runningPackageName());
	if (health.complete || force) return false;
	console.log(
		`Crewly is missing ${health.missing} of ${health.checked} checked files, so it would not start again. ` +
			`Run "crewly upgrade" to repair it, then "${command}". To go ahead anyway, add --force.`,
	);
	return true;
}
