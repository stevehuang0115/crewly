import { checkWorkflowFit, compareVersions, type WorkflowFitDeps } from './workflow-fit.js';
import { contentTeam, contentWorkflow, member } from './workflow-test-fixtures.js';

const allSkills: WorkflowFitDeps = { skillStatus: async (ref) => ({ ...ref, state: 'have', where: 'crewly' }) };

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

  it('lists a skill that is nowhere, and says where a private skill goes', async () => {
    const deps: WorkflowFitDeps = {
      skillStatus: async (ref) => (ref.id === 'content-judge' ? { ...ref, state: 'missing', privatePlaces: ['/work/marketing/skills/content-judge', '/home/.crewly/skills/content-judge'] } : { ...ref, state: 'have' }),
    };
    const fit = await checkWorkflowFit(contentWorkflow(), contentTeam(), deps);
    expect(fit.ready).toBe(false);
    expect(fit.agents[2].status).toBe('needs');
    expect(fit.agents[2].gaps).toEqual([
      'skill "content-judge" was not found for any "content-strategist" member, on this machine or in the Crewly library. If it is your own skill, put its folder at /work/marketing/skills/content-judge or /home/.crewly/skills/content-judge',
    ]);
    expect(fit.agents[2].skills).toEqual([expect.objectContaining({ id: 'content-judge', state: 'missing' })]);
    expect(fit.agents[1].status).toBe('ready');
  });

  it('says a skill in the library can be installed, and still does not run without it', async () => {
    const deps: WorkflowFitDeps = { skillStatus: async (ref) => (ref.id === 'content-judge' ? { ...ref, state: 'installable', where: 'library', version: '1.2' } : { ...ref, state: 'have' }) };
    const fit = await checkWorkflowFit(contentWorkflow(), contentTeam(), deps);
    expect(fit.ready).toBe(false);
    expect(fit.agents[2].gaps).toEqual(['skill "content-judge" is not installed. It is in the Crewly library (version 1.2) and can be installed']);
    expect(fit.agents[2].skills[0]).toMatchObject({ state: 'installable', version: '1.2' });
  });

  it('refuses a copy older than the workflow asks for, and one that states no version', async () => {
    const wf = contentWorkflow();
    wf.agents[2].needs = { skills: [{ id: 'content-judge', minVersion: '1.1' }] };
    const old: WorkflowFitDeps = { skillStatus: async (ref) => (ref.minVersion ? { ...ref, state: 'outdated', version: '1.0' } : { ...ref, state: 'have' }) };
    expect((await checkWorkflowFit(wf, contentTeam(), old)).agents[2].gaps).toEqual(['skill "content-judge" is version 1.0; this workflow needs 1.1 or newer']);
    const unstated: WorkflowFitDeps = { skillStatus: async (ref) => (ref.minVersion ? { ...ref, state: 'outdated' } : { ...ref, state: 'have' }) };
    expect((await checkWorkflowFit(wf, contentTeam(), unstated)).agents[2].gaps).toEqual(['skill "content-judge" does not state its version; this workflow needs 1.1 or newer']);
  });

  it('passes the version floor to the lookup and shows the usable copy when one member has it', async () => {
    const wf = contentWorkflow();
    wf.agents[2].needs = { skills: [{ id: 'content-judge', minVersion: '1.1' }] };
    const seen: Array<string | undefined> = [];
    const deps: WorkflowFitDeps = {
      skillStatus: async (ref, m) => {
        if (ref.id === 'content-judge') seen.push(ref.minVersion);
        return ref.id === 'content-judge' && m.name !== 'Luna' ? { ...ref, state: 'missing' } : { ...ref, state: 'have', version: '1.1' };
      },
    };
    const fit = await checkWorkflowFit(wf, contentTeam(), deps);
    expect(seen).toEqual(['1.1', '1.1', '1.1']);
    expect(fit.agents[2].skills[0]).toMatchObject({ state: 'have', version: '1.1' });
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

  it('uses the copy a workflow comes with, without looking anywhere else', async () => {
    const asked: string[] = [];
    const deps: WorkflowFitDeps = {
      skillStatus: async (ref) => {
        asked.push(ref.id);
        return { ...ref, state: 'missing' };
      },
    };
    const wf = contentWorkflow();
    wf.agents[0].needs = {};
    const fit = await checkWorkflowFit(wf, contentTeam(), deps, [{ id: 'content-judge', path: '/wf/skills/content-judge', version: '1.1' }]);
    expect(asked).not.toContain('content-judge');
    expect(fit.agents[2].status).toBe('ready');
    expect(fit.agents[2].skills).toEqual([{ id: 'content-judge', state: 'have', where: 'workflow', path: '/wf/skills/content-judge', version: '1.1' }]);
  });

  it('refuses a bundled copy that is older than the workflow itself asks for', async () => {
    const wf = contentWorkflow();
    wf.agents[2].needs = { skills: [{ id: 'content-judge', minVersion: '2.0' }] };
    const fit = await checkWorkflowFit(wf, contentTeam(), allSkills, [{ id: 'content-judge', path: '/wf/skills/content-judge', version: '1.1' }]);
    expect(fit.agents[2].gaps).toEqual(['skill "content-judge" is version 1.1; this workflow needs 2.0 or newer']);
  });
});

describe('compareVersions', () => {
  it('compares dotted versions by number, not as text', () => {
    expect(compareVersions('1.1', '1.1')).toBe(0);
    expect(compareVersions('1.10', '1.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.3', '1.1')).toBeLessThan(0);
    expect(compareVersions('2', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.1', '1.1.0')).toBe(0);
  });
});
