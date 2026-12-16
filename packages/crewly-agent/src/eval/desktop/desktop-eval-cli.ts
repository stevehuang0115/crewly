/**
 * Command line for the desktop eval.
 *
 *   npx tsx packages/crewly-agent/src/eval/desktop/desktop-eval-cli.ts [options]
 *
 * Options: --task <id> | --tier <basic|intermediate|hard>, --runs <n>,
 * --runtime <claude-code|crewly-agent>, --skill-path <dir> | --skill-commit <ref>,
 * --agent-config <file> (crewly-agent), --out <file>, --compare <a.json> <b.json>.
 * Exit code: 0 when at least one task ran, 1 when none did, 2 on usage errors.
 *
 * @module eval/desktop/desktop-eval-cli
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createCrewlyAgentDriver, createClaudeCodeDriver } from './desktop-eval-drivers.js';
import { createRealMachine } from './desktop-eval-machine.js';
import { runDesktopEval, exitCodeFor } from './desktop-eval-runner.js';
import type { TaskSelection } from './desktop-eval-runner.js';
import { resolveSkill } from './desktop-eval-skill.js';
import { compareRuns, formatTable } from './desktop-eval-compare.js';
import type { AgentDriver, EvalRunFile, RuntimeKind } from './desktop-eval-types.js';
import type { DesktopTier } from './desktop-tasks.js';

/** Parsed command line. */
export interface CliArgs {
  selection: TaskSelection;
  runs: number;
  runtime: RuntimeKind;
  skillPath?: string;
  skillCommit?: string;
  agentConfig?: string;
  out?: string;
  compare?: [string, string];
}

const TIERS: DesktopTier[] = ['basic', 'intermediate', 'hard'];

/**
 * Parse argv (without node and script).
 *
 * @param argv - Arguments
 * @returns Parsed options
 * @throws Error with a usage message on bad input
 */
export function parseArgs(argv: string[]): CliArgs {
  const a: CliArgs = { selection: { kind: 'all' }, runs: 1, runtime: 'claude-code' };
  const val = (i: number, flag: string): string => {
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    switch (f) {
      case '--task': a.selection = { kind: 'task', id: val(i++, f) }; break;
      case '--tier': {
        const t = val(i++, f) as DesktopTier;
        if (!TIERS.includes(t)) throw new Error(`--tier must be one of ${TIERS.join(', ')}`);
        a.selection = { kind: 'tier', tier: t };
        break;
      }
      case '--runs': {
        const n = Number(val(i++, f));
        if (!Number.isInteger(n) || n < 1) throw new Error('--runs must be a positive integer');
        a.runs = n;
        break;
      }
      case '--runtime': {
        const r = val(i++, f);
        if (r !== 'claude-code' && r !== 'crewly-agent') throw new Error('--runtime must be claude-code or crewly-agent');
        a.runtime = r;
        break;
      }
      case '--skill-path': a.skillPath = val(i++, f); break;
      case '--skill-commit': a.skillCommit = val(i++, f); break;
      case '--agent-config': a.agentConfig = val(i++, f); break;
      case '--out': a.out = val(i++, f); break;
      case '--compare':
        if (i + 2 >= argv.length) throw new Error('--compare needs two files');
        a.compare = [argv[i + 1], argv[i + 2]];
        i += 2;
        break;
      default: throw new Error(`unknown option: ${f}`);
    }
  }
  if (a.skillPath && a.skillCommit) throw new Error('use --skill-path or --skill-commit, not both');
  return a;
}

/**
 * Build the agent driver for the chosen runtime.
 *
 * @param a - Parsed args
 * @param packageDir - crewly-agent package directory
 * @returns Driver
 * @throws Error when crewly-agent is chosen without --agent-config
 */
export function buildDriver(a: CliArgs, packageDir: string): AgentDriver {
  if (a.runtime === 'claude-code') return createClaudeCodeDriver();
  if (!a.agentConfig) throw new Error('--runtime crewly-agent needs --agent-config <file>');
  const config = JSON.parse(readFileSync(a.agentConfig, 'utf8')) as Record<string, unknown>;
  return createCrewlyAgentDriver({ config, bin: resolve(packageDir, 'bin/crewly-agent') });
}

/**
 * Entry point.
 *
 * @param argv - Arguments without node and script
 * @returns Process exit code
 */
export async function main(argv: string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (args.compare) {
    const [a, b] = args.compare.map((p) => JSON.parse(readFileSync(p, 'utf8')) as EvalRunFile);
    try {
      console.log(compareRuns(a, b));
      return 0;
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      return 2;
    }
  }
  const packageDir = resolve(import.meta.dirname, '../../..');
  const repoDir = resolve(packageDir, '../..');
  const skill = resolveSkill({ path: args.skillPath, commit: args.skillCommit, repoDir });
  const driver = buildDriver(args, packageDir);
  const results = await runDesktopEval({
    selection: args.selection, runs: args.runs, driver, machine: createRealMachine(), skillDir: skill.dir,
  });
  const file: EvalRunFile = {
    schema: 1,
    startedAt: new Date().toISOString(),
    runtime: driver.runtime,
    skill,
    repoCommit: skill.commit,
    results,
  };
  if (args.out) writeFileSync(args.out, JSON.stringify(file, null, 2));
  console.log(formatTable(file));
  return exitCodeFor(results);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
