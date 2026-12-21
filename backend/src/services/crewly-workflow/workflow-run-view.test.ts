import { buildWorkflowRunView, stepOfTitle } from './workflow-run-view.js';
import type { WorkflowRun } from './workflow-run.service.js';
import { contentTeam } from './workflow-test-fixtures.js';

const steps = [
  { id: 'plan', agent: 'planner', does: 'Split the topic card.' },
  { id: 'write', agent: 'writer', does: 'Write the draft.' },
  { id: 'judge', agent: 'judge', does: 'Score the draft.' },
];

const run: WorkflowRun = {
  runId: 'run-1',
  workflowId: 'content-production',
  workflowVersion: '1.0.0',
  teamId: 'team-content',
  requestId: 'req-1',
  decomposerSession: 'team-ella',
  startedAt: '2026-12-20T12:00:00.000Z',
  deadline: '2026-12-20T16:00:00.000Z',
  briefDelivered: true,
};

function item(id: string, title: string, status: string, target: string, extra: Record<string, unknown> = {}): any {
  return { id, title, status, target, requestId: 'req-1', type: 'delegate', owner: 'team_lead', createdAt: `2026-12-20T12:0${id.slice(-1)}:00.000Z`, retryCount: 0, maxRetries: 3, ...extra };
}

const request = (status: string): any => ({ id: 'req-1', title: 'Content production: topic', status, updatedAt: '2026-12-20T12:00:30.000Z' });

describe('stepOfTitle', () => {
  it('reads the step a title starts with, in any letter case', () => {
    expect(stepOfTitle('[write] Draft for X', ['plan', 'write'])).toBe('write');
    expect(stepOfTitle('  [WRITE] Draft', ['plan', 'write'])).toBe('write');
  });
  it('is null for no mark, a mark later in the title, and an unknown step', () => {
    expect(stepOfTitle('Draft for X', ['write'])).toBeNull();
    expect(stepOfTitle('Draft [write]', ['write'])).toBeNull();
    expect(stepOfTitle('[publish] Post it', ['write'])).toBeNull();
  });
});

describe('buildWorkflowRunView', () => {
  it('puts each task under its step, with the member name and a plain state', () => {
    const view = buildWorkflowRunView(
      run,
      steps,
      request('running'),
      [
        item('t2', '[judge] Score draft A', 'queued', 'team-lyra'),
        item('t1', '[write] Draft A', 'done_by_worker', 'team-luna', { startedAt: '2026-12-20T12:02:00.000Z', statusChangedAt: '2026-12-20T12:30:00.000Z' }),
        item('t3', 'Look up last month numbers', 'running', 'team-gone'),
      ],
      contentTeam(),
      ['judge'],
    );
    expect(view.state).toBe('running');
    expect(view.steps.map((s) => [s.id, s.state, s.tasks.map((t) => t.id)])).toEqual([
      ['plan', 'done', []],
      ['write', 'working', ['t1']],
      ['judge', 'working', ['t2']],
    ]);
    expect(view.steps[0].inferred).toBe(true);
    expect(view.steps[2].ownerGate).toBe(true);
    expect(view.steps[1].tasks[0]).toMatchObject({ member: 'Luna', session: 'team-luna', state: 'handed-in', status: 'done_by_worker', endedAt: '2026-12-20T12:30:00.000Z' });
    expect(view.otherTasks.map((t) => [t.id, t.member, t.session, t.state])).toEqual([['t3', undefined, 'team-gone', 'working']]);
    expect(view.lastActivityAt).toBe('2026-12-20T12:30:00.000Z');
  });

  it('calls a step done only when its tasks are, and stuck when one is blocked and none moves', () => {
    const view = buildWorkflowRunView(run, steps, request('running'), [
      item('t1', '[write] Draft A', 'verified', 'team-luna'),
      item('t2', '[write] Draft B', 'cancelled', 'team-dana', { cancelReason: 'Topic dropped' }),
      item('t3', '[judge] Score A', 'blocked', 'team-lyra', { blockedReason: 'Waiting on the rubric' }),
    ]);
    expect(view.steps.map((s) => [s.id, s.state])).toEqual([
      ['plan', 'done'],
      ['write', 'done'],
      ['judge', 'stuck'],
    ]);
    expect(view.steps[1].tasks[1]).toMatchObject({ state: 'dropped', reason: 'Topic dropped' });
    expect(view.steps[2].tasks[0]).toMatchObject({ state: 'stuck', reason: 'Waiting on the rubric' });
  });

  it('shows no step as started when nothing was delegated', () => {
    const view = buildWorkflowRunView(run, steps, request('open'), []);
    expect(view.steps.map((s) => s.state)).toEqual(['not-started', 'not-started', 'not-started']);
    expect(view.steps.some((s) => s.inferred)).toBe(false);
    expect(view.lastActivityAt).toBe('2026-12-20T12:00:30.000Z');
  });

  it.each([
    ['done', {}, 'done'],
    ['cancelled', {}, 'cancelled'],
    ['waiting_confirmation', {}, 'waiting-owner'],
    ['awaiting_followup', {}, 'waiting-owner'],
    ['blocked', {}, 'stuck'],
    ['running', { timeUpSentAt: '2026-12-20T16:01:00.000Z' }, 'time-up'],
    ['done', { timeUpSentAt: '2026-12-20T16:01:00.000Z' }, 'done'],
  ])('reads the run state from request %s', (status, extra, expected) => {
    expect(buildWorkflowRunView({ ...run, ...extra }, steps, request(status), []).state).toBe(expected);
  });

  it('says unknown when the request is gone', () => {
    const view = buildWorkflowRunView(run, steps, null, []);
    expect(view.state).toBe('unknown');
    expect(view.request).toBeNull();
  });
});
