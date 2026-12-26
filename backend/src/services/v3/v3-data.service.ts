/**
 * V3 Data Service — Automatic V3 entity creation via EventBus hooks
 *
 * Subscribes to existing backend events and automatically creates/updates
 * V3 entities (WorkItem, Request, Mission). This service is fire-and-forget:
 * errors are logged but never block the main flow.
 *
 * Design principle: Orchestrator has zero knowledge of V3 concepts.
 * V3 data is produced as a side effect of normal operations.
 *
 * Events consumed:
 * - task:delegated  -> creates WorkItem in TaskPool
 * - task:completed  -> updates WorkItem status to 'done'
 * - task:failed     -> updates WorkItem status to 'failed'
 * - goal:set        -> creates Mission with conservative policy
 * - message:user_work -> creates Request
 *
 * @module services/v3/v3-data.service
 */

import { EventEmitter } from 'events';
import { getMissionsDir } from './mission-paths.js';
import { LoggerService } from '../core/logger.service.js';
import { StorageService } from '../core/storage.service.js';
import { TaskPoolService } from '../task-pool/task-pool.service.js';
import { RequestService } from './request.service.js';
import { RequestTracker } from './request-tracker.service.js';
import { createWorkItem, type WorkItem } from '../../types/v2/work-item.types.js';
import { createMission, CONSERVATIVE_POLICY, type CreateMissionInput } from '../../types/v2/mission.types.js';
import { isValidRequestTransition, type IntentCategory, type IntentLevel, type RequestStatus } from '../../types/v2/request.types.js';
// Bug A v0 (2026-05-06): canonical intent classification — both
// classifyIntentLevel + classifyIntentCategory consume the shared rule-set
// at `services/intent-task/intent-classifier.rules.ts`, so this delegation
// keeps the Request- and Mission-side classifiers in lock-step.
import {
  classifyIntentLevel,
  classifyIntentCategory,
} from '../../types/intent-task.types.js';
import { ensureDir, atomicWriteJson } from '../../utils/file-io.utils.js';
import { TokenUsageService } from '../monitoring/token-usage.service.js';
import { computeWorkItemUsage } from '../task-pool/work-item-usage.js';
import {
  collectRequestWorkItems,
  evaluateRequestCompletion,
  type DecompositionPhase,
} from './request-completion.js';
import * as path from 'path';
import * as fs from 'fs/promises';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Minimum content length for a user message to create a Request.
 * P2-1: Relaxed from 5 → 2 to stop dropping legitimate short commands
 * like "fix", "help", "go", "OK". Only truly empty or single-char
 * messages (e.g., ".", "k") are filtered out.
 */
export const MIN_REQUEST_CONTENT_LENGTH = 2;

/**
 * Grace period (in ms) before an open Request with no WorkItems is
 * auto-closed as dangling. P2-1: Added to prevent premature closure —
 * the orchestrator may need time to process the request and delegate.
 * Default: 5 minutes.
 */
export const DANGLING_REQUEST_GRACE_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Event payload types
// ---------------------------------------------------------------------------

/**
 * Payload emitted when a task is delegated to an agent.
 */
export interface TaskDelegatedEvent {
  taskId: string;
  title: string;
  description?: string;
  assignedTo: string;
  priority?: string;
  projectPath: string;
  milestone?: string;
  requestId?: string;
  timestamp: string;
}

/**
 * Payload emitted when a task is completed.
 */
export interface TaskCompletedEvent {
  type: string;
  taskId?: string;
  sessionName: string;
  previousValue?: string;
  newValue: string;
  changedField?: string;
  timestamp: string;
}

/**
 * Payload emitted when a goal is set.
 */
export interface GoalSetEvent {
  goal: string;
  projectPath: string;
  setBy: string;
  timestamp: string;
}

/**
 * Payload emitted when a task is blocked.
 */
export interface TaskBlockedEvent {
  taskId?: string;
  sessionName: string;
  reason?: string;
  timestamp: string;
}

/**
 * Payload emitted when a user message is ready for processing.
 */
export interface UserWorkMessageEvent {
  messageId: string;
  conversationId: string;
  content: string;
  source: string;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * V3DataService automatically creates V3 data entities by subscribing to
 * backend EventBus events. It wraps every handler in try-catch to ensure
 * failures never impact the main workflow.
 *
 * @example
 * ```typescript
 * const v3Data = new V3DataService(eventBus, '/path/to/project');
 * // That's it — events are now being listened to.
 * ```
 */
export class V3DataService {
  private readonly logger = LoggerService.getInstance().createComponentLogger('V3DataService');
  private readonly storageService = StorageService.getInstance();
  private readonly projectPath: string;
  private readonly missionsDir: string;

  /**
   * Creates and initializes the V3DataService.
   *
   * Subscribes to EventBus domain events. (Legacy ProjectTask file watcher
   * was retired with the V3↔.md bridge deprecation per
   * `specs/2026-05-06-projecttask-md-deprecation.md`.)
   *
   * @param eventBus - The EventEmitter that publishes domain events
   * @param projectPath - Absolute path to the project root
   */
  constructor(
    private readonly eventBus: EventEmitter,
    projectPath: string,
  ) {
    this.projectPath = projectPath;
    this.missionsDir = getMissionsDir(projectPath);

    // Subscribe to events — all handlers are fire-and-forget
    this.eventBus.on('v3:task_delegated', this.onTaskDelegated.bind(this));
    this.eventBus.on('v3:task_completed', this.onTaskCompleted.bind(this));
    this.eventBus.on('v3:task_failed', this.onTaskFailed.bind(this));
    this.eventBus.on('v3:task_blocked', this.onTaskBlocked.bind(this));
    this.eventBus.on('v3:goal_set', this.onGoalSet.bind(this));
    this.eventBus.on('v3:user_work_message', this.onUserWorkMessage.bind(this));

    this.logger.info('V3DataService initialized — listening for domain events');
  }

  // ---------------------------------------------------------------------------
  // WorkItem Matching (shared by completed/failed/blocked handlers)
  // ---------------------------------------------------------------------------

  /**
   * Finds the WorkItem matching a task event using a two-tier strategy:
   * 1. Match by projectTaskId (most precise)
   * 2. Fall back to sessionName + status (running first, then queued)
   *
   * If the matched WorkItem is 'queued', it is transitioned to 'running'
   * since completeItem/failItem require 'running' status.
   *
   * @param taskId - The project task ID (may be undefined)
   * @param sessionName - The agent session name
   * @param logContext - Context string for debug logging
   * @returns The matched WorkItem (with status fix applied), or null
   */
  private async findMatchingWorkItem(
    taskId: string | undefined,
    sessionName: string,
    logContext: string,
  ): Promise<WorkItem | null> {
    const taskPool = TaskPoolService.getInstance();
    const items = await taskPool.getAllItems();

    // Tier 1: precise match by projectTaskId
    let match = taskId
      ? items.find((wi) => wi.projectTaskId === taskId && wi.status !== 'done' && wi.status !== 'failed')
      : undefined;

    // Tier 2: match by sessionName + active status (running first, then queued)
    if (!match) {
      match = items.find((wi) => wi.target === sessionName && wi.status === 'running');
    }
    if (!match) {
      match = items.find((wi) => wi.target === sessionName && wi.status === 'queued');
    }

    if (!match) {
      this.logger.debug(`No matching WorkItem found for ${logContext}`, { sessionName, taskId });
      return null;
    }

    // Bug 1 fix: completeItem/failItem require status === 'running', but WorkItems
    // created via delegation start as 'queued' and may never be claimed.
    if (match.status === 'queued') {
      await taskPool.updateItemStatus(match.id, 'running', { role: 'system', via: 'v3-data:auto-start' });
    }

    return match;
  }

  // ---------------------------------------------------------------------------
  // Event Handlers (all fire-and-forget)
  // ---------------------------------------------------------------------------

  /**
   * Handles task:delegated — creates a WorkItem in the TaskPool.
   *
   * @param event - Task delegation event payload
   */
  private async onTaskDelegated(event: TaskDelegatedEvent): Promise<void> {
    try {
      const taskPool = TaskPoolService.getInstance();

      // Dedup: check if a WorkItem with this projectTaskId already exists
      const existing = await taskPool.getAllItems();
      if (existing.some((wi) => wi.projectTaskId === event.taskId)) {
        this.logger.debug('WorkItem already exists for task, skipping', { taskId: event.taskId });
        return;
      }

      // Resolve requestId: explicit value from the event payload only.
      // Removed (P2-2): RequestTracker time-window correlation. Orchestrator
      // skills that need to associate a delegation with a Request must pass
      // requestId explicitly via --request-id; the time-window fallback was
      // a global-singleton race vector that produced cross-conversation
      // mislinks (see v3-data.service.test.ts "should NOT use greedy
      // fallback" + "should NOT resolve requestId from RequestTracker").
      const resolvedRequestId = event.requestId || undefined;

      const workItem = createWorkItem({
        type: 'delegate',
        owner: 'orchestrator',
        target: event.assignedTo,
        title: event.title,
        description: event.description,
        projectTaskId: event.taskId,
        requestId: resolvedRequestId,
        maxRetries: 2,
      });

      // Add to pool (createWorkItem already sets status to 'queued')
      await taskPool.addToPool(workItem);

      this.logger.info('WorkItem auto-created from task delegation', {
        workItemId: workItem.id,
        taskId: event.taskId,
        target: event.assignedTo,
        requestId: resolvedRequestId,
      });

      // Hygiene #5 + #3 — DO NOT auto-claim here.
      //
      // The previous block did `taskPool.claimFromPool(event.assignedTo,
      // { types: ['delegate'] })` inline, which transitioned the WI to
      // `running` synchronously. Two compounding failures fell out of
      // that:
      //
      //   Hygiene #5 (poll-tasks race): the targeted agent's first
      //     `poll-tasks` call returned `available: 0` because the WI was
      //     already running. Workers had to fall back to direct curl
      //     against /task-pool/complete to make progress. Steve, Sam,
      //     Quinn, Max each hit this in the 5/9 wave.
      //
      //   Hygiene #3 (target rotation): `claimFromPool` was passed only
      //     `{ types: ['delegate'] }` — no target filter. It then
      //     FIFO-picked the oldest queued+unclaimed delegate WI in the
      //     pool, which was often a DIFFERENT agent's targeted WI
      //     (queued because that agent had not claimed yet). The mutator
      //     unconditionally rewrote `wi.target = event.assignedTo`, so
      //     a Quinn-targeted WI got rotated to Sam, etc. Pool target
      //     rotated through 3-4 sessions during the wave (WI 6e532a8b,
      //     598c91da, c443c2cd).
      //
      // Fix: leave the WI queued. Notification is the
      // {@link WorkItemDispatchSubscriber}'s job — it pushes a
      // [CREWLY-DISPATCH] message to `target` and the agent's own
      // `poll-tasks` invocation transitions the WI to running with the
      // target-respect gate added in the same change to claimFromPool.
      // No race, no rotation. See spec /tmp/sam-brief-max-hygiene-5-and-3-2026-05-09.md
      // and the regression tests in v3-data.service.test.ts +
      // task-pool.service.test.ts (describe 'target-respect' blocks).

      // Link WorkItem to Request for bidirectional tracking
      if (resolvedRequestId) {
        try {
          const requestService = RequestService.getInstance(this.projectPath);
          await requestService.linkWorkItem(resolvedRequestId, workItem.id);

          // Transition Request: open → running (first WorkItem assigned)
          const request = await requestService.getById(resolvedRequestId);
          if (request && request.status === 'open') {
            await requestService.update(resolvedRequestId, { status: 'running' });
          }
        } catch (linkErr) {
          this.logger.debug('Failed to link WorkItem to Request (non-fatal)', {
            requestId: resolvedRequestId,
            workItemId: workItem.id,
            error: linkErr instanceof Error ? linkErr.message : String(linkErr),
          });
        }
      }
    } catch (err) {
      this.logger.warn('V3DataService.onTaskDelegated failed (non-fatal)', {
        taskId: event.taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Handles task:completed — updates the matching WorkItem to 'done'.
   *
   * Uses a two-tier matching strategy:
   * 1. Match by projectTaskId (most precise — correlates to the .crewly/tasks/ file ID)
   * 2. Fall back to sessionName + status (running or queued, since WorkItems
   *    created via delegation start as 'queued' and may never be claimed)
   *
   * @param event - Task completion event payload
   */
  private async onTaskCompleted(event: TaskCompletedEvent): Promise<void> {
    try {
      const match = await this.findMatchingWorkItem(event.taskId, event.sessionName, 'completed task');
      if (!match) return;

      const taskPool = TaskPoolService.getInstance();
      // #813: the completing session comes from the task:completed event; it
      // is who renders a verdict when the matched item is a review item.
      await taskPool.completeItem(match.id, undefined, {
        role: 'agent',
        ...(event.sessionName ? { session: event.sessionName } : {}),
        via: 'v3-data:task-completed',
      });

      // Token usage for this work item: the session's usage while the item
      // ran, not the session's cumulative total (#812).
      try {
        if (event.sessionName) {
          // `match` was read before completion, so the window ends now.
          const usage = computeWorkItemUsage(match, event.sessionName, TokenUsageService.getInstance());
          if (usage && (usage.inputTokens > 0 || usage.outputTokens > 0)) {
            await taskPool.updateTokenUsage(match.id, usage.inputTokens, usage.outputTokens, usage.cost);
            this.logger.debug('Updated WorkItem token usage', {
              workItemId: match.id,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cost: usage.cost,
            });
          }
        }
      } catch (tokenErr) {
        // Token usage update is non-fatal
        this.logger.debug('Failed to update WorkItem token usage (non-fatal)', {
          error: tokenErr instanceof Error ? tokenErr.message : String(tokenErr),
        });
      }

      this.logger.info('WorkItem auto-completed', {
        workItemId: match.id,
        sessionName: event.sessionName,
        taskId: event.taskId,
      });

      // Growth: extract growth areas from the task title/description (keyword-based, no LLM)
      try {
        const { GrowthAreasService } = await import('../ai/self-improvement/growth-areas.service.js');
        const growthService = new GrowthAreasService();
        const text = match.title + ' ' + (match.description || '');
        const newAreas = await growthService.extractFromText(event.sessionName, text);
        if (newAreas.length > 0) {
          this.logger.info('Growth areas extracted from completed task', {
            sessionName: event.sessionName,
            areas: newAreas.map(a => a.area),
          });
        }
      } catch (err) {
        this.logger.debug('Growth area extraction failed (non-fatal)', {
          sessionName: event.sessionName,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // Cascade: update parent Request status
      await this.cascadeRequestStatus(match.requestId);

      // Dependency unlock now lives in the V3 task-pool itself —
      // `TaskPoolService.resolveBlockedDependents` runs inside the
      // `completeItem` / `transitionStatus` lifecycle and reads the
      // canonical `WorkItem.dependsOn` field. The previous
      // `unlockDependentWorkItems` helper here read a parallel
      // `metadata._blockedBy` key that mission-executor wrote — that
      // mismatch was the silent freeze for mission decomposition with
      // dependencies. Removed in spec/2026-05-06-task-management-v1-deprecation.md
      // follow-up.
    } catch (err) {
      this.logger.warn('V3DataService.onTaskCompleted failed (non-fatal)', {
        sessionName: event.sessionName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Handles task:failed — first failure triggers `failItem`, then we
   * decide retry-vs-escalate based on the WI's own `retryCount` budget.
   *
   * Two-stage flow:
   *   1. Always flip running → failed via taskPool.failItem (records the
   *      error, releases the claim). This is the ground truth state.
   *   2. If `retryCount < maxRetries` → requeueAfterFailure (failed →
   *      queued, retryCount++). The original target keeps the WI.
   *   3. Otherwise → leave it in failed and dispose of it through
   *      `taskPool.disposeFailedWorkItem`, which escalates to ORC (so it
   *      can surface the failure to the user and ask for a new plan) AND
   *      stamps a `terminal` disposition on the WI. The stamp is what stops
   *      the reconciler's stranded-item safety net from escalating the
   *      same WI a second time five minutes later.
   *
   * Cascade-to-parent-Request happens ONLY on the terminal path
   * (exhausted retries). A retry-eligible WI doesn't cascade, since
   * the Request might still complete on the next attempt.
   *
   * Steve 2026-05-22: prior to this fix the system treated every
   * `task:failed` as terminal — retryCount/maxRetries were dead fields,
   * Mission/Request would cascade-fail on a single transient failure,
   * and the user only learned about it by digging in the Work Items
   * UI. New behaviour: retry up to `maxRetries`, then escalate.
   *
   * @param event - Task failure event payload
   */
  private async onTaskFailed(event: TaskCompletedEvent): Promise<void> {
    try {
      const match = await this.findMatchingWorkItem(event.taskId, event.sessionName, 'failed task');
      if (!match) return;

      const taskPool = TaskPoolService.getInstance();
      const reason = `Task failed for session ${event.sessionName}`;

      // Step 1 — flip to failed (ground truth, releases claim).
      await taskPool.failItem(match.id, reason);

      // Step 2 — decide retry vs escalate based on the freshly-failed
      // WI's retry budget (we re-fetch to get the canonical record).
      const failed = await taskPool.findWorkItem(match.id);
      if (!failed) {
        this.logger.warn('Failed WorkItem disappeared after failItem', {
          workItemId: match.id,
        });
        return;
      }

      if (failed.retryCount < failed.maxRetries) {
        await taskPool.requeueAfterFailure(failed.id, reason);
        this.logger.info('WorkItem auto-retry scheduled', {
          workItemId: failed.id,
          retryCount: failed.retryCount + 1,
          maxRetries: failed.maxRetries,
          sessionName: event.sessionName,
        });
        // Don't cascade — the WI is back in queued; the Request stays
        // alive in the hope the retry succeeds.
        return;
      }

      // Retry budget exhausted → terminal failure path.
      this.logger.info('WorkItem failed after retries exhausted, escalating', {
        workItemId: failed.id,
        retryCount: failed.retryCount,
        maxRetries: failed.maxRetries,
        sessionName: event.sessionName,
      });

      try {
        // Route through the disposition funnel rather than calling the
        // escalation router directly: `disposeFailedWorkItem` escalates
        // (retry budget spent → `terminal`) and records the disposition in
        // the same operation, so the reconciler's safety net sees the WI as
        // dealt with instead of raising a duplicate escalation.
        await taskPool.disposeFailedWorkItem(failed.id, { reason });
      } catch (err) {
        // Disposition is best-effort — a routing failure mustn't strand
        // the original failure handler; the cascade below still runs.
        this.logger.warn('disposeFailedWorkItem threw (non-fatal)', {
          workItemId: failed.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // Cascade only on terminal failure — Request reflects final state.
      await this.cascadeRequestStatus(match.requestId);
    } catch (err) {
      this.logger.warn('V3DataService.onTaskFailed failed (non-fatal)', {
        sessionName: event.sessionName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Handles goal:set — creates a Mission with conservative policy.
   *
   * @param event - Goal set event payload
   */
  private async onGoalSet(event: GoalSetEvent): Promise<void> {
    try {
      // Dedup: check if an active Mission with the same objective already exists
      const existingMissions = await this.listMissions();
      const duplicate = existingMissions.find(
        (m) =>
          m.objective === event.goal &&
          m.status !== 'completed' &&
          m.status !== 'cancelled',
      );

      if (duplicate) {
        this.logger.debug('Active Mission with same objective already exists, skipping', {
          missionId: duplicate.id,
          objective: event.goal,
        });
        return;
      }

      // Resolve ownerId from event.setBy (which is usually a session name or member name)
      let ownerId: string | undefined;
      try {
        const memberInfo = await this.storageService.findMemberBySessionName(event.setBy);
        if (memberInfo) {
          ownerId = memberInfo.member.id;
        }
      } catch (e) {
        this.logger.debug('Could not resolve ownerId for Mission', { setBy: event.setBy });
      }

      const mission = createMission({
        objective: event.goal,
        ownerTeamId: 'default',
        ownerId,
        successCriteria: [],
        currentStrategy: '',
        cadence: '0 9 * * 1', // Default: weekly Monday review
      });

      // Decompose the mission objective into initial ProjectTasks
      const taskIds = await V3DataService.decomposeMissionToTasks(mission.id, event.goal, event.projectPath);
      mission.activeProjectTaskIds = taskIds;

      await ensureDir(this.missionsDir);
      await atomicWriteJson(
        path.join(this.missionsDir, `${mission.id}.json`),
        mission,
      );

      this.logger.info('Mission auto-created from goal with tasks', {
        missionId: mission.id,
        objective: event.goal,
        setBy: event.setBy,
        taskCount: taskIds.length,
      });
    } catch (err) {
      this.logger.warn('V3DataService.onGoalSet failed (non-fatal)', {
        goal: event.goal,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Handles message:user_work — creates a Request from a user message.
   *
   * @param event - User work message event payload
   */
  private async onUserWorkMessage(event: UserWorkMessageEvent): Promise<void> {
    try {
      // Signal new user turn — clear stale request correlation
      RequestTracker.getInstance().clearOnNewMessage();

      const requestService = RequestService.getInstance(this.projectPath);

      // Bug 3 fix: auto-close dangling Requests (open, no workItems).
      // When a new user message arrives, any previous Request that is still
      // 'open' with empty workItemIds was never delegated — the orchestrator
      // handled it directly. Close these as 'done' so they don't linger.
      //
      // P2-1 improvement: only auto-close Requests older than DANGLING_GRACE_MS
      // to avoid prematurely closing Requests before the orchestrator has time
      // to process them and create WorkItems.
      try {
        const allRequests = await requestService.listAll();
        const now = Date.now();
        const danglingRequests = allRequests.filter((r) => {
          if (r.status !== 'open' || r.workItemIds.length > 0) return false;
          // Grace period: only close if the Request has been open long enough
          const age = now - new Date(r.createdAt).getTime();
          return age > DANGLING_REQUEST_GRACE_MS;
        });
        for (const dangling of danglingRequests) {
          await requestService.update(dangling.id, { status: 'done' });
          this.logger.debug('Auto-closed dangling Request (no workItems, past grace period)', {
            requestId: dangling.id,
          });
        }
      } catch (cleanupErr) {
        this.logger.debug('Dangling Request cleanup failed (non-fatal)', {
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      }

      // Dedup: check if a Request with this messageId already exists.
      // Previous: used conversationId (Slack thread), which blocked all
      // subsequent messages in the same thread. Now uses messageId so each
      // user message can independently create a Request.
      const existing = await requestService.findBySourceConversationItemId(event.messageId);
      if (existing) {
        this.logger.debug('Request already exists for this message, skipping', {
          messageId: event.messageId,
          existingRequestId: existing.id,
        });
        return;
      }

      // Simple filter: skip empty/whitespace-only messages.
      const content = event.content.trim();
      if (content.length < MIN_REQUEST_CONTENT_LENGTH) {
        this.logger.debug('Message too short to create Request', {
          messageId: event.messageId,
          contentLength: content.length,
          minRequired: MIN_REQUEST_CONTENT_LENGTH,
        });
        return;
      }

      // -----------------------------------------------------------------------
      // V3 Pipeline change: Semantic understanding moved to orchestrator skills.
      // The orchestrator (which has Claude LLM) will decide when to create
      // Requests via the 'create-request' skill and decompose them via the
      // 'break-down-request' skill. This removes mechanical keyword-based
      // intent classification from the data service.
      //
      // The helper functions (classifyIntent, isNonActionableMessage, etc.)
      // are preserved at the bottom of this file as potential fallback.
      // -----------------------------------------------------------------------
      this.logger.info('User work message received — awaiting orchestrator classification via skills', {
        messageId: event.messageId,
        source: event.source,
        contentLength: content.length,
      });
    } catch (err) {
      this.logger.warn('V3DataService.onUserWorkMessage failed (non-fatal)', {
        messageId: event.messageId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Handles task:blocked — updates the matching WorkItem to 'blocked'.
   *
   * Uses the same two-tier matching strategy as onTaskCompleted.
   *
   * @param event - Task blocked event payload
   */
  private async onTaskBlocked(event: TaskBlockedEvent): Promise<void> {
    try {
      const match = await this.findMatchingWorkItem(event.taskId, event.sessionName, 'blocked task');
      if (!match) return;

      const taskPool = TaskPoolService.getInstance();
      await taskPool.updateItemStatus(match.id, 'blocked', { role: 'system', via: 'v3-data:task-blocked' });

      this.logger.info('WorkItem auto-blocked', {
        workItemId: match.id,
        sessionName: event.sessionName,
        reason: event.reason,
      });

      // Cascade: update parent Request status
      await this.cascadeRequestStatus(match.requestId);
    } catch (err) {
      this.logger.warn('V3DataService.onTaskBlocked failed (non-fatal)', {
        sessionName: event.sessionName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Recomputes Request.status from the aggregate state of its child WorkItems.
   *
   * Rules:
   * - All WorkItems done → Request = done
   * - Any WorkItem running → Request = running
   * - All WorkItems queued → no change (work delegated but not started)
   * - Any WorkItem blocked, none running → Request = blocked
   * - All WorkItems failed/cancelled → Request = cancelled
   * - Some done + some queued (no running) → Request = running
   *
   * @param requestId - The parent Request ID (may be undefined for unlinked WorkItems)
   */
  private async cascadeRequestStatus(requestId?: string): Promise<void> {
    if (!requestId) return;

    try {
      const requestService = RequestService.getInstance(this.projectPath);
      const request = await requestService.getById(requestId);
      if (!request || request.status === 'done' || request.status === 'cancelled') return;

      const taskPool = TaskPoolService.getInstance();
      const allItems = await taskPool.getAllItems();
      const childItems = collectRequestWorkItems(requestId, allItems);

      if (childItems.length === 0) return;

      const statuses = childItems.map((wi) => wi.status);

      let newStatus: RequestStatus;
      const allQueued = statuses.every((s) => s === 'queued' || s === 'scheduled');
      if (statuses.every((s) => s === 'done')) {
        // Plan/Review bookkeeping alone is not a delivered Request.
        if (evaluateRequestCompletion(childItems).outcome !== 'complete') return;
        newStatus = 'done';
      } else if (statuses.some((s) => s === 'running')) {
        newStatus = 'running';
      } else if (allQueued) {
        // All WorkItems still queued — work delegated but not started.
        // Keep Request in its current status (no change needed).
        return;
      } else if (statuses.some((s) => s === 'blocked') && !statuses.some((s) => s === 'running')) {
        newStatus = 'blocked';
      } else if (statuses.every((s) => s === 'failed' || s === 'cancelled')) {
        newStatus = 'cancelled';
      } else if (statuses.some((s) => s === 'done')) {
        // Some work completed, some still queued — progress is being made
        newStatus = 'running';
      } else {
        // Mixed state — keep current status
        return;
      }

      if (newStatus !== request.status && isValidRequestTransition(request.status, newStatus)) {
        await requestService.update(requestId, { status: newStatus });
        this.logger.info('Request status cascaded from WorkItems', {
          requestId,
          previousStatus: request.status,
          newStatus,
          childStatuses: statuses,
        });

        // Emit update event for notification services
        this.eventBus.emit('v3:request_updated', {
          requestId,
          status: newStatus,
          previousStatus: request.status,
        });
      }
    } catch (err) {
      this.logger.debug('cascadeRequestStatus failed (non-fatal)', {
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Mission → Task Decomposition
  // ---------------------------------------------------------------------------

  /**
   * Decomposes a mission objective into V3 WorkItems.
   *
   * Per `specs/2026-05-06-task-management-v1-deprecation.md`, the legacy
   * `.crewly/tasks/delegated/open/*.md` filesystem write has been removed —
   * V3 task-pool is the sole source of truth for delegated work. Each
   * planned sub-task lands as a queued WorkItem with the long-form brief
   * carried in `briefMarkdown` (the same content that previously lived in
   * the .md body).
   *
   * @param missionId - The parent mission ID (stored on each WI and in the
   *                    brief's Context section)
   * @param objective - The mission objective text
   * @param projectPath - Reserved for future use (e.g. resolving relative
   *                     skill paths in the brief). Currently unused but
   *                     kept in the signature so existing callers don't
   *                     have to be updated in lockstep.
   * @returns Array of created WorkItem IDs in plan order
   */
  public static async decomposeMissionToTasks(
    missionId: string,
    objective: string,
    _projectPath: string,
  ): Promise<string[]> {
    const planned = planTasksFromObjective(objective);
    const workItemIds: string[] = [];
    const now = new Date().toISOString();

    // Lazy-import to avoid a static cycle through TaskPoolService.
    const { TaskPoolService } = await import('../task-pool/task-pool.service.js');
    const taskPool = TaskPoolService.getInstance();

    for (const task of planned) {
      const briefMarkdown = [
        `# ${task.title}`,
        '',
        task.description,
        '',
        '## Acceptance Criteria',
        ...task.acceptanceCriteria.map((c) => `- ${c}`),
        '',
        '## Context',
        `Parent mission: ${missionId}`,
        `Mission objective: ${objective}`,
        `Required role: developer`,
        '',
        '## Task Information',
        `- **Priority**: ${task.priority}`,
        `- **Created at**: ${now}`,
        `- **Mission ID**: ${missionId}`,
      ].join('\n');

      const workItem = createWorkItem({
        type: 'project_task',
        owner: 'orchestrator',
        title: task.title,
        description: task.description.substring(0, 500),
        briefMarkdown,
        missionId,
        maxRetries: 2,
      });

      await taskPool.addToPool(workItem);
      workItemIds.push(workItem.id);
    }

    LoggerService.getInstance().createComponentLogger('V3DataService').debug('Decomposed mission into WorkItems', {
      missionId,
      taskCount: workItemIds.length,
      workItemIds,
    });

    return workItemIds;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * Lists all missions from disk.
   *
   * @returns Array of Mission objects
   */
  private async listMissions(): Promise<Array<{ id: string; objective: string; status: string }>> {
    try {
      await ensureDir(this.missionsDir);
      const files = await import('fs/promises').then((fs) => fs.readdir(this.missionsDir));
      const missions: Array<{ id: string; objective: string; status: string }> = [];

      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const filePath = path.join(this.missionsDir, file);
          const { safeReadJson: readJson } = await import('../../utils/file-io.utils.js');
          const data = await readJson<{ id: string; objective: string; status: string } | null>(filePath, null);
          if (data && data.id && data.objective) {
            missions.push(data);
          }
        } catch {
          // Skip malformed files
        }
      }

      return missions;
    } catch {
      return [];
    }
  }

  /**
   * Stops listening to events. Used for cleanup/testing.
   */
  public dispose(): void {
    this.eventBus.removeAllListeners('v3:task_delegated');
    this.eventBus.removeAllListeners('v3:task_completed');
    this.eventBus.removeAllListeners('v3:task_failed');
    this.eventBus.removeAllListeners('v3:task_blocked');
    this.eventBus.removeAllListeners('v3:goal_set');
    this.eventBus.removeAllListeners('v3:user_work_message');

    this.logger.info('V3DataService disposed');
  }
}

// ---------------------------------------------------------------------------
// Intent Classification (keyword-based, no AI)
// ---------------------------------------------------------------------------

/**
 * Patterns that identify non-actionable messages (confirmations, chit-chat,
 * acknowledgements). These messages should NOT create Requests.
 */
const NON_ACTIONABLE_PATTERNS = [
  // Acknowledgements / confirmations (Chinese + English)
  /^(好的|好|嗯|嗯嗯|行|行的|可以|没问题|收到|了解|知道了|明白|ok|okay|sure|yes|yep|yeah|yup|got it|sounds good|lgtm|ack|roger|copy|noted|thanks|thank you|thx|ty|np|no problem|alright|understood|fine|cool|nice|great|perfect|awesome|good|done|right|exactly|absolutely|definitely|indeed|correct|agreed|approved|confirmed|approve|accept|安排|好的安排|辛苦了|谢谢|不错|可以的|没事|随便|都行|好吧|对|对的|是的|嗯好|好嘞|好哒|okie|oki|kk|k)\s*[!.。！~～]*$/i,
  // Greetings
  /^(hi|hello|hey|yo|sup|morning|afternoon|evening|你好|早|早上好|下午好|晚上好|嗨|哈喽)\s*[!.。！~～]*$/i,
  // Emoji-only messages
  /^[\p{Emoji}\s]+$/u,
  // Filler / single-word non-work
  /^(hmm+|huh|ah|oh|lol|haha|hehe|wow|omg|idk|brb|ttyl|tbd|wip)\s*[!.。！~～]*$/i,
];

/**
 * Maximum word count for a message to be eligible for non-actionable check.
 * Longer messages are unlikely to be simple acknowledgements.
 */
const MAX_NON_ACTIONABLE_WORDS = 6;

/**
 * Checks if a message is non-actionable (confirmation, chit-chat, greeting).
 * These messages should not create Requests or WorkItems.
 *
 * @param content - The user message text (trimmed)
 * @returns True if the message is non-actionable
 */
export function isNonActionableMessage(content: string): boolean {
  // Long messages are likely actionable
  const words = content.split(/\s+/).filter(Boolean);
  if (words.length > MAX_NON_ACTIONABLE_WORDS) return false;

  return NON_ACTIONABLE_PATTERNS.some((pattern) => pattern.test(content.trim()));
}

/**
 * Auto-classify request intent from message content.
 * Runs synchronously — no AI call, just keyword matching.
 *
 * Bug A v0 (2026-05-06): delegates to the canonical
 * `classifyIntentLevel` + `classifyIntentCategory` from
 * `backend/src/types/intent-task.types.ts` (which read from the
 * code-of-record rules at
 * `backend/src/services/intent-task/intent-classifier.rules.ts`).
 *
 * Why delegation rather than maintaining a parallel rule-set: prior to
 * this PR, the two classifyIntent paths drifted. The Mission-side classifier
 * had ~40 patterns + length floor; the Request-side classifier had ~7 patterns
 * with no length floor. This caused classification skew across surfaces.
 *
 * The local pre-filter `isNonActionableMessage` is preserved because it's
 * scoped to v3-data.service callers (Request creation flow) and short-
 * circuits L0 for chit-chat without invoking the heavier classifier.
 *
 * @param content - The user message text
 * @returns Object with intentCategory and intentLevel
 */
export function classifyIntent(content: string): { intentCategory: IntentCategory; intentLevel: IntentLevel } {
  // Non-actionable messages: acknowledgements, chit-chat, greetings.
  // Pre-filter at the Request boundary — short-circuit before invoking
  // the canonical classifier so non-actionable input never lands as a
  // Request-shaped row.
  if (isNonActionableMessage(content)) {
    return { intentCategory: 'other', intentLevel: 'L0' };
  }

  // Delegate to the canonical L0/L1/L2/L3 classifier + ZH-parity category
  // matcher. Both functions read from the shared rule-set at
  // `intent-classifier.rules.ts`, so any future tuning lands in exactly
  // one place.
  return {
    intentLevel: classifyIntentLevel(content),
    intentCategory: classifyIntentCategory(content),
  };
}


// ---------------------------------------------------------------------------
// Mission → Task Planning (keyword-based, no AI)
// ---------------------------------------------------------------------------

/**
 * Planned task structure used during mission decomposition.
 */
export interface PlannedTask {
  /** Short task title */
  title: string;
  /** Detailed task description */
  description: string;
  /** Measurable acceptance criteria */
  acceptanceCriteria: string[];
  /** Task priority */
  priority: 'high' | 'medium' | 'low';
  /**
   * Titles of other planned tasks this one depends on. The fan-out caller
   * (request-decompose subscriber, mission executor) is expected to map
   * these titles to the resolved WorkItem IDs and write them into
   * `WorkItem.dependsOn` before queueing.
   *
   * **Why titles, not indices.** Titles survive plan() reordering and
   * make the dependency intent self-documenting in the plan output.
   *
   * **Sequential plans.** A planner that wants strict A→B→C ordering
   * sets `B.dependsOnTitles = [A.title]` and `C.dependsOnTitles = [B.title]`.
   * Without this, all three tasks queue concurrently and a worker can
   * claim Review before Execute is done — observed in the 2026-05-08
   * dogfood, where Sam claimed Review while Plan/Execute were still
   * blocked.
   */
  dependsOnTitles?: string[];
  /**
   * Role of this task in the plan. `plan` and `review` are bookkeeping around
   * the work and never, on their own, complete a Request; `execute` is the
   * work. Stamped onto `WorkItem.metadata.decompositionPhase` at fan-out.
   * Absent = the task is the work.
   */
  phase?: DecompositionPhase;
}

/**
 * Threshold for "complex" objectives that warrant multi-step decomposition.
 * Below this word count, a single task is sufficient.
 */
const COMPLEX_OBJECTIVE_WORD_THRESHOLD = 15;

/**
 * Determines whether an objective is complex enough for multi-step decomposition.
 * Complexity heuristics: word count, presence of conjunctions/lists, multiple
 * action verbs, or explicit multi-step indicators.
 *
 * @param objective - The objective text
 * @returns True if the objective warrants multiple tasks
 */
export function isComplexObjective(objective: string): boolean {
  const words = objective.split(/\s+/).filter(Boolean);
  if (words.length >= COMPLEX_OBJECTIVE_WORD_THRESHOLD) return true;

  // Chinese: character count heuristic (Chinese text has fewer spaces)
  const cjkChars = objective.match(/[\u4e00-\u9fff]/g);
  if (cjkChars && cjkChars.length >= 20) return true;

  const lower = objective.toLowerCase();
  // Multiple action verbs suggest multi-step work (English)
  const actionVerbs = lower.match(/\b(build|create|implement|add|fix|deploy|test|review|design|write|migrate|refactor|setup|configure|integrate)\b/g);
  if (actionVerbs && actionVerbs.length >= 2) return true;

  // Chinese action verbs
  const cnActionVerbs = objective.match(/创建|实现|添加|修复|部署|测试|审查|设计|编写|迁移|重构|配置|集成|评估|分析|检查|搭建|开发/g);
  if (cnActionVerbs && cnActionVerbs.length >= 2) return true;

  // Conjunctions or list indicators (English)
  if (/\b(and then|then|also|plus|as well as|followed by|after that)\b/.test(lower)) return true;
  if (/[;,]\s*(and\s+)?(then\s+)?/.test(objective) && words.length > 8) return true;

  // Chinese list/compound indicators: "包括...方面", enumeration with 、or ，
  if (/包括|以及|同时|另外|还有|并且|然后/.test(objective)) return true;
  // Chinese comma-separated list (3+ items with 、)
  const cnListItems = objective.split(/[、，]/).filter((s) => s.trim().length > 1);
  if (cnListItems.length >= 3) return true;

  return false;
}

/**
 * Decomposes a mission objective into actionable tasks using keyword matching.
 *
 * P0-1 fix: Uses intelligent decomposition instead of always producing 3 tasks.
 * - Simple/direct objectives → 1 task
 * - Complex/multi-step objectives → 2-3 tasks
 *
 * Recognises three broad categories:
 * - **Build** (create/implement/build/add/feature) → single task or design+implement+test
 * - **Fix** (fix/debug/resolve/repair/patch) → single task or investigate+fix+verify
 * - **Default** (anything else) → single task or plan+execute+review
 *
 * @param objective - The mission objective text
 * @returns Array of PlannedTask objects (1-3 items)
 */
export function planTasksFromObjective(objective: string): PlannedTask[] {
  const lower = objective.toLowerCase();
  const complex = isComplexObjective(objective);

  // Category: Build / Feature work (English + Chinese)
  if (/\b(build|create|implement|add|feature|develop|write|ship)\b/.test(lower) || /创建|实现|添加|开发|编写|搭建|新增/.test(objective)) {
    if (!complex) {
      return [{
        title: truncate(objective, 80),
        description: `Implement: ${objective}. Follow project conventions, write tests, ensure build passes.`,
        acceptanceCriteria: [
          'Functionality implemented and working',
          'Tests written and passing',
          'Build passes clean',
        ],
        priority: 'high',
      }];
    }
    return [
      {
        title: `Design approach for: ${truncate(objective, 60)}`,
        description: `Analyse requirements and design the technical approach for: ${objective}. Identify key components, interfaces, and dependencies.`,
        acceptanceCriteria: [
          'Technical approach documented',
          'Key components and interfaces identified',
          'Dependencies and risks listed',
        ],
        priority: 'high',
      },
      {
        title: `Implement: ${truncate(objective, 60)}`,
        description: `Implement the core functionality described in: ${objective}. Follow the design approach from the previous task.`,
        acceptanceCriteria: [
          'Core functionality implemented',
          'Code follows project conventions',
          'TypeScript compiles without errors',
        ],
        priority: 'high',
      },
      {
        title: `Test and verify: ${truncate(objective, 60)}`,
        description: `Write unit tests for the implementation of: ${objective}. Ensure minimum 80% coverage for new code.`,
        acceptanceCriteria: [
          'Unit tests written and passing',
          'Edge cases covered',
          'Build passes clean',
        ],
        priority: 'medium',
      },
    ];
  }

  // Category: Bug fix / Debugging (English + Chinese)
  if (/\b(fix|debug|resolve|repair|patch|broken|bug|error|crash)\b/.test(lower) || /修复|修|调试|解决|修补|bug|报错|崩溃/.test(objective)) {
    if (!complex) {
      return [{
        title: truncate(objective, 80),
        description: `Investigate and fix: ${objective}. Identify root cause, apply fix, verify with tests.`,
        acceptanceCriteria: [
          'Root cause identified and fixed',
          'Tests pass, no regressions',
          'Build passes clean',
        ],
        priority: 'high',
      }];
    }
    return [
      {
        title: `Investigate: ${truncate(objective, 60)}`,
        phase: 'plan',
        description: `Investigate the root cause of: ${objective}. Reproduce the issue and identify the failing code path.`,
        acceptanceCriteria: [
          'Root cause identified',
          'Issue reproduced reliably',
          'Affected code paths documented',
        ],
        priority: 'high',
      },
      {
        title: `Fix: ${truncate(objective, 60)}`,
        phase: 'execute',
        description: `Apply a fix for: ${objective}. Ensure the fix addresses the root cause, not just the symptoms.`,
        acceptanceCriteria: [
          'Fix applied and tested locally',
          'Root cause addressed',
          'No regressions introduced',
        ],
        priority: 'high',
      },
      {
        title: `Verify fix: ${truncate(objective, 60)}`,
        phase: 'review',
        description: `Verify the fix for: ${objective}. Run full test suite and confirm the issue no longer reproduces.`,
        acceptanceCriteria: [
          'All existing tests pass',
          'Regression test added',
          'Issue confirmed resolved',
        ],
        priority: 'medium',
      },
    ];
  }

  // Default category
  if (!complex) {
    return [{
      title: truncate(objective, 80),
      description: `Execute: ${objective}. Complete the work and verify results.`,
      acceptanceCriteria: [
        'Objective completed',
        'Deliverables produced',
        'Build passes',
      ],
      priority: 'high',
    }];
  }

  // Generic Plan → Execute → Review chain. Strict sequential dependency
  // is encoded via `dependsOnTitles` so the fan-out subscriber writes
  // `WorkItem.dependsOn` correctly: Execute waits for Plan, Review waits
  // for Execute. Without these, all three queue concurrently and a
  // worker can claim Review before Execute completes — observed in the
  // 2026-05-08 dogfood (Sam claimed Review with empty output while Plan
  // and Execute were still blocked).
  const planTitle = `Plan: ${truncate(objective, 60)}`;
  const executeTitle = `Execute: ${truncate(objective, 60)}`;
  const reviewTitle = `Review: ${truncate(objective, 60)}`;
  return [
    {
      title: planTitle,
      phase: 'plan',
      description: `Create an execution plan for: ${objective}. Break down the work into concrete steps.`,
      acceptanceCriteria: [
        'Execution plan created',
        'Steps are concrete and actionable',
        'Dependencies identified',
      ],
      priority: 'high',
    },
    {
      title: executeTitle,
      phase: 'execute',
      description: `Execute the plan for: ${objective}. Complete all steps identified in the planning phase.`,
      acceptanceCriteria: [
        'All planned steps completed',
        'Deliverables produced',
        'Build passes',
      ],
      priority: 'high',
      dependsOnTitles: [planTitle],
    },
    {
      title: reviewTitle,
      phase: 'review',
      description: `Review the completed work for: ${objective}. Verify quality, completeness, and alignment with the original objective.`,
      acceptanceCriteria: [
        'Work reviewed for quality',
        'Objective fully addressed',
        'Documentation updated if needed',
      ],
      priority: 'low',
      dependsOnTitles: [executeTitle],
    },
  ];
}

/**
 * Truncates a string to a maximum length, appending ellipsis if needed.
 *
 * @param str - The string to truncate
 * @param maxLen - Maximum length
 * @returns Truncated string
 */
function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen - 3) + '...';
}

/**
 * Intent category labels for title prefixes.
 */
const INTENT_TITLE_PREFIXES: Partial<Record<IntentCategory, string>> = {
  debugging: 'Fix',
  deployment: 'Deploy',
  review: 'Review',
  planning: 'Plan',
  research: 'Research',
  code_change: 'Implement',
  communication: 'Message',
};

/**
 * A message as a title reads it: a link is its site's name (a long address
 * is never cut in the middle, and Slack's `<url|label>` reads as the label),
 * and a first line of a few words takes the next line with it ("这个呢" then
 * a link says nothing alone).
 *
 * @param content - The owner's message
 * @returns The words a title is made of
 */
export function titleWords(content: string): string {
  const host = (url: string): string => {
    try {
      return new URL(url.replace(/&amp;/g, '&')).hostname.replace(/^www\./, '') || url;
    } catch {
      return url;
    }
  };
  const linked = content
    .replace(/<(https?:\/\/[^>|\s]+)(?:\|([^>]*))?>/g, (_m, url: string, label?: string) => (label && !/^https?:\/\//.test(label) ? label : host(url)))
    .replace(/https?:\/\/[^\s<>]+/g, (url) => host(url));
  const lines = linked.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1 && lines[0].length <= 12) return [`${lines[0]} ${lines[1]}`, ...lines.slice(2)].join('\n');
  return lines.join('\n');
}

/**
 * Generates a summarized title for a Request instead of copying raw content.
 *
 * For short messages (under 60 chars), uses the content directly with an
 * intent prefix. For longer messages, extracts the first sentence or clause
 * and prepends the intent prefix.
 *
 * @param content - The trimmed user message
 * @param intentCategory - The classified intent category
 * @returns A concise, informative title (max 80 chars)
 */
export function generateRequestTitle(raw: string, intentCategory: IntentCategory): string {
  const prefix = INTENT_TITLE_PREFIXES[intentCategory];
  const content = titleWords(raw);

  // For short messages (under 60 chars), always add a prefix.
  // If no category-specific prefix, use a generic "Request" prefix
  // to ensure title ≠ description.
  if (content.length <= 60) {
    const label = prefix || 'Request';
    return truncate(`[${label}] ${content}`, 80);
  }

  // For longer messages, extract the first sentence or clause
  // and split on Chinese sentence-ending punctuation as well.
  // A dot ends a sentence only before a space or the end: "for1.ai", "v1.2" and "report.pdf" are one word.
  const firstSentence = content.match(/^(?:[^.!?\n。！？]|[.!?](?=[^\s.!?]))+[.!?。！？]?/)?.[0] || content;
  const core = firstSentence.trim();

  const label = prefix || 'Request';
  return truncate(`[${label}] ${core}`, 80);
}
