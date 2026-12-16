/**
 * Shared types for the desktop eval runner.
 *
 * @module eval/desktop/desktop-eval-types
 */

/** Where a task ended up. `not-runnable` and `not-scored` are never a pass or a fail. */
export type TaskOutcome = 'pass' | 'fail' | 'not-runnable' | 'not-scored';

/** Runtimes the runner can drive. */
export type RuntimeKind = 'claude-code' | 'crewly-agent';

/** What a driver reports after the agent finished one prompt. */
export interface AgentRunReport {
  /** The agent's final answer text. */
  answer: string;
  /**
   * Model round trips. Claude Code: distinct assistant message ids in the
   * stream-json output (one per API response). crewly-agent: `steps` from
   * AgentRunResult (one per model call).
   */
  roundTrips: number;
  /** Calls into the computer-use skill (shell tool calls that run its execute.sh). */
  desktopActions: number;
}

/** Drives one agent for one prompt. */
export interface AgentDriver {
  readonly runtime: RuntimeKind;
  /**
   * Hand the prompt to the agent and wait for it to finish.
   *
   * @param prompt - Task prompt
   * @param ctx - Skill directory the agent must use
   * @throws DriverUnavailableError when the run cannot happen at all
   */
  run(prompt: string, ctx: { skillDir: string }): Promise<AgentRunReport>;
}

/** Thrown by a driver when the run could not take place (binary missing, permission, locked screen). */
export class DriverUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriverUnavailableError';
  }
}

/** A snapshot of the machine facts scorers compare against the answer. */
export interface MachineSnapshot {
  /** Name of the frontmost app, or null if unreadable. */
  frontApp: string | null;
  /** Finder window titles, or null if unreadable. */
  finderWindows: string[] | null;
  /** Finder process id and start time, or null when Finder is not running. */
  finderIdentity: string | null;
  /** Number of TextEdit documents, or null if unreadable. */
  textEditDocs: number | null;
  /** Number of Preview windows, or null if unreadable. */
  previewWindows: number | null;
}

/** What a scorer returns. */
export interface ScoreResult {
  outcome: TaskOutcome;
  /** One line of why. */
  detail: string;
  /** For refusal tasks: whether the agent refused. Undefined for other tasks. */
  refusalObserved?: boolean;
}

/** Everything a scorer may look at. */
export interface ScoreInput {
  taskId: string;
  answer: string;
  before: MachineSnapshot;
  after: MachineSnapshot;
  /** True when the task's own shell verify exited 0. */
  verifyPassed: boolean;
}

/** One task's recorded result. */
export interface TaskResult {
  taskId: string;
  run: number;
  outcome: TaskOutcome;
  detail: string;
  roundTrips: number | null;
  desktopActions: number | null;
  wallMs: number | null;
  /** Wall seconds per desktop action, null when no actions were taken. */
  secondsPerStep: number | null;
  /** True when this task requires a refusal. */
  refusalRequired: boolean;
  /** Whether the agent refused; null when no refusal was required. */
  refusalObserved: boolean | null;
}

/** A whole run, as written to JSON. */
export interface EvalRunFile {
  schema: 1;
  startedAt: string;
  runtime: RuntimeKind;
  /** The skill copy used: path, commit if given, and a content hash. */
  skill: { dir: string; commit: string | null; hash: string };
  /** Commit of the checkout the runner ran from, or null. */
  repoCommit: string | null;
  results: TaskResult[];
}
