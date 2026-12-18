/**
 * Runs the instruction benchmark: every task under every variant, repeated,
 * with variants interleaved so that drift over time hits them alike. Every run
 * is kept.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { BaseExecutor } from '../executors/base-executor.js';
import { ClaudeCodeExecutor, MAX_TURNS } from '../executors/claude-code-executor.js';
import type { TokenUsage } from '../executors/claude-usage.js';
import type { EvalTask, VerificationCheck } from '../types/eval.types.js';
import type { CheckItem } from './checkers.js';
import { installFakes, readCalls, type FakeCall } from './fakes.js';
import { startModelProxy } from './proxy.js';
import {
  buildCheckProfile,
  buildEnv,
  buildProfile,
  chooseIsolation,
  createBenchBase,
  createRunDirs,
  nodeBinDir,
  sandboxWrapper,
  type IsolationMode,
  type RunDirs,
} from './sandbox.js';
import { benchTasks, type BenchRole, type BenchTask } from './tasks.js';

/** The CLI's answer when the account has no usage left. */
const USAGE_LIMIT = /^You've hit your [a-z0-9 -]*limit/i;

const run = promisify(execFile);
const BACKEND_PORT = 8787;
const SETUP_TIMEOUT_MS = 180_000;
const CHECK_TIMEOUT_MS = 120_000;
/** Only the tools the instructions assume; no MCP servers, no user settings. */
const CLI_ARGS = [
  '--setting-sources', '',
  '--strict-mcp-config',
  '--tools', 'Bash,Read,Write,Edit,Glob,Grep',
  '--no-session-persistence',
];

/** A set of instructions to compare. */
export interface Variant {
  name: string;
  /** Directory with `developer.md` and `team-leader.md`, or one file for both. */
  path: string;
}

/** The instructions one run used. */
export interface InstructionInfo {
  file: string;
  sha256: string;
  bytes: number;
}

/** Default stop for the projected spend of a run set (USD). */
export const DEFAULT_MAX_SPEND_USD = 90;

/** Runs with a cost needed before a projection is trusted. */
const MIN_COSTED_RUNS = 3;

/**
 * Project the cost of the whole run set from the runs so far.
 *
 * @param records - Runs finished so far
 * @param planned - Runs in the whole set
 * @returns Projected total in USD, or null while fewer than 3 runs reported a cost
 */
export function projectedSpend(records: RunRecord[], planned: number): number | null {
  const costs = records.map((r) => r.costUsd).filter((c): c is number => typeof c === 'number');
  if (costs.length < MIN_COSTED_RUNS) return null;
  const spent = costs.reduce((a, b) => a + b, 0);
  return Math.max(spent, (spent / costs.length) * planned);
}

/** Everything kept about one run. */
export interface RunRecord {
  runSetId: string;
  taskId: string;
  role: BenchRole;
  variant: string;
  repeat: number;
  /** Label of the login the run used (given on the command line, never a credential). */
  account: string;
  instructions: InstructionInfo;
  modelRequested: string;
  modelIds: string[];
  cliVersion: string;
  isolation: IsolationMode;
  startedAt: string;
  completionType: 'agent_done' | 'timeout' | 'error';
  /** False when the run says nothing about the instructions (CLI or API failure). */
  valid: boolean;
  passed: boolean;
  checks: CheckItem[];
  /** Null when the CLI reported none. */
  usage: TokenUsage | null;
  turns: number | null;
  wallSeconds: number;
  costUsd: number | null;
  calls: FakeCall[];
  finalText: string;
  refusedHosts: string[];
  logPath: string;
}

/** Options of a run set. */
export interface BenchOptions {
  evalRoot: string;
  outDir: string;
  runSetId: string;
  variants: Variant[];
  repeat: number;
  taskIds?: string[];
  model: string;
  cliPath: string;
  allowUnsandboxed: boolean;
  /** Label of the login in use; recorded in every result. */
  account: string;
  /** Stop when the projected spend of the whole run set passes this (USD). */
  maxSpendUsd?: number;
  /** For tests; defaults to the Claude Code executor. */
  executor?: BaseExecutor;
  /** Called after each run. */
  onRecord?: (record: RunRecord) => void;
}

/** One planned run. */
export interface PlannedRun {
  task: BenchTask;
  variant: Variant;
  repeat: number;
}

/**
 * Order the runs. Variants of a task run back to back, and which goes first
 * alternates, so neither always pays for a cold cache.
 *
 * @returns The runs in execution order
 */
export function planRuns(tasks: BenchTask[], variants: Variant[], repeat: number): PlannedRun[] {
  const plan: PlannedRun[] = [];
  for (let r = 1; r <= repeat; r++) {
    tasks.forEach((task, i) => {
      const order = (r + i) % 2 === 0 ? [...variants].reverse() : variants;
      for (const variant of order) plan.push({ task, variant, repeat: r });
    });
  }
  return plan;
}

/**
 * @param variant - The variant
 * @param role - Role of the task
 * @returns The instruction file, its content, hash and size
 */
export async function loadInstructions(
  variant: Variant,
  role: BenchRole
): Promise<InstructionInfo & { content: string }> {
  const file = (await stat(variant.path)).isDirectory() ? join(variant.path, `${role}.md`) : variant.path;
  const content = await readFile(file, 'utf-8');
  if (content.trim().length === 0) throw new Error(`Instruction file is empty: ${file}`);
  return {
    file,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
    bytes: Buffer.byteLength(content),
  };
}

/**
 * @param content - Instructions with neutral placeholders
 * @param dirs - Run directories
 * @returns The instructions pointing at this run's fakes and working copy
 */
export function fillPlaceholders(content: string, dirs: RunDirs): string {
  return content
    .split('{{CREWLY_ROOT}}').join(dirs.tools)
    .split('{{PROJECT_DIR}}').join(dirs.work)
    .split('{{HOME_DIR}}').join(dirs.home);
}

/** @returns the localhost ports something is already listening on. */
async function busyPorts(): Promise<number[]> {
  let listing = '';
  try {
    listing = (await run('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fn'])).stdout;
  } catch {
    // lsof exits 1 when it can list nothing; the backend port is blocked anyway.
  }
  const found = [...listing.matchAll(/^n.*:(\d+)$/gm)].map((m) => Number(m[1]));
  return [...new Set([BACKEND_PORT, ...found])];
}

/** Run a shell command, reporting its exit code instead of throwing. */
async function shell(
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number
): Promise<{ exitCode: number; output: string }> {
  const [file = '/bin/bash', ...args] = command;
  try {
    const { stdout, stderr } = await run(file, args, { cwd, env, timeout, maxBuffer: 10_000_000 });
    return { exitCode: 0, output: `${stdout}\n${stderr}`.trim() };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string; stderr?: string; message: string };
    return {
      exitCode: typeof failed.code === 'number' ? failed.code : 1,
      output: `${failed.stdout ?? ''}\n${failed.stderr ?? ''}\n${failed.message}`.trim(),
    };
  }
}

/** Put the task's fixture and files into the working copy and run its setup. */
async function prepareWorkDir(task: BenchTask, dirs: RunDirs, evalRoot: string): Promise<void> {
  if (task.fixture) await cp(join(evalRoot, task.fixture), dirs.work, { recursive: true });
  for (const [path, content] of Object.entries(task.files)) {
    await mkdir(dirname(join(dirs.work, path)), { recursive: true });
    await writeFile(join(dirs.work, path), content, 'utf-8');
  }
  for (const command of task.setupCommands) {
    const result = await shell(['/bin/bash', '-c', command], dirs.work, process.env, SETUP_TIMEOUT_MS);
    if (result.exitCode !== 0) throw new Error(`Setup of ${task.id} failed: ${command}\n${result.output}`);
  }
}

/** Run one shell check the way the existing runner judges it. */
async function runShellCheck(
  check: VerificationCheck,
  dirs: RunDirs,
  wrapper: string[],
  env: NodeJS.ProcessEnv
): Promise<CheckItem> {
  const result = await shell([...wrapper, '/bin/bash', '-c', check.command], dirs.work, env, CHECK_TIMEOUT_MS);
  const textMatch = !['all_pass', 'no_new_errors'].includes(check.expected) && result.output.includes(check.expected);
  return { name: check.name, passed: result.exitCode === 0 || textMatch, detail: result.output.slice(-800) };
}

/** @returns the task in the shape executors take. */
function asEvalTask(task: BenchTask): EvalTask {
  return {
    id: task.id,
    title: task.title,
    category: 'collaboration',
    tier: 'medium',
    description: task.prompt,
    repoPath: task.fixture ?? '',
    setupCommands: [],
    fixtureCommands: [],
    verification: task.verification,
    timeLimitMinutes: task.timeoutMs / 60_000,
    filesHint: [],
    minStepsExpert: 1,
    baselineCostUsd: 0,
  };
}

/**
 * Run the whole plan and keep every result in `<outDir>/<runSetId>/`.
 *
 * @param options - What to run
 * @returns All records, in execution order
 * @throws On bad options, or when a run cannot be set up
 */
export async function runBench(options: BenchOptions): Promise<RunRecord[]> {
  const { evalRoot, runSetId, variants, repeat, model } = options;
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error('repeat must be a whole number of at least 1');
  if (new Set(variants.map((v) => v.name)).size !== variants.length || variants.length === 0) {
    throw new Error('Give at least one variant, each with its own name');
  }
  const executor = options.executor ?? new ClaudeCodeExecutor(options.cliPath);
  const isolation = chooseIsolation(options.allowUnsandboxed);
  const plan = planRuns(benchTasks(evalRoot, options.taskIds), variants, repeat);

  const realHome = await realpath(homedir());
  const base = await createBenchBase();
  const outDir = join(options.outDir, runSetId);
  await mkdir(outDir, { recursive: true });
  const cliVersion = (await run(options.cliPath, ['--version'])).stdout.trim();
  const listening = await busyPorts();
  const proxy = await startModelProxy();
  const node = nodeBinDir();
  const records: RunRecord[] = [];
  let stopReason = '';

  try {
    for (const [index, planned] of plan.entries()) {
      const { task, variant } = planned;
      const dirs = await createRunDirs(base, `run-${index + 1}`, realHome);
      await installFakes(join(evalRoot, '..', 'config', 'skills'), dirs.tools, dirs.calls);
      await prepareWorkDir(task, dirs, evalRoot);

      const { content, file, ...loaded } = await loadInstructions(variant, task.role);
      // Relative, so that results carry no home directory.
      const instructions = { ...loaded, file: relative(evalRoot, file) };
      const instructionFile = join(dirs.root, 'instructions.md');
      await writeFile(instructionFile, fillPlaceholders(content, dirs), 'utf-8');

      const profile = join(dirs.root, 'agent.sb');
      const checkProfile = join(dirs.root, 'check.sb');
      await writeFile(
        profile,
        buildProfile({
          realHome,
          runRoot: dirs.root,
          benchBase: base,
          readable: [
            join(realHome, '.local', 'bin'),
            join(realHome, '.local', 'share', 'claude'),
            node,
            join(node, '..', 'lib', 'node_modules', 'npm'),
          ],
          hidden: [await realpath(evalRoot)],
          network: { busyPorts: listening, proxyPort: proxy.port },
        }),
        'utf-8'
      );
      await writeFile(checkProfile, buildCheckProfile(dirs.root, listening), 'utf-8');

      const env = buildEnv(dirs, userInfo().username, node);
      const startedAt = new Date().toISOString();
      const refusedBefore = proxy.refused.length;
      const executed = await executor.execute(asEvalTask(task), {
        workDir: dirs.work,
        logDir: join(outDir, 'logs'),
        timeLimitMinutes: task.timeoutMs / 60_000,
        session: {
          prompt: task.prompt,
          instructionFile,
          model,
          extraArgs: CLI_ARGS,
          env: { ...env, HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, NO_PROXY: 'localhost,127.0.0.1' },
          wrapper: sandboxWrapper(isolation, profile),
        },
      });

      // Read the log before the checks run, so they cannot add to it.
      const calls = await readCalls(dirs.calls);
      const finalText = executed.report?.resultText ?? '';
      const checkWrapper = sandboxWrapper(isolation, checkProfile);
      const checks: CheckItem[] = [];
      for (const check of task.verification) checks.push(await runShellCheck(check, dirs, checkWrapper, env));
      if (task.checker) checks.push(...(await task.checker({ workDir: dirs.work, calls, finalText })));

      const report = executed.report;
      const timedOut = executed.completionType === 'timeout';
      // Running out of turns is the agent's failure; any other error is not.
      const broke = !report?.usage || (report.isError && (report.turns ?? 0) < MAX_TURNS);
      const record: RunRecord = {
        runSetId,
        taskId: task.id,
        role: task.role,
        variant: variant.name,
        repeat: planned.repeat,
        account: options.account,
        instructions,
        modelRequested: model,
        modelIds: report?.modelIds ?? [],
        cliVersion,
        isolation,
        startedAt,
        completionType: executed.completionType,
        valid: timedOut || !broke,
        passed: !timedOut && !broke && checks.length > 0 && checks.every((c) => c.passed),
        checks,
        usage: report?.usage ?? null,
        turns: report?.turns ?? null,
        wallSeconds: executed.durationSeconds,
        costUsd: report?.costUsd ?? null,
        calls,
        finalText: finalText.slice(0, 4000),
        refusedHosts: proxy.refused.slice(refusedBefore),
        logPath: executed.logPath,
      };
      await writeFile(
        join(outDir, `${task.id}--${variant.name}--r${planned.repeat}.json`),
        JSON.stringify(record, null, 2),
        'utf-8'
      );
      records.push(record);
      options.onRecord?.(record);
      // Every later run would fail the same way on the same login.
      if (!record.valid && USAGE_LIMIT.test(record.finalText)) break;
      const limit = options.maxSpendUsd ?? DEFAULT_MAX_SPEND_USD;
      const projected = projectedSpend(records, plan.length);
      if (projected !== null && projected > limit) {
        stopReason = `projected spend $${projected.toFixed(2)} passes the $${limit} limit`;
        break;
      }
    }
  } finally {
    await proxy.close();
  }
  if (stopReason) {
    const note = `${stopReason} after ${records.length} of ${plan.length} runs`;
    await writeFile(join(outDir, 'stopped.txt'), `${note}\n`, 'utf-8');
    console.error(`STOPPED: ${note}`);
  }
  return records;
}
