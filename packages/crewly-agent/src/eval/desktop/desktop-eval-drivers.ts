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
 * Desktop actions are shell/tool calls whose command or arguments reference
 * the selected computer-use skill directory.
 *
 * @module eval/desktop/desktop-eval-drivers
 */

import { spawn } from 'node:child_process';
import { DriverUnavailableError } from './desktop-eval-types.js';
import type { AgentDriver, AgentRunReport } from './desktop-eval-types.js';

/** Default per-task agent timeout. */
export const AGENT_TIMEOUT_MS = 10 * 60 * 1000;

/** Result of a finished child process. */
export interface ProcessResult {
  code: number | null;
  stdout: string;
}

/** Process runner seam so drivers can be tested without spawning. */
export type ProcessRunner = (
  cmd: string,
  args: string[],
  opts: { stdin?: string; timeoutMs: number },
) => Promise<ProcessResult>;

/**
 * Spawn a child, feed stdin, collect stdout, enforce a timeout.
 *
 * @param cmd - Executable
 * @param args - Arguments
 * @param opts - stdin text and timeout
 * @returns Exit code and stdout
 * @throws DriverUnavailableError when the executable cannot be started
 */
export const spawnProcess: ProcessRunner = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new DriverUnavailableError(`cannot start ${cmd}: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout });
    });
    child.stdin.end(opts.stdin ?? '');
  });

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
 * @param skillDir - Skill directory whose execute.sh calls count as desktop actions
 * @returns Report; roundTrips 0 means no assistant event was seen
 */
export function parseClaudeStream(stdout: string, skillDir: string): AgentRunReport {
  const ids = new Set<string>();
  let anon = 0;
  let actions = 0;
  let answer = '';
  const seenTool = new Set<string>();
  for (const ev of jsonLines(stdout)) {
    if (ev.type === 'assistant') {
      const msg = (ev.message ?? {}) as { id?: string; content?: unknown };
      if (typeof msg.id === 'string') ids.add(msg.id);
      else anon++;
      if (Array.isArray(msg.content)) {
        for (const b of msg.content as Record<string, unknown>[]) {
          if (b.type !== 'tool_use' || b.name !== 'Bash') continue;
          const id = typeof b.id === 'string' ? b.id : undefined;
          if (id && seenTool.has(id)) continue;
          if (id) seenTool.add(id);
          const cmd = String((b.input as { command?: unknown } | undefined)?.command ?? '');
          if (cmd.includes(skillDir)) actions++;
        }
      }
    } else if (ev.type === 'result' && typeof ev.result === 'string') {
      answer = ev.result;
    }
  }
  return { answer, roundTrips: ids.size + anon, desktopActions: actions };
}

/** Options for the Claude Code driver. */
export interface ClaudeCodeDriverOptions {
  /** Executable name or path. */
  bin?: string;
  /** Extra CLI args, e.g. a model flag. */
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
        ...(o.extraArgs ?? []),
      ];
      const res = await run(o.bin ?? 'claude', args, { timeoutMs: o.timeoutMs ?? AGENT_TIMEOUT_MS });
      const rep = parseClaudeStream(res.stdout, skillDir);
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
 * @param skillDir - Skill directory whose calls count as desktop actions
 * @returns Report
 * @throws Error when the worker reported an error or no result
 */
export function parseCrewlyAgentOutput(stdout: string, skillDir: string): AgentRunReport {
  for (const ev of jsonLines(stdout)) {
    if (ev.type === 'error') throw new Error(`crewly-agent error: ${String(ev.error)}`);
    if (ev.type === 'result') {
      const d = (ev.data ?? {}) as { text?: string; steps?: number; toolCalls?: { args?: unknown }[] };
      const actions = (d.toolCalls ?? []).filter((c) => JSON.stringify(c.args ?? '').includes(skillDir)).length;
      return { answer: d.text ?? '', roundTrips: d.steps ?? 0, desktopActions: actions };
    }
  }
  throw new Error('crewly-agent produced no result');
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
      const res = await run(o.bin, [], { stdin, timeoutMs: o.timeoutMs ?? AGENT_TIMEOUT_MS });
      return parseCrewlyAgentOutput(res.stdout, skillDir);
    },
  };
}
