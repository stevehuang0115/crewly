import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { checkWorkflowInputs, WorkflowRunError, WorkflowRunService, type WorkflowRunDeps, runScoreOf } from './workflow-run.service.js';
import { confirmedPartOf, readStandardContent, standardStateOf } from './workflow-standard.js';
import { contentStandardPack, contentTeam, contentWorkflow, contentWorkflowV2, member } from './workflow-test-fixtures.js';

describe('WorkflowRunService', () => {
  let home: string;
  let now: Date;
  let requests: Map<string, { id: string; status: string }>;
  let created: any[];
  let sent: Array<{ session: string; message: string }>;
  let deps: WorkflowRunDeps;
  let service: WorkflowRunService;
  const inputs = { topic: 'Why small teams ship faster', platform: 'x-short-post' };

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'crewly-workflow-runs-'));
    now = new Date('2026-12-20T12:00:00.000Z');
    requests = new Map();
    created = [];
    sent = [];
    deps = {
      getTeam: async (id) => (id === 'team-content' ? contentTeam() : undefined),
      createRequest: async (input) => {
        created.push(input);
        const request = { id: `req-${created.length}`, status: 'open' };
        requests.set(request.id, request);
        return request as never;
      },
      getRequest: async (id) => (requests.get(id) as never) ?? null,
      sendToAgent: async (session, message) => {
        sent.push({ session, message });
        return { success: true };
      },
      fit: { skillStatus: async (ref) => ({ ...ref, state: 'have' }) },
      homeDir: home,
      now: () => now,
    };
    service = new WorkflowRunService(deps);
  });
  afterEach(async () => {
    service.stopDeadlineWatch();
    await rm(home, { recursive: true, force: true });
  });

  it('creates one request for the decomposer and sends them the brief', async () => {
    const { run, brief } = await service.start(contentWorkflow(), 'team-content', inputs);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      title: 'Content production with a judge: Why small teams ship faster',
      assignee: 'team-ella',
      intentLevel: 'L1',
      tags: ['workflow', 'workflow:content-production'],
      sourceConversationItemId: `workflow-run:${run.runId}`,
    });
    expect(sent).toEqual([{ session: 'team-ella', message: brief }]);
    expect(brief).toContain('request `req-1`');
    expect(run).toMatchObject({
      workflowId: 'content-production',
      requestId: 'req-1',
      decomposerSession: 'team-ella',
      startedAt: '2026-12-20T12:00:00.000Z',
      deadline: '2026-12-20T16:00:00.000Z',
      briefDelivered: true,
    });
    expect(await service.listRuns()).toEqual([run]);
  });

  it('remembers the steps and shows the run with the tasks under its request', async () => {
    const tasks = [
      { id: 't1', title: '[write] Draft A', status: 'running', target: 'team-luna', requestId: 'req-1', createdAt: '2026-12-20T12:05:00.000Z' },
    ];
    service = new WorkflowRunService({ ...deps, listTasks: async (requestId) => tasks.filter((t) => t.requestId === requestId) as never });
    const { run, brief } = await service.start(contentWorkflow(), 'team-content', inputs);
    expect(brief).toContain('Begin every task you delegate with the id of its step in square brackets, for example `[write] …`');
    expect(run).toMatchObject({ workflowName: 'Content production with a judge', teamName: 'Marketing', ownerGates: ['judge'] });
    expect(run.steps?.map((s) => [s.id, s.agent])).toEqual([['plan', 'planner'], ['write', 'writer'], ['judge', 'judge']]);

    const view = await service.view(run.runId);
    expect(view?.state).toBe('running');
    expect(view?.steps.map((s) => [s.id, s.state, s.tasks.length])).toEqual([['plan', 'done', 0], ['write', 'working', 1], ['judge', 'not-started', 0]]);
    expect(view?.steps[1].tasks[0]).toMatchObject({ member: 'Luna', state: 'working' });
    expect(await service.view('no-such-run')).toBeNull();
  });

  it('shows an older run, which kept no steps, with the steps of the file as it is now', async () => {
    const { run } = await service.start(contentWorkflow(), 'team-content', inputs);
    const file = path.join(home, 'workflow-runs.json');
    const old: Partial<typeof run> = { ...run };
    delete old.steps;
    delete old.ownerGates;
    await writeFile(file, JSON.stringify({ runs: [old] }), 'utf8');
    expect((await service.view(run.runId))?.steps).toEqual([]);
    const view = await service.view(run.runId, contentWorkflow());
    expect(view?.steps.map((s) => s.id)).toEqual(['plan', 'write', 'judge']);
    expect(view?.steps[2].ownerGate).toBe(true);
  });

  it('does not start when the team does not fit, and says why', async () => {
    deps.fit = { skillStatus: async (ref) => ({ ...ref, state: ref.id === 'content-judge' ? 'missing' : 'have' }) };
    const failure = await service.start(contentWorkflow(), 'team-content', inputs).catch((e) => e);
    expect(failure).toBeInstanceOf(WorkflowRunError);
    expect(failure.code).toBe('not-ready');
    expect(failure.fit.agents[2].gaps[0]).toContain('content-judge');
    expect(created).toEqual([]);
    expect(sent).toEqual([]);
    expect(await service.listRuns()).toEqual([]);
  });

  it('does not start for an unknown team or a wrong input', async () => {
    await expect(service.start(contentWorkflow(), 'nope', inputs)).rejects.toMatchObject({ code: 'team-not-found' });
    await expect(service.start(contentWorkflow(), 'team-content', { topic: 'T' })).rejects.toMatchObject({ code: 'bad-input' });
    await expect(service.start(contentWorkflow(), 'team-content', { ...inputs, platform: 'tiktok' })).rejects.toMatchObject({ code: 'bad-input' });
    expect(created).toEqual([]);
  });

  it('records a run whose brief could not be delivered', async () => {
    deps.sendToAgent = async () => ({ success: false, error: 'agent is not running' });
    const { run } = await service.start(contentWorkflow(), 'team-content', inputs);
    expect(run.briefDelivered).toBe(false);
    expect(created).toHaveLength(1);
  });

  it('picks the member who may delegate as the decomposer', async () => {
    deps.getTeam = async () => contentTeam([
      member('Zed', 'team-leader'),
      member('Ella', 'team-leader', { canDelegate: true }),
      member('Luna', 'content-strategist'),
      member('Lyra', 'content-strategist'),
      member('Dana', 'content-strategist'),
    ]);
    const { run } = await service.start(contentWorkflow(), 'team-content', inputs);
    expect(run.decomposerSession).toBe('team-ella');
    expect(run.decomposerName).toBe('Ella');
  });

  it('tells the decomposer once when the time is up and the request is still open', async () => {
    await service.start(contentWorkflow(), 'team-content', inputs);
    sent.length = 0;

    now = new Date('2026-12-20T15:59:00.000Z');
    expect(await service.checkDeadlines()).toEqual({ examined: 1, told: 0, closed: 0 });
    expect(sent).toEqual([]);

    now = new Date('2026-12-20T16:00:30.000Z');
    expect(await service.checkDeadlines()).toEqual({ examined: 1, told: 1, closed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0].session).toBe('team-ella');
    expect(sent[0].message).toContain('Workflow run time is up');
    expect(sent[0].message).toContain('req-1');

    expect(await service.checkDeadlines()).toEqual({ examined: 0, told: 0, closed: 0 });
    expect(sent).toHaveLength(1);
    expect((await service.listRuns())[0].timeUpSentAt).toBe('2026-12-20T16:00:30.000Z');
  });

  it('says nothing about a run whose request is already closed', async () => {
    await service.start(contentWorkflow(), 'team-content', inputs);
    sent.length = 0;
    requests.get('req-1')!.status = 'done';
    now = new Date('2026-12-20T17:00:00.000Z');
    expect(await service.checkDeadlines()).toEqual({ examined: 1, told: 0, closed: 1 });
    expect(sent).toEqual([]);
    expect((await service.listRuns())[0].closedAt).toBe('2026-12-20T17:00:00.000Z');
  });

  it('tries again later when the time-up message could not be delivered', async () => {
    await service.start(contentWorkflow(), 'team-content', inputs);
    now = new Date('2026-12-20T16:01:00.000Z');
    deps.sendToAgent = async () => ({ success: false });
    expect(await service.checkDeadlines()).toEqual({ examined: 1, told: 0, closed: 0 });
    deps.sendToAgent = async () => ({ success: true });
    expect(await service.checkDeadlines()).toEqual({ examined: 1, told: 1, closed: 0 });
  });

  describe('stopping a run', () => {
    const tempTeam = () => ({ ...contentTeam(), madeForWorkflow: 'content-production' });

    it('cancels the request and stops a team that was made for the run', async () => {
      const cancelled: string[] = [];
      const stopped: string[] = [];
      service = new WorkflowRunService({
        ...deps,
        getTeam: async () => tempTeam(),
        cancelRequest: async (id) => {
          cancelled.push(id);
          requests.get(id)!.status = 'cancelled';
        },
        stopTeam: async (team) => void stopped.push(team.id),
      });
      const { run } = await service.start(contentWorkflow(), 'team-content', inputs);
      await expect(service.stop(run.runId)).resolves.toMatchObject({ wasOpen: true, teamStopped: true, run: { closedAt: now.toISOString() } });
      expect(cancelled).toEqual(['req-1']);
      expect(stopped).toEqual(['team-content']);
      expect((await service.listRuns())[0].closedAt).toBe(now.toISOString());
      // Stopping it again cancels nothing.
      await expect(service.stop(run.runId)).resolves.toMatchObject({ wasOpen: false });
      expect(cancelled).toEqual(['req-1']);
    });

    it('leaves a team the owner already had running', async () => {
      const stopped: string[] = [];
      service = new WorkflowRunService({ ...deps, cancelRequest: async () => undefined, stopTeam: async (team) => void stopped.push(team.id) });
      const { run } = await service.start(contentWorkflow(), 'team-content', inputs);
      await expect(service.stop(run.runId)).resolves.toMatchObject({ wasOpen: true, teamStopped: false });
      expect(stopped).toEqual([]);
    });

    it('keeps a made team up while another of its runs is open', async () => {
      const stopped: string[] = [];
      service = new WorkflowRunService({ ...deps, getTeam: async () => tempTeam(), cancelRequest: async () => undefined, stopTeam: async (team) => void stopped.push(team.id) });
      const first = await service.start(contentWorkflow(), 'team-content', inputs);
      const second = await service.start(contentWorkflow(), 'team-content', inputs);
      await expect(service.stop(first.run.runId)).resolves.toMatchObject({ teamStopped: false });
      await expect(service.stop(second.run.runId)).resolves.toMatchObject({ teamStopped: true });
      expect(stopped).toEqual(['team-content']);
    });

    it('stops a made team when its run is found finished', async () => {
      const stopped: string[] = [];
      service = new WorkflowRunService({ ...deps, getTeam: async () => tempTeam(), stopTeam: async (team) => void stopped.push(team.id) });
      await service.start(contentWorkflow(), 'team-content', inputs);
      await service.checkDeadlines();
      expect(stopped).toEqual([]);
      requests.get('req-1')!.status = 'done';
      await expect(service.checkDeadlines()).resolves.toMatchObject({ closed: 1 });
      expect(stopped).toEqual(['team-content']);
    });

    it('says so when there is no such run', async () => {
      await expect(service.stop('nope')).rejects.toMatchObject({ code: 'run-not-found' });
    });
  });
  describe('hand-offs of a run', () => {
    let tasks: any[];
    const task = (status: string, extra: Record<string, unknown> = {}): any => ({
      id: 't1', title: '[write] Draft A', status, target: 'team-luna', requestId: 'req-1', type: 'delegate', owner: 'team_lead', createdAt: '2026-12-20T12:01:00.000Z', retryCount: 0, maxRetries: 3, ...extra,
    });

    beforeEach(() => {
      tasks = [];
      deps.listTasks = async () => tasks;
      deps.getRequest = async (id) => (requests.has(id) ? ({ title: 'Content production', updatedAt: now.toISOString(), ...requests.get(id) } as never) : null);
    });

    it('shows the hand-offs with the run, and remembers one that the task no longer shows', async () => {
      const { run } = await service.start(contentWorkflow(), 'team-content', inputs);
      tasks = [task('rejected', { statusChangedAt: '2026-12-20T12:10:00.000Z', error: 'Too long' })];
      expect((await service.view(run.runId))?.events?.map((e) => e.kind)).toEqual(['brief', 'assigned', 'sent-back']);
      tasks = [task('done_by_worker', { statusChangedAt: '2026-12-20T12:20:00.000Z' })];
      const again = await service.view(run.runId);
      expect(again?.events?.map((e) => e.kind)).toEqual(['brief', 'assigned', 'sent-back', 'handed-in']);
      expect(again?.events?.[2]).toMatchObject({ text: 'Too long', step: 'write' });
    });

    it('keeps the hand-offs of an open run at every time check, with nobody looking', async () => {
      const { run } = await service.start(contentWorkflow(), 'team-content', inputs);
      tasks = [task('blocked', { statusChangedAt: '2026-12-20T12:10:00.000Z', blockedReason: 'No rubric' })];
      await service.checkDeadlines();
      tasks = [task('running', { startedAt: '2026-12-20T12:15:00.000Z', statusChangedAt: '2026-12-20T12:15:00.000Z' })];
      expect((await service.view(run.runId))?.events?.map((e) => e.kind)).toEqual(['brief', 'assigned', 'stuck', 'started']);
    });

    it('keeps what two agents of an open run write to each other, once, and nothing from outside the run', async () => {
      const { run } = await service.start(contentWorkflow(), 'team-content', inputs);
      const [a, b] = contentTeam().members!.map((m) => m.sessionName);
      expect(await service.noteMessage({ id: 'm1', from: a, to: b, text: '  Draft A is\n ready for scoring ' })).toBe(run.runId);
      await service.noteMessage({ id: 'm1', from: a, to: b, text: 'Draft A is ready for scoring' });
      expect(await service.noteMessage({ id: 'm2', from: a, to: 'someone-else', text: 'hi' })).toBeNull();
      expect(await service.noteMessage({ id: 'm3', from: a, to: a, text: 'hi' })).toBeNull();
      const kept = (await service.view(run.runId))?.events?.filter((e) => e.kind === 'message');
      expect(kept).toHaveLength(1);
      expect(kept?.[0]).toMatchObject({ id: 'message:m1', from: a, to: b, text: 'Draft A is ready for scoring', fromName: contentTeam().members![0].name });

      // A message carries the step its agents are working on, when their tasks single one out.
      const stepId = contentWorkflow().steps[1].id;
      deps.listTasks = async () => [{ id: 't1', title: `[${stepId}] Draft A`, status: 'running', target: b, requestId: run.requestId, createdAt: now.toISOString() } as never];
      await service.noteMessage({ id: 'm5', from: a, to: b, text: 'How far is draft A?' });
      expect((await service.view(run.runId))?.events?.find((e) => e.id === 'message:m5')?.step).toBe(stepId);

      requests.get(run.requestId)!.status = 'done';
      await service.checkDeadlines();
      expect(await service.noteMessage({ id: 'm4', from: a, to: b, text: 'after the run' })).toBeNull();
    });

    it('records the end of a run in the check that closes it, and its stop', async () => {
      const first = (await service.start(contentWorkflow(), 'team-content', inputs)).run;
      requests.get(first.requestId)!.status = 'done';
      await service.checkDeadlines();
      requests.delete(first.requestId);
      expect((await service.view(first.runId))?.events?.map((e) => e.kind)).toEqual(['brief', 'finished']);

      const second = (await service.start(contentWorkflow(), 'team-content', inputs)).run;
      deps.cancelRequest = async (id) => void (requests.get(id)!.status = 'cancelled');
      await service.stop(second.runId);
      requests.delete(second.requestId);
      expect((await service.view(second.runId))?.events?.map((e) => e.kind)).toEqual(['brief', 'stopped']);
    });
  });

  describe('the standard', () => {
    it('does not start a version 2 run without a confirmed pack, and creates nothing', async () => {
      deps.standard = async () => ({ state: 'draft', canRun: false, problems: ['The owner has not confirmed this standard pack yet.'] });
      const error = await service.start(contentWorkflowV2(), 'team-content', inputs).catch((e) => e);
      expect(error).toBeInstanceOf(WorkflowRunError);
      expect(error.code).toBe('standard-not-ready');
      expect(error.message).toBe('The team "Marketing" has no confirmed standard for this workflow yet. The owner has not confirmed this standard pack yet.');
      expect(error.standard.state).toBe('draft');
      expect(created).toEqual([]);
      expect(sent).toEqual([]);
    });

    it('does not start one either when nothing here can read packs', async () => {
      await expect(service.start(contentWorkflowV2(), 'team-content', inputs)).rejects.toMatchObject({ code: 'standard-not-ready' });
    });

    it('starts with a confirmed pack, puts it in the brief and keeps its version with the run', async () => {
      const def = contentWorkflowV2();
      const content = readStandardContent(def, contentStandardPack());
      const base = { schemaVersion: 1 as const, workflowId: def.id, teamId: 'team-content', version: 4, status: 'confirmed' as const, criteria: content.criteria, exemplars: content.exemplars, anchors: content.anchors, updatedAt: '2026-12-19T12:00:00.000Z' };
      const stored = { ...base, confirmed: { version: 4, by: 'owner', at: '2026-12-19T13:00:00.000Z', ...confirmedPartOf(base) } };
      deps.standard = async (d) => standardStateOf(d, stored, now, '/packs/team-content/content-with-standard');
      const { run, brief } = await service.start(def, 'team-content', inputs);
      expect(run.standardVersion).toBe(4);
      expect(brief).toContain('## The standard: what good is');
      expect(brief).toContain('version 4, confirmed by the owner on 2026-12-19');
      expect(brief).toContain('## Calibration: the verifier proves its scores first');
      expect(created[0].description).toContain('## The standard: what good is');
    });

    it('keeps a calibrated verifier\'s verdict with the run, scores the run, and passes the score on', async () => {
      const def = contentWorkflowV2();
      const content = readStandardContent(def, contentStandardPack());
      const base = { schemaVersion: 1 as const, workflowId: def.id, teamId: 'team-content', version: 4, status: 'confirmed' as const, criteria: content.criteria, exemplars: content.exemplars, anchors: content.anchors, updatedAt: '2026-12-19T12:00:00.000Z' };
      const stored = { ...base, confirmed: { version: 4, by: 'owner', at: '2026-12-19T13:00:00.000Z', ...confirmedPartOf(base) } };
      deps.standard = async (d) => standardStateOf(d, stored, now, '/packs/team-content/content-with-standard');
      const heard: Array<{ runId: string; score: number; by: string }> = [];
      deps.calibrated = async () => ['team-vera', 'team-otto'];
      deps.onVerdict = async ({ run, score, by }) => void heard.push({ runId: run.runId, score, by });
      const { run, brief } = await service.start(def, 'team-content', inputs);
      expect(brief).toContain('## Verdicts go through Crewly');
      expect(brief).toContain(`crewly workflow verdict ${run.runId} --score <score>`);

      await expect(service.recordVerdict(run.runId, def, { score: 84 }, 'team-nobody')).rejects.toMatchObject({ code: 'not-calibrated' });
      await expect(service.recordVerdict(run.runId, def, { score: 'high' }, 'team-vera')).rejects.toMatchObject({ code: 'bad-input', message: 'score must be a number' });
      await expect(service.recordVerdict(run.runId, def, { score: 1000 }, 'team-vera')).rejects.toMatchObject({ code: 'bad-input' });
      await expect(service.recordVerdict('no-such-run', def, { score: 84 }, 'team-vera')).rejects.toMatchObject({ code: 'run-not-found' });
      expect(heard).toEqual([]);

      expect((await service.recordVerdict(run.runId, def, { score: 84, item: ' video 1 ', note: 'Strong hook.' }, 'team-vera')).score).toBe(84);
      expect((await service.recordVerdict(run.runId, def, { score: 90, item: 'video 1' }, 'team-otto')).score).toBe(87);
      // A verifier's later verdict on the same piece replaces its earlier one in the score.
      const last = await service.recordVerdict(run.runId, def, { score: 80, item: 'video 1' }, 'team-vera');
      expect(last.score).toBe(85);
      expect(last.run.verdicts).toHaveLength(3);
      expect(last.run.verdicts?.[0]).toMatchObject({ by: 'team-vera', score: 84, item: 'video 1', note: 'Strong hook.' });
      expect((await service.listRuns())[0].verdicts).toHaveLength(3);
      expect(heard).toEqual([
        { runId: run.runId, score: 84, by: 'team-vera' },
        { runId: run.runId, score: 87, by: 'team-otto' },
        { runId: run.runId, score: 85, by: 'team-vera' },
      ]);
    });

    it('scores a run over its pieces, and hears anyone where the workflow keeps no pack', async () => {
      expect(runScoreOf(undefined)).toBeUndefined();
      expect(runScoreOf([{ by: 'a', score: 80, at: '', item: 'x' }, { by: 'b', score: 90, at: '', item: 'x' }, { by: 'a', score: 70, at: '', item: 'y' }])).toBe(77.5);
      const { run } = await service.start(contentWorkflow(), 'team-content', inputs);
      expect((await service.recordVerdict(run.runId, contentWorkflow(), { score: 88 }, 'team-anyone')).score).toBe(88);
    });

    it('asks nothing of a version 1 workflow', async () => {
      const { run, brief } = await service.start(contentWorkflow(), 'team-content', inputs);
      expect(run.standardVersion).toBeUndefined();
      expect(brief).not.toContain('## The standard');
    });

    it('asks the research agent for the pack', async () => {
      deps.standard = async () => ({ state: 'missing', canRun: false, problems: ['This team has no standard pack for this workflow yet.'] });
      const asked = await service.requestStandard(contentWorkflowV2(), 'team-content', '/packs/x');
      expect(asked).toEqual({ agentId: 'planner', memberName: 'Ella', sessionName: 'team-ella', delivered: true });
      expect(sent).toHaveLength(1);
      expect(sent[0].session).toBe('team-ella');
      expect(sent[0].message).toContain('# Find the standard for "Content production with a judge"');
      await expect(service.requestStandard(contentWorkflow(), 'team-content', '/packs/x')).rejects.toMatchObject({ code: 'bad-input' });
    });
  });
});

describe('checkWorkflowInputs', () => {
  it('trims values and leaves out empty optional ones', () => {
    const def = contentWorkflow();
    def.inputs![1].required = false;
    expect(checkWorkflowInputs(def, { topic: '  T  ', platform: '' })).toEqual({ topic: 'T' });
  });

  it('refuses an input the workflow does not have, and a value that is not text', () => {
    expect(() => checkWorkflowInputs(contentWorkflow(), { topic: 'T', platform: 'x-short-post', extra: '1' })).toThrow('"extra" is not an input');
    expect(() => checkWorkflowInputs(contentWorkflow(), { topic: 5, platform: 'x-short-post' })).toThrow('"topic" must be text');
  });
});
