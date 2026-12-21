import { workflowCommand, type WorkflowCommandDeps } from './workflow.js';
import { validateWorkflow } from '../../../backend/src/services/crewly-workflow/workflow-validator.js';
import { contentWorkflow } from '../../../backend/src/services/crewly-workflow/workflow-test-fixtures.js';
import type { LoadedWorkflow } from '../../../backend/src/services/crewly-workflow/workflow.types.js';

jest.mock('chalk', () => {
  const plain = (s: string) => s;
  return { __esModule: true, default: { red: plain, green: plain, yellow: plain, gray: plain, bold: plain } };
});

function good(): LoadedWorkflow {
  const def = contentWorkflow();
  return { id: def.id, source: 'builtin', file: '/pkg/config/workflows/content-production/workflow.yaml', definition: def, validation: validateWorkflow(def) };
}

function bad(): LoadedWorkflow {
  const def: any = contentWorkflow();
  delete def.stop;
  return { id: 'broken', source: 'local', file: '/home/workflows/broken/workflow.yaml', validation: validateWorkflow(def) };
}

describe('crewly workflow', () => {
  let out: string[];
  let deps: WorkflowCommandDeps;
  const readyFit = {
    workflowId: 'content-production',
    teamId: 't1',
    teamName: 'Marketing',
    ready: true,
    agents: [{ agentId: 'planner', role: 'team-leader', count: 1, status: 'ready', members: [{ id: 'm1', name: 'Ella', sessionName: 's' }], gaps: [], notes: [] }],
  };

  beforeEach(() => {
    out = [];
    deps = {
      print: (line) => out.push(line),
      list: async () => [bad(), good()],
      get: async (id) => [bad(), good()].find((w) => w.id === id),
      read: async () => good(),
      install: jest.fn(async () => ({ ...good(), source: 'local' as const })),
      post: jest.fn(async () => ({ status: 200, body: { success: true, data: readyFit } })),
    };
  });

  it('lists workflows and marks the one that is not valid', async () => {
    expect(await workflowCommand('list', undefined, {}, deps)).toBe(0);
    expect(out[0]).toBe('broken  [local] (not valid: 1 problem(s))');
    expect(out[1]).toBe('content-production v1.0.0  [builtin]');
  });

  it('shows a workflow with who keeps each rule', async () => {
    expect(await workflowCommand('show', 'content-production', {}, deps)).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('planner: team-leader x1 (breaks the job down); needs skill delegate-task, standard model');
    expect(text).toContain('judge: content-strategist x2 (accepts the work); needs skill content-judge, strong model');
    expect(text).toContain('2. write (writer) for each of assignments -> judge');
    expect(text).toContain('[agents follow] Below 80: goes back to the writer, up to 3 times.');
    expect(text).toContain('[Crewly checks] The run may take 4 hours.');
    expect(text).toContain('Examined: 3 agents, 3 steps, 3 tiers, 2 skills, 1 human gates');
  });

  it('fails show for a workflow that is missing or not valid', async () => {
    expect(await workflowCommand('show', 'nope', {}, deps)).toBe(1);
    expect(await workflowCommand('show', 'broken', {}, deps)).toBe(1);
    expect(out.join('\n')).toContain('error    stop: is required');
  });

  it('validates a file and exits non-zero when it is not valid', async () => {
    expect(await workflowCommand('validate', '/tmp/x/workflow.yaml', {}, deps)).toBe(0);
    expect(out[out.length - 1]).toBe('Valid.');
    deps.read = async () => bad();
    expect(await workflowCommand('validate', '/tmp/x/workflow.yaml', {}, deps)).toBe(1);
    expect(out[out.length - 1]).toBe('Not valid: 1 problem(s).');
    expect(await workflowCommand('validate', undefined, {}, deps)).toBe(1);
  });

  it('installs, and reports a refusal', async () => {
    expect(await workflowCommand('install', './my-flow', {}, deps)).toBe(0);
    expect(deps.install).toHaveBeenCalledWith('./my-flow');
    deps.install = async () => {
      throw new Error('The workflow is not valid (1 problem(s)); first: stop: is required');
    };
    expect(await workflowCommand('install', './my-flow', {}, deps)).toBe(1);
    expect(out[out.length - 1]).toContain('The workflow is not valid');
  });

  it('asks the backend for the fit', async () => {
    expect(await workflowCommand('fit', 'content-production', { team: 't1', port: '9999' }, deps)).toBe(0);
    expect(deps.post).toHaveBeenCalledWith('/api/workflows/content-production/fit', { teamId: 't1' }, '9999');
    expect(out).toContain('content-production on team "Marketing": ready');
    expect(await workflowCommand('fit', 'content-production', {}, deps)).toBe(1);
  });

  it('starts a run with the inputs given', async () => {
    deps.post = jest.fn(async () => ({
      status: 201,
      body: { success: true, data: { fit: readyFit, run: { requestId: 'req-1', decomposerSession: 'team-ella', briefDelivered: true, deadline: '2026-12-20T16:00:00.000Z' } } },
    }));
    expect(await workflowCommand('run', 'content-production', { team: 't1', input: ['topic=a=b', 'platform=x-short-post'], port: '8787' }, deps)).toBe(0);
    expect(deps.post).toHaveBeenCalledWith('/api/workflows/content-production/run', { teamId: 't1', inputs: { topic: 'a=b', platform: 'x-short-post' } }, '8787');
    expect(out).toContain('Run started. Request req-1, handed to team-ella.');
  });

  it('names the agent by name, also when it has no session yet', async () => {
    deps.post = jest.fn(async () => ({
      status: 201,
      body: { success: true, data: { fit: readyFit, run: { requestId: 'req-2', decomposerSession: '', decomposerName: 'Ella', briefDelivered: false, deadline: '2026-12-20T16:00:00.000Z' } } },
    }));
    expect(await workflowCommand('run', 'content-production', { team: 't1', input: ['topic=a'], port: '8787' }, deps)).toBe(0);
    expect(out).toContain('Run started. Request req-2, handed to Ella.');
  });

  it('shows what is missing when a run is refused, and a backend that is not running', async () => {
    const notReady = { ...readyFit, ready: false, agents: [{ ...readyFit.agents[0], status: 'needs', gaps: ['skill "x" is not installed for any "team-leader" member'] }] };
    deps.post = jest.fn(async () => ({ status: 409, body: { success: false, error: 'The team "Marketing" is not ready for this workflow', data: { fit: notReady } } }));
    expect(await workflowCommand('run', 'content-production', { team: 't1' }, deps)).toBe(1);
    expect(out.join('\n')).toContain('missing: skill "x" is not installed');
    deps.post = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(await workflowCommand('run', 'content-production', { team: 't1' }, deps)).toBe(1);
    expect(out[out.length - 1]).toContain('Is Crewly running?');
    expect(await workflowCommand('run', 'content-production', { team: 't1', input: ['oops'] }, deps)).toBe(1);
  });
});
