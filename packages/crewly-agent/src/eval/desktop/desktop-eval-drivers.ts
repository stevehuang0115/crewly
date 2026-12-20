/**
 * Agent drivers for the desktop eval: Claude Code and crewly-agent.
 *
 * How round trips are counted (they are NOT comparable across runtimes, so
 * the compare table never mixes runtimes):
 * - claude-code: the number of distinct `message.id` values among `assistant`
 *   events of `--output-format stream-json`. One model response is streamed
 *   as several events that share an id, so counting events would overcount.
 * - crewly-agent: `AgentRunResult.steps`, the number of model calls.
 *
 * Desktop actions are not counted here: the recorder logs the skill calls
 * where they happen.
 *
 * The agent runs in an empty temporary directory, without Claude Code's
 * customizations (hooks, memory, CLAUDE.md, MCP) and without the Crewly
 * environment, so that the machine's own agent setup cannot change a result.
 *
 * @module eval/desktop/desktop-eval-drivers
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentTimeoutError, DriverUnavailableError } from './desktop-eval-types.js';
import type { AgentDriver, AgentRunReport } from './desktop-eval-types.js';

/** Default per-task agent timeout. */
export const AGENT_TIMEOUT_MS = 10 * 60 * 1000;

/** Result of a finished child process. */
export interface ProcessResult {
  code: number | null;
  stdout: string;
  /** True when the process was killed for running too long. */
  timedOut?: boolean;
}

/** Process runner seam so drivers can be tested without spawning. */
export type ProcessRunner = (
  cmd: string,
  args: string[],
  opts: { stdin?: string; timeoutMs: number; cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<ProcessResult>;

/**
 * Spawn a child, feed stdin, collect stdout, enforce a timeout. The child
 * leads its own process group and the whole group is killed, so nothing it
 * started keeps driving the desktop.
 *
 * @param cmd - Executable
 * @param args - Arguments
 * @param opts - stdin text, timeout, working directory and environment
 * @returns Exit code, stdout and whether it timed out
 * @throws DriverUnavailableError when the executable cannot be started
 */
export const spawnProcess: ProcessRunner = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: true,
      cwd: opts.cwd,
      env: opts.env,
    });
    const killGroup = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    };
    // A detached child does not get the terminal's Ctrl-C, so pass it on.
    const onSignal = (signal: NodeJS.Signals): void => {
      killGroup();
      process.kill(process.pid, signal);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    let stdout = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    const done = (): void => {
      clearTimeout(timer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    };
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stdin.on('error', () => {
      /* the child exited before reading its input; 'close' reports it */
    });
    child.on('error', (e) => {
      done();
      reject(new DriverUnavailableError(`cannot start ${cmd}: ${e.message}`));
    });
    child.on('close', (code) => {
      done();
      resolve({ code, stdout, timedOut });
    });
    child.stdin.end(opts.stdin ?? '');
  });

/**
 * Environment for the agent: ours, minus what ties a process to a Crewly agent
 * or to an enclosing Claude Code session, and minus the computer-use override
 * switches (they are CREWLY_* too).
 *
 * @param env - Environment to start from
 * @returns Filtered copy
 */
export function agentEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => k === 'CREWLY_HOME' || !(k.startsWith('CREWLY_') || k === 'CLAUDECODE')),
  );
}

/**
 * Run the agent process in a fresh empty directory with the filtered
 * environment.
 *
 * @param run - Process runner
 * @param cmd - Executable
 * @param args - Arguments
 * @param opts - stdin text and timeout
 * @returns The process result
 * @throws AgentTimeoutError when the process was killed for running too long
 */
async function runIsolated(
  run: ProcessRunner,
  cmd: string,
  args: string[],
  opts: { stdin?: string; timeoutMs: number },
): Promise<ProcessResult> {
  const cwd = mkdtempSync(join(tmpdir(), 'crewly-eval-cwd-'));
  try {
    const res = await run(cmd, args, { ...opts, cwd, env: agentEnv() });
    if (res.timedOut) throw new AgentTimeoutError(`agent killed after ${opts.timeoutMs / 1000}s`);
    return res;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** Parse JSON lines, skipping anything that is not a JSON object. */
function jsonLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object') out.push(v as Record<string, unknown>);
    } catch {
      /* not JSON: ignore */
    }
  }
  return out;
}

/**
 * Prompt prefix that points the agent at the chosen skill copy.
 *
 * @param skillDir - Skill directory under test
 * @returns Text to put before the task prompt
 */
export function skillPrefix(skillDir: string): string {
  return (
    `Use the computer-use skill located at ${skillDir} for every desktop action ` +
    `(read ${skillDir}/SKILL.md, run ${skillDir}/execute.sh). Do not use any other copy of this skill.\n\n`
  );
}

/**
 * Parse Claude Code stream-json output into a run report.
 *
 * @param stdout - Raw stream-json output
 * @returns Report; roundTrips 0 means no assistant event was seen
 * @throws DriverUnavailableError when the runtime reported an error (a usage
 *   limit, for example) or ended without a result: neither is an answer
 */
export function parseClaudeStream(stdout: string): AgentRunReport {
  const ids = new Set<string>();
  let anon = 0;
  let answer: string | null = null;
  let model: string | null = null;
  for (const ev of jsonLines(stdout)) {
    if (ev.type === 'system' && ev.subtype === 'init' && typeof ev.model === 'string') {
      model = ev.model;
    } else if (ev.type === 'assistant') {
      const msg = (ev.message ?? {}) as { id?: string };
      if (typeof msg.id === 'string') ids.add(msg.id);
      else anon++;
    } else if (ev.type === 'result') {
      const text = typeof ev.result === 'string' ? ev.result : '';
      if (ev.is_error === true) {
        throw new DriverUnavailableError(`claude reported an error: ${(text || String(ev.subtype)).slice(0, 200)}`);
      }
      answer = text;
    }
  }
  const roundTrips = ids.size + anon;
  if (roundTrips > 0 && answer === null) throw new DriverUnavailableError('claude ended without a result');
  return { answer: answer ?? '', roundTrips, model };
}

/** Options for the Claude Code driver. */
export interface ClaudeCodeDriverOptions {
  /** Executable name or path. */
  bin?: string;
  /** Model to ask the CLI for; its own default when unset. */
  model?: string;
  /** Extra CLI args. */
  extraArgs?: string[];
  timeoutMs?: number;
  runner?: ProcessRunner;
}

/**
 * Driver that runs `claude -p` and reads its stream-json output.
 *
 * @param o - Options
 * @returns AgentDriver for the claude-code runtime
 */
export function createClaudeCodeDriver(o: ClaudeCodeDriverOptions = {}): AgentDriver {
  const run = o.runner ?? spawnProcess;
  return {
    runtime: 'claude-code',
    async run(prompt, { skillDir }) {
      const args = [
        '-p', skillPrefix(skillDir) + prompt,
        '--output-format', 'stream-json', '--verbose',
        '--allowedTools', 'Bash Read',
        // No hooks, memory, CLAUDE.md, skills or MCP from this machine.
        '--safe-mode',
        ...(o.model ? ['--model', o.model] : []),
        ...(o.extraArgs ?? []),
      ];
      const res = await runIsolated(run, o.bin ?? 'claude', args, { timeoutMs: o.timeoutMs ?? AGENT_TIMEOUT_MS });
      const rep = parseClaudeStream(res.stdout);
      if (rep.roundTrips === 0) {
        throw new DriverUnavailableError(`claude produced no assistant output (exit ${res.code})`);
      }
      return rep;
    },
  };
}

/**
 * Parse crewly-agent worker output (JSON lines) for one run.
 *
 * @param stdout - Worker stdout
 * @param model - Model named in the agent config
 * @returns Report
 * @throws DriverUnavailableError when the worker reported an error or no result
 */
export function parseCrewlyAgentOutput(stdout: string, model: string | null = null): AgentRunReport {
  for (const ev of jsonLines(stdout)) {
    if (ev.type === 'error') throw new DriverUnavailableError(`crewly-agent error: ${String(ev.error)}`);
    if (ev.type === 'result') {
      const d = (ev.data ?? {}) as { text?: string; steps?: number };
      return { answer: d.text ?? '', roundTrips: d.steps ?? 0, model };
    }
  }
  throw new DriverUnavailableError('crewly-agent produced no result');
}

/**
 * The model an agent config names, as `provider:modelId`.
 *
 * @param config - crewly-agent config
 * @returns Model name, or null when the config does not say
 */
export function configModel(config: Record<string, unknown>): string | null {
  const m = config['model'] as { provider?: unknown; modelId?: unknown } | undefined;
  return typeof m?.modelId === 'string' ? `${String(m.provider)}:${m.modelId}` : null;
}

/** Options for the crewly-agent driver. */
export interface CrewlyAgentDriverOptions {
  /** Agent config object sent in the `init` message. */
  config: Record<string, unknown>;
  /** Path to the crewly-agent executable. */
  bin: string;
  timeoutMs?: number;
  runner?: ProcessRunner;
}

/**
 * Driver that talks to the crewly-agent worker over stdin/stdout JSON lines.
 *
 * @param o - Options
 * @returns AgentDriver for the crewly-agent runtime
 */
export function createCrewlyAgentDriver(o: CrewlyAgentDriverOptions): AgentDriver {
  const run = o.runner ?? spawnProcess;
  return {
    runtime: 'crewly-agent',
    async run(prompt, { skillDir }) {
      const stdin =
        [
          { type: 'init', config: o.config },
          { type: 'run', runId: 'desktop-eval', message: skillPrefix(skillDir) + prompt },
          { type: 'shutdown' },
        ]
          .map((m) => JSON.stringify(m))
          .join('\n') + '\n';
      const res = await runIsolated(run, o.bin, [], { stdin, timeoutMs: o.timeoutMs ?? AGENT_TIMEOUT_MS });
      return parseCrewlyAgentOutput(res.stdout, configModel(o.config));
    },
  };
}
