/**
 * Orchestrator Status Service
 *
 * Provides utilities to check the status of the orchestrator.
 * Used by Chat and Slack services to provide appropriate feedback
 * when the orchestrator is not running.
 *
 * @module services/orchestrator/orchestrator-status.service
 */

import { brand } from '../../../../config/brand.js';
import { StorageService } from '../core/storage.service.js';
import { CREWLY_CONSTANTS, WEB_CONSTANTS } from '../../../../config/index.js';
import { getSessionBackendSync } from '../session/index.js';
import { isInProcessRuntimeActive } from '../agent/crewly-agent/in-process-runtime-registry.js';
import { RUNTIME_TYPES, STARTUP_BLOCK_CONSTANTS, type RuntimeType } from '../../constants.js';
import { describeStartupBlock, startupBlockOf, type StartupBlock } from '../agent/startup-block.registry.js';
import { effectiveRuntimeType } from '../runtime-fallback/effective-runtime.js';
import { usageLimitOf, usageLimitReason, usageLimitedView, type UsageLimitedView } from '../runtime-fallback/usage-limit-state.js';

/** Dashboard URL for user-facing messages */
const DASHBOARD_URL = `http://localhost:${WEB_CONSTANTS.PORTS.FRONTEND}`;

/**
 * Result of an orchestrator status check
 */
export interface OrchestratorStatusResult {
  /** Whether the orchestrator is active and ready to receive messages */
  isActive: boolean;
  /** The current agent status of the orchestrator */
  agentStatus: string | null;
  /** Human-readable status message */
  message: string;
  /**
   * Set while the orchestrator's runtime is out of usage (e.g. Claude Code's
   * weekly limit). `isActive` stays true — the session is running and must
   * not be restarted — but it takes no turn before `until` / `retryAt`.
   */
  usageLimited?: UsageLimitedView;
  /**
   * Set while the orchestrator's last start is blocked on the user (a consent
   * screen, a sign-in, an unknown menu). `isActive` is false even when the
   * session is alive on that screen: it takes no message until the user acts.
   */
  startupBlocked?: StartupBlock;
}

/**
 * The status of a running orchestrator: "active and ready", unless its
 * runtime is out of usage, in which case it says so and until when.
 *
 * @param sessionName - Orchestrator session
 * @param message - Message for the ready case
 * @returns Active status
 */
function activeStatus(sessionName: string, message: string): OrchestratorStatusResult {
  const base = { isActive: true, agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE };
  const limited = usageLimitOf(sessionName);
  if (!limited) return { ...base, message };
  return {
    ...base,
    message: `${usageLimitReason('Orchestrator', limited)}. It is not restarted meanwhile; messages wait in the queue.`,
    usageLimited: usageLimitedView(sessionName),
  };
}

/**
 * Check if the orchestrator is currently active and ready to receive messages.
 *
 * @returns Promise resolving to true if orchestrator is active
 *
 * @example
 * ```typescript
 * if (await isOrchestratorActive()) {
 *   // Safe to send message to orchestrator
 * } else {
 *   // Show user-friendly offline message
 * }
 * ```
 */
export async function isOrchestratorActive(): Promise<boolean> {
  const status = await getOrchestratorStatus();
  return status.isActive;
}

/**
 * Get detailed orchestrator status information.
 *
 * Uses the storageService.getOrchestratorStatus() method which reads the
 * orchestrator data directly from storage (not from the teams array).
 *
 * @returns Promise resolving to status details including active state and message
 *
 * @example
 * ```typescript
 * const status = await getOrchestratorStatus();
 * if (!status.isActive) {
 *   showError(status.message);
 * }
 * ```
 */
export async function getOrchestratorStatus(): Promise<OrchestratorStatusResult> {
  try {
    const storageService = StorageService.getInstance();

    // Use getOrchestratorStatus which reads the orchestrator data directly
    // The orchestrator is stored separately from the teams array
    const orchestratorStatus = await storageService.getOrchestratorStatus();

    // Also check if the PTY session exists - this provides a real-time view
    // of whether the orchestrator is actually running.
    // Use the well-known constant as fallback when sessionName isn't stored,
    // aligning with how the teams controller checks session existence.
    let sessionExists = false;
    let sessionCheckPerformed = false;
    const sessionName = orchestratorStatus?.sessionName || CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME;
    try {
      const sessionBackend = getSessionBackendSync();
      if (sessionBackend && sessionName) {
        sessionExists = sessionBackend.sessionExists(sessionName);
        sessionCheckPerformed = true;
      }
    } catch {
      // Ignore session check errors - fall back to storage-based status
    }

    // Runtime-aware fallback: an in-process runtime (Crewly Agent, or Claude
    // Code / Antigravity in stream-json mode) has no PTY session, so
    // `sessionExists()` returns false. It is alive when the registry holds a
    // ready runtime for it.
    const effectiveOrcRuntime = effectiveRuntimeType(sessionName, orchestratorStatus?.runtimeType ?? '');
    if (!sessionExists
      && runsWithoutPty(effectiveOrcRuntime)
      && sessionName
      && isInProcessRuntimeActive(sessionName)
    ) {
      sessionExists = true;
      sessionCheckPerformed = true;
    }

    if (!orchestratorStatus) {
      return {
        isActive: false,
        agentStatus: null,
        message: 'Orchestrator not configured. Please set up the orchestrator from the Dashboard.',
      };
    }

    const agentStatus = orchestratorStatus.agentStatus || CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE;

    // Last start blocked on the user and not started since: the session may
    // sit alive on its menu, which the checks below would read as "active and
    // ready" (Windows host, 2026-11-19). Say what it waits for instead.
    const startupBlocked = startupBlockOf(sessionName);
    if (startupBlocked) {
      return {
        isActive: false,
        agentStatus,
        message: describeStartupBlock(STARTUP_BLOCK_CONSTANTS.ORCHESTRATOR_SUBJECT, startupBlocked),
        startupBlocked,
      };
    }

    // Orchestrator is active when fully registered via MCP AND the session is
    // confirmed alive (or the session backend was unavailable to check).
    // If the session backend confirmed the session is dead, treat as not active.
    const isRegisteredActive = agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE
      && (!sessionCheckPerformed || sessionExists);

    // Also treat as active when the PTY session exists and the runtime is running
    // ("started" means Claude Code is running). This aligns with the teams controller
    // which uses session existence as ground truth for status.
    const isSessionActive = sessionExists && agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.STARTED;

    if (isRegisteredActive || isSessionActive) {
      return activeStatus(sessionName, 'Orchestrator is active and ready.');
    }

    // Proactive cleanup: if the session backend confirmed the session is dead
    // but stored status says active, update storage to prevent repeated stale checks
    // from other callers (QueueProcessor, dashboard).
    if (sessionCheckPerformed && !sessionExists && agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE) {
      try {
        const storageServiceForCleanup = StorageService.getInstance();
        await storageServiceForCleanup.updateAgentStatus(
          sessionName,
          CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE
        );
      } catch {
        // Best-effort cleanup — don't let it break the status check
      }
    }

    // Provide context-appropriate message based on status
    // Note: STARTED without a live session falls here (session died or config is stale)
    if (agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVATING ||
        agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.STARTING ||
        agentStatus === CREWLY_CONSTANTS.AGENT_STATUSES.STARTED) {
      return {
        isActive: false,
        agentStatus,
        message: 'Orchestrator is starting up. Please wait a moment and try again.',
      };
    }

    // Self-healing: if the session is alive AND has a running child process
    // (e.g. claude), but status says inactive, restore to active.
    // This handles cases where the status got stale due to a transient false
    // positive in exit detection while the runtime was actually still running.
    if (sessionExists && sessionCheckPerformed) {
      let childProcessAlive = false;
      try {
        const sessionBackend = getSessionBackendSync();
        childProcessAlive = !!sessionBackend?.isChildProcessAlive?.(sessionName);
      } catch {
        // Ignore check errors
      }

      if (childProcessAlive) {
        // Best-effort: persist the recovered status but return active regardless
        try {
          const storageServiceForRecovery = StorageService.getInstance();
          await storageServiceForRecovery.updateAgentStatus(
            sessionName,
            CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE
          );
        } catch {
          // Best-effort — don't let persist failure block recovery
        }
        return activeStatus(sessionName, 'Orchestrator is active and ready (status recovered).');
      }
    }

    // If session exists but status is not active/started, it may be initializing
    if (sessionExists) {
      return {
        isActive: false,
        agentStatus,
        message: 'Orchestrator is starting up. Please wait a moment and try again.',
      };
    }

    return {
      isActive: false,
      agentStatus,
      message: 'Orchestrator is not running. Please start the orchestrator from the Dashboard.',
    };
  } catch (error) {
    return {
      isActive: false,
      agentStatus: null,
      message: `Unable to check orchestrator status: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}

/**
 * Whether a runtime type can run as an in-process runtime, with no PTY session.
 * The one list behind both liveness checks in this file.
 *
 * @param runtimeType - The session's effective runtime type
 * @returns True for Crewly Agent, and for Claude Code and Antigravity (stream-json)
 */
function runsWithoutPty(runtimeType: string | undefined): boolean {
  return runtimeType === RUNTIME_TYPES.CREWLY_AGENT
    || runtimeType === RUNTIME_TYPES.ANTIGRAVITY_CLI
    || runtimeType === RUNTIME_TYPES.CLAUDE_CODE;
}

/**
 * Resolve the configured runtime type for a session name.
 *
 * Looks the session up as a team member first, then falls back to the
 * orchestrator record (the orchestrator lives in its own `orchestrator.json`
 * and is not part of any team's `members` array).
 *
 * Only called on the in-process fallback path in {@link isAgentActive}, so
 * the extra storage reads never touch the hot PTY path.
 *
 * @param sessionName - The session name to resolve a runtime type for
 * @returns The configured runtime type, or `undefined` when the session is unknown
 */
async function resolveRuntimeTypeForSession(
  sessionName: string,
): Promise<RuntimeType | undefined> {
  const storageService = StorageService.getInstance();

  const found = await storageService.findMemberBySessionName(sessionName);
  if (found?.member?.runtimeType) {
    return effectiveRuntimeType(sessionName, found.member.runtimeType);
  }

  const orchestrator = await storageService.getOrchestratorStatus();
  const orchestratorSession =
    orchestrator?.sessionName || CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME;
  if (orchestrator && orchestratorSession === sessionName) {
    return orchestrator.runtimeType;
  }

  return undefined;
}

/**
 * Check if a specific agent is currently active.
 *
 * Two liveness paths, checked in order:
 * 1. **PTY path** — the agent's PTY session exists AND its child process (the
 *    AI runtime) is alive. This is the ground truth for agents that launch in
 *    a terminal.
 * 2. **In-process fallback** — Crewly Agent, and Claude Code or Antigravity in
 *    stream-json mode, have no PTY session. The agent is alive when the
 *    in-process registry reports a ready runtime for this session AND its
 *    runtime type can run without a PTY ({@link runsWithoutPty}).
 *
 * The fallback requires BOTH. A session with no registry entry, or whose
 * runtime is not ready (stopped, exited, restarting), reports inactive, so a
 * dead agent cannot claim work from the task pool.
 *
 * The registry probe runs before the storage lookup because it is a
 * synchronous map hit; when it misses (the common case for a genuinely dead
 * PTY agent) no storage I/O happens at all.
 *
 * @param sessionName - The agent's session name to check
 * @returns Promise resolving to true if the agent's runtime is alive
 *
 * @example
 * ```typescript
 * // crewly-orc runs in-process with no PTY session
 * await isAgentActive('crewly-orc'); // true when its runtime is registered and ready
 * ```
 */
export async function isAgentActive(sessionName: string): Promise<boolean> {
  try {
    const sessionBackend = getSessionBackendSync();
    if (sessionBackend && sessionBackend.sessionExists(sessionName)) {
      // Session exists — check if child process (the AI runtime) is alive
      if (sessionBackend.isChildProcessAlive?.(sessionName)) {
        return true;
      }
    }

    // In-process runtimes have no PTY session. Cheap synchronous registry
    // probe first, storage lookup only if it hits.
    if (!isInProcessRuntimeActive(sessionName)) {
      return false;
    }
    const runtimeType = await resolveRuntimeTypeForSession(sessionName);
    return runsWithoutPty(runtimeType);
  } catch {
    return false;
  }
}

/**
 * Get a user-friendly message for when the orchestrator is offline.
 * Useful for Slack and Chat responses.
 *
 * @param includeUrl - Whether to include the dashboard URL in the message
 * @returns A user-friendly offline message
 */
export function getOrchestratorOfflineMessage(includeUrl = true): string {
  const baseMessage = 'The orchestrator is currently offline.';
  if (includeUrl) {
    return brand`${baseMessage} Please start it from the Crewly dashboard at ${DASHBOARD_URL}`;
  }
  return brand`${baseMessage} Please start it from the Crewly dashboard.`;
}
