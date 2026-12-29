import express from 'express';
import request from 'supertest';
import { createCrewlyWorkflowRouter } from './crewly-workflow.routes.js';
import { validateWorkflow } from '../../services/crewly-workflow/workflow-validator.js';
import { WorkflowRunError } from '../../services/crewly-workflow/workflow-run.service.js';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { WorkflowStandardStore } from '../../services/crewly-workflow/workflow-standard.store.js';
import { contentStandardPack, contentWorkflow, contentWorkflowV2 } from '../../services/crewly-workflow/workflow-test-fixtures.js';
import type { LoadedWorkflow } from '../../services/crewly-workflow/workflow.types.js';

function loaded(): LoadedWorkflow[] {
  const def = contentWorkflow();
  const broken = { ...contentWorkflow(), id: 'broken' } as any;
  delete broken.stop;
  return [
    { id: 'broken', source: 'local', file: '/home/workflows/broken/workflow.yaml', validation: validateWorkflow(broken) },
    { id: def.id, source: 'builtin', file: '/pkg/config/workflows/content-production/workflow.yaml', definition: def, validation: validateWorkflow(def), readme: '# Readme' },
  ];
}

describe('workflow routes', () => {
  const fit = { workflowId: 'content-production', teamId: 't1', teamName: 'Marketing', ready: true, agents: [] };
  let runs: { listRuns: jest.Mock; fit: jest.Mock; start: jest.Mock; view: jest.Mock; stop: jest.Mock; recordVerdict?: jest.Mock };
  let app: express.Express;

  beforeEach(() => {
    runs = {
      listRuns: jest.fn().mockResolvedValue([
        { runId: 'r1', workflowId: 'content-production' },
        { runId: 'r2', workflowId: 'build-and-review', steps: [{ id: 'build', agent: 'builder', does: 'Build it.' }] },
      ]),
      view: jest.fn().mockImplementation(async (runId: string) => ({ run: { runId }, state: 'running', steps: [], otherTasks: [] })),
      fit: jest.fn().mockResolvedValue(fit),
      start: jest.fn().mockResolvedValue({ run: { runId: 'r1', requestId: 'req-1' }, brief: 'brief', fit }),
      stop: jest.fn().mockResolvedValue({ run: { runId: 'r1', teamName: 'Marketing' }, wasOpen: true, teamStopped: false }),
    };
    app = express();
    app.use(express.json());
    app.use(
      '/api/workflows',
      createCrewlyWorkflowRouter({
        runs: runs as never,
        list: async () => loaded(),
        get: async (id) => loaded().find((w) => w.id === id),
        teams: async () => [{ id: 't1', name: 'Marketing' }, { id: 't2', name: 'Old', archived: true }, { id: 't3', name: 'Ops' }] as never,
        runtimes: async () => [{ runtime: 'claude-code', label: 'Claude Code', ready: true }],
      }),
    );
  });

  it('lists workflows, the broken one included', async () => {
    const res = await request(app).get('/api/workflows').expect(200);
    expect(res.body.data.map((w: any) => [w.id, w.valid, w.source, w.stepCount])).toEqual([
      ['broken', false, 'local', 0],
      ['content-production', true, 'builtin', 3],
    ]);
    expect(res.body.data[1].agents).toEqual([
      { id: 'planner', role: 'team-leader', count: 1 },
      { id: 'writer', role: 'content-strategist', count: 2 },
      { id: 'judge', role: 'content-strategist', count: 2 },
    ]);
  });

  it('shows one workflow with its report and its rules', async () => {
    const res = await request(app).get('/api/workflows/content-production').expect(200);
    expect(res.body.data.validation.examined).toEqual({ agents: 3, steps: 3, tiers: 3, skills: 2, humanGates: 1 });
    expect(res.body.data.definition.decomposer).toBe('planner');
    expect(res.body.data.rules.find((r: any) => r.id === 'tier:keep-revising')).toEqual({
      id: 'tier:keep-revising',
      text: 'Below 80: goes back to the writer, up to 3 times.',
      keptBy: 'agents',
    });
    expect(res.body.data.readme).toBe('# Readme');
    await request(app).get('/api/workflows/nope').expect(404);
  });

  it('shows a broken workflow with its errors and no rules', async () => {
    const res = await request(app).get('/api/workflows/broken').expect(200);
    expect(res.body.data).toMatchObject({ valid: false, definition: null, rules: [] });
    expect(res.body.data.validation.errors.map((e: any) => e.field)).toContain('stop');
  });

  it('says what a team can start: valid workflows, whether the team is ready, the values to fill in, and its latest runs', async () => {
    runs.listRuns.mockResolvedValue([
      { runId: 'r1', workflowId: 'content-production', teamId: 't1' },
      { runId: 'r2', workflowId: 'content-production', teamId: 't3' },
    ]);
    const res = await request(app).get('/api/workflows/teams/t1').expect(200);
    expect(res.body.data.teamId).toBe('t1');
    expect(res.body.data.workflows.map((w: any) => [w.id, w.ready, w.steps.length])).toEqual([['content-production', true, 3]]);
    expect(res.body.data.workflows[0].inputs.map((i: any) => i.id)).toEqual(contentWorkflow().inputs!.map((i) => i.id));
    expect(res.body.data.runs.map((r: any) => r.runId)).toEqual(['r1']);
    expect(runs.fit).toHaveBeenCalledWith(expect.objectContaining({ id: 'content-production' }), 't1', undefined);
  });

  it('answers 404 for a team that does not exist', async () => {
    runs.fit.mockRejectedValue(new WorkflowRunError('team-not-found', 'There is no team "nope"'));
    const res = await request(app).get('/api/workflows/teams/nope').expect(404);
    expect(res.body.error).toBe('There is no team "nope"');
  });

  it('lists runs (not read as a workflow called "runs")', async () => {
    const res = await request(app).get('/api/workflows/runs').expect(200);
    expect(res.body.data.map((r: any) => r.runId)).toEqual(['r1', 'r2']);
    const one = await request(app).get('/api/workflows/runs?workflowId=build-and-review').expect(200);
    expect(one.body.data.map((r: any) => r.runId)).toEqual(['r2']);
  });

  it('shows one run; an older run gets the steps of the file as it is now', async () => {
    const res = await request(app).get('/api/workflows/runs/r2').expect(200);
    expect(res.body.data).toMatchObject({ run: { runId: 'r2' }, state: 'running' });
    expect(runs.view).toHaveBeenLastCalledWith('r2', undefined);

    await request(app).get('/api/workflows/runs/r1').expect(200);
    expect(runs.view.mock.calls[1][0]).toBe('r1');
    expect(runs.view.mock.calls[1][1].id).toBe('content-production');

    const missing = await request(app).get('/api/workflows/runs/nope').expect(404);
    expect(missing.body.error).toBe('There is no run "nope"');
  });

  it('checks the fit against a team', async () => {
    const res = await request(app).post('/api/workflows/content-production/fit').send({ teamId: 't1' }).expect(200);
    expect(res.body.data).toEqual(fit);
    expect(runs.fit).toHaveBeenCalledWith(expect.objectContaining({ id: 'content-production' }), 't1', undefined);
    await request(app).post('/api/workflows/content-production/fit').send({}).expect(400);
    await request(app).post('/api/workflows/broken/fit').send({ teamId: 't1' }).expect(422);
    runs.fit.mockRejectedValue(new WorkflowRunError('team-not-found', 'There is no team "t9"'));
    await request(app).post('/api/workflows/content-production/fit').send({ teamId: 't9' }).expect(404);
  });

  it('starts a run', async () => {
    const res = await request(app).post('/api/workflows/content-production/run').send({ teamId: 't1', inputs: { topic: 'T' } }).expect(201);
    expect(res.body.data.run).toEqual({ runId: 'r1', requestId: 'req-1' });
    expect(runs.start).toHaveBeenCalledWith(expect.objectContaining({ id: 'content-production' }), 't1', { topic: 'T' }, undefined);
  });

  it('answers why a run did not start', async () => {
    const notReady = { ...fit, ready: false };
    runs.start.mockRejectedValue(new WorkflowRunError('not-ready', 'The team "Marketing" is not ready for this workflow', notReady));
    const res = await request(app).post('/api/workflows/content-production/run').send({ teamId: 't1' }).expect(409);
    expect(res.body).toMatchObject({ success: false, code: 'not-ready', data: { fit: notReady } });
    runs.start.mockRejectedValue(new WorkflowRunError('bad-input', '"Topic card" is required'));
    await request(app).post('/api/workflows/content-production/run').send({ teamId: 't1' }).expect(400);
    await request(app).post('/api/workflows/broken/run').send({ teamId: 't1' }).expect(422);
    expect(runs.start).toHaveBeenCalledTimes(2);
  });
  it('plans a run: teams that are ready, and the team Crewly would make', async () => {
    runs.fit.mockImplementation(async (_def: unknown, teamId: string) => ({ ...fit, teamId, ready: teamId === 't1' }));
    const res = await request(app).post('/api/workflows/content-production/plan').send({ maxSessions: 5 }).expect(200);
    expect(res.body.data.readyTeams).toEqual([{ teamId: 't1', teamName: 'Marketing', ready: true }]);
    // The archived team is not looked at.
    expect(runs.fit.mock.calls.map((c) => c[1])).toEqual(['t1', 't3']);
    expect(res.body.data.plan).toMatchObject({ ok: true, sessions: 5, maxSessions: 5, teamName: 'Content production with a judge (run)' });
    expect(res.body.data.plan.members).toHaveLength(5);
    expect(res.body.data.inputs.map((i: any) => i.id)).toContain('topic');

    const capped = await request(app).post('/api/workflows/content-production/plan').send({}).expect(200);
    expect(capped.body.data.plan).toMatchObject({ ok: false, maxSessions: 3 });
    await request(app).post('/api/workflows/nope/plan').send({}).expect(404);
    await request(app).post('/api/workflows/broken/plan').send({}).expect(422);
  });

  it('takes a verdict on a run, and answers a refusal with its reason', async () => {
    const recordVerdict = jest.fn().mockResolvedValue({ run: { runId: 'r1', verdicts: [{ by: 'team-vera', score: 84, at: 'now' }] }, score: 84 });
    runs.recordVerdict = recordVerdict;
    const ok = await request(app).post('/api/workflows/runs/r1/verdict').send({ score: 84, by: 'team-vera' }).expect(200);
    expect(ok.body.data).toEqual({ runId: 'r1', score: 84, verdicts: [{ by: 'team-vera', score: 84, at: 'now' }] });
    expect(recordVerdict.mock.calls[0][0]).toBe('r1');
    expect(recordVerdict.mock.calls[0][1].id).toBe('content-production');
    expect(recordVerdict.mock.calls[0][3]).toBe('team-vera');
    recordVerdict.mockRejectedValue(new WorkflowRunError('not-calibrated', 'team-vera has no passing calibration'));
    const refused = await request(app).post('/api/workflows/runs/r1/verdict').send({ score: 84 }).expect(409);
    expect(refused.body).toMatchObject({ success: false, code: 'not-calibrated' });
    recordVerdict.mockRejectedValue(new WorkflowRunError('bad-input', 'score must be a number'));
    await request(app).post('/api/workflows/runs/r1/verdict').send({}).expect(400);
    await request(app).post('/api/workflows/runs/nope/verdict').send({ score: 84 }).expect(404);
  });

  it('stops a run', async () => {
    const res = await request(app).post('/api/workflows/runs/r1/stop').send({}).expect(200);
    expect(res.body.data).toMatchObject({ wasOpen: true, teamStopped: false });
    expect(runs.stop).toHaveBeenCalledWith('r1');
    runs.stop.mockRejectedValue(new WorkflowRunError('run-not-found', 'There is no run "x"'));
    await request(app).post('/api/workflows/runs/x/stop').send({}).expect(404);
  });

  describe('the standard', () => {
    let home: string;
    let std: express.Express;
    let asOwner: boolean;
    const def = contentWorkflowV2();
    const requestStandard = jest.fn();
    const askOwnerToConfirm = jest.fn();

    beforeEach(async () => {
      home = await mkdtemp(path.join(tmpdir(), 'crewly-standard-routes-'));
      asOwner = true;
      askOwnerToConfirm.mockReset().mockResolvedValue(undefined);
      requestStandard.mockReset().mockResolvedValue({ agentId: 'planner', memberName: 'Ella', sessionName: 'team-ella', delivered: true });
      std = express();
      std.use(express.json());
      std.use(
        '/api/workflows',
        createCrewlyWorkflowRouter({
          runs: { ...runs, requestStandard } as never,
          list: async () => [],
          get: async (id) => (id === def.id ? { id: def.id, source: 'local', file: '/w/workflow.yaml', definition: def, validation: validateWorkflow(def) } : loaded().find((w) => w.id === id)),
          standards: new WorkflowStandardStore({ homeDir: home, now: () => new Date('2026-12-28T12:00:00.000Z') }),
          askOwnerToConfirm,
          callerOf: (req) => (typeof req.headers['x-test-caller'] === 'string' ? (req.headers['x-test-caller'] as string) : undefined),
          ownerOnly: (_req, res, next) => {
            if (!asOwner) return void res.status(403).json({ success: false, error: 'owner_approval_required' });
            res.locals.ownerTokenFingerprint = 'a1b2c3d4';
            next();
          },
        }),
      );
    });
    afterEach(async () => {
      await rm(home, { recursive: true, force: true });
    });

    it('says where the pack stands, saves it, and takes the owner\'s yes', async () => {
      const url = `/api/workflows/${def.id}/standard`;
      expect((await request(std).get(`${url}?teamId=t1`).expect(200)).body.data).toMatchObject({ state: 'missing', canRun: false });
      const saved = await request(std).put(url).send({ teamId: 't1', pack: contentStandardPack(), by: 'team-ella' }).expect(200);
      expect(saved.body.data).toMatchObject({ state: 'draft', canRun: false });
      expect(saved.body.data.pack.source.by).toBe('team-ella');
      const confirmed = await request(std).post(`${url}/confirm`).send({ teamId: 't1' }).expect(200);
      expect(confirmed.body.data).toMatchObject({ state: 'ready', canRun: true });
      expect(confirmed.body.data.pack.confirmed.by).toBe('a1b2c3d4');
    });

    it('keeps what the owner decided about a run with the run and beside the pack', async () => {
      const recordOwnerVerdict = jest.fn().mockImplementation(async (runId: string, d: object) => ({ runId, ownerVerdicts: [{ ...d, at: 'now' }] }));
      const listRuns = jest.fn().mockResolvedValue([{ runId: 'r9', workflowId: def.id, teamId: 't1', verdicts: [{ by: 'team-vera', score: 85, at: 'then' }] }, { runId: 'r1', workflowId: 'content-production', teamId: 't1' }]);
      let owner = true;
      const own = express();
      own.use(express.json());
      own.use(
        '/api/workflows',
        createCrewlyWorkflowRouter({
          runs: { ...runs, listRuns, recordOwnerVerdict } as never,
          list: async () => [],
          get: async (id) => (id === def.id ? { id: def.id, source: 'local', file: '/w/workflow.yaml', definition: def, validation: validateWorkflow(def) } : loaded().find((w) => w.id === id)),
          standards: new WorkflowStandardStore({ homeDir: home, now: () => new Date('2026-12-28T12:00:00.000Z') }),
          callerOf: (req) => (typeof req.headers['x-test-caller'] === 'string' ? (req.headers['x-test-caller'] as string) : undefined),
          isOwner: () => owner,
          ownerOnly: (_req, _res, next) => next(),
        }),
      );
      const url = '/api/workflows/runs/r9/owner-verdict';
      await request(own).post(url).send({ verdict: 'maybe' }).expect(400);
      await request(own).post('/api/workflows/runs/nope/owner-verdict').send({ verdict: 'accepted' }).expect(404);

      // No pack yet: the decision is still kept with the run.
      const early = await request(own).post(url).send({ verdict: 'rejected', note: 'Slow start' }).expect(200);
      expect(early.body.data).toMatchObject({ runId: 'r9', kept: false, ownerVerdicts: [{ verdict: 'rejected', by: 'owner', note: 'Slow start' }] });
      expect(early.body.data.standard).toBeUndefined();

      await request(own).put(`/api/workflows/${def.id}/standard`).send({ teamId: 't1', pack: contentStandardPack(), by: 'team-ella' }).expect(200);
      await request(own).post(`/api/workflows/${def.id}/standard/confirm`).send({ teamId: 't1' }).expect(200);
      const sentBack = await request(own).post(url).send({ verdict: 'rejected', note: 'Slow start' }).expect(200);
      expect(sentBack.body.data.standard).toMatchObject({ state: 'ready', feedback: { rejected: 1, disagreements: 1, drift: false, latest: [{ runId: 'r9', score: 85, by: 'owner', note: 'Slow start' }] } });
      const kept = await request(own).post(url).send({ verdict: 'accepted', title: 'Glasses video', ref: 'out/glasses.mp4', keep: true }).expect(200);
      expect(kept.body.data.kept).toBe(true);
      const state = await request(own).get(`/api/workflows/${def.id}/standard?teamId=t1`).expect(200);
      expect(state.body.data.pack.exemplars).toHaveLength(4);
      expect(state.body.data.feedback).toMatchObject({ accepted: 1, rejected: 1 });

      // An agent passes the owner's words on: it must quote them, it cannot add an example, and it is marked.
      owner = false;
      await request(own).post(url).set('x-test-caller', 'team-ella').send({ verdict: 'accepted' }).expect(400);
      await request(own).post(url).set('x-test-caller', 'team-ella').send({ verdict: 'accepted', note: 'ok', title: 'x', ref: 'y', keep: true }).expect(403);
      const relayed = await request(own).post(url).set('x-test-caller', 'team-ella').send({ verdict: 'accepted', note: 'Steve: ship it' }).expect(200);
      expect(relayed.body.data.ownerVerdicts[0]).toMatchObject({ by: 'team-ella', relayed: true });
      expect(relayed.body.data.standard.feedback.latest[0]).toMatchObject({ by: 'team-ella', relayed: true, note: 'Steve: ship it' });

      // A workflow that keeps no pack: the run only.
      owner = true;
      const plain = await request(own).post('/api/workflows/runs/r1/owner-verdict').send({ verdict: 'accepted' }).expect(200);
      expect(plain.body.data).toMatchObject({ runId: 'r1', kept: false });
      expect(plain.body.data.standard).toBeUndefined();
    });

    it('does not let anyone but the owner confirm', async () => {
      const url = `/api/workflows/${def.id}/standard`;
      await request(std).put(url).send({ teamId: 't1', pack: contentStandardPack() }).expect(200);
      asOwner = false;
      await request(std).post(`${url}/confirm`).send({ teamId: 't1' }).expect(403);
      expect((await request(std).get(`${url}?teamId=t1`).expect(200)).body.data.state).toBe('draft');
    });

    it('answers 409 for a pack that is not complete, 404 for none, 400 without a team or for a workflow that keeps no pack', async () => {
      const url = `/api/workflows/${def.id}/standard`;
      await request(std).post(`${url}/confirm`).send({ teamId: 't1' }).expect(404);
      const thin = contentStandardPack();
      thin.anchors = [];
      expect((await request(std).put(url).send({ teamId: 't1', pack: thin }).expect(200)).body.data.state).toBe('incomplete');
      const refused = await request(std).post(`${url}/confirm`).send({ teamId: 't1' }).expect(409);
      expect(refused.body.code).toBe('not-complete');
      await request(std).get(url).expect(400);
      await request(std).put('/api/workflows/content-production/standard').send({ teamId: 't1', pack: contentStandardPack() }).expect(400);
    });

    it('asks the owner with a card when a pack becomes complete, and not for a thin one', async () => {
      const url = `/api/workflows/${def.id}/standard`;
      const thin = contentStandardPack();
      thin.anchors = [];
      expect((await request(std).put(url).send({ teamId: 't1', pack: thin, by: 'team-ella' }).expect(200)).body.data.ownerAsked).toBe(false);
      expect(askOwnerToConfirm).not.toHaveBeenCalled();
      const saved = await request(std).put(url).send({ teamId: 't1', pack: contentStandardPack(), by: 'team-ella' }).expect(200);
      expect(saved.body.data.ownerAsked).toBe(true);
      expect(askOwnerToConfirm).toHaveBeenCalledWith({
        workflowId: def.id,
        workflowName: def.name,
        teamId: 't1',
        version: 2,
        by: 'team-ella',
        criteria: ['Opening hook (40)', 'Proof (60)'],
        exemplars: 3,
        anchors: 2,
      });
      // A card that could not be posted does not fail the save: the CLI still confirms.
      askOwnerToConfirm.mockRejectedValue(new Error('Decision cards are not running'));
      expect((await request(std).put(url).send({ teamId: 't1', pack: contentStandardPack(), by: 'team-ella' }).expect(200)).body.data).toMatchObject({ state: 'draft', ownerAsked: false });
    });

    it('takes a verifier\'s scores, says who is calibrated, and names the scorer from the caller', async () => {
      const url = `/api/workflows/${def.id}/standard`;
      await request(std).put(url).send({ teamId: 't1', pack: contentStandardPack() }).expect(200);
      const early = await request(std).post(`${url}/calibrate`).send({ teamId: 't1', scores: { 'an-high': 88, 'an-low': 62 } }).expect(409);
      expect(early.body.code).toBe('not-confirmed');
      await request(std).post(`${url}/confirm`).send({ teamId: 't1' }).expect(200);
      await request(std).post(`${url}/calibrate`).send({ teamId: 't1', scores: { 'an-high': 88 } }).expect(400);
      const missed = await request(std).post(`${url}/calibrate`).set('x-test-caller', 'team-vera').send({ teamId: 't1', by: 'someone-else', scores: { 'an-high': 60, 'an-low': 62 } }).expect(200);
      expect(missed.body.data).toMatchObject({ passed: false, round: 1, triesLeft: 1, missed: [{ id: 'an-high', direction: 'too-low' }] });
      const passed = await request(std).post(`${url}/calibrate`).set('x-test-caller', 'team-vera').send({ teamId: 't1', scores: { 'an-high': 86, 'an-low': 60 } }).expect(200);
      expect(passed.body.data).toMatchObject({ passed: true, round: 2 });
      expect((await request(std).get(`${url}?teamId=t1`).expect(200)).body.data.calibration).toEqual({ packVersion: 1, calibrated: [{ by: 'team-vera', at: '2026-12-28T12:00:00.000Z' }] });
      // Without an identity on the request, the name the command line gives is used.
      const cli = await request(std).post(`${url}/calibrate`).send({ teamId: 't1', by: 'team-otto', scores: { 'an-high': 20, 'an-low': 20 } }).expect(200);
      expect(cli.body.data.passed).toBe(false);
      await request(std).post(`${url}/calibrate`).send({ teamId: 't1', by: 'team-otto', scores: { 'an-high': 20, 'an-low': 20 } }).expect(200);
      const out = await request(std).post(`${url}/calibrate`).send({ teamId: 't1', by: 'team-otto', scores: { 'an-high': 88, 'an-low': 62 } }).expect(409);
      expect(out.body.code).toBe('out-of-tries');
    });

    it('asks the research agent for the pack', async () => {
      const res = await request(std).post(`/api/workflows/${def.id}/standard/research`).send({ teamId: 't1' }).expect(200);
      expect(res.body.data).toMatchObject({ memberName: 'Ella', delivered: true });
      expect(requestStandard).toHaveBeenCalledWith(def, 't1', path.join(home, 'standards', 't1', def.id), undefined);
    });

    it('answers 501 where there are no packs, and 409 with the state when a run is held back', async () => {
      await request(app).get('/api/workflows/content-production/standard?teamId=t1').expect(501);
      runs.start.mockRejectedValue(new WorkflowRunError('standard-not-ready', 'No confirmed standard', undefined, { state: 'draft', canRun: false, problems: ['x'] }));
      const res = await request(app).post('/api/workflows/content-production/run').send({ teamId: 't1', inputs: {} }).expect(409);
      expect(res.body.code).toBe('standard-not-ready');
      expect(res.body.data.standard.state).toBe('draft');
    });
  });
});
