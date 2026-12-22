/**
 * Permission levels: how much an agent may do without asking its owner.
 * Mirrors backend/src/services/agent/permission-level.ts.
 */

/** The levels an owner can pick. */
export type PermissionLevel = 'full' | 'ask-risky' | 'ask-all';

/** One level as the owner sees it. */
export interface PermissionLevelOption {
  value: PermissionLevel;
  label: string;
  hint: string;
}

/** The three levels, loosest first. */
export const PERMISSION_LEVEL_OPTIONS: PermissionLevelOption[] = [
  { value: 'full', label: 'Works on its own', hint: 'Never asks. Crewly still blocks credential files and destructive commands.' },
  { value: 'ask-risky', label: 'Asks before risky actions', hint: 'Asks before pushing code, publishing, deploying, system-wide installs, wide deletes and edits outside the project.' },
  { value: 'ask-all', label: 'Asks before every step', hint: 'Asks before every command and file change. Expect many questions.' },
];

/**
 * The label of a level.
 *
 * @param level - A level, or nothing
 * @returns Its label, or an empty string for an unknown value
 */
export function permissionLevelLabel(level: string | undefined): string {
  return PERMISSION_LEVEL_OPTIONS.find((o) => o.value === level)?.label ?? '';
}

/**
 * Whether a runtime can run at the asking levels. Only Claude Code can for now.
 *
 * @param runtimeType - The agent's runtime
 * @returns True for Claude Code
 */
export function runtimeSupportsAsking(runtimeType: string | undefined): boolean {
  return runtimeType === 'claude-code';
}
