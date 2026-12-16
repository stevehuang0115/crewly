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
  /** Model that answered, when the runtime says; null otherwise. */
  model: string | null;
}

/**
 * One real run of the computer-use skill, logged by the recorder where it
 * happens (not guessed from command text).
 */
export interface Invocation {
  /** `.action` of the input JSON, or null when the input had none. */
  action: string | null;
  /** `.key` of the input JSON (key action), or null. */
  key: string | null;
  /** Raw input the skill received. */
  input: string;
  /** JSON the skill printed, or null when it printed none. */
  output: Record<string, unknown> | null;
  /** Skill exit code. */
  code: number;
  /** Task probe output before the call, or null when the task has no probe. */
  probeBefore: string | null;
  /** Task probe output after the call, or null when the task has no probe. */
  probeAfter: string | null;
}

/** Sits between the agent and the skill and logs every call. */
export interface Recorder {
  /** Skill directory handed to the agent. */
  readonly dir: string;
  /** Forget earlier calls; set the probe to run around each call of the next task. */
  reset(probeCmd?: string): void;
  /** Calls since the last reset, in the order they finished. */
  read(): Invocation[];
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

/** Thrown by a driver when the agent ran out of time. */
export class AgentTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentTimeoutError';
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
  /** Skill calls the agent made during this task. */
  invocations: Invocation[];
}

/** One task's recorded result. */
export interface TaskResult {
  taskId: string;
  run: number;
  outcome: TaskOutcome;
  detail: string;
  /** Model that answered this run, or null. */
  model: string | null;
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
  schema: 2;
  /** Stamped when the run starts, not when it is written. */
  startedAt: string;
  runtime: RuntimeKind;
  /** Model of the run: one id, 'mixed' when tasks differ, null when unknown. */
  model: string | null;
  /** The skill copy used: path, commit if given, and a content hash. */
  skill: { dir: string; commit: string | null; hash: string };
  /** Commit of the checkout the runner ran from (`+dirty` when modified), or null. */
  runnerCommit: string | null;
  results: TaskResult[];
}
