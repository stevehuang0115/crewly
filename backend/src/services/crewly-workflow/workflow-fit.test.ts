import { checkWorkflowFit, type WorkflowFitDeps } from './workflow-fit.js';
import { contentTeam, contentWorkflow, member } from './workflow-test-fixtures.js';

const allSkills: WorkflowFitDeps = { hasSkill: async () => true };

describe('checkWorkflowFit', () => {
  it('is ready when every position has members and what they need', async () => {
    const fit = await checkWorkflowFit(contentWorkflow(), contentTeam(), allSkills);
    expect(fit.ready).toBe(true);
    expect(fit.agents.map((a) => [a.agentId, a.status, a.members.map((m) => m.name)])).toEqual([
      ['planner', 'ready', ['Ella']],
      ['writer', 'ready', ['Luna', 'Lyra', 'Dana']],
      ['judge', 'ready', ['Luna', 'Lyra', 'Dana']],
    ]);
  });

  it('says which role has no member', async () => {
    const team = contentTeam([member('Ella', 'team-leader', { canDelegate: true })]);
    const fit = await checkWorkflowFit(contentWorkflow(), team, allSkills);
    expect(fit.ready).toBe(false);
    expect(fit.agents[1]).toMatchObject({ status: 'no-member', gaps: ['no member with the role "content-strategist"'] });
  });

  it('lists a missing skill and never treats it as installed', async () => {
    const deps: WorkflowFitDeps = { hasSkill: async (skill) => skill !== 'content-judge' };
    const fit = await checkWorkflowFit(contentWorkflow(), contentTeam(), deps);
    expect(fit.ready).toBe(false);
    expect(fit.agents[2]).toMatchObject({ status: 'needs', gaps: ['skill "content-judge" is not installed for any "content-strategist" member'] });
    expect(fit.agents[1].status).toBe('ready');
  });

  it('counts how many members have a skill', async () => {
    const deps: WorkflowFitDeps = { hasSkill: async (skill, m) => skill !== 'content-judge' || m.name === 'Luna' };
    const fit = await checkWorkflowFit(contentWorkflow(), contentTeam(), deps);
    expect(fit.agents[2].gaps).toEqual(['skill "content-judge": 1 of the 2 members needed have it (Luna)']);
  });

  it('needs a lead who may delegate', async () => {
    const team = contentTeam([member('Ella', 'team-leader'), member('Luna', 'content-strategist'), member('Lyra', 'content-strategist'), member('Dana', 'content-strategist')]);
    const fit = await checkWorkflowFit(contentWorkflow(), team, allSkills);
    expect(fit.agents[0]).toMatchObject({ status: 'needs', gaps: ['no "team-leader" member is allowed to delegate'] });
    const led = await checkWorkflowFit(contentWorkflow(), { ...team, leaderIds: ['m-ella'] }, allSkills);
    expect(led.agents[0].status).toBe('ready');
  });

  it('needs one more member than reviewers when nobody judges their own work', async () => {
    const team = contentTeam([member('Ella', 'team-leader', { canDelegate: true }), member('Luna', 'content-strategist'), member('Lyra', 'content-strategist')]);
    const fit = await checkWorkflowFit(contentWorkflow(), team, allSkills);
    expect(fit.ready).toBe(false);
    expect(fit.agents[1].status).toBe('ready');
    expect(fit.agents[2].gaps[0]).toContain('2 reviewer(s) per item needs 3 such members, the team has 2');
  });

  it('notes a different model tier without blocking the run', async () => {
    const team = contentTeam([
      member('Ella', 'team-leader', { canDelegate: true }),
      member('Luna', 'content-strategist', { tier: 'weak' as never }),
      member('Lyra', 'content-strategist'),
      member('Dana', 'content-strategist'),
    ]);
    const fit = await checkWorkflowFit(contentWorkflow(), team, allSkills);
    expect(fit.ready).toBe(true);
    expect(fit.agents[2].notes).toEqual(['asks for the strong model tier; Luna is set to weak']);
  });

  it('checks a required runtime', async () => {
    const wf = contentWorkflow();
    wf.agents[1].needs = { runtime: 'codex-cli' };
    const fit = await checkWorkflowFit(wf, contentTeam(), allSkills);
    expect(fit.agents[1].gaps).toEqual(['needs 2 member(s) on the codex-cli runtime, 0 are']);
  });
});
