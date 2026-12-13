import path from 'path';
import { existsSync, mkdirSync } from 'fs';
import { findPackageRoot } from './package-root.js';

/** Folder under CREWLY_HOME that holds the working directories of agents with no project. */
export const AGENT_WORKSPACE_DIR = 'workspace';

/**
 * Whether a directory is (inside) an installed copy of the Crewly package,
 * e.g. `…/node_modules/crewly` or a folder under it. A source checkout of
 * Crewly is not one: agents are meant to work there.
 *
 * @param dir - Directory to test
 * @returns True when the nearest Crewly package root above `dir` lives in a `node_modules` folder
 */
export function isInsideInstalledCrewly(dir: string): boolean {
	try {
		return findPackageRoot(dir).split(/[\\/]/).includes('node_modules');
	} catch {
		return false;
	}
}

/**
 * Pick the directory a team member's session runs in.
 *
 * The first candidate that is not Crewly's own install folder wins. With no
 * such candidate the member gets a folder of its own under CREWLY_HOME.
 *
 * The backend's cwd used to be the last resort, and for an installed Crewly
 * that is the package folder: a member whose team has no project then worked
 * and wrote its `.mcp.json` inside `node_modules/crewly`, which every update
 * replaces (Windows host 2026-12-13, Ollama test 2026-12-12). The folder is
 * per member because Claude Code keeps conversations per directory, and
 * members sharing one would resume each other's.
 *
 * @param sessionName - The member's session name (names its own folder)
 * @param candidates - Directories to try in order: the caller's, then the last one the member ran in
 * @param crewlyHome - CREWLY_HOME
 * @param serverCwd - The backend's own cwd (kept as the last resort when it is not an install folder)
 * @returns Absolute directory to start the member in
 */
export function resolveMemberCwd(
	sessionName: string,
	candidates: ReadonlyArray<string | undefined>,
	crewlyHome: string,
	serverCwd: string = process.cwd(),
): string {
	for (const dir of [...candidates, serverCwd]) {
		if (dir && !isInsideInstalledCrewly(dir)) return dir;
	}
	const own = path.join(crewlyHome, AGENT_WORKSPACE_DIR, sessionName.replace(/[^A-Za-z0-9._-]/g, '_'));
	if (!existsSync(own)) mkdirSync(own, { recursive: true });
	return own;
}
