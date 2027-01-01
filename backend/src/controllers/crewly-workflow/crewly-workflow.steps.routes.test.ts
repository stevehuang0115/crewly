import express from 'express';
import request from 'supertest';
import { createCrewlyWorkflowRouter } from './crewly-workflow.routes.js';
import { validateWorkflow } from '../../services/crewly-workflow/workflow-validator.js';
import { WorkflowRunError } from '../../services/crewly-workflow/workflow-run.service.js';
import { contentWorkflow } from '../../services/crewly-workflow/workflow-test-fixtures.js';
import type { LoadedWorkflow, WorkflowSource } from '../../services/crewly-workflow/workflow.types.js';

describe('workflow step routes', () => {
  let runs: Record<string, jest.Mock>;
  let source: WorkflowSource;
  let owner: boolean;
  let app: express.Express;

  beforeEach(() => {
    source = 'local';
    owner = false;
    runs = {
      listRuns: jest.fn().mockResolvedValue([{ runId: 'r1', workflowId: 'content-production' }, { runId: 'gone', workflowId: 'deleted' }]),
      handIn: jest.fn().mockResolvedValue({ run: { runId: 'r1' }, accepted: true, message: 'The plan step passed. Open now: write.', checks: [], opened: ['write'] }),
      answerOwner: jest.fn().mockResolvedValue({ run: { runId: 'r1', closedAt: 'now' }, opened: [] }),
      reportStep: jest.fn().mockResolvedValue({ runId: 'r1', progress: { plan: { state: 'done', attempts: 1, sentBack: 0 } } }),
      finishRun: jest.fn().mockResolvedValue({ runId: 'r1', outcome: 'done', closedAt: 'now' }),
      openProgramRun: jest.fn().mockResolvedValue({ runId: 'r9', steps: [{ id: 'plan' }, { id: 'write' }] }),
    };
    app = express();
    app.use(express.json());
    app.use(
      '/api/workflows',
      createCrewlyWorkflowRouter({
        runs: runs as never,
        list: async () => [],
        get: async (id): Promise<LoadedWorkflow | undefined> => {
          const def = contentWorkflow();
          return id === def.id ? { id, source, file: '/w/workflow.yaml', definition: def, validation: validateWorkflow(def) } : undefined;
        },
        callerOf: (req) => (req.headers['x-session'] as string | undefined) || undefined,
        isOwner: () => owner,
        ownerOnly: (req, res, next) => (req.headers['x-owner'] ? next() : res.status(403).json({ success: false, error: 'owner only' })),
      }),
    );
  });

  it('hands a step in as the caller, and answers what came of it', async () => {
    const res = await request(app).post('/api/workflows/runs/r1/steps/plan/hand-in').set('x-session', 'team-ella').send({ outputs: { assignments: 'plan.md' }, by: 'someone-else' }).expect(200);
    expect(res.body.data).toEqual({ runId: 'r1', accepted: true, message: 'The plan step passed. Open now: write.', checks: [], opened: ['write'] });
    expect(runs.handIn).toHaveBeenCalledWith('r1', expect.objectContaining({ id: 'content-production' }), 'plan', expect.anything(), 'team-ella', { runChecks: true });
  });

  it('hands in as the owner when the owner calls, and does not run a plugin workflow\'s commands', async () => {
    owner = true;
    source = 'plugin';
    await request(app).post('/api/workflows/runs/r1/steps/plan/hand-in').send({}).expect(200);
    expect(runs.handIn).toHaveBeenCalledWith('r1', expect.anything(), 'plan', expect.anything(), 'owner', { runChecks: false });
  });

  it('answers 409 for a step that is not open, 404 for a run or workflow that is gone', async () => {
    runs.handIn.mockRejectedValue(new WorkflowRunError('step-refused', 'The write step is not open yet: the open step is plan'));
    const res = await request(app).post('/api/workflows/runs/r1/steps/write/hand-in').send({}).expect(409);
    expect(res.body).toEqual({ success: false, error: 'The write step is not open yet: the open step is plan', code: 'step-refused' });
    await request(app).post('/api/workflows/runs/nope/steps/plan/hand-in').send({}).expect(404);
    await request(app).post('/api/workflows/runs/gone/steps/plan/hand-in').send({}).expect(404);
  });

  it('takes the owner\'s answer only from the owner', async () => {
    await request(app).post('/api/workflows/runs/r1/owner-answer').send({ answer: 'yes' }).expect(403);
    await request(app).post('/api/workflows/runs/r1/owner-answer').set('x-owner', '1').send({ answer: 'maybe' }).expect(400);
    const res = await request(app).post('/api/workflows/runs/r1/owner-answer').set('x-owner', '1').send({ answer: 'no', note: 'stop here' }).expect(200);
    expect(res.body.data).toEqual({ runId: 'r1', opened: [], closed: true });
    expect(runs.answerOwner).toHaveBeenCalledWith('r1', expect.anything(), 'no', 'stop here');
  });

  it('opens, reports and finishes a run its own program walks', async () => {
    await request(app).post('/api/workflows/content-production/program-run').send({}).expect(400);
    const open = await request(app).post('/api/workflows/content-production/program-run').set('x-session', 'flopost').send({ teamId: 't1', title: 'Order 12' }).expect(201);
    expect(open.body.data).toEqual({ runId: 'r9', steps: ['plan', 'write'] });
    expect(runs.openProgramRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'content-production' }), 't1', expect.anything(), 'flopost');
    const report = await request(app).post('/api/workflows/runs/r1/steps/plan/report').send({ state: 'done', by: 'flopost' }).expect(200);
    expect(report.body.data).toEqual({ runId: 'r1', step: 'plan', progress: { state: 'done', attempts: 1, sentBack: 0 } });
    expect(runs.reportStep).toHaveBeenCalledWith('r1', 'plan', expect.anything(), 'flopost');
    runs.reportStep.mockRejectedValue(new WorkflowRunError('bad-input', 'state must be working, done, sent-back or stuck'));
    await request(app).post('/api/workflows/runs/r1/steps/plan/report').send({ state: 'x' }).expect(400);
    const end = await request(app).post('/api/workflows/runs/r1/finish').send({ outcome: 'done' }).expect(200);
    expect(end.body.data).toEqual({ runId: 'r1', outcome: 'done', closedAt: 'now' });
  });
});
