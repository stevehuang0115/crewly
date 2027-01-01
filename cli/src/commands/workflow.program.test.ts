import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { parse } from 'yaml';
import { createCrewlyWorkflowRouter } from '../../../backend/src/controllers/crewly-workflow/crewly-workflow.routes.js';
import { WorkflowRunService } from '../../../backend/src/services/crewly-workflow/workflow-run.service.js';
import { contentTeam, contentWorkflow } from '../../../backend/src/services/crewly-workflow/workflow-test-fixtures.js';
import { validateWorkflow } from '../../../backend/src/services/crewly-workflow/workflow-validator.js';
import type { LoadedWorkflow, WorkflowDefinition } from '../../../backend/src/services/crewly-workflow/workflow.types.js';
import { workflowCommand } from './workflow.js';

jest.mock('chalk', () => {
  const plain = (s: string) => s;
  return { __esModule: true, default: { red: plain, green: plain, yellow: plain, gray: plain, bold: plain } };
});

/**
 * The whole road of a run its own program walks: the real command line, over HTTP,
 * into the real routes and the real run service, and back out through the run view.
 * CREWLY_TEST_WORKFLOW_FILE points it at a workflow file on disk instead of the fixture.
 */
describe('crewly workflow open / report / finish, end to end', () => {
  let home: string;
  let server: Server;
  let port: string;
  let def: WorkflowDefinition;
  let service: WorkflowRunService;
  let out: string[];
  const print = (line: string): void => void out.push(line);
  const run = (action: string, target: string, options: Record<string, unknown>): Promise<number> =>
    workflowCommand(action, target, { port, ...options } as never, {
      print,
      list: async () => [],
      get: async () => undefined,
      read: async () => ({}) as never,
      install: async () => ({}) as never,
      post: async (urlPath: string, body: unknown, p: string) => {
        const res = await fetch(`http://localhost:${p}${urlPath}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      },
    } as never);

  beforeEach(async () => {
    out = [];
    home = await mkdtemp(path.join(tmpdir(), 'crewly-program-run-'));
    const file = process.env.CREWLY_TEST_WORKFLOW_FILE;
    if (file) {
      def = parse(await readFile(file, 'utf8')) as WorkflowDefinition;
    } else {
      def = contentWorkflow();
      def.flow = 'program';
      def.program = { kind: 'claude-workflow', note: 'a script in the team session' };
    }
    expect(validateWorkflow(def).errors).toEqual([]);
    service = new WorkflowRunService({
      getTeam: async (id: string) => (id === 'team-content' ? contentTeam() : undefined),
      createRequest: async () => { throw new Error('a program run makes no Request'); },
      getRequest: async () => null,
      sendToAgent: async () => { throw new Error('a program run messages nobody'); },
      fit: { skillStatus: async (ref: object) => ({ ...ref, state: 'have' }) },
      homeDir: home,
    } as never);
    const app = express();
    app.use(express.json());
    app.use('/api/workflows', createCrewlyWorkflowRouter({
      runs: service,
      list: async () => [],
      get: async (id: string): Promise<LoadedWorkflow | undefined> => (id === def.id ? { id, source: 'local', file: '/w/workflow.yaml', definition: def, validation: validateWorkflow(def) } : undefined),
    } as never));
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    port = String((server.address() as AddressInfo).port);
  });
  afterEach(async () => {
    service.stopDeadlineWatch();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });

  it('opens a run, reports every step and closes it, and the view shows all of it', async () => {
    expect(await run('open', def.id, { team: 'team-content', title: "Order 12: the owner's launch film", program: 'team-film-order.js', folder: home, json: true })).toBe(0);
    // The script's reporter finds the run id with this pattern.
    const id = /"runId"\s*:\s*"([0-9a-f-]{36})"/.exec(out.join('\n'))?.[1] as string;
    expect(id).toBeTruthy();

    const steps = def.steps.map((s) => s.id);
    const judged = def.verifier.step;
    for (const step of steps) {
      expect(await run('report', id, { step, state: 'working' })).toBe(0);
      if (step === judged) expect(await run('report', id, { step, state: 'sent-back', note: 'gate: 2 point(s) break the order' })).toBe(0);
      expect(await run('report', id, { step, state: 'done', ...(step === judged ? { score: '84.5' } : {}), ...(step === steps[steps.length - 1] ? { spend: '3.2' } : {}) })).toBe(0);
    }
    // A step the workflow does not have, and a state it does not know, are refused and say why.
    out = [];
    expect(await run('report', id, { step: 'no-such-step', state: 'done' })).toBe(1);
    expect(await run('report', id, { step: steps[0], state: 'finished' })).toBe(1);
    expect(out.join('\n')).toMatch(/no-such-step/);

    let view = await service.view(id);
    expect(view?.state).toBe('running');
    expect(view?.steps.map((s) => [s.id, s.state])).toEqual(steps.map((s) => [s, 'done']));
    expect(view?.steps.find((s) => s.id === judged)?.progress).toMatchObject({ score: 84.5, sentBack: 1, attempts: 2 });

    expect(await run('finish', id, { outcome: 'done', note: 'handed over at 84.5' })).toBe(0);
    view = await service.view(id);
    expect(view?.state).toBe('done');
    expect(view?.run).toMatchObject({ flow: 'program', teamId: 'team-content', outcome: 'done', outcomeNote: 'handed over at 84.5', program: 'team-film-order.js' });
    expect(view?.run.workflowName).toContain("Order 12: the owner's launch film");
    expect(await run('report', id, { step: steps[0], state: 'done' })).toBe(1);
  });
});
