import { brandText } from '../../../../config/brand.js';
import { memberAgentId, resolveMemberSessionName } from '../../utils/member-session-name.utils.js';
import { isPersonId } from '../../services/people/people-directory.service.js';
import { canMemberDelegate, getTeamLeadIds, isLeadRole, type SetTeamLeadMode } from '../../utils/team.utils.js';
import { applyTeamLead } from '../../services/team-lead-required/team-lead.apply.js';
import { Request, Response } from 'express';
import type { ApiContext } from '../types.js';
import type {
  CreateTeamRequestBody,
  StartTeamRequestBody,
  AddTeamMemberRequestBody,
  UpdateTeamMemberRequestBody,
  GetTeamMemberSessionQuery,
  ReportMemberReadyRequestBody,
  RegisterMemberStatusRequestBody,
  GenerateMemberContextQuery,
  UpdateTeamMemberRuntimeRequestBody,
  UpdateTeamRequestBody,
  TeamMemberUpdate,
  MutableTeamMember,
  MutableTeam,
} from '../request-types.js';
import { v4 as uuidv4 } from 'uuid';
import { Team, TeamMember, ApiResponse, ScheduledMessage } from '../../types/index.js';
import {
  ORCHESTRATOR_SESSION_NAME,
  ORCHESTRATOR_ROLE,
  RUNTIME_TYPES,
  NON_RECOVERABLE_ERROR_PATTERNS,
  CLAUDE_STARTUP_CONSTANTS,
  RUNTIME_STARTUP_CONSTANTS,
} from '../../constants.js';
import type { RuntimeType } from '../../constants.js';
import { CREWLY_CONSTANTS, AGENT_TIMEOUTS, AGENT_WAKE_ERROR_CODES, TEAM_LEAD_CONSTANTS, TEAM_PAUSE_CONSTANTS, STALLED_AGENT_RECOVERY_CONSTANTS, TEMP_MEMBER_CONSTANTS, ORCHESTRATOR_WINDOW_NAME } from '../../constants.js';
import { parseTempHeadcount } from '../../services/temp-members/temp-member.service.js';
import { updateAgentHeartbeat } from '../../services/agent/agent-heartbeat.service.js';
import { getSessionBackendSync, getSessionStatePersistence } from '../../services/session/index.js';
import { removeCrewlyAgentFile } from '../../services/session/session-binding.js';
import { getSettingsService } from '../../services/settings/settings.service.js';
import { AppsRegistryService } from '../../services/apps/apps-registry.service.js';
import { appsPublishedBy, composeTeamAppsNotice, type TeamPublishedApp } from '../../services/apps/team-published-apps.js';
import { getCrewlyHomePath } from '../../services/core/crewly-home.utils.js';
import { cleanUpAgentFiles } from '../../services/agent/agent-definition-files.js';
import { getTerminalGateway } from '../../websocket/terminal.gateway.js';
import { ActivityMonitorService } from '../../services/monitoring/activity-monitor.service.js';
import { MemoryService } from '../../services/memory/memory.service.js';
import { ProjectMemoryService } from '../../services/memory/project-memory.service.js';
import { seedDeclaredCapabilities } from '../../services/memory/task-history-seeder.js';
import {
  validateAgentRole,
  InvalidAgentRoleError,
} from '../../services/agent/agent-registration.service.js';
import { SubAgentMessageQueue } from '../../services/messaging/sub-agent-message-queue.service.js';
import { SUB_AGENT_QUEUE_CONSTANTS } from '../../constants.js';
import { RESOURCE_MODE_CONSTANTS } from '../../services/agent/resource-mode.service.js';
import type { EventBusService } from '../../services/event-bus/event-bus.service.js';
import { getCriticalEventTypes } from '../../types/event-bus.types.js';
import { LoggerService } from '../../services/core/logger.service.js';
import { getChatV2Service } from '../../services/chat-v2/chat-v2.singleton.js';
import { OAuthReloginMonitorService } from '../../services/agent/oauth-relogin-monitor.service.js';
import { normalizeMemberSkills } from '../../services/ai/prompt-builder.service.js';
import { isSafeModelId, isSafeReasoningEffort } from '../../utils/runtime-model-flags.utils.js';
import { isModelTier } from '../../utils/model-tier.utils.js';
import {
  evaluateColdLaunch,
  isDormantTeam,
  isHarnessParkedResume,
  isPreAuthorizedSchedule,
  COMMITMENT_APPROVAL_LOOKBACK_MS,
} from '../../services/orchestrator/commitment-approval-guard.js';
import { isOwnerDashboardRequest, readAgentSessionHeader } from '../../utils/agent-caller.utils.js';
import { getCallerIdentity, isOwnerCaller, rejectNonOwner, sendOwnerAuthRequired } from '../../middleware/caller-identity.middleware.js';
import { isPermissionLevel, type AgentPermissionLevel } from '../../services/agent/permission-level.js';
import { effectiveRuntimeType } from '../../services/runtime-fallback/effective-runtime.js';
import { getRuntimeFallbackService } from '../../services/runtime-fallback/runtime-fallback.service.js';
import { usageLimitedView } from '../../services/runtime-fallback/usage-limit-state.js';
import { clearOwnerStopped, isRestartAfterAgentStop, markOwnerStopped, type StopSource } from '../../services/agent/owner-stopped.registry.js';
import { isTeamPausedNow, pausedRefusalMessage } from '../../services/team/team-pause.registry.js';
import { reportOwnerThreadBlocking } from '../../services/messaging/owner-thread-sentinel.service.js';
import { actorFromRequest, recordActivity, summarizeChange } from '../../services/activity/activity-log.service.js';

const logger = LoggerService.getInstance().createComponentLogger('TeamController');

/**
 * Module-level EventBusService instance, injected at startup.
 * Used to auto-subscribe the orchestrator to agent lifecycle events.
 */
let eventBusService: EventBusService | null = null;

/**
 * Result type for the wake-gate check used by {@link startTeamMember}.
 */
interface WakeGateResult {
  allowed: boolean;
  /** Human-readable reason. Surfaced in the 400 response when allowed=false. */
  reason: string;
}

/**
 * WorkItem statuses in which the target agent holds the work: a STOPPED agent
 * holding one is exactly who must be started (2026-10-07: Nova held ticket
 * CE-206 as `running` after her start failed, and nothing restarted her).
 */
const WAKE_GATE_HELD_STATUSES: ReadonlySet<string> = new Set(['running', 'accepted', 'proposed']);

/**
 * Whether a WorkItem justifies starting `sessionName`: queued/blocked work
 * (any target for an explicit id, see rule 1), or work this member holds.
 *
 * @param w - WorkItem
 * @param sessionName - Member session
 * @param explicit - The caller named this WorkItem
 * @returns True when it satisfies the gate
 */
function isWakeEvidence(w: { status: string; target?: string | null }, sessionName: string, explicit: boolean): boolean {
  if (w.status === 'queued' || w.status === 'blocked') return explicit || w.target === sessionName;
  return WAKE_GATE_HELD_STATUSES.has(w.status) && w.target === sessionName;
}

/**
 * Wake-gate predicate for the `POST /api/teams/:teamId/members/:memberId/start`
 * endpoint.
 *
 * **Rule.** A member may only be woken when at least one of the following is
 * true:
 *
 * 1. **Caller-provided WI** — the request body carries a `workItemId` that
 *    references an existing WorkItem in queued or blocked status. This is
 *    the path the reconciler hybrid-wake takes: it has already scored
 *    agents and decided which WI routes to this caller. The gate trusts
 *    that decision and does NOT re-validate target match.
 *
 * 2. **Explicit-target pool scan** — at least one queued/blocked WorkItem
 *    in the pool sets `target === sessionName` explicitly. This is the
 *    path the `delegate-task` skill takes: it creates a WI with
 *    `target=worker` first, then calls start.
 *
 * Otherwise the gate denies and the controller returns
 * `400 wake_gate_no_pool_work`.
 *
 * **Why path 2 does NOT accept orphan/unassigned WIs.** 2026-05-09 dogfood:
 * orc invoked a skill that called start-team-member for Sam (a team-leader).
 * Pool had a Plan WI with target=null. The original gate (PR #518) accepted
 * it. But the Plan WI was meant for a developer (Leo by score), not Sam.
 * Sam came up idle with no work — exactly the bug the gate was supposed to
 * prevent. Orphan-routing is reconciler's job (path 1 with workItemId);
 * direct callers must set target explicitly.
 *
 * **Why this gate exists.** 2026-05-08 dogfood: orc's claude conversation
 * history persisted threads from earlier sessions ("I owe Sam a sign-off
 * on kit-fold"). After we purged pool/requests/cron, orc continued from
 * history and invoked an orchestrator skill that calls `startTeamMember`
 * to wake Sam — even though pool had ZERO work for Sam. Sam came up with
 * an empty active-work briefing and produced no real output.
 *
 * The long-line outcome rule is: **agent wake-up MUST be gated by the
 * pool, never by recalled intent.** Prompt-only fixes (PR #515) proved
 * insufficient — claude conversation history wins over prompt additions.
 * This is the structural enforcement that prompts cannot deliver.
 *
 * **Pool empty case.** If the TaskPoolService is unavailable (e.g.
 * not yet initialised at boot), the gate logs a warning and allows the
 * call through. We prefer fail-open during init over false-blocking a
 * legit start before the pool is loaded; the bug we're protecting
 * against (orc-from-history wake) does not happen during boot.
 *
 * @param sessionName - The member's session name (e.g. 'crewly-product-leo-…').
 * @param body - The request body. We honour an optional `workItemId` field.
 * @returns Decision and human-readable reason.
 */
async function checkWakeGate(
  sessionName: string | undefined,
  body: unknown,
): Promise<WakeGateResult> {
  if (!sessionName) {
    return { allowed: true, reason: 'sessionName not yet assigned — gate skipped' };
  }

  let TaskPoolServiceCls: { getInstance: () => { getAllItems: () => Promise<Array<{ id: string; status: string; target?: string | null }>> } };
  try {
    TaskPoolServiceCls = (await import('../../services/task-pool/task-pool.service.js')).TaskPoolService;
  } catch (err) {
    logger.warn('Wake gate: TaskPoolService unavailable — fail-open', {
      sessionName,
      error: err instanceof Error ? err.message : String(err),
    });
    return { allowed: true, reason: 'TaskPoolService unavailable — gate skipped' };
  }

  let items: Array<{ id: string; status: string; target?: string | null }>;
  try {
    items = await TaskPoolServiceCls.getInstance().getAllItems();
  } catch (err) {
    logger.warn('Wake gate: getAllItems failed — fail-open', {
      sessionName,
      error: err instanceof Error ? err.message : String(err),
    });
    return { allowed: true, reason: 'pool query failed — gate skipped' };
  }

  // (1) Caller-provided WI takes precedence over the pool scan.
  const bodyObj = body as Record<string, unknown> | null | undefined;
  const explicitWorkItemId = typeof bodyObj?.workItemId === 'string' ? bodyObj.workItemId : null;
  if (explicitWorkItemId) {
    const referenced = items.find((w) => w.id === explicitWorkItemId);
    if (referenced && isWakeEvidence(referenced, sessionName, true)) {
      return {
        allowed: true,
        reason: `caller provided workItemId=${explicitWorkItemId} (status=${referenced.status})`,
      };
    }
    // Caller passed a workItemId but it doesn't satisfy the gate. We do
    // NOT immediately deny — we still let rule (2) try; the workItemId
    // hint may have been stale, but the pool may still contain other
    // valid work for this member.
  }

  // (2) Pool scan — require a queued/blocked WI EXPLICITLY targeting
  // this member's sessionName.
  //
  // 2026-05-09: Tightened from the original PR #518 shape, which also
  // accepted unassigned/orphan WIs (target null/undefined). That was
  // too permissive: a single orphan WI in the pool gave any caller
  // permission to wake any agent, regardless of whether the orphan
  // would actually route to that agent via AutoClaim. The dogfood
  // symptom: a Plan WI with target=null was in the pool; orc invoked
  // a skill that called start-team-member for Sam (a team-leader);
  // the gate saw the orphan and allowed Sam to spawn — but the orphan
  // was meant for a developer (Leo by score) and Sam came up idle
  // with no work, exactly the bug the gate was supposed to prevent.
  //
  // The orphan-routing case (legit) goes through path (1) instead:
  // the reconciler hybrid-wake passes `workItemId` in the body,
  // because it has already scored agents and decided this orphan
  // routes to this caller. Workers spawned via the delegate-task
  // skill flow take path (2) because that flow creates the WI with
  // `target=worker` BEFORE calling start.
  // Work this member holds (running / accepted / proposed) counts too: a
  // stopped holder must be restarted to finish it.
  const eligible = items.filter((w) => isWakeEvidence(w, sessionName, false));

  if (eligible.length > 0) {
    return {
      allowed: true,
      reason: `pool has ${eligible.length} WI(s) explicitly targeting ${sessionName}`,
    };
  }

  return {
    allowed: false,
    reason:
      `Cannot wake '${sessionName}': pool has no queued/blocked WorkItem ` +
      `(and no work it holds) with target=${sessionName} and no caller-provided workItemId. Pool is ` +
      `the source of truth for what is in flight; either create a WorkItem ` +
      `with target set explicitly to this member, or pass workItemId in the ` +
      `request body to indicate which orphan WI you intend this wake to fulfil.`,
  };
}

/**
 * Determines whether a wake is pre-authorized by a real owner-configured
 * schedule (cron or trigger), and therefore exempt from the commitment gate.
 *
 * A cron/trigger the owner set up IS the approval to run on that cadence —
 * blocking it would break scheduled autonomy (e.g. a 3am cron with the owner
 * asleep). SECURITY: the WorkItem's self-declared origin is NOT trusted; the
 * claimed cron-task / trigger id must resolve in the real scheduler registry
 * (which the orchestrator cannot fabricate), else the wake falls through to the
 * gate. Fail-SAFE: any lookup error returns false (apply the gate), unlike the
 * chat read which fails open.
 *
 * @param workItemId - The `workItemId` from the start request body, if any.
 * @returns True when the wake should bypass the commitment-approval gate.
 */
async function isScheduledWakePreAuthorized(workItemId: string | null): Promise<boolean> {
  if (!workItemId) return false;
  try {
    const { TaskPoolService } = await import('../../services/task-pool/task-pool.service.js');
    const wi = await TaskPoolService.getInstance().findWorkItem(workItemId);
    if (!wi) return false;
    // Pre-import both scheduler registries so the lookups can run.
    const { CronTaskService } = await import('../../services/workflow/cron-task.service.js');
    const { TriggerEngine } = await import('../../services/v3/trigger-engine.service.js');
    return await isPreAuthorizedSchedule(wi, {
      cronTaskExists: async (id: string) => (await CronTaskService.getInstance().get(id)) != null,
      triggerExists: (id: string) => TriggerEngine.getInstance().get(id) != null,
    });
  } catch (err) {
    logger.warn('Commitment gate: schedule-exemption check failed — not exempting', {
      workItemId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Set the EventBusService instance for auto-subscribing the orchestrator.
 * Called during server initialization in index.ts.
 *
 * @param service - The EventBusService instance
 */
export function setTeamControllerEventBusService(service: EventBusService): void {
  eventBusService = service;
}

// Session handoff: pushRecentSlackHistory has been replaced by
// SessionHandoffService.pushSessionSummary() which covers all channels
// (Slack, GChat, Chat UI) and sends a structured summary instead of raw lines.

/**
 * Get the default runtime type from user settings, falling back to CLAUDE_CODE.
 *
 * @returns The default runtime type configured in settings
 */
async function getDefaultRuntime(): Promise<TeamMember['runtimeType']> {
  try {
    const settings = await getSettingsService().getSettings();
    return settings.general.defaultRuntime || RUNTIME_TYPES.CLAUDE_CODE;
  } catch {
    return RUNTIME_TYPES.CLAUDE_CODE;
  }
}

/**
 * Check if the auditor is enabled in settings.
 * Used to conditionally include the auditor member in the orchestrator team.
 *
 * @returns True if the auditor is enabled
 */
async function isAuditorEnabled(): Promise<boolean> {
  try {
    const settings = await getSettingsService().getSettings();
    return settings.general.enableAuditor ?? false;
  } catch {
    return false;
  }
}

/**
 * Result of a team member start/stop operation
 */
interface TeamMemberOperationResult {
  success: boolean;
  memberName: string;
  memberId: string;
  sessionName: string | null;
  status: string;
  error?: string;
  /** RUNTIME_STARTUP_BLOCKED when the start needs the user (e.g. a missing credential), not a server fault. */
  errorCode?: string;
}

/**
 * Session creation result from agent registration service
 */
interface SessionCreationResult {
  success: boolean;
  sessionName?: string;
  error?: string;
  /** RUNTIME_STARTUP_BLOCKED when retrying cannot help. */
  errorCode?: string;
}

/**
 * Current task information for team activity status
 */
interface CurrentTaskInfo {
  id: string;
  taskName: string;
  taskFilePath: string;
  assignedAt: string;
  status: string;
}

/**
 * Member activity status for team activity endpoint
 */
interface MemberActivityStatus {
  teamId: string;
  teamName: string;
  memberId: string;
  memberName: string;
  role: string;
  sessionName: string;
  agentStatus: string;
  workingStatus: string;
  lastActivityCheck: string;
  activityDetected: boolean;
  currentTask: CurrentTaskInfo | null;
  error?: string;
}

/**
 * Orchestrator status shape from storage service
 */
/**
 * Copy the per-agent model fields out of a create/update payload, dropping
 * empty strings so a cleared field is absent rather than `''`.
 *
 * @param input - Member payload
 * @returns `{ modelId?, reasoningEffort? }` with only the set fields
 */
/**
 * Validate the per-agent model fields of a payload: the values end up on a
 * shell command line, so only the character set real model ids use is
 * accepted (`provider/model`, dots, dashes, colons).
 *
 * @param input - Member payload
 * @returns An error message, or null when valid / absent
 */
function validateModelFields(input: { modelId?: unknown; reasoningEffort?: unknown }): string | null {
  if (input.modelId !== undefined && input.modelId !== '' && !isSafeModelId(input.modelId as string)) {
    return 'Invalid modelId: use the model name as the runtime expects it (letters, digits, . _ : / -)';
  }
  if (input.reasoningEffort !== undefined && input.reasoningEffort !== '' && !isSafeReasoningEffort(input.reasoningEffort as string)) {
    return 'Invalid reasoningEffort: use a level such as low, medium, high (Claude Code also xhigh, max)';
  }
  return null;
}

function pickModelFields(input: { modelId?: string; reasoningEffort?: string }): Pick<TeamMember, 'modelId' | 'reasoningEffort'> {
  return {
    ...(input.modelId ? { modelId: input.modelId } : {}),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
  };
}

interface OrchestratorStatusInfo {
  agentStatus?: string;
  workingStatus?: string;
  runtimeType?: string;
  /** Optional per-agent model (see `TeamMember.modelId`) */
  modelId?: string;
  /** Optional per-agent reasoning effort (see `TeamMember.reasoningEffort`) */
  reasoningEffort?: string;
  /** ISO timestamp of the orchestrator's last successful registration */
  readyAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Computes the lastActivity timestamp for a team.
 *
 * Takes the maximum of the team's own updatedAt and all members' updatedAt
 * timestamps. This represents the most recent agent status change or
 * team configuration update.
 *
 * @param team - The team object with members
 * @returns ISO timestamp of the most recent activity
 */
function computeTeamLastActivity(team: Team): string {
  let latest = team.updatedAt;

  for (const member of team.members) {
    if (member.updatedAt && member.updatedAt > latest) {
      latest = member.updatedAt;
    }
  }

  return latest;
}

/**
 * Augments a team object with the lastActivity field.
 *
 * @param team - The team to augment
 * @returns Team with lastActivity field added
 */
function withLastActivity(team: Team): Team & { lastActivity: string } {
  return {
    ...team,
    lastActivity: computeTeamLastActivity(team),
  };
}

/**
 * Build the virtual orchestrator Team object.
 *
 * The orchestrator is not stored in teams.json but surfaced as a virtual team
 * in the API. This helper eliminates the 3x duplication of the construction.
 *
 * @param actualAgentStatus - Resolved agent status (from session existence check)
 * @param orchestratorStatus - Persisted orchestrator status from storage
 * @param overrides - Optional field overrides (e.g. projectIds for updates)
 * @returns A Team object representing the orchestrator
 */
function buildOrchestratorTeam(
  actualAgentStatus: string,
  orchestratorStatus: OrchestratorStatusInfo | null,
  overrides?: Partial<Team>,
  inProcessRuntimeStatus?: Record<string, boolean>,
  options?: { auditorEnabled?: boolean }
): Team {
  const now = new Date().toISOString();

  // Resolve Assistant status: check in-process runtime active state
  const assistantInProcessActive = inProcessRuntimeStatus?.['crewly-orc-assistant'] ?? false;
  const assistantStatus = assistantInProcessActive
    ? CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE as TeamMember['agentStatus']
    : CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE as TeamMember['agentStatus'];

  const members: TeamMember[] = [
    {
      id: 'orchestrator-member',
      name: ORCHESTRATOR_WINDOW_NAME,
      sessionName: CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME,
      role: 'orchestrator',
      systemPrompt: brandText('You are the Crewly Orchestrator responsible for coordinating teams and managing project workflows.'),
      agentStatus: actualAgentStatus as TeamMember['agentStatus'],
      workingStatus: (orchestratorStatus?.workingStatus || CREWLY_CONSTANTS.WORKING_STATUSES.IDLE) as TeamMember['workingStatus'],
      runtimeType: (orchestratorStatus?.runtimeType || 'claude-code') as TeamMember['runtimeType'],
      // Surface configured modelId so the in-process Crewly Agent runtime can use it.
      // Only set when present — undefined preserves "use DEFAULT_MODEL" semantics.
      ...(orchestratorStatus?.modelId ? { modelId: orchestratorStatus.modelId } : {}),
      ...(orchestratorStatus?.reasoningEffort ? { reasoningEffort: orchestratorStatus.reasoningEffort } : {}),
      ...(orchestratorStatus?.readyAt ? { readyAt: orchestratorStatus.readyAt } : {}),
      createdAt: orchestratorStatus?.createdAt || now,
      updatedAt: orchestratorStatus?.updatedAt || now
    },
    {
      id: 'crewly-orc-assistant-member-001',
      name: 'Assistant',
      sessionName: 'crewly-orc-assistant',
      role: 'orchestrator',
      systemPrompt: brandText('Shadow orchestrator running in-process via Crewly Agent runtime (AI SDK)'),
      agentStatus: assistantStatus,
      workingStatus: CREWLY_CONSTANTS.WORKING_STATUSES.IDLE as TeamMember['workingStatus'],
      runtimeType: 'crewly-agent' as TeamMember['runtimeType'],
      createdAt: '2026-03-11T02:00:00.000Z',
      updatedAt: now
    },
  ];

  // Only include auditor member when auditor is enabled (default: include for backward compat)
  if (options?.auditorEnabled !== false) {
    const auditorInProcessActive = inProcessRuntimeStatus?.['crewly-auditor'] ?? false;
    const auditorStatus = auditorInProcessActive
      ? CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE as TeamMember['agentStatus']
      : CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE as TeamMember['agentStatus'];

    members.push({
      id: 'e5f6a7b8-9012-3cde-f456-auditor00001',
      name: 'Auditor',
      sessionName: 'crewly-auditor',
      role: 'auditor' as TeamMember['role'],
      systemPrompt: 'Autonomous quality observer — monitors all agents, detects problems, writes audit reports',
      agentStatus: auditorStatus,
      workingStatus: CREWLY_CONSTANTS.WORKING_STATUSES.IDLE as TeamMember['workingStatus'],
      runtimeType: 'claude-code' as TeamMember['runtimeType'],
      createdAt: '2026-03-11T02:10:00.000Z',
      updatedAt: now
    });
  }

  return {
    id: 'orchestrator',
    name: 'Orchestrator Team',
    description: 'System orchestrator for project management',
    members,
    projectIds: [],
    createdAt: orchestratorStatus?.createdAt || now,
    updatedAt: orchestratorStatus?.updatedAt || now,
    ...overrides,
  } as Team;
}

/**
 * Resolve the display agent status based on stored state and live session presence.
 *
 * When a PTY session is alive but the agent hasn't registered yet, we keep
 * the "started"/"starting" states instead of incorrectly elevating to "active".
 * Conversely, if the session has disappeared we immediately report "inactive"
 * regardless of the stored status to avoid stale UI.
 */
/**
 * Build a map of in-process runtime active states for orchestrator virtual members.
 *
 * @param agentRegistrationService - The agent registration service instance
 * @returns Record mapping session names to their active state
 */
function getInProcessRuntimeStatusMap(agentRegistrationService: { isInProcessRuntimeActive(sessionName: string): boolean }): Record<string, boolean> {
  const status: Record<string, boolean> = {};
  for (const sessionName of ['crewly-orc-assistant', 'crewly-auditor']) {
    status[sessionName] = agentRegistrationService.isInProcessRuntimeActive(sessionName);
  }
  return status;
}

function resolveAgentStatus(
  storedStatus: TeamMember['agentStatus'] | undefined,
  sessionExists: boolean,
  isInProcessActive = false
): TeamMember['agentStatus'] {
  // In-process runtimes have no PTY session, so sessionExists will be false.
  // When the runtime is active, trust the stored status or report as active.
  if (!sessionExists && isInProcessActive) {
    if (storedStatus && storedStatus !== CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE) {
      return storedStatus;
    }
    return CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE as TeamMember['agentStatus'];
  }

  if (!sessionExists) {
    return CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE as TeamMember['agentStatus'];
  }

  if (!storedStatus || storedStatus === CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE) {
    return CREWLY_CONSTANTS.AGENT_STATUSES.STARTED as TeamMember['agentStatus'];
  }

  return storedStatus;
}

/**
 * Activate (start) a single agent by its session name — the user-initiated
 * path used by chat "activate-on-send" (messaging an offline agent wakes it).
 *
 * Unlike the {@link startTeamMember} HTTP handler, this intentionally skips
 * the orchestrator wake-gate: a human directly messaging the agent IS the
 * authorization. Resolves the member's team + current project, then runs the
 * shared start core. Idempotent — returns success if already active.
 *
 * @param context - API context (storage / registration / tmux services).
 * @param sessionName - The agent session to activate.
 * @returns `{ success, error? }`.
 */
export async function activateAgentBySession(
  context: ApiContext,
  sessionName: string,
): Promise<{ success: boolean; error?: string; deferred?: boolean }> {
  try {
    const found = await context.storageService.findMemberBySessionName(sessionName);
    if (!found) {
      return { success: false, error: `No team member found for session '${sessionName}'` };
    }
    const { team, member } = found;
    let projectPath: string | undefined;
    if (team.projectIds[0]) {
      const projects = await context.storageService.getProjects();
      projectPath = projects.find((p) => p.id === team.projectIds[0])?.path;
    }
    const result = await _startTeamMemberCore(context, team, member, projectPath);
    // A start that failed for real (not deferred behind the agent cap — the
    // slot queue reports that — and not a team the owner paused) is said in
    // the owner thread that waits on the agent; Nova's start failed silently
    // on 2026-10-08.
    if (
      !result.success &&
      result.errorCode !== RESOURCE_MODE_CONSTANTS.START_DEFERRED_ERROR_CODE &&
      result.errorCode !== TEAM_PAUSE_CONSTANTS.ERROR_CODE
    ) {
      reportOwnerThreadBlocking(sessionName, { kind: 'start_failed', ...(result.error ? { detail: result.error } : {}) });
    }
    return {
      success: result.success,
      error: result.error,
      ...(result.errorCode === RESOURCE_MODE_CONSTANTS.START_DEFERRED_ERROR_CODE ? { deferred: true } : {}),
    };
  } catch (err) {
    reportOwnerThreadBlocking(sessionName, { kind: 'start_failed', detail: err instanceof Error ? err.message : String(err) });
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Core logic for starting a single team member
 * @param context - API context with services
 * @param team - The team containing the member
 * @param member - The team member to start
 * @param projectPath - Optional project path for the session
 * @returns Result of the start operation
 */
async function _startTeamMemberCore(
  context: ApiContext,
  team: Team,
  member: TeamMember,
  projectPath?: string,
  options: { ownerStart?: boolean; freshSession?: boolean } = {},
): Promise<TeamMemberOperationResult> {
  // A paused team's members are started only by the owner
  // (specs/2026-10-04-team-pause.md). Every automated start — the queued-
  // message wake, the owner-message watchdog, activate-on-send, a skill —
  // comes through here without `ownerStart` and is refused.
  if (!options.ownerStart && isTeamPausedNow(team)) {
    logger.info('Not starting a member of a paused team (only the owner can)', {
      teamId: team.id,
      team: team.name,
      member: member.name,
      sessionName: member.sessionName || undefined,
    });
    return {
      success: false,
      memberName: member.name,
      memberId: member.id,
      sessionName: member.sessionName || null,
      status: 'failed',
      error: `${team.name} is paused by the owner; only the owner can start its members.`,
      errorCode: TEAM_PAUSE_CONSTANTS.ERROR_CODE,
    };
  }
  try {
    // Guard against members with no role — without this, undefined flows into
    // session creation, gets stringified to "undefined" in CREWLY_ROLE, and
    // produces the silent "empty Claude prompt" failure. Surface the misconfig
    // immediately so the operator can fix the team config (Bug #1).
    try {
      validateAgentRole(member.role, `_startTeamMemberCore[team=${team.id} member=${member.id}]`);
    } catch (err) {
      const errMessage = err instanceof InvalidAgentRoleError ? err.message
        : err instanceof Error ? err.message
        : String(err);
      logger.error('Refusing to start team member with invalid role', {
        teamId: team.id,
        memberId: member.id,
        memberName: member.name,
        receivedRole: member.role,
        error: errMessage,
      });
      // Reset agentStatus so we don't leave the member stuck in 'starting'
      try {
        const resetTeams = await context.storageService.getTeams();
        const resetTeam = resetTeams.find(t => t.id === team.id);
        const resetMember = resetTeam?.members.find(m => m.id === member.id) as MutableTeamMember | undefined;
        if (resetTeam && resetMember && resetMember.agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.STARTING) {
          resetMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE;
          resetMember.dropoutReason = 'invalid_role';
          resetMember.updatedAt = new Date().toISOString();
          await context.storageService.saveTeam(resetTeam);
        }
      } catch (resetErr) {
        logger.warn('Failed to reset member status after role validation failure', {
          memberId: member.id,
          error: resetErr instanceof Error ? resetErr.message : String(resetErr),
        });
      }
      return {
        success: false,
        memberName: member.name,
        memberId: member.id,
        sessionName: null,
        status: 'failed',
        error: errMessage,
      };
    }

    // Check if member already has an active session
    if (member.sessionName) {
      const sessions = await context.tmuxService.listSessions();
      const hasActiveSession = sessions.some(s => s.sessionName === member.sessionName);
      if (hasActiveSession) {
        // Handle synchronization issue: session exists but status might be inactive
        if (member.agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE) {
          try {
            // Try to check if the agent in the session is responsive
            const captureResult = await Promise.race([
              context.tmuxService.capturePane(member.sessionName, 5),
              new Promise<string>((_, reject) =>
                setTimeout(() => reject(new Error('Agent check timeout')), 1000)
              )
            ]);

            // If we can capture output, the session is likely active
            if (captureResult && captureResult.length > 0) {
              // Load fresh team data to avoid race conditions
              const currentTeams = await context.storageService.getTeams();
              const currentTeam = currentTeams.find(t => t.id === team.id);
              const currentMember = currentTeam?.members.find(m => m.id === member.id) as MutableTeamMember | undefined;

              if (currentTeam && currentMember) {
                // Update status to active to sync with session state
                currentMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE;
                currentMember.workingStatus = currentMember.workingStatus || 'working';
                currentMember.updatedAt = new Date().toISOString();

                await context.storageService.saveTeam(currentTeam);
              }

              return {
                success: true,
                memberName: member.name,
                memberId: member.id,
                sessionName: member.sessionName,
                status: 'synchronized'
              };
            } else {
              // Session exists but appears zombie - kill it and proceed with new creation
              logger.warn('Cleaning up zombie session', { sessionName: member.sessionName });
              await context.tmuxService.killSession(member.sessionName).catch(() => {
                // Ignore errors if session doesn't exist
              });
              // Clear the session name and allow new session creation (but don't save yet)
              member.sessionName = '';
              (member as MutableTeamMember).updatedAt = new Date().toISOString();
            }
          } catch (error) {
            // If we can't check the session, assume it's zombie and clean it up
            logger.warn('Error checking session, treating as zombie', { sessionName: member.sessionName, error: error instanceof Error ? error.message : String(error) });
            await context.tmuxService.killSession(member.sessionName).catch(() => {
              // Ignore errors if session doesn't exist
            });
            // Clear the session name and allow new session creation (but don't save yet)
            member.sessionName = '';
            (member as MutableTeamMember).updatedAt = new Date().toISOString();
          }
        } else {
          // Session exists and agent status is active/activating/starting — skip this member
          // Restore the agentStatus to ACTIVE in storage (it may have been set to STARTING by the caller)
          const freshTeams = await context.storageService.getTeams();
          const freshTeam = freshTeams.find(t => t.id === team.id);
          const freshMember = freshTeam?.members.find(m => m.id === member.id) as MutableTeamMember | undefined;
          if (freshTeam && freshMember && freshMember.agentStatus !== CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE) {
            freshMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE;
            freshMember.updatedAt = new Date().toISOString();
            await context.storageService.saveTeam(freshTeam);
          }

          return {
            success: true,
            memberName: member.name,
            memberId: member.id,
            sessionName: member.sessionName,
            status: 'already_active',
          };
        }
      }
    }

    // Only prevent processing if member has BOTH active status AND an existing session
    // This allows newly 'activating' members (set by API endpoints) to proceed with session creation
    if (member.agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE && member.sessionName) {
      // Double-check that the session actually exists
      const sessions = await context.tmuxService.listSessions();
      const hasActiveSession = sessions.some(s => s.sessionName === member.sessionName);
      if (hasActiveSession) {
        return {
          success: false,
          memberName: member.name,
          memberId: member.id,
          sessionName: member.sessionName,
          status: member.agentStatus,
          error: `Team member is already active with session ${member.sessionName}`
        };
      } else {
        // Session doesn't exist, clear sessionName and allow new creation (but don't save yet)
        member.sessionName = '';
        (member as MutableTeamMember).updatedAt = new Date().toISOString();
      }
    }

    // The session is the member's permanent agent id — assigned once, never
    // re-derived from the (renamable) display names (owner, 2026-09-24).
    const sessionName = memberAgentId(team.name, { ...member, sessionName: '' });
    // Being started again: release any messages held by a deliberate stop.
    clearOwnerStopped(sessionName);

    // Load fresh team data before making any changes to avoid race conditions with MCP registration
    const currentTeams = await context.storageService.getTeams();
    const currentTeam = currentTeams.find(t => t.id === team.id);
    const currentMember = currentTeam?.members.find(m => m.id === member.id) as MutableTeamMember | undefined;

    if (!currentTeam || !currentMember) {
      return {
        success: false,
        memberName: member.name,
        memberId: member.id,
        sessionName: null,
        status: 'failed',
        error: 'Team or member not found during session creation'
      };
    }

    // The name is derived from the member's display name, so a rename changes
    // it. Retire the session under the previous binding before rebinding:
    // left alone it keeps running and stays persisted under a name no member
    // is bound to, and restarts relaunch it (2026-09-23: Dana ran as both
    // crewly-marketing-dana-45506487 and crewly-marketing-self-watch-scribe-45506487).
    // A start was asked for, so an earlier stop no longer holds: left in place,
    // a start that fails now would read as "still stopped" (CREW-2271).
    if (currentMember.dropoutReason === 'manual') delete currentMember.dropoutReason;

    const previousSessionName = currentMember.sessionName;
    if (previousSessionName && previousSessionName !== sessionName) {
      await retirePreviousMemberSession(context, previousSessionName, currentMember.role, projectPath);
    }

    // Set sessionName in team member BEFORE creating session to avoid race condition
    // Use fresh team data to preserve any concurrent agentStatus updates
    currentMember.sessionName = sessionName;
    if (!currentMember.agentId) currentMember.agentId = sessionName;
    currentMember.workingStatus = currentMember.workingStatus || CREWLY_CONSTANTS.WORKING_STATUSES.IDLE;
    currentMember.updatedAt = new Date().toISOString();

    await context.storageService.saveTeam(currentTeam);

    // Use the unified agent registration service for team member creation with retry logic
    // This helps handle race conditions in tmux session creation
    const MAX_CREATION_RETRIES = 3;
    let createResult: SessionCreationResult = { success: false };
    let lastError: string | undefined;

    for (let attempt = 1; attempt <= MAX_CREATION_RETRIES; attempt++) {
      createResult = await context.agentRegistrationService.createAgentSession({
        sessionName,
        role: currentMember.role,
        projectPath: projectPath,
        memberId: currentMember.id,
        teamId: team.id,
        runtimeType: (currentMember.runtimeType as RuntimeType) || undefined,
        // Only the owner's own Start counts as asked for. Every other start
        // (queued-message wake, reconciler, a skill) is left alone while the
        // member's last start was blocked on the user, instead of being run
        // into the same menu again.
        automatic: !options.ownerStart,
        ...(options.freshSession ? { freshSession: true } : {}),
      });

      if (createResult.success) {
        break;
      }

      lastError = createResult.error;

      // Waited for a slot behind the running-agent cap: retrying here only
      // waits again (CREW-304). It is deferred, not broken — the reconciler and
      // the stalled-agent recovery start it once a slot frees.
      if (createResult.errorCode === RESOURCE_MODE_CONSTANTS.START_DEFERRED_ERROR_CODE) {
        logger.info('Start deferred by the running-agent cap; it is retried when a slot frees', { sessionName });
        break;
      }

      // Don't retry non-recoverable errors (e.g. missing CLI binary, or a
      // start-up blocked on the user such as Claude Code as root / never set up)
      if (
        createResult.errorCode === CLAUDE_STARTUP_CONSTANTS.BLOCKED_ERROR_CODE ||
        (lastError && NON_RECOVERABLE_ERROR_PATTERNS.some(p => lastError!.includes(p)))
      ) {
        logger.error('Non-recoverable error detected, skipping retries', { sessionName, lastError });
        break;
      }

      // If this isn't the last attempt, wait before retrying with exponential backoff
      if (attempt < MAX_CREATION_RETRIES) {
        const retryDelay = 1000 * attempt; // 1s, 2s exponential backoff
        await new Promise(resolve => setTimeout(resolve, retryDelay));
      }
    }

    if (createResult.success) {
      // Initialize memory for this team member so remember/recall MCP tools work
      try {
        const memoryService = MemoryService.getInstance();
        await memoryService.initializeForSession(
          sessionName,
          currentMember.role,
          projectPath || process.cwd()
        );
      } catch (memError) {
        logger.warn('Failed to initialize memory', { sessionName, error: memError instanceof Error ? memError.message : String(memError) });
      }

      // #252: Start a watchdog timer to detect agents stuck in 'starting' state.
      // If agent hasn't registered (reached 'active' or 'started') within STARTING_WATCHDOG timeout,
      // reset to 'inactive' with a dropout reason so the orchestrator can take action.
      // NOTE (#288): Only STARTING agents are reset. STARTED means the agent process
      // launched and registered successfully — it should NOT be forcibly killed.
      setTimeout(async () => {
        try {
          const watchdogTeams = await context.storageService.getTeams();
          const watchdogTeam = watchdogTeams.find(t => t.id === team.id);
          const watchdogMember = watchdogTeam?.members.find(m => m.id === member.id) as MutableTeamMember | undefined;
          if (watchdogTeam && watchdogMember &&
              watchdogMember.agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.STARTING) {
            logger.warn('Agent stuck in starting state — watchdog triggering reset (#252)', {
              sessionName,
              memberId: member.id,
              agentStatus: watchdogMember.agentStatus,
              timeoutMs: AGENT_TIMEOUTS.STARTING_WATCHDOG,
            });
            watchdogMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE;
            watchdogMember.dropoutReason = 'startup_timeout';
            watchdogMember.updatedAt = new Date().toISOString();
            await context.storageService.saveTeam(watchdogTeam);
          }
        } catch (watchdogError) {
          logger.error('Starting watchdog error', {
            sessionName,
            error: watchdogError instanceof Error ? watchdogError.message : String(watchdogError),
          });
        }
      }, AGENT_TIMEOUTS.STARTING_WATCHDOG).unref();

      // CRITICAL: Load fresh data again after session creation to preserve MCP registration updates
      const finalTeams = await context.storageService.getTeams();
      const finalTeam = finalTeams.find(t => t.id === team.id);
      const finalMember = finalTeam?.members.find(m => m.id === member.id) as MutableTeamMember | undefined;

      if (finalTeam && finalMember) {
        // Only update sessionName if needed, preserve all other fields including agentStatus
        const needsSessionUpdate = finalMember.sessionName !== (createResult.sessionName || sessionName);

        // O2: a successful start clears the previous start failure.
        if (needsSessionUpdate || finalMember.lastStartError) {
          delete finalMember.lastStartError;
          finalMember.sessionName = createResult.sessionName || sessionName;
          finalMember.updatedAt = new Date().toISOString();

          await context.storageService.saveTeam(finalTeam);
        }

        return {
          success: true,
          memberName: finalMember.name,
          memberId: finalMember.id,
          sessionName: createResult.sessionName || sessionName,
          status: finalMember.agentStatus
        };
      } else {
        logger.error('Team or member not found after session creation', { teamId: team.id, memberId: member.id });
        return {
          success: false,
          memberName: member.name,
          memberId: member.id,
          sessionName: null,
          status: 'failed',
          error: 'Team or member not found after session creation'
        };
      }
    } else {
      // Load fresh data before updating failure status
      const failureTeams = await context.storageService.getTeams();
      const failureTeam = failureTeams.find(t => t.id === team.id);
      const failureMember = failureTeam?.members.find(m => m.id === member.id) as MutableTeamMember | undefined;

      const failureReason = lastError || createResult?.error || `Failed to create team member session after ${MAX_CREATION_RETRIES} attempts`;
      const deferred = createResult?.errorCode === RESOURCE_MODE_CONSTANTS.START_DEFERRED_ERROR_CODE;
      if (failureTeam && failureMember) {
        // Reset to inactive if session creation failed
        failureMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE;
        failureMember.updatedAt = new Date().toISOString();
        // A start deferred by the running-agent cap is not broken: it stays
        // stopped the way an idle stop leaves it (session name kept), so the
        // reconciler and the stalled-agent recovery still see it and start it
        // once a slot frees. Clearing the name hid it from both (Nova, 2026-10-07).
        if (!deferred) {
          failureMember.sessionName = '';
          // O2: keep the reason so the dashboard can show it after a refresh.
          failureMember.lastStartError = { reason: failureReason, at: failureMember.updatedAt };
        }
        await context.storageService.saveTeam(failureTeam);
      }

      if (deferred) {
        logger.info('Session start deferred by the running-agent cap', { memberName: member.name, sessionName });
      } else {
        logger.error('All session creation attempts failed', { retries: MAX_CREATION_RETRIES, memberName: member.name, lastError });
      }
      return {
        success: false,
        memberName: member.name,
        memberId: member.id,
        sessionName: null,
        status: deferred ? 'deferred' : 'failed',
        error: failureReason,
        errorCode: createResult?.errorCode,
      };
    }
  } catch (error) {
    // Load fresh data before updating error status
    const errorTeams = await context.storageService.getTeams();
    const errorTeam = errorTeams.find(t => t.id === team.id);
    const errorMember = errorTeam?.members.find(m => m.id === member.id) as MutableTeamMember | undefined;

    if (errorTeam && errorMember) {
      // Reset to inactive if session creation failed
      errorMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE;
      errorMember.sessionName = '';
      errorMember.updatedAt = new Date().toISOString();
      await context.storageService.saveTeam(errorTeam);
    }

    logger.error('Error starting team member', { error: error instanceof Error ? error.message : String(error) });
    return {
      success: false,
      memberName: member.name,
      memberId: member.id,
      sessionName: null,
      status: 'failed',
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Retire a member's session that is no longer its binding (the member was
 * renamed, so its derived session name changed).
 *
 * Kills the session if it is running, drops it from session-state
 * persistence (so neither startup auto-restore nor the Resume dialog offers
 * it), and removes the Claude Code agent file Crewly generated for it (so it
 * is no longer listed as a launchable agent). Never throws: a failed cleanup
 * is logged and must not block starting the member under its new name.
 *
 * @param context - API context
 * @param sessionName - The member's previous (now unbound) session name
 * @param role - Member role (for terminateAgentSession)
 * @param projectPath - Project the member ran in (where its agent file lives)
 */
async function retirePreviousMemberSession(
  context: ApiContext,
  sessionName: string,
  role: string,
  projectPath?: string,
): Promise<void> {
  logger.info('Member session name changed; retiring the previous session', { sessionName });
  try {
    const running = getSessionBackendSync()?.sessionExists(sessionName) ?? false;
    if (running) {
      const result = await context.agentRegistrationService.terminateAgentSession(sessionName, role);
      if (!result.success) {
        logger.warn('Could not stop the previous session', { sessionName, error: result.error });
      }
    }
  } catch (error) {
    logger.warn('Error stopping the previous session', {
      sessionName,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    getSessionStatePersistence().unregisterSession(sessionName);
  } catch (error) {
    logger.warn('Could not drop the previous session from persistence', {
      sessionName,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await removeCrewlyAgentFile(projectPath, sessionName);
}

/**
 * Who asked for a stop: an identified agent (its stop-agent skill), else the
 * owner. A stop by an agent is not reported to the owner as "you stopped it".
 *
 * @param req - The stop request
 * @returns The stop source
 */
function stopSourceOf(req: Pick<Request, 'headers'>): StopSource {
  return readAgentSessionHeader(req) ? 'agent' : 'owner';
}

/**
 * Core logic for stopping a single team member
 * @param context - API context with services
 * @param team - The team containing the member
 * @param member - The team member to stop
 * @param by - Who asked: the owner, or an agent (stop-agent skill)
 * @returns Result of the stop operation
 */
async function _stopTeamMemberCore(
  context: ApiContext,
  team: Team,
  member: TeamMember,
  by: StopSource = 'owner'
): Promise<TeamMemberOperationResult> {
  try {
    // Use the unified agent registration service for team member termination
    if (member.sessionName) {
      // A deliberate stop: messages queued for this agent are held, not used
      // to start it again (crewly#1014). Marked before terminating, because
      // the session going down is what triggers the queued-message wake-up.
      markOwnerStopped(member.sessionName, by);
      logger.info('Stopping team member', { sessionName: member.sessionName, stoppedBy: by });
      const stopResult = await context.agentRegistrationService.terminateAgentSession(
        member.sessionName,
        member.role
      );

      if (!stopResult.success) {
        clearOwnerStopped(member.sessionName);
        logger.error('Failed to terminate team member session', { error: stopResult.error });
        return {
          success: false,
          memberName: member.name,
          memberId: member.id,
          sessionName: member.sessionName,
          status: 'failed',
          error: stopResult.error || 'Failed to stop team member session'
        };
      }
    }

    // Update team member status
    const oldSessionName = member.sessionName;
    const mutableMember = member as MutableTeamMember;
    mutableMember.sessionName = '';
    mutableMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE;
    mutableMember.workingStatus = CREWLY_CONSTANTS.WORKING_STATUSES.IDLE;
    // #235: Record manual stop as dropout reason
    (mutableMember as any).dropoutReason = 'manual';
    // So a start error found later is known to be newer than this stop.
    delete mutableMember.lastStartError;
    mutableMember.updatedAt = new Date().toISOString();
    await context.storageService.saveTeam(team);

    return {
      success: true,
      memberName: member.name,
      memberId: member.id,
      sessionName: oldSessionName,
      status: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE
    };
  } catch (error) {
    logger.error('Error stopping team member', { error: error instanceof Error ? error.message : String(error) });
    return {
      success: false,
      memberName: member.name,
      memberId: member.id,
      sessionName: member.sessionName || null,
      status: 'failed',
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Stop one member the way stop-team does (owner-stopped mark, terminate,
 * status inactive). Used by the team pause (specs/2026-10-04-team-pause.md).
 *
 * @param context - API context
 * @param team - The member's team (saved with the member's new status)
 * @param member - Member to stop
 * @returns `{ success, error? }`
 */
export async function stopTeamMemberGracefully(
  context: ApiContext,
  team: Team,
  member: TeamMember,
): Promise<{ success: boolean; error?: string }> {
  const result = await _stopTeamMemberCore(context, team, member);
  return { success: result.success, ...(result.error ? { error: result.error } : {}) };
}

// Orchestrator reads agent status on-demand; no push subscriptions.

export async function createTeam(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { name, description, members, projectPath, currentProject, projectIds, hierarchical, templateId, madeForWorkflow, parentTeamId, mission, budget, qualityGate } = req.body as CreateTeamRequestBody;

    // `members: []` is allowed: an empty team that agents are then moved into
    // (move-team-member). The array itself is still required.
    if (!name || !Array.isArray(members)) {
      res.status(400).json({
        success: false,
        error: 'Missing required fields: name and members array'
      } as ApiResponse);
      return;
    }

    for (const member of members) {
      if (!member.name || !member.role || !member.systemPrompt) {
        res.status(400).json({
          success: false,
          error: 'All team members must have name, role, and systemPrompt'
        } as ApiResponse);
        return;
      }
      const modelError = validateModelFields(member);
      if (modelError) {
        res.status(400).json({ success: false, error: `${member.name}: ${modelError}` } as ApiResponse);
        return;
      }
    }

    // Validate hierarchical team requirements
    if (hierarchical) {
      const leaders = members.filter(m => isLeadRole(m.role) || m.canDelegate);
      if (leaders.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Hierarchical teams require at least one team-leader / tech-lead or member with canDelegate=true'
        } as ApiResponse);
        return;
      }
    }

    const existingTeams = await this.storageService.getTeams();
    if (existingTeams.find(t => t.name === name)) {
      res.status(409).json({
        success: false,
        error: `Team with name "${name}" already exists`
      } as ApiResponse);
      return;
    }

    // Validate parentTeamId references an existing team
    if (parentTeamId) {
      // Orchestrator is a system team and cannot be used as a parent
      if (parentTeamId === CREWLY_CONSTANTS.AGENT_IDS.ORCHESTRATOR_ID) {
        res.status(400).json({
          success: false,
          error: 'Cannot use Orchestrator Team as parent — it is a system team'
        } as ApiResponse);
        return;
      }

      const parentTeam = existingTeams.find(t => t.id === parentTeamId);
      if (!parentTeam) {
        res.status(400).json({
          success: false,
          error: `Parent team with id "${parentTeamId}" not found`
        } as ApiResponse);
        return;
      }
    }

    const teamId = uuidv4();
    const teamMembers: TeamMember[] = [];
    for (let i = 0; i < members.length; i++) {
      const member = members[i];
      const memberId = uuidv4();

      const isLeaderRole = isLeadRole(member.role) || member.canDelegate === true;

      const teamMember: TeamMember = {
        id: memberId,
        name: member.name,
        sessionName: '',
        role: member.role,
        avatar: member.avatar,
        systemPrompt: member.systemPrompt,
        agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
        workingStatus: CREWLY_CONSTANTS.WORKING_STATUSES.IDLE,
        runtimeType: member.runtimeType || await getDefaultRuntime(),
        ...pickModelFields(member),
        skillOverrides: member.skillOverrides || [],
        excludedRoleSkills: member.excludedRoleSkills || [],
        ...(normalizeMemberSkills(member.skills) ? { skills: normalizeMemberSkills(member.skills) } : {}),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        // Hierarchy fields (only set for hierarchical teams)
        ...(hierarchical ? {
          hierarchyLevel: member.hierarchyLevel ?? (isLeaderRole ? 1 : 2),
          canDelegate: isLeaderRole,
          subordinateIds: [],
        } : {}),
      };

      teamMembers.push(teamMember);
    }

    // For hierarchical teams: wire up parent-child relationships
    let leaderId: string | undefined;
    let leaderIds: string[] | undefined;
    if (hierarchical) {
      // Collect all leaders (lead role or canDelegate)
      const leaders = teamMembers.filter(m => isLeadRole(m.role) || m.canDelegate);
      if (leaders.length > 0) {
        leaderIds = leaders.map(l => l.id);
        leaderId = leaderIds[0];

        // For single-leader teams, wire all workers under the one leader
        if (leaders.length === 1) {
          const leader = leaders[0];
          const workers = teamMembers.filter(m => m.id !== leader.id);
          leader.subordinateIds = workers.map(w => w.id);
          for (const worker of workers) {
            worker.parentMemberId = leader.id;
          }
        }
        // For multi-leader teams, subordinateIds are managed via parentMemberId on each worker
      }
    }

    const team: Team = {
      id: teamId,
      name,
      description: description || '',
      members: teamMembers,
      projectIds: projectIds || (currentProject ? [currentProject] : []),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...(hierarchical ? { hierarchical: true, leaderId, leaderIds } : {}),
      ...(templateId ? { templateId } : {}),
      ...(typeof madeForWorkflow === 'string' && madeForWorkflow.trim() ? { madeForWorkflow: madeForWorkflow.trim().slice(0, 100) } : {}),
      ...(parentTeamId ? { parentTeamId } : {}),
      ...(mission ? { mission } : {}),
      ...(budget ? { budget } : {}),
      ...(qualityGate ? { qualityGate } : {}),
    };

    await this.storageService.saveTeam(team);
    recordActivity({
      actor: actorFromRequest(req),
      action: 'team.created',
      target: { type: 'team', id: team.id, name: team.name },
      after: { members: teamMembers.map((m) => m.name), projectIds: team.projectIds, ...(parentTeamId ? { parentTeamId } : {}), ...(templateId ? { templateId } : {}) },
    });

    for (const member of teamMembers) {
      if (member.role === 'tpm') {
        // TPM uses file-based workflow (no duplicate messages)
      } else {
        this.schedulerService.scheduleDefaultCheckins(member.sessionName);
      }
    }

    res.status(201).json({
      success: true,
      data: team,
      message: 'Team created and sessions started successfully'
    } as ApiResponse<Team>);

  } catch (error) {
    logger.error('Error creating team', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to create team'
    } as ApiResponse);
  }
}

export async function getTeams(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    let teams = await this.storageService.getTeams();
    const orchestratorStatus = await this.storageService.getOrchestratorStatus();

    // #171: Filter out archived teams unless ?includeArchived=true
    const includeArchived = req.query?.includeArchived === 'true';
    if (!includeArchived) {
      teams = teams.filter(t => !t.archived);
    }

    // Check actual PTY session existence for accurate status
    const backend = getSessionBackendSync();
    const orchestratorSessionExists = backend?.sessionExists(CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME) || false;

    // The orchestrator can run as an in-process Crewly Agent runtime (no PTY,
    // so sessionExists is always false for it). Consult the in-process runtime
    // registry so its status is not misreported INACTIVE — a wrong status here
    // makes SlackBridge route messages to the OFFLINE path and silently drop
    // them to a live orc (issue #693 follow-up bug (b)).
    const orchestratorInProcessActive = this.agentRegistrationService.isInProcessRuntimeActive(
      CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME
    );

    const actualOrchestratorStatus = resolveAgentStatus(
      orchestratorStatus?.agentStatus as TeamMember['agentStatus'],
      orchestratorSessionExists,
      orchestratorInProcessActive
    );

    // Check in-process runtime status for virtual team members (Assistant, Auditor)
    const inProcessRuntimeStatus = getInProcessRuntimeStatusMap(this.agentRegistrationService);

    const auditorEnabled = await isAuditorEnabled();
    const orchestratorTeam = buildOrchestratorTeam(actualOrchestratorStatus, orchestratorStatus, undefined, inProcessRuntimeStatus, { auditorEnabled });

    // Sessions parked on a sign-in screen — surfaced per member so the UI can
    // show the login URL / device code instead of an endless "starting".
    const loginRequiredFor = (sessionName: string): TeamMember['loginRequired'] | undefined => {
      const pending = OAuthReloginMonitorService.getInstance().getLoginRequired(sessionName);
      return pending ? { url: pending.url, code: pending.code, detectedAt: pending.detectedAt } : undefined;
    };
    // Agents running on a fallback runtime (their own ran out of usage).
    const runtimeOverrideFor = (sessionName: string): TeamMember['runtimeOverride'] | undefined => {
      const view = getRuntimeFallbackService()?.overrideView(sessionName);
      return view
        ? { runtime: view.runtime, primary: view.primary, reason: view.reason, since: view.since, ...(view.until ? { until: view.until } : {}), badge: view.badge }
        : undefined;
    };
    orchestratorTeam.members = orchestratorTeam.members.map(member => {
      const loginRequired = loginRequiredFor(member.sessionName);
      const runtimeOverride = runtimeOverrideFor(member.sessionName);
      const usageLimited = usageLimitedView(member.sessionName);
      return {
        ...member,
        ...(loginRequired ? { loginRequired } : {}),
        ...(runtimeOverride ? { runtimeOverride } : {}),
        ...(usageLimited ? { usageLimited } : {}),
      };
    });

    // Load working status data from ActivityMonitorService
    let workingStatusData;
    try {
      const activityMonitor = ActivityMonitorService.getInstance();
      workingStatusData = await activityMonitor.getTeamWorkingStatus();
    } catch {
      // Non-fatal: fall back to teams.json workingStatus values
      workingStatusData = null;
    }

    // Also update status for team members based on actual session existence.
    // `pausedNow` / `pauseLabel`: the owner's pause is in force (an expired
    // `paused` waits for the auto-resume sweep) — specs/2026-10-04-team-pause.md.
    const teamsWithActualStatus = teams.map(team => ({
      ...team,
      ...(isTeamPausedNow(team) ? { pausedNow: true, pauseLabel: TEAM_PAUSE_CONSTANTS.ORC_STATUS_LABEL } : {}),
      members: team.members.map(member => {
        const memberSessionExists = backend?.sessionExists(member.sessionName) || false;
        const isInProcessActive = this.agentRegistrationService.isInProcessRuntimeActive(member.sessionName);
        const resolvedStatus = resolveAgentStatus(member.agentStatus, memberSessionExists, isInProcessActive);
        const resolvedWorkingStatus = workingStatusData?.teamMembers[member.sessionName]?.workingStatus || member.workingStatus || 'idle';
        const loginRequired = loginRequiredFor(member.sessionName);
        const runtimeOverride = runtimeOverrideFor(member.sessionName);
        const usageLimited = usageLimitedView(member.sessionName);
        return {
          ...member,
          agentStatus: resolvedStatus,
          workingStatus: resolvedWorkingStatus,
          ...(loginRequired ? { loginRequired } : {}),
          ...(runtimeOverride ? { runtimeOverride } : {}),
          ...(usageLimited ? { usageLimited } : {}),
        };
      })
    }));

    const allTeams = [orchestratorTeam, ...teamsWithActualStatus].map(withLastActivity);
    res.json({
      success: true,
      data: allTeams,
      orchestrator: {
        ...orchestratorStatus,
        agentStatus: actualOrchestratorStatus
      }
  } as ApiResponse<Team[]>);
  } catch (error) {
    logger.error('Error getting teams', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve teams'
    } as ApiResponse);
  }
}

export async function getTeam(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (id === 'orchestrator') {
      const orchestratorStatus = await this.storageService.getOrchestratorStatus();

      // Check actual PTY session existence for accurate status
      const backend = getSessionBackendSync();
      const orchestratorSessionExists = backend?.sessionExists(CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME) || false;

      // In-process orchestrator has no PTY — consult the runtime registry so
      // it isn't misreported INACTIVE (issue #693 follow-up bug (b)). See the
      // getTeams() handler for the full rationale.
      const orchestratorInProcessActive = this.agentRegistrationService.isInProcessRuntimeActive(
        CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME
      );

      const actualOrchestratorStatus = resolveAgentStatus(
        orchestratorStatus?.agentStatus as TeamMember['agentStatus'],
        orchestratorSessionExists,
        orchestratorInProcessActive
      );

      const inProcessStatus = getInProcessRuntimeStatusMap(this.agentRegistrationService);
      const auditorEnabled = await isAuditorEnabled();
      const orchestratorTeam = buildOrchestratorTeam(actualOrchestratorStatus, orchestratorStatus, undefined, inProcessStatus, { auditorEnabled });
      res.json({ success: true, data: withLastActivity(orchestratorTeam) } as ApiResponse<Team & { lastActivity: string }>);
      return;
    }

    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === id);
    if (!team) {
      res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse);
      return;
    }

    // Load working status data from ActivityMonitorService
    let workingStatusData;
    try {
      const activityMonitor = ActivityMonitorService.getInstance();
      workingStatusData = await activityMonitor.getTeamWorkingStatus();
    } catch {
      workingStatusData = null;
    }

    // Verify actual session existence for each member to avoid stale status
    const backend = getSessionBackendSync();
    if (backend) {
      for (const member of team.members) {
        if (member.sessionName) {
          const sessionExists = backend.sessionExists(member.sessionName);
          // In-process runtimes (Crewly Agent) have no PTY session.
          const inProcessActive = this.agentRegistrationService.isInProcessRuntimeActive(member.sessionName);
          const resolvedStatus = resolveAgentStatus(member.agentStatus, sessionExists, inProcessActive);
          (member as MutableTeamMember).agentStatus = resolvedStatus;
          const runtimeOverride = getRuntimeFallbackService()?.overrideView(member.sessionName);
          if (runtimeOverride) {
            (member as MutableTeamMember).runtimeOverride = {
              runtime: runtimeOverride.runtime,
              primary: runtimeOverride.primary,
              reason: runtimeOverride.reason,
              since: runtimeOverride.since,
              ...(runtimeOverride.until ? { until: runtimeOverride.until } : {}),
              badge: runtimeOverride.badge,
            };
          }
          if (!sessionExists && !inProcessActive) {
            (member as MutableTeamMember).sessionName = '';
          }
        }
        // Merge working status from ActivityMonitorService
        const liveWorkingStatus = workingStatusData?.teamMembers[member.sessionName]?.workingStatus;
        if (liveWorkingStatus) {
          (member as MutableTeamMember).workingStatus = liveWorkingStatus;
        }
      }
    }

    res.json({ success: true, data: withLastActivity(team) } as ApiResponse<Team & { lastActivity: string }>);
  } catch (error) {
    logger.error('Error getting team', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to retrieve team' } as ApiResponse);
  }
}

export async function startTeam(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { projectId } = req.body as StartTeamRequestBody;

    if (id === ORCHESTRATOR_ROLE) {
      res.status(400).json({
        success: false,
        error: 'Orchestrator is managed at system level. Use /orchestrator/setup endpoint instead.'
      } as ApiResponse);
      return;
    }

    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === id) as MutableTeam | undefined;
    if (!team) {
      res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse);
      return;
    }

    // A paused team is started by the owner only (specs/2026-10-04-team-pause.md).
    const ownerStart = isOwnerDashboardRequest(req);
    if (!ownerStart && isTeamPausedNow(team)) {
      res.status(409).json({
        success: false,
        error: pausedRefusalMessage(
          { teamName: team.name, issueRepo: team.issueRepo, pause: team.paused },
          { callerIsOrc: readAgentSessionHeader(req) === ORCHESTRATOR_SESSION_NAME },
        ),
        code: TEAM_PAUSE_CONSTANTS.ERROR_CODE,
      } as ApiResponse);
      return;
    }

    const projects = await this.storageService.getProjects();
    let targetProjectId = projectId || team.projectIds[0];

    if (!targetProjectId) {
      res.status(400).json({ success: false, error: 'No project specified. Please select a project to assign this team to.' } as ApiResponse);
      return;
    }

    const assignedProject = projects.find(p => p.id === targetProjectId);
    if (!assignedProject) {
      res.status(400).json({ success: false, error: 'Selected project not found. Please check project selection.' } as ApiResponse);
      return;
    }

    // Update team's projectIds to persist the project assignment
    if (!team.projectIds.includes(targetProjectId)) {
      team.projectIds.push(targetProjectId);
    }
    team.updatedAt = new Date().toISOString();
    await this.storageService.saveTeam(team);

    let sessionsCreated = 0;
    let sessionsAlreadyRunning = 0;
    const results: TeamMemberOperationResult[] = [];

    // PHASE 2: Set inactive members to 'starting' for instant UI feedback
    // Skip members that are already active/started/starting to avoid interrupting running agents
    const NON_STARTABLE_STATUSES: Set<string> = new Set([
      CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE,
      CREWLY_CONSTANTS.AGENT_STATUSES.STARTED,
      CREWLY_CONSTANTS.AGENT_STATUSES.STARTING,
      CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVATING,
    ]);
    const alreadyActiveMembers = new Set<string>();
    for (const member of team.members) {
      if (NON_STARTABLE_STATUSES.has(member.agentStatus)) {
        alreadyActiveMembers.add(member.id);
      } else {
        const mutableMember = member as MutableTeamMember;
        mutableMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.STARTING;
        mutableMember.updatedAt = new Date().toISOString();
      }
    }
    await this.storageService.saveTeam(team);

    // Start each team member using the internal helper function (skip verified active members)
    for (const member of team.members) {
      // Fast-path: if the member was already active before PHASE 2, verify session and skip
      if (alreadyActiveMembers.has(member.id) && member.sessionName) {
        const sessions = await this.tmuxService.listSessions();
        const hasLiveSession = sessions.some(s => s.sessionName === member.sessionName);
        if (hasLiveSession) {
          sessionsAlreadyRunning++;
          results.push({
            memberName: member.name,
            sessionName: member.sessionName,
            status: 'already_running',
            success: true,
            memberId: member.id,
          });
          continue;
        }
        // Session doesn't exist despite active status — fall through to start it
      }

      const result = await _startTeamMemberCore(this, team, member, assignedProject.path, { ownerStart });

      // Convert internal result to the expected format for the response
      const resultForResponse: TeamMemberOperationResult = {
        memberName: result.memberName,
        sessionName: result.sessionName,
        status: result.status === 'synchronized' ? 'already_running' : result.status,
        success: result.success,
        memberId: result.memberId
      };

      if (result.error) {
        resultForResponse.error = result.error;
      }

      // Count sessions for response
      if (result.success) {
        if (result.status === 'synchronized' || result.status === 'already_active') {
          sessionsAlreadyRunning++;
        } else if (result.status !== 'failed') {
          sessionsCreated++;
        }
      }

      results.push(resultForResponse);
    }

    // Note: Individual member sessions save their own status updates during registration
    // No need to save the team object here as it would overwrite the updated agentStatus
    // from MCP registration with stale data

    const data = { sessionsCreated, sessionsAlreadyRunning, projectName: assignedProject.name, projectPath: assignedProject.path, results };
    const outcome = summarizeTeamStart(results);

    // B8 D2: when no member started, this used to answer 200 "Team started"
    // and the dashboard showed a success toast. Report the members' own
    // reasons (e.g. "Gemini CLI is not signed in") with a failure status.
    if (outcome.noneStarted) {
      res.status(RUNTIME_STARTUP_CONSTANTS.NONE_STARTED_HTTP_STATUS).json({
        success: false,
        error: `No team member could start. ${outcome.failureSummary}`,
        data,
      } as ApiResponse);
      return;
    }

    const failedNote = outcome.failureSummary ? ` ${outcome.failed.length} member(s) failed. ${outcome.failureSummary}` : '';
    const responseMessage = `Team started. Created ${sessionsCreated} new sessions, ${sessionsAlreadyRunning} already running. Sessions are working in project: ${assignedProject.name}.${failedNote}`;
    res.json({
      success: true,
      message: responseMessage,
      data,
    } as ApiResponse);
  } catch (error) {
    logger.error('Error starting team', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to start team' } as ApiResponse);
  }
}

/**
 * Classify the per-member results of a team start.
 *
 * @param results - One result per member the start handled
 * @returns The failed results, whether no member is running afterwards, and a
 *   one-line "Name: reason" summary of the failures ('' when none failed)
 *
 * @example
 * summarizeTeamStart([{ memberName: 'Dev', success: false, status: 'failed', error: 'Gemini CLI is not signed in' }])
 * // → { failed: [...], noneStarted: true, failureSummary: 'Dev: Gemini CLI is not signed in' }
 */
export function summarizeTeamStart(results: TeamMemberOperationResult[]): {
  failed: TeamMemberOperationResult[];
  noneStarted: boolean;
  failureSummary: string;
} {
  const failed = results.filter(r => !r.success);
  const failureSummary = failed
    .map(r => `${r.memberName}: ${r.error || 'failed to start'}`)
    .join(' | ');
  return { failed, noneStarted: failed.length > 0 && failed.length === results.length, failureSummary };
}

export async function stopTeam(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (id === 'orchestrator') {
      res.json({ success: true, message: 'Orchestrator session cannot be stopped as it manages the system', data: { sessionsStopped: 0, sessionsNotFound: 0, results: [] } } as ApiResponse);
      return;
    }
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === id) as MutableTeam | undefined;
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }

    let sessionsStopped = 0; let sessionsNotFound = 0; const results: TeamMemberOperationResult[] = [];

    // Stop each team member using the internal helper function
    for (const member of team.members) {
      if (!member.sessionName) {
        // Handle members with no active session
        results.push({ memberName: member.name, memberId: member.id, sessionName: null, status: 'no_session', success: true });
        continue;
      }

      const result = await _stopTeamMemberCore(this, team, member, stopSourceOf(req));

      // Convert internal result to the expected format for the response
      const resultForResponse: TeamMemberOperationResult = {
        memberName: result.memberName,
        memberId: result.memberId,
        sessionName: result.sessionName,
        status: result.success ? 'stopped' : (result.status === 'failed' ? 'failed' : 'not_found'),
        success: result.success,
      };

      if (result.error) {
        resultForResponse.error = result.error;
      }

      // Count sessions for response
      if (result.success) {
        sessionsStopped++;
      } else if (result.status === 'not_found' || (result.error && result.error.includes('not found'))) {
        sessionsNotFound++;
        resultForResponse.status = 'not_found';
      }

      results.push(resultForResponse);
    }

    // Update team timestamp after all members have been processed
    team.updatedAt = new Date().toISOString();
    await this.storageService.saveTeam(team);

    if (this.messageSchedulerService) {
      try {
        const scheduledMessages = await this.storageService.getScheduledMessages();
        const teamMessages = scheduledMessages.filter(msg => msg.targetTeam === team.id);
        for (const message of teamMessages) {
          const mutableMessage = { ...message, isActive: false };
          await this.storageService.saveScheduledMessage(mutableMessage);
          this.messageSchedulerService.cancelMessage(message.id);
        }
      } catch (error) {
        logger.error('Error cancelling team scheduled messages', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    res.json({ success: true, message: `Team stopped. Stopped ${sessionsStopped} sessions, ${sessionsNotFound} were already stopped.`, data: { sessionsStopped, sessionsNotFound, results } } as ApiResponse);
  } catch (error) {
    logger.error('Error stopping team', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to stop team' } as ApiResponse);
  }
}

export async function getTeamWorkload(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === id);
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }
    const projects = await this.storageService.getProjects();
    // Project tickets (specs/2026-09-28-project-tickets.md) the team owns or
    // one of its members is assigned to, across the team's projects.
    const { ProjectTicketService } = await import('../../services/project-tickets/project-ticket.service.js');
    const sessions = new Set(team.members.flatMap((m) => [m.sessionName, m.agentId].filter((s): s is string => !!s)));
    let assignedTickets = 0; let completedTickets = 0;
    for (const project of projects.filter((p) => (team.projectIds ?? []).includes(p.id))) {
      const { tickets } = await ProjectTicketService.getInstance().list(project.path).catch(() => ({ tickets: [] as Array<{ status: string; team: string | null; assignee: string | null }> }));
      const mine = tickets.filter((t) => t.status !== 'cancelled' && (t.team === id || (t.assignee !== null && sessions.has(t.assignee))));
      assignedTickets += mine.length;
      completedTickets += mine.filter((t) => t.status === 'done').length;
    }
    res.json({ success: true, data: { teamId: id, teamName: team.name, assignedTickets, completedTickets, workloadPercentage: assignedTickets > 0 ? Math.round((completedTickets / assignedTickets) * 100) : 0 } } as ApiResponse);
  } catch (error) {
    logger.error('Error getting team workload', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to retrieve team workload' } as ApiResponse);
  }
}

export async function deleteTeam(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (id === 'orchestrator') {
      res.status(400).json({ success: false, error: 'Cannot delete the Orchestrator Team' } as ApiResponse);
      return;
    }
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === id);
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }

    // Apps the team published lose their publisher with the team (CREW-735): say which.
    let publishedApps: TeamPublishedApp[] = [];
    try {
      const memberSessions = new Set((team.members ?? []).flatMap((m) => [m.sessionName, m.agentId].filter((x): x is string => !!x)));
      publishedApps = appsPublishedBy(await new AppsRegistryService(getCrewlyHomePath()).list(), memberSessions);
    } catch (appsError) {
      logger.warn('Could not list the apps the deleted team published', { error: appsError instanceof Error ? appsError.message : String(appsError) });
    }

    try {
      const orchestratorSession = CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME;
      const sessionExists = await this.tmuxService.sessionExists(orchestratorSession);
      if (sessionExists) {
        const sessionNames = team.members?.map(m => m.sessionName).filter(Boolean) || [];
        const orchestratorPrompt = `## Team Deletion Notification\n\nTeam **"${team.name}"** (ID: ${id}) is being deleted.\n\n### Sessions to be terminated:\n${sessionNames.length > 0 ? sessionNames.map(name => `- ${name}`).join('\n') : '- No active sessions'}\n\n### Team Details:\n- **Team Name**: ${team.name}\n- **Members**: ${team.members?.length || 0}\n- **Current Projects**: ${team.projectIds?.length ? team.projectIds.join(', ') : 'None'}\n\nThe orchestrator should be aware that these team members are no longer available for task delegation.\n${composeTeamAppsNotice(publishedApps)}\n---\n*Team deletion initiated by user request.*`;
        await this.tmuxService.sendMessage(orchestratorSession, orchestratorPrompt);
      }
    } catch (notificationError) {
      logger.warn('Failed to notify orchestrator about team deletion', { error: notificationError instanceof Error ? notificationError.message : String(notificationError) });
    }

    if (team.members && team.members.length > 0) {
      for (const member of team.members) {
        if (member.sessionName) {
          try {
            await this.tmuxService.killSession(member.sessionName);
            this.schedulerService.cancelAllChecksForSession(member.sessionName);
          } catch (error) {
            logger.warn('Failed to kill session for member', { memberName: member.name, error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
    }
    // Unset parentTeamId on any child teams referencing this team
    const childTeams = teams.filter(t => t.parentTeamId === id);
    for (const child of childTeams) {
      (child as MutableTeam).parentTeamId = undefined;
      (child as MutableTeam).updatedAt = new Date().toISOString();
      await this.storageService.saveTeam(child);
    }

    await this.storageService.deleteTeam(id);
    await cleanUpAgentFiles((team.members ?? []).map((m) => m.sessionName), this.storageService, getCrewlyHomePath(), logger);
    recordActivity({
      actor: actorFromRequest(req),
      action: 'team.deleted',
      target: { type: 'team', id, name: team.name },
      before: { members: (team.members ?? []).map((m) => m.name), projectIds: team.projectIds ?? [], ...(publishedApps.length ? { apps: publishedApps.map((a) => a.appId) } : {}) },
    });
    res.json({ success: true, message: 'Team terminated successfully' } as ApiResponse);
  } catch (error) {
    logger.error('Error deleting team', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to terminate team' } as ApiResponse);
  }
}

export async function getTeamMemberSession(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { teamId, memberId } = req.params;
    const { lines = 50 } = req.query as GetTeamMemberSessionQuery;
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === teamId);
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }
    const member = team.members?.find(m => m.id === memberId);
    if (!member) { res.status(404).json({ success: false, error: 'Team member not found' } as ApiResponse); return; }
    if (!member.sessionName) { res.status(400).json({ success: false, error: 'No active session for this team member' } as ApiResponse); return; }
    const output = await this.tmuxService.capturePane(member.sessionName, Number(lines));
    res.json({ success: true, data: { memberId: member.id, memberName: member.name, sessionName: member.sessionName, output, timestamp: new Date().toISOString() } } as ApiResponse);
  } catch (error) {
    logger.error('Error getting team member session', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to get team member session' } as ApiResponse);
  }
}

/** A member to add to a team ({@link addMemberToTeam}). */
export interface NewTeamMemberInput {
  name: string;
  role: string;
  avatar?: string;
  /** Present for a temporary member a lead added (specs/2026-11-26-temp-members-seat-requests.md) */
  temporary?: TeamMember['temporary'];
  /** The lead it reports to, on a team that uses the hierarchy fields */
  parentMemberId?: string;
}

/**
 * Add a member to a team and save the team — THE add-member path. The
 * dashboard's `POST /api/teams/:id/members` and a lead's temporary member /
 * an approved permanent seat all create members here. The member gets the
 * default runtime and no model of its own, so the default member model
 * applies at launch (`utils/member-default-model.utils`).
 *
 * @param context - Storage
 * @param team - The team (mutated and saved)
 * @param input - Name, role and optional fields
 * @returns The new member
 */
export async function addMemberToTeam(context: Pick<ApiContext, 'storageService'>, team: Team, input: NewTeamMemberInput): Promise<TeamMember> {
  const now = new Date().toISOString();
  const newMember: TeamMember = {
    id: `member-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
    name: String(input.name).trim(),
    sessionName: '',
    role: input.role,
    avatar: input.avatar,
    systemPrompt: `You are ${input.name}, a ${input.role} on the ${team.name} team.`,
    agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
    workingStatus: CREWLY_CONSTANTS.WORKING_STATUSES.IDLE,
    runtimeType: await getDefaultRuntime(),
    createdAt: now,
    updatedAt: now,
    ...(input.temporary ? { temporary: input.temporary } : {}),
  } as TeamMember;
  const parent = input.parentMemberId ? team.members.find((m) => m.id === input.parentMemberId) : undefined;
  if (parent) {
    const child = newMember as MutableTeamMember;
    child.parentMemberId = parent.id;
    child.hierarchyLevel = (parent.hierarchyLevel ?? 1) + 1;
    child.canDelegate = false;
    if (Array.isArray(parent.subordinateIds)) (parent as MutableTeamMember).subordinateIds = [...parent.subordinateIds, newMember.id];
  }
  (team as MutableTeam).members.push(newMember as MutableTeamMember);
  (team as MutableTeam).updatedAt = now;
  await context.storageService.saveTeam(team);
  return newMember;
}

/**
 * Remove a member from a team and save the team — THE remove-member path
 * (the dashboard's `DELETE /api/teams/:teamId/members/:memberId` and the
 * removal of a temporary member). A session still running is killed.
 *
 * @param context - Storage and the session backend
 * @param team - The team (mutated and saved)
 * @param memberId - Member to remove
 * @returns The removed member, or null when the team has no such member
 */
export async function removeMemberFromTeam(context: Pick<ApiContext, 'storageService' | 'tmuxService'>, team: Team, memberId: string): Promise<TeamMember | null> {
  const mutable = team as MutableTeam;
  const memberIndex = mutable.members.findIndex(m => m.id === memberId);
  if (memberIndex === -1) return null;
  const member = mutable.members[memberIndex];
  if (member.sessionName) {
    try { await context.tmuxService.killSession(member.sessionName); } catch (error) { logger.warn('Failed to kill tmux session', { sessionName: member.sessionName, error: error instanceof Error ? error.message : String(error) }); }
  }
  mutable.members.splice(memberIndex, 1);
  for (const m of mutable.members) {
    if (Array.isArray(m.subordinateIds) && m.subordinateIds.includes(memberId)) m.subordinateIds = m.subordinateIds.filter((id) => id !== memberId);
  }
  mutable.updatedAt = new Date().toISOString();
  await context.storageService.saveTeam(team);
  // Its agent file is listed by every Claude session in the project until removed.
  await cleanUpAgentFiles([member.sessionName], context.storageService, getCrewlyHomePath(), logger);
  return member;
}

export async function addTeamMember(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { name, role, avatar } = req.body as AddTeamMemberRequestBody;
    if (!name || !role) { res.status(400).json({ success: false, error: 'Name and role are required' } as ApiResponse); return; }
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === id) as MutableTeam | undefined;
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }
    const newMember = await addMemberToTeam(this, team, { name, role, avatar });
    recordActivity({
      actor: actorFromRequest(req),
      action: 'team.member.added',
      target: { type: 'member', id: newMember.id, name: newMember.name },
      after: { teamId: team.id, team: team.name, role: newMember.role, runtimeType: newMember.runtimeType },
    });
    res.json({ success: true, data: newMember, message: 'Team member added successfully' } as ApiResponse<TeamMember>);
  } catch (error) {
    logger.error('Error adding team member', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to add team member' } as ApiResponse);
  }
}

export async function updateTeamMember(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { teamId, memberId } = req.params;
    const updates = req.body as UpdateTeamMemberRequestBody;
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === teamId) as MutableTeam | undefined;
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }
    const memberIndex = team.members.findIndex(m => m.id === memberId);
    if (memberIndex === -1) { res.status(404).json({ success: false, error: 'Team member not found' } as ApiResponse); return; }
    const modelError = validateModelFields(updates);
    if (modelError) { res.status(400).json({ success: false, error: modelError } as ApiResponse); return; }
    // Issue #968: whom an agent is dedicated to is the owner's call, never an agent's.
    if ('dedicatedTo' in updates) {
      if (rejectNonOwner(req, res, { success: false, error: 'Only the owner can dedicate an agent to a person' })) return;
      if (updates.dedicatedTo && !isPersonId(updates.dedicatedTo)) { res.status(400).json({ success: false, error: 'dedicatedTo must be a Slack user id (or owner)' } as ApiResponse); return; }
    }
    // Model tier (crewly#1173): the owner's call; a lead proposes with propose-tier-change.
    if ('tier' in updates) {
      if (rejectNonOwner(req, res, { success: false, error: 'Only the owner sets a member\'s tier. A team lead proposes it with propose-tier-change.' })) return;
      if (updates.tier && !isModelTier(updates.tier)) { res.status(400).json({ success: false, error: 'tier must be strong, mid or weak (or empty to clear)' } as ApiResponse); return; }
    }
    // How much an agent may do without asking is the owner's call: an agent must not loosen its own (or a teammate's) level.
    if ('permissionLevel' in updates && ((updates as { permissionLevel?: unknown }).permissionLevel || '') !== (team.members[memberIndex].permissionLevel ?? '')) {
      if (rejectNonOwner(req, res, { success: false, error: 'Only the owner sets an agent\'s permission level' })) return;
      const level = (updates as { permissionLevel?: unknown }).permissionLevel;
      if (level && !isPermissionLevel(level)) { res.status(400).json({ success: false, error: 'permissionLevel must be full, ask-risky or ask-all (or empty to follow the team)' } as ApiResponse); return; }
    }
    // Whether a member is temporary is set by add-temp-member and cleared by the owner's seat approval, never by an agent's edit.
    if ('temporary' in updates) {
      if (rejectNonOwner(req, res, { success: false, error: 'Only the owner makes a temporary member permanent. A team lead asks with request-seat.' })) return;
    }
    // An empty string clears the per-agent model / effort override.
    const modelUpdates = pickModelFields(updates);
    const updatedMember: MutableTeamMember = { ...team.members[memberIndex], ...updates, ...modelUpdates, updatedAt: new Date().toISOString() } as MutableTeamMember;
    if (updates.modelId === '') delete updatedMember.modelId;
    if (updates.reasoningEffort === '') delete updatedMember.reasoningEffort;
    if (updates.expertId === '') delete updatedMember.expertId;
    if ('dedicatedTo' in updates && !updates.dedicatedTo) delete updatedMember.dedicatedTo;
    if ('tier' in updates && !updates.tier) delete updatedMember.tier;
    if ('permissionLevel' in updates && !(updates as { permissionLevel?: unknown }).permissionLevel) delete updatedMember.permissionLevel;
    if ('temporary' in updates && !(updates as { temporary?: unknown }).temporary) delete updatedMember.temporary;
    const memberBefore = team.members[memberIndex] as unknown as Record<string, unknown>;
    team.members[memberIndex] = updatedMember;
    team.updatedAt = new Date().toISOString();
    await this.storageService.saveTeam(team);
    recordActivity({
      actor: actorFromRequest(req),
      action: 'team.member.updated',
      target: { type: 'member', id: updatedMember.id, name: updatedMember.name },
      ...summarizeChange({ ...memberBefore, updatedAt: undefined }, { ...(updatedMember as unknown as Record<string, unknown>), updatedAt: undefined }),
    });
    res.json({ success: true, data: updatedMember, message: 'Team member updated successfully' } as ApiResponse<TeamMember>);
  } catch (error) {
    logger.error('Error updating team member', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to update team member' } as ApiResponse);
  }
}

export async function deleteTeamMember(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { teamId, memberId } = req.params;
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === teamId) as MutableTeam | undefined;
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }
    const member = await removeMemberFromTeam(this, team, memberId);
    if (!member) { res.status(404).json({ success: false, error: 'Team member not found' } as ApiResponse); return; }
    recordActivity({
      actor: actorFromRequest(req),
      action: 'team.member.removed',
      target: { type: 'member', id: member.id, name: member.name },
      before: { teamId: team.id, team: team.name, role: member.role },
    });
    res.json({ success: true, message: 'Team member removed successfully' } as ApiResponse);
  } catch (error) {
    logger.error('Error deleting team member', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to delete team member' } as ApiResponse);
  }
}

/**
 * Start a virtual orchestrator team member (Assistant or Auditor).
 * These members are not persisted in teams.json — their team is built dynamically
 * by buildOrchestratorTeam(). The main orchestrator member is managed via /orchestrator/setup.
 *
 * @param context - API context with services
 * @param memberId - The member ID from the virtual orchestrator team
 * @param res - Express response object
 */
async function _startOrchestratorMember(
  context: ApiContext,
  memberId: string,
  res: Response
): Promise<void> {
  const inProcessStatus = getInProcessRuntimeStatusMap(context.agentRegistrationService);
  const orchestratorTeam = buildOrchestratorTeam(
    CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE,
    null,
    undefined,
    inProcessStatus
  );
  const member = orchestratorTeam.members.find(m => m.id === memberId);

  if (!member) {
    res.status(404).json({ success: false, error: 'Orchestrator team member not found' } as ApiResponse);
    return;
  }

  // Main orchestrator member is managed at system level
  if (memberId === 'orchestrator-member') {
    res.status(400).json({
      success: false,
      error: 'Orchestrator is managed at system level. Use /api/orchestrator/setup endpoint instead.'
    } as ApiResponse);
    return;
  }

  // Being started again: release any messages held by a deliberate stop.
  clearOwnerStopped(member.sessionName);

  // Use project root (cwd) as the project path for orchestrator virtual members
  const projectPath = process.cwd();

  // Create the agent session via agentRegistrationService (handles both crewly-agent and claude-code runtimes)
  try {
    const createResult = await context.agentRegistrationService.createAgentSession({
      sessionName: member.sessionName,
      role: member.role,
      projectPath,
      memberId: member.id,
      teamId: 'orchestrator',
      runtimeType: (member.runtimeType as RuntimeType) || undefined,
    });

    if (createResult.success) {
      res.json({
        success: true,
        data: {
          memberId: member.id,
          sessionName: createResult.sessionName || member.sessionName,
          status: CREWLY_CONSTANTS.AGENT_STATUSES.STARTING
        },
        message: `Orchestrator member ${member.name} started successfully`
      } as ApiResponse);
    } else {
      res.status(500).json({
        success: false,
        error: createResult.error || `Failed to start orchestrator member ${member.name}`
      } as ApiResponse);
    }
  } catch (error) {
    logger.error('Error starting orchestrator member', { memberId, error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to start orchestrator member'
    } as ApiResponse);
  }
}

/**
 * Stop a virtual orchestrator team member (Assistant or Auditor).
 * These members are not persisted in teams.json — uses agentRegistrationService
 * to terminate the session without storage updates.
 *
 * @param context - API context with services
 * @param memberId - The member ID from the virtual orchestrator team
 * @param res - Express response object
 */
async function _stopOrchestratorMember(
  context: ApiContext,
  memberId: string,
  res: Response
): Promise<void> {
  const inProcessStatus = getInProcessRuntimeStatusMap(context.agentRegistrationService);
  const orchestratorTeam = buildOrchestratorTeam(
    CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE,
    null,
    undefined,
    inProcessStatus
  );
  const member = orchestratorTeam.members.find(m => m.id === memberId);

  if (!member) {
    res.status(404).json({ success: false, error: 'Orchestrator team member not found' } as ApiResponse);
    return;
  }

  // Main orchestrator member is managed at system level
  if (memberId === 'orchestrator-member') {
    res.status(400).json({
      success: false,
      error: 'Orchestrator is managed at system level. Use /api/orchestrator/setup endpoint instead.'
    } as ApiResponse);
    return;
  }

  try {
    markOwnerStopped(member.sessionName);
    const stopResult = await context.agentRegistrationService.terminateAgentSession(
      member.sessionName,
      member.role
    );
    if (!stopResult.success) clearOwnerStopped(member.sessionName);

    if (stopResult.success) {
      res.json({
        success: true,
        data: {
          memberId: member.id,
          status: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE
        },
        message: `Orchestrator member ${member.name} stopped successfully`
      } as ApiResponse);
    } else {
      res.status(500).json({
        success: false,
        error: stopResult.error || `Failed to stop orchestrator member ${member.name}`
      } as ApiResponse);
    }
  } catch (error) {
    logger.error('Error stopping orchestrator member', { memberId, error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to stop orchestrator member'
    } as ApiResponse);
  }
}

export async function startTeamMember(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { teamId, memberId } = req.params;

    // Handle virtual orchestrator team members (not stored in teams.json)
    if (teamId === 'orchestrator') {
      await _startOrchestratorMember(this, memberId, res);
      return;
    }

    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === teamId);
    if (!team) {
      res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse);
      return;
    }

    const member = team.members.find(m => m.id === memberId);
    if (!member) {
      res.status(404).json({ success: false, error: 'Team member not found' } as ApiResponse);
      return;
    }

    // -----------------------------------------------------------------------
    // Wake Gate: pool must have queued/blocked work for this member
    // -----------------------------------------------------------------------
    //
    // Rule: a member may only be woken when the pool has at least one
    // queued or blocked WorkItem that this member could plausibly take —
    // either explicitly targeted at the member's sessionName, or
    // unassigned (target=null/undefined, i.e. orphaned WIs awaiting
    // hybrid-wake's pick).
    //
    // Why this gate exists. 2026-05-08 dogfood: orc's claude conversation
    // history persisted threads from earlier sessions ("I owe Sam a
    // sign-off on kit-fold"). After we purged pool/requests/cron, orc
    // continued from history and invoked an orchestrator skill that
    // calls this endpoint to wake Sam — even though the pool had ZERO
    // work assigned to Sam. Sam came up with an empty active-work
    // briefing and produced no real output.
    //
    // The long-line outcome rule is: agent wake-up MUST be gated by the
    // pool, never by recalled intent. Prompt-only fixes (PR #515) proved
    // insufficient — claude conversation history wins over system-prompt
    // additions. This is the backend hard gate that makes the rule
    // structurally enforceable.
    //
    // Bypass: callers that already-have a target WI may pass `workItemId`
    // in the body. The gate verifies that WI is in pool with
    // queued/blocked status. Reconciler hybrid-wake takes this path:
    // it has decided which WI triggered the wake, and the gate accepts
    // it without re-scanning the pool.
    //
    // Skipped statuses: when a member is ALREADY active/started/starting,
    // the early-return below treats this as a no-op without invoking
    // the gate (the skipStatuses block hasn't moved).
    const skipStatusesForGate: Set<string> = new Set([
      CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE,
      CREWLY_CONSTANTS.AGENT_STATUSES.STARTED,
      CREWLY_CONSTANTS.AGENT_STATUSES.STARTING,
      CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVATING,
    ]);
    const memberAlreadyActive = skipStatusesForGate.has(member.agentStatus);

    // Who is asking (issue #775). Both gates below exist to stop the
    // ORCHESTRATOR (or an internal waker acting on a WorkItem it wrote) from
    // starting agents on recalled intent or fabricated approval. A human
    // clicking Start in the dashboard is the owner's own say-so: gating it
    // made per-member Start fail on every fresh install (no pool work, no
    // prior chat). Only a dashboard request with no agent session qualifies
    // — see isOwnerDashboardRequest for why a missing `X-Agent-Session`
    // alone is not enough.
    const ownerDashboardCall = isOwnerDashboardRequest(req);

    // A paused team is started by the owner only (specs/2026-10-04-team-pause.md).
    if (!ownerDashboardCall && isTeamPausedNow(team)) {
      res.status(409).json({
        success: false,
        error: pausedRefusalMessage(
          { teamName: team.name, issueRepo: team.issueRepo, pause: team.paused },
          { callerIsOrc: readAgentSessionHeader(req) === ORCHESTRATOR_SESSION_NAME },
        ),
        code: TEAM_PAUSE_CONSTANTS.ERROR_CODE,
      } as ApiResponse);
      return;
    }

    if (ownerDashboardCall && !memberAlreadyActive) {
      logger.info('startTeamMember: owner dashboard request — wake and commitment gates do not apply', {
        teamId,
        memberId,
        sessionName: member.sessionName,
      });
    }

    // An agent stopped this member moments ago and is starting it again: a
    // restart, not a wake of a sleeping agent, so the wake and commitment
    // gates do not apply (the member was running until the stop).
    const restartAfterAgentStop = !memberAlreadyActive && !ownerDashboardCall && isRestartAfterAgentStop(member.sessionName);
    if (restartAfterAgentStop) {
      logger.info('startTeamMember: restart after an agent-made stop — wake and commitment gates do not apply', {
        teamId,
        memberId,
        sessionName: member.sessionName,
        callerSession: readAgentSessionHeader(req) ?? null,
      });
    }

    if (!memberAlreadyActive && !ownerDashboardCall && !restartAfterAgentStop) {
      const gateResult = await checkWakeGate(member.sessionName, req.body);
      if (!gateResult.allowed) {
        logger.warn('startTeamMember rejected by wake gate', {
          teamId,
          memberId,
          sessionName: member.sessionName,
          reason: gateResult.reason,
        });
        res.status(400).json({
          success: false,
          error: gateResult.reason,
          code: AGENT_WAKE_ERROR_CODES.NO_POOL_WORK,
        } as ApiResponse);
        return;
      }
    }

    // -----------------------------------------------------------------------
    // Commitment Approval Gate: cold-launching a DORMANT team needs owner OK
    // -----------------------------------------------------------------------
    //
    // 2026-06-02 autonomy incident (recurrence of 2026-05-30): the orchestrator
    // launched a dormant team ("启动 Phase 1") on a FABRICATED owner approval
    // (it wrote `owner Steve 拍板` into the triggering WorkItem) that the owner
    // never gave. The wake-gate above PASSED because the orc had created a
    // WorkItem — it only checks "is there pool work", not "is the launch
    // approved". The orchestrator prompt already forbids this, and the orc
    // ignored it: prompt rules cannot hold the boundary, so we enforce it here.
    //
    // Rule (mirrors the prompt's "launching a team needs explicit approval"):
    // if this start would COLD-LAUNCH a dormant team (no active member), require
    // a genuine recent OWNER (`sender_type='user'`) affirmative in chat — which
    // the orc cannot fabricate. Continuation (an already-active team) and crash
    // recovery are unaffected (isDormantTeam → false). Fail-OPEN on read error
    // so a chat hiccup never blocks legitimate starts.
    //
    // EXEMPTION: a wake driven by a cron job or trigger the OWNER configured is
    // already pre-authorized (the schedule IS the approval) — without this, all
    // scheduled autonomy on a dormant team would be blocked (e.g. a 3am cron
    // with the owner asleep). The exemption is verified against the real
    // scheduler registry, so the orc cannot forge a `source:'cron'` claim.
    //
    // NOT GATED: the owner clicking Start in the dashboard (#775). The gate
    // guards against the orchestrator acting without the owner; a human
    // click IS the owner acting. Agent callers (`X-Agent-Session`, e.g. the
    // start-agent skill) and header-less internal wakers stay fully gated.
    const wakeWorkItemId =
      typeof req.body?.workItemId === 'string' ? (req.body.workItemId as string) : null;
    const scheduledPreAuthorized = ownerDashboardCall
      ? false
      : await isScheduledWakePreAuthorized(wakeWorkItemId);
    if (scheduledPreAuthorized) {
      logger.info('Commitment gate: exempting pre-authorized scheduled wake (cron/trigger)', {
        teamId,
        memberId,
        sessionName: member.sessionName,
        workItemId: wakeWorkItemId,
      });
    }
    // A team the harness parked (idle stop, slot freed, update) is resumed by
    // the reconciler's wake for its own queued work, not cold-launched
    // (CREW-303/304: CE sat 4h35m behind this gate on 2026-10-06).
    let harnessParkedResume = false;
    if (!memberAlreadyActive && !ownerDashboardCall && !scheduledPreAuthorized && wakeWorkItemId && isDormantTeam(team)) {
      try {
        const { TaskPoolService } = await import('../../services/task-pool/task-pool.service.js');
        const wakeItem = await TaskPoolService.getInstance().findWorkItem(wakeWorkItemId);
        harnessParkedResume = isHarnessParkedResume({
          team,
          sessionName: member.sessionName,
          workItem: wakeItem,
          now: Date.now(),
          parkReasons: STALLED_AGENT_RECOVERY_CONSTANTS.HARNESS_PARK_REASONS,
          windowMs: STALLED_AGENT_RECOVERY_CONSTANTS.PARKED_RESUME_WINDOW_MS,
        });
      } catch (err) {
        logger.warn('Commitment gate: could not read the wake WorkItem — treating as a cold launch', {
          workItemId: wakeWorkItemId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (harnessParkedResume) {
        logger.info('Commitment gate: resuming a team the harness parked (its own queued work)', {
          teamId,
          memberId,
          sessionName: member.sessionName,
          workItemId: wakeWorkItemId,
        });
      }
    }
    if (!memberAlreadyActive && !ownerDashboardCall && !restartAfterAgentStop && isDormantTeam(team) && !scheduledPreAuthorized && !harnessParkedResume) {
      let ownerMessages: string[] = [];
      let readOk = true;
      try {
        ownerMessages = getChatV2Service().getRecentOwnerMessageContents(
          Date.now() - COMMITMENT_APPROVAL_LOOKBACK_MS,
        );
      } catch (err) {
        readOk = false;
        logger.warn('Commitment gate: owner-approval chat read failed — failing open', {
          teamId,
          memberId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (readOk) {
        const decision = evaluateColdLaunch({ team, recentOwnerMessages: ownerMessages });
        if (!decision.allowed) {
          logger.error('startTeamMember BLOCKED by commitment-approval gate — cold launch of a dormant team with NO owner approval', {
            teamId,
            teamName: team.name,
            memberId,
            memberName: member.name,
            sessionName: member.sessionName,
            workItemId: typeof req.body?.workItemId === 'string' ? req.body.workItemId : null,
            callerSession: readAgentSessionHeader(req) ?? null,
            ownerMessagesScanned: ownerMessages.length,
          });
          res.status(403).json({
            success: false,
            error: decision.reason,
            code: AGENT_WAKE_ERROR_CODES.OWNER_APPROVAL_REQUIRED,
          } as ApiResponse);
          return;
        }
      }
    }

    // `freshSession: true` starts the member on a new conversation, for one
    // whose stored conversation is wedged (CREW-1983). It needs the member
    // stopped: a running or starting session keeps its conversation. A stop
    // blanks `sessionName`, so ask for the name the start is going to use.
    const freshSession = req.body?.freshSession === true;
    logger.info('Member start requested', { teamId: team.id, memberId: member.id, freshSession });
    if (freshSession) {
      const name = member.sessionName || memberAgentId(team.name, { ...member, sessionName: '' });
      if (getSessionBackendSync()?.sessionExists(name)) {
        res.status(409).json({
          success: false,
          error: `Team member ${member.name} is running or starting; stop it first, then start it with freshSession.`,
        } as ApiResponse);
        return;
      }
    }

    // Skip members that are already active to avoid interrupting running agents
    const skipStatuses: Set<string> = new Set([
      CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE,
      CREWLY_CONSTANTS.AGENT_STATUSES.STARTED,
      CREWLY_CONSTANTS.AGENT_STATUSES.STARTING,
      CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVATING,
    ]);
    if (skipStatuses.has(member.agentStatus) && member.sessionName) {
      // Verify the session actually exists before skipping
      const sessions = await this.tmuxService.listSessions();
      const hasLiveSession = sessions.some(s => s.sessionName === member.sessionName);
      if (hasLiveSession) {
        res.json({
          success: true,
          message: `Team member ${member.name} is already active`,
          data: {
            memberId: member.id,
            sessionName: member.sessionName,
            status: member.agentStatus
          }
        } as ApiResponse);
        return;
      }
    }

    // Set target member to 'starting' for instant UI feedback
    const mutableMember = member as MutableTeamMember;
    mutableMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.STARTING;
    mutableMember.updatedAt = new Date().toISOString();
    // Only this member's status, on the team as stored right now: the copy
    // read at the top of this request may be out of date (a member moved).
    await this.storageService.updateTeam(team.id, (fresh) => {
      const freshMember = fresh.members.find((m) => m.id === member.id) as MutableTeamMember | undefined;
      if (!freshMember) return false;
      freshMember.agentStatus = mutableMember.agentStatus;
      freshMember.updatedAt = mutableMember.updatedAt;
      return true;
    });

    // Get project path if team has a current project
    let projectPath: string | undefined;
    if (team.projectIds[0]) {
      const projects = await this.storageService.getProjects();
      const project = projects.find(p => p.id === team.projectIds[0]);
      projectPath = project?.path;
    }

    // Use the internal helper function to start the team member
    const result = await _startTeamMemberCore(this, team, member, projectPath, { ownerStart: ownerDashboardCall, freshSession });

    // Handle the result and respond appropriately
    if (result.success) {
      if (result.status === 'synchronized') {
        res.json({
          success: true,
          message: 'Agent status synchronized with active session',
          data: {
            memberId: result.memberId,
            sessionName: result.sessionName,
            status: CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE
          }
        } as ApiResponse);
      } else {
        res.json({
          success: true,
          data: {
            memberId: result.memberId,
            sessionName: result.sessionName,
            status: result.status
          },
          message: `Team member ${result.memberName} started successfully`
        } as ApiResponse);
      }
    } else {
      if (result.status === 'already_active') {
        res.status(400).json({
          success: false,
          error: result.error || 'Team member already has an active session'
        } as ApiResponse);
      } else if (result.error?.includes('already')) {
        res.status(400).json({
          success: false,
          error: result.error
        } as ApiResponse);
      } else if (result.errorCode === CLAUDE_STARTUP_CONSTANTS.BLOCKED_ERROR_CODE) {
        // A start the user must unblock (missing credential, first-run setup,
        // CLI not installed) is not a server error: same status and wording
        // as the team start (#805).
        res.status(RUNTIME_STARTUP_CONSTANTS.NONE_STARTED_HTTP_STATUS).json({
          success: false,
          error: `${result.memberName}: ${result.error}`
        } as ApiResponse);
      } else {
        res.status(500).json({
          success: false,
          error: result.error || 'Failed to start team member',
          // Lets the reconciler tell a deferred start (RESOURCE_PRESSURE_CAP)
          // from a broken one (CREW-304).
          ...(result.errorCode ? { code: result.errorCode } : {}),
        } as ApiResponse);
      }
    }
  } catch (error) {
    logger.error('Error starting team member', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to start team member' } as ApiResponse);
  }
}

export async function stopTeamMember(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { teamId, memberId } = req.params;

    // Handle virtual orchestrator team members (not stored in teams.json)
    if (teamId === 'orchestrator') {
      await _stopOrchestratorMember(this, memberId, res);
      return;
    }

    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === teamId);
    if (!team) {
      res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse);
      return;
    }

    const member = team.members.find(m => m.id === memberId);
    if (!member) {
      res.status(404).json({ success: false, error: 'Team member not found' } as ApiResponse);
      return;
    }

    // Use the internal helper function to stop the team member
    const result = await _stopTeamMemberCore(this, team, member, stopSourceOf(req));

    // Handle the result and respond appropriately
    if (result.success) {
      res.json({
        success: true,
        data: {
          memberId: result.memberId,
          status: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE
        },
        message: `Team member ${result.memberName} stopped successfully`
      } as ApiResponse);
    } else {
      res.status(500).json({
        success: false,
        error: result.error || 'Failed to stop team member'
      } as ApiResponse);
    }
  } catch (error) {
    logger.error('Error stopping team member', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to stop team member' } as ApiResponse);
  }
}

export async function reportMemberReady(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { sessionName, role, capabilities, readyAt } = req.body as ReportMemberReadyRequestBody;
    if (!sessionName || !role) { res.status(400).json({ success: false, error: 'sessionName and role are required' } as ApiResponse); return; }
    const teams = await this.storageService.getTeams();
    let memberFound = false;
    for (const team of teams) {
      for (const member of team.members) {
        if (member.sessionName === sessionName) {
          const mutableMember = member as MutableTeamMember;
          mutableMember.readyAt = readyAt || new Date().toISOString();
          mutableMember.capabilities = capabilities || [];
          memberFound = true;
          break;
        }
      }
      if (memberFound) {
        (team as MutableTeam).updatedAt = new Date().toISOString();
        await this.storageService.saveTeam(team);
        break;
      }
    }
    if (!memberFound) { logger.warn('Session not found in any team, but reporting ready anyway', { sessionName }); }
    res.json({ success: true, message: `Agent ${sessionName} reported ready with role ${role}`, data: { sessionName, role, capabilities, readyAt } } as ApiResponse);
  } catch (error) {
    logger.error('Error reporting member ready', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to report member ready' } as ApiResponse);
  }
}

/**
 * Tracks sessions that already received a handoff push this server lifecycle.
 * Prevents duplicate pushes when register_self is called multiple times
 * (e.g. on every heartbeat re-registration or conversation replay).
 */
const handoffPushedSessions = new Set<string>();

/**
 * Fire-and-forget session handoff: pushes session summary and resume notification
 * to the orchestrator after registration. Used by both the orchestrator's own
 * registration path and the virtual-team-member path to avoid duplication.
 *
 * Only fires ONCE per session per server lifecycle. Subsequent register_self
 * calls for the same session are skipped.
 */
/**
 * Clear the handoff guard for a session (call on session destroy/restart
 * so the next registration triggers a fresh handoff push).
 */
export function clearHandoffGuard(sessionName: string): void {
  handoffPushedSessions.delete(sessionName);
}

function fireSessionHandoff(agentRegistrationService: ApiContext['agentRegistrationService'], sessionName: string): void {
  if (handoffPushedSessions.has(sessionName)) {
    logger.debug('Skipping duplicate session handoff (already pushed this lifecycle)', { sessionName });
    return;
  }
  handoffPushedSessions.add(sessionName);

  import('../../services/session/session-handoff.service.js').then(({ SessionHandoffService }) => {
    const handoff = SessionHandoffService.getInstance();
    handoff.pushSessionSummary(agentRegistrationService, sessionName).catch(err => {
      logger.warn('Failed to push session summary on registration', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    handoff.pushResumeNotification(agentRegistrationService, sessionName).catch(err => {
      logger.warn('Failed to push resume notification on registration', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }).catch(() => { /* non-fatal */ });
}

export async function registerMemberStatus(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { sessionName, role, status, registeredAt, memberId, claudeSessionId } = req.body as RegisterMemberStatusRequestBody;

    // Update agent heartbeat (proof of life)
    try {
      await updateAgentHeartbeat(sessionName, memberId, CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE);
    } catch {
      // Continue execution - heartbeat failures shouldn't break registration
    }

    if (!sessionName || !role) {
      res.status(400).json({ success: false, error: 'sessionName and role are required' } as ApiResponse);
      return;
    }

    // Handle orchestrator registration separately
    if (role === 'orchestrator' && sessionName === CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME) {
      try {
        // Sets agentStatus=active AND readyAt, mirroring the regular-member path below.
        await this.storageService.markOrchestratorRegistered(registeredAt);

        // Broadcast orchestrator status change via WebSocket for real-time UI updates
        const terminalGateway = getTerminalGateway();
        if (terminalGateway) {
          terminalGateway.broadcastOrchestratorStatus({
            sessionName,
            agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE,
            workingStatus: CREWLY_CONSTANTS.WORKING_STATUSES.IDLE,
          });
        }

        // NOTE: Orchestrator no longer auto-subscribes to agent lifecycle events.
        // The orchestrator can read team status on-demand via get-agent-status skill
        // instead of receiving push notifications, which become spam with many agents.

        // Architecture Upgrade Phase 6: Standing subscriptions for task workflow events
        // Orchestrator subscribes to task:verified (awareness), task:blocked, task:failed, team:all_tasks_done
        if (eventBusService) {
          const TTL_MINUTES = 60 * 24;
          for (const evtType of ['task:verified', 'task:blocked', 'task:failed', 'team:all_tasks_done'] as const) {
            try {
              eventBusService.subscribe({
                eventType: evtType,
                filter: {},
                subscriberSession: sessionName,
                oneShot: false,
                ttlMinutes: TTL_MINUTES,
              });
            } catch { /* non-fatal */ }
          }
          logger.info('Standing task subscriptions set up for orchestrator', { sessionName });
        }

        res.json({ success: true, message: `Orchestrator ${sessionName} registered as active`, sessionName } as ApiResponse);

        // Fire session handoff (summary + resume notification) after responding
        fireSessionHandoff(this.agentRegistrationService, sessionName);
        return;
      } catch (error) {
        logger.error('Error updating orchestrator status', { error: error instanceof Error ? error.message : String(error) });
        res.status(500).json({ success: false, error: 'Failed to update orchestrator status' } as ApiResponse);
        return;
      }
    }

    // Find the team member to update
    const teams = await this.storageService.getTeams();
    let targetTeamId: string | null = null;
    let targetMemberId: string | null = null;

    for (const team of teams) {
      for (const member of team.members) {
        const matchesId = memberId && member.id === memberId;
        const matchesSession = member.sessionName === sessionName;
        if (matchesId || matchesSession) {
          targetTeamId = team.id;
          targetMemberId = member.id;
          break;
        }
      }
      if (targetTeamId) break;
    }

    // If not found in regular teams, check orchestrator team members (virtual team not in getTeams())
    if (!targetTeamId || !targetMemberId) {
      const orchestratorStatus = await this.storageService.getOrchestratorStatus();
      const inProcessStatus = getInProcessRuntimeStatusMap(this.agentRegistrationService);
      const orchestratorTeam = buildOrchestratorTeam(
        orchestratorStatus?.agentStatus || CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
        orchestratorStatus,
        undefined,
        inProcessStatus
      );
      for (const member of orchestratorTeam.members) {
        const matchesId = memberId && member.id === memberId;
        const matchesSession = member.sessionName === sessionName;
        if (matchesId || matchesSession) {
          // Orchestrator team members are virtual — registration succeeds via heartbeat (already updated above)
          logger.info('registerMemberStatus: found orchestrator team member', { sessionName, memberId: member.id });

          if (claudeSessionId) {
            try {
              const persistence = getSessionStatePersistence();
              persistence.updateSessionId(sessionName, claudeSessionId);
            } catch (persistError) {
              logger.warn('Failed to persist claudeSessionId', { error: persistError instanceof Error ? persistError.message : String(persistError) });
            }
          }

          res.json({ success: true, message: `Agent ${sessionName} registered as active with role ${role}`, data: { sessionName, role, status: CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE, registeredAt: registeredAt || new Date().toISOString() } } as ApiResponse);

          // Fire session handoff for orchestrator virtual team members
          fireSessionHandoff(this.agentRegistrationService, sessionName);
          return;
        }
      }

      logger.warn('registerMemberStatus: agent not found in any team', { sessionName, role, memberId });
      res.status(404).json({ success: false, error: `Agent with sessionName '${sessionName}' not found in any team` } as ApiResponse);
      return;
    }

    const freshTeams = await this.storageService.getTeams();
    const freshTeam = freshTeams.find(t => t.id === targetTeamId);

    if (freshTeam) {
      const freshMember = freshTeam.members.find(m => m.id === targetMemberId) as MutableTeamMember | undefined;
      if (freshMember) {
        freshMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE;
        freshMember.workingStatus = freshMember.workingStatus || CREWLY_CONSTANTS.WORKING_STATUSES.IDLE;
        freshMember.readyAt = registeredAt || new Date().toISOString();
        if (memberId && freshMember.id === memberId && !freshMember.sessionName) {
          freshMember.sessionName = sessionName;
        }
        (freshTeam as MutableTeam).updatedAt = new Date().toISOString();

        await this.storageService.saveTeam(freshTeam);

        // Cold-start capability seeding — if this member's config
        // declares any canonical capabilities (entries containing
        // `:`), write a synthetic 'declared' TaskHistoryEntry so
        // the orchestrator's `recall(capability)` query can find
        // them on day-0, before any real task has run. Non-fatal:
        // a write failure here cannot block registration.
        try {
          const projectPath = process.env.CREWLY_PROJECT_PATH || process.cwd();
          await seedDeclaredCapabilities({
            projectPath,
            member: {
              sessionName: freshMember.sessionName,
              role: freshMember.role,
              teamId: freshTeam.id,
              capabilities: freshMember.capabilities,
            },
            projectMemory: ProjectMemoryService.getInstance(),
          });
        } catch (seedErr) {
          logger.warn('Capability seeding failed (non-fatal)', {
            sessionName,
            error: seedErr instanceof Error ? seedErr.message : String(seedErr),
          });
        }
      }
    }

    // Store claudeSessionId for resume-on-restart support
    if (claudeSessionId) {
      try {
        const persistence = getSessionStatePersistence();
        persistence.updateSessionId(sessionName, claudeSessionId);
      } catch (persistError) {
        // Non-fatal: resume just won't work on next restart
        logger.warn('Failed to persist claudeSessionId', { error: persistError instanceof Error ? persistError.message : String(persistError) });
      }
    }

    // Architecture Upgrade Phase 6: Standing subscriptions for team members
    if (eventBusService && targetTeamId) {
      const TTL_MINUTES = 60 * 24;
      const member = freshTeam?.members.find(m => m.id === targetMemberId);
      const isTeamLead = !!member && !!freshTeam && canMemberDelegate(freshTeam, member);
      try {
        if (isTeamLead) {
          for (const evtType of ['task:done', 'task:blocked', 'task:failed', 'task:needs_clarification'] as const) {
            eventBusService.subscribe({
              eventType: evtType,
              filter: { teamId: targetTeamId },
              subscriberSession: sessionName,
              oneShot: false,
              ttlMinutes: TTL_MINUTES,
            });
          }
          logger.info('Standing task subscriptions set up for team-lead', { sessionName, teamId: targetTeamId });
        } else {
          eventBusService.subscribe({
            eventType: 'task:assigned' as any,
            filter: { sessionName },
            subscriberSession: sessionName,
            oneShot: false,
            ttlMinutes: TTL_MINUTES,
          });
          logger.info('Standing task subscription set up for executor', { sessionName });
        }
      } catch { /* non-fatal */ }
    }

    res.json({ success: true, message: `Agent ${sessionName} registered as active with role ${role}`, data: { sessionName, role, status: CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE, registeredAt: registeredAt || new Date().toISOString() } } as ApiResponse);

    // Push session handoff (summary + resume notification) for orchestrator re-registration
    if (sessionName === ORCHESTRATOR_SESSION_NAME) {
      fireSessionHandoff(this.agentRegistrationService, sessionName);
    }

    // Flush any queued messages for this sub-agent (fire-and-forget after response)
    const subAgentQueue = SubAgentMessageQueue.getInstance();
    if (subAgentQueue.hasPending(sessionName)) {
      const runtimeType = effectiveRuntimeType(sessionName, (freshTeam?.members.find(m => m.id === targetMemberId)?.runtimeType || RUNTIME_TYPES.CLAUDE_CODE) as RuntimeType);
      logger.info('Flushing queued messages', { count: subAgentQueue.getQueueSize(sessionName), sessionName });

      // Fire-and-forget after the response; the shared loop reports which
      // messages actually landed and which went back on the queue.
      void subAgentQueue
        .flush(
          sessionName,
          (data) => this.agentRegistrationService.sendMessageToAgent(sessionName, data, runtimeType),
          SUB_AGENT_QUEUE_CONSTANTS.FLUSH_INTER_MESSAGE_DELAY,
        )
        .catch((err: unknown) => {
          logger.error('Queue flush failed', { sessionName, error: err instanceof Error ? err.message : String(err) });
        });
    }
  } catch (error) {
    logger.error('Error in registerMemberStatus', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to register member status' } as ApiResponse);
  }
}

export async function generateMemberContext(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { teamId, memberId } = req.params;
    const options = req.query as GenerateMemberContextQuery;
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === teamId);
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }
    const member = team.members.find(m => m.id === memberId);
    if (!member) { res.status(404).json({ success: false, error: 'Team member not found' } as ApiResponse); return; }
    const projects = await this.storageService.getProjects();
    const project = projects.find(p => Object.values(p.teams || {}).flat().includes(teamId));
    if (!project) { res.status(404).json({ success: false, error: 'No project found for this team' } as ApiResponse); return; }
    const contextLoader = new (await import('../../services/index.js')).ContextLoaderService(project.path);
    const contextPrompt = await contextLoader.generateContextPrompt(member, {
      includeFiles: options.includeFiles !== 'false',
      includeGitHistory: options.includeGitHistory !== 'false',
      includeTickets: options.includeTickets !== 'false'
    });
    res.json({ success: true, data: { teamId, memberId, memberName: member.name, contextPrompt, generatedAt: new Date().toISOString() } } as ApiResponse);
  } catch (error) {
    logger.error('Error generating member context', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to generate member context' } as ApiResponse);
  }
}

export async function injectContextIntoSession(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { teamId, memberId } = req.params;
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === teamId);
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }
    const member = team.members.find(m => m.id === memberId);
    if (!member) { res.status(404).json({ success: false, error: 'Team member not found' } as ApiResponse); return; }
    const projects = await this.storageService.getProjects();
    const project = projects.find(p => Object.values(p.teams || {}).flat().includes(teamId));
    if (!project) { res.status(404).json({ success: false, error: 'No project found for this team' } as ApiResponse); return; }
    const { ContextLoaderService } = await import('../../services/index.js');
    const contextLoader = new ContextLoaderService(project.path);
    const success = await contextLoader.injectContextIntoSession(member.sessionName, member, this.tmuxService);
    if (!success) { res.status(500).json({ success: false, error: 'Failed to inject context into session' } as ApiResponse); return; }
    res.json({ success: true, data: { teamId, memberId, memberName: member.name, sessionName: member.sessionName, contextInjected: true, injectedAt: new Date().toISOString() } } as ApiResponse);
  } catch (error) {
    logger.error('Error injecting context into session', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to inject context into session' } as ApiResponse);
  }
}

export async function refreshMemberContext(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { teamId, memberId } = req.params;
    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === teamId);
    if (!team) { res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse); return; }
    const member = team.members.find(m => m.id === memberId);
    if (!member) { res.status(404).json({ success: false, error: 'Team member not found' } as ApiResponse); return; }
    const projects = await this.storageService.getProjects();
    const project = projects.find(p => Object.values(p.teams || {}).flat().includes(teamId));
    if (!project) { res.status(404).json({ success: false, error: 'No project found for this team' } as ApiResponse); return; }
    const { ContextLoaderService } = await import('../../services/index.js');
    const contextLoader = new ContextLoaderService(project.path);
    const contextPath = await contextLoader.refreshContext(member);
    res.json({ success: true, data: { teamId, memberId, memberName: member.name, contextPath, refreshedAt: new Date().toISOString() } } as ApiResponse);
  } catch (error) {
    logger.error('Error refreshing member context', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to refresh member context' } as ApiResponse);
  }
}

export async function getTeamActivityStatus(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const now = new Date().toISOString();
    const orchestratorRunning = await this.tmuxService.sessionExists(CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME);
    const teams = await this.storageService.getTeams();
    const memberStatuses: MemberActivityStatus[] = [];
    const teamsToUpdate: Team[] = [];

    // Get current task assignments from the V3 task-pool (single source of
    // truth as of spec 2026-05-06-task-management-v1-deprecation.md). We
    // join V3 WorkItem.target (session name) back to the team member id by
    // walking each team's members — the controller already has `teams`
    // loaded above so this is just an in-memory map build.
    const { TaskPoolService } = await import('../../services/task-pool/task-pool.service.js');
    const { projectWorkItemToInProgressTask } = await import(
      '../../services/v3/work-item-projection.js'
    );
    const pool = TaskPoolService.getInstance();
    const allItems = await pool.getAllItems();
    const activeItems = allItems.filter(
      (wi) => wi.status !== 'cancelled' && wi.status !== 'done',
    );
    const sessionToMemberId = new Map<string, string>();
    for (const t of teams) {
      for (const m of t.members ?? []) {
        if (m.sessionName) sessionToMemberId.set(m.sessionName, m.id);
      }
    }
    const tasksByMember = new Map<string, CurrentTaskInfo>();
    for (const wi of activeItems) {
      if (!wi.target) continue;
      const memberId = sessionToMemberId.get(wi.target);
      if (!memberId) continue;
      const projected = projectWorkItemToInProgressTask(wi);
      tasksByMember.set(memberId, {
        id: projected.id,
        taskName: projected.taskName,
        taskFilePath: projected.taskFilePath,
        assignedAt: projected.assignedAt,
        status: projected.status,
      });
    }

    // What this poll looked at: member id → the session it checked, and the
    // members whose session it found gone. At save time its findings go only
    // to a member that still has that session.
    const polledSessions = new Map<string, string>();
    const sessionsFoundGone = new Set<string>();

    // Process all teams with concurrency limit to prevent overwhelming the system
    const CONCURRENCY_LIMIT = 2; // Reduced to be more conservative
    const MAX_OUTPUT_SIZE = 1024; // Max 1KB per member terminal output

    for (let teamIndex = 0; teamIndex < teams.length; teamIndex += CONCURRENCY_LIMIT) {
      const teamBatch = teams.slice(teamIndex, teamIndex + CONCURRENCY_LIMIT);

      const teamPromises = teamBatch.map(async (team) => {
        let teamUpdated = false;

        for (const member of team.members) {
          const mutableMember = member as MutableTeamMember;
          if (member.agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE && member.sessionName) {
            polledSessions.set(member.id, member.sessionName);
            try {
              // Add timeout to prevent hanging
              const sessionExists = await Promise.race([
                this.tmuxService.sessionExists(member.sessionName),
                new Promise<boolean>((_, reject) =>
                  setTimeout(() => reject(new Error('Session check timeout')), 3000)
                )
              ]);

              if (!sessionExists) {
                sessionsFoundGone.add(member.id);
                mutableMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE;
                mutableMember.workingStatus = CREWLY_CONSTANTS.WORKING_STATUSES.IDLE;
                mutableMember.lastActivityCheck = now;
                // Clear terminal output to prevent memory leak
                delete mutableMember.lastTerminalOutput;
                teamUpdated = true;

                const currentTask = tasksByMember.get(member.id) || null;
                memberStatuses.push({
                  teamId: team.id,
                  teamName: team.name,
                  memberId: member.id,
                  memberName: member.name,
                  role: member.role,
                  sessionName: member.sessionName,
                  agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
                  workingStatus: CREWLY_CONSTANTS.WORKING_STATUSES.IDLE,
                  lastActivityCheck: now,
                  activityDetected: false,
                  currentTask
                });
                continue;
              }

              // Capture terminal output with strict timeout and size limit
              const currentOutput = await Promise.race([
                this.tmuxService.capturePane(member.sessionName, 15), // Reduced from 50 to 15 lines
                new Promise<string>((_, reject) =>
                  setTimeout(() => reject(new Error('Capture timeout')), 2000) // Shorter timeout
                )
              ]).catch(() => ''); // Return empty string on error/timeout

              // Strict size limiting to prevent memory issues
              const trimmedOutput = currentOutput.length > MAX_OUTPUT_SIZE
                ? '...' + currentOutput.substring(currentOutput.length - MAX_OUTPUT_SIZE + 3)
                : currentOutput;

              const previousOutput = mutableMember.lastTerminalOutput || '';
              const activityDetected = trimmedOutput !== previousOutput && trimmedOutput.trim() !== '';
              const newWorkingStatus = activityDetected ? 'in_progress' : CREWLY_CONSTANTS.WORKING_STATUSES.IDLE;

              if (member.workingStatus !== newWorkingStatus) {
                mutableMember.workingStatus = newWorkingStatus;
                teamUpdated = true;
              }

              mutableMember.lastActivityCheck = now;
              // Store only limited output to prevent memory leak
              mutableMember.lastTerminalOutput = trimmedOutput;

              const currentTask = tasksByMember.get(member.id) || null;
              memberStatuses.push({
                teamId: team.id,
                teamName: team.name,
                memberId: member.id,
                memberName: member.name,
                role: member.role,
                sessionName: member.sessionName,
                agentStatus: member.agentStatus,
                workingStatus: newWorkingStatus,
                lastActivityCheck: now,
                activityDetected,
                currentTask
              });

            } catch (error) {
              logger.error('Error checking activity for member', { memberId: member.id, error: error instanceof Error ? error.message : String(error) });
              // Clear terminal output on error to prevent memory leak
              delete mutableMember.lastTerminalOutput;

              const currentTask = tasksByMember.get(member.id) || null;
              memberStatuses.push({
                teamId: team.id,
                teamName: team.name,
                memberId: member.id,
                memberName: member.name,
                role: member.role,
                sessionName: member.sessionName,
                agentStatus: member.agentStatus,
                workingStatus: CREWLY_CONSTANTS.WORKING_STATUSES.IDLE,
                lastActivityCheck: now,
                activityDetected: false,
                error: error instanceof Error ? error.message : String(error),
                currentTask
              });
            }
          } else {
            const currentTask = tasksByMember.get(member.id) || null;
            memberStatuses.push({
              teamId: team.id,
              teamName: team.name,
              memberId: member.id,
              memberName: member.name,
              role: member.role,
              sessionName: member.sessionName || '',
              agentStatus: member.agentStatus || CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
              workingStatus: member.workingStatus || CREWLY_CONSTANTS.WORKING_STATUSES.IDLE,
              lastActivityCheck: mutableMember.lastActivityCheck || now,
              activityDetected: false,
              currentTask
            });
          }
        }

        if (teamUpdated) {
          teamsToUpdate.push(team);
        }
      });

      await Promise.all(teamPromises);
    }

    // Save only teams that were actually updated (more efficient than saving all teams)
    if (teamsToUpdate.length > 0) {
      // The poll took a while (one terminal read per member): write only the
      // fields it produced onto each team as stored now, never the member
      // list it read at the start.
      const savePromises = teamsToUpdate.map(team => this.storageService.updateTeam(team.id, (fresh) => {
        let changed = false;
        for (const polled of team.members as MutableTeamMember[]) {
          const freshMember = fresh.members.find((m) => m.id === polled.id) as MutableTeamMember | undefined;
          if (!freshMember) continue;
          // Only a member the poll looked at, and only while it still has the
          // session that was looked at (not restarted under another one).
          const polledSession = polledSessions.get(polled.id);
          if (polledSession === undefined || freshMember.sessionName !== polledSession) continue;
          // The poll found the session gone: the member is inactive — unless
          // it already left "active" another way (starting again, suspended)
          // while the poll ran, which is then left as it is.
          if (sessionsFoundGone.has(polled.id)) {
            if (freshMember.agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE) {
              freshMember.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE;
            } else if (freshMember.agentStatus !== CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE) {
              continue;
            }
          }
          freshMember.workingStatus = polled.workingStatus;
          if (polled.lastActivityCheck !== undefined) freshMember.lastActivityCheck = polled.lastActivityCheck;
          if (polled.lastTerminalOutput !== undefined) freshMember.lastTerminalOutput = polled.lastTerminalOutput;
          else delete freshMember.lastTerminalOutput;
          changed = true;
        }
        return changed;
      }));
      await Promise.all(savePromises);
    }

    res.json({
      success: true,
      data: {
        orchestrator: { running: orchestratorRunning, sessionName: orchestratorRunning ? CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME : null },
        teams,
        members: memberStatuses,
        checkedAt: now,
        totalMembers: memberStatuses.length,
        totalActiveMembers: memberStatuses.filter(m => m.agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE).length
      }
    } as ApiResponse);

  } catch (error) {
    logger.error('Error checking team activity status', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to check team activity status' } as ApiResponse);
  }
}

export async function updateTeamMemberRuntime(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { teamId, memberId } = req.params;
    const { runtimeType } = req.body as UpdateTeamMemberRuntimeRequestBody;

    if (!runtimeType || typeof runtimeType !== 'string') {
      res.status(400).json({
        success: false,
        error: 'runtimeType is required and must be a string'
      } as ApiResponse);
      return;
    }

    // Validate runtime type
    const validRuntimeTypes = Object.values(RUNTIME_TYPES);
    if (!validRuntimeTypes.includes(runtimeType)) {
      res.status(400).json({
        success: false,
        error: `Invalid runtime type. Must be one of: ${validRuntimeTypes.join(', ')}`
      } as ApiResponse);
      return;
    }

    // Special handling for orchestrator team
    if (teamId === 'orchestrator') {
      // Use the orchestrator-specific runtime update function
      await this.storageService.updateOrchestratorRuntimeType(runtimeType);

      // Get the updated orchestrator status to return
      const orchestratorStatus = await this.storageService.getOrchestratorStatus();
      const updatedMember: TeamMember = {
        id: 'orchestrator-member',
        name: ORCHESTRATOR_WINDOW_NAME,
        sessionName: CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME,
        role: 'orchestrator',
        systemPrompt: brandText('You are the Crewly Orchestrator responsible for coordinating teams and managing project workflows.'),
        agentStatus: orchestratorStatus?.agentStatus || CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
        workingStatus: orchestratorStatus?.workingStatus || CREWLY_CONSTANTS.WORKING_STATUSES.IDLE,
        runtimeType: runtimeType,
        createdAt: orchestratorStatus?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      res.json({
        success: true,
        data: updatedMember,
        message: `Orchestrator runtime updated to ${runtimeType}`
      } as ApiResponse<TeamMember>);
      return;
    }

    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === teamId) as MutableTeam | undefined;
    if (!team) {
      res.status(404).json({
        success: false,
        error: 'Team not found'
      } as ApiResponse);
      return;
    }

    const memberIndex = team.members.findIndex(m => m.id === memberId);
    if (memberIndex === -1) {
      res.status(404).json({
        success: false,
        error: 'Team member not found'
      } as ApiResponse);
      return;
    }

    // Update the member's runtime type
    const updatedMember: MutableTeamMember = {
      ...team.members[memberIndex],
      runtimeType: runtimeType,
      updatedAt: new Date().toISOString()
    };

    recordActivity({
      actor: actorFromRequest(req),
      action: 'team.member.updated',
      target: { type: 'member', id: updatedMember.id, name: updatedMember.name },
      before: { runtimeType: team.members[memberIndex].runtimeType },
      after: { runtimeType },
    });
    team.members[memberIndex] = updatedMember;
    team.updatedAt = new Date().toISOString();

    await this.storageService.saveTeam(team);

    res.json({
      success: true,
      data: updatedMember,
      message: `Team member runtime updated to ${runtimeType}`
    } as ApiResponse<TeamMember>);

  } catch (error) {
    logger.error('Error updating team member runtime', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({
      success: false,
      error: 'Failed to update team member runtime'
    } as ApiResponse);
  }
}

/**
 * Updates team properties like assigned project
 */
export async function updateTeam(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const updates = req.body as UpdateTeamRequestBody;

    if (!id) {
      res.status(400).json({
        success: false,
        error: 'Team ID is required'
      } as ApiResponse);
      return;
    }

    // Handle orchestrator team specially
    if (id === CREWLY_CONSTANTS.AGENT_IDS.ORCHESTRATOR_ID) {
      // Orchestrator is a system team — cannot have a parent
      if (updates.parentTeamId !== undefined && updates.parentTeamId !== null) {
        res.status(400).json({
          success: false,
          error: 'Cannot set parentTeamId on Orchestrator Team — it is a system team'
        } as ApiResponse);
        return;
      }

      // Orchestrator team is virtual and stored separately
      const orchestratorStatus = await this.storageService.getOrchestratorStatus();

      if (!orchestratorStatus) {
        res.status(404).json({
          success: false,
          error: 'Team not found'
        } as ApiResponse);
        return;
      }

      // For orchestrator, we currently cannot update the projectIds
      // because there's no method to save the full orchestrator status
      // Only status updates are supported through updateOrchestratorStatus
      // We'll simulate the update for the response but not persist it

      // The orchestrator team virtual response will include the projects
      // but it won't be persisted until we add the proper storage method

      // Return the virtual orchestrator team structure
      const inProcessStatus = getInProcessRuntimeStatusMap(this.agentRegistrationService);
      const orchestratorTeam = buildOrchestratorTeam(
        orchestratorStatus?.agentStatus || CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
        orchestratorStatus,
        { projectIds: updates.projectIds },
        inProcessStatus
      );

      res.json({
        success: true,
        data: orchestratorTeam,
        message: 'Team updated successfully'
      } as ApiResponse<Team>);
      return;
    }

    // Handle regular teams
    const teams = await this.storageService.getTeams();
    const teamIndex = teams.findIndex(t => t.id === id);

    if (teamIndex === -1) {
      res.status(404).json({
        success: false,
        error: 'Team not found'
      } as ApiResponse);
      return;
    }

    const team = teams[teamIndex] as MutableTeam;
    // Activity log (crewly#881): the shallow team fields before this edit; members are logged by their own handlers.
    const teamBefore: Record<string, unknown> = { ...team, members: undefined, updatedAt: undefined };

    // Update allowed fields
    if (updates.projectIds !== undefined) {
      team.projectIds = updates.projectIds;
    }
    if (updates.name !== undefined) {
      team.name = updates.name;
    }
    if (updates.description !== undefined) {
      team.description = updates.description;
    }
    // Permission level for the team's members: the owner's call (services/agent/permission-level.ts).
    // Only a change is gated: the team form sends the current value back with every save.
    const requestedLevel = (updates as { permissionLevel?: unknown }).permissionLevel;
    if (requestedLevel !== undefined && (requestedLevel || '') !== (team.permissionLevel ?? '')) {
      if (rejectNonOwner(req, res, { success: false, error: 'Only the owner sets a team\'s permission level' })) return;
      const level = requestedLevel;
      if (level && !isPermissionLevel(level)) { res.status(400).json({ success: false, error: 'permissionLevel must be full, ask-risky or ask-all (or empty to follow the global default)' } as ApiResponse); return; }
      if (level) team.permissionLevel = level as AgentPermissionLevel;
      else delete team.permissionLevel;
    }
    // Temporary agent headcount: the owner's call, never an agent's
    // (specs/2026-11-26-temp-members-seat-requests.md).
    if (updates.tempHeadcount !== undefined) {
      if (rejectNonOwner(req, res, { success: false, error: 'Only the owner sets a team\'s temporary headcount. A team lead asks for a permanent seat with request-seat.', code: TEMP_MEMBER_CONSTANTS.ERRORS.INVALID_HEADCOUNT })) return;
      const parsed = parseTempHeadcount(updates.tempHeadcount);
      if (!parsed.ok) { res.status(400).json({ success: false, error: parsed.error, code: TEMP_MEMBER_CONSTANTS.ERRORS.INVALID_HEADCOUNT } as ApiResponse); return; }
      if (parsed.value === undefined) delete team.tempHeadcount;
      else team.tempHeadcount = parsed.value;
    }
    if (updates.hierarchical !== undefined) {
      const wasHierarchical = team.hierarchical === true;
      team.hierarchical = updates.hierarchical;
      if (!updates.hierarchical && wasHierarchical) {
        // Disable hierarchy: clear the member hierarchy fields. Who LEADS
        // the team is not a hierarchy setting (utils/team.utils): the
        // leaders stay leaders and keep their delegation flag. Saving an
        // already non-hierarchical team (the edit modal always sends
        // `hierarchical`) changes nothing.
        const leadIds = new Set(getTeamLeadIds(team));
        for (const m of team.members) {
          (m as any).parentMemberId = undefined;
          (m as any).hierarchyLevel = undefined;
          (m as any).canDelegate = leadIds.has(m.id) ? true : undefined;
          (m as any).subordinateIds = undefined;
        }
      }
    }
    // Support leaderIds update (multi-TL)
    if (updates.leaderIds !== undefined && team.hierarchical) {
      team.leaderIds = updates.leaderIds;
      team.leaderId = updates.leaderIds[0]; // backward compat

      // Set hierarchy fields on each leader
      for (const lid of updates.leaderIds) {
        const leader = team.members.find(m => m.id === lid);
        if (leader) {
          (leader as any).hierarchyLevel = 1;
          (leader as any).canDelegate = true;
        }
      }

      // Workers: any member not in leaderIds and not orchestrator
      const leaderIdSet = new Set(updates.leaderIds);
      const workers = team.members.filter(m => !leaderIdSet.has(m.id) && m.role !== 'orchestrator');
      for (const worker of workers) {
        (worker as any).hierarchyLevel = 2;
        (worker as any).canDelegate = false;
        // Assign to first leader if no parentMemberId already set to a valid leader
        if (!worker.parentMemberId || !leaderIdSet.has(worker.parentMemberId)) {
          (worker as any).parentMemberId = updates.leaderIds[0];
        }
      }

      // Update subordinateIds on each leader
      for (const lid of updates.leaderIds) {
        const leader = team.members.find(m => m.id === lid);
        if (leader) {
          (leader as any).subordinateIds = workers
            .filter(w => w.parentMemberId === lid)
            .map(w => w.id);
        }
      }
    } else if (updates.leaderId !== undefined && team.hierarchical) {
      // Legacy single-leader update path
      team.leaderId = updates.leaderId;
      team.leaderIds = [updates.leaderId]; // keep in sync
      // Wire parent-child relationships for the new leader
      const leader = team.members.find(m => m.id === updates.leaderId);
      if (leader) {
        (leader as any).hierarchyLevel = 1;
        (leader as any).canDelegate = true;
        const workers = team.members.filter(m => m.id !== updates.leaderId && m.role !== 'orchestrator');
        (leader as any).subordinateIds = workers.map(w => w.id);
        for (const worker of workers) {
          (worker as any).parentMemberId = leader.id;
          (worker as any).hierarchyLevel = 2;
          (worker as any).canDelegate = false;
          (worker as any).subordinateIds = [];
        }
      }
    }

    // Update members if provided (from TeamModal edit)
    if (updates.members !== undefined && Array.isArray(updates.members)) {
      for (const memberUpdate of updates.members as TeamMemberUpdate[]) {
        const modelError = validateModelFields(memberUpdate);
        if (modelError) {
          res.status(400).json({ success: false, error: `${memberUpdate.name}: ${modelError}` } as ApiResponse);
          return;
        }
      }
      team.members = await Promise.all(updates.members.map(async (memberUpdate: TeamMemberUpdate) => {
        // Find existing member by name (since the modal doesn't send IDs)
        const existingMember = team.members.find(m => m.name === memberUpdate.name);

        if (existingMember) {
          return {
            ...existingMember,
            name: memberUpdate.name,
            role: memberUpdate.role,
            systemPrompt: memberUpdate.systemPrompt,
            runtimeType: memberUpdate.runtimeType || existingMember.runtimeType,
            // The modal always sends both fields; an empty string clears the override.
            modelId: memberUpdate.modelId === undefined ? existingMember.modelId : (memberUpdate.modelId || undefined),
            reasoningEffort: memberUpdate.reasoningEffort === undefined ? existingMember.reasoningEffort : (memberUpdate.reasoningEffort || undefined),
            avatar: memberUpdate.avatar || existingMember.avatar,
            skillOverrides: memberUpdate.skillOverrides || [],
            excludedRoleSkills: memberUpdate.excludedRoleSkills || [],
            skills: normalizeMemberSkills(memberUpdate.skills ?? existingMember.skills),
            updatedAt: new Date().toISOString()
          } as MutableTeamMember;
        } else {
          // New member
          return {
            id: uuidv4(),
            name: memberUpdate.name,
            role: memberUpdate.role,
            systemPrompt: memberUpdate.systemPrompt,
            agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
            workingStatus: CREWLY_CONSTANTS.WORKING_STATUSES.IDLE,
            runtimeType: memberUpdate.runtimeType || await getDefaultRuntime(),
            ...pickModelFields(memberUpdate),
            avatar: memberUpdate.avatar,
            skillOverrides: memberUpdate.skillOverrides || [],
            excludedRoleSkills: memberUpdate.excludedRoleSkills || [],
            skills: normalizeMemberSkills(memberUpdate.skills),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          } as MutableTeamMember;
        }
      }));
    }

    // #171: Handle archive toggle
    if (updates.archived !== undefined) {
      team.archived = updates.archived;
      (team as MutableTeam).archivedAt = updates.archived ? new Date().toISOString() : undefined;
    }

    // Where other agents file work while the team is paused (owner only;
    // specs/2026-10-04-team-pause.md).
    const requestedRepo = updates.issueRepo === undefined ? undefined : typeof updates.issueRepo === 'string' ? updates.issueRepo.trim() : '';
    if (requestedRepo !== undefined && requestedRepo !== ((team as MutableTeam).issueRepo ?? '')) {
      if (rejectNonOwner(req, res, { success: false, error: 'Only the owner can set a team\'s issue repo' })) return;
      const repo = requestedRepo;
      if (repo && !TEAM_PAUSE_CONSTANTS.ISSUE_REPO_PATTERN.test(repo)) {
        res.status(400).json({ success: false, error: 'issueRepo must look like owner/name (e.g. stevehuang0115/crewly)' } as ApiResponse);
        return;
      }
      if (repo) (team as MutableTeam).issueRepo = repo;
      else delete (team as MutableTeam).issueRepo;
    }

    // #173: Handle org chart fields
    if (updates.mission !== undefined) {
      (team as MutableTeam).mission = updates.mission;
    }
    if (updates.budget !== undefined) {
      (team as MutableTeam).budget = updates.budget;
    }
    if (updates.qualityGate !== undefined) {
      (team as MutableTeam).qualityGate = updates.qualityGate;
    }

    // Handle parentTeamId updates
    if (updates.parentTeamId !== undefined) {
      if (updates.parentTeamId === null) {
        // Explicitly remove parent (make top-level)
        team.parentTeamId = undefined;
      } else {
        // Orchestrator is a system team and cannot be used as a parent
        if (updates.parentTeamId === CREWLY_CONSTANTS.AGENT_IDS.ORCHESTRATOR_ID) {
          res.status(400).json({
            success: false,
            error: 'Cannot use Orchestrator Team as parent — it is a system team'
          } as ApiResponse);
          return;
        }

        // Validate parent team exists and prevent self-reference / circular references
        if (updates.parentTeamId === id) {
          res.status(400).json({
            success: false,
            error: 'A team cannot be its own parent'
          } as ApiResponse);
          return;
        }

        const parentTeam = teams.find(t => t.id === updates.parentTeamId);
        if (!parentTeam) {
          res.status(400).json({
            success: false,
            error: `Parent team with id "${updates.parentTeamId}" not found`
          } as ApiResponse);
          return;
        }

        // Prevent circular reference: parent's parentTeamId must not be this team
        if (parentTeam.parentTeamId === id) {
          res.status(400).json({
            success: false,
            error: 'Circular parent reference detected'
          } as ApiResponse);
          return;
        }

        team.parentTeamId = updates.parentTeamId;
      }
    }

    // Update timestamp
    team.updatedAt = new Date().toISOString();

    await this.storageService.saveTeam(team);
    recordActivity({
      actor: actorFromRequest(req),
      action: 'team.updated',
      target: { type: 'team', id: team.id, name: team.name },
      ...summarizeChange(teamBefore, { ...team, members: undefined, updatedAt: undefined }),
    });

    res.json({
      success: true,
      data: team,
      message: 'Team updated successfully'
    } as ApiResponse<Team>);

  } catch (error) {
    logger.error('Error updating team', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({
      success: false,
      error: 'Failed to update team'
    } as ApiResponse);
  }
}

/**
 * Make a member a lead of its team — `POST /api/teams/:id/lead`
 * `{ memberId | member, mode? }` (specs/2026-09-30-team-lead-rule.md §3).
 *
 * `:id` is the team id or its name; `member` may be the member id, name,
 * session name or agent id. `mode` is `set` (default: the member becomes THE
 * lead) or `add` (one more lead). Works on any team — no hierarchical mode
 * needed. Only the owner (no `X-Agent-Session`) or the orchestrator may call
 * it; agents get 403. The change reaches lead-only prompt modules on the
 * member's next wake.
 *
 * @param req - Express request
 * @param res - Express response: `{ teamId, teamName, leaderIds, lead, previous }`
 */
export async function setTeamLeadHandler(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    // The owner (an owner credential, #999) or the orchestrator; never an
    // unidentified caller.
    const caller = isOwnerCaller(req) ? undefined : readAgentSessionHeader(req);
    if (!isOwnerCaller(req)) {
      if (!caller && getCallerIdentity(req).kind !== 'agent') { sendOwnerAuthRequired(res, req); return; }
      if (caller !== ORCHESTRATOR_SESSION_NAME) {
        res.status(403).json({ success: false, error: 'Only the owner or the orchestrator can change who leads a team' } as ApiResponse);
        return;
      }
    }
    const ref = String(req.params.id ?? '').trim();
    const body = (req.body ?? {}) as { memberId?: unknown; member?: unknown; mode?: unknown };
    const memberRef = String(body.memberId ?? body.member ?? '').trim();
    const mode = (body.mode === undefined ? 'set' : String(body.mode)) as SetTeamLeadMode;
    if (!ref || !memberRef) {
      res.status(400).json({ success: false, error: 'team id and memberId are required' } as ApiResponse);
      return;
    }
    if (!(TEAM_LEAD_CONSTANTS.SET_LEAD_MODES as readonly string[]).includes(mode)) {
      res.status(400).json({ success: false, error: `mode must be one of: ${TEAM_LEAD_CONSTANTS.SET_LEAD_MODES.join(', ')}` } as ApiResponse);
      return;
    }
    if (ref === CREWLY_CONSTANTS.AGENT_IDS.ORCHESTRATOR_ID) {
      res.status(400).json({ success: false, error: 'The Orchestrator Team has no team lead' } as ApiResponse);
      return;
    }

    const teams = await this.storageService.getTeams();
    const lower = ref.toLowerCase();
    const team = teams.find((t) => t.id === ref) ?? teams.find((t) => t.name.toLowerCase() === lower);
    if (!team) {
      res.status(404).json({ success: false, error: `Team not found: ${ref}` } as ApiResponse);
      return;
    }
    const want = memberRef.toLowerCase();
    const member =
      team.members.find((m) => m.id === memberRef) ??
      team.members.find((m) => m.sessionName === memberRef || m.agentId === memberRef || resolveMemberSessionName(team.name, m) === memberRef) ??
      team.members.find((m) => m.name.toLowerCase() === want);
    if (!member) {
      res.status(404).json({ success: false, error: `No member "${memberRef}" on team ${team.name}` } as ApiResponse);
      return;
    }
    if (member.role === ORCHESTRATOR_ROLE) {
      res.status(400).json({ success: false, error: 'The orchestrator cannot lead a team' } as ApiResponse);
      return;
    }

    const result = await applyTeamLead({ storage: this.storageService, team, memberId: member.id, mode, actor: actorFromRequest(req) });
    logger.info('Team lead changed', {
      teamId: team.id,
      teamName: team.name,
      lead: member.name,
      mode,
      before: result.before,
      after: result.after,
      by: caller ?? 'owner',
    });
    const nameOf = (id: string) => team.members.find((m) => m.id === id)?.name ?? id;
    res.json({
      success: true,
      data: {
        teamId: team.id,
        teamName: team.name,
        leaderIds: result.after,
        lead: { id: member.id, name: member.name, session: resolveMemberSessionName(team.name, member) },
        leads: result.after.map(nameOf),
        previous: result.before.map(nameOf),
        changed: result.changed,
      },
      message: result.changed
        ? `${member.name} now leads ${team.name}. Takes effect in their prompt on their next wake.`
        : `${member.name} already leads ${team.name}.`,
    } as ApiResponse);
  } catch (error) {
    logger.error('Error setting team lead', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to set team lead' } as ApiResponse);
  }
}

/**
 * Archive or unarchive a team (#171).
 * POST /:id/archive — sets archived=true.
 * Body: { archived?: boolean } — defaults to true. Pass false to unarchive.
 *
 * Archived teams are excluded from the default GET /teams listing
 * (pass ?includeArchived=true to include them).
 *
 * @param req - Express request with team ID in params
 * @param res - Express response
 */
export async function archiveTeam(this: ApiContext, req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { archived = true } = req.body as { archived?: boolean };

    if (!id) {
      res.status(400).json({ success: false, error: 'Team ID is required' } as ApiResponse);
      return;
    }

    if (id === CREWLY_CONSTANTS.AGENT_IDS.ORCHESTRATOR_ID || id === 'orchestrator') {
      res.status(400).json({ success: false, error: 'Cannot archive the Orchestrator team' } as ApiResponse);
      return;
    }

    const teams = await this.storageService.getTeams();
    const team = teams.find(t => t.id === id) as MutableTeam | undefined;

    if (!team) {
      res.status(404).json({ success: false, error: 'Team not found' } as ApiResponse);
      return;
    }

    team.archived = archived;
    (team as MutableTeam).archivedAt = archived ? new Date().toISOString() : undefined;
    team.updatedAt = new Date().toISOString();

    await this.storageService.saveTeam(team);

    logger.info(`Team ${archived ? 'archived' : 'unarchived'}`, { teamId: id, teamName: team.name });
    recordActivity({ actor: actorFromRequest(req), action: archived ? 'team.archived' : 'team.unarchived', target: { type: 'team', id, name: team.name } });

    res.json({
      success: true,
      data: team,
      message: `Team ${archived ? 'archived' : 'unarchived'} successfully`
    } as ApiResponse<Team>);
  } catch (error) {
    logger.error('Error archiving team', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Failed to archive team' } as ApiResponse);
  }
}
