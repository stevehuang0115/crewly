import type { OwnerDecision } from '../../types/decision.types.js';
import {
  STANDARD_CARD_DEADLINE_MS,
  askOwnerAboutStandard,
  onStandardCardSettled,
  readStandardCardKey,
  standardCard,
  standardCardKey,
  type StandardCardDeps,
  type StandardCardInput,
} from './workflow-standard-card.js';
import { contentWorkflowV2 } from './workflow-test-fixtures.js';
import type { WorkflowStandardState } from './workflow.types.js';

describe('the owner\'s card for a standard pack', () => {
  const def = contentWorkflowV2();
  const input: StandardCardInput = {
    workflowId: def.id,
    workflowName: 'Content with a standard',
    teamId: 'team-content',
    version: 3,
    by: 'team-ella',
    criteria: ['Opening hook (40)', 'Proof (60)'],
    exemplars: 3,
    anchors: 2,
  };
  const stateOf = (state: WorkflowStandardState['state'], version: number): WorkflowStandardState => ({ state, canRun: state === 'ready', problems: [], pack: { version } as never });
  const decision = (over: Partial<OwnerDecision>): OwnerDecision =>
    ({
      id: 'D-9',
      kind: 'workflow_standard',
      status: 'resolved',
      system: { key: standardCardKey('team-content', def.id, 3) },
      options: [
        { key: 'a', label: 'Confirm' },
        { key: 'b', label: 'Not yet' },
      ],
      chosenKey: 'a',
      ...over,
    }) as OwnerDecision;

  let asked: Array<Parameters<StandardCardDeps['ask']>[0]>;
  let cancelled: Array<{ matches: (d: OwnerDecision) => boolean; note: string }>;
  let confirm: jest.Mock;
  let state: WorkflowStandardState;
  let deps: StandardCardDeps;

  beforeEach(() => {
    asked = [];
    cancelled = [];
    state = stateOf('draft', 3);
    confirm = jest.fn(async () => stateOf('ready', 3));
    deps = {
      ask: async (a) => void asked.push(a),
      cancelWhere: async (matches, note) => {
        cancelled.push({ matches, note });
        return 0;
      },
      workflow: async (id) => (id === def.id ? def : undefined),
      state: async () => state,
      confirm,
      teamName: async () => 'Content',
      now: () => new Date('2026-12-28T12:00:00.000Z'),
    };
  });

  it('reads its key back', () => {
    expect(standardCardKey('team-content', 'wf', 3)).toBe('team-content/wf@3');
    expect(readStandardCardKey('team-content/wf@3')).toEqual({ teamId: 'team-content', workflowId: 'wf', version: 3 });
    expect(readStandardCardKey('wf@3')).toBeNull();
    expect(readStandardCardKey(undefined)).toBeNull();
  });

  it('says what work is judged on and that runs wait for the answer', () => {
    const card = standardCard({ ...input, teamName: 'Content' });
    expect(card.title).toBe('Standard for Content with a standard · Content');
    expect(card.question).toBe('Is this what "good" means when Content runs Content with a standard?');
    expect(card.body).toEqual([
      '*Judged on:* Opening hook (40) · Proof (60)',
      '*Measured against:* 3 good examples, and 2 with a known score that every judge must score correctly before its verdicts count.',
      'Put together by team-ella (version 3). Until you confirm, Content cannot run this workflow.',
    ]);
    expect(card.options).toEqual(['Confirm — runs may start', 'Not yet — the team works on it again']);
    expect(card.default).toBe('Not yet');
    const many = standardCard({ ...input, criteria: Array.from({ length: 11 }, (_, i) => `c${i}`) });
    expect(many.body[0]).toBe('*Judged on:* c0 · c1 · c2 · c3 · c4 · c5 · c6 · c7 · and 3 more');
  });

  it('asks once per pack: cards about earlier versions are withdrawn first', async () => {
    await askOwnerAboutStandard(deps, input);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ key: `team-content/${def.id}@3`, title: 'Standard for Content with a standard · Content', default: 'Not yet' });
    expect(asked[0].deadline.getTime()).toBe(new Date('2026-12-28T12:00:00.000Z').getTime() + STANDARD_CARD_DEADLINE_MS);
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].note).toBe('a newer version of the pack (version 3) was saved');
    expect(cancelled[0].matches(decision({ system: { key: `team-content/${def.id}@2` } }))).toBe(true);
    expect(cancelled[0].matches(decision({ system: { key: `team-other/${def.id}@2` } }))).toBe(false);
    expect(cancelled[0].matches(decision({ kind: 'goal_key_results' }))).toBe(false);
  });

  it('confirms the pack only on "Confirm", and only the version the card was about', async () => {
    expect(await onStandardCardSettled(deps, decision({}))).toBe('confirmed');
    expect(confirm).toHaveBeenCalledWith(def, 'team-content', 'owner');

    confirm.mockClear();
    expect(await onStandardCardSettled(deps, decision({ chosenKey: 'b' }))).toBe('declined');
    expect(await onStandardCardSettled(deps, decision({ status: 'defaulted' as never }))).toBe('declined');
    expect(await onStandardCardSettled(deps, decision({ status: 'cancelled' as never }))).toBe('declined');
    state = stateOf('draft', 4);
    expect(await onStandardCardSettled(deps, decision({}))).toBe('outdated');
    state = stateOf('incomplete', 3);
    expect(await onStandardCardSettled(deps, decision({}))).toBe('outdated');
    state = stateOf('ready', 3);
    expect(await onStandardCardSettled(deps, decision({}))).toBe('confirmed');
    expect(await onStandardCardSettled(deps, decision({ system: { key: 'team-content/gone@3' } }))).toBe('unknown');
    expect(await onStandardCardSettled(deps, decision({ system: { key: 'nonsense' } }))).toBe('unknown');
    expect(confirm).not.toHaveBeenCalled();
  });
});
