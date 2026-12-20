import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { checkWorkflowInputs, WorkflowRunError, WorkflowRunService, type WorkflowRunDeps } from './workflow-run.service.js';
import { contentTeam, contentWorkflow, member } from './workflow-test-fixtures.js';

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
