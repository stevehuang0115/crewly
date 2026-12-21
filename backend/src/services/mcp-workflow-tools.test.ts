import { McpWorkflowTools, WORKFLOW_TOOL_TIMING } from './mcp-workflow-tools.js';

type Route = (body: any) => { status?: number; body: unknown };

const MEMBERS = [
  { position: 'lead', role: 'team-leader', name: 'Lead', runtime: 'claude-code', runtimeLabel: 'Claude Code', canDelegate: true, systemPrompt: 'lead prompt' },
  { position: 'builder', role: 'developer', name: 'Builder', runtime: 'codex-cli', runtimeLabel: 'Codex', canDelegate: false, systemPrompt: 'builder prompt' },
];
const PLAN = {
  plan: { ok: true, teamName: 'Build and review (run)', members: MEMBERS, sessions: 2, maxSessions: 3, notes: ['Starts 2 agent sessions.'], problems: [] },
  readyTeams: [] as Array<{ teamId: string; teamName: string }>,
  inputs: [
    { id: 'change', label: 'What to build', required: true },
    { id: 'repo', label: 'Repository or folder', required: false },
  ],
};
const RUN = { runId: 'run-1', workflowId: 'build-and-review', teamId: 'team-new', teamName: 'Build and review (run)', decomposerName: 'Lead', deadline: '2026-12-21T04:00:00.000Z', briefDelivered: true };

function harness(routes: Record<string, Route>) {
  const calls: Array<{ key: string; body: any }> = [];
  const clock = { now: 0 };
  const tools = new McpWorkflowTools({
    fetch: async (apiPath, init) => {
      const key = `${init?.method ?? 'GET'} ${apiPath}`;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ key, body });
      const route = routes[key];
      if (!route) return new Response(JSON.stringify({ success: false, error: `no route ${key}` }), { status: 404 });
      const out = route(body);
      return new Response(JSON.stringify(out.body), { status: out.status ?? 200 });
    },
    sleep: async (ms) => {
      clock.now += ms;
    },
    now: () => clock.now,
    cwd: () => '/work/app',
  });
  return { tools, calls, clock };
}

const ok = (data: unknown, status = 200) => ({ status, body: { success: true, data } });

describe('McpWorkflowTools', () => {
  it('lists workflows', async () => {
    const { tools } = harness({ 'GET /api/workflows': () => ok([{ id: 'build-and-review', name: 'Build and review', description: 'd', valid: true, agents: [], stepCount: 3, source: 'builtin', tags: [] }]) });
    await expect(tools.listWorkflows()).resolves.toMatchObject({ ok: true, data: { workflows: [{ id: 'build-and-review', steps: 3, valid: true }] } });
  });

  it('first shows the plan and starts nothing', async () => {
    const { tools, calls } = harness({ 'POST /api/workflows/build-and-review/plan': () => ok({ ...PLAN, readyTeams: [{ teamId: 't1', teamName: 'Dev' }] }) });
    const out = await tools.runWorkflow({ workflow: 'build-and-review' });
    expect(out).toMatchObject({
      ok: true,
      data: {
        started: false,
        missingInputs: ['change'],
        teamsThatCanRunItNow: [{ teamId: 't1', teamName: 'Dev' }],
        teamCrewlyWouldMake: { teamName: 'Build and review (run)', members: [{ name: 'Lead', runsOn: 'Claude Code' }, { name: 'Builder', runsOn: 'Codex' }] },
      },
    });
    expect(calls.map((c) => c.key)).toEqual(['POST /api/workflows/build-and-review/plan']);
  });

  it('says why no team can be made, and still starts nothing on confirm', async () => {
    const blocked = { ...PLAN, plan: { ...PLAN.plan, ok: false, problems: ['No coding tool is signed in.'] } };
    const { tools, calls } = harness({ 'POST /api/workflows/build-and-review/plan': () => ok(blocked) });
    await expect(tools.runWorkflow({ workflow: 'build-and-review' })).resolves.toMatchObject({ ok: true, data: { teamCrewlyWouldMake: null, whyNoNewTeam: ['No coding tool is signed in.'] } });
    await expect(tools.runWorkflow({ workflow: 'build-and-review', confirm: true, inputs: { change: 'x' } })).resolves.toEqual({ ok: false, error: 'No coding tool is signed in.' });
    expect(calls.every((c) => c.key.endsWith('/plan'))).toBe(true);
  });

  it('refuses to make a team while a required input is missing', async () => {
    const { tools, calls } = harness({ 'POST /api/workflows/build-and-review/plan': () => ok(PLAN) });
    await expect(tools.runWorkflow({ workflow: 'build-and-review', confirm: true })).resolves.toEqual({ ok: false, error: 'Missing input: change (What to build)' });
    expect(calls).toHaveLength(1);
  });

  it('on confirm: adds the folder as a project, makes the team, starts it, waits for the lead, runs', async () => {
    let looks = 0;
    const { tools, calls } = harness({
      'POST /api/workflows/build-and-review/plan': () => ok(PLAN),
      'GET /api/projects': () => ok([{ id: 'p0', path: '/other' }]),
      'POST /api/projects': () => ok({ id: 'p1', path: '/work/app' }, 201),
      'POST /api/teams': () => ok({ id: 'team-new', name: 'Build and review (run)' }, 201),
      'POST /api/teams/team-new/start': () => ok({}),
      'GET /api/teams/team-new': () => ok({ id: 'team-new', name: 'x', members: [{ id: 'm1', name: 'Lead', canDelegate: true, agentStatus: (looks += 1) < 3 ? 'starting' : 'active' }] }),
      'POST /api/workflows/build-and-review/run': () => ok({ run: RUN }, 201),
    });
    const out = await tools.runWorkflow({ workflow: 'build-and-review', confirm: true, inputs: { change: 'Add a health check' } });
    expect(out).toMatchObject({ ok: true, data: { started: true, runId: 'run-1', teamId: 'team-new', lead: 'Lead', projectPath: '/work/app' } });
    expect(calls.map((c) => c.key)).toEqual([
      'POST /api/workflows/build-and-review/plan',
      'GET /api/projects',
      'POST /api/projects',
      'POST /api/teams',
      'POST /api/teams/team-new/start',
      'GET /api/teams/team-new',
      'GET /api/teams/team-new',
      'GET /api/teams/team-new',
      'POST /api/workflows/build-and-review/run',
    ]);
    expect(calls[2].body).toEqual({ path: '/work/app' });
    expect(calls[3].body).toMatchObject({
      name: 'Build and review (run)',
      hierarchical: true,
      madeForWorkflow: 'build-and-review',
      projectIds: ['p1'],
      members: [
        { name: 'Lead', role: 'team-leader', systemPrompt: 'lead prompt', runtimeType: 'claude-code', canDelegate: true },
        { name: 'Builder', role: 'developer', systemPrompt: 'builder prompt', runtimeType: 'codex-cli', canDelegate: false },
      ],
    });
    expect(calls[4].body).toEqual({ projectId: 'p1' });
    expect(calls[8].body).toEqual({ teamId: 'team-new', inputs: { change: 'Add a health check' } });
  });

  it('uses a project Crewly already knows for the folder', async () => {
    const { tools, calls } = harness({
      'POST /api/workflows/build-and-review/plan': () => ok(PLAN),
      'GET /api/projects': () => ok([{ id: 'p9', path: '/repo/' }]),
      'POST /api/teams': () => ok({ id: 'team-new', name: 'n' }, 201),
      'POST /api/teams/team-new/start': () => ok({}),
      'GET /api/teams/team-new': () => ok({ id: 'team-new', name: 'n', members: [{ id: 'm1', name: 'Lead', canDelegate: true, agentStatus: 'active' }] }),
      'POST /api/workflows/build-and-review/run': () => ok({ run: RUN }, 201),
    });
    await expect(tools.runWorkflow({ workflow: 'build-and-review', confirm: true, projectPath: '/repo', inputs: { change: 'x' } })).resolves.toMatchObject({ ok: true });
    expect(calls.some((c) => c.key === 'POST /api/projects')).toBe(false);
    expect(calls.find((c) => c.key === 'POST /api/teams')?.body.projectIds).toEqual(['p9']);
  });

  it('gives the team id back when the lead is not ready in time, without starting the run', async () => {
    const { tools, calls, clock } = harness({
      'POST /api/workflows/build-and-review/plan': () => ok(PLAN),
      'GET /api/projects': () => ok([{ id: 'p1', path: '/work/app' }]),
      'POST /api/teams': () => ok({ id: 'team-new', name: 'Build and review (run)' }, 201),
      'POST /api/teams/team-new/start': () => ok({}),
      'GET /api/teams/team-new': () => ok({ id: 'team-new', name: 'x', members: [{ id: 'm1', name: 'Lead', canDelegate: true, agentStatus: 'starting' }] }),
    });
    const out = await tools.runWorkflow({ workflow: 'build-and-review', confirm: true, inputs: { change: 'x' } });
    expect(out).toMatchObject({ ok: true, data: { started: false, teamId: 'team-new' } });
    expect(clock.now).toBeGreaterThanOrEqual(WORKFLOW_TOOL_TIMING.READY_TIMEOUT_MS);
    expect(calls.some((c) => c.key.endsWith('/run'))).toBe(false);
  });

  it('reports a team that could not be made or started', async () => {
    const base = { 'POST /api/workflows/build-and-review/plan': () => ok(PLAN), 'GET /api/projects': () => ok([{ id: 'p1', path: '/work/app' }]) };
    const a = harness({ ...base, 'POST /api/teams': () => ({ status: 409, body: { success: false, error: 'Team with name "x" already exists' } }) });
    await expect(a.tools.runWorkflow({ workflow: 'build-and-review', confirm: true, inputs: { change: 'x' } })).resolves.toEqual({ ok: false, error: 'Could not make the team: Team with name "x" already exists' });
    const b = harness({ ...base, 'POST /api/teams': () => ok({ id: 'team-new', name: 'T' }, 201), 'POST /api/teams/team-new/start': () => ({ status: 400, body: { success: false, error: 'No project specified.' } }) });
    const out = await b.tools.runWorkflow({ workflow: 'build-and-review', confirm: true, inputs: { change: 'x' } });
    expect(out).toMatchObject({ ok: false });
    expect((out as { error: string }).error).toContain('could not be started: No project specified.');
  });

  it('with teamId runs on that team, and passes on what the team lacks', async () => {
    const a = harness({ 'POST /api/workflows/build-and-review/run': () => ok({ run: { ...RUN, teamId: 't1' } }, 201) });
    await expect(a.tools.runWorkflow({ workflow: 'build-and-review', teamId: 't1', inputs: { change: 'x' } })).resolves.toMatchObject({ ok: true, data: { started: true, teamId: 't1' } });
    expect(a.calls).toHaveLength(1);
    const b = harness({
      'POST /api/workflows/build-and-review/run': () => ({ status: 409, body: { success: false, error: 'The team "Dev" is not ready for this workflow', data: { fit: { agents: [{ agentId: 'reviewer', gaps: ['no member with the role "qa"'] }] } } } }),
    });
    await expect(b.tools.runWorkflow({ workflow: 'build-and-review', teamId: 't1' })).resolves.toEqual({ ok: false, error: 'The team "Dev" is not ready for this workflow — reviewer: no member with the role "qa"' });
  });

  it('points to the list for an unknown workflow', async () => {
    const { tools } = harness({ 'POST /api/workflows/nope/plan': () => ({ status: 404, body: { success: false, error: 'There is no workflow "nope"' } }) });
    await expect(tools.runWorkflow({ workflow: 'nope' })).resolves.toEqual({ ok: false, error: 'There is no workflow "nope". List them with crewly_list_workflows.' });
    await expect(tools.runWorkflow({})).resolves.toMatchObject({ ok: false });
  });

  it('reads one run, or the latest runs', async () => {
    const { tools } = harness({
      'GET /api/workflows/runs': () => ok([{ runId: 'run-1', workflowId: 'build-and-review', teamName: 'T', startedAt: 's', closedAt: 'c', requestId: 'q' }]),
      'GET /api/workflows/runs/run-1': () => ok({ state: 'running', steps: [] }),
    });
    await expect(tools.getRun({})).resolves.toEqual({ ok: true, data: { runs: [{ runId: 'run-1', workflow: 'build-and-review', team: 'T', startedAt: 's', closedAt: 'c' }] } });
    await expect(tools.getRun({ runId: 'run-1' })).resolves.toEqual({ ok: true, data: { state: 'running', steps: [] } });
    await expect(tools.getRun({ runId: 'x' })).resolves.toMatchObject({ ok: false });
  });

  it('stops a run and says what happened to its team', async () => {
    const { tools } = harness({ 'POST /api/workflows/runs/run-1/stop': () => ok({ run: { runId: 'run-1', teamName: 'Build and review (run)' }, wasOpen: true, teamStopped: true }) });
    const out = await tools.stopRun({ runId: 'run-1' });
    expect(out).toMatchObject({ ok: true, data: { stopped: true, teamStopped: true } });
    expect((out as { data: { note: string } }).data.note).toContain('its agents are stopped');
    await expect(tools.stopRun({})).resolves.toEqual({ ok: false, error: 'runId is required' });
  });
});
