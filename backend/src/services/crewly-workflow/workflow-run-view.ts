/**
 * What a workflow run looks like right now, put together from what Crewly
 * already records: the run, its Request, and the tasks delegated under that
 * Request. Nothing here drives the run; it only reads.
 *
 * A task belongs to a step when its title starts with the step id in square
 * brackets (`[write] …`); the brief asks the decomposer to write titles that
 * way. A task without such a mark is listed apart, never guessed into a step.
 *
 * @module services/crewly-workflow/workflow-run-view
 */

import type { Team } from '../../types/index.js';
import type { Request as CrewlyRequest } from '../../types/v2/request.types.js';
import type { WorkItem, WorkItemStatus } from '../../types/v2/work-item.types.js';
import type { WorkflowRunEvent } from './workflow-run-events.js';
import type { WorkflowRun, WorkflowRunStep } from './workflow-run.service.js';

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
}

/** One step of a run with its tasks. */
export interface WorkflowRunStepView extends WorkflowRunStep {
  state: WorkflowRunStepState;
  /** True when `done` was concluded from a later step having tasks, not from tasks of this step. */
  inferred?: boolean;
  /** True when the run waits for the owner after this step. */
  ownerGate?: boolean;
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

/**
 * Reads the step a task title names.
 *
 * @param title - Task title
 * @param stepIds - Step ids of the workflow
 * @returns The step id, or null when the title starts with no known step mark
 *
 * @example
 * ```typescript
 * stepOfTitle('[write] Draft for X', ['plan', 'write']); // 'write'
 * ```
 */
export function stepOfTitle(title: string, stepIds: readonly string[]): string | null {
  const mark = STEP_MARK.exec(title)?.[1]?.toLowerCase();
  if (!mark) return null;
  return stepIds.find((id) => id.toLowerCase() === mark) ?? null;
}

function taskOf(item: WorkItem, names: Map<string, string>): WorkflowRunTask {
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
  };
}

function stepState(tasks: readonly WorkflowRunTask[]): WorkflowRunStepState {
  if (tasks.length === 0) return 'not-started';
  if (tasks.some((t) => t.state === 'waiting' || t.state === 'working' || t.state === 'handed-in' || t.state === 'sent-back')) return 'working';
  if (tasks.some((t) => t.state === 'stuck')) return 'stuck';
  return tasks.some((t) => t.state === 'done') ? 'done' : 'not-started';
}

function runState(run: WorkflowRun, request: CrewlyRequest | null): WorkflowRunState {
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
  for (const item of sorted) {
    const step = stepOfTitle(item.title, stepIds);
    (step ? byStep.get(step)! : otherTasks).push(taskOf(item, names));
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

  const times = [run.startedAt, run.timeUpSentAt, run.closedAt, request?.updatedAt, ...sorted.flatMap((i) => [i.createdAt, i.startedAt, i.statusChangedAt, i.completedAt])];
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
