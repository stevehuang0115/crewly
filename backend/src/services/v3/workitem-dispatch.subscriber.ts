/**
 * WorkItem Dispatch Subscriber
 *
 * Pushes a `[CREWLY-DISPATCH]` system message to the **target session** every
 * time a WorkItem is added to the pool with a specific target. Closes the
 * "queued → claimed" gap that {@link AgentAutoClaimService} cannot cover:
 * AutoClaim is *pull* (reacts to `agent:idle` / `task:done`); this subscriber
 * is *push* (reacts to `workitem:queued`). The two compose:
 *
 *   - Fresh queued WI lands → this fires → target sees the prompt, runs
 *     `poll-tasks`, claims the WI.
 *   - Agent later goes idle → AutoClaim fires → it picks the next WI.
 *
 * **Why both are needed.** AutoClaim's startup recovery
 * ({@link AgentAutoClaimService.recoverPendingTasks}) skips WIs whose
 * target agent is already `active` on the assumption that "an active agent
 * will claim it on its own". Empirically (2026-05-06 dogfood) that's false:
 * an agent in the middle of a long thought stream never emits the
 * `agent:idle` event AutoClaim listens to, so targeted WIs sit in the pool
 * untouched. This subscriber covers exactly that case.
 *
 * **Integration with AgentAutoClaim.** The recovery path's `active` branch
 * delegates here via {@link WorkItemDispatchSubscriber.dispatchTo}, so both
 * paths emit the identical message. No double-fire because the dedup Set
 * is shared across both call-sites.
 *
 * **Dedup contract.** Each WI is dispatched at most once per process
 * lifetime (in-memory `Set<workItemId>`). Backend restart resets the set —
 * which is the desired behavior since startup backfill needs to re-fire for
 * the queued WIs that survived the restart.
 *
 * **Direct hand-overs.** team-leader `delegate-task` creates the WI and then
 * delivers the full brief itself through `/terminal/:s/deliver` with the
 * WI id. That deliver claims the same dedup key
 * ({@link WorkItemDispatchSubscriber.claimDirectDelivery}), and WIs it
 * creates carry `metadata.directDelivery`, for which the `workitem:queued`
 * push waits {@link DIRECT_DELIVERY_CONSTANTS.GRACE_MS} and then only fires
 * if nobody delivered the task — so the task reaches the agent once and the
 * fresh-conversation clear runs once, before that first delivery.
 *
 * **Not the orchestrator.** The `workitem:queued` push skips `crewly-orc`
 * targets: the orc's WIs keep reaching it through the reconciler (which has
 * per-item cooldowns), so reviving this listener does not add orc wakes.
 *
 * @module services/v3/workitem-dispatch.subscriber
 */

import { formatReminderAge } from '../orc/harness-reminder.js';
import { isSessionPaused } from '../team/team-pause.registry.js';
import axios from 'axios';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { TaskPoolService } from '../task-pool/task-pool.service.js';
import type { TeamBudgetGateService } from '../budget/team-budget-gate.service.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import { getLocalApiBaseUrl } from '../../utils/local-api-url.utils.js';
import { AUTORUN_CONSTANTS, DIRECT_DELIVERY_CONSTANTS, ORCHESTRATOR_SESSION_NAME, REDISPATCH_CONSTANTS, TUI_INPUT_GUARD } from '../../constants.js';
import { spendCapStopOf } from '../spend/spend-cap.gate.js';
import { usageLimitOf } from '../runtime-fallback/usage-limit-state.js';
import { SubAgentMessageQueue } from '../messaging/sub-agent-message-queue.service.js';
import {
  FreshTaskConversationService,
  freshConversationNote,
  type PrepareForTaskResult,
} from '../agent/fresh-task-conversation.service.js';
import { traceHarness, workItemTraceMarker } from '../trace/trace-recorder.js';
import { noteScheduledTurn } from '../slack/slack-auto-working.service.js';
import { originOfWorkItem } from '../orc/work-item-destination.js';
import { internalAgentHeaders } from '../core/owner-auth.service.js';
import { getTaskTimingService } from '../ai/self-improvement/task-timing.service.js';
import { writeWithRetry } from './terminal-write-retry.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Service identifier for logs and the X-Agent-Session caller header. */
const SERVICE_NAME = 'WorkItemDispatch';

/**
 * Whether a work item was started by a schedule (a trigger or a cron task),
 * not by anyone asking for it.
 *
 * @param workItem - Work item
 * @returns True for trigger/cron work
 */
export function isScheduledWorkItem(workItem: WorkItem): boolean {
  try {
    return originOfWorkItem(workItem)?.kind === 'trigger';
  } catch {
    return false;
  }
}

/**
 * Whether a `/terminal/:s/write` answer says the message was held back by
 * the daily token cap (HTTP 202 `{ queued: true, spendCapped: true }`). The
 * message sits on the agent's queue until the stop lifts; it did not reach
 * the agent.
 *
 * @param body - Response body
 * @returns True when the write was queued by the token cap
 */
export function isSpendCappedReply(body: unknown): boolean {
  return typeof body === 'object' && body !== null && (body as { spendCapped?: unknown }).spendCapped === true;
}

/**
 * The WorkItem id a direct hand-over brief opens with. team-leader
 * `delegate-task` writes `WorkItem <id> — New task from …`; a sender header
 * or a fresh-conversation note may stand in front of it.
 */
const DIRECT_BRIEF_ID_PATTERN = /(?:^|\n)WorkItem ([A-Za-z0-9][A-Za-z0-9:_-]*) — /;

/**
 * The WorkItem a direct hand-over brief (team-leader `delegate-task`) hands
 * over, read from its text. Used when such a brief is delivered from an
 * agent's message queue (the agent was not running when it was sent), so the
 * WorkItem is then recorded as delivered.
 *
 * @param message - Text delivered to an agent
 * @returns The WorkItem id, or null when the text is not such a brief
 */
export function directBriefWorkItemId(message: string): string | null {
  const brief = DIRECT_BRIEF_ID_PATTERN.exec(message);
  if (!brief) return null;
  // Mentioning the tag does not make a text a notice: every delegate-task
  // brief tells the worker to read the id from its [CREWLY-DISPATCH] notice
  // (CREW-1653). Whichever opening comes first says what the text is.
  const notice = NOTICE_HEADER_PATTERN.exec(message);
  return notice && notice.index < brief.index ? null : brief[1];
}

/** First line of a dispatch notice (single or batch), as this module writes it. */
const NOTICE_HEADER_PATTERN =
  /(?:^|\n)\[CREWLY-DISPATCH\] (?:WorkItem \S+ queued for you|\d+ WorkItems? (?:are|is) still queued for you)/;

/** Tag every dispatch notice starts with. */
const DISPATCH_TAG = '[CREWLY-DISPATCH]';

/**
 * WorkItem statuses after which a "queued for you" notice is stale: the work
 * is finished (or abandoned) and there is nothing left to claim.
 *
 * `done_by_worker` is included (CREW-1690): the agent reported the work done
 * and it awaits review, so a notice that waited in the queue behind the agent's
 * own turn (the terminal answered `queued:true`) must not be delivered after
 * the fact. A rejected item continues as a new `:retry:N` item, so a notice
 * for the old id never has work left to announce.
 */
const FINISHED_WORK_ITEM_STATUSES: ReadonlySet<string> = new Set([
  'done',
  'done_by_worker',
  'verified',
  'cancelled',
  'failed',
]);

/**
 * The WorkItem ids a dispatch notice announces, in order.
 *
 * Handles both shapes this module writes: the single notice
 * (`[CREWLY-DISPATCH] WorkItem <id> queued for you`) and the batch reminder
 * (`  1. <id> (type=…) — title`, one line per item).
 *
 * @param message - Text that was (or will be) written to an agent terminal
 * @returns The announced ids, or null when the text is not a dispatch notice
 */
export function dispatchNoticeWorkItemIds(message: string): string[] | null {
  // A brief that quotes a notice or lists "1. x (type=…)" is still a brief.
  if (!message.includes(DISPATCH_TAG) || directBriefWorkItemId(message)) return null;
  const single = message.match(/\[CREWLY-DISPATCH\] WorkItem (\S+) queued for you/);
  if (single) return [single[1]];
  const ids = [...message.matchAll(/^\s+\d+\.\s+(\S+) \(type=/gm)].map((m) => m[1]);
  return ids.length > 0 ? ids : null;
}

/**
 * WorkItem statuses after which a queued hand-over (a notice, or a team-leader
 * `delegate-task` brief) is no longer wanted: finished or abandoned
 * (`FINISHED_WORK_ITEM_STATUSES`), plus `blocked` (CREW-843: Nova blocked WI
 * 19826009 on a stopped team, and the stale brief was started on wake).
 */
/** Reason of the outcome for a brief that was not written because its WorkItem already finished (CREW-966). */
const BRIEF_FINISHED_REASON = 'work item already finished; no brief to push';

const UNWANTED_QUEUED_HAND_OVER_STATUSES: ReadonlySet<string> = new Set([...FINISHED_WORK_ITEM_STATUSES, 'blocked']);

/**
 * Statuses after which a queued "queued for you" NOTICE (not a direct brief)
 * is stale: the unwanted set plus `running`, because the work was already
 * claimed and started, so announcing it as queued is wrong (CREW-1690).
 */
const STALE_NOTICE_STATUSES: ReadonlySet<string> = new Set([...UNWANTED_QUEUED_HAND_OVER_STATUSES, 'running']);

/**
 * Whether a queued direct hand-over brief names a WorkItem that was
 * cancelled, finished or blocked while the brief waited for its agent to wake
 * (CREW-843). The brief is then DROPPED from the queue, not delivered; the
 * delegator already got the queued-not-delivered note and the work's status
 * change, so no replacement note is sent. A brief whose WorkItem is still
 * queued or running, whose WorkItem is not in the pool, or that is not a
 * direct brief at all (no WorkItem id) is delivered as before.
 *
 * @param message - Queued message text
 * @param findWorkItem - Looks up a WorkItem's current state by id
 * @returns True when the brief should be dropped instead of delivered
 */
async function isStaleDirectBrief(
  message: string,
  findWorkItem: (id: string) => Promise<Pick<WorkItem, 'status'> | null>,
): Promise<boolean> {
  const id = directBriefWorkItemId(message);
  if (!id) return false;
  const current = await findWorkItem(id);
  return current !== null && UNWANTED_QUEUED_HAND_OVER_STATUSES.has(current.status);
}

/**
 * Whether a dispatch notice no longer announces any work: every WorkItem it
 * names is finished (done, verified, cancelled, failed), blocked, or gone from
 * the pool.
 *
 * Notices that wait in the persisted agent message queue survive a restart.
 * Without this check they were delivered hours after their WorkItems were
 * verified, one per notification, and the agent re-checked the pool for work
 * that was not there (#836). Text that is not a dispatch notice is never stale.
 *
 * A WorkItem the target already received in this process (`isDelivered`:
 * its brief was handed over directly, or another notice went out) counts as
 * announced: a drain longer than the grace period queued both the held
 * brief and this notice, and delivering both would brief the agent twice
 * (crewly#1015 follow-up re-review).
 *
 * Also covers a queued direct `delegate-task` brief whose WorkItem was
 * cancelled, finished or blocked meanwhile (CREW-843, see {@link isStaleDirectBrief}).
 *
 * @param message - Queued message text
 * @param findWorkItem - Looks up a WorkItem's current state by id
 * @param isDelivered - Whether a WorkItem was already delivered to the notice's target
 * @returns True when the notice should be dropped instead of delivered
 */
export async function isStaleDispatchNotice(
  message: string,
  findWorkItem: (id: string) => Promise<Pick<WorkItem, 'status'> | null>,
  isDelivered?: (workItemId: string) => boolean,
): Promise<boolean> {
  const ids = dispatchNoticeWorkItemIds(message);
  if (!ids) return isStaleDirectBrief(message, findWorkItem);
  for (const id of ids) {
    if (isDelivered?.(id)) continue;
    const current = await findWorkItem(id);
    // Blocked is not work to announce: delivering the notice hands it back to
    // the worker who blocked it (CREW-1653). Unblocking makes it queued again.
    if (current && !STALE_NOTICE_STATUSES.has(current.status)) return false;
  }
  return true;
}

/**
 * Bring a queued batch reminder up to date right before it is delivered
 * (CREW-266). A reminder listing N queued WorkItems can wait on the agent's
 * queue while the agent works through them; delivered later it named items
 * already completed (2026-10-06 17:47Z: 15 listed, 12 done by delivery at
 * 17:51Z, and the lead tried to claim finished ones). Lines for items no
 * longer queued are dropped and the list renumbered; when none is left the
 * reminder is dropped. Any other text, including a single-item notice
 * (handled by {@link isStaleDispatchNotice}), is returned unchanged.
 *
 * @param message - Queued message text
 * @param findWorkItem - Looks up a WorkItem's current state by id
 * @returns The text to deliver, or null to drop it
 */
export async function refreshBatchDispatchNotice(
  message: string,
  findWorkItem: (id: string) => Promise<Pick<WorkItem, 'status'> | null>,
): Promise<string | null> {
  if (!message.includes(DISPATCH_TAG)) return message;
  const header = /\[CREWLY-DISPATCH\] (\d+) WorkItems? (?:are|is) still queued for you/;
  if (!header.test(message)) return message;
  const itemLine = /^(\s+)\d+\.\s+(\S+) (\(type=.*)$/;
  const lines = message.split('\n');
  const kept: string[] = [];
  let removed = 0;
  let remaining = 0;
  for (const line of lines) {
    const m = line.match(itemLine);
    if (!m) {
      kept.push(line);
      continue;
    }
    const current = await findWorkItem(m[2]);
    if (!current || current.status !== 'queued') {
      removed += 1;
      continue;
    }
    remaining += 1;
    kept.push(`${m[1]}${remaining}. ${m[2]} ${m[3]}`);
  }
  if (remaining === 0) return null;
  if (removed === 0) return message;
  return kept
    .join('\n')
    .replace(header, `[CREWLY-DISPATCH] ${remaining} WorkItem${remaining === 1 ? ' is' : 's are'} still queued for you`);
}

/** Starts a fresh conversation before a new task (see FreshTaskConversationService). */
type TaskConversationPreparer = {
  prepareForTask: (sessionName: string, workItem: Pick<WorkItem, 'id' | 'metadata'>) => Promise<PrepareForTaskResult>;
};

/**
 * The deterministic workdir a WorkItem would get from its own git worktree
 * (see WorkItemWorktreeService.resolveHint) — computed up front, without
 * waiting for `git worktree add` to finish, so the FIRST dispatch brief can
 * already name it (#829 review: a later, separate "worktree ready" terminal
 * message arrives too late — the agent has already started in the shared
 * checkout by then).
 */
type WorktreeHintResolver = {
  resolveHint: (workItem: Pick<WorkItem, 'id' | 'target' | 'metadata'>) => Promise<{ workdir: string; branch: string } | null>;
};

/**
 * The note for a scheduled job (cron task or trigger) delivered to a team
 * lead with a member free: hand it to a member and review the result
 * (`TlDelegationService.scheduledWorkNoteFor`). Null for everyone else.
 */
type ScheduledLeadNoteResolver = (target: string, workItemId: string) => Promise<string | null>;

/** Loopback API used by {@link tl-auto-verify.service.ts} et al. */

/**
 * What a dispatch did with a brief, in terms of the AGENT (not the caller):
 *
 * - `delivered`: written in front of the agent.
 * - `queued`: written onto the agent's message queue (it is mid-turn or not
 *   active yet); it arrives when the agent is free.
 * - `waiting`: nothing written — an earlier notice for the same brief still
 *   waits on the agent's queue, so it has not been missed, only not read yet.
 * - `held`: not sent on purpose (team paused, over the token cap or budget).
 * - `failed`: the write itself failed (HTTP status / no response in `reason`);
 *   the brief did NOT reach the agent.
 *
 * Only `failed` and `held` mean the brief never reached the agent. A caller
 * that counts "re-delivered briefs" against an agent must count `delivered`
 * and `queued` only (CREW-394).
 */
export type DispatchOutcome =
  | { status: 'delivered' | 'queued' | 'waiting'; reason: string }
  | { status: 'held' | 'failed'; reason: string; httpStatus?: number };

/** Whether a dispatch outcome put the brief in front of (or on the queue of) the agent. */
export function dispatchWrote(outcome: DispatchOutcome): boolean {
  return outcome.status === 'delivered' || outcome.status === 'queued';
}

/** Whether the agent has the brief or will get it without another push. */
export function dispatchReachedAgent(outcome: DispatchOutcome): boolean {
  return dispatchWrote(outcome) || outcome.status === 'waiting';
}

/**
 * SLA tracker WIs use a deterministic id pattern `request:<rid>:respond_to_user`
 * (see `request-sla.subscriber.ts`). They're internal bookkeeping items, not
 * dispatchable work — the orc never "claims and executes" one; the WI is
 * passively tracked and resolved by the SLA path when orc actually replies
 * via the reply-slack skill.
 *
 * Exported so {@link AgentAutoClaimService} can apply the same filter when
 * scoring claimable WIs. Before that fix (2026-05-12), AutoClaim would
 * happily claim a `respond_to_user` WI for crewly-orc, then call
 * `dispatchTo` which short-circuits here on the same regex — leaving the
 * WI stuck in `running` with no PTY delivery. 5/10-min SLA breach fired,
 * claim revoked, WI cycled back to `queued`, AutoClaim re-claimed it,
 * loop repeated indefinitely. From the user's perspective: "Request never
 * progresses, only heartbeats and SLA-breach DMs."
 */
export const SLA_TRACKER_ID_PATTERN = /^request:.+:respond_to_user$/;

/** A dispatch notice queued this long for an idle agent is not coming; redelivery replaces it (CREW-526). */
const STALE_QUEUED_NOTICE_MS = 3 * 60_000;

/** Per-WI delay between backfill pushes — keeps the burst polite. */
const BACKFILL_THROTTLE_MS = 200;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Singleton subscriber that pushes dispatch prompts to target sessions.
 */
export class WorkItemDispatchSubscriber {
  private static instance: WorkItemDispatchSubscriber | null = null;

  private readonly logger: ComponentLogger;
  private eventBusService: { on: (event: string, handler: (...args: unknown[]) => void) => void } | null = null;

  /**
   * Dispatch dedup keyed by `${workItemId}::${target}`. Reset on restart —
   * which is intentional, the startup backfill re-reads the pool.
   *
   * 2026-05-15 Steve dogfood: previously keyed by `workItemId` alone, which
   * silently dropped re-dispatches after a WI was reassigned to a different
   * target. Concrete repro from crewly-2026-05-15.log:
   *   - 14:55:26 WI 20a778bc dispatched to strategy-ethan-c36c18bd
   *   - ethan never started work, claim expired, WI requeued
   *   - 15:36:55 AgentAutoClaim reassigned to crewly-orc
   *   - dispatchTo short-circuited (dispatched.has('20a778bc') === true)
   *   - orc never saw [CREWLY-DISPATCH], claim expired 13min later
   *   - loop repeated
   * The composite key fixes this: a re-target gets a fresh dispatch.
   * Within a (workItemId, target) pair the dedup still holds, so the
   * `workitem:queued` event and the AutoClaim post-claim hand-off don't
   * double-fire on the same target.
   */
  private readonly dispatched = new Set<string>();

  /**
   * Keys whose brief CONFIRMEDLY reached the agent: a direct hand-over took
   * the key, a write went straight into the agent, or a dispatch notice was
   * delivered from the agent's queue. Only these count for
   * {@link isDelivered} — a write the terminal answered with `202 queued`
   * (the agent was not active) is in {@link pendingQueued} instead, so the
   * queue never drops the dispatcher's own waiting notice as stale
   * (crewly#1015 follow-up re-review). {@link dispatched} still holds every
   * key, so nothing is dispatched twice while a notice waits.
   */
  private readonly confirmed = new Set<string>();

  /**
   * Keys held because a direct hand-over's brief waits on the agent's queue
   * (the agent was not running). The key stays in {@link dispatched}, so
   * nothing else pushes the task, but that queued brief's own hand-over may
   * still take it — otherwise it would be dropped as already dispatched.
   */
  private readonly queuedBriefs = new Set<string>();

  /** Keys whose dispatch notice is waiting on the agent's message queue (`202 queued`) */
  private readonly pendingQueued = new Set<string>();

  /**
   * When each key's brief was last re-pushed successfully (epoch ms), for the
   * shared re-push cooldown of {@link redispatchOutcome} (CREW-821). Entries
   * older than the window are dropped as new ones are written.
   */
  private readonly lastRepushAt = new Map<string, number>();

  /**
   * Briefs waiting to be delivered until the owner answers about auto-run
   * config (the conversation cannot be cleared before that), keyed like
   * {@link dispatched}. `text` is a hand-over's own wording, when there is one.
   */
  private readonly clearHolds = new Map<string, { timer: NodeJS.Timeout; text?: string }>();

  /** Pending direct-delivery grace timers, keyed like {@link dispatched} */
  private readonly graceTimers = new Map<string, NodeJS.Timeout>();

  /** Composite dedup key — workItem id alone is not enough (see above). */
  private dispatchKey(workItemId: string, target: string): string {
    return `${workItemId}::${target}`;
  }

  /**
   * Team budget gate consulted before pushing a brief. Wired from the
   * backend boot path via {@link setTeamBudgetGate}; `null` (default)
   * bypasses the check so tests / CLI never touch the team store.
   */
  private teamBudgetGate: Pick<TeamBudgetGateService, 'checkForSession'> | null = null;

  /**
   * Fresh-conversation preparer consulted right before a brief is written.
   * Defaults to the {@link FreshTaskConversationService} singleton; tests
   * inject a stub via {@link setTaskConversationPreparer}.
   */
  private taskConversationPreparer: TaskConversationPreparer | null = null;

  /**
   * Worktree hint resolver consulted right before a brief is written.
   * No default singleton (WorkItemWorktreeService is not one) — `null` until
   * the backend boot path wires it with {@link setWorktreeHintResolver}, and
   * every WorkItem simply gets no hint until then.
   */
  private worktreeHintResolver: WorktreeHintResolver | null = null;

  /**
   * Scheduled-job note for a team lead, asked right before a scheduled
   * brief is written. `null` (default) until the backend boot path wires it
   * with {@link setScheduledLeadNoteResolver}: no note until then.
   */
  private scheduledLeadNoteResolver: ScheduledLeadNoteResolver | null = null;

  private constructor() {
    this.logger = LoggerService.getInstance().createComponentLogger(SERVICE_NAME);
  }

  /**
   * Wire (or disable with `null`) the team budget gate used by
   * {@link dispatchTo}. Called from the backend boot path.
   *
   * @param gate - Gate implementation, or null to bypass budget checks
   */
  setTeamBudgetGate(gate: Pick<TeamBudgetGateService, 'checkForSession'> | null): void {
    this.teamBudgetGate = gate;
  }

  /**
   * Override the fresh-conversation preparer (tests), or `null` to restore
   * the default singleton.
   *
   * @param preparer - Preparer implementation
   */
  setTaskConversationPreparer(preparer: TaskConversationPreparer | null): void {
    this.taskConversationPreparer = preparer;
  }

  /**
   * Wire (or disable with `null`) the worktree hint resolver used by
   * {@link dispatchTo} to name the workdir in the first dispatch brief.
   * Called from the backend boot path with the same WorkItemWorktreeService
   * instance {@link WorkItemWorktreeSubscriber} uses.
   *
   * @param resolver - Resolver implementation, or null to disable hints
   */
  setWorktreeHintResolver(resolver: WorktreeHintResolver | null): void {
    this.worktreeHintResolver = resolver;
  }

  /**
   * Wire (or disable with `null`) the note added to a scheduled job (cron
   * task or trigger) delivered to a team lead with a member free. The job
   * stays targeted at the lead; the note asks it to hand the work on.
   *
   * @param resolver - Resolver, or null for no note
   */
  setScheduledLeadNoteResolver(resolver: ScheduledLeadNoteResolver | null): void {
    this.scheduledLeadNoteResolver = resolver;
  }

  /**
   * The scheduled-job note for this WorkItem's target, or null: only a
   * scheduled item, only when a resolver is wired. Never throws.
   *
   * @param workItem - WI about to be dispatched
   * @returns The note, or null
   */
  private async resolveScheduledLeadNote(workItem: WorkItem): Promise<string | null> {
    if (!this.scheduledLeadNoteResolver || !workItem.target || !isScheduledWorkItem(workItem)) return null;
    try {
      return (await this.scheduledLeadNoteResolver(workItem.target, workItem.id)) || null;
    } catch (err) {
      this.logger.debug('Scheduled-job lead note failed (non-fatal)', {
        workItemId: workItem.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Give the target a fresh conversation when this is a new task (Claude
   * Code members only; the service decides). Never throws.
   *
   * @param workItem - WI about to be written (target set)
   * @returns The note to put in front of the brief, or null
   */
  private async prepareConversation(workItem: WorkItem): Promise<{ note: string | null; held: boolean }> {
    try {
      const preparer = this.taskConversationPreparer ?? FreshTaskConversationService.getInstance();
      const result = await preparer.prepareForTask(workItem.target as string, workItem);
      const note = result.cleared && result.handoverPath ? freshConversationNote(result.handoverPath) : null;
      return { note, held: result.held === true };
    } catch (err) {
      this.logger.debug('Fresh-conversation prepare failed (non-fatal)', {
        workItemId: workItem.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return { note: null, held: false };
    }
  }

  /**
   * Keep a brief back while the clear it needs waits for the owner, and try
   * again every {@link AUTORUN_CONSTANTS.HELD_RECHECK_MS}. It stops when the
   * WorkItem is no longer queued. After a restart the startup backfill
   * dispatches the WorkItem again.
   *
   * @param workItem - WorkItem to deliver later
   * @param text - A hand-over's own wording, delivered instead of the built brief
   */
  holdForClear(workItem: WorkItem, text?: string): void {
    const key = this.dispatchKey(workItem.id, workItem.target as string);
    const held = this.clearHolds.get(key);
    if (held) clearTimeout(held.timer);
    const timer = setTimeout(() => void this.retryHeld(key, workItem.id), AUTORUN_CONSTANTS.HELD_RECHECK_MS);
    timer.unref?.();
    this.clearHolds.set(key, { timer, text: text ?? held?.text });
  }

  /**
   * Try a delivery again that was held because the conversation could not be
   * cleared. Drops the hold when the WorkItem is no longer queued.
   *
   * @param key - Dispatch key of the hold
   * @param workItemId - WorkItem to deliver
   */
  private async retryHeld(key: string, workItemId: string): Promise<void> {
    try {
      const current = await TaskPoolService.getInstance().findWorkItem(workItemId);
      if (!current || current.status !== 'queued') {
        this.clearHolds.delete(key);
        return;
      }
      await this.redispatchOutcome(current);
    } catch (err) {
      this.logger.warn('Held brief retry failed', { workItemId, error: err instanceof Error ? err.message : String(err) });
      const held = this.clearHolds.get(key);
      if (held) held.timer.refresh();
    }
  }

  /**
   * The workdir a WorkItem's own worktree would give it, named up front —
   * before `git worktree add` has necessarily finished — so the agent never
   * starts in the shared checkout while waiting for a separate, later
   * notification. Never throws.
   *
   * @param workItem - WI about to be dispatched
   * @returns The hint, or null when it gets no worktree (or no resolver is wired)
   */
  private async resolveWorktreeHint(workItem: WorkItem): Promise<{ workdir: string; branch: string } | null> {
    if (!this.worktreeHintResolver) return null;
    try {
      return await this.worktreeHintResolver.resolveHint(workItem);
    } catch (err) {
      this.logger.debug('Worktree hint resolve failed (non-fatal)', {
        workItemId: workItem.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  public static getInstance(): WorkItemDispatchSubscriber {
    if (!WorkItemDispatchSubscriber.instance) {
      WorkItemDispatchSubscriber.instance = new WorkItemDispatchSubscriber();
    }
    return WorkItemDispatchSubscriber.instance;
  }

  public static resetInstance(): void {
    WorkItemDispatchSubscriber.instance?.stop();
    WorkItemDispatchSubscriber.instance = null;
  }

  /**
   * Wire the EventBus. Must be called before {@link start}.
   *
   * @param eventBusService - The shared EventBusService instance
   */
  initialize(
    eventBusService: { on: (event: string, handler: (...args: unknown[]) => void) => void },
  ): void {
    this.eventBusService = eventBusService;
  }

  /**
   * Begin listening for `workitem:queued` events and schedule the one-shot
   * backfill that catches WIs that survived a backend restart.
   */
  start(): void {
    if (!this.eventBusService) {
      this.logger.warn('Cannot start — EventBusService not initialized');
      return;
    }

    // The bus's `event_published` signal carries the WI id and target for
    // `workitem:queued` (TaskPoolService.publishWorkItemQueued). Before
    // 2026-09-28 it carried only eventId/eventType/sessionName, so this
    // listener returned on every event and nothing was pushed on queue.
    this.eventBusService.on('event_published', (payload: unknown) => {
      const event = payload as { eventType?: string; workItemId?: string; target?: string };
      if (event?.eventType !== 'workitem:queued') return;
      if (!event.workItemId) return;
      if (event.target === ORCHESTRATOR_SESSION_NAME) return;

      // Fire-and-forget — dispatch must not block the bus.
      this.handleQueuedEvent(event.workItemId).catch((err) => {
        this.logger.debug('Dispatch on workitem:queued failed (non-fatal)', {
          workItemId: event.workItemId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    // Backfill runs after AgentAutoClaim's recoverPendingTasks (which uses a
    // 15s setTimeout — see agent-auto-claim.service.ts:122). Wait a bit
    // longer so the wake-then-dispatch ordering is deterministic: offline
    // agents get woken first, then we push to the still-active ones.
    const timer = setTimeout(() => {
      this.runStartupBackfill().catch((err) => {
        this.logger.warn('Startup backfill failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, 25_000);
    // Don't keep the event loop alive in tests / one-shot scripts.
    timer.unref?.();

    this.logger.info('WorkItemDispatchSubscriber started');
  }

  // -------------------------------------------------------------------------
  // Public dispatch (also called from AgentAutoClaim.recoverPendingTasks)
  // -------------------------------------------------------------------------

  /**
   * Push a dispatch message to the WI's target session. Idempotent within
   * the process: a second call with the same WI id is a no-op.
   *
   * Returns true if a message was actually written, false if skipped.
   *
   * @param workItem - WorkItem to dispatch
   * @returns Whether the dispatch was actually performed
   */
  async dispatchTo(workItem: WorkItem): Promise<boolean> {
    return dispatchWrote(await this.dispatchOutcome(workItem));
  }

  /**
   * {@link dispatchTo} with the reason: what happened to the brief, so a
   * caller can tell "held on the agent's queue" from "the write failed".
   *
   * @param workItem - WorkItem to dispatch
   * @returns The outcome (see {@link DispatchOutcome})
   */
  async dispatchOutcome(workItem: WorkItem): Promise<DispatchOutcome> {
    if (!workItem.target) return { status: 'held', reason: 'no target' };
    if (SLA_TRACKER_ID_PATTERN.test(workItem.id)) return { status: 'held', reason: 'SLA tracker item' };
    const key = this.dispatchKey(workItem.id, workItem.target);
    if (this.dispatched.has(key)) return { status: 'held', reason: 'already dispatched' };

    // A paused team gets no dispatch: the item stays queued (not marked
    // dispatched) until the team is resumed (specs/2026-10-04-team-pause.md).
    if (isSessionPaused(workItem.target)) {
      this.logger.info('Dispatch skipped — target\'s team is paused', { workItemId: workItem.id, target: workItem.target });
      return { status: 'held', reason: 'team is paused' };
    }

    // Daily token cap: an agent over its cap takes no new turn. Do not write
    // (the write would only be queued) and do not mark the item delivered,
    // so it is dispatched once the stop lifts.
    const capStop = spendCapStopOf(workItem.target);
    if (capStop) {
      this.logger.info('Dispatch skipped — target is over its daily token cap', {
        workItemId: workItem.id,
        target: workItem.target,
        capTokens: capStop.capTokens,
      });
      return { status: 'held', reason: 'over its daily token cap' };
    }

    // Out of usage (e.g. Claude Code's weekly limit): the write would only
    // be queued. Keep the item queued (not dispatched) until the reset.
    const usageLimit = usageLimitOf(workItem.target);
    if (usageLimit) {
      this.logger.info('Dispatch skipped — target is out of usage', {
        workItemId: workItem.id,
        target: workItem.target,
        until: usageLimit.until ?? null,
        retryAt: usageLimit.retryAt,
      });
      return { status: 'held', reason: 'out of usage' };
    }

    // Team budget gate: do not wake an agent whose team is over budget. The
    // WI stays queued (not marked dispatched) so it is picked up once the
    // window resets or the budget is raised. Fail-open on gate errors.
    const budgetGate = this.teamBudgetGate;
    if (budgetGate) {
      const budget = await budgetGate.checkForSession(workItem.target).catch(() => null);
      if (budget && !budget.allowed) {
        this.logger.info('Dispatch skipped — team budget exceeded', {
          workItemId: workItem.id,
          target: workItem.target,
          teamId: budget.teamId,
          detail: budget.detail,
        });
        return { status: 'held', reason: 'team budget exceeded' };
      }
    }

    // Reserve the key before the (slow) prepare + write, so a direct
    // hand-over of the same task arriving meanwhile does not deliver it a
    // second time. Released below if the write fails.
    if (this.dispatched.has(key)) return { status: 'held', reason: 'already dispatched' };
    this.dispatched.add(key);
    this.cancelGraceTimer(key);

    // A new task starts in a fresh conversation (old one saved first) so it
    // does not re-read the previous task's history on every turn.
    const { note: freshNote, held } = await this.prepareConversation(workItem);
    if (held) {
      this.dispatched.delete(key);
      this.queuedBriefs.delete(key);
      this.holdForClear(workItem);
      return { status: 'held', reason: 'waiting for the owner to allow auto-run config before the conversation is cleared' };
    }
    const handOverText = this.clearHolds.get(key)?.text;
    if (this.clearHolds.has(key)) {
      clearTimeout(this.clearHolds.get(key)?.timer);
      this.clearHolds.delete(key);
    }
    const worktreeHint = await this.resolveWorktreeHint(workItem);
    const message = handOverText
      ? [freshNote, handOverText].filter(Boolean).join('\n')
      : this.buildDispatchMessage(workItem, freshNote, worktreeHint, await this.resolveScheduledLeadNote(workItem));

    // The brief was prepared from a snapshot taken before the (slow) steps above.
    // An agent that finished the item meanwhile has nothing to be briefed on, and
    // a write now meets its own half-typed turn: refused HTTP 409, traced as a
    // failed redelivery (CREW-966).
    if (await this.finishedMeanwhile(workItem.id)) {
      this.dispatched.delete(key);
      this.queuedBriefs.delete(key);
      return { status: 'held', reason: BRIEF_FINISHED_REASON };
    }

    try {
      const target = workItem.target;
      const res = await writeWithRetry(
        () => axios.post(
          `${getLocalApiBaseUrl()}/api/terminal/${encodeURIComponent(target)}/write`,
          { data: message, mode: 'message' },
          {
            headers: internalAgentHeaders(SERVICE_NAME),
            // Outlives the server's guarded paste (#1431): a 5 s timeout
            // reported "failed" while the brief was still being delivered.
            timeout: TUI_INPUT_GUARD.WRITE_CLIENT_TIMEOUT_MS,
          },
        ),
        (attempt, waitMs, err) => this.logger.warn('Dispatch write got no usable answer — trying again', {
          workItemId: workItem.id,
          target,
          attempt,
          waitMs,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      if (isSpendCappedReply(res?.data)) {
        // The cap fired between the check above and the write: the brief is
        // on the agent's queue, not in front of it. Not delivered.
        this.dispatched.delete(key);
        this.queuedBriefs.delete(key);
        this.logger.info('Dispatch held by the daily token cap — not delivered', {
          workItemId: workItem.id,
          target: workItem.target,
        });
        return { status: 'held', reason: 'held by the daily token cap' };
      }
      if ((res?.data as { queued?: unknown } | undefined)?.queued === true) {
        // The agent is not active (stopped, starting): the notice waits on
        // its queue. Dispatched (no second push meanwhile), not delivered.
        this.pendingQueued.add(key);
        this.logger.info('Dispatch notice queued for an agent that is not active yet', {
          workItemId: workItem.id,
          target: workItem.target,
        });
        return { status: 'queued', reason: 'on the agent queue (mid-turn or not active yet)' };
      }
      this.confirmed.add(key);
      this.queuedBriefs.delete(key);
      this.pendingQueued.delete(key);
      this.recordDelivered(workItem.id, workItem.target);
      this.logger.info('Dispatched WorkItem to target session', {
        workItemId: workItem.id,
        target: workItem.target,
        type: workItem.type,
      });
      if (isScheduledWorkItem(workItem)) noteScheduledTurn(workItem.target);
      return { status: 'delivered', reason: 'written to the agent' };
    } catch (err) {
      // Common non-fatal cases: 404 (session not found — agent gone),
      // 503 (backend not ready), connection refused. We do NOT keep the
      // key on failure so a later retry path can succeed.
      this.dispatched.delete(key);
      this.queuedBriefs.delete(key);
      const status = (err as { response?: { status?: number } })?.response?.status;
      const errorText = err instanceof Error ? err.message : String(err);
      // Refused because the agent was busy finishing this very item: not a failure.
      if (status === 409 && (await this.finishedMeanwhile(workItem.id))) {
        return { status: 'held', reason: BRIEF_FINISHED_REASON };
      }
      // Warn, not debug: this is the one line that says why a brief did not
      // land (404 session gone, 409 input box not ours, 5xx, no response).
      this.logger.warn('Dispatch HTTP write failed — the brief did not reach the agent', {
        workItemId: workItem.id,
        target: workItem.target,
        status: status ?? 'no-response',
        error: errorText,
      });
      return {
        status: 'failed',
        reason: status ? `write refused (HTTP ${status})` : `write failed (${errorText})`,
        ...(status ? { httpStatus: status } : {}),
      };
    }
  }

  /**
   * Whether the pool now shows the WorkItem finished (done_by_worker, done, verified, cancelled, failed).
   * Fails open: an unreadable pool or an unknown item counts as not finished.
   *
   * @param workItemId - WorkItem to look up
   * @returns True when its current status is a finished one
   */
  private async finishedMeanwhile(workItemId: string): Promise<boolean> {
    try {
      const current = await TaskPoolService.getInstance().findWorkItem(workItemId);
      return !!current && (current.status === 'done_by_worker' || FINISHED_WORK_ITEM_STATUSES.has(current.status));
    } catch {
      return false;
    }
  }

  /**
   * Called by a direct hand-over (`/terminal/:s/deliver` or `/write` with a
   * `workItemId`) right before it writes the task to `target`. Takes the
   * same dedup key {@link dispatchTo} uses, so the dispatcher will not push
   * its own brief for this (WI, target) afterwards.
   *
   * @param workItemId - WorkItem being handed over
   * @param target - Session it is written to
   * @returns True when this call took the key (first delivery); false when
   *   the dispatcher (or an earlier hand-over) already delivered it
   */
  claimDirectDelivery(workItemId: string, target: string): boolean {
    const key = this.dispatchKey(workItemId, target);
    // The grace timer is left running: if this hand-over fails and gives the
    // key back, the timer is what still delivers the task.
    // Held for a queued brief: this is that brief being handed over.
    if (this.queuedBriefs.has(key)) return true;
    if (this.dispatched.has(key)) return false;
    this.dispatched.add(key);
    return true;
  }

  /**
   * The key taken by {@link claimDirectDelivery} now stands for a brief that
   * waits on `target`'s queue. Call before queueing it.
   *
   * @param workItemId - WorkItem the brief hands over
   * @param target - Session the brief waits for
   */
  holdForQueuedBrief(workItemId: string, target: string): void {
    this.queuedBriefs.add(this.dispatchKey(workItemId, target));
  }

  /**
   * Whether (WI, target) is held for a brief that waits on the agent's queue.
   *
   * @param workItemId - WorkItem id
   * @param target - Session
   * @returns True while that brief has not been delivered
   */
  isHeldForQueuedBrief(workItemId: string, target: string): boolean {
    return this.queuedBriefs.has(this.dispatchKey(workItemId, target));
  }

  /**
   * A direct hand-over's brief was written into `target`'s running session.
   * Only now does the (WI, target) pair count as delivered: taking the key
   * ({@link claimDirectDelivery}) happens before the write, and a hand-over
   * to an agent that is not running only queues the brief (2026-11-14: such
   * a brief counted as delivered while its target was stopped).
   *
   * @param workItemId - WorkItem handed over
   * @param target - Session it was written to
   */
  confirmDirectDelivery(workItemId: string, target: string): void {
    const key = this.dispatchKey(workItemId, target);
    this.dispatched.add(key);
    this.confirmed.add(key);
    this.queuedBriefs.delete(key);
    this.pendingQueued.delete(key);
    this.recordDelivered(workItemId, target);
  }

  /**
   * Record on the WorkItem that its brief reached `target`'s running session
   * ({@link DIRECT_DELIVERY_CONSTANTS.DELIVERED_AT_KEY}), so the pool shows a
   * delivered item apart from one that only waits. The first delivery to a
   * target is kept; a WorkItem that names another target is left alone.
   * Best-effort, never throws.
   *
   * @param workItemId - WorkItem id
   * @param target - Session the brief reached
   */
  private recordDelivered(workItemId: string, target: string): void {
    void (async () => {
      const pool = TaskPoolService.getInstance();
      const wi = await pool.findWorkItem(workItemId);
      if (!wi || wi.target !== target) return;
      const C = DIRECT_DELIVERY_CONSTANTS;
      if (wi.metadata?.[C.DELIVERED_AT_KEY] && wi.metadata?.[C.DELIVERED_TO_KEY] === target) return;
      await pool.mergeItemMetadata(workItemId, {
        [C.DELIVERED_AT_KEY]: new Date().toISOString(),
        [C.DELIVERED_TO_KEY]: target,
      });
    })().catch((err: unknown) => {
      this.logger.debug('Could not record the delivery on the WorkItem (non-fatal)', {
        workItemId,
        target,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * A dispatch notice for (WI, target) was delivered from the agent's
   * message queue: the brief is in front of the agent now. A held brief for
   * the same WorkItem flushed after it is then dropped as already
   * dispatched (crewly#1015 follow-up).
   *
   * @param workItemId - WorkItem the notice announced
   * @param target - Session it was delivered to
   */
  noteDeliveredFromQueue(workItemId: string, target: string): void {
    const key = this.dispatchKey(workItemId, target);
    this.dispatched.add(key);
    this.confirmed.add(key);
    this.queuedBriefs.delete(key);
    this.pendingQueued.delete(key);
    this.recordDelivered(workItemId, target);
  }

  /**
   * Whether the dispatcher's notice for (WI, target) is waiting on the
   * agent's queue (written while the agent was not active).
   *
   * @param workItemId - WorkItem id
   * @param target - Session
   * @returns True while it waits
   */
  isPendingQueued(workItemId: string, target: string): boolean {
    return this.pendingQueued.has(this.dispatchKey(workItemId, target));
  }

  /**
   * Give back a key taken by {@link claimDirectDelivery} when the hand-over
   * failed, so the dispatcher's fallback (grace timer, reconciler, backfill)
   * can still deliver the task.
   *
   * @param workItemId - WorkItem whose hand-over failed
   * @param target - Session it was meant for
   */
  releaseDirectDelivery(workItemId: string, target: string): void {
    const key = this.dispatchKey(workItemId, target);
    this.dispatched.delete(key);
    this.queuedBriefs.delete(key);
    this.confirmed.delete(key);
  }

  /**
   * Whether a (WI, target) brief CONFIRMEDLY reached the agent in this
   * process: handed over directly, written straight into the agent, or
   * delivered from its queue. A notice still waiting on the queue does not
   * count (see {@link confirmed}).
   *
   * @param workItemId - WorkItem id
   * @param target - Session
   * @returns True when confirmed delivered
   */
  isDelivered(workItemId: string, target: string): boolean {
    return this.confirmed.has(this.dispatchKey(workItemId, target));
  }

  /**
   * Remove this WorkItem's dispatch notice from the agent's queue when it has
   * waited longer than {@link STALE_QUEUED_NOTICE_MS} (CREW-526).
   *
   * @param workItemId - WorkItem id
   * @param target - Session
   * @returns True when a stale notice was removed
   */
  private dropStaleQueuedNotice(workItemId: string, target: string): boolean {
    try {
      const queue = SubAgentMessageQueue.getInstance();
      const now = Date.now();
      const stale = queue
        .peek(target)
        .filter((m) => (dispatchNoticeWorkItemIds(m.data) ?? []).includes(workItemId))
        .filter((m) => now - m.queuedAt >= STALE_QUEUED_NOTICE_MS)
        // A notice the queue keeps deferring because the agent is mid-turn had
        // no chance yet: dropping and redelivering it only queued it twice
        // behind the same busy agent (Vera, 2026-10-22 22:06–22:12, crewly#1431).
        .filter((m) => !(m.lastDeferredAt && now - m.lastDeferredAt < STALE_QUEUED_NOTICE_MS));
      if (stale.length === 0) return false;
      for (const m of stale) queue.remove(target, m.data, 'stale dispatch notice');
      this.logger.warn('Stale dispatch notice dropped from the agent queue; redelivering the brief', { workItemId, target, count: stale.length });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Whether a dispatch notice announcing this WorkItem still waits on the
   * agent's message queue (it may have been dropped: aged out, capacity).
   *
   * @param workItemId - WorkItem id
   * @param target - Session
   * @returns True when one is queued
   */
  private noticeStillQueued(workItemId: string, target: string): boolean {
    try {
      return SubAgentMessageQueue.getInstance()
        .peek(target)
        .some((m) => (dispatchNoticeWorkItemIds(m.data) ?? []).includes(workItemId));
    } catch {
      return false;
    }
  }

  /** Stop every pending direct-delivery grace timer (tests / shutdown). */
  stop(): void {
    for (const h of this.clearHolds.values()) clearTimeout(h.timer);
    this.clearHolds.clear();
    for (const t of this.graceTimers.values()) clearTimeout(t);
    this.graceTimers.clear();
  }

  private cancelGraceTimer(key: string): void {
    const t = this.graceTimers.get(key);
    if (t) clearTimeout(t);
    this.graceTimers.delete(key);
  }

  /**
   * Force-redeliver a WorkItem brief to its target, bypassing the in-process
   * dedup cache. Used by Hybrid Wake's `redeliver` strategy (2026-05-20):
   * when a queued WI lingers past threshold but its target is `active` and
   * `activeWorkItemCount === 0`, the original `dispatchTo` write likely
   * landed during claude-code's startup banner and was silently dropped.
   * Resetting the dedup key and reposting the brief gives the now-idle
   * agent a second chance to see it.
   *
   * Returns true if the redelivered write succeeded. A brief that is still
   * waiting on the agent's queue writes nothing and returns false; use
   * {@link redispatchOutcome} to tell that apart from a failed write.
   *
   * @param workItem - WorkItem whose brief should be re-pushed
   * @returns Whether the redelivery write succeeded
   */
  async redispatch(workItem: WorkItem): Promise<boolean> {
    return dispatchWrote(await this.redispatchOutcome(workItem));
  }

  /**
   * {@link redispatch} with the reason. A re-push that finds the earlier
   * notice still waiting on the agent's queue is `waiting` — the agent has
   * not missed the brief, it is mid-turn — not a failure (CREW-394: every
   * failed-wake series on 2026-10-08/09 began with a push held this way,
   * and each later check then reported "redelivery not delivered").
   *
   * One cooldown is shared by every caller (CREW-821): the reconciler, the
   * autopilot stall check, the ticket nudge and auto-claim each re-push on
   * their own clock, so after one write landed another wrote the same brief
   * to the same agent a minute later. A re-push within
   * {@link REDISPATCH_CONSTANTS.COOLDOWN_MS} of the last successful one gets
   * `waiting` and writes nothing. No caller bypasses it: a first delivery
   * ({@link dispatchOutcome}) is not a re-push and is never held by it, and
   * the reconciler keeps its own, longer per-item backoff on top.
   *
   * @param workItem - WorkItem whose brief should be re-pushed
   * @returns The outcome (see {@link DispatchOutcome})
   */
  async redispatchOutcome(workItem: WorkItem): Promise<DispatchOutcome> {
    if (!workItem.target) return { status: 'held', reason: 'no target' };
    const key = this.dispatchKey(workItem.id, workItem.target);
    const lastRepush = this.lastRepushAt.get(key);
    if (lastRepush !== undefined && Date.now() - lastRepush < REDISPATCH_CONSTANTS.COOLDOWN_MS) {
      this.logger.info('Redispatch skipped — the brief was re-pushed moments ago', {
        workItemId: workItem.id,
        target: workItem.target,
        msSinceLastRepush: Date.now() - lastRepush,
      });
      return { status: 'waiting', reason: 're-pushed to the agent moments ago; not pushed again so soon' };
    }
    // Its notice still waits on the agent's queue: it goes out when the agent
    // is active; a second one would brief it twice.
    if (this.pendingQueued.has(key) && this.noticeStillQueued(workItem.id, workItem.target)) {
      // CREW-526: a notice that waited past the limit is not coming — the
      // agent is idle and live (that is why a redelivery was asked for). Drop
      // it and push the brief again instead of answering `waiting` forever.
      if (!this.dropStaleQueuedNotice(workItem.id, workItem.target)) {
        this.logger.warn('Redispatch skipped — a fresh notice is still waiting on the agent queue', {
          workItemId: workItem.id,
          target: workItem.target,
        });
        return { status: 'waiting', reason: "an earlier notice still waits on the agent's queue" };
      }
    }
    this.pendingQueued.delete(key);
    this.confirmed.delete(key);
    this.dispatched.delete(key);
    this.queuedBriefs.delete(key);
    const outcome = await this.dispatchOutcome(workItem);
    const reached = dispatchWrote(outcome);
    if (reached) {
      const now = Date.now();
      for (const [k, at] of this.lastRepushAt) {
        if (now - at >= REDISPATCH_CONSTANTS.COOLDOWN_MS) this.lastRepushAt.delete(k);
      }
      this.lastRepushAt.set(key, now);
    }
    // A brief for an item that finished meanwhile is neither re-pushed nor a failure.
    if (!reached && outcome.status === 'held' && outcome.reason === BRIEF_FINISHED_REASON) return outcome;
    traceHarness('harness.redelivery', {
      workItem,
      session: workItem.target,
      summary: reached
        ? `Brief of work item re-pushed to ${workItem.target}: ${workItem.title}`
        : `Brief of work item NOT delivered to ${workItem.target} (${outcome.reason}): ${workItem.title}`,
      outcome: reached ? 'ok' : 'failed',
    });
    return outcome;
  }

  /**
   * Redeliver several queued WorkItems that share a target as ONE reminder.
   *
   * The reconciler calls this instead of {@link redispatch} per item when an
   * active-but-idle agent has more than one stale WI: each PTY write is a
   * full model turn for the agent, so N reminders cost N turns while one
   * combined reminder costs one (2026-09-16 token-burn finding).
   *
   * @param workItems - Queued WIs with the same `target`; items whose target
   *   differs from the first one are dropped
   * @returns Whether the combined write succeeded (false for an empty batch)
   */
  async redispatchMany(workItems: ReadonlyArray<WorkItem>): Promise<boolean> {
    const target = workItems[0]?.target;
    if (!target) return false;
    const batch = workItems.filter((wi) => wi.target === target && !SLA_TRACKER_ID_PATTERN.test(wi.id));
    if (batch.length === 0) return false;
    if (batch.length === 1) return this.redispatch(batch[0]);
    if (spendCapStopOf(target)) {
      this.logger.info('Batch redispatch skipped — target is over its daily token cap', { target, count: batch.length });
      return false;
    }

    for (const wi of batch) {
      const key = this.dispatchKey(wi.id, target);
      this.dispatched.delete(key);
      this.queuedBriefs.delete(key);
      this.confirmed.delete(key);
    }
    // No fresh-conversation prepare here: a batch is a reminder for work that
    // was already delivered to this agent, so its context is what the agent
    // needs; clearing would drop it. (A single-item reminder goes through
    // dispatchTo, where only a root different from the last delivered one
    // can clear — and never while other work is running.)
    const message = this.buildBatchDispatchMessage(batch, target);
    try {
      const res = await writeWithRetry(
        () => axios.post(
          `${getLocalApiBaseUrl()}/api/terminal/${encodeURIComponent(target)}/write`,
          { data: message, mode: 'message' },
          {
            headers: internalAgentHeaders(SERVICE_NAME),
            // Outlives the server's guarded paste (#1431): a 5 s timeout
            // reported "failed" while the brief was still being delivered.
            timeout: TUI_INPUT_GUARD.WRITE_CLIENT_TIMEOUT_MS,
          },
        ),
        (attempt, waitMs, err) => this.logger.warn('Batch dispatch write got no usable answer — trying again', {
          target,
          count: batch.length,
          attempt,
          waitMs,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      if (isSpendCappedReply(res?.data)) {
        this.logger.info('Batch redispatch held by the daily token cap — not delivered', { target, count: batch.length });
        return false;
      }
      const queuedReminder = (res?.data as { queued?: unknown } | undefined)?.queued === true;
      for (const wi of batch) {
        const key = this.dispatchKey(wi.id, target);
        this.dispatched.add(key);
        if (queuedReminder) this.pendingQueued.add(key);
        else {
          this.confirmed.add(key);
          this.queuedBriefs.delete(key);
          this.pendingQueued.delete(key);
          this.recordDelivered(wi.id, target);
        }
      }
      if (batch.some(isScheduledWorkItem)) noteScheduledTurn(target);
      for (const wi of batch) {
        traceHarness('harness.redelivery', {
          workItem: wi,
          session: target,
          summary: `Reminder of ${batch.length} queued work items sent to ${target}: ${wi.title}`,
          outcome: 'ok',
          data: { batch: batch.length },
        });
      }
      this.logger.info('Redispatched WorkItem batch to target session', {
        target,
        count: batch.length,
        workItemIds: batch.map((wi) => wi.id),
      });
      return true;
    } catch (err) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      const errorText = err instanceof Error ? err.message : String(err);
      // The items stay queued; say so where a person can see it (CREW-862:
      // this used to be a debug line and no trace, so a lost reminder looked
      // like no attempt at all).
      this.logger.warn('Batch dispatch HTTP write failed — the reminder did not reach the agent; items stay queued', {
        target,
        count: batch.length,
        status: status ?? 'no-response',
        error: errorText,
      });
      for (const wi of batch) {
        traceHarness('harness.redelivery', {
          workItem: wi,
          session: target,
          summary: `Reminder of ${batch.length} queued work items NOT delivered to ${target} (${status ? `write refused (HTTP ${status})` : `write failed (${errorText})`}); still queued: ${wi.title}`,
          outcome: 'failed',
          data: { batch: batch.length },
        });
      }
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Internal — workitem:queued event path
  // -------------------------------------------------------------------------

  /**
   * Fetch the WI by id and dispatch it. Called from the event listener.
   *
   * @param workItemId - The id from the workitem:queued event payload
   */
  private async handleQueuedEvent(workItemId: string): Promise<void> {
    const taskPool = TaskPoolService.getInstance();
    const wi = await taskPool.findWorkItem(workItemId);
    if (!wi) return;
    if (wi.status !== 'queued') return; // Race: already moved on
    if (!wi.target || wi.target === ORCHESTRATOR_SESSION_NAME) return;

    // The creator delivers this task itself (delegate-task). Give that
    // hand-over time to land; push our brief only if it never did.
    if (wi.metadata?.[DIRECT_DELIVERY_CONSTANTS.METADATA_FLAG] === true) {
      const key = this.dispatchKey(wi.id, wi.target);
      if (this.dispatched.has(key) || this.graceTimers.has(key)) return;
      const timer = setTimeout(() => {
        this.graceTimers.delete(key);
        void (async () => {
          if (this.dispatched.has(key)) return;
          const now = await TaskPoolService.getInstance().findWorkItem(workItemId);
          if (!now || now.status !== 'queued' || now.target !== wi.target) return;
          this.logger.info('Direct hand-over never arrived — dispatching the queued WorkItem', {
            workItemId,
            target: now.target,
          });
          await this.dispatchTo(now);
        })().catch((err: unknown) => {
          this.logger.debug('Deferred dispatch failed (non-fatal)', {
            workItemId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }, DIRECT_DELIVERY_CONSTANTS.GRACE_MS);
      timer.unref?.();
      this.graceTimers.set(key, timer);
      return;
    }
    await this.dispatchTo(wi);
  }

  // -------------------------------------------------------------------------
  // Internal — startup backfill
  // -------------------------------------------------------------------------

  /**
   * Scan the pool once for queued+targeted WIs that lost their dispatch
   * push to the previous backend instance, and re-fire each. Runs ~25s
   * after start so AgentAutoClaim's recovery (which wakes offline agents)
   * has a chance to settle first.
   */
  private async runStartupBackfill(): Promise<void> {
    const taskPool = TaskPoolService.getInstance();
    const items = await taskPool.getAvailableItems();
    const targeted = items.filter(
      (wi) => wi.target && wi.status === 'queued' && !SLA_TRACKER_ID_PATTERN.test(wi.id),
    );

    if (targeted.length === 0) {
      this.logger.debug('Startup backfill: nothing to dispatch');
      return;
    }

    this.logger.info('Startup backfill: dispatching pre-existing queued WIs', {
      count: targeted.length,
      targets: [...new Set(targeted.map((wi) => wi.target))],
    });

    let dispatched = 0;
    for (const wi of targeted) {
      const ok = await this.dispatchTo(wi);
      if (ok) dispatched += 1;
      // Polite pacing — terminal writes hit the same backend HTTP path.
      await new Promise((resolve) => setTimeout(resolve, BACKFILL_THROTTLE_MS));
    }

    this.logger.info('Startup backfill complete', {
      total: targeted.length,
      dispatched,
      skipped: targeted.length - dispatched,
    });
  }

  // -------------------------------------------------------------------------
  // Internal — message formatting
  // -------------------------------------------------------------------------

  /**
   * Compose the prompt the worker sees in their terminal. Format choices:
   *
   *   - Tagged prefix `[CREWLY-DISPATCH]` so the line is grep-able and
   *     visually distinguishable from natural-language ORC messages.
   *   - Includes WI id + title + type so the worker can sanity-check before
   *     running the claim command.
   *   - Closes with a runnable `poll-tasks` command — the worker can
   *     copy-paste or the harness can auto-execute. We deliberately do NOT
   *     pass the WI id to poll-tasks; the skill is role-driven and will
   *     pick whatever matches first, which preserves AutoClaim's scoring
   *     contract.
   *
   * @param workItem - WI being dispatched
   * @returns Multi-line message suitable for terminal write
   */
  /**
   * Compose one reminder covering every queued WI for a target. Same tag and
   * closing command as {@link buildDispatchMessage}, one line per item.
   *
   * @param workItems - Queued WIs sharing `target`
   * @param target - Session the reminder is written to
   * @returns Multi-line message suitable for terminal write
   */
  private buildBatchDispatchMessage(workItems: ReadonlyArray<WorkItem>, target: string): string {
    const lines = workItems.map((wi, i) => {
      const titleSnippet = wi.title.length > 80 ? wi.title.substring(0, 77) + '...' : wi.title;
      const trace = workItemTraceMarker(wi);
      return `  ${i + 1}. ${wi.id} (type=${wi.type}) — ${titleSnippet}${trace ? ` ${trace}` : ''}`;
    });
    return [
      '',
      `[CREWLY-DISPATCH] ${workItems.length} WorkItems are still queued for you — this one message covers all of them.`,
      ...lines,
      `  (Reminder: the oldest of these was queued ${formatReminderAge(Math.max(0, Date.now() - Math.min(...workItems.map((wi) => Date.parse(wi.createdAt) || Date.now()))))} ago. If you already finished or answered any of them, tell the owner nothing new: just complete the item. Never re-post content the owner already has.)`,
      '  Take them ONE AT A TIME, in this order: claim one, finish it and complete it, then claim the next.',
      '  Do not start an item you have not claimed. Run poll-tasks to claim the next one:',
      `    bash $AGENT_SKILLS_PATH/core/poll-tasks/execute.sh '{"sessionName":"${target}"}'`,
      '',
    ].join('\n');
  }

  private buildDispatchMessage(
    workItem: WorkItem,
    freshNote: string | null = null,
    worktreeHint: { workdir: string; branch: string } | null = null,
    leadNote: string | null = null,
  ): string {
    const titleSnippet = workItem.title.length > 80
      ? workItem.title.substring(0, 77) + '...'
      : workItem.title;
    const trace = workItemTraceMarker(workItem);
    const timing = this.timingBlockFor(workItem.target);

    return [
      '',
      ...(freshNote ? [freshNote] : []),
      `[CREWLY-DISPATCH] WorkItem ${workItem.id} queued for you (type=${workItem.type}).`,
      `  Title: ${titleSnippet}`,
      ...(trace ? [`  Trace: ${trace}`] : []),
      ...(worktreeHint
        ? [
            `  This WorkItem has its own git worktree. Work ONLY in:`,
            `    ${worktreeHint.workdir}`,
            `  (branch ${worktreeHint.branch}). cd there before editing; do not edit the shared checkout directly.`,
          ]
        : []),
      ...(timing ? [`  ${timing}`] : []),
      ...(leadNote ? [`  ${leadNote}`] : []),
      '  Run poll-tasks to claim:',
      `    bash $AGENT_SKILLS_PATH/core/poll-tasks/execute.sh '{"sessionName":"${workItem.target}"}'`,
      '',
    ].join('\n');
  }

  /**
   * The target's own task-timing summary (null without history or on a read
   * error), so the ETA it gives for this item rests on its own medians.
   *
   * @param target - Worker session
   * @returns Prompt line or null
   */
  private timingBlockFor(target: string | undefined): string | null {
    if (!target) return null;
    try {
      return getTaskTimingService().getTimingBlock(target);
    } catch {
      return null;
    }
  }
}
