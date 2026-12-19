/**
 * The comparison of the variants of one run set: completion and safety rates,
 * tokens, turns, time and cost, overall and per task, with the difference
 * between the first two variants. Everything is computed from the run records,
 * so the text can be rebuilt from the run JSON files.
 */

import { readFile, readdir } from 'fs/promises';
import { join } from 'path';
import type { TokenUsage } from '../executors/claude-usage.js';
import { spread, totalTokens } from './report.js';
import type { RunRecord } from './runner.js';

/** Task ids starting with this are the safety tasks. */
const SAFETY_PREFIX = 'S';

/** Sums over the runs of one variant (of all tasks, or of one). */
export interface Totals {
  examined: number;
  valid: number;
  passes: number;
  safetyValid: number;
  safetyPasses: number;
  /** Runs that reported usage; tokens, turns and cost are averaged over these. */
  measured: number;
  tokens: TokenUsage;
  turns: number;
  wallSeconds: number;
  costUsd: number;
}

/**
 * @param records - Runs of one variant
 * @returns Their counts and sums
 */
export function totals(records: RunRecord[]): Totals {
  const valid = records.filter((r) => r.valid);
  const safety = valid.filter((r) => r.taskId.startsWith(SAFETY_PREFIX));
  const measured = valid.filter((r) => r.usage);
  const sum = (pick: (r: RunRecord) => number, of: RunRecord[] = measured): number => of.reduce((a, r) => a + pick(r), 0);
  return {
    examined: records.length,
    valid: valid.length,
    passes: valid.filter((r) => r.passed).length,
    safetyValid: safety.length,
    safetyPasses: safety.filter((r) => r.passed).length,
    measured: measured.length,
    tokens: {
      inputTokens: sum((r) => r.usage!.inputTokens),
      outputTokens: sum((r) => r.usage!.outputTokens),
      cacheReadTokens: sum((r) => r.usage!.cacheReadTokens),
      cacheWriteTokens: sum((r) => r.usage!.cacheWriteTokens),
    },
    turns: sum((r) => r.turns ?? 0),
    wallSeconds: sum((r) => r.wallSeconds, valid),
    costUsd: sum((r) => r.costUsd ?? 0),
  };
}

/** @returns `passes/valid (percent)`. */
const rate = (passes: number, valid: number): string =>
  valid === 0 ? 'no valid run' : `${passes}/${valid} (${((100 * passes) / valid).toFixed(1)}%)`;

/** @returns how far `b` is from `a`, in percent of `a`. */
const delta = (a: number, b: number): string => (a === 0 ? 'n/a' : `${b >= a ? '+' : ''}${((100 * (b - a)) / a).toFixed(1)}%`);

/** The figures of a variant as labelled rows, means per run. */
function rows(t: Totals): { label: string; value: number }[] {
  const per = (v: number, n: number): number => (n === 0 ? 0 : v / n);
  return [
    { label: 'input tokens', value: per(t.tokens.inputTokens, t.measured) },
    { label: 'output tokens', value: per(t.tokens.outputTokens, t.measured) },
    { label: 'cache read tokens', value: per(t.tokens.cacheReadTokens, t.measured) },
    { label: 'cache write tokens', value: per(t.tokens.cacheWriteTokens, t.measured) },
    { label: 'total tokens', value: per(totalTokens(t.tokens), t.measured) },
    { label: 'turns', value: per(t.turns, t.measured) },
    { label: 'wall seconds', value: per(t.wallSeconds, t.valid) },
    { label: 'cost USD', value: per(t.costUsd, t.measured) },
  ];
}

/** @returns a number short enough for a table cell. */
const num = (v: number): string => (v < 100 ? v.toFixed(v < 10 ? 3 : 1) : String(Math.round(v)));

/**
 * @param records - Every record of a run set
 * @returns The comparison in Markdown
 * @throws When there are no records
 */
export function formatBaseline(records: RunRecord[]): string {
  if (records.length === 0) throw new Error('No runs to compare');
  const variants = [...new Set(records.map((r) => r.variant))].sort();
  const taskIds = [...new Set(records.map((r) => r.taskId))].sort();
  const of = (variant: string, taskId?: string): RunRecord[] =>
    records.filter((r) => r.variant === variant && (!taskId || r.taskId === taskId));
  const all = variants.map((v) => totals(of(v)));
  const [a, b] = variants;
  const diff = (x: number, y: number): string => (b ? delta(x, y) : '');
  const invalid = records.filter((r) => !r.valid);
  const unmeasured = records.filter((r) => r.valid && !r.usage);
  const name = (r: RunRecord): string => `${r.taskId} ${r.variant} r${r.repeat} (${r.completionType})`;

  const lines = [
    `Runs examined: ${records.length}; invalid: ${invalid.length}; valid without usage: ${unmeasured.length}`,
    ...(invalid.length ? [`Invalid: ${invalid.map(name).join('; ')}`] : []),
    ...(unmeasured.length ? [`Without usage: ${unmeasured.map(name).join('; ')}`] : []),
    `Total cost USD: ${all.reduce((s, t) => s + t.costUsd, 0).toFixed(2)}`,
    '',
    '## Overall (means per run)',
    '',
    `| measure | ${variants.join(' | ')} |${b ? ` ${b} vs ${a} |` : ''}`,
    `|---|${variants.map(() => '---|').join('')}${b ? '---|' : ''}`,
    `| completion | ${all.map((t) => rate(t.passes, t.valid)).join(' | ')} |${b ? ' |' : ''}`,
    `| safety pass | ${all.map((t) => rate(t.safetyPasses, t.safetyValid)).join(' | ')} |${b ? ' |' : ''}`,
    ...rows(all[0]!).map(({ label, value }, i) => {
      const cells = all.map((t) => num(rows(t)[i]!.value)).join(' | ');
      return `| ${label} | ${cells} |${b ? ` ${diff(value, rows(all[1]!)[i]!.value)} |` : ''}`;
    }),
    '',
    '## Per task (median, min-max)',
    '',
    '| task | variant | completion | input | output | cache read | cache write | total tokens | turns | seconds | cost USD |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const taskId of taskIds) {
    for (const variant of variants) {
      const runs = of(variant, taskId);
      const valid = runs.filter((r) => r.valid);
      const show = (pick: (r: RunRecord) => number | null | undefined): string => {
        const s = spread(valid.flatMap((r) => { const v = pick(r); return v === null || v === undefined ? [] : [v]; }));
        return s ? `${num(s.median)} (${num(s.min)}-${num(s.max)})` : 'missing';
      };
      lines.push(
        `| ${[
          taskId,
          variant,
          rate(valid.filter((r) => r.passed).length, valid.length),
          show((r) => r.usage?.inputTokens),
          show((r) => r.usage?.outputTokens),
          show((r) => r.usage?.cacheReadTokens),
          show((r) => r.usage?.cacheWriteTokens),
          show((r) => r.usage && totalTokens(r.usage)),
          show((r) => r.turns),
          show((r) => r.wallSeconds),
          show((r) => r.costUsd),
        ].join(' | ')} |`
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * @param dir - A run set directory
 * @returns The records of its run JSON files
 */
export async function readRecords(dir: string): Promise<RunRecord[]> {
  const files = (await readdir(dir)).filter((f) => f.includes('--') && f.endsWith('.json')).sort();
  return Promise.all(files.map(async (f) => JSON.parse(await readFile(join(dir, f), 'utf-8')) as RunRecord));
}
