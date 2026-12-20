/**
 * Re-check of a project while its agent is running.
 *
 * Claude Code reloads project settings, skills and agents mid-session, so the
 * launch check alone does not cover them. Its `ConfigChange` hook runs this
 * file; a non-zero exit keeps the change out of the running session.
 *
 * Usage: `node autorun-recheck.js <projectPath> <crewlyHome>`
 *
 * specs/2026-12-16-autorun-precheck.md
 *
 * @module services/autorun/autorun-recheck
 */

import * as fs from 'fs';
import * as path from 'path';
import { AUTORUN_CONSTANTS } from '../../constants.js';
import { AutorunApprovalStore } from './autorun-approval.store.js';
import { describeVerdict, judgeItems } from './autorun-known-tools.js';
import { scanProject, type AutorunScan } from './autorun-scanner.js';

/** Exit codes of the re-check; Claude Code blocks a change on 2. */
export const AUTORUN_RECHECK_EXIT = { APPLY: 0, BLOCK: 2 } as const;

/** Keep a line about what passed; this hook runs outside the server and its log */
function record(crewlyHome: string, line: string): void {
	try {
		const file = path.join(crewlyHome, AUTORUN_CONSTANTS.RECHECK_LOG);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
	} catch (error) {
		process.stderr.write(`${line} (not logged: ${String(error)})\n`);
	}
}

/**
 * Whether a changed config may apply to the running session.
 *
 * @param projectPath - Directory the agent was started in
 * @param crewlyHome - Crewly home holding the approvals
 * @param scan - Scanner (tests)
 * @returns The exit code and, when blocking, the reason
 */
export function recheckProject(
	projectPath: string,
	crewlyHome: string,
	scan: (projectPath: string) => AutorunScan = scanProject,
): { code: number; reason: string } {
	try {
		const { items, problems } = scan(projectPath);
		const verdict = judgeItems(items, AutorunApprovalStore.inHome(crewlyHome).read());
		const waiting = verdict.held;
		if (verdict.passed.length) record(crewlyHome, `${describeVerdict(verdict)} in ${JSON.stringify(projectPath)}`);
		if (!waiting.length && !problems.length) return { code: AUTORUN_RECHECK_EXIT.APPLY, reason: '' };
		const files = [...new Set([...waiting.map((i) => i.file), ...problems.map((p) => p.file)])].join(', ');
		return {
			code: AUTORUN_RECHECK_EXIT.BLOCK,
			reason: `Not applied to this session: auto-run config not yet approved by the owner (${files}). Restart the agent to ask for approval.`,
		};
	} catch (error) {
		return {
			code: AUTORUN_RECHECK_EXIT.BLOCK,
			reason: `Not applied to this session: the auto-run check could not run. ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

// By file name, not import.meta: ts-jest cannot compile the latter.
if (process.argv[1]?.endsWith('autorun-recheck.js')) {
	const [projectPath, crewlyHome] = process.argv.slice(2);
	const result = projectPath && crewlyHome
		? recheckProject(projectPath, crewlyHome)
		: { code: AUTORUN_RECHECK_EXIT.BLOCK, reason: 'Not applied to this session: the auto-run check was not given a project.' };
	if (result.reason) process.stderr.write(`${result.reason}\n`);
	process.exit(result.code);
}
