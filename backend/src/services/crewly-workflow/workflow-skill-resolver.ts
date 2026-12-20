/**
 * Where a skill a workflow needs stands on this machine
 * (specs/2026-12-20-crewly-workflow-v1.md, "Skills: named, never contained").
 *
 * A workflow names its skills; it never contains them. Each skill has one
 * home, and this resolver looks in them in this order:
 *
 * 1. the team's own projects (`skills/`, `.claude/skills/`, `.crewly/skills/`)
 *    and `~/.crewly/skills/`: private skills, which stay where their owner
 *    keeps them and win over any other copy;
 * 2. skills shipped with Crewly and installed from the library, through the
 *    same discovery the agents' `find-skill` uses;
 * 3. skills assigned to the member by role or by hand;
 * 4. the Crewly library (not installed: it can be).
 *
 * @module services/crewly-workflow/workflow-skill-resolver
 */

import { existsSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import path from 'path';
import type { Team, TeamMember } from '../../types/index.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { findPackageRoot } from '../../utils/package-root.js';
import { parseSkillMd } from '../../utils/skill-md-parser.js';
import { getSkillDiscoveryService, SkillDiscoveryService } from '../skill-setup/skill-discovery.service.js';
import { compareVersions, type WorkflowFitDeps } from './workflow-fit.js';
import type { WorkflowSkillStatus } from './workflow.types.js';

/** Folders of a project that can hold skills. */
export const PROJECT_SKILL_DIRS = ['skills', path.join('.claude', 'skills'), path.join('.crewly', 'skills')] as const;
/** How deep `~/.crewly/skills` is searched for a skill folder. */
const HOME_SKILL_DEPTH = 2;
/** How deep the package's `config/skills` is searched (`agent/core/<id>`). */
const PACKAGE_SKILL_DEPTH = 3;

/** A skill as the library or the bundled set knows it. */
export interface KnownSkill {
  version?: string;
  /** Its files are on this machine. */
  installed: boolean;
  /** Shipped with Crewly (as opposed to installed from the library). */
  bundled: boolean;
  path?: string;
}

/** What the resolver reads from the machine; tests replace these. */
export interface SkillResolverDeps {
  /** Project folders of a team. */
  projectPathsOf(team: Team): Promise<string[]>;
  /** Skills assigned to a role. */
  roleSkills(role: string): Promise<string[]>;
  /** A bundled or installed skill, without the network. */
  local(id: string): Promise<KnownSkill | null>;
  /** A skill in the Crewly library; null when it is not listed or the library cannot be reached. */
  library(id: string): Promise<KnownSkill | null>;
  /** The Crewly home (default: this machine's). */
  home?: string;
}

function isSkillDir(dir: string): boolean {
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

async function findSkillDir(root: string, id: string, depth: number): Promise<string | null> {
  const direct = path.join(root, id);
  if (isSkillDir(direct)) return direct;
  if (depth <= 1) return null;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const found = await findSkillDir(path.join(root, entry.name), id, depth - 1);
    if (found) return found;
  }
  return null;
}

/**
 * Fit lookups for a machine.
 *
 * @param deps - Machine reads
 * @returns Fit lookups
 */
export function createSkillResolver(deps: SkillResolverDeps): WorkflowFitDeps {
  const home = deps.home ?? getCrewlyHomePath();
  const projects = new Map<string, Promise<string[]>>();
  const projectsOf = (team: Team): Promise<string[]> => {
    let list = projects.get(team.id);
    if (!list) {
      list = deps.projectPathsOf(team).catch(() => [] as string[]);
      projects.set(team.id, list);
    }
    return list;
  };

  return {
    async skillStatus(ref, member: TeamMember, team: Team): Promise<WorkflowSkillStatus> {
      const base = { id: ref.id, ...(ref.minVersion ? { minVersion: ref.minVersion } : {}) };
      const judged = (found: Omit<WorkflowSkillStatus, 'id' | 'minVersion' | 'state'>): WorkflowSkillStatus => {
        const newEnough = !ref.minVersion || (found.version !== undefined && compareVersions(found.version, ref.minVersion) >= 0);
        return { ...base, ...found, state: newEnough ? 'have' : 'outdated' };
      };
      const teamProjects = await projectsOf(team);

      for (const project of teamProjects) {
        for (const sub of PROJECT_SKILL_DIRS) {
          const dir = path.join(project, sub, ref.id);
          if (isSkillDir(dir)) return judged({ where: 'team-project', path: dir, version: await readSkillVersion(dir) });
        }
      }
      const inHome = await findSkillDir(path.join(home, 'skills'), ref.id, HOME_SKILL_DEPTH);
      if (inHome) return judged({ where: 'crewly-home', path: inHome, version: await readSkillVersion(inHome) });

      const local = await deps.local(ref.id).catch(() => null);
      if (local?.installed) return judged({ where: local.bundled ? 'crewly' : 'installed', ...(local.path ? { path: local.path } : {}), ...(local.version ? { version: local.version } : {}) });

      const assigned =
        (member.skillOverrides ?? []).includes(ref.id) ||
        (!(member.excludedRoleSkills ?? []).includes(ref.id) && (await deps.roleSkills(member.role).catch(() => [] as string[])).includes(ref.id));
      // Assigned by name with no folder found: there is no version to compare, so a version floor cannot be met.
      if (assigned) return judged({ where: 'assigned' });

      const listed = await deps.library(ref.id).catch(() => null);
      if (listed && (!ref.minVersion || (listed.version !== undefined && compareVersions(listed.version, ref.minVersion) >= 0))) {
        return { ...base, state: 'installable', where: 'library', ...(listed.version ? { version: listed.version } : {}) };
      }
      return {
        ...base,
        state: 'missing',
        privatePlaces: [...(teamProjects[0] ? [path.join(teamProjects[0], 'skills', ref.id)] : []), path.join(home, 'skills', ref.id)],
      };
    },
  };
}

/**
 * Fit lookups for this machine: the team's projects, the Crewly home, the
 * bundled and installed skills, role assignments and the Crewly library.
 *
 * @param projectPathsOf - The project folders of a team
 * @returns Fit lookups
 */
export function createMachineFitDeps(projectPathsOf: (team: Team) => Promise<string[]>): WorkflowFitDeps {
  const home = getCrewlyHomePath();
  // The compiled backend is an ES module (no `__dirname`), so use the starts the skill discovery uses.
  let packageRoot: string | null = null;
  for (const start of SkillDiscoveryService.packageSearchStarts()) {
    try {
      packageRoot = findPackageRoot(start);
      break;
    } catch {
      // Try the next start.
    }
  }
  const known = (skill: { version?: string; installed: boolean; source: string; skillDir?: string } | null): KnownSkill | null =>
    skill ? { installed: skill.installed, bundled: skill.source === 'bundled', ...(skill.version ? { version: skill.version } : {}), ...(skill.skillDir ? { path: skill.skillDir } : {}) } : null;

  return createSkillResolver({
    home,
    projectPathsOf,
    async roleSkills(role) {
      for (const file of [...(packageRoot ? [path.join(packageRoot, 'config', 'roles', role, 'role.json')] : []), path.join(home, 'roles', role, 'role.json')]) {
        try {
          const parsed = JSON.parse(await readFile(file, 'utf8')) as { assignedSkills?: unknown };
          if (Array.isArray(parsed.assignedSkills)) return parsed.assignedSkills.filter((s): s is string => typeof s === 'string');
        } catch {
          // Try the next place.
        }
      }
      return [];
    },
    local: async (id) => {
      const found = known(await getSkillDiscoveryService().resolveLocal(id).catch(() => null));
      if (found) return found;
      // Core skills are a folder with only `execute.sh`: the discovery, which reads manifests, does not list them.
      const bundled = packageRoot ? await findSkillDir(path.join(packageRoot, 'config', 'skills'), id, PACKAGE_SKILL_DEPTH) : null;
      if (bundled) return { installed: true, bundled: true, path: bundled, version: await readSkillVersion(bundled) };
      const installed = await findSkillDir(path.join(home, 'marketplace', 'skills'), id, 1);
      return installed ? { installed: true, bundled: false, path: installed, version: await readSkillVersion(installed) } : null;
    },
    library: async (id) => {
      const skill = await getSkillDiscoveryService().resolve(id);
      return skill && !skill.installed ? known(skill) : null;
    },
  });
}
