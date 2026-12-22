import { workflowWait, WORKFLOW_WAIT, WORKFLOW_WAIT_EXIT, type WorkflowWaitDeps } from './workflow-wait.js';

interface World {
  decisions: Array<Record<string, unknown>>;
  runs: Array<Record<string, unknown>>;
  views: Record<string, string>;
  down: boolean;
}

function setup(world: World, onPoll?: (n: number) => void) {
  const lines: string[] = [];
  const clock = { now: 0 };
  let polls = 0;
  const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }));
  const deps: WorkflowWaitDeps = {
    print: (line) => void lines.push(line),
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
      polls += 1;
      onPoll?.(polls);
    },
    fetch: async (apiPath) => {
      if (world.down) throw new Error('connect ECONNREFUSED');
      if (apiPath === '/api/decisions') return json(world.decisions);
      if (apiPath === '/api/workflows/runs') return json(world.runs);
      if (apiPath === '/api/teams') return json([{ id: 't1', name: 'Team', members: [{ name: 'Lead', sessionName: 's-lead' }] }]);
      const run = /^\/api\/workflows\/runs\/(.+)$/.exec(apiPath);
      if (run) return json({ state: world.views[run[1]] ?? 'running' });
      return new Response('{}', { status: 404 });
    },
  };
  return { deps, lines, clock };
}

const decision = (id: string) => ({ id, status: 'open', question: `Question ${id}?`, options: [], asker: 's-lead', teamId: 't1' });
const RUN = { runId: 'r1', workflowId: 'build-and-review', workflowName: 'Build and review', teamId: 't1', startedAt: '2026-12-21T00:00:00.000Z' };

describe('crewly workflow wait', () => {
  it('ends when a new decision arrives; what was already waiting does not end it', async () => {
    const world: World = { decisions: [decision('D-1')], runs: [], views: {}, down: false };
    const { deps, lines, clock } = setup(world, (n) => {
      if (n === 3) world.decisions.push(decision('D-2'));
    });
    await expect(workflowWait(undefined, {}, deps)).resolves.toBe(WORKFLOW_WAIT_EXIT.CHANGED);
    expect(lines).toEqual(['Decision D-2 from Lead: Question D-2?', 'Read it with crewly_inbox.']);
    expect(clock.now).toBe(3 * WORKFLOW_WAIT.POLL_MS);
  });

  it('ends when the run it watches finishes', async () => {
    const world: World = { decisions: [], runs: [RUN], views: { r1: 'running' }, down: false };
    const { deps, lines } = setup(world, (n) => {
      if (n === 2) world.views.r1 = 'done';
    });
    await expect(workflowWait('r1', {}, deps)).resolves.toBe(WORKFLOW_WAIT_EXIT.CHANGED);
    expect(lines[0]).toBe('Run r1 of "Build and review" is done');
  });

  it('gives up after the timeout', async () => {
    const { deps, lines, clock } = setup({ decisions: [], runs: [], views: {}, down: false });
    await expect(workflowWait(undefined, { timeout: '2' }, deps)).resolves.toBe(WORKFLOW_WAIT_EXIT.TIMED_OUT);
    expect(lines).toEqual(['Nothing new for the owner in 2 minutes.']);
    expect(clock.now).toBe(120_000);
  });

  it('says so at once when the backend is not there, and rides out a short outage', async () => {
    const down = setup({ decisions: [], runs: [], views: {}, down: true });
    await expect(workflowWait(undefined, {}, down.deps)).resolves.toBe(WORKFLOW_WAIT_EXIT.UNREACHABLE);
    expect(down.lines[0]).toContain('not reachable');

    const world: World = { decisions: [], runs: [], views: {}, down: false };
    const blip = setup(world, (n) => {
      world.down = n >= 1 && n <= 3;
      if (n === 5) world.decisions.push(decision('D-9'));
    });
    await expect(workflowWait(undefined, {}, blip.deps)).resolves.toBe(WORKFLOW_WAIT_EXIT.CHANGED);

    const gone: World = { decisions: [], runs: [], views: {}, down: false };
    const lost = setup(gone, () => {
      gone.down = true;
    });
    await expect(workflowWait(undefined, {}, lost.deps)).resolves.toBe(WORKFLOW_WAIT_EXIT.UNREACHABLE);
  });
});
