import { brandText } from '../../../../config/brand.js';
/**
 * Team stats: what Crewly itself has recorded about a team's work, so an
 * agent can measure a before/after number instead of asking the owner for it
 * (2026-12-20: "the before/after number only you can give").
 *
 * Pure: the caller passes the pool's work items and the decision cards.
 */

/** A work item, as far as the stats need it. */
export interface StatsWorkItem {
  type?: string;
  status?: string;
  target?: string;
  createdAt?: string;
  completedAt?: string;
  metadata?: { teamId?: unknown } | null;
}

/** A decision card, as far as the stats need it. */
export interface StatsDecision {
  teamId?: string;
  asker?: string;
  createdAt?: string;
  resolvedAt?: string;
  answeredBy?: string;
  answeredVia?: string;
}

/** The team the stats are for. */
export interface StatsTeam {
  id: string;
  name: string;
  createdAt?: string;
  /** Session names of the team's members */
  sessions: string[];
}

/** One stretch of time. */
export interface TeamStatsPeriod {
  /** First day, `YYYY-MM-DD` */
  from: string;
  /** Last day, `YYYY-MM-DD` */
  to: string;
  days: number;
  tasksFinished: number;
  /** One decimal */
  tasksPerDay: number;
  /** Decision cards the owner answered */
  ownerAnswers: number;
  /**
   * Owner answers per finished task (two decimals), both counted from
   * `ratioFrom`. Null with no finished task, or when card records cover less
   * than half of the period.
   */
  ownerAnswersPerTask: number | null;
  /** First day the ratio counts from: the period's first day, or the first day with card records when that is later. Null with no ratio */
  ratioFrom: string | null;
}

/** The answer of {@link buildTeamStats}. */
export interface TeamStats {
  team: { id: string; name: string; createdAt: string | null };
  /** The last `days` days */
  recent: TeamStatsPeriod;
  /** From the first record to the day before `recent`; null when there is none */
  before: TeamStatsPeriod | null;
  byMonth: Array<{ month: string; tasksFinished: number; ownerAnswers: number }>;
  records: {
    /** Day of the oldest task still on record; null with none */
    tasksFrom: string | null;
    /** Day of the oldest decision card still on record; null with none */
    ownerAnswersFrom: string | null;
  };
  /** What the numbers are, and what they leave out. Quote these with the numbers. */
  notes: string[];
}

/** Work that counts as a task someone did (reviews and system chores do not). */
const TASK_TYPES = new Set(['delegate', 'project_task']);
/** Statuses of finished work. */
const FINISHED = new Set(['done', 'verified', 'done_by_worker']);
/** Answers the owner did not give. */
const NOT_THE_OWNER = new Set(['deadline']);
const DAY_MS = 86_400_000;

/** Default and largest length of the recent period, in days. */
export const TEAM_STATS_DAYS = { DEFAULT: 30, MAX: 365 } as const;

const pad = (n: number): string => String(n).padStart(2, '0');
const dayOf = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const startOfDay = (ms: number): number => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
const round = (n: number, digits: number): number => Number(n.toFixed(digits));

/**
 * Count one period.
 *
 * @param fromMs - Start of the first day
 * @param endMs - End of the last day (exclusive)
 * @param done - Finish times of the team's tasks
 * @param answers - Times the owner answered a card
 * @param answersFromMs - Oldest card on record; null with none
 * @returns The period
 */
function period(fromMs: number, endMs: number, done: number[], answers: number[], answersFromMs: number | null): TeamStatsPeriod {
  const days = Math.max(1, Math.round((endMs - fromMs) / DAY_MS));
  const tasksFinished = done.filter((t) => t >= fromMs && t < endMs).length;
  const ownerAnswers = answers.filter((t) => t >= fromMs && t < endMs).length;
  // Cards are dropped after about 30 days, so the ratio is taken over the
  // part of the period that card records cover, when that is at least half.
  const ratioFromMs = answersFromMs === null ? null : Math.max(fromMs, startOfDay(answersFromMs));
  const covered = ratioFromMs !== null && endMs - ratioFromMs >= (endMs - fromMs) / 2;
  const ratioTasks = covered ? done.filter((t) => t >= ratioFromMs && t < endMs).length : 0;
  const ratioAnswers = covered ? answers.filter((t) => t >= ratioFromMs && t < endMs).length : 0;
  return {
    from: dayOf(fromMs),
    to: dayOf(endMs - 1),
    days,
    tasksFinished,
    tasksPerDay: round(tasksFinished / days, 1),
    ownerAnswers,
    ownerAnswersPerTask: ratioTasks > 0 ? round(ratioAnswers / ratioTasks, 2) : null,
    ratioFrom: ratioTasks > 0 && ratioFromMs !== null ? dayOf(ratioFromMs) : null,
  };
}

/**
 * A team's finished tasks and owner answers: the last `days` days against
 * everything on record before them.
 *
 * @param input - The team, the pool's work items, the decision cards, the clock
 * @returns The stats, with notes on what they leave out
 */
export function buildTeamStats(input: { team: StatsTeam; workItems: StatsWorkItem[]; decisions: StatsDecision[]; now: Date; days?: number }): TeamStats {
  const { team } = input;
  const sessions = new Set(team.sessions);
  const days = Math.min(TEAM_STATS_DAYS.MAX, Math.max(1, Math.floor(input.days ?? TEAM_STATS_DAYS.DEFAULT)));
  const mine = input.workItems.filter(
    (w) => TASK_TYPES.has(w.type ?? '') && (w.metadata?.teamId === team.id || (typeof w.target === 'string' && sessions.has(w.target))),
  );
  const done = mine
    .filter((w) => FINISHED.has(w.status ?? '') && w.completedAt)
    .map((w) => Date.parse(w.completedAt as string))
    .filter(Number.isFinite);
  const cards = input.decisions.filter((d) => d.teamId === team.id || (typeof d.asker === 'string' && sessions.has(d.asker)));
  const answers = cards
    .filter((d) => d.answeredBy && d.resolvedAt && !NOT_THE_OWNER.has(d.answeredVia ?? ''))
    .map((d) => Date.parse(d.resolvedAt as string))
    .filter(Number.isFinite);
  const oldest = (times: Array<string | undefined>): number | null => {
    const ms = times.map((t) => (t ? Date.parse(t) : NaN)).filter(Number.isFinite);
    return ms.length ? Math.min(...ms) : null;
  };
  const tasksFromMs = oldest(mine.map((w) => w.createdAt));
  const answersFromMs = oldest(cards.map((d) => d.createdAt));

  const endMs = startOfDay(input.now.getTime()) + DAY_MS;
  const recentFromMs = endMs - days * DAY_MS;
  const recent = period(recentFromMs, endMs, done, answers, answersFromMs);
  const firstMs = [tasksFromMs, answersFromMs].filter((n): n is number => n !== null).reduce((a, b) => Math.min(a, b), Infinity);
  const before = Number.isFinite(firstMs) && startOfDay(firstMs) < recentFromMs ? period(startOfDay(firstMs), recentFromMs, done, answers, answersFromMs) : null;

  const months = new Map<string, { tasksFinished: number; ownerAnswers: number }>();
  const bump = (ms: number, key: 'tasksFinished' | 'ownerAnswers'): void => {
    const month = dayOf(ms).slice(0, 7);
    const row = months.get(month) ?? { tasksFinished: 0, ownerAnswers: 0 };
    row[key] += 1;
    months.set(month, row);
  };
  done.forEach((t) => bump(t, 'tasksFinished'));
  answers.forEach((t) => bump(t, 'ownerAnswers'));

  const notes = [
    brandText('tasksFinished counts tasks given to this team through Crewly that reached done or verified. Reviews and work done outside Crewly are not counted.'),
    'ownerAnswers counts decision cards the owner answered. Messages the owner wrote in chat are not counted, so the owner stepped in at least this often.',
    brandText('Hours spent by the owner are not recorded anywhere in Crewly: do not state hours from these numbers.'),
  ];
  if (tasksFromMs !== null && team.createdAt && startOfDay(tasksFromMs) > startOfDay(Date.parse(team.createdAt)) + DAY_MS) {
    notes.push(`Task records start on ${dayOf(tasksFromMs)}; the team was created on ${dayOf(Date.parse(team.createdAt))}. Older tasks are no longer on record.`);
  }
  if (answersFromMs !== null && tasksFromMs !== null && startOfDay(answersFromMs) > startOfDay(tasksFromMs)) {
    notes.push(`Decision cards are kept about 30 days: records start on ${dayOf(answersFromMs)}. ownerAnswersPerTask counts from ratioFrom, and is null when cards cover less than half of a period.`);
  }

  return {
    team: { id: team.id, name: team.name, createdAt: team.createdAt && Number.isFinite(Date.parse(team.createdAt)) ? team.createdAt : null },
    recent,
    before,
    byMonth: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, row]) => ({ month, ...row })),
    records: { tasksFrom: tasksFromMs === null ? null : dayOf(tasksFromMs), ownerAnswersFrom: answersFromMs === null ? null : dayOf(answersFromMs) },
    notes,
  };
}
