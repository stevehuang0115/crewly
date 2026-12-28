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
 * A fresh copy of the version 2 content workflow fixture: the same workflow
 * with a standard pack and a calibration step.
 *
 * @returns The parsed file
 */
export function contentWorkflowV2(): WorkflowDefinition {
  return parseYaml(readFileSync(path.join(__dirname, '__fixtures__', 'workflows-v2', 'content-with-standard', 'workflow.yaml'), 'utf8')) as WorkflowDefinition;
}

/**
 * The content of a complete standard pack for the version 2 content workflow.
 *
 * @returns Criteria, three good examples, and two anchors on either side of the bar (80)
 */
export function contentStandardPack(): { criteria: any[]; exemplars: any[]; anchors: any[]; source: { how: string } } {
  return {
    criteria: [
      { id: 'hook', name: 'Opening hook', weight: 40, full: 'The first line gives a reason to keep reading.', exemplars: ['ex-1', 'ex-2'] },
      { id: 'proof', name: 'Proof', weight: 60, full: 'Every claim has a number or a source.', exemplars: ['ex-3', 'an-low'] },
    ],
    exemplars: [
      { id: 'ex-1', title: 'Launch thread', ref: 'https://example.com/1', why: 'Opens with the result.' },
      { id: 'ex-2', title: 'Pricing post', ref: 'https://example.com/2', why: 'One idea, said once.' },
      { id: 'ex-3', title: 'Case study', ref: 'exemplars/case.md', why: 'Three numbers, all sourced.' },
    ],
    anchors: [
      { id: 'an-high', title: 'Strong post', ref: 'https://example.com/a', score: 88, why: 'Clear hook, sourced numbers.' },
      { id: 'an-low', title: 'Weak post', ref: 'https://example.com/b', score: 62, why: 'No hook; one unsourced claim.' },
    ],
    source: { how: 'Top posts of the niche, last 90 days.' },
  };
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
