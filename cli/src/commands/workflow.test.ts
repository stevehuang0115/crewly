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

  describe('owner-said', () => {
    it('passes the owner\'s decision on with their words, and refuses one without them', async () => {
      const post = jest.fn(async (..._args: any[]) => ({ status: 200, body: { success: true, data: { runId: 'wr-1', ownerVerdicts: [{}], kept: false, standard: { state: 'ready', feedback: { drift: true } } } } }));
      expect(await workflowCommand('owner-said', 'wr-1', { rejected: true, note: ' Steve: the opening is slow ', item: 'video 1', port: '9999' }, { ...deps, post })).toBe(0);
      expect(post.mock.calls[0][0]).toBe('/api/workflows/runs/wr-1/owner-verdict');
      expect((post.mock.calls[0] as any[])[1]).toEqual({ verdict: 'rejected', note: 'Steve: the opening is slow', item: 'video 1' });
      expect(out.join('\n')).toContain("Kept with the run and beside the team's standard pack");
      expect(out.join('\n')).toContain('disagreed with the verifier more than once');
      expect(await workflowCommand('owner-said', 'wr-1', { accepted: true }, { ...deps, post })).toBe(1);
      expect(await workflowCommand('owner-said', 'wr-1', { accepted: true, rejected: true, note: 'x' }, { ...deps, post })).toBe(1);
      expect(await workflowCommand('owner-said', 'wr-1', { note: 'x' }, { ...deps, post })).toBe(1);
      expect(post).toHaveBeenCalledTimes(1);
      const refused = jest.fn(async (..._args: any[]) => ({ status: 404, body: { success: false, error: 'There is no workflow run "wr-9"' } }));
      expect(await workflowCommand('owner-said', 'wr-9', { accepted: true, note: 'ok' }, { ...deps, post: refused })).toBe(1);
      expect(out.join('\n')).toContain('There is no workflow run "wr-9"');
    });
  });

  describe('verdict', () => {
    it('hands a verifier\'s score to Crewly and says what the run now scores', async () => {
      const post = jest.fn(async (..._args: any[]) => ({ status: 200, body: { success: true, data: { runId: 'wr-1', score: 87, verdicts: [{}, {}] } } }));
      expect(await workflowCommand('verdict', 'wr-1', { score: '90', item: 'video 1', port: '9999' }, { ...deps, post })).toBe(0);
      expect(post.mock.calls[0][0]).toBe('/api/workflows/runs/wr-1/verdict');
      expect((post.mock.calls[0] as any[])[1]).toMatchObject({ score: 90, item: 'video 1' });
      expect(out.join('\n')).toContain("Recorded. The run's score is now 87 (2 verdicts).");
    });

    it('needs a run and a number, and passes on a refusal', async () => {
      const post = jest.fn(async (..._args: any[]) => ({ status: 409, body: { success: false, code: 'not-calibrated', error: 'team-vera has no passing calibration on this team\'s standard pack, so its verdict does not count.' } }));
      expect(await workflowCommand('verdict', 'wr-1', { score: 'good' }, { ...deps, post })).toBe(1);
      expect(await workflowCommand('verdict', 'wr-1', {}, { ...deps, post })).toBe(1);
      expect(post).not.toHaveBeenCalled();
      expect(out.join('\n')).toContain('Use: crewly workflow verdict <run id> --score <number>');
      expect(await workflowCommand('verdict', 'wr-1', { score: '84' }, { ...deps, post })).toBe(1);
      expect(out.join('\n')).toContain('team-vera has no passing calibration');
    });
  });

  describe('standard', () => {
    const draft = { state: 'draft', canRun: false, problems: ['The owner has not confirmed this standard pack yet.'], folder: '/packs/t1/x', pack: { version: 2, criteria: [{ id: 'hook', name: 'Opening hook', weight: 40 }], exemplars: [1, 2, 3], anchors: [1, 2] } };

    it('needs a team', async () => {
      expect(await workflowCommand('standard', 'content-with-standard', {}, deps)).toBe(1);
      expect(out.join('\n')).toContain('--team <teamId> is required for standard');
    });

    it('shows where the pack stands and how the owner confirms it', async () => {
      const call = jest.fn(async (..._args: any[]) => ({ status: 200, body: { success: true, data: draft } }));
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1', port: '9999' }, { ...deps, call })).toBe(0);
      expect(call).toHaveBeenCalledWith('GET', '/api/workflows/content-with-standard/standard?teamId=t1', undefined, '9999');
      const text = out.join('\n');
      expect(text).toContain('The pack is complete and waits for the owner to confirm it.');
      expect(text).toContain('Version 2: 1 criteria, 3 good examples, 2 with a known score.');
      expect(text).toContain('  hook (40): Opening hook');
      expect(text).toContain('The owner confirms it with: crewly workflow standard content-with-standard --team t1 --confirm');
    });

    it('saves a pack from a file and fails while it is not complete', async () => {
      const call = jest.fn(async (..._args: any[]) => ({ status: 200, body: { success: true, data: { state: 'incomplete', canRun: false, problems: ['The pack has no criteria.'] } } }));
      const readText = jest.fn(async (..._args: any[]) => 'criteria: []\nexemplars: []\nanchors: []\n');
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1', set: 'pack.yaml', port: '9999' }, { ...deps, call, readText })).toBe(1);
      expect(call.mock.calls[0][0]).toBe('PUT');
      expect((call.mock.calls[0] as any[])[2]).toMatchObject({ teamId: 't1', pack: { criteria: [], exemplars: [], anchors: [] } });
      expect(out.join('\n')).toContain('  The pack has no criteria.');
    });

    it('tells an agent that only the owner confirms', async () => {
      const post = jest.fn(async (..._args: any[]) => ({ status: 403, body: { success: false, error: 'owner_approval_required' } }));
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1', confirm: true }, { ...deps, post })).toBe(1);
      expect(post.mock.calls[0][0]).toBe('/api/workflows/content-with-standard/standard/confirm');
      expect(out.join('\n')).toContain('Only the owner can confirm a standard pack.');
    });

    it('hands in a verifier\'s scores and says what was missed', async () => {
      const post = jest.fn(async (..._args: any[]) => ({ status: 200, body: { success: true, data: { passed: false, round: 1, maxRounds: 2, triesLeft: 1, missed: [{ id: 'an-low', direction: 'too-high' }], packVersion: 1 } } }));
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1', calibrate: '{"an-high": 88, "an-low": 81}', port: '9999' }, { ...deps, post })).toBe(1);
      expect(post.mock.calls[0][0]).toBe('/api/workflows/content-with-standard/standard/calibrate');
      expect((post.mock.calls[0] as any[])[1]).toMatchObject({ teamId: 't1', scores: { 'an-high': 88, 'an-low': 81 } });
      const text = out.join('\n');
      expect(text).toContain('Not calibrated (try 1 of 2, 1 left).');
      expect(text).toContain('  an-low: scored too high');
      expect(text).toContain('Re-read the criteria and the good examples, then score again.');
    });

    it('says when a verifier is calibrated, refuses scores that are not JSON, and passes on a refusal', async () => {
      const ok = jest.fn(async (..._args: any[]) => ({ status: 200, body: { success: true, data: { passed: true, round: 2, maxRounds: 2, triesLeft: 0, missed: [], packVersion: 1 } } }));
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1', calibrate: '{"an-high": 88, "an-low": 62}' }, { ...deps, post: ok })).toBe(0);
      expect(out.join('\n')).toContain('Calibrated (try 2 of 2). Your verdicts count.');
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1', calibrate: 'an-high=88' }, { ...deps, post: ok })).toBe(1);
      expect(ok).toHaveBeenCalledTimes(1);
      const refused = jest.fn(async (..._args: any[]) => ({ status: 409, body: { success: false, code: 'out-of-tries', error: 'team-vera is not calibrated after 2 tries: stop and ask the owner to look at the examples and the criteria' } }));
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1', calibrate: '{"an-high": 88}' }, { ...deps, post: refused })).toBe(1);
      expect(out.join('\n')).toContain('team-vera is not calibrated after 2 tries');
    });

    it('says who is calibrated on a confirmed pack, and that the owner has been asked about a new one', async () => {
      const ready = { ...draft, state: 'ready', canRun: true, problems: [], calibration: { packVersion: 2, calibrated: [{ by: 'team-vera', at: '2026-12-28T12:00:00.000Z' }] } };
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1' }, { ...deps, call: jest.fn(async (..._args: any[]) => ({ status: 200, body: { success: true, data: ready } })) })).toBe(0);
      expect(out.join('\n')).toContain('Calibrated on this version: team-vera.');
      const readText = jest.fn(async (..._args: any[]) => 'criteria: []\n');
      const call = jest.fn(async (..._args: any[]) => ({ status: 200, body: { success: true, data: { ...draft, ownerAsked: true } } }));
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1', set: 'pack.yaml' }, { ...deps, call, readText })).toBe(0);
      expect(out.join('\n')).toContain('The owner has been asked to confirm it.');
    });

    it('asks the research agent', async () => {
      const post = jest.fn(async (..._args: any[]) => ({ status: 200, body: { success: true, data: { memberName: 'Ella', delivered: true } } }));
      expect(await workflowCommand('standard', 'content-with-standard', { team: 't1', research: true }, { ...deps, post })).toBe(0);
      expect(out.join('\n')).toContain('Asked Ella to put the standard pack together.');
    });

    it('points a held-back run at the standard', async () => {
      const post = jest.fn(async (..._args: any[]) => ({ status: 409, body: { success: false, code: 'standard-not-ready', error: 'The team "Marketing" has no confirmed standard for this workflow yet.' } }));
      expect(await workflowCommand('run', 'content-with-standard', { team: 't1', input: ['topic=x'] }, { ...deps, post })).toBe(1);
      expect(out.join('\n')).toContain('See what is missing: crewly workflow standard content-with-standard --team t1');
    });
  });
});
