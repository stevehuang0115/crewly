import { buildWorkflowRunView, followUpKindOf, stepOfItem, stepOfTitle } from './workflow-run-view.js';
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

describe('stepOfTitle with what Crewly puts in front of a check or a retry', () => {
  it('reads the mark after Verify:, Retry n/m: and both together', () => {
    expect(stepOfTitle('Verify: [write] Draft A', ['plan', 'write'])).toBe('write');
    expect(stepOfTitle('Retry 1/3: [write] Draft A', ['plan', 'write'])).toBe('write');
    expect(stepOfTitle('Retry 2/2 (different approach): [write] Draft A', ['plan', 'write'])).toBe('write');
    expect(stepOfTitle('Verify: Retry 1/3: [Write] Draft A', ['plan', 'write'])).toBe('write');
    expect(stepOfTitle('verify:   retry 12 / 30 :  [write] Draft A', ['plan', 'write'])).toBe('write');
  });
  it('still reads no step from a mark that is not at the start of the task\'s own title', () => {
    expect(stepOfTitle('Verify: Draft A [write]', ['write'])).toBeNull();
    expect(stepOfTitle('Verify: [publish] Post it', ['write'])).toBeNull();
    expect(stepOfTitle('Retry soon: [write] Draft', ['write'])).toBeNull();
  });
});

describe('stepOfItem', () => {
  const ids = ['plan', 'write', 'judge'];
  const byId = (...items: any[]) => new Map(items.map((i) => [i.id, i]));

  it('takes the step a task names outright before the one its title names', () => {
    expect(stepOfItem(item('t1', 'Draft A', 'queued', 'team-luna', { metadata: { workflowStep: 'Write' } }), ids)).toBe('write');
    expect(stepOfItem(item('t1', '[judge] Draft A', 'queued', 'team-luna', { metadata: { workflowStep: 'write' } }), ids)).toBe('write');
    // A step the workflow does not have is not one: the title still counts.
    expect(stepOfItem(item('t1', '[judge] Draft A', 'queued', 'team-luna', { metadata: { workflowStep: 'publish' } }), ids)).toBe('judge');
  });

  it('gives a check or a retry the step of the task it follows, by parent or by its id', () => {
    const root = item('t1', 'Draft A', 'rejected', 'team-luna', { metadata: { workflowStep: 'write' } });
    const verify = item('t1:verify:t1', 'Verify: Draft A', 'done', 'team-ella', { parentWorkItemId: 't1' });
    const retry = item('t1:retry:1', 'Retry 1/3: Draft A', 'running', 'team-luna');
    const retryCheck = item('t1:retry:1:verify:t1:retry:1', 'Verify: Retry 1/3: Draft A', 'queued', 'team-ella', { parentWorkItemId: 't1:retry:1' });
    const all = byId(root, verify, retry, retryCheck);
    expect([verify, retry, retryCheck].map((i) => stepOfItem(i, ids, all))).toEqual(['write', 'write', 'write']);
    expect([root, verify, retry, retryCheck].map((i) => followUpKindOf(i))).toEqual([undefined, 'verify', 'retry', 'verify']);
  });

  it('does not guess a step for a task of its own, a follow-up whose task is gone, or a loop', () => {
    const parent = item('t1', '[write] Draft A', 'running', 'team-luna');
    const child = item('t2', 'Look up numbers', 'running', 'team-dana', { parentWorkItemId: 't1' });
    expect(stepOfItem(child, ids, byId(parent, child))).toBeNull();
    expect(stepOfItem(item('gone:retry:1', 'Retry 1/3: Draft A', 'running', 'team-luna'), ids, byId())).toBeNull();
    const a = item('a:retry:1', 'Retry 1/3: Draft', 'running', 'team-luna', { parentWorkItemId: 'b:retry:1' });
    const b = item('b:retry:1', 'Retry 1/3: Draft', 'running', 'team-luna', { parentWorkItemId: 'a:retry:1' });
    expect(stepOfItem(a, ids, byId(a, b))).toBeNull();
  });
});

describe('buildWorkflowRunView', () => {
  it('lists a check and a retry under the step of the task they follow, and says what they are', () => {
    const view = buildWorkflowRunView(run, steps, request('running'), [
      item('t1', '[write] Draft A', 'rejected', 'team-luna'),
      item('t1:verify:t1', 'Verify: [write] Draft A', 'done', 'team-ella', { parentWorkItemId: 't1', createdAt: '2026-12-20T12:02:00.000Z' }),
      item('t1:retry:1', 'Retry 1/3: Draft A again', 'running', 'team-luna', { parentWorkItemId: 't1', createdAt: '2026-12-20T12:03:00.000Z' }),
    ]);
    expect(view.otherTasks).toEqual([]);
    expect(view.steps[1].tasks.map((t) => [t.id, t.follows ?? null, t.followsTaskId ?? null])).toEqual([
      ['t1', null, null],
      ['t1:verify:t1', 'verify', 't1'],
      ['t1:retry:1', 'retry', 't1'],
    ]);
    expect(view.steps[1].state).toBe('working');
  });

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
