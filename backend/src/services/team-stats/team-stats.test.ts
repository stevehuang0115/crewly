import { buildTeamStats, type StatsDecision, type StatsWorkItem } from './team-stats.js';

const NOW = new Date(2026, 11, 20, 15, 0, 0); // Dec 20 2026, local
const at = (month: number, day: number, hour = 10): string => new Date(2026, month - 1, day, hour).toISOString();
const team = { id: 't1', name: 'Marketing', createdAt: at(9, 1), sessions: ['team-ella', 'team-dana'] };

const task = (finished: string | null, over: Partial<StatsWorkItem> = {}): StatsWorkItem => ({
  type: 'delegate',
  status: finished ? 'verified' : 'queued',
  target: 'team-dana',
  createdAt: finished ?? at(12, 19),
  ...(finished ? { completedAt: finished } : {}),
  ...over,
});
const card = (resolved: string | null, over: Partial<StatsDecision> = {}): StatsDecision => ({
  teamId: 't1',
  asker: 'team-ella',
  createdAt: resolved ?? at(12, 19),
  ...(resolved ? { resolvedAt: resolved, answeredBy: 'U1', answeredVia: 'button' } : {}),
  ...over,
});

describe('buildTeamStats', () => {
  it('compares the last days with what is on record before them', () => {
    const workItems = [
      // recent 30 days: Nov 21 – Dec 20
      ...[1, 2, 3, 4, 5, 6].map((d) => task(at(12, d))),
      // before: Oct 10 – Nov 20
      task(at(10, 10)),
      task(at(11, 5)),
      task(at(11, 20, 23)),
    ];
    const decisions = [card(at(12, 2)), card(at(12, 3), { answeredVia: 'reply' }), card(at(10, 10)), card(at(11, 1)), card(at(11, 2)), card(at(11, 3))];
    const stats = buildTeamStats({ team, workItems, decisions, now: NOW });
    expect(stats.recent).toEqual({ from: '2026-11-21', to: '2026-12-20', days: 30, tasksFinished: 6, tasksPerDay: 0.2, ownerAnswers: 2, ownerAnswersPerTask: 0.33, ratioFrom: '2026-11-21' });
    expect(stats.before).toEqual({ from: '2026-10-10', to: '2026-11-20', days: 42, tasksFinished: 3, tasksPerDay: 0.1, ownerAnswers: 4, ownerAnswersPerTask: 1.33, ratioFrom: '2026-10-10' });
    expect(stats.byMonth).toEqual([
      { month: '2026-10', tasksFinished: 1, ownerAnswers: 1 },
      { month: '2026-11', tasksFinished: 2, ownerAnswers: 3 },
      { month: '2026-12', tasksFinished: 6, ownerAnswers: 2 },
    ]);
    expect(stats.records).toEqual({ tasksFrom: '2026-10-10', ownerAnswersFrom: '2026-10-10' });
    expect(stats.team).toEqual({ id: 't1', name: 'Marketing', createdAt: at(9, 1) });
  });

  it('counts only this team, only finished tasks, and only answers the owner gave', () => {
    const workItems = [
      task(at(12, 10)),
      task(at(12, 10), { target: 'someone-else', metadata: { teamId: 't1' } }),
      task(at(12, 10), { target: 'other-team-bo' }),
      task(at(12, 10), { type: 'review' }),
      task(at(12, 10), { status: 'rejected' }),
      task(null),
    ];
    const decisions = [
      card(at(12, 10)),
      card(at(12, 10), { answeredVia: 'deadline', answeredBy: undefined }),
      card(at(12, 10), { teamId: 't2', asker: 'other-team-bo' }),
      card(at(12, 10), { teamId: undefined }),
      card(null),
    ];
    const { recent } = buildTeamStats({ team, workItems, decisions, now: NOW });
    expect(recent.tasksFinished).toBe(2);
    expect(recent.ownerAnswers).toBe(2);
  });

  it('takes the per-task ratio over the days card records cover, and gives none where they cover under half', () => {
    const workItems = [task(at(10, 10)), task(at(11, 22)), task(at(12, 10))];
    const decisions = [card(at(11, 25)), card(at(12, 10))];
    const stats = buildTeamStats({ team, workItems, decisions, now: NOW, days: 30 });
    expect(stats.before).toMatchObject({ ownerAnswersPerTask: null, ratioFrom: null });
    // Cards start Nov 25, the period Nov 21: the Nov 22 task is left out of the ratio, not of the count.
    expect(stats.recent).toMatchObject({ tasksFinished: 2, ownerAnswers: 2, ownerAnswersPerTask: 2, ratioFrom: '2026-11-25' });
    // 60 days back, cards cover 26 of them: no ratio.
    expect(buildTeamStats({ team, workItems, decisions, now: NOW, days: 60 }).recent).toMatchObject({ ownerAnswersPerTask: null, ratioFrom: null });
    expect(stats.notes.join('\n')).toMatch(/Task records start on 2026-10-10; the team was created on 2026-09-01/);
    expect(stats.notes.join('\n')).toMatch(/Decision cards are kept about 30 days: records start on 2026-11-25/);
    expect(stats.notes.join('\n')).toMatch(/Hours spent by the owner are not recorded/);
  });

  it('a team with nothing on record has zeros and no earlier period', () => {
    const stats = buildTeamStats({ team: { ...team, createdAt: undefined }, workItems: [], decisions: [], now: NOW, days: 7 });
    expect(stats.recent).toEqual({ from: '2026-12-14', to: '2026-12-20', days: 7, tasksFinished: 0, tasksPerDay: 0, ownerAnswers: 0, ownerAnswersPerTask: null, ratioFrom: null });
    expect(stats.before).toBeNull();
    expect(stats.records).toEqual({ tasksFrom: null, ownerAnswersFrom: null });
    expect(stats.team.createdAt).toBeNull();
  });

  it('keeps the period within 1 to 365 days', () => {
    expect(buildTeamStats({ team, workItems: [], decisions: [], now: NOW, days: 0 }).recent.days).toBe(1);
    expect(buildTeamStats({ team, workItems: [], decisions: [], now: NOW, days: 9999 }).recent.days).toBe(365);
  });
});
