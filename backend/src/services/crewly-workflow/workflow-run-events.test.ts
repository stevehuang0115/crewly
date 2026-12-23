import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { deriveWorkflowRunEvents, sortRunEvents, stepOfMessage, WorkflowRunEventLog, WORKFLOW_RUN_EVENTS_DIR, WORKFLOW_RUN_EVENT_TEXT_MAX } from './workflow-run-events.js';
import type { WorkflowRun } from './workflow-run.service.js';

const run: WorkflowRun = {
  runId: 'run-1',
  workflowId: 'content-production',
  workflowVersion: '1.0.0',
  teamId: 'team-content',
  requestId: 'req-1',
  decomposerSession: 'team-ella',
  decomposerName: 'Ella',
  steps: [
    { id: 'write', agent: 'writer', does: 'Write the draft.' },
    { id: 'judge', agent: 'judge', does: 'Score the draft.' },
  ],
  startedAt: '2026-12-20T12:00:00.000Z',
  deadline: '2026-12-20T16:00:00.000Z',
  briefDelivered: true,
};
const team: any = { id: 'team-content', name: 'Content', members: [{ sessionName: 'team-ella', name: 'Ella' }, { sessionName: 'team-luna', name: 'Luna' }] };
const request = (status: string, updatedAt = '2026-12-20T12:00:30.000Z'): any => ({ id: 'req-1', title: 'Content production: small teams', status, updatedAt });
const item = (id: string, title: string, status: string, target: string | undefined, extra: Record<string, unknown> = {}): any => ({
  id, title, status, target, requestId: 'req-1', type: 'delegate', owner: 'team_lead', createdAt: '2026-12-20T12:01:00.000Z', retryCount: 0, maxRetries: 3, ...extra,
});
const brief = (e: any) => [e.kind, e.from, e.to ?? null, e.step ?? null];

describe('deriveWorkflowRunEvents', () => {
  it('starts with the owner handing the brief to the lead', () => {
    expect(deriveWorkflowRunEvents(run, request('open'), [], team)).toEqual([
      { id: 'brief', at: '2026-12-20T12:00:00.000Z', kind: 'brief', from: 'owner', to: 'team-ella', toName: 'Ella', text: 'Content production: small teams' },
    ]);
  });

  it('reads a task as given by the lead, started, and handed back with the agent\'s words', () => {
    const events = deriveWorkflowRunEvents(run, request('open'), [
      item('t1', '[write] Draft A', 'done_by_worker', 'team-luna', { startedAt: '2026-12-20T12:02:00.000Z', statusChangedAt: '2026-12-20T12:30:00.000Z', output: { summary: 'Draft A is in drafts/a.md' } }),
    ], team);
    expect(events.map(brief)).toEqual([
      ['brief', 'owner', 'team-ella', null],
      ['assigned', 'team-ella', 'team-luna', 'write'],
      ['started', 'team-luna', null, 'write'],
      ['handed-in', 'team-luna', 'team-ella', 'write'],
    ]);
    expect(events[1]).toMatchObject({ fromName: 'Ella', toName: 'Luna', text: '[write] Draft A', taskId: 't1' });
    expect(events[3]).toMatchObject({ id: 't1:done_by_worker:2026-12-20T12:30:00.000Z', text: 'Draft A is in drafts/a.md' });
  });

  it('puts the step on every event of a check and a retry, from the task they follow', () => {
    const events = deriveWorkflowRunEvents(run, request('open'), [
      item('t1', 'Draft A', 'rejected', 'team-luna', { metadata: { workflowStep: 'write' }, statusChangedAt: '2026-12-20T12:30:00.000Z', error: 'Too long' }),
      item('t1:verify:t1', 'Verify: Draft A', 'done', 'team-ella', { parentWorkItemId: 't1', createdAt: '2026-12-20T12:20:00.000Z', statusChangedAt: '2026-12-20T12:29:00.000Z' }),
      item('t1:retry:1', 'Retry 1/3: Draft A', 'running', 'team-luna', { parentWorkItemId: 't1', createdAt: '2026-12-20T12:31:00.000Z', startedAt: '2026-12-20T12:32:00.000Z' }),
    ], team);
    const ofTasks = events.filter((e) => e.taskId);
    expect(ofTasks.length).toBeGreaterThanOrEqual(6);
    expect(ofTasks.every((e) => e.step === 'write')).toBe(true);
  });

  it('reads each end state with who gave it to whom, and the reason when there is one', () => {
    const at = { statusChangedAt: '2026-12-20T13:00:00.000Z' };
    const events = deriveWorkflowRunEvents(run, request('open'), [
      item('a', '[write] A', 'verified', 'team-luna', at),
      item('b', '[write] B', 'rejected', 'team-luna', { ...at, error: 'Too long for X' }),
      item('c', '[judge] C', 'blocked', 'team-luna', { ...at, blockedReason: 'No rubric file' }),
      item('d', '[judge] D', 'cancelled', 'team-luna', { ...at, cancelReason: 'Run stopped' }),
      item('e', 'Look up numbers', 'done', 'team-luna', at),
      item('f', '[write] nobody', 'queued', undefined),
    ], team).filter((e) => e.at === at.statusChangedAt);
    expect(events.map((e) => [e.taskId, e.kind, e.from, e.to, e.text])).toEqual([
      ['e', 'done', 'team-luna', 'team-ella', 'Look up numbers'],
      ['b', 'sent-back', 'team-ella', 'team-luna', 'Too long for X'],
      ['c', 'stuck', 'team-luna', 'team-ella', 'No rubric file'],
      ['a', 'accepted', 'team-ella', 'team-luna', '[write] A'],
      ['d', 'dropped', 'team-ella', 'team-luna', 'Run stopped'],
    ]);
  });

  it('takes the holder of the parent task as the giver, and names no receiver when an agent works on its own task', () => {
    const events = deriveWorkflowRunEvents(run, request('open'), [
      item('p', '[write] Draft', 'running', 'team-luna'),
      item('k', '[judge] Score it', 'queued', 'team-lyra', { parentWorkItemId: 'p' }),
      item('s', '[write] Outline', 'queued', 'team-ella'),
    ], team);
    expect(events.find((e) => e.id === 'k:assigned')).toMatchObject({ from: 'team-luna', to: 'team-lyra' });
    expect(events.find((e) => e.id === 's:assigned')).not.toHaveProperty('to');
  });

  it('ends with what became of the run: waiting for the owner, finished, stopped, time up', () => {
    expect(deriveWorkflowRunEvents(run, request('waiting_confirmation', '2026-12-20T14:00:00.000Z'), [], team).pop()).toMatchObject({ kind: 'asked-owner', from: 'team-ella', to: 'owner', id: 'request:waiting_confirmation:2026-12-20T14:00:00.000Z' });
    expect(deriveWorkflowRunEvents(run, request('done', '2026-12-20T15:00:00.000Z'), [], team).pop()).toMatchObject({ kind: 'finished', from: 'team-ella', to: 'owner', id: 'request:done' });
    expect(deriveWorkflowRunEvents(run, request('cancelled'), [], team).pop()).toMatchObject({ kind: 'stopped', from: 'owner', to: 'team-ella' });
    expect(deriveWorkflowRunEvents({ ...run, timeUpSentAt: '2026-12-20T16:00:10.000Z' }, request('open'), [], team).pop()).toMatchObject({ kind: 'time-up', from: 'crewly', to: 'team-ella' });
    expect(deriveWorkflowRunEvents(run, null, [], team)).toHaveLength(1);
  });

  it('keeps text on one line and cuts it at the limit', () => {
    const [, given] = deriveWorkflowRunEvents(run, request('open'), [item('t1', `[write]\n  ${'x'.repeat(900)}`, 'queued', 'team-luna')], team);
    expect(given.text).toHaveLength(WORKFLOW_RUN_EVENT_TEXT_MAX);
    expect(given.text?.startsWith('[write] xxx')).toBe(true);
    expect(given.text?.endsWith('…')).toBe(true);
  });

  it('orders one instant so that a task is given before it is started', () => {
    const at = '2026-12-20T12:00:00.000Z';
    const mixed: any[] = [{ id: '2', at, kind: 'started', from: 'a' }, { id: '1', at, kind: 'assigned', from: 'l' }, { id: '0', at, kind: 'brief', from: 'owner' }];
    expect(sortRunEvents(mixed).map((e) => e.kind)).toEqual(['brief', 'assigned', 'started']);
  });
});

describe('stepOfMessage', () => {
  const dana = 'team-dana';
  it('is the one step the open tasks of both agents share', () => {
    const items = [item('t1', '[write] Draft A', 'running', 'team-luna'), item('t0', '[judge] Old score', 'verified', 'team-luna')];
    expect(stepOfMessage(run, items, 'team-ella', 'team-luna')).toBe('write');
    expect(stepOfMessage(run, items, 'team-luna', 'team-ella')).toBe('write');
  });
  it('falls back to the one step of whoever is not the lead, and names none when the tasks do not single one out', () => {
    const items = [item('t1', '[write] Draft A', 'running', 'team-luna'), item('t2', '[judge] Score A', 'running', 'team-ella'), item('t3', '[judge] Score B', 'queued', dana)];
    expect(stepOfMessage(run, items, 'team-ella', 'team-luna')).toBe('write');
    expect(stepOfMessage(run, items, 'team-luna', dana)).toBeUndefined();
    expect(stepOfMessage(run, [], 'team-ella', 'team-luna')).toBeUndefined();
    expect(stepOfMessage({ ...run, steps: undefined }, items, 'team-ella', 'team-luna')).toBeUndefined();
  });
});

describe('WorkflowRunEventLog', () => {
  let home: string;
  let log: WorkflowRunEventLog;
  const e = (id: string, at: string, kind = 'assigned'): any => ({ id, at, kind, from: 'team-ella', to: 'team-luna' });

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'crewly-run-events-'));
    log = new WorkflowRunEventLog(home);
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('keeps a hand-off that the present state no longer shows, and writes each one once', async () => {
    await log.record('run-1', [e('brief', '2026-12-20T12:00:00.000Z', 'brief'), e('t1:rejected:1', '2026-12-20T12:10:00.000Z', 'sent-back')]);
    // Later the task was handed in again: the send-back is gone from the present state.
    const all = await log.record('run-1', [e('brief', '2026-12-20T12:00:00.000Z', 'brief'), e('t1:done_by_worker:2', '2026-12-20T12:20:00.000Z', 'handed-in')]);
    expect(all.map((x) => x.id)).toEqual(['brief', 't1:rejected:1', 't1:done_by_worker:2']);
    const lines = (await readFile(path.join(home, WORKFLOW_RUN_EVENTS_DIR, 'run-1.jsonl'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(await log.read('run-1')).toHaveLength(3);
  });

  it('returns a hand-off kept without its step with the step a later look reads for it', async () => {
    const log = new WorkflowRunEventLog(home);
    const before = deriveWorkflowRunEvents(run, request('open'), [item('t1:verify:t1', 'Verify: Draft A', 'queued', 'team-ella')], team);
    expect((await log.record('run-1', before)).find((e) => e.taskId)?.step).toBeUndefined();
    const after = deriveWorkflowRunEvents(run, request('open'), [item('t1:verify:t1', 'Verify: [write] Draft A', 'queued', 'team-ella')], team);
    const all = await log.record('run-1', after);
    expect(all.filter((e) => e.taskId).map((e) => e.step)).toEqual(['write']);
  });

  it('skips a broken line and reads nothing for a run it never saw', async () => {
    await log.record('run-1', [e('a', '2026-12-20T12:00:00.000Z')]);
    const file = path.join(home, WORKFLOW_RUN_EVENTS_DIR, 'run-1.jsonl');
    await writeFile(file, `${await readFile(file, 'utf8')}{"id":"cut\n{"nope":1}\n`, 'utf8');
    expect((await log.read('run-1')).map((x) => x.id)).toEqual(['a']);
    expect(await log.read('other')).toEqual([]);
  });

  it('never makes a file from a run id that is not one, and still returns what it saw', async () => {
    const seen = [e('a', '2026-12-20T12:00:00.000Z')];
    expect(await log.record('../../etc/x', seen)).toEqual(seen);
    expect(await log.read('../../etc/x')).toEqual([]);
  });

  it('removes the files of runs that are no longer remembered', async () => {
    await log.record('run-1', [e('a', '2026-12-20T12:00:00.000Z')]);
    await log.record('run-2', [e('a', '2026-12-20T12:00:00.000Z')]);
    expect(await log.prune(new Set(['run-2']))).toBe(1);
    expect(await log.read('run-1')).toEqual([]);
    expect(await log.read('run-2')).toHaveLength(1);
    expect(await new WorkflowRunEventLog(path.join(home, 'none')).prune(new Set())).toBe(0);
  });
});
