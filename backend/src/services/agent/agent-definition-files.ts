/**
 * Removing the agent files Crewly wrote for members that no longer exist.
 *
 * Crewly writes a Claude Code agent definition per member at
 * `{projectPath}/.claude/agents/{sessionName}.md` and an init prompt per
 * member of other runtimes at `CREWLY_HOME/prompts/{sessionName}-init.md`.
 * Nothing removed them with the member, and every Claude session in a project
 * lists every agent file there. Both kinds are rewritten at each launch, so
 * removing one never loses anything a live agent needs.
 *
 * Only files Crewly wrote are touched: an agent file is deleted only when its
 * frontmatter carries {@link AGENT_DEFINITION_FILE_CONSTANTS.MARKER}.
 */
import { promises as fs } from 'fs';
import * as path from 'path';
import { AGENT_DEFINITION_FILE_CONSTANTS as C } from '../../constants.js';

/** Minimal logger this module needs */
export interface AgentFileLogger {
	info(message: string, context?: Record<string, unknown>): void;
	warn(message: string, context?: Record<string, unknown>): void;
}

/**
 * Whether an agent file's content is one Crewly wrote: a YAML frontmatter
 * block whose text contains the Crewly marker.
 *
 * @param content - File content
 * @returns True for a Crewly agent file
 */
export function isCrewlyAgentFile(content: string): boolean {
	if (!content.startsWith('---\n')) return false;
	const end = content.indexOf('\n---', 4);
	if (end < 0) return false;
	return content.slice(4, end).includes(C.MARKER);
}

/**
 * The agents folder of a project.
 *
 * @param projectPath - Project directory
 * @returns Absolute folder path
 */
function agentsDir(projectPath: string): string {
	return path.join(projectPath, ...C.AGENTS_DIR);
}

/**
 * Delete a file if it is a Crewly agent file.
 *
 * @param file - Path of the agent file
 * @returns True when deleted
 */
async function removeIfCrewly(file: string): Promise<boolean> {
	let content: string;
	try {
		content = await fs.readFile(file, 'utf8');
	} catch {
		return false;
	}
	if (!isCrewlyAgentFile(content)) return false;
	await fs.unlink(file);
	return true;
}

/**
 * Delete an init prompt file if present.
 *
 * @param file - Path of the init prompt
 * @returns True when deleted
 */
async function removeFile(file: string): Promise<boolean> {
	try {
		await fs.unlink(file);
		return true;
	} catch {
		return false;
	}
}

/**
 * Remove the agent files of one member that was just removed: its Claude
 * Code agent file in each of the given projects (only if Crewly wrote it)
 * and its init prompt.
 *
 * @param sessionName - The removed member's session name
 * @param projectPaths - Project directories its file may be in
 * @param crewlyHome - CREWLY_HOME
 * @returns The files removed
 */
export async function removeAgentFilesFor(sessionName: string, projectPaths: readonly string[], crewlyHome: string): Promise<string[]> {
	if (!sessionName || sessionName.includes('/') || sessionName.includes('\\')) return [];
	const removed: string[] = [];
	for (const projectPath of new Set(projectPaths)) {
		const file = path.join(agentsDir(projectPath), `${sessionName}.md`);
		if (await removeIfCrewly(file)) removed.push(file);
	}
	const prompt = path.join(crewlyHome, C.PROMPTS_DIR, `${sessionName}${C.INIT_PROMPT_SUFFIX}`);
	if (await removeFile(prompt)) removed.push(prompt);
	return removed;
}

/** Input of {@link sweepStaleAgentFiles} */
export interface SweepInput {
	/** Every project directory teams use */
	projectPaths: readonly string[];
	/** Session names that exist now (every team member, plus the orchestrator) */
	liveSessionNames: ReadonlySet<string>;
	/** CREWLY_HOME */
	crewlyHome: string;
	/** Now (ms), for tests */
	now?: number;
	/** Logger */
	logger?: AgentFileLogger;
}

/**
 * Whether a file is old enough for the sweep to touch.
 *
 * @param file - Path
 * @param now - Now (ms)
 * @returns True when older than the sweep's minimum age
 */
async function oldEnough(file: string, now: number): Promise<boolean> {
	try {
		const st = await fs.stat(file);
		return now - st.mtimeMs >= C.SWEEP_MIN_AGE_MS;
	} catch {
		return false;
	}
}

/**
 * List a folder, or nothing when it does not exist.
 *
 * @param dir - Folder
 * @returns File names
 */
async function list(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch {
		return [];
	}
}

/**
 * Remove agent files and init prompts of sessions that no longer exist.
 *
 * Does nothing when `liveSessionNames` is empty: an empty list means teams
 * are not loaded (or could not be read), never "remove everything". Files
 * younger than {@link AGENT_DEFINITION_FILE_CONSTANTS.SWEEP_MIN_AGE_MS} are
 * left alone so a session that is being created is never touched.
 *
 * @param input - Projects, live sessions, CREWLY_HOME
 * @returns The files removed
 */
export async function sweepStaleAgentFiles(input: SweepInput): Promise<string[]> {
	const { liveSessionNames, crewlyHome, logger } = input;
	const now = input.now ?? Date.now();
	if (liveSessionNames.size === 0) {
		logger?.warn('Agent file sweep skipped: no live sessions known');
		return [];
	}
	const removed: string[] = [];
	for (const projectPath of new Set(input.projectPaths)) {
		const dir = agentsDir(projectPath);
		for (const name of await list(dir)) {
			if (!name.endsWith('.md')) continue;
			const session = name.slice(0, -'.md'.length);
			if (liveSessionNames.has(session)) continue;
			const file = path.join(dir, name);
			if (!(await oldEnough(file, now))) continue;
			if (await removeIfCrewly(file).catch(() => false)) removed.push(file);
		}
	}
	const promptsDir = path.join(crewlyHome, C.PROMPTS_DIR);
	for (const name of await list(promptsDir)) {
		if (!name.endsWith(C.INIT_PROMPT_SUFFIX)) continue;
		const session = name.slice(0, -C.INIT_PROMPT_SUFFIX.length);
		if (liveSessionNames.has(session)) continue;
		const file = path.join(promptsDir, name);
		if (!(await oldEnough(file, now))) continue;
		if (await removeFile(file)) removed.push(file);
	}
	if (removed.length > 0) logger?.info('Removed agent files of sessions that no longer exist', { count: removed.length, files: removed });
	return removed;
}

/** What {@link cleanUpAgentFiles} needs to find project directories */
export interface ProjectSource {
	getProjects(): Promise<ReadonlyArray<{ path?: string }>>;
}

/**
 * After members were removed: remove their agent files in every known project
 * and their init prompts. Never throws; failures are logged.
 *
 * @param sessionNames - Session names of the removed members
 * @param projects - Source of project directories
 * @param crewlyHome - CREWLY_HOME
 * @param logger - Logger
 * @returns The files removed
 */
export async function cleanUpAgentFiles(
	sessionNames: ReadonlyArray<string | undefined>,
	projects: ProjectSource,
	crewlyHome: string,
	logger?: AgentFileLogger,
): Promise<string[]> {
	const removed: string[] = [];
	try {
		const paths = (await projects.getProjects()).map((p) => p.path).filter((p): p is string => !!p);
		for (const name of sessionNames) {
			if (name) removed.push(...(await removeAgentFilesFor(name, paths, crewlyHome)));
		}
		if (removed.length > 0) logger?.info('Removed agent files of removed members', { files: removed });
	} catch (error) {
		logger?.warn('Could not remove agent files of removed members', { error: error instanceof Error ? error.message : String(error) });
	}
	return removed;
}
