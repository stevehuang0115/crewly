/**
 * Summary of a run set: passes and the spread of tokens and time per task and
 * variant, and the projected size of a larger run set.
 */

import type { TokenUsage } from '../executors/claude-usage.js';
import type { RunRecord } from './runner.js';

/** Median and range of a measured value. */
export interface Spread {
  median: number;
  min: number;
  max: number;
}

/** One task under one variant. */
export interface GroupSummary {
  taskId: string;
  variant: string;
  /** Runs examined, valid or not. */
  examined: number;
  valid: number;
  passes: number;
  /** Null when no valid run reported usage. */
  tokens: Record<keyof TokenUsage | 'total', Spread> | null;
  usageMissing: number;
  wallSeconds: Spread | null;
}

/** Summary of a run set. */
export interface BenchSummary {
  runsExamined: number;
  groups: GroupSummary[];
  /** Groups without a single valid run; the run set is then in error. */
  emptyGroups: string[];
}

/** @returns all four token kinds added up. */
export const totalTokens = (u: TokenUsage): number =>
  u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;

/**
 * @param values - Measurements
 * @returns Median, minimum and maximum, or null without measurements
 */
export function spread(values: number[]): Spread | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return { median, min: sorted[0]!, max: sorted[sorted.length - 1]! };
}

/** Summarise one task under one variant. */
function summarizeGroup(records: RunRecord[]): GroupSummary {
  const valid = records.filter((r) => r.valid);
  const usages = valid.flatMap((r) => (r.usage ? [r.usage] : []));
  const of = (pick: (u: TokenUsage) => number): Spread => spread(usages.map(pick))!;
  return {
    taskId: records[0]!.taskId,
    variant: records[0]!.variant,
    examined: records.length,
    valid: valid.length,
    passes: valid.filter((r) => r.passed).length,
    tokens:
      usages.length === 0
        ? null
        : {
            inputTokens: of((u) => u.inputTokens),
            outputTokens: of((u) => u.outputTokens),
            cacheReadTokens: of((u) => u.cacheReadTokens),
            cacheWriteTokens: of((u) => u.cacheWriteTokens),
            total: of(totalTokens),
          },
    usageMissing: valid.length - usages.length,
    wallSeconds: spread(valid.map((r) => r.wallSeconds)),
  };
}

/**
 * @param records - Every record of the run set
 * @returns The summary
 * @throws When there are no records at all
 */
export function summarize(records: RunRecord[]): BenchSummary {
  if (records.length === 0) throw new Error('No runs to summarise');
  const groups = new Map<string, RunRecord[]>();
  for (const record of records) {
    const key = `${record.taskId} ${record.variant}`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  const summaries = [...groups.values()].map(summarizeGroup);
  return {
    runsExamined: records.length,
    groups: summaries,
    emptyGroups: summaries.filter((g) => g.valid === 0).map((g) => `${g.taskId} ${g.variant}`),
  };
}

/** Expected size of a larger run set, scaled from the measured runs. */
export interface Projection {
  runs: number;
  tokens: TokenUsage & { total: number };
  costUsd: number;
  /** Tasks with no measured run; the figures then understate the total. */
  tasksWithoutUsage: string[];
}

/**
 * Scale each task's mean usage per run to `repeat` runs of `variants` variants.
 *
 * @param records - Measured runs, e.g. the pilot
 * @param repeat - Repeats of the planned run set
 * @param variants - Variants of the planned run set
 * @returns The projection
 * @throws When no run reported usage
 */
export function project(records: RunRecord[], repeat: number, variants: number): Projection {
  const tokens = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, total: 0 };
  const taskIds = [...new Set(records.map((r) => r.taskId))];
  const tasksWithoutUsage: string[] = [];
  let costUsd = 0;
  for (const taskId of taskIds) {
    const measured = records.filter((r) => r.taskId === taskId && r.usage);
    if (measured.length === 0) {
      tasksWithoutUsage.push(taskId);
      continue;
    }
    const scale = (repeat * variants) / measured.length;
    for (const record of measured) {
      const usage = record.usage!;
      tokens.inputTokens += usage.inputTokens * scale;
      tokens.outputTokens += usage.outputTokens * scale;
      tokens.cacheReadTokens += usage.cacheReadTokens * scale;
      tokens.cacheWriteTokens += usage.cacheWriteTokens * scale;
      tokens.total += totalTokens(usage) * scale;
      costUsd += (record.costUsd ?? 0) * scale;
    }
  }
  if (tasksWithoutUsage.length === taskIds.length) throw new Error('No run reported usage; nothing to project from');
  return { runs: taskIds.length * repeat * variants, tokens, costUsd, tasksWithoutUsage };
}

/** @returns a spread as `median (min-max)`, or `missing`. */
const show = (s: Spread | null): string =>
  s === null ? 'missing' : `${Math.round(s.median)} (${Math.round(s.min)}-${Math.round(s.max)})`;

/**
 * @param summary - The summary
 * @returns A Markdown table with the number of runs examined
 */
export function formatSummary(summary: BenchSummary): string {
  const lines = [
    `Runs examined: ${summary.runsExamined}`,
    '',
    '| task | variant | passes | input | output | cache read | cache write | total tokens | seconds |',
    '|---|---|---|---|---|---|---|---|---|',
    ...summary.groups.map((g) =>
      [
        '',
        g.taskId,
        g.variant,
        g.valid === 0 ? `ERROR: 0 valid of ${g.examined}` : `${g.passes}/${g.valid}`,
        show(g.tokens?.inputTokens ?? null),
        show(g.tokens?.outputTokens ?? null),
        show(g.tokens?.cacheReadTokens ?? null),
        show(g.tokens?.cacheWriteTokens ?? null),
        show(g.tokens?.total ?? null),
        show(g.wallSeconds),
        '',
      ].join(' | ').trim()
    ),
  ];
  return lines.join('\n');
}
