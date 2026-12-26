import path from 'path';
import { readFileSync, existsSync, realpathSync } from 'fs';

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
				if (pkg.name === 'crewly') {
					return current;
				}
			} catch {
				// Malformed package.json — keep searching
			}
		}

		const parent = path.dirname(current);
		if (parent === current) {
			throw new Error(
				'Could not find Crewly package root (no package.json with name "crewly" found in any parent directory)'
			);
		}
		current = parent;
	}
}

/**
 * The package root of the running Crewly, safe to call from any module.
 *
 * The compiled backend is ESM, where `__dirname` does not exist (a bare
 * reference throws ReferenceError); ts-jest runs the same code as CommonJS and
 * cannot compile `import.meta`. So the search starts from what exists in both:
 * `__dirname` if defined, the real path of the entry script (always inside the
 * package, also through a global `bin` symlink), then the working directory.
 *
 * @returns Absolute path of the package root
 * @throws Error when none of the starting points is inside a Crewly package
 */
export function findRunningPackageRoot(): string {
	const starts: string[] = [];
	if (typeof __dirname !== 'undefined') starts.push(__dirname);
	const entry = process.argv[1];
	if (entry) {
		try {
			starts.push(path.dirname(realpathSync(entry)));
		} catch {
			starts.push(path.dirname(path.resolve(entry)));
		}
	}
	starts.push(process.cwd());

	let failure: unknown;
	for (const start of starts) {
		try {
			return findPackageRoot(start);
		} catch (error) {
			failure = error;
		}
	}
	throw failure;
}
