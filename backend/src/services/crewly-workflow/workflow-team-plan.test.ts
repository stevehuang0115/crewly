import { readFileSync } from 'fs';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import { planTeamForWorkflow, WORKFLOW_PLAN_MAX_SESSIONS, type PlanRuntime } from './workflow-team-plan.js';
import { BUILTIN_WORKFLOWS_DIR, contentWorkflow } from './workflow-test-fixtures.js';
import type { WorkflowDefinition } from './workflow.types.js';

const buildAndReview = (): WorkflowDefinition => parseYaml(readFileSync(path.join(BUILTIN_WORKFLOWS_DIR, 'build-and-review', 'workflow.yaml'), 'utf8')) as WorkflowDefinition;

const rt = (runtime: string, label: string, ready = true): PlanRuntime => ({ runtime, label, ready });
const CLAUDE = rt('claude-code', 'Claude Code');
const CODEX = rt('codex-cli', 'Codex');
const AGY = rt('antigravity-cli', 'Antigravity');

describe('planTeamForWorkflow', () => {
  it('with one tool signed in, every position runs on it and the owner is told the reviewer shares it', () => {
    const plan = planTeamForWorkflow(buildAndReview(), [CLAUDE, rt('codex-cli', 'Codex', false)]);
    expect(plan.ok).toBe(true);
    expect(plan.members.map((m) => [m.name, m.position, m.role, m.runtime, m.canDelegate])).toEqual([
      ['Lead', 'lead', 'team-leader', 'claude-code', true],
      ['Builder', 'builder', 'developer', 'claude-code', false],
      ['Reviewer', 'reviewer', 'qa', 'claude-code', false],
    ]);
    expect(plan.sessions).toBe(3);
    expect(plan.notes.join(' ')).toContain('same tool as an author');
    expect(plan.notes.join(' ')).toContain('Starts 3 agent sessions on Claude Code');
    expect(plan.members[0].systemPrompt).toContain('"lead" position of the workflow "Build and review"');
  });

  it('spreads positions over the signed-in tools and gives the reviewer a tool no author uses', () => {
    const three = planTeamForWorkflow(buildAndReview(), [AGY, CODEX, CLAUDE]);
    expect(three.members.map((m) => [m.position, m.runtime])).toEqual([
      ['lead', 'claude-code'],
      ['builder', 'codex-cli'],
      ['reviewer', 'antigravity-cli'],
    ]);
    expect(three.notes.join(' ')).not.toContain('same tool');

    const two = planTeamForWorkflow(buildAndReview(), [CLAUDE, CODEX]);
    // Both tools are taken by the lead and the builder: the reviewer shares one.
    expect(two.members.map((m) => m.runtime)).toEqual(['claude-code', 'codex-cli', 'claude-code']);
    expect(two.notes.join(' ')).toContain('same tool as an author');
  });

  it('a position that names a tool gets it; a tool that is not signed in is a problem', () => {
    const def = buildAndReview();
    def.agents[1].needs = { runtime: 'codex-cli' };
    expect(planTeamForWorkflow(def, [CLAUDE, CODEX]).members[1].runtime).toBe('codex-cli');
    const plan = planTeamForWorkflow(def, [CLAUDE, rt('codex-cli', 'Codex', false)]);
    expect(plan.ok).toBe(false);
    expect(plan.problems).toEqual(['The "builder" position needs Codex, which is not signed in on this machine.']);
  });

  it('refuses when nothing is signed in', () => {
    const plan = planTeamForWorkflow(buildAndReview(), [rt('claude-code', 'Claude Code', false)]);
    expect(plan.ok).toBe(false);
    expect(plan.members).toEqual([]);
    expect(plan.problems[0]).toContain('No coding tool is signed in');
  });

  it('refuses a workflow that needs more sessions than the cap, and names members of a multi-member position', () => {
    const def = contentWorkflow();
    const plan = planTeamForWorkflow(def, [CLAUDE]);
    expect(plan.sessions).toBe(5);
    expect(plan.maxSessions).toBe(WORKFLOW_PLAN_MAX_SESSIONS);
    expect(plan.ok).toBe(false);
    expect(plan.problems[0]).toContain('needs 5 agents at once');
    const raised = planTeamForWorkflow(def, [CLAUDE], { maxSessions: 5 });
    expect(raised.ok).toBe(true);
    expect(raised.members.map((m) => m.name)).toEqual(['Planner', 'Writer', 'Writer 2', 'Judge', 'Judge 2']);
  });

  it('picks a team name that is not taken', () => {
    expect(planTeamForWorkflow(buildAndReview(), [CLAUDE]).teamName).toBe('Build and review (run)');
    expect(planTeamForWorkflow(buildAndReview(), [CLAUDE], { takenNames: ['build and review (run)', 'Build and review (run 2)'] }).teamName).toBe('Build and review (run 3)');
  });
});
