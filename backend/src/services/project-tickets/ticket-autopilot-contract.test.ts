/**
 * Tests for the goal contract: where a goal stands from its key results.
 */
import type { KeyResult } from '../../types/v2/key-result.types.js';
import {
  buildGoalContract,
  contractProgressSignature,
  contractTicketRejection,
  goalReachedMessage,
  keyResultsCard,
  namesKeyResult,
  renderContractForBrief,
  renderKeyResultsAsk,
  viewContract,
} from './ticket-autopilot-contract.js';

const HOW = 'Plausible, /feed, unique visitors over the last 7 days';

function kr(id: string, extra: Partial<KeyResult> = {}): KeyResult {
  return {
    id,
    missionId: 'goal-1',
    title: `Result ${id}`,
    metricType: 'number',
    baseline: 0,
    target: 100,
    current: 0,
    unit: 'visitors',
    status: 'not_started',
    measurementSource: 'manual',
    linkedWorkItemIds: [],
    measurements: [],
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    ...extra,
  };
}
const verified = (id: string, extra: Partial<KeyResult> = {}): KeyResult => kr(id, { verification: { kind: 'metric', how: HOW }, ...extra });
const confirmed = (id: string, extra: Partial<KeyResult> = {}): KeyResult =>
  verified(id, { confirmed: { by: 'owner', at: '2026-12-28T01:00:00.000Z', target: extra.target ?? 100, how: HOW }, ...extra });
const measured = (value: number, by?: string) => ({ current: value, measurements: [{ value, measuredAt: '2026-12-28T02:00:00.000Z', source: 'measure-kr-skill', ...(by ? { by } : {}) }] });
const goal = (krs: KeyResult[], tickets: Array<{ description?: string; assignee?: string }> = []) =>
  viewContract([buildGoalContract({ id: 'goal-1', objective: 'Grow the feed' }, krs, tickets)]);

describe('the state of a contract', () => {
  it('none without a goal, needs-key-results with a goal and no key result', () => {
    expect(viewContract([]).state).toBe('none');
    expect(goal([]).state).toBe('needs-key-results');
  });

  it('needs-verification while a key result does not say how it is accepted, then needs-confirmation', () => {
    expect(goal([kr('aaaaaaaa-1'), verified('bbbbbbbb-1')]).state).toBe('needs-verification');
    const view = goal([verified('aaaaaaaa-1'), verified('bbbbbbbb-1')]);
    expect(view.state).toBe('needs-confirmation');
    expect(view.unconfirmed).toHaveLength(2);
    expect(view.next).toBeUndefined();
  });

  it('active with a confirmed key result short of its target; the furthest behind comes first', () => {
    const view = goal([confirmed('aaaaaaaa-1', measured(60, 'ce-qa')), confirmed('bbbbbbbb-1', measured(20, 'ce-qa')), verified('cccccccc-1')]);
    expect(view.state).toBe('active');
    expect(view.open.map((k) => k.shortId)).toEqual(['bbbbbbbb', 'aaaaaaaa']);
    expect(view.next?.shortId).toBe('bbbbbbbb');
    expect(view.unconfirmed.map((k) => k.shortId)).toEqual(['cccccccc']);
  });

  it('reached only when every confirmed key result is; unconfirmed ones do not hold it back', () => {
    expect(goal([confirmed('aaaaaaaa-1', measured(100, 'owner')), confirmed('bbbbbbbb-1', measured(99, 'owner'))]).state).toBe('active');
    expect(goal([confirmed('aaaaaaaa-1', measured(100, 'owner')), confirmed('bbbbbbbb-1', measured(140, 'ce-qa')), verified('cccccccc-1')]).state).toBe('reached');
  });

  it('a changed target or a changed acceptance voids the confirmation', () => {
    const base = confirmed('aaaaaaaa-1', measured(100, 'owner'));
    expect(goal([{ ...base, target: 50 }]).confirmed).toHaveLength(0);
    expect(goal([{ ...base, verification: { kind: 'metric', how: 'I looked at it' } }]).confirmed).toHaveLength(0);
    expect(goal([base]).confirmed).toHaveLength(1);
  });
});

describe('who measured', () => {
  const ticket = { description: 'Metric: KR aaaaaaaa: +40 visitors\n\nWhy.', assignee: 'ce-dev' };

  it('a measurement by the member who worked on the key result does not count', () => {
    const view = goal([confirmed('aaaaaaaa-1', measured(100, 'ce-dev'))], [ticket]);
    expect(view.confirmed[0]).toMatchObject({ atTarget: true, selfMeasured: true, reached: false, measuredBy: 'ce-dev' });
    expect(view.state).toBe('active');
  });

  it('the same value measured by someone else, or by the owner, counts', () => {
    expect(goal([confirmed('aaaaaaaa-1', measured(100, 'ce-qa'))], [ticket]).state).toBe('reached');
    expect(goal([confirmed('aaaaaaaa-1', measured(100, 'owner'))], [ticket]).state).toBe('reached');
  });

  it('a worker on another key result may measure this one', () => {
    const other = { description: 'Metric: KR bbbbbbbb: +1', assignee: 'ce-dev' };
    expect(goal([confirmed('aaaaaaaa-1', measured(100, 'ce-dev'))], [other]).state).toBe('reached');
  });

  it('a value nobody known measured does not count: written straight on, or measured without an identity', () => {
    const written = goal([confirmed('aaaaaaaa-1', { current: 100 })]);
    expect(written.confirmed[0]).toMatchObject({ atTarget: true, unmeasured: true, reached: false });
    expect(goal([confirmed('aaaaaaaa-1', measured(100))]).state).toBe('active');
    // An older measurement by someone else does not vouch for a value changed since.
    const stale = confirmed('aaaaaaaa-1', { current: 100, measurements: [{ value: 40, measuredAt: '2026-12-28T02:00:00.000Z', source: 'x', by: 'ce-qa' }] });
    expect(goal([stale]).state).toBe('active');
  });
});

describe('naming a key result', () => {
  const k = { id: '1a2b3c4d-0000-4000-8000-000000000000', title: 'Weekly /feed visitors' };

  it('by short id, whole id or title, whatever the case', () => {
    expect(namesKeyResult('KR 1a2b3c4d: +80 visitors', k)).toBe(true);
    expect(namesKeyResult('kr 1A2B3C4D → +80', k)).toBe(true);
    expect(namesKeyResult(`${k.id} +80`, k)).toBe(true);
    expect(namesKeyResult('weekly /feed   visitors → +80', k)).toBe(true);
  });

  it('not by something else', () => {
    expect(namesKeyResult('returning visitors → +5%', k)).toBe(false);
    expect(namesKeyResult('', k)).toBe(false);
    expect(namesKeyResult(undefined, k)).toBe(false);
  });
});

describe('what the driver reads', () => {
  it('an active contract lists the confirmed key results, how each is accepted, and the one to plan toward', () => {
    const view = goal([confirmed('aaaaaaaa-1', measured(60, 'ce-qa')), confirmed('bbbbbbbb-1', measured(20, 'ce-qa')), verified('cccccccc-1')]);
    const text = renderContractForBrief(view).join('\n');
    expect(text).toContain('## Key results: what "done" is');
    expect(text).toContain('**Grow the feed**');
    expect(text).toContain('- `KR aaaaaaaa` Result aaaaaaaa-1 · 60 → 100 visitors (60%)');
    expect(text).toContain(`accepted by (metric): ${HOW}`);
    expect(text).toContain('**Plan toward `KR bbbbbbbb` first: it is the furthest behind.**');
    expect(text).toContain('--metric "KR bbbbbbbb: <expected effect>"');
    expect(text).toContain("1 more key result is waiting for the owner's confirmation and does not count yet.");
    expect(text).not.toContain('cccccccc-1 ·');
  });

  it('says so when a key result is at target on its own worker\'s measurement, or on nobody\'s', () => {
    const view = goal(
      [confirmed('aaaaaaaa-1', measured(100, 'ce-dev')), confirmed('bbbbbbbb-1', { current: 100 })],
      [{ description: 'Metric: KR aaaaaaaa: done', assignee: 'ce-dev' }],
    );
    const text = renderContractForBrief(view).join('\n');
    expect(text).toContain('`KR aaaaaaaa` Result aaaaaaaa-1 · at target, but measured by someone who worked on it');
    expect(text).toContain('`KR bbbbbbbb` Result bbbbbbbb-1 · at target, but nobody measured it (use measure-kr)');
    expect(text).toContain('Measured by its own worker: `KR aaaaaaaa`.');
  });

  it('without confirmed key results it asks for them first, with the command, and shows what is drafted', () => {
    const none = renderKeyResultsAsk({ projectId: 'p-ce', state: 'needs-key-results', goals: [] }).join('\n');
    expect(none).toContain('## First: key results');
    expect(none).toContain('**Propose them before you open any ticket.**');
    expect(none).toContain('key-results --project p-ce --json');
    expect(none).not.toContain('Already drafted');
    const view = goal([kr('aaaaaaaa-1'), verified('bbbbbbbb-1')]);
    const drafted = renderKeyResultsAsk({ projectId: 'p-ce', state: view.state, goals: view.goals }).join('\n');
    expect(drafted).toContain('- Result aaaaaaaa-1 · 0 → 100 visitors (0%) · **does not say how it is accepted**');
    expect(drafted).toContain(`- Result bbbbbbbb-1 · 0 → 100 visitors (0%) · accepted by (metric): ${HOW}`);
    const waiting = goal([verified('aaaaaaaa-1')]);
    expect(renderKeyResultsAsk({ projectId: 'p-ce', state: waiting.state, goals: waiting.goals }).join('\n')).toContain('These are waiting for the owner.');
  });

  it('a refused ticket is told which key results are open', () => {
    const view = goal([confirmed('aaaaaaaa-1', measured(60, 'ce-qa')), confirmed('bbbbbbbb-1', measured(100, 'ce-qa'))]);
    const msg = contractTicketRejection('  Feed   card 9 ', view);
    expect(msg).toContain('Ticket "Feed card 9" was not created');
    expect(msg).toContain('--metric "KR <id>: <expected effect>"');
    expect(msg).toContain('Open key results: KR aaaaaaaa (Result aaaaaaaa-1).');
  });
});

describe('what the owner reads', () => {
  it('the card names each key result, its numbers and how it is accepted', () => {
    const view = goal([verified('aaaaaaaa-1', { baseline: 120, target: 400 })]);
    const card = keyResultsCard('CE', 'Grow the feed', 'ce-owen', view.unconfirmed);
    expect(card.title).toBe('Key results for CE');
    expect(card.question).toBe('ce-owen proposes 1 key result for "Grow the feed". Confirm them as what "done" means?');
    expect(card.body).toEqual([`*Result aaaaaaaa-1*: 120 → 400 visitors\n_Accepted by_ (metric): ${HOW}`]);
  });

  it('the goal-reached message lists the values and who measured them', () => {
    const view = goal([confirmed('aaaaaaaa-1', measured(120, 'ce-qa'))]);
    const msg = goalReachedMessage('CE', view);
    expect(msg).toContain('Every key result you confirmed for CE is reached:');
    expect(msg).toContain('• Result aaaaaaaa-1: 120 visitors (target 100), measured by ce-qa');
    expect(msg).toContain('Close the goal if you agree, or set a new one.');
  });

  it('the progress signature changes only when a confirmed value does', () => {
    const a = contractProgressSignature(goal([confirmed('aaaaaaaa-1', measured(60, 'ce-qa')), verified('bbbbbbbb-1')]));
    const same = contractProgressSignature(goal([confirmed('aaaaaaaa-1', measured(60, 'owner')), verified('bbbbbbbb-1', { current: 5 })]));
    const moved = contractProgressSignature(goal([confirmed('aaaaaaaa-1', measured(61, 'ce-qa'))]));
    expect(a).toBe('aaaaaaaa:60');
    expect(same).toBe(a);
    expect(moved).not.toBe(a);
  });
});
