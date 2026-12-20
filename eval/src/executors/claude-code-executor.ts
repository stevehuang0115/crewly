/**
 * Claude Code CLI executor.
 * Invokes `claude` CLI in non-interactive mode with the task prompt,
 * captures output, and returns structured execution results.
 */

import { which } from '../utils/shell.js';
import { BaseExecutor, type ExecutionResult, type ExecutorOptions } from './base-executor.js';
import type { EvalTask, RuntimeType } from '../types/eval.types.js';

import { parseClaudeOutput } from './claude-usage.js';

const DEFAULT_MODEL = 'opus';
export const MAX_TURNS = 50;

/**
 * Executor that drives Claude Code CLI to solve eval tasks.
 * Uses `claude -p` (print mode) for non-interactive execution.
 */
export class ClaudeCodeExecutor extends BaseExecutor {
  readonly runtime: RuntimeType = 'claude-code';

  private cliPath: string;

  /**
   * @param cliPath - Path to the claude CLI binary (default: auto-detect via `which`)
   */
  constructor(cliPath?: string) {
    super();
    this.cliPath = cliPath ?? 'claude';
  }

  /**
   * Execute a task using Claude Code CLI.
   *
   * Strategy:
   * 1. Build a comprehensive prompt from the task definition
   * 2. Run `claude -p --output-format json` in the task's work directory
   * 3. Parse the JSON output for turns, cost and token usage (see claude-usage)
   * 4. With `options.session`, use its prompt, instructions, env and wrapper
   *
   * @param task - The eval task to execute
   * @param options - Work directory, log directory, time limit
   * @returns Structured execution result
   */
  async execute(task: EvalTask, options: ExecutorOptions): Promise<ExecutionResult> {
    const startTime = Date.now();

    // Verify CLI exists
    const resolvedPath = await which(this.cliPath);
    if (!resolvedPath) {
      const logPath = await this.saveLog(options.logDir, task.id, `Error: claude CLI not found at '${this.cliPath}'`);
      return {
        completionType: 'error',
        durationSeconds: 0,
        toolCallCount: 0,
        estimatedCostUsd: 0,
        logPath,
        error: `claude CLI not found at '${this.cliPath}'`,
      };
    }

    const { session } = options;

    // Run claude CLI in print mode with JSON output and auto-approve permissions
    const args = [
      '-p', session ? session.prompt : this.buildPrompt(task),
      '--output-format', 'json',
      '--max-turns', String(MAX_TURNS),
      '--model', session?.model ?? DEFAULT_MODEL,
      '--dangerously-skip-permissions',
      ...(session ? ['--append-system-prompt-file', session.instructionFile, ...session.extraArgs] : []),
    ];
    const [command = resolvedPath, ...prefix] = session ? [...session.wrapper, resolvedPath] : [resolvedPath];

    const timeLimitMs = options.timeLimitMinutes * 60 * 1000;
    const result = await this.spawnWithTimeout(
      command,
      [...prefix, ...args],
      options.workDir,
      timeLimitMs,
      session?.env
    );

    const durationSeconds = (Date.now() - startTime) / 1000;

    const report = parseClaudeOutput(result.stdout);

    // Save full log
    const logContent = [
      `=== Claude Code Eval: ${task.id} ===`,
      `Duration: ${durationSeconds.toFixed(1)}s`,
      `Exit code: ${result.exitCode}`,
      `Timed out: ${result.timedOut}`,
      '',
      '=== STDOUT ===',
      result.stdout,
      '',
      '=== STDERR ===',
      result.stderr,
    ].join('\n');

    const logPath = await this.saveLog(options.logDir, task.id, logContent);

    // Determine completion type
    let completionType: ExecutionResult['completionType'];
    if (result.timedOut) {
      completionType = 'timeout';
    } else if (result.exitCode !== 0) {
      completionType = 'error';
    } else {
      completionType = 'agent_done';
    }

    return {
      completionType,
      durationSeconds,
      toolCallCount: report.turns ?? 0,
      // 0 when the CLI reported no cost; `report.costUsd` keeps the difference.
      estimatedCostUsd: report.costUsd ?? 0,
      logPath,
      error: result.exitCode !== 0 ? `Exit code ${result.exitCode}` : undefined,
      report,
    };
  }

  /**
   * Build a comprehensive task prompt for Claude Code.
   * Includes task description, file hints, and expected verification criteria.
   */
  private buildPrompt(task: EvalTask): string {
    const sections = [
      `# Task: ${task.title}`,
      '',
      task.description,
      '',
    ];

    if (task.filesHint.length > 0) {
      sections.push('## Relevant files:');
      task.filesHint.forEach((f) => sections.push(`- ${f}`));
      sections.push('');
    }

    sections.push('## Acceptance criteria:');
    task.verification.forEach((v) => {
      sections.push(`- ${v.name}: run \`${v.command}\` — expected: ${v.expected}`);
    });

    sections.push('');
    sections.push('Complete this task. Make sure all verification checks pass before finishing.');

    return sections.join('\n');
  }
}
