/**
 * Tests for the goal contract store: reading a project's key results,
 * saving a proposal and recording the owner's yes.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createKeyResult, type KeyResult } from '../../types/v2/key-result.types.js';
import { GoalContractStore, readKeyResultsProposal, type ContractKRs } from './goal-contract.store.js';

const HOW = 'Plausible, /feed, unique visitors over the last 7 days';
const one = (extra: Record<string, unknown> = {}) => ({ title: 'Weekly /feed visitors', baseline: 120, target: 400, unit: 'visitors', verify: { kind: 'metric', how: HOW }, ...extra });

describe('readKeyResultsProposal', () => {
  it('reads a clean proposal', () => {
    expect(readKeyResultsProposal({ objective: '  Grow   the feed ', keyResults: [one()] })).toEqual({
      objective: 'Grow the feed',
      keyResults: [{ title: 'Weekly /feed visitors', baseline: 120, target: 400, unit: 'visitors', verification: { kind: 'metric', how: HOW } }],
    });
  });

  it('names everything that is wrong at once', () => {
    const bad = () =>
      readKeyResultsProposal({
        keyResults: [one({ verify: undefined }), one({ baseline: 400 }), { title: 'No numbers', unit: '', verify: { kind: 'vibes', how: '' } }],
      });
    expect(bad).toThrow('The key results were not saved');
    expect(bad).toThrow('keyResults[0]: verify must be an object with kind and how');
    expect(bad).toThrow('keyResults[1].title repeats another key result');
    expect(bad).toThrow('keyResults[1]: baseline and target are the same, so it is already reached');
    expect(bad).toThrow('keyResults[2].baseline must be a number: where it is now');
    expect(bad).toThrow('keyResults[2].unit is required');
    expect(bad).toThrow('keyResults[2]: verify.kind must be one of: metric, check, workflow');
  });

  it('needs at least one and at most six; a workflow acceptance names its workflow', () => {
    expect(() => readKeyResultsProposal({ keyResults: [] })).toThrow('keyResults is required');
    expect(() => readKeyResultsProposal({ keyResults: Array.from({ length: 7 }, (_, i) => one({ title: `KR ${i}` })) })).toThrow('at most 6 key results');
    expect(() => readKeyResultsProposal({ keyResults: [one({ verify: { kind: 'workflow', how: 'The judge scores it' } })] })).toThrow('verify.workflowId is required for kind workflow');
    const ok = readKeyResultsProposal({ keyResults: [one({ verify: { kind: 'workflow', how: 'The judge scores it', workflowId: 'content-production', minScore: 80 } })] });
    expect(ok.keyResults[0].verification).toEqual({ kind: 'workflow', how: 'The judge scores it', workflowId: 'content-production', minScore: 80 });
  });
});

describe('GoalContractStore', () => {
  let dir: string;
  let byMission: Map<string, KeyResult[]>;
  let krs: ContractKRs;
  let store: GoalContractStore;
  const project = { id: 'p-ce', name: 'CE' };
  const now = new Date('2026-12-28T06:00:00.000Z');

  const mission = (id: string, extra: Record<string, unknown> = {}) =>
    fs.writeFile(
      path.join(dir, `${id}.json`),
      JSON.stringify({ id, objective: `Objective ${id}`, ownerTeamId: 't-ce', projectId: 'p-ce', status: 'active', successCriteria: [], activeProjectTaskIds: [], createdAt: '2026-12-01T00:00:00.000Z', ...extra }),
    );

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crewly-contract-'));
    byMission = new Map();
    let n = 0;
    krs = {
      listByMission: async (missionId) => byMission.get(missionId) ?? [],
      create: async (input) => {
        n += 1;
        const kr = { ...createKeyResult(input), id: `${String(n).repeat(8)}-0000` };
        byMission.set(input.missionId, [...(byMission.get(input.missionId) ?? []), kr]);
        return kr;
      },
      delete: async (missionId, krId) => {
        byMission.set(missionId, (byMission.get(missionId) ?? []).filter((k) => k.id !== krId));
        return true;
      },
      confirmForMission: async (missionId, by, only) => {
        const confirmed: KeyResult[] = [];
        const skipped: KeyResult[] = [];
        for (const kr of byMission.get(missionId) ?? []) {
          if (only && !only.includes(kr.id)) continue;
          if (!kr.verification) {
            skipped.push(kr);
            continue;
          }
          kr.confirmed = { by, at: now.toISOString(), target: kr.target, how: kr.verification.how };
          confirmed.push(kr);
        }
        return { confirmed, skipped };
      },
    };
    store = new GoalContractStore({ missionsDir: () => dir, krs: () => krs, now: () => now });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('a project with no goal in the OKR store has no contract', async () => {
    await mission('other', { projectId: 'p-other' });
    await mission('done', { status: 'completed' });
    expect((await store.viewOf(project)).state).toBe('none');
    expect((await new GoalContractStore({ missionsDir: () => path.join(dir, 'missing'), krs: () => krs }).viewOf(project)).state).toBe('none');
  });

  it('proposing on a project without a goal creates one, and needs the objective', async () => {
    const proposal = readKeyResultsProposal({ keyResults: [one()] });
    await expect(store.propose(project, proposal, 'ce-owen', 't-ce')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('objective is required') });
    const saved = await store.propose(project, { ...proposal, objective: 'Grow the feed' }, 'ce-owen', 't-ce');
    expect(saved.objective).toBe('Grow the feed');
    expect(saved.keyResults).toHaveLength(1);
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, `${saved.missionId}.json`), 'utf-8'));
    expect(onDisk).toMatchObject({ objective: 'Grow the feed', ownerTeamId: 't-ce', projectId: 'p-ce', level: 'project', status: 'active', createdBy: 'ce-owen' });
    const view = await store.viewOf(project);
    expect(view.state).toBe('needs-confirmation');
    expect(view.unconfirmed[0]).toMatchObject({ title: 'Weekly /feed visitors', baseline: 120, target: 400, confirmed: false });
  });

  it('the owner\'s yes makes the contract active; proposing again keeps what is confirmed and replaces the rest', async () => {
    await mission('goal-1');
    const first = await store.propose(project, readKeyResultsProposal({ keyResults: [one(), one({ title: 'Returning visitors', baseline: 10, target: 25, unit: '%' })] }), 'ce-owen', 't-ce');
    expect(first.missionId).toBe('goal-1');
    expect(await store.confirm('goal-1', 'owner', [first.keyResults[0].id])).toBe(1);
    let view = await store.viewOf(project);
    expect(view.state).toBe('active');
    expect(view.confirmed.map((k) => k.title)).toEqual(['Weekly /feed visitors']);
    expect(view.unconfirmed.map((k) => k.title)).toEqual(['Returning visitors']);

    const again = await store.propose(project, readKeyResultsProposal({ keyResults: [one({ target: 9999 }), one({ title: 'Videos published', baseline: 0, target: 12, unit: 'videos' })] }), 'ce-owen', 't-ce');
    // The confirmed one is untouched (its new target is ignored); the old draft is gone.
    expect(again.keyResults.map((k) => k.title)).toEqual(['Videos published']);
    view = await store.viewOf(project);
    expect(view.confirmed.map((k) => `${k.title}:${k.target}`)).toEqual(['Weekly /feed visitors:400']);
    expect(view.unconfirmed.map((k) => k.title)).toEqual(['Videos published']);
  });

  it('tells who worked on a key result from the tickets', async () => {
    await mission('goal-1');
    const saved = await store.propose(project, readKeyResultsProposal({ keyResults: [one({ baseline: 0, target: 10 })] }), 'ce-owen', 't-ce');
    await store.confirm('goal-1', 'owner');
    const kr = byMission.get('goal-1')![0];
    kr.current = 10;
    kr.measurements = [{ value: 10, measuredAt: now.toISOString(), source: 'measure-kr-skill', by: 'ce-dev' }];
    const ticket = { description: `Metric: KR ${saved.keyResults[0].id.slice(0, 8)}: +10`, assignee: 'ce-dev' };
    expect((await store.viewOf(project, [ticket])).state).toBe('active');
    expect((await store.viewOf(project, [])).state).toBe('reached');
  });

  describe('a workflow run\'s score', () => {
    let measured: Array<{ missionId: string; krId: string; value: number; source: string; note: string; by: string }>;
    const judged = (extra: Record<string, unknown> = {}) => ({ kind: 'workflow', how: 'The judge scores every video', workflowId: 'content-production', ...extra });

    beforeEach(() => {
      measured = [];
      store = new GoalContractStore({
        missionsDir: () => dir,
        krs: () => krs,
        now: () => now,
        measure: async (missionId, krId, value, source, note, by) => {
          measured.push({ missionId, krId, value, source, note, by });
          const kr = (byMission.get(missionId) ?? []).find((k) => k.id === krId)!;
          kr.current = value;
          kr.measurements.push({ value, source, note, by, measuredAt: now.toISOString() } as never);
        },
      });
    });

    it('becomes the value of a key result accepted by that workflow, and touches no other', async () => {
      await mission('goal-1');
      await store.propose(
        project,
        readKeyResultsProposal({
          keyResults: [
            one(),
            one({ title: 'Judge score of the weekly video', baseline: 60, target: 85, unit: 'points', verify: judged() }),
            one({ title: 'Other workflow', baseline: 0, target: 5, unit: 'points', verify: judged({ workflowId: 'build-and-review' }) }),
          ],
        }),
        'ce-owen',
        't-ce',
      );
      const written = await store.recordWorkflowScore(['p-ce', 'p-ce', 'p-none'], { runId: 'wr-1', workflowId: 'content-production' }, 82.5, 'ce-vera');
      expect(written.map((w) => `${w.title}=${w.value}`)).toEqual(['Judge score of the weekly video=82.5']);
      expect(measured).toEqual([{ missionId: 'goal-1', krId: written[0].krId, value: 82.5, source: 'workflow-run', note: 'run wr-1 of content-production scored 82.5', by: 'ce-vera' }]);
    });

    it('with a lowest score, counts the runs that reached it, each run once', async () => {
      await mission('goal-1');
      await store.propose(project, readKeyResultsProposal({ keyResults: [one({ title: 'Videos accepted by the judge', baseline: 0, target: 12, unit: 'videos', verify: judged({ minScore: 80 }) })] }), 'ce-owen', 't-ce');
      const run1 = { runId: 'wr-1', workflowId: 'content-production' };
      expect(await store.recordWorkflowScore(['p-ce'], run1, 79, 'ce-vera')).toEqual([]);
      expect((await store.recordWorkflowScore(['p-ce'], run1, 84, 'ce-vera')).map((w) => w.value)).toEqual([1]);
      // A second verdict on the same run does not count it again.
      expect(await store.recordWorkflowScore(['p-ce'], run1, 90, 'ce-otto')).toEqual([]);
      expect((await store.recordWorkflowScore(['p-ce'], { runId: 'wr-2', workflowId: 'content-production' }, 80, 'ce-vera')).map((w) => w.value)).toEqual([2]);
      expect(measured.map((m) => m.note)).toEqual(['run wr-1 of content-production scored 84', 'run wr-2 of content-production scored 80']);
    });
  });
});
