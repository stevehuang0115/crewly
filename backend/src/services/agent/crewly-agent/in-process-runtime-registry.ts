/**
 * In-Process Runtime Registry
 *
 * Module-level registry that tracks active in-process Crewly Agent runtimes
 * by session name. Provides a lightweight lookup mechanism for callers (such
 * as `orchestrator-status.service.ts`) that need to determine whether an
 * in-process runtime is alive without holding a reference to the
 * `AgentRegistrationService` instance.
 *
 * Why this exists (B0 hot-fix):
 * The PTY-based `sessionExists()` check returns `false` for in-process
 * Crewly Agent runtimes because they have no PTY session. Before this
 * registry, the orchestrator-status service had no runtime-aware fallback,
 * so `isActive` would report `false` for healthy in-process orchestrators
 * — causing SlackBridge to incorrectly route messages to the offline path.
 *
 * The `AgentRegistrationService` already maintains an internal
 * `inProcessRuntimes` map for in-process runtime routing. This module
 * mirrors that knowledge at module scope so any caller can probe runtime
 * health without a service-locator dance.
 *
 * @module services/agent/crewly-agent/in-process-runtime-registry
 */

import type { RuntimeType } from '../../../constants.js';
import type { AgentRunResult } from './types.js';

/**
 * Common lifecycle & message-handling surface shared by non-PTY runtimes
 * registered in the in-process runtime registry (Crewly Agent external worker
 * and Antigravity CLI stream-json subprocess).
 */
export interface InProcessRuntimeHandle {
  /** Runtime type owned by this handle (defaults to `crewly-agent` when omitted). */
  readonly runtimeType?: RuntimeType;
  /** Child OS process PID, when backed by a subprocess (#1024 caller identity). */
  readonly childPid?: number;
  /** Whether the runtime is initialized and able to accept messages. */
  isReady(): boolean;
  /** Whether the runtime currently has at least one in-flight turn. */
  isBusy?(): boolean;
  /** Send a user message / turn and resolve with the structured result. */
  handleMessage(message: string, metadata?: Record<string, string>): Promise<AgentRunResult>;
  /** Terminate the runtime and release its resources. */
  shutdown(): void;
}

/**
 * Module-level registry of active in-process runtimes keyed by session name.
 *
 * Mirrors `AgentRegistrationService.inProcessRuntimes`. Both maps must stay
 * in sync — `AgentRegistrationService` writes to this registry whenever it
 * registers/unregisters a runtime.
 */
const registry: Map<string, InProcessRuntimeHandle> = new Map();

/**
 * Register an in-process / non-PTY agent runtime.
 *
 * Called by `AgentRegistrationService` after runtime initialization succeeds.
 * If a runtime is already registered for the same session, it is replaced —
 * the old reference is discarded but not shut down (the caller is responsible
 * for the lifecycle).
 *
 * @param sessionName - Session name owning the runtime (e.g. 'crewly-orc')
 * @param runtime - The initialized InProcessRuntimeHandle instance
 *
 * @example
 * ```typescript
 * registerInProcessRuntime('crewly-orc', runtime);
 * ```
 */
export function registerInProcessRuntime(
  sessionName: string,
  runtime: InProcessRuntimeHandle,
): void {
  registry.set(sessionName, runtime);
}

/**
 * Unregister an in-process runtime by session name.
 *
 * Called when a runtime is shut down or the session is destroyed.
 * Idempotent — safe to call when the session is not registered.
 *
 * @param sessionName - Session name to remove
 * @returns True if a runtime was removed, false if none was registered
 */
export function unregisterInProcessRuntime(sessionName: string): boolean {
  return registry.delete(sessionName);
}

/**
 * Look up an in-process runtime by session name.
 *
 * @param sessionName - Session name to look up
 * @returns The InProcessRuntimeHandle if registered, undefined otherwise
 */
export function getInProcessRuntime(
  sessionName: string,
): InProcessRuntimeHandle | undefined {
  return registry.get(sessionName);
}

/**
 * Check whether an in-process runtime exists and is ready to handle
 * messages for the given session.
 *
 * Returns `true` only when both:
 * - A runtime is registered for the session
 * - The runtime's `isReady()` returns `true`
 *
 * This is the function callers should use when answering "is this
 * session alive?" — it correctly handles both the worker-process and
 * direct in-process modes of `CrewlyAgentExternalRuntimeService`.
 *
 * @param sessionName - Session name to check
 * @returns True when the runtime exists and is ready
 */
export function isInProcessRuntimeActive(sessionName: string): boolean {
  const runtime = registry.get(sessionName);
  if (!runtime) {
    return false;
  }
  try {
    return runtime.isReady();
  } catch {
    // Defensive: a misbehaving isReady() must not break callers.
    return false;
  }
}

/**
 * Child pid → session name for the registered runtimes that have a live
 * child process (#1024: the process-tree identity check treats a call from
 * a Crewly Agent child as that session's).
 *
 * @returns Map (empty when none)
 */
export function inProcessRuntimePids(): Map<number, string> {
  const out = new Map<number, string>();
  for (const [session, runtime] of registry) {
    try {
      const pid = (runtime as { childPid?: number }).childPid;
      if (typeof pid === 'number' && pid > 1) out.set(pid, session);
    } catch {
      /* a misbehaving runtime is skipped */
    }
  }
  return out;
}

/**
 * Reset the registry. Test-only helper.
 *
 * Leaves any actually-running runtimes untouched — only clears the
 * registry's bookkeeping. Production code must never call this.
 *
 * @internal
 */
export function _resetInProcessRuntimeRegistryForTesting(): void {
  registry.clear();
}

/**
 * Get the current registry size. Test-only helper.
 *
 * @returns Number of registered runtimes
 * @internal
 */
export function _getInProcessRuntimeRegistrySize(): number {
  return registry.size;
}
