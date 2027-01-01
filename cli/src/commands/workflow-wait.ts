/**
 * `crewly workflow wait [runId]`: returns when something new is waiting for
 * the owner (a decision, a run that finished or is stuck, an agent that
 * cannot work).
 *
 * The owner's coding agent starts it as a background command after it hands
 * work to Crewly: the command ending is what brings that agent back to look
 * at `crewly_inbox`. Crewly itself cannot interrupt it.
 *
 * @module cli/commands/workflow-wait
 */

import { brand } from '../../../config/brand.js';
import { inboxFingerprint, readInbox, type Inbox } from '../../../backend/src/services/mcp-inbox-tools.js';

/** Timing of the wait. */
export const WORKFLOW_WAIT = {
  POLL_MS: 15_000,
  DEFAULT_TIMEOUT_MINUTES: 60,
  MAX_TIMEOUT_MINUTES: 24 * 60,
  /** Failed reads in a row before the wait gives up. */
  MAX_FAILURES: 8,
} as const;

/** Exit codes: something is waiting / nothing came before the time ran out / the backend was not reachable. */
export const WORKFLOW_WAIT_EXIT = { CHANGED: 0, TIMED_OUT: 3, UNREACHABLE: 1 } as const;

/** What the wait touches outside itself. */
export interface WorkflowWaitDeps {
  print: (line: string) => void;
  fetch: (apiPath: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** Options of the wait. */
export interface WorkflowWaitOptions {
  /** Minutes before it gives up. */
  timeout?: string;
}

function describe(inbox: Inbox, before: Set<string>): string[] {
  const lines: string[] = [];
  for (const d of inbox.decisions) if (!before.has(`d:${d.decisionId}`)) lines.push(`Decision ${d.decisionId} from ${d.askedBy}: ${d.question.replace(/\s+/g, ' ').slice(0, 160)}`);
  for (const r of inbox.runs) if (!before.has(`r:${r.runId}:${r.state}`)) lines.push(`Run ${r.runId} of "${r.workflow}" is ${r.state}`);
  for (const a of inbox.agentsBlocked) if (!before.has(`a:${a.team}/${a.agent}:${a.why}`)) lines.push(`${a.agent} (${a.team}) ${a.why}`);
  return lines;
}

/**
 * Waits until the inbox holds something it did not hold when the wait began.
 * What was already waiting does not end it, so it can be started again
 * right after the owner dealt with the last thing.
 *
 * @param runId - Only this run and its team; without it, everything
 * @param options - Flags
 * @param deps - Outside effects
 * @returns Exit code (see {@link WORKFLOW_WAIT_EXIT})
 */
export async function workflowWait(runId: string | undefined, options: WorkflowWaitOptions, deps: WorkflowWaitDeps): Promise<number> {
  const asked = Number(options.timeout ?? WORKFLOW_WAIT.DEFAULT_TIMEOUT_MINUTES);
  const minutes = Number.isFinite(asked) && asked > 0 ? Math.min(asked, WORKFLOW_WAIT.MAX_TIMEOUT_MINUTES) : WORKFLOW_WAIT.DEFAULT_TIMEOUT_MINUTES;
  const until = deps.now() + minutes * 60_000;
  const filter = runId ? { runId } : {};

  let before: Set<string> | null = null;
  let failures = 0;
  for (;;) {
    let inbox: Inbox | null = null;
    try {
      inbox = await readInbox(deps.fetch, filter, deps.now());
      failures = 0;
    } catch (error) {
      failures += 1;
      if (before === null || failures >= WORKFLOW_WAIT.MAX_FAILURES) {
        deps.print(brand`Crewly backend is not reachable (${(error as Error).message}). Run \`crewly start\`.`);
        return WORKFLOW_WAIT_EXIT.UNREACHABLE;
      }
    }
    if (inbox) {
      if (before === null) {
        before = new Set(inboxFingerprint(inbox).split('|').filter(Boolean));
      } else {
        const fresh = describe(inbox, before);
        if (fresh.length > 0) {
          for (const line of fresh) deps.print(line);
          deps.print('Read it with crewly_inbox.');
          return WORKFLOW_WAIT_EXIT.CHANGED;
        }
      }
    }
    if (deps.now() >= until) {
      deps.print(`Nothing new for the owner in ${minutes} minutes.`);
      return WORKFLOW_WAIT_EXIT.TIMED_OUT;
    }
    await deps.sleep(WORKFLOW_WAIT.POLL_MS);
  }
}
