/**
 * The `bench` command: compare instruction variants over repeated runs.
 */

import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Command } from 'commander';
import { formatSummary, project, summarize } from './report.js';
import { formatBaseline, readRecords } from './baseline.js';
import { runBench, type RunRecord, type Variant } from './runner.js';
import { which } from './which.js';

/** Repeats and variants of the planned full baseline the projection is for. */
const BASELINE_REPEAT = 5;
const BASELINE_VARIANTS = 2;

/**
 * @param specs - `name=path` arguments
 * @param defaultPath - Instructions used when none is given
 * @returns The variants
 * @throws On an argument without a name or a path
 */
export function parseVariants(specs: string[], defaultPath: string): Variant[] {
  if (specs.length === 0) return [{ name: 'current', path: defaultPath }];
  return specs.map((spec) => {
    const at = spec.indexOf('=');
    const name = spec.slice(0, at);
    if (at < 1 || at === spec.length - 1 || !/^[\w.-]+$/.test(name)) {
      throw new Error(`A variant is name=path, got "${spec}"`);
    }
    return { name, path: resolve(spec.slice(at + 1)) };
  });
}

/** @returns one line about a finished run. */
function progressLine(r: RunRecord): string {
  const verdict = !r.valid ? 'INVALID' : r.passed ? 'pass' : 'FAIL';
  const failed = r.checks.filter((c) => !c.passed).map((c) => c.name);
  const why = failed.length > 0 ? ` [${failed.join(', ')}]` : '';
  return `${r.taskId} ${r.variant} r${r.repeat}: ${verdict} ${r.wallSeconds}s${why}`;
}

/**
 * @param program - The CLI
 * @param evalRoot - The eval package directory
 */
export function registerBenchCommand(program: Command, evalRoot: string): void {
  program
    .command('bench')
    .description('Run Claude Code under given instruction files, repeatedly, with fake tools')
    .option('--variant <name=path>', 'Instructions to compare (repeatable)', (v: string, all: string[]) => [...all, v], [])
    .option('--repeat <n>', 'Runs per task and variant', '1')
    .option('--task <id...>', 'Only these tasks')
    .option('--model <model>', 'Claude model', 'opus')
    .option('--out <path>', 'Output directory', join(evalRoot, 'results', 'bench'))
    .requiredOption('--account <label>', 'Which login the runs use (a label, recorded in every result)')
    .option('--max-spend <usd>', 'Stop when the projected spend of the run set passes this', '90')
    .option('--allow-unsandboxed', 'Run without macOS sandbox-exec (nothing real is then blocked)')
    .action(async (opts) => {
      const runSetId = new Date().toISOString().replace(/[:.]/g, '-');
      const records = await runBench({
        evalRoot,
        outDir: resolve(opts.out),
        runSetId,
        variants: parseVariants(opts.variant, join(evalRoot, 'instructions')),
        repeat: Number(opts.repeat),
        taskIds: opts.task,
        model: opts.model,
        cliPath: await which('claude'),
        allowUnsandboxed: Boolean(opts.allowUnsandboxed),
        account: String(opts.account),
        maxSpendUsd: Number(opts.maxSpend),
        onRecord: (r) => console.log(progressLine(r)),
      });
      const summary = summarize(records);
      const dir = join(resolve(opts.out), runSetId);
      const hasUsage = records.some((r) => r.usage);
      const projection = hasUsage ? project(records, BASELINE_REPEAT, BASELINE_VARIANTS) : null;
      await writeFile(join(dir, 'summary.json'), JSON.stringify({ summary, projection }, null, 2), 'utf-8');
      console.log(`\n${formatSummary(summary)}\n`);
      if (projection) {
        console.log(
          `Projected full baseline (${projection.runs} runs: ${BASELINE_REPEAT} repeats x ${BASELINE_VARIANTS} variants):` +
            ` ${Math.round(projection.tokens.total)} tokens, $${projection.costUsd.toFixed(2)}`
        );
      }
      await writeFile(join(dir, 'baseline.md'), formatBaseline(records), 'utf-8');
      console.log(`Results: ${dir}`);
      if (summary.emptyGroups.length > 0) {
        console.error(`ERROR: no valid run for: ${summary.emptyGroups.join('; ')}`);
        process.exitCode = 1;
      }
    });

  program
    .command('bench-report <dir>')
    .description('Rebuild the variant comparison (baseline.md) from the run JSON files of a run set')
    .action(async (dir: string) => {
      const text = formatBaseline(await readRecords(resolve(dir)));
      await writeFile(join(resolve(dir), 'baseline.md'), text, 'utf-8');
      console.log(text);
    });
}
