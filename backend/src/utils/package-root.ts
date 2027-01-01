import { brandText } from '../../../config/brand.js';
import path from 'path';
import { readFileSync, existsSync, realpathSync } from 'fs';
import { isOwnPackageName } from '../../../config/package-name.js';

/**
 * Finds the Crewly package root by walking up from the given directory,
 * looking for a package.json with `"name": "crewly"`.
 *
 * This works correctly in both development mode (where source lives at backend/src/)
 * and compiled/npm-installed mode (where code lives at dist/backend/backend/src/).
 * The naive `path.resolve(__dirname, '../..')` approach breaks in compiled mode
 * because the directory depth differs.
 *
 * @param startDir - Directory to start searching from (typically the caller's __dirname).
 * @returns The absolute path to the package root directory.
 * @throws Error if no matching package.json is found after reaching the filesystem root.
 */
export function findPackageRoot(startDir: string): string {
	let current = path.resolve(startDir);

	while (true) {
		const pkgPath = path.join(current, 'package.json');
		if (existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
				if (isOwnPackageName(pkg.name)) {
					return current;
				}
			} catch {
				// Malformed package.json — keep searching
			}
		}

		const parent = path.dirname(current);
		if (parent === current) {
			throw new Error(
				brandText('Could not find Crewly package root (no package.json with name "crewly" found in any parent directory)')
			);
		}
		current = parent;
	}
}

/** The root the running program named for itself at start (see {@link rememberPackageRoot}). */
let rememberedRoot: string | null = null;

/**
 * Called once by the program's entry file, which can name its own folder:
 * every other module then gets the same root from {@link runningPackageRoot}.
 *
 * @param startDir - The entry file's folder
 * @returns The root, or null when that folder is not inside a Crewly package
 */
export function rememberPackageRoot(startDir: string): string | null {
	try {
		rememberedRoot = findPackageRoot(startDir);
	} catch {
		rememberedRoot = null;
	}
	return rememberedRoot;
}

/**
 * The Crewly package root for a module that cannot name its own folder.
 *
 * A compiled Crewly module is an ES module and has no `__dirname`; reading it
 * throws `__dirname is not defined` (1.48.82: no own plugin could be offered).
 * This tries, in order: the root the entry file remembered, the folder of the running program (`process.argv[1]`,
 * which is inside the installed package for the backend and the CLI), then
 * the working directory.
 *
 * @returns The absolute path of the package root
 * @throws Error when neither place is inside a Crewly package
 *
 * @example
 * ```typescript
 * path.join(runningPackageRoot(), 'config/skills/agent/core');
 * ```
 */
export function runningPackageRoot(): string {
	if (rememberedRoot) return rememberedRoot;
	const starts: string[] = [];
	const program = process.argv[1];
	if (program) {
		try {
			starts.push(path.dirname(realpathSync(program)));
		} catch {
			starts.push(path.dirname(path.resolve(program)));
		}
	}
	starts.push(process.cwd());
	let last: unknown;
	for (const start of starts) {
		try {
			return findPackageRoot(start);
		} catch (error) {
			last = error;
		}
	}
	throw last instanceof Error ? last : new Error(brandText('Crewly package root not found'));
}
