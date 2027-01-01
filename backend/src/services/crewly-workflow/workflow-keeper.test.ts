import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { backStepOf, checkEnvOf, decideHandIn, flowOf, nextStepsOf, passScoreOf, runCheckCommand, runStepChecks, stepMessage, type StepProgress } from './workflow-keeper.js';
import { WorkflowRunError, WorkflowRunService, type WorkflowRunDeps } from './workflow-run.service.js';
import { buildWorkflowRunView } from './workflow-run-view.js';
import { contentTeam, contentWorkflow } from './workflow-test-fixtures.js';
import { validateWorkflow } from './workflow-validator.js';
import type { WorkflowDefinition } from './workflow.types.js';

/** The content workflow with its steps kept by Crewly, and one check on the draft. */
function kept(change: (def: WorkflowDefinition) => void = () => undefined): WorkflowDefinition {
  const def = contentWorkflow();
  def.flow = 'kept';
  def.steps[1].checks = [
    { id: 'exists', run: 'test -f draft.md', says: 'The draft file is there' },
    { id: 'long-enough', run: 'wc -c draft.md', says: 'The draft is long enough' },
  ];
  change(def);
  return def;
}

const working: StepProgress = { state: 'working', attempts: 0, sentBack: 0 };
const done: StepProgress = { state: 'done', attempts: 1, sentBack: 0 };

describe('the rules of a kept workflow', () => {
  it('reads who keeps the flow, the next step, the score a step needs and where work goes back', () => {
    const def = kept();
    expect(flowOf(contentWorkflow())).toBe('brief');
    expect(flowOf(def)).toBe('kept');
    expect(nextStepsOf(def, 'plan')).toEqual(['write']);
    expect(nextStepsOf(def, 'judge')).toEqual([]);
    expect(passScoreOf(def, def.steps[2])).toBe(80);
    expect(passScoreOf(def, def.steps[1])).toBeUndefined();
    expect(passScoreOf(def, { ...def.steps[1], gate: { minScore: 7 } })).toBe(7);
    expect(backStepOf(def, def.steps[2])).toBe('write');
    expect(backStepOf(def, { ...def.steps[2], backTo: 'plan' })).toBe('plan');
  });

  it('refuses a step that is not open, and says which one is', () => {
    const def = kept();
    const base = { def, outputs: { draft: 'draft.md' }, checks: [], roundsUsed: 0 };
    expect(decideHandIn({ ...base, stepId: 'write', progress: { plan: working } })).toEqual({ kind: 'refuse', reason: 'The write step is not open yet: the open step is plan' });
    expect(decideHandIn({ ...base, stepId: 'plan', progress: { plan: done, write: working } })).toMatchObject({ kind: 'refuse', reason: expect.stringContaining('already passed') });
    expect(decideHandIn({ ...base, stepId: 'nope', progress: {} }).kind).toBe('refuse');
    expect(decideHandIn({ ...base, stepId: 'write', progress: { write: working }, waitingOwner: 'judge' }).kind).toBe('refuse');
  });

  it('asks the cheap questions first: what is missing, then the checks, then the score', () => {
    const def = kept();
    const at = { def, stepId: 'judge', progress: { plan: done, write: done, judge: working }, roundsUsed: 0 };
    expect(decideHandIn({ ...at, outputs: { scorecard: 's.md' }, checks: [], score: 95 })).toMatchObject({ kind: 'send-back', reason: expect.stringContaining('topFixes') });
    const outputs = { scorecard: 's.md', topFixes: 'f.md' };
    expect(decideHandIn({ ...at, outputs, checks: [{ id: 'c', ok: false, says: 'It parses' }], score: 95 })).toMatchObject({ kind: 'send-back', reason: 'A check did not pass: It parses' });
    expect(decideHandIn({ ...at, outputs, checks: [] })).toMatchObject({ kind: 'send-back', reason: expect.stringContaining('with a score') });
    expect(decideHandIn({ ...at, outputs, checks: [], score: 80 })).toEqual({ kind: 'pass' });
    expect(decideHandIn({ ...at, outputs, checks: [], score: 79 })).toEqual({ kind: 'rework', backTo: 'write', round: 1, reason: 'Scored 79, below the 80 it needs' });
    expect(decideHandIn({ ...at, outputs, checks: [], score: 79, roundsUsed: 3 })).toMatchObject({ kind: 'exhausted', outcome: 'escalate' });
  });

  it('runs checks in order and stops at the first that fails', async () => {
    const ran: string[] = [];
    const results = await runStepChecks(kept().steps[1].checks ?? [], {
      cwd: '/tmp',
      env: {},
      run: async (command) => {
        ran.push(command);
        return { code: 1, tail: 'no such file', timedOut: false };
      },
    });
    expect(ran).toEqual(['test -f draft.md']);
    expect(results).toEqual([{ id: 'exists', ok: false, says: 'The draft file is there', seconds: 0, tail: 'no such file' }]);
  });

  it('really runs a command in the folder, with the run and the outputs in its environment', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'crewly-step-check-'));
    try {
      const env = checkEnvOf({ runId: 'r1', stepId: 'write', outputs: { draft: 'a b.md', 'top-fixes': 'x' } });
      expect(env).toEqual({ CREWLY_WORKFLOW_RUN: 'r1', CREWLY_WORKFLOW_STEP: 'write', CREWLY_OUTPUT_DRAFT: 'a b.md', CREWLY_OUTPUT_TOP_FIXES: 'x' });
      const ok = await runCheckCommand('printf "%s" "$CREWLY_OUTPUT_DRAFT" > out.txt && test "$(cat out.txt)" = "a b.md"', { cwd: folder, env, timeoutSeconds: 20 });
      expect(ok).toMatchObject({ code: 0, timedOut: false });
      const bad = await runCheckCommand('echo broken >&2; exit 3', { cwd: folder, env, timeoutSeconds: 20 });
      expect(bad).toMatchObject({ code: 3, tail: 'broken\n' });
      const slow = await runCheckCommand('sleep 5', { cwd: folder, env, timeoutSeconds: 1 });
      expect(slow.timedOut).toBe(true);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('tells a member what the step is, what is checked and the one command that moves the run on', () => {
    const def = kept();
    const text = stepMessage({ def, step: def.steps[1], runId: 'r1', command: 'crewly', carried: { assignments: 'plan.md', topic: 'T' } });
    expect(text).toContain('[workflow content-production · step write] This step is yours now.');
    expect(text).toContain('- assignments: plan.md');
    expect(text).not.toContain('- topic');
    expect(text).toContain('- The draft file is there: `test -f draft.md`');
    expect(text).toContain('`crewly workflow hand-in r1 --step write --output draft=<where it is> --note "<one line>"`');
    const again = stepMessage({ def, step: def.steps[2], runId: 'r1', command: 'for1', again: 'Scored 70' });
    expect(again).toContain('This step is open again');
    expect(again).toContain('Why it came back: Scored 70');
    expect(again).toContain('for1 workflow hand-in r1 --step judge --output scorecard=<where it is> --output topFixes=<where it is> --score <number>');
  });

  it('accepts the new fields only where Crewly keeps the flow', () => {
    const raw = kept() as unknown as Record<string, unknown>;
    expect(validateWorkflow(raw).errors).toEqual([]);
    const brief = { ...raw, flow: undefined };
    delete brief.flow;
    expect(validateWorkflow(brief).errors.map((e) => e.field)).toEqual(['steps[1].checks']);
    const def = kept((d) => {
      d.steps[2].backTo = 'judge';
      d.steps[2].gate = { minScore: 'high' as never };
      d.steps[1].checks = [{ id: 'a', run: '' }, { id: 'a', run: 'true', timeout: 99999 }];
    });
    expect(validateWorkflow(def).errors.map((e) => e.field)).toEqual(['steps[1].checks[0].run', 'steps[1].checks[1].id', 'steps[1].checks[1].timeout', 'steps[2].gate', 'steps[2].backTo']);
    expect(validateWorkflow({ ...raw, flow: 'fast' }).errors.map((e) => e.field)).toContain('flow');
    expect(validateWorkflow({ ...raw, program: { kind: 'script' } }).errors.map((e) => e.field)).toEqual(['program']);
    const program = { ...raw, flow: 'program', program: { kind: 'claude-workflow', path: 'x.js' }, steps: (raw.steps as any[]).map((s) => ({ ...s, checks: undefined })) };
    program.steps.forEach((s: any) => delete s.checks);
    expect(validateWorkflow(program).errors).toEqual([]);
  });
});

describe('a kept run', () => {
  let home: string;
  let now: Date;
  let sent: Array<{ session: string; message: string }>;
  let ran: string[];
  let failing: Set<string>;
  let service: WorkflowRunService;
  const inputs = { topic: 'Why small teams ship faster', platform: 'x-short-post' };

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'crewly-kept-runs-'));
    now = new Date('2026-12-20T12:00:00.000Z');
    sent = [];
    ran = [];
    failing = new Set();
    const requests = new Map<string, { id: string; status: string }>();
    const deps: WorkflowRunDeps = {
      getTeam: async (id) => (id === 'team-content' ? contentTeam() : undefined),
      createRequest: async () => {
        const request = { id: `req-${requests.size + 1}`, status: 'open' };
        requests.set(request.id, request);
        return request as never;
      },
      getRequest: async (id) => (requests.get(id) as never) ?? null,
      sendToAgent: async (session, message) => {
        sent.push({ session, message });
        return { success: true };
      },
      fit: { skillStatus: async (ref) => ({ ...ref, state: 'have' }) },
      runCheck: async (command) => {
        ran.push(command);
        return failing.has(command) ? { code: 1, tail: `${command}: failed`, timedOut: false } : { code: 0, tail: '', timedOut: false };
      },
      homeDir: home,
      now: () => now,
    };
    service = new WorkflowRunService(deps);
  });
  afterEach(async () => {
    service.stopDeadlineWatch();
    await rm(home, { recursive: true, force: true });
  });

  const states = async (runId: string): Promise<Record<string, string>> => {
    const run = (await service.listRuns()).find((r) => r.runId === runId);
    return Object.fromEntries(Object.entries(run?.progress ?? {}).map(([id, p]) => [id, p.state]));
  };

  it('opens the first step with the brief and nothing else', async () => {
    const { run, brief } = await service.start(kept(), 'team-content', inputs);
    expect(run).toMatchObject({ flow: 'kept', rounds: 0, outputs: inputs });
    expect(await states(run.runId)).toEqual({ plan: 'working' });
    expect(run.stepMembers?.planner).toEqual(['team-ella']);
    expect(brief).toContain('## How this run moves');
    expect(brief).toContain(`crewly workflow hand-in ${run.runId} --step plan --output assignments=<where it is>`);
    expect(sent).toHaveLength(1);
  });

  it('walks plan, write and judge in order, and nobody skips ahead', async () => {
    const def = kept();
    const { run } = await service.start(def, 'team-content', inputs);
    // The writer cannot start before the plan passed.
    await expect(service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft.md' } }, 'team-luna')).rejects.toMatchObject({ code: 'step-refused', message: 'The write step is not open yet: the open step is plan' });
    // Somebody who does not hold the position cannot hand the step in.
    await expect(service.handIn(run.runId, def, 'plan', { outputs: { assignments: 'plan.md' } }, 'team-luna')).rejects.toMatchObject({ code: 'step-refused' });
    // A hand-in that does not say where the work is does not count.
    const empty = await service.handIn(run.runId, def, 'plan', {}, 'team-ella');
    expect(empty).toMatchObject({ accepted: false, opened: [] });
    expect(empty.message).toContain('assignments');

    const plan = await service.handIn(run.runId, def, 'plan', { outputs: { assignments: 'plan.md' }, note: 'two drafts' }, 'team-ella');
    expect(plan).toMatchObject({ accepted: true, opened: ['write'] });
    expect(await states(run.runId)).toEqual({ plan: 'done', write: 'working' });
    // Crewly, not the planner, tells the writer; the writer gets what it works from.
    expect(sent[1].session).toBe('team-luna');
    expect(sent[1].message).toContain('- assignments: plan.md');
    expect(ran).toEqual([]);

    const write = await service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft.md' } }, 'team-luna');
    expect(ran).toEqual(['test -f draft.md', 'wc -c draft.md']);
    expect(write).toMatchObject({ accepted: true, opened: ['judge'] });
    expect(write.checks.map((c) => c.ok)).toEqual([true, true]);

    // The author cannot judge their own draft.
    await expect(service.handIn(run.runId, def, 'judge', { outputs: { scorecard: 's.md', topFixes: 'f.md' }, score: 95 }, 'team-luna')).rejects.toMatchObject({ code: 'step-refused', message: expect.stringContaining('Nobody judges their own work') });
    const judge = await service.handIn(run.runId, def, 'judge', { outputs: { scorecard: 's.md', topFixes: 'f.md' }, score: 86 }, 'team-lyra');
    expect(judge).toMatchObject({ accepted: true, opened: [] });
    expect(judge.message).toContain("waits for the owner's yes");
    expect(judge.run.waitingOwner).toBe('judge');
    expect((await service.view(run.runId))?.state).toBe('waiting-owner');

    const yes = await service.answerOwner(run.runId, def, 'yes');
    expect(yes.run).toMatchObject({ outcome: 'done', closedAt: '2026-12-20T12:00:00.000Z' });
    const view = await service.view(run.runId);
    expect(view?.state).toBe('done');
    expect(view?.steps.map((s) => [s.id, s.state, s.progress?.by])).toEqual([['plan', 'done', 'team-ella'], ['write', 'done', 'team-luna'], ['judge', 'done', 'team-lyra']]);
    await expect(service.handIn(run.runId, def, 'judge', {}, 'team-lyra')).rejects.toMatchObject({ code: 'run-closed' });
  });

  it('does not count a hand-in whose check fails, and does not run the dear check after a cheap one failed', async () => {
    const def = kept();
    const { run } = await service.start(def, 'team-content', inputs);
    await service.handIn(run.runId, def, 'plan', { outputs: { assignments: 'plan.md' } }, 'team-ella');
    failing.add('test -f draft.md');
    const first = await service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft.md' } }, 'team-luna');
    expect(first).toMatchObject({ accepted: false, opened: [] });
    expect(first.message).toBe('Not counted: A check did not pass: The draft file is there. The step stays open.');
    expect(first.checks).toEqual([{ id: 'exists', ok: false, says: 'The draft file is there', seconds: 0, tail: 'test -f draft.md: failed' }]);
    expect(ran).toEqual(['test -f draft.md']);
    expect(await states(run.runId)).toEqual({ plan: 'done', write: 'working' });
    failing.clear();
    const second = await service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft.md' } }, 'team-luna');
    expect(second.accepted).toBe(true);
    expect(second.run.progress?.write).toMatchObject({ attempts: 2, sentBack: 1, state: 'done' });
  });

  it('sends work below the score back to its author and counts the rounds itself', async () => {
    const def = kept((d) => {
      d.rework.maxRounds = 1;
    });
    const { run } = await service.start(def, 'team-content', inputs);
    await service.handIn(run.runId, def, 'plan', { outputs: { assignments: 'plan.md' } }, 'team-ella');
    await service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft.md' } }, 'team-luna');
    const low = await service.handIn(run.runId, def, 'judge', { outputs: { scorecard: 's.md', topFixes: 'f.md' }, score: 71, note: 'the hook is weak' }, 'team-lyra');
    expect(low).toMatchObject({ accepted: false, opened: ['write'] });
    expect(low.message).toBe('Scored 71, below the 80 it needs: the work goes back to the write step (rework round 1 of 1).');
    expect(await states(run.runId)).toEqual({ plan: 'done', write: 'working', judge: 'not-started' });
    expect(sent[sent.length - 1]).toMatchObject({ session: 'team-luna', message: expect.stringContaining('Why it came back: Scored 71, below the 80 it needs. the hook is weak') });
    // The judge cannot score again until the draft is handed in again.
    await expect(service.handIn(run.runId, def, 'judge', { outputs: { scorecard: 's.md', topFixes: 'f.md' }, score: 90 }, 'team-lyra')).rejects.toMatchObject({ code: 'step-refused' });

    await service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft2.md' } }, 'team-luna');
    const again = await service.handIn(run.runId, def, 'judge', { outputs: { scorecard: 's2.md', topFixes: 'f2.md' }, score: 74 }, 'team-lyra');
    expect(again.accepted).toBe(false);
    expect(again.message).toContain('rework round are used up');
    expect(await states(run.runId)).toMatchObject({ judge: 'stuck' });
    expect((await service.view(run.runId))?.state).toBe('stuck');
    expect(sent[sent.length - 1]).toMatchObject({ session: 'team-ella', message: expect.stringContaining('The run is held at the judge step') });
    // The owner ends it.
    const no = await service.answerOwner(run.runId, def, 'no', 'not worth another round');
    expect(no.run).toMatchObject({ outcome: 'failed', outcomeNote: 'not worth another round' });
  });

  it('lets a checklist reviewer send the work back, and only the reviewer', async () => {
    const def = kept((d) => {
      d.verifier = { agent: 'judge', step: 'judge', method: 'checklist', checks: ['It reads well'], passPolicy: 'all', independence: { notAuthor: true } };
    });
    const { run } = await service.start(def, 'team-content', inputs);
    await service.handIn(run.runId, def, 'plan', { outputs: { assignments: 'plan.md' } }, 'team-ella');
    const writer = await service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft.md' }, rejected: true }, 'team-luna');
    expect(writer).toMatchObject({ accepted: false, message: expect.stringContaining('Only the step that judges the work can send it back') });
    await service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft.md' } }, 'team-luna');
    expect(sent[sent.length - 1].message).toContain('add `--rejected`');
    const back = await service.handIn(run.runId, def, 'judge', { outputs: { scorecard: 's.md', topFixes: 'f.md' }, rejected: true, note: 'the second claim has no source' }, 'team-lyra');
    expect(back).toMatchObject({ accepted: false, opened: ['write'] });
    expect(back.message).toBe('The work was judged not in order: the work goes back to the write step (rework round 1 of 3).');
    await service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft2.md' } }, 'team-luna');
    const ok = await service.handIn(run.runId, def, 'judge', { outputs: { scorecard: 's.md', topFixes: 'f.md' } }, 'team-lyra');
    expect(ok.accepted).toBe(true);
  });

  it('does not run the commands of a workflow that came with a plugin', async () => {
    const def = kept();
    const { run } = await service.start(def, 'team-content', inputs);
    await service.handIn(run.runId, def, 'plan', { outputs: { assignments: 'plan.md' } }, 'team-ella');
    const out = await service.handIn(run.runId, def, 'write', { outputs: { draft: 'draft.md' } }, 'team-luna', { runChecks: false });
    expect(out.accepted).toBe(false);
    expect(ran).toEqual([]);
  });

  it('is not closed when its Request is marked done, and a brief run has nothing to hand in', async () => {
    const def = kept();
    const { run } = await service.start(def, 'team-content', inputs);
    now = new Date('2026-12-20T12:05:00.000Z');
    expect(await service.checkDeadlines()).toMatchObject({ closed: 0 });
    const brief = await service.start(contentWorkflow(), 'team-content', inputs);
    await expect(service.handIn(brief.run.runId, contentWorkflow(), 'plan', {}, 'team-ella')).rejects.toMatchObject({ code: 'wrong-flow' });
    await expect(service.handIn('nope', def, 'plan', {}, 'team-ella')).rejects.toBeInstanceOf(WorkflowRunError);
    expect(run.closedAt).toBeUndefined();
  });

  it('records a run that its own program walks, and shows it like any other', async () => {
    const def = kept((d) => {
      d.flow = 'program';
      d.program = { kind: 'claude-workflow', note: 'team-film-order.js in the team session' };
      delete d.steps[1].checks;
    });
    await expect(service.start(def, 'team-content', inputs)).rejects.toMatchObject({ code: 'wrong-flow' });
    await expect(service.openProgramRun(kept(), 'team-content', {}, 'cli')).rejects.toMatchObject({ code: 'wrong-flow' });
    const run = await service.openProgramRun(def, 'team-content', { title: 'Order 12:  the launch film' }, 'flopost-session');
    expect(run).toMatchObject({ flow: 'program', requestId: '', workflowName: 'Content production with a judge: Order 12: the launch film', program: 'team-film-order.js in the team session' });
    expect(sent).toEqual([]);

    await service.reportStep(run.runId, 'plan', { state: 'done', spendUsd: 0.4 }, 'flopost-session');
    await service.reportStep(run.runId, 'write', { state: 'working' }, 'flopost-session');
    await service.reportStep(run.runId, 'write', { state: 'sent-back', note: 'preflight: caption overlaps', spendUsd: 1.25 }, 'flopost-session');
    await service.reportStep(run.runId, 'write', { state: 'done', spendUsd: 2 }, 'flopost-session');
    const judged = await service.reportStep(run.runId, 'judge', { state: 'done', score: 84.5, note: 'two sets' }, 'flopost-session');
    expect(judged.progress?.write).toMatchObject({ state: 'done', attempts: 2, sentBack: 1, spendUsd: 3.25 });
    expect(judged.progress?.judge).toMatchObject({ state: 'done', score: 84.5, note: 'two sets' });
    await expect(service.reportStep(run.runId, 'render', { state: 'done' }, 'x')).rejects.toMatchObject({ code: 'bad-input' });
    await expect(service.reportStep(run.runId, 'plan', { state: 'finished' }, 'x')).rejects.toMatchObject({ code: 'bad-input' });

    // The time limit does not close it and nobody is messaged: its program says when it ends.
    now = new Date('2026-12-21T12:00:00.000Z');
    expect(await service.checkDeadlines()).toMatchObject({ closed: 0, told: 0 });
    expect((await service.view(run.runId))?.state).toBe('time-up');
    const end = await service.finishRun(run.runId, { outcome: 'done', note: 'handed over' });
    expect(end).toMatchObject({ outcome: 'done', outcomeNote: 'handed over' });
    const view = await service.view(run.runId);
    expect(view?.state).toBe('done');
    expect(view?.steps.map((s) => [s.id, s.state])).toEqual([['plan', 'done'], ['write', 'done'], ['judge', 'done']]);
    await expect(service.reportStep(run.runId, 'plan', { state: 'done' }, 'x')).rejects.toMatchObject({ code: 'run-closed' });
  });

  it('shows a kept run by its own record, not by guessing from tasks', () => {
    const run = { runId: 'r', workflowId: 'w', workflowVersion: '1', teamId: 't', requestId: 'q', decomposerSession: 's', startedAt: '2026-12-20T12:00:00.000Z', deadline: '2026-12-20T16:00:00.000Z', briefDelivered: true, flow: 'kept' as const, progress: { plan: { ...done, endedAt: '2026-12-20T12:30:00.000Z' }, write: working } };
    const steps = [{ id: 'plan', agent: 'planner', does: '' }, { id: 'write', agent: 'writer', does: '' }, { id: 'judge', agent: 'judge', does: '' }];
    const view = buildWorkflowRunView(run, steps, { id: 'q', title: 'x', status: 'done' } as never, [], undefined, []);
    expect(view.state).toBe('running');
    expect(view.steps.map((s) => s.state)).toEqual(['done', 'working', 'not-started']);
    expect(view.lastActivityAt).toBe('2026-12-20T12:30:00.000Z');
  });
});
