import * as path from 'path';
import { SKILL_TEXT_GUARD_CONSTANTS } from '../../constants.js';

/**
 * Skill-text guard: keeps the shell from silently changing the text an agent
 * sends through a skill. Inside double quotes `$1,000` is sent as `,000`
 * (incident 2026-12-20: a Slack reply lost "$10" and "$14").
 *
 * The hook (`config/hooks/skill-text-guard/guard.mjs`) rides in the
 * control-plane `--settings` file for Claude Code. It blocks the call before
 * anything is sent and tells the agent to send the text on stdin.
 *
 * Coverage gaps (documented, not hidden): Codex, Gemini CLI and Antigravity
 * get no skill-text hook; `$NAME` and `${NAME}` are not judged.
 */

const C = SKILL_TEXT_GUARD_CONSTANTS;

/** Hook command and matcher for one session. */
export interface SkillTextGuard {
	hookCommand: string;
	matcher: string;
}

/**
 * Whether the guard is on for sessions launched by this backend.
 *
 * @param env - Environment to read (defaults to the backend's process.env)
 * @returns false only when `CREWLY_SKILL_TEXT_GUARD=0`
 */
export function isSkillTextGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[C.KILL_SWITCH_ENV] !== C.KILL_SWITCH_OFF_VALUE;
}

/**
 * Prepare the guard for a session.
 *
 * @param installRoot - Install root holding `config/hooks`
 * @param env - Environment holding the kill switch
 * @returns The hook description, or null when disabled
 */
export function prepareSkillTextGuard(installRoot: string, env: NodeJS.ProcessEnv = process.env): SkillTextGuard | null {
	if (!isSkillTextGuardEnabled(env)) return null;
	const script = path.join(installRoot, C.HOOK_SCRIPT);
	const q = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;
	return { hookCommand: `${q(process.execPath)} ${q(script)}`, matcher: C.CLAUDE_MATCHER };
}
