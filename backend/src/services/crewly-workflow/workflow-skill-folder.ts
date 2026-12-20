/**
 * Reading one skill folder: is it a skill, and which version does it state.
 * Shared by the workflow loader (skills a workflow comes with) and the skill
 * resolver (skills on this machine).
 *
 * @module services/crewly-workflow/workflow-skill-folder
 */

import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import path from 'path';
import { parseSkillMd } from '../../utils/skill-md-parser.js';

/**
 * Whether a folder is a skill.
 *
 * @param dir - Folder
 * @returns True when it has `SKILL.md`, `execute.sh` or `skill.json`
 */
export function isSkillDir(dir: string): boolean {
  return existsSync(path.join(dir, 'SKILL.md')) || existsSync(path.join(dir, 'execute.sh')) || existsSync(path.join(dir, 'skill.json'));
}

/**
 * The version a skill folder states, in its `SKILL.md` front matter or `skill.json`.
 *
 * @param dir - Skill folder
 * @returns The version as text, or undefined when none is stated
 */
export async function readSkillVersion(dir: string): Promise<string | undefined> {
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined);
  try {
    const parsed = parseSkillMd(await readFile(path.join(dir, 'SKILL.md'), 'utf8'));
    const version = text((parsed.frontmatter as Record<string, unknown>).version);
    if (version) return version;
  } catch {
    // No SKILL.md, or no front matter: try skill.json.
  }
  try {
    return text((JSON.parse(await readFile(path.join(dir, 'skill.json'), 'utf8')) as { version?: unknown }).version);
  } catch {
    return undefined;
  }
}
