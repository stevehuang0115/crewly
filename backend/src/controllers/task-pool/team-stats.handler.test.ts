import { teamStatsFor, type TeamStatsDeps } from './team-stats.handler.js';

const NOW = new Date(2026, 11, 20, 15, 0, 0);
const iso = (day: number): string => new Date(2026, 11, day, 10).toISOString();

const deps = (): TeamStatsDeps => ({
  teams: async () => [
    { id: 't1', name: 'Marketing', createdAt: iso(1), members: [{ sessionName: 'team-ella' }, { sessionName: 'team-dana' }, {}] },
    { id: 't2', name: 'App', members: [{ sessionName: 'dev-ann' }] },
  ],
  workItems: async () => [
    { type: 'delegate', status: 'verified', target: 'team-dana', createdAt: iso(2), completedAt: iso(3) },
    { type: 'delegate', status: 'done', target: 'dev-ann', createdAt: iso(2), completedAt: iso(3) },
  ],
  decisions: async () => [{ teamId: 't1', asker: 'team-ella', createdAt: iso(2), resolvedAt: iso(4), answeredBy: 'U1', answeredVia: 'button' }],
  now: () => NOW,
});

describe('teamStatsFor', () => {
  it("answers for the caller's own team when none is named", async () => {
    const out = await teamStatsFor('team-ella', {}, deps());
    expect(out).toMatchObject({ status: 200, stats: { team: { id: 't1', name: 'Marketing' }, recent: { days: 30, tasksFinished: 1, ownerAnswers: 1 } } });
  });

  it('finds a team by id or by name, whoever asks', async () => {
    expect(await teamStatsFor(undefined, { team: 't2' }, deps())).toMatchObject({ status: 200, stats: { team: { name: 'App' }, recent: { tasksFinished: 1, ownerAnswers: 0 } } });
    expect(await teamStatsFor('team-ella', { team: 'app', days: '7' }, deps())).toMatchObject({ status: 200, stats: { team: { id: 't2' }, recent: { days: 7 } } });
  });

  it('says which teams exist when it cannot tell which one is meant', async () => {
    expect(await teamStatsFor(undefined, {}, deps())).toEqual({ status: 400, error: 'Which team? Pass --team <name or id>. Teams: Marketing, App.' });
    expect(await teamStatsFor('team-ella', { team: 'Sales' }, deps())).toEqual({ status: 404, error: 'No team "Sales". Teams: Marketing, App.' });
  });

  it('refuses a days value that is not a whole number of days', async () => {
    for (const days of ['0', '-3', '2.5', 'soon']) {
      expect(await teamStatsFor('team-ella', { days }, deps())).toEqual({ status: 400, error: 'days must be a whole number of days, 1 or more (default 30).' });
    }
  });
});
