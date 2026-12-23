/**
 * What happened in a workflow run, as a list of hand-offs: who gave what to
 * whom, in order. The owner's run page replays it.
 *
 * Crewly keeps the present state of a run (its Request and its tasks), not its
 * past. So every time a run is looked at, {@link deriveWorkflowRunEvents} reads
 * the hand-offs the present state proves, and {@link WorkflowRunEventLog}
 * appends the ones it has not kept yet to a file per run. A task that was sent
 * back and handed in again leaves both hand-offs in the file, although the task
 * itself only remembers the last one.
 *
 * Messages between the agents of a run are different: each one is written to
 * the file when it is sent ({@link WorkflowRunService.noteMessage}).
 *
 * A state that came and went between two looks is not recorded: a run is
 * looked at once a minute while it is open, and whenever its page is read.
 *
 * @module services/crewly-workflow/workflow-run-events
 */

import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Team } from '../../types/index.js';
import type { Request as CrewlyRequest } from '../../types/v2/request.types.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import type { WorkflowRun } from './workflow-run.service.js';
import { stepOfItem } from './workflow-run-view.js';

/** Folder of the event files, under the Crewly home. */
export const WORKFLOW_RUN_EVENTS_DIR = 'workflow-run-events';

/** Most events kept for one run; later ones are not recorded. */
export const WORKFLOW_RUN_EVENTS_MAX = 600;

/** Longest text kept with an event. */
export const WORKFLOW_RUN_EVENT_TEXT_MAX = 400;

/** The owner, as one end of a hand-off. */
export const RUN_EVENT_OWNER = 'owner';

/** Crewly itself, as the sender of a time-limit notice. */
export const RUN_EVENT_CREWLY = 'crewly';

/**
 * Kind of hand-off.
 * - `brief`: the owner started the run; the lead got the brief
 * - `assigned`: a task was given to an agent
 * - `started`: the agent began the task
 * - `handed-in`: the agent says it is done and waits for the check
 * - `done`: the agent finished a task that needs no check
 * - `accepted`: the task was checked and accepted
 * - `sent-back`: the check failed; the task went back
 * - `stuck`: the agent cannot go on
 * - `dropped`: the task was cancelled
 * - `message`: one agent of the run wrote to another (the words they sent)
 * - `asked-owner`: the run waits for the owner
 * - `finished`: the run is done
 * - `stopped`: the run was cancelled
 * - `time-up`: Crewly told the lead the time limit ended
 */
export type WorkflowRunEventKind =
  | 'brief'
  | 'assigned'
  | 'started'
  | 'handed-in'
  | 'done'
  | 'accepted'
  | 'sent-back'
  | 'stuck'
  | 'dropped'
  | 'message'
  | 'asked-owner'
  | 'finished'
  | 'stopped'
  | 'time-up';

/** One hand-off. `from` and `to` are session names, {@link RUN_EVENT_OWNER} or {@link RUN_EVENT_CREWLY}. */
export interface WorkflowRunEvent {
  /** Stable for the same fact, so it is recorded once. */
  id: string;
  at: string;
  kind: WorkflowRunEventKind;
  from: string;
  fromName?: string;
  /** Absent when nothing changed hands (an agent started its own task). */
  to?: string;
  toName?: string;
  /**
   * Step of the workflow the hand-off belongs to, on every event where it is
   * known: a task's own step (a check or a retry has the step of the task it
   * follows), and for a message the step both agents are working on.
   */
  step?: string;
  taskId?: string;
  /** Title of the task, or the reason given. */
  text?: string;
}

const clip = (text: string): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > WORKFLOW_RUN_EVENT_TEXT_MAX ? `${one.slice(0, WORKFLOW_RUN_EVENT_TEXT_MAX - 1)}…` : one;
};

/**
 * Finds the words an agent left with a task's result.
 *
 * @param item - The task
 * @returns The first summary or message found, or ''
 */
function resultText(item: WorkItem): string {
  for (const box of [item.output, item.result]) {
    for (const key of ['summary', 'message', 'reason']) {
      const value = box?.[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  return '';
}

/**
 * Reads the hand-offs that the present state of a run proves.
 *
 * @param run - The run
 * @param request - Its Request, or null when it is gone
 * @param items - The tasks under the Request
 * @param team - The team, for member names
 * @returns Events, oldest first
 */
export function deriveWorkflowRunEvents(run: WorkflowRun, request: CrewlyRequest | null, items: readonly WorkItem[], team?: Team): WorkflowRunEvent[] {
  const names = new Map((team?.members ?? []).map((m) => [m.sessionName, m.name]));
  if (run.decomposerName) names.set(run.decomposerSession, run.decomposerName);
  const stepIds = (run.steps ?? []).map((s) => s.id);
  const byId = new Map(items.map((i) => [i.id, i]));
  const lead = run.decomposerSession;
  const out: WorkflowRunEvent[] = [];

  const add = (e: Omit<WorkflowRunEvent, 'fromName' | 'toName'>): void => {
    const { text, to, ...rest } = e;
    const shown = text ? clip(text) : '';
    out.push({
      ...rest,
      ...(names.has(e.from) ? { fromName: names.get(e.from) } : {}),
      ...(to && to !== e.from ? { to, ...(names.has(to) ? { toName: names.get(to) } : {}) } : {}),
      ...(shown ? { text: shown } : {}),
    });
  };

  add({ id: 'brief', at: run.startedAt, kind: 'brief', from: RUN_EVENT_OWNER, to: lead, text: request?.title ?? run.workflowName ?? run.workflowId });

  for (const item of items) {
    const who = item.target;
    if (!who) continue;
    // Whoever holds the parent task gave this one; otherwise the lead did.
    const giver = (item.parentWorkItemId ? byId.get(item.parentWorkItemId)?.target : undefined) ?? lead;
    const step = stepOfItem(item, stepIds, byId) ?? undefined;
    const about = { taskId: item.id, ...(step ? { step } : {}) };
    add({ id: `${item.id}:assigned`, at: item.createdAt, kind: 'assigned', from: giver, to: who, text: item.title, ...about });
    if (item.startedAt) add({ id: `${item.id}:started`, at: item.startedAt, kind: 'started', from: who, ...about });

    const at = item.statusChangedAt ?? item.completedAt;
    if (!at) continue;
    const id = `${item.id}:${item.status}:${at}`;
    const reason = item.blockedReason ?? item.cancelReason ?? item.error ?? '';
    switch (item.status) {
      case 'done_by_worker':
        add({ id, at, kind: 'handed-in', from: who, to: giver, text: resultText(item) || item.title, ...about });
        break;
      case 'verified':
        add({ id, at, kind: 'accepted', from: giver, to: who, text: item.title, ...about });
        break;
      case 'done':
        add({ id, at, kind: 'done', from: who, to: giver, text: resultText(item) || item.title, ...about });
        break;
      case 'rejected':
        add({ id, at, kind: 'sent-back', from: giver, to: who, text: reason || resultText(item) || item.title, ...about });
        break;
      case 'blocked':
      case 'escalated':
      case 'failed':
        add({ id, at, kind: 'stuck', from: who, to: giver, text: reason || item.title, ...about });
        break;
      case 'cancelled':
        add({ id, at, kind: 'dropped', from: giver, to: who, text: reason || item.title, ...about });
        break;
      default:
        break;
    }
  }

  if (run.timeUpSentAt) add({ id: 'time-up', at: run.timeUpSentAt, kind: 'time-up', from: RUN_EVENT_CREWLY, to: lead });
  if (request) {
    const id = `request:${request.status}:${request.updatedAt}`;
    if (request.status === 'waiting_confirmation' || request.status === 'awaiting_followup') add({ id, at: request.updatedAt, kind: 'asked-owner', from: lead, to: RUN_EVENT_OWNER, text: request.title });
    else if (request.status === 'done') add({ id: 'request:done', at: request.updatedAt, kind: 'finished', from: lead, to: RUN_EVENT_OWNER, text: request.title });
    else if (request.status === 'cancelled') add({ id: 'request:cancelled', at: request.updatedAt, kind: 'stopped', from: RUN_EVENT_OWNER, to: lead });
  }

  return sortRunEvents(out);
}

/** Statuses of a task nobody works on any more. */
const FINISHED_STATUSES: ReadonlySet<WorkItem['status']> = new Set<WorkItem['status']>(['done', 'verified', 'cancelled', 'failed']);

/**
 * The step a message between two agents of a run is about, read from the
 * tasks they hold right now: the one step all of their open tasks share, else
 * the one step the open tasks of whoever is not the lead share.
 *
 * @param run - The run (its steps and its lead)
 * @param items - The tasks under the run's Request
 * @param from - Sender session
 * @param to - Receiver session
 * @returns The step id, or undefined when the tasks do not single one out
 */
export function stepOfMessage(run: Pick<WorkflowRun, 'steps' | 'decomposerSession'>, items: readonly WorkItem[], from: string, to: string): string | undefined {
  const stepIds = (run.steps ?? []).map((s) => s.id);
  if (stepIds.length === 0) return undefined;
  const byId = new Map(items.map((i) => [i.id, i]));
  const stepsOf = (sessions: readonly string[]): string[] => {
    const found = new Set<string>();
    for (const item of items) {
      if (!item.target || !sessions.includes(item.target) || FINISHED_STATUSES.has(item.status)) continue;
      const step = stepOfItem(item, stepIds, byId);
      if (step) found.add(step);
    }
    return [...found];
  };
  const both = stepsOf([from, to]);
  if (both.length === 1) return both[0];
  const others = [from, to].filter((s) => s !== run.decomposerSession);
  const theirs = others.length < 2 ? stepsOf(others) : [];
  return theirs.length === 1 ? theirs[0] : undefined;
}

/** Order within one instant: a task is given before it is started, and so on. */
const KIND_ORDER: Record<WorkflowRunEventKind, number> = {
  brief: 0,
  assigned: 1,
  started: 2,
  'handed-in': 3,
  done: 3,
  'sent-back': 4,
  stuck: 4,
  accepted: 5,
  dropped: 5,
  message: 5,
  'time-up': 6,
  'asked-owner': 7,
  finished: 8,
  stopped: 8,
};

/**
 * Sorts events by time, then by what must come first.
 *
 * @param events - Events in any order
 * @returns A sorted copy
 */
export function sortRunEvents(events: readonly WorkflowRunEvent[]): WorkflowRunEvent[] {
  return [...events].sort((a, b) => a.at.localeCompare(b.at) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id.localeCompare(b.id));
}

/** Run ids are made by Crewly; anything else never names a file. */
const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** Keeps the hand-offs of each run in a file of its own. */
export class WorkflowRunEventLog {
  private writing: Promise<unknown> = Promise.resolve();

  /**
   * @param homeDir - The Crewly home
   */
  constructor(private readonly homeDir: string) {}

  private file(runId: string): string | null {
    return SAFE_RUN_ID.test(runId) ? path.join(this.homeDir, WORKFLOW_RUN_EVENTS_DIR, `${runId}.jsonl`) : null;
  }

  /**
   * Reads what is kept for a run.
   *
   * @param runId - The run
   * @returns Events in the order they were written; lines that do not parse are skipped
   */
  async read(runId: string): Promise<WorkflowRunEvent[]> {
    const file = this.file(runId);
    if (!file) return [];
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return [];
    }
    const out: WorkflowRunEvent[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as WorkflowRunEvent;
        if (e && typeof e.id === 'string' && typeof e.at === 'string' && typeof e.kind === 'string' && typeof e.from === 'string') out.push(e);
      } catch {
        // A line cut short by a crash: the others still count.
      }
    }
    return out;
  }

  /**
   * Adds the events not kept yet, and returns everything known for the run.
   * When the file cannot be written the seen events are still returned. A
   * kept event without a step is returned with the step `seen` has for it
   * (the file is not rewritten).
   *
   * @param runId - The run
   * @param seen - Events read from the present state
   * @returns Kept and new events, sorted
   */
  async record(runId: string, seen: readonly WorkflowRunEvent[]): Promise<WorkflowRunEvent[]> {
    const work = this.writing.then(async () => {
      const kept = await this.read(runId);
      const have = new Set(kept.map((e) => e.id));
      const fresh = seen.filter((e) => !have.has(e.id)).slice(0, Math.max(0, WORKFLOW_RUN_EVENTS_MAX - kept.length));
      const file = this.file(runId);
      if (file && fresh.length > 0) {
        try {
          await mkdir(path.dirname(file), { recursive: true });
          await appendFile(file, fresh.map((e) => `${JSON.stringify(e)}\n`).join(''), 'utf8');
        } catch {
          // Shown now, not kept: the next look tries again.
        }
      }
      // A hand-off kept before its step could be read gets the step this look read for it.
      const stepNow = new Map(seen.filter((e) => e.step).map((e) => [e.id, e.step as string]));
      const known = kept.map((e) => (!e.step && stepNow.has(e.id) ? { ...e, step: stepNow.get(e.id) } : e));
      return sortRunEvents([...known, ...fresh]);
    });
    this.writing = work.catch(() => undefined);
    return work;
  }

  /**
   * Removes the files of runs that are no longer remembered.
   *
   * @param keep - Ids of the remembered runs
   * @returns How many files were removed
   */
  async prune(keep: ReadonlySet<string>): Promise<number> {
    const dir = path.join(this.homeDir, WORKFLOW_RUN_EVENTS_DIR);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith('.jsonl') || keep.has(name.slice(0, -'.jsonl'.length))) continue;
      await rm(path.join(dir, name), { force: true }).then(
        () => (removed += 1),
        () => undefined,
      );
    }
    return removed;
  }
}
