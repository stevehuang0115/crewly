/**
 * What a workflow run looks like right now, put together from what Crewly
 * already records: the run, its Request, and the tasks delegated under that
 * Request. Nothing here drives the run; it only reads.
 *
 * A task belongs to a step when it names one: `metadata.workflowStep`, else a
 * title that starts with the step id in square brackets (`[write] …`; the
 * brief asks the decomposer to write titles that way). A check or a retry of
 * a task (`Verify: …`, `Retry 1/3: …`) belongs to the step of the task it
 * follows. A task that names no step is listed apart, never guessed into one.
 *
 * @module services/crewly-workflow/workflow-run-view
 */

import { FRESH_TASK_CONVERSATION_CONSTANTS } from '../../constants.js';
import type { Team } from '../../types/index.js';
import type { Request as CrewlyRequest } from '../../types/v2/request.types.js';
import type { WorkItem, WorkItemStatus } from '../../types/v2/work-item.types.js';
import type { WorkflowRunEvent } from './workflow-run-events.js';
import type { WorkflowRun, WorkflowRunStep } from './workflow-run.service.js';
import type { StepProgress } from './workflow-keeper.js';

/** Where one delegated task stands, in the words the page uses. */
export type WorkflowRunTaskState = 'waiting' | 'working' | 'handed-in' | 'done' | 'sent-back' | 'stuck' | 'dropped';

/** Where one step stands. */
export type WorkflowRunStepState = 'not-started' | 'working' | 'stuck' | 'done';

/** Where the whole run stands. */
export type WorkflowRunState = 'running' | 'waiting-owner' | 'stuck' | 'time-up' | 'done' | 'cancelled' | 'unknown';

/** One delegated task of a run. */
export interface WorkflowRunTask {
  id: string;
  title: string;
  /** Session the task went to. */
  session?: string;
  /** Name of the member behind that session, when the team still has them. */
  member?: string;
  state: WorkflowRunTaskState;
  /** The task pool status the state was read from. */
  status: WorkItemStatus;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  /** Why it is stuck or was dropped, when recorded. */
  reason?: string;
  /** Set for a task that follows another one: a check of its result (`verify`) or another try at it (`retry`). */
  follows?: WorkflowRunTaskFollowUp;
  /** The task this one checks or retries, when it is known. */
  followsTaskId?: string;
}

/** How a task follows another one. */
export type WorkflowRunTaskFollowUp = 'verify' | 'retry';

/** One step of a run with its tasks. */
export interface WorkflowRunStepView extends WorkflowRunStep {
  state: WorkflowRunStepState;
  /** True when `done` was concluded from a later step having tasks, not from tasks of this step. */
  inferred?: boolean;
  /** True when the run waits for the owner after this step. */
  ownerGate?: boolean;
  /** What the run itself recorded about the step (runs whose steps are kept in code or reported by a program). */
  progress?: StepProgress;
  tasks: WorkflowRunTask[];
}

/** A run as the page shows it. */
export interface WorkflowRunView {
  run: WorkflowRun;
  state: WorkflowRunState;
  request: { id: string; title: string; status: string } | null;
  steps: WorkflowRunStepView[];
  /** Tasks under the Request whose title names no step. */
  otherTasks: WorkflowRunTask[];
  /**
   * Hand-offs of the run, oldest first: who gave what to whom. Added by the
   * run service; absent when the view is built without it.
   */
  events?: WorkflowRunEvent[];
  /** Latest time anything of the run changed. */
  lastActivityAt: string;
}

const TASK_STATE: Record<WorkItemStatus, WorkflowRunTaskState> = {
  queued: 'waiting',
  scheduled: 'waiting',
  proposed: 'waiting',
  accepted: 'waiting',
  running: 'working',
  done_by_worker: 'handed-in',
  verified: 'done',
  done: 'done',
  rejected: 'sent-back',
  blocked: 'stuck',
  escalated: 'stuck',
  failed: 'stuck',
  cancelled: 'dropped',
};

const STEP_MARK = /^\s*\[([A-Za-z0-9_-]+)\]/;

/** What Crewly puts in front of the title of a check (`Verify: `, `Review: `). */
const VERIFY_PREFIX = /^\s*(?:Verify|Review)\s*:\s*/i;

/** What Crewly puts in front of the title of a retry (`Retry 2/3: `, `Retry 1/2 (different approach): `). */
const RETRY_PREFIX = /^\s*Retry\s+\d+\s*\/\s*\d+(?:\s*\([^)]*\))?\s*:\s*/i;

/** Most follow-up prefixes read off one title (a retry of a check of a retry …). */
const FOLLOW_UP_PREFIX_MAX = 8;

/** Most tasks walked from a follow-up back to the task that names the step. */
const FOLLOW_UP_CHAIN_MAX = 16;

/** The id suffix of a retry (`<id>:retry:2`); the other follow-up suffixes are checks. */
const RETRY_ID_MARKER = ':retry:';

/** Key under a task's `metadata` that names its workflow step outright. */
export const WORKFLOW_STEP_METADATA_KEY = 'workflowStep';

/**
 * Takes the follow-up prefixes off a title.
 *
 * @param title - Task title
 * @returns The title without them, and the outermost kind of follow-up found
 */
function withoutFollowUpPrefixes(title: string): { rest: string; follows?: WorkflowRunTaskFollowUp } {
  let rest = title;
  let follows: WorkflowRunTaskFollowUp | undefined;
  for (let i = 0; i < FOLLOW_UP_PREFIX_MAX; i += 1) {
    const verify = VERIFY_PREFIX.exec(rest);
    const retry = verify ? null : RETRY_PREFIX.exec(rest);
    const hit = verify ?? retry;
    if (!hit) break;
    follows ??= verify ? 'verify' : 'retry';
    rest = rest.slice(hit[0].length);
  }
  return { rest, ...(follows ? { follows } : {}) };
}

/**
 * Reads the step a task title names. The mark may come after what Crewly puts
 * in front of a check or a retry.
 *
 * @param title - Task title
 * @param stepIds - Step ids of the workflow
 * @returns The step id, or null when the title starts with no known step mark
 *
 * @example
 * ```typescript
 * stepOfTitle('[write] Draft for X', ['plan', 'write']); // 'write'
 * stepOfTitle('Verify: [write] Draft for X', ['plan', 'write']); // 'write'
 * stepOfTitle('Retry 1/3: [write] Draft for X', ['plan', 'write']); // 'write'
 * ```
 */
export function stepOfTitle(title: string, stepIds: readonly string[]): string | null {
  const mark = STEP_MARK.exec(withoutFollowUpPrefixes(title).rest)?.[1]?.toLowerCase();
  if (!mark) return null;
  return stepIds.find((id) => id.toLowerCase() === mark) ?? null;
}

/**
 * How a task follows another one, read from its id (`<id>:verify:<id>`,
 * `<id>:retry:2`), what it records, or its title.
 *
 * @param item - The task
 * @returns `verify`, `retry`, or undefined for a task of its own
 */
export function followUpKindOf(item: Pick<WorkItem, 'id' | 'title' | 'metadata'>): WorkflowRunTaskFollowUp | undefined {
  // The title first: the id of a check of a retry (`a:retry:1:verify:a:retry:1`) ends like a retry's.
  const titled = withoutFollowUpPrefixes(item.title).follows;
  if (titled) return titled;
  if (typeof item.metadata?.retryAttempt === 'number') return 'retry';
  const last = Math.max(...FRESH_TASK_CONVERSATION_CONSTANTS.ROOT_SUFFIX_MARKERS.map((m) => item.id.lastIndexOf(m)));
  if (last <= 0) return undefined;
  return item.id.startsWith(RETRY_ID_MARKER, last) ? 'retry' : 'verify';
}

/**
 * The task a follow-up checks or retries: its parent, else the task its id is built on.
 *
 * @param item - A follow-up task
 * @param byId - Tasks of the run by id
 * @returns That task, or undefined when it is not among the run's tasks
 */
function followedTask(item: WorkItem, byId: ReadonlyMap<string, WorkItem>): WorkItem | undefined {
  const source = item.metadata?.sourceWorkItemId;
  const cut = Math.max(...FRESH_TASK_CONVERSATION_CONSTANTS.ROOT_SUFFIX_MARKERS.map((m) => item.id.lastIndexOf(m)));
  const ids = [item.parentWorkItemId, typeof source === 'string' ? source : undefined, cut > 0 ? item.id.slice(0, cut) : undefined];
  for (const id of ids) {
    const found = id && id !== item.id ? byId.get(id) : undefined;
    if (found) return found;
  }
  return undefined;
}

/**
 * Reads the step a task belongs to: the one it names (`metadata.workflowStep`,
 * else its title), else — for a check or a retry — the step of the task it follows.
 *
 * @param item - The task
 * @param stepIds - Step ids of the workflow
 * @param byId - Tasks of the run by id, to follow a check or retry back to its task
 * @returns The step id, or null when no step is named
 */
export function stepOfItem(item: WorkItem, stepIds: readonly string[], byId: ReadonlyMap<string, WorkItem> = new Map()): string | null {
  const seen = new Set<string>();
  let cur: WorkItem | undefined = item;
  while (cur && !seen.has(cur.id) && seen.size < FOLLOW_UP_CHAIN_MAX) {
    seen.add(cur.id);
    const named = cur.metadata?.[WORKFLOW_STEP_METADATA_KEY];
    const explicit = typeof named === 'string' ? stepIds.find((id) => id.toLowerCase() === named.trim().toLowerCase()) : undefined;
    const step = explicit ?? stepOfTitle(cur.title, stepIds);
    if (step) return step;
    // Only a check or a retry takes its step from another task.
    cur = followUpKindOf(cur) ? followedTask(cur, byId) : undefined;
  }
  return null;
}

function taskOf(item: WorkItem, names: Map<string, string>, byId: ReadonlyMap<string, WorkItem>): WorkflowRunTask {
  const follows = followUpKindOf(item);
  const followed = follows ? followedTask(item, byId) : undefined;
  const state = TASK_STATE[item.status] ?? 'waiting';
  const ended = item.completedAt ?? (state === 'working' || state === 'waiting' ? undefined : item.statusChangedAt);
  const reason = item.blockedReason ?? item.cancelReason ?? item.error;
  return {
    id: item.id,
    title: item.title,
    ...(item.target ? { session: item.target } : {}),
    ...(item.target && names.has(item.target) ? { member: names.get(item.target) } : {}),
    state,
    status: item.status,
    createdAt: item.createdAt,
    ...(item.startedAt ? { startedAt: item.startedAt } : {}),
    ...(ended ? { endedAt: ended } : {}),
    ...(reason && (state === 'stuck' || state === 'dropped') ? { reason } : {}),
    ...(follows ? { follows } : {}),
    ...(followed ? { followsTaskId: followed.id } : {}),
  };
}

function stepState(tasks: readonly WorkflowRunTask[]): WorkflowRunStepState {
  if (tasks.length === 0) return 'not-started';
  if (tasks.some((t) => t.state === 'waiting' || t.state === 'working' || t.state === 'handed-in' || t.state === 'sent-back')) return 'working';
  if (tasks.some((t) => t.state === 'stuck')) return 'stuck';
  return tasks.some((t) => t.state === 'done') ? 'done' : 'not-started';
}

function runState(run: WorkflowRun, request: CrewlyRequest | null): WorkflowRunState {
  if (run.flow === 'kept' || run.flow === 'program') {
    // The run's own record says where it is; its Request (a program run has none) only says it was cancelled.
    if (request?.status === 'cancelled' || run.outcome === 'stopped') return 'cancelled';
    if (run.outcome === 'done') return 'done';
    if (run.outcome === 'failed') return 'stuck';
    if (run.waitingOwner) return 'waiting-owner';
    if (Object.values(run.progress ?? {}).some((p) => p.state === 'stuck')) return 'stuck';
    return run.timeUpSentAt ? 'time-up' : 'running';
  }
  if (!request) return 'unknown';
  if (request.status === 'cancelled') return 'cancelled';
  if (request.status === 'done') return 'done';
  if (request.status === 'waiting_confirmation' || request.status === 'awaiting_followup') return 'waiting-owner';
  if (run.timeUpSentAt) return 'time-up';
  if (request.status === 'blocked') return 'stuck';
  return 'running';
}

/**
 * Builds the view of a run.
 *
 * @param run - The remembered run
 * @param steps - Steps of the workflow, in order (the run's own copy, or the file's)
 * @param request - The run's Request, or null when it is gone
 * @param items - Tasks recorded under that Request
 * @param team - The team, for member names
 * @param ownerGates - Step ids after which the run waits for the owner
 * @returns The view
 */
export function buildWorkflowRunView(
  run: WorkflowRun,
  steps: readonly WorkflowRunStep[],
  request: CrewlyRequest | null,
  items: readonly WorkItem[],
  team?: Team,
  ownerGates: readonly string[] = [],
): WorkflowRunView {
  const names = new Map((team?.members ?? []).map((m) => [m.sessionName, m.name]));
  const stepIds = steps.map((s) => s.id);
  const byStep = new Map<string, WorkflowRunTask[]>(stepIds.map((id) => [id, []]));
  const otherTasks: WorkflowRunTask[] = [];
  const sorted = [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const item of sorted) {
    const step = stepOfItem(item, stepIds, byId);
    (step ? byStep.get(step)! : otherTasks).push(taskOf(item, names, byId));
  }

  const views: WorkflowRunStepView[] = steps.map((step) => {
    const tasks = byStep.get(step.id) ?? [];
    return { ...step, state: stepState(tasks), ...(ownerGates.includes(step.id) ? { ownerGate: true } : {}), tasks };
  });
  // A step the decomposer does itself leaves no task. Once a later step has tasks, it is behind us.
  const lastWithTasks = views.reduce((last, v, i) => (v.tasks.length > 0 ? i : last), -1);
  views.forEach((v, i) => {
    if (v.tasks.length === 0 && i < lastWithTasks) {
      v.state = 'done';
      v.inferred = true;
    }
  });

  if (run.flow === 'kept' || run.flow === 'program') {
    for (const v of views) {
      const p = run.progress?.[v.id];
      v.state = p?.state ?? 'not-started';
      delete v.inferred;
      if (p) v.progress = p;
    }
  }

  const times = [run.startedAt, run.timeUpSentAt, run.closedAt, request?.updatedAt, ...Object.values(run.progress ?? {}).flatMap((p) => [p.startedAt, p.endedAt]), ...sorted.flatMap((i) => [i.createdAt, i.startedAt, i.statusChangedAt, i.completedAt])];
  const lastActivityAt = times.filter((t): t is string => typeof t === 'string' && t.length > 0).sort().pop() ?? run.startedAt;

  return {
    run,
    state: runState(run, request),
    request: request ? { id: request.id, title: request.title, status: request.status } : null,
    steps: views,
    otherTasks,
    lastActivityAt,
  };
}
