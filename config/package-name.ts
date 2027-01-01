/**
 * The npm names this program is published under, and which one this copy is.
 *
 * The same build is published as `crewly` (the first name) and as `@for1/os`.
 * A copy must upgrade itself under the name it was installed by: a `crewly`
 * install keeps asking npm for `crewly`, a `@for1/os` install for `@for1/os`.
 * Nothing here moves anyone from one name to the other.
 *
 * @module config/package-name
 */

import * as fs from 'fs';
import * as path from 'path';

/** Every name the program is published under; the first is the default. */
export const PACKAGE_NAMES = ['crewly', '@for1/os'] as const;

/** The name assumed when a copy cannot tell its own (a source checkout, a test). */
export const FIRST_PACKAGE_NAME: string = PACKAGE_NAMES[0];

/**
 * Whether a package.json name is this program's.
 *
 * @param name - The `name` field read from a package.json
 * @returns True for any name the program is published under
 */
export function isOwnPackageName(name: unknown): boolean {
	return typeof name === 'string' && (PACKAGE_NAMES as readonly string[]).includes(name);
}

/**
 * The name the copy at a package root was installed by.
 *
 * @param packageRoot - Folder holding the program's package.json
 * @returns Its `name` when that is one of ours, else the first name
 */
export function packageNameAt(packageRoot: string | null | undefined): string {
	if (!packageRoot) return FIRST_PACKAGE_NAME;
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf-8')) as { name?: unknown };
		return isOwnPackageName(pkg.name) ? (pkg.name as string) : FIRST_PACKAGE_NAME;
	} catch {
		return FIRST_PACKAGE_NAME;
	}
}

/**
 * Walk up from a folder to the program's package root.
 *
 * @param startDir - Folder to start from
 * @returns The first parent whose package.json carries one of our names, else null
 */
export function findOwnPackageRoot(startDir: string): string | null {
	let current = path.resolve(startDir);
	for (;;) {
		const pkgPath = path.join(current, 'package.json');
		if (fs.existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { name?: unknown };
				if (isOwnPackageName(pkg.name)) return current;
			} catch {
				// Malformed package.json: keep walking
			}
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/**
 * The name the running copy was installed by, found from the script Node was
 * started with (the command's entry file or the backend's, both inside the
 * package).
 *
 * @param argv1 - The entry script (default: `process.argv[1]`)
 * @returns The running copy's package name, else the first name
 */
export function runningPackageName(argv1: string | undefined = process.argv[1]): string {
	if (!argv1) return FIRST_PACKAGE_NAME;
	let entry = argv1;
	try {
		entry = fs.realpathSync(argv1);
	} catch {
		// A path that cannot be resolved is walked as given
	}
	return packageNameAt(findOwnPackageRoot(path.dirname(entry)));
}

/**
 * Where npm answers the latest version of a package.
 *
 * @param name - Package name (default: the running copy's)
 * @returns The registry address for its `latest` tag
 */
export function registryLatestUrl(name: string = runningPackageName()): string {
	return `https://registry.npmjs.org/${name.replace('/', '%2f')}/latest`;
}

/**
 * The folder above `node_modules` for a package root that sits in one.
 *
 * `…/node_modules/crewly` and `…/node_modules/@for1/os` both answer `…`.
 *
 * @param packageRoot - The package root
 * @param p - Path flavour (tests pass `path.win32` or `path.posix`)
 * @returns The folder holding `node_modules`, or null when the root is not one of ours in a `node_modules`
 */
export function nodeModulesParent(packageRoot: string, p: path.PlatformPath = path): string | null {
	for (const name of PACKAGE_NAMES) {
		const parts = name.split('/');
		let dir = packageRoot;
		let matched = true;
		for (let i = parts.length - 1; i >= 0; i--) {
			if (p.basename(dir) !== parts[i]) {
				matched = false;
				break;
			}
			dir = p.dirname(dir);
		}
		if (matched && p.basename(dir) === 'node_modules') return p.dirname(dir);
	}
	return null;
}
