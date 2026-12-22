import type { CronTask } from '../../types/cron-task.types.js';
import { createWorkflowCronStarter, runStillGoing, WORKFLOW_CRON_SKIP } from './workflow-cron.js';
import { WorkflowRunError, type WorkflowRun } from './workflow-run.service.js';
import type { LoadedWorkflow } from './workflow.types.js';

const NOW = new Date('2026-12-22T09:00:00Z');

const task = (extra: Partial<CronTask> = {}): CronTask => ({
  id: 'cron-1',
  cronExpression: '0 9 * * *',
  timezone: 'UTC',
  targetAgent: '',
  targetTeamId: 'team-a',
  taskDescription: 'Start the workflow "content"',
  createdBy: 'user',
  createdAt: '2026-12-01T00:00:00Z',
  enabled: true,
  lastRunAt: null,
  nextRunAt: NOW.toISOString(),
  workflow: { id: 'content', inputs: { topic: 'x' } },
  ...extra,
});

const run = (extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  runId: 'run-old',
  workflowId: 'content',
  workflowVersion: '1',
  teamId: 'team-a',
  requestId: 'req-1',
  decomposerSession: 's',
  startedAt: '2026-12-22T08:00:00Z',
  deadline: '2026-12-22T10:00:00Z',
  briefDelivered: true,
  ...extra,
});

const loaded = { id: 'content', definition: { id: 'content' }, bundledSkills: [{ id: 'judge' }] } as unknown as LoadedWorkflow;

function setup(over: { runs?: WorkflowRun[]; workflow?: LoadedWorkflow | undefined; startError?: Error } = {}) {
  const start = jest.fn(async () => {
    if (over.startError) throw over.startError;
    return { run: run({ runId: 'run-new' }), brief: '', fit: { ready: true } as never };
  });
  const notify = jest.fn(async () => true);
  const starter = createWorkflowCronStarter({
    runs: { start, listRuns: async () => over.runs ?? [] },
    get: async () => ('workflow' in over ? over.workflow : loaded),
    notify,
    now: () => NOW,
  });
  return { starter, start, notify };
}

describe('runStillGoing', () => {
  it('is true only for a run that is not closed and whose time is not over', () => {
    expect(runStillGoing(run(), NOW)).toBe(true);
    expect(runStillGoing(run({ closedAt: '2026-12-22T08:30:00Z' }), NOW)).toBe(false);
    expect(runStillGoing(run({ deadline: '2026-12-22T08:59:00Z' }), NOW)).toBe(false);
  });
});

describe('createWorkflowCronStarter', () => {
  it('starts the workflow for the team of the schedule with its input values and bundled skills', async () => {
    const { starter, start, notify } = setup();
    expect(await starter(task())).toEqual({ started: true, runId: 'run-new' });
    expect(start).toHaveBeenCalledWith(loaded.definition, 'team-a', { topic: 'x' }, loaded.bundledSkills);
    expect(notify).not.toHaveBeenCalled();
  });

  it('passes the slot over, without a notice, while the same workflow is still going for the team', async () => {
    const { starter, start, notify } = setup({ runs: [run()] });
    expect(await starter(task())).toEqual({ started: false, reason: WORKFLOW_CRON_SKIP.STILL_RUNNING });
    expect(start).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('is not held back by a closed run, an overdue run, another workflow or another team', async () => {
    const { starter, start } = setup({
      runs: [
        run({ closedAt: '2026-12-22T08:30:00Z' }),
        run({ deadline: '2026-12-21T10:00:00Z' }),
        run({ workflowId: 'other' }),
        run({ teamId: 'team-b' }),
      ],
    });
    expect((await starter(task())).started).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('tells the owner when the machine has no such workflow or its file is not valid', async () => {
    const missing = setup({ workflow: undefined });
    expect(await missing.starter(task())).toEqual({ started: false, reason: WORKFLOW_CRON_SKIP.NOT_FOUND });
    expect(missing.notify).toHaveBeenCalledTimes(1);

    const invalid = setup({ workflow: { id: 'content' } as unknown as LoadedWorkflow });
    expect(await invalid.starter(task())).toEqual({ started: false, reason: WORKFLOW_CRON_SKIP.NOT_VALID });
    expect(invalid.notify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['team-not-found', WORKFLOW_CRON_SKIP.TEAM_NOT_FOUND],
    ['not-ready', WORKFLOW_CRON_SKIP.NOT_READY],
    ['bad-input', WORKFLOW_CRON_SKIP.BAD_INPUT],
  ] as const)('keeps the reason of a refused start (%s) and tells the owner why', async (code, reason) => {
    const { starter, notify } = setup({ startError: new WorkflowRunError(code, 'The team is not ready') });
    expect(await starter(task())).toEqual({ started: false, reason });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('The team is not ready') }));
  });

  it('reports any other failure as a failed start, and a failing notice does not throw', async () => {
    const { starter, notify } = setup({ startError: new Error('disk full') });
    notify.mockRejectedValueOnce(new Error('slack down'));
    expect(await starter(task())).toEqual({ started: false, reason: WORKFLOW_CRON_SKIP.FAILED });
  });
});
