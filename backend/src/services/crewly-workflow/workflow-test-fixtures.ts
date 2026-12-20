/**
 * Fixtures shared by the Crewly Workflow tests.
 *
 * @module services/crewly-workflow/workflow-test-fixtures
 */

import { readFileSync } from 'fs';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import type { Team, TeamMember } from '../../types/index.js';
import type { WorkflowDefinition } from './workflow.types.js';

/** Absolute path of the built-in workflows folder. */
export const BUILTIN_WORKFLOWS_DIR = path.resolve(__dirname, '..', '..', '..', '..', 'config', 'workflows');

/** Absolute path of the workflows used only by tests. */
export const FIXTURE_WORKFLOWS_DIR = path.resolve(__dirname, '__fixtures__', 'workflows');

/**
 * A fresh copy of the content workflow fixture, as parsed YAML.
 *
 * @returns The parsed file
 */
export function contentWorkflow(): WorkflowDefinition {
  return parseYaml(readFileSync(path.join(FIXTURE_WORKFLOWS_DIR, 'content-production', 'workflow.yaml'), 'utf8')) as WorkflowDefinition;
}

/**
 * Builds a team member with the fields the fit check reads.
 *
 * @param name - Member name
 * @param role - Team role
 * @param extra - Other fields
 * @returns A member
 */
export function member(name: string, role: string, extra: Partial<TeamMember> = {}): TeamMember {
  return {
    id: `m-${name.toLowerCase()}`,
    name,
    sessionName: `team-${name.toLowerCase()}`,
    role,
    systemPrompt: '',
    agentStatus: 'active',
    workingStatus: 'idle',
    runtimeType: 'claude-code',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...extra,
  } as TeamMember;
}

/**
 * A content team: one lead who delegates and three content strategists.
 *
 * @param members - Members (default: Ella leads; Luna, Lyra, Dana write and judge)
 * @returns A team
 */
export function contentTeam(members?: TeamMember[]): Team {
  return {
    id: 'team-content',
    name: 'Marketing',
    members: members ?? [
      member('Ella', 'team-leader', { canDelegate: true }),
      member('Luna', 'content-strategist'),
      member('Lyra', 'content-strategist'),
      member('Dana', 'content-strategist'),
    ],
    projectIds: [],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  } as Team;
}
