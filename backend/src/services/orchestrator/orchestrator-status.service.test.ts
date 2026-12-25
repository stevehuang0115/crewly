/**
 * Orchestrator Status Service Tests
 *
 * @module services/orchestrator/orchestrator-status.service.test
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';

// Use a global mock data object that we can configure per-test
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockOrchestratorData: { value: any | null | Error } = { value: null };

// Whether the mock session backend reports the session as existing,
// whether the backend itself is available, and whether child process is alive
const mockSessionState: { exists: boolean; backendAvailable: boolean; childProcessAlive: boolean } = { exists: false, backendAvailable: true, childProcessAlive: false };

// Track calls to updateAgentStatus for assertions
const mockUpdateAgentStatus = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);

// Team members keyed by session name, used by findMemberBySessionName.
// Drives the runtime-type half of the isAgentActive in-process fallback gate.
const mockMembersBySession: Map<string, { runtimeType: string }> = new Map();

// Mock storage service (using path without .js since moduleNameMapper strips it)
jest.mock('../core/storage.service', () => ({
  StorageService: {
    getInstance: () => ({
      getOrchestratorStatus: async () => {
        const data = mockOrchestratorData.value;
        if (data instanceof Error) {
          throw data;
        }
        return data;
      },
      findMemberBySessionName: async (sessionName: string) => {
        const member = mockMembersBySession.get(sessionName);
        return member ? { team: { id: 'team-1' }, member } : null;
      },
      updateAgentStatus: (...args: unknown[]) => mockUpdateAgentStatus(...(args as [])),
    }),
  },
}));

// Mock session backend to control sessionExists behavior
jest.mock('../session/index', () => ({
  getSessionBackendSync: () => {
    if (!mockSessionState.backendAvailable) {
      return null;
    }
    return {
      sessionExists: () => mockSessionState.exists,
      isChildProcessAlive: () => mockSessionState.childProcessAlive,
    };
  },
}));

// Mock the in-process runtime registry (B0 hot-fix path).
// Tracks whether the registry should report a session as active so we can
// exercise the new runtime-aware branch in getOrchestratorStatus.
const mockInProcessRegistryState: { active: boolean } = { active: false };
jest.mock('../agent/crewly-agent/in-process-runtime-registry', () => ({
  isInProcessRuntimeActive: () => mockInProcessRegistryState.active,
}));

// Mock constants module (RUNTIME_TYPES used by orchestrator-status).
jest.mock('../../constants', () => ({
  RUNTIME_TYPES: {
    CLAUDE_CODE: 'claude-code',
    CREWLY_AGENT: 'crewly-agent',
    GEMINI_CLI: 'gemini-cli',
    CODEX_CLI: 'codex-cli',
    ANTIGRAVITY_CLI: 'antigravity-cli',
  },
  // Real values: read by the usage-limit state the status consults.
  RUNTIME_FALLBACK_CONSTANTS: (jest.requireActual('../../constants') as Record<string, unknown>).RUNTIME_FALLBACK_CONSTANTS,
  USAGE_LIMIT_STATE_CONSTANTS: (jest.requireActual('../../constants') as Record<string, unknown>).USAGE_LIMIT_STATE_CONSTANTS,
  // Real values: the text of the start-up-blocked status.
  STARTUP_BLOCK_CONSTANTS: (jest.requireActual('../../constants') as Record<string, unknown>).STARTUP_BLOCK_CONSTANTS,
}));

jest.mock('../core/logger.service.js', () => ({
  LoggerService: {
    getInstance: () => ({
      createComponentLogger: () => ({
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      }),
    }),
  },
}));

// Mock the config module to ensure constants are available
jest.mock('../../../../config/index.js', () => ({
  CREWLY_CONSTANTS: {
    AGENT_STATUSES: {
      INACTIVE: 'inactive',
      STARTING: 'starting',
      STARTED: 'started',
      ACTIVATING: 'activating',
      ACTIVE: 'active',
    },
    SESSIONS: {
      ORCHESTRATOR_NAME: 'crewly-orc',
    },
  },
  WEB_CONSTANTS: {
    PORTS: {
      FRONTEND: 8788,
    },
  },
}));

// Import after mocks are defined
import {
  isOrchestratorActive,
  isAgentActive,
  getOrchestratorStatus,
  getOrchestratorOfflineMessage,
} from './orchestrator-status.service.js';
import { markUsageLimited, resetUsageLimitState } from '../runtime-fallback/usage-limit-state.js';
import { clearStartupBlock, recordStartupBlock, resetStartupBlocksForTesting } from '../agent/startup-block.registry.js';

describe('OrchestratorStatusService', () => {
  /**
   * Helper to create a mock orchestrator status for testing.
   *
   * @param agentStatus - The agent status (active, inactive, activating)
   * @returns A mock orchestrator status object suitable for testing
   */
  function createMockOrchestratorStatus(agentStatus: string): Record<string, unknown> {
    return {
      sessionName: 'crewly-orc',
      agentStatus,
      workingStatus: 'idle',
      runtimeType: 'claude-code',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  beforeEach(() => {
    // Reset mock data to null before each test
    mockOrchestratorData.value = null;
    mockSessionState.exists = false;
    mockSessionState.backendAvailable = true;
    mockSessionState.childProcessAlive = false;
    mockInProcessRegistryState.active = false;
    mockMembersBySession.clear();
    mockUpdateAgentStatus.mockClear();
  });

  afterEach(() => {
    mockOrchestratorData.value = null;
    mockSessionState.exists = false;
    mockSessionState.backendAvailable = true;
    mockSessionState.childProcessAlive = false;
    mockInProcessRegistryState.active = false;
    mockMembersBySession.clear();
    mockUpdateAgentStatus.mockClear();
  });

  describe('isOrchestratorActive', () => {
    it('should return true when orchestrator is active', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active');
      mockSessionState.exists = true;

      const result = await isOrchestratorActive();
      expect(result).toBe(true);
    });

    it('should return false when orchestrator is inactive', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('inactive');

      const result = await isOrchestratorActive();
      expect(result).toBe(false);
    });

    it('should return false when orchestrator is not configured', async () => {
      mockOrchestratorData.value = null;

      const result = await isOrchestratorActive();
      expect(result).toBe(false);
    });

    it('should return false when orchestrator is activating', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('activating');

      const result = await isOrchestratorActive();
      expect(result).toBe(false);
    });

    it('should return false when orchestrator is started but session does not exist', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('started');
      mockSessionState.exists = false;

      const result = await isOrchestratorActive();
      expect(result).toBe(false);
    });

    it('should return true when orchestrator is started and session exists', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('started');
      mockSessionState.exists = true;

      const result = await isOrchestratorActive();
      expect(result).toBe(true);
    });

    it('should return false when orchestrator is starting', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('starting');

      const result = await isOrchestratorActive();
      expect(result).toBe(false);
    });

    it('should return false when active but session does not exist', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active');
      mockSessionState.exists = false;

      const result = await isOrchestratorActive();
      expect(result).toBe(false);
    });

    it('should trust stored active status when session backend is unavailable', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active');
      mockSessionState.backendAvailable = false;

      const result = await isOrchestratorActive();
      expect(result).toBe(true);
    });
  });

  describe('getOrchestratorStatus', () => {
    describe('start-up blocked on the user (Windows host, 2026-11-19)', () => {
      afterEach(() => resetStartupBlocksForTesting());

      it('is not active while blocked, even with a live session whose child runs (it sits on the menu)', async () => {
        mockOrchestratorData.value = createMockOrchestratorStatus('active');
        mockSessionState.exists = true;
        recordStartupBlock('crewly-orc', 'consent_required', 'Claude Code asks to accept Bypass Permissions mode.');

        const result = await getOrchestratorStatus();
        expect(result.isActive).toBe(false);
        expect(result.message).toBe('Orchestrator start-up is waiting on you: Claude Code asks to accept Bypass Permissions mode.');
        expect(result.startupBlocked).toMatchObject({ reason: 'consent_required', message: 'Claude Code asks to accept Bypass Permissions mode.' });
      });

      it('is active again once the block is cleared', async () => {
        mockOrchestratorData.value = createMockOrchestratorStatus('active');
        mockSessionState.exists = true;
        recordStartupBlock('crewly-orc', 'consent_required', 'blocked');
        clearStartupBlock('crewly-orc');

        const result = await getOrchestratorStatus();
        expect(result.isActive).toBe(true);
        expect(result.startupBlocked).toBeUndefined();
      });
    });

    describe('usage-limited orchestrator (2026-10-16 weekly-limit incident)', () => {
      afterEach(() => resetUsageLimitState());

      it('says the orchestrator is out of usage and reports usageLimited instead of "active and ready"', async () => {
        mockOrchestratorData.value = createMockOrchestratorStatus('active');
        mockSessionState.exists = true;
        const resetAt = Date.now() + 8 * 60 * 60 * 1000;
        markUsageLimited({ sessionName: 'crewly-orc', runtime: 'claude-code', ruleId: 'claude.hit_your_limit', resetAt, source: 'menu' });

        const result = await getOrchestratorStatus();
        expect(result.isActive).toBe(true);
        expect(result.message).not.toContain('active and ready');
        expect(result.message).toContain('out of');
        expect(result.message).toContain(new Date(resetAt).toISOString());
        expect(result.usageLimited?.until).toBe(new Date(resetAt).toISOString());
        expect(result.usageLimited?.runtime).toBe('claude-code');
      });

      it('has no usageLimited field when the orchestrator is not limited', async () => {
        mockOrchestratorData.value = createMockOrchestratorStatus('active');
        mockSessionState.exists = true;

        const result = await getOrchestratorStatus();
        expect(result.usageLimited).toBeUndefined();
        expect(result.message).toContain('active and ready');
      });
    });

    it('should return active status with correct message', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active');
      mockSessionState.exists = true;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(true);
      expect(result.agentStatus).toBe('active');
      expect(result.message).toContain('active and ready');
    });

    it('should return activating status with appropriate message', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('activating');

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(result.agentStatus).toBe('activating');
      expect(result.message).toContain('starting up');
    });

    it('should return started status with starting up message when session does not exist', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('started');
      mockSessionState.exists = false;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(result.agentStatus).toBe('started');
      expect(result.message).toContain('starting up');
    });

    it('should return active when started and session exists', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('started');
      mockSessionState.exists = true;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(true);
      expect(result.agentStatus).toBe('active');
      expect(result.message).toContain('active and ready');
    });

    it('should return starting status with starting up message', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('starting');

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(result.agentStatus).toBe('starting');
      expect(result.message).toContain('starting up');
    });

    it('should return inactive status with appropriate message', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('inactive');

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(result.agentStatus).toBe('inactive');
      expect(result.message).toContain('not running');
    });

    it('should handle missing orchestrator status (null)', async () => {
      mockOrchestratorData.value = null;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(result.agentStatus).toBeNull();
      expect(result.message).toContain('not configured');
    });

    it('should handle storage errors gracefully', async () => {
      mockOrchestratorData.value = new Error('Storage error');

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(result.message).toContain('Unable to check');
      expect(result.message).toContain('Storage error');
    });

    it('should use fallback session name when orchestratorStatus has no sessionName', async () => {
      // Simulate orchestratorStatus without sessionName (the root cause of the banner mismatch)
      mockOrchestratorData.value = {
        agentStatus: 'started',
        workingStatus: 'idle',
        runtimeType: 'claude-code',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        // No sessionName field
      };
      mockSessionState.exists = true;

      const result = await getOrchestratorStatus();
      // Should detect the session via the fallback constant and report active
      expect(result.isActive).toBe(true);
      expect(result.agentStatus).toBe('active');
      expect(result.message).toContain('active and ready');
    });

    it('should report not running when sessionName is missing and session does not exist', async () => {
      mockOrchestratorData.value = {
        agentStatus: 'inactive',
        workingStatus: 'idle',
        runtimeType: 'claude-code',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        // No sessionName field
      };
      mockSessionState.exists = false;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(result.message).toContain('not running');
    });

    it('should default to inactive when agentStatus is undefined', async () => {
      // Create a mock status with undefined agentStatus
      const status = createMockOrchestratorStatus('active');
      delete (status as Record<string, unknown>).agentStatus;
      mockOrchestratorData.value = status;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(result.agentStatus).toBe('inactive');
    });

    it('should return false when active but session does not exist', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active');
      mockSessionState.exists = false;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(result.agentStatus).toBe('active');
      expect(result.message).toContain('not running');
    });

    it('should proactively update status to inactive when session is dead', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active');
      mockSessionState.exists = false;

      await getOrchestratorStatus();

      expect(mockUpdateAgentStatus).toHaveBeenCalledWith('crewly-orc', 'inactive');
    });

    it('should not proactively update status when session is alive', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active');
      mockSessionState.exists = true;

      await getOrchestratorStatus();

      expect(mockUpdateAgentStatus).not.toHaveBeenCalled();
    });

    it('should trust stored active status when session backend is unavailable', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active');
      mockSessionState.backendAvailable = false;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(true);
      expect(result.agentStatus).toBe('active');
      expect(result.message).toContain('active and ready');
      expect(mockUpdateAgentStatus).not.toHaveBeenCalled();
    });

    it('should handle updateAgentStatus errors gracefully during cleanup', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active');
      mockSessionState.exists = false;
      mockUpdateAgentStatus.mockRejectedValueOnce(new Error('Storage write error'));

      // Should not throw even when cleanup fails
      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      expect(mockUpdateAgentStatus).toHaveBeenCalledWith('crewly-orc', 'inactive');
    });

    it('should self-heal to active when status is inactive but session and child process are alive', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('inactive');
      mockSessionState.exists = true;
      mockSessionState.childProcessAlive = true;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(true);
      expect(result.agentStatus).toBe('active');
      expect(result.message).toContain('status recovered');
      expect(mockUpdateAgentStatus).toHaveBeenCalledWith('crewly-orc', 'active');
    });

    it('should not self-heal when session exists but child process is not alive', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('inactive');
      mockSessionState.exists = true;
      mockSessionState.childProcessAlive = false;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
      // Should show starting message since session exists but status isn't active
      expect(result.message).toContain('starting up');
    });

    it('should handle self-healing errors gracefully', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('inactive');
      mockSessionState.exists = true;
      mockSessionState.childProcessAlive = true;
      mockUpdateAgentStatus.mockRejectedValueOnce(new Error('Storage write error'));

      // Should still return active even if the storage write fails
      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(true);
      expect(result.agentStatus).toBe('active');
      expect(result.message).toContain('status recovered');
    });
  });

  describe('runtime-aware isActive (B0 hot-fix)', () => {
    /**
     * Build an orchestrator status entry for a Crewly Agent in-process runtime.
     * Mirrors createMockOrchestratorStatus but with `runtimeType: 'crewly-agent'`.
     */
    function createCrewlyAgentStatus(agentStatus: string): Record<string, unknown> {
      return {
        sessionName: 'crewly-orc',
        agentStatus,
        workingStatus: 'idle',
        runtimeType: 'crewly-agent',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    }

    it('reports active when runtime is crewly-agent, PTY check fails, but in-process registry confirms ready', async () => {
      mockOrchestratorData.value = createCrewlyAgentStatus('active');
      mockSessionState.exists = false; // PTY-based check would say "dead"
      mockInProcessRegistryState.active = true; // Registry confirms ready

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(true);
      expect(result.agentStatus).toBe('active');
      expect(result.message).toContain('active and ready');
    });

    it('reports a claude-code stream-json orchestrator active when its runtime is ready', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active'); // claude-code
      mockSessionState.exists = false;
      mockInProcessRegistryState.active = true;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(true);
    });

    it('reports a claude-code orchestrator inactive with no PTY and no ready runtime', async () => {
      mockOrchestratorData.value = createMockOrchestratorStatus('active'); // claude-code
      mockSessionState.exists = false;
      mockInProcessRegistryState.active = false;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
    });

    it('does not use the registry for a runtime that always needs a PTY', async () => {
      mockOrchestratorData.value = { ...createMockOrchestratorStatus('active'), runtimeType: 'codex-cli' };
      mockSessionState.exists = false;
      mockInProcessRegistryState.active = true;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
    });

    it('reports inactive when runtime is crewly-agent but registry has no entry', async () => {
      mockOrchestratorData.value = createCrewlyAgentStatus('inactive');
      mockSessionState.exists = false;
      mockInProcessRegistryState.active = false;

      const result = await getOrchestratorStatus();
      expect(result.isActive).toBe(false);
    });

    it('reports active when in-process runtime exists even without PTY session', async () => {
      // Realistic ESTestNode case: in-process runtime running, no PTY session.
      mockOrchestratorData.value = createCrewlyAgentStatus('active');
      mockSessionState.exists = false;
      mockInProcessRegistryState.active = true;

      const result = await isOrchestratorActive();
      expect(result).toBe(true);
    });

    it('does not proactively mark in-process runtime inactive when PTY check fails', async () => {
      mockOrchestratorData.value = createCrewlyAgentStatus('active');
      mockSessionState.exists = false;
      mockInProcessRegistryState.active = true;

      await getOrchestratorStatus();
      // Should NOT clean up to inactive — runtime is alive in-process.
      expect(mockUpdateAgentStatus).not.toHaveBeenCalled();
    });
  });

  describe('isAgentActive', () => {
    it('should return true when session exists and child process is alive', async () => {
      mockSessionState.exists = true;
      mockSessionState.childProcessAlive = true;

      const result = await isAgentActive('crewly-auditor');
      expect(result).toBe(true);
    });

    it('should return false when session does not exist', async () => {
      mockSessionState.exists = false;
      mockSessionState.childProcessAlive = false;

      const result = await isAgentActive('crewly-auditor');
      expect(result).toBe(false);
    });

    it('should return false when session exists but child process is not alive', async () => {
      mockSessionState.exists = true;
      mockSessionState.childProcessAlive = false;

      const result = await isAgentActive('crewly-auditor');
      expect(result).toBe(false);
    });

    it('should return false when session backend is unavailable', async () => {
      mockSessionState.backendAvailable = false;

      const result = await isAgentActive('crewly-auditor');
      expect(result).toBe(false);
    });

    describe('in-process crewly-agent fallback', () => {
      it('returns true for the orchestrator when it has no PTY session but a ready in-process runtime', async () => {
        // crewly-orc lives in orchestrator.json, not in any team's members array
        mockOrchestratorData.value = {
          sessionName: 'crewly-orc',
          agentStatus: 'active',
          workingStatus: 'idle',
          runtimeType: 'crewly-agent',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        mockSessionState.exists = false; // no PTY session — in-process runtime
        mockInProcessRegistryState.active = true;

        const result = await isAgentActive('crewly-orc');
        expect(result).toBe(true);
      });

      it('returns true for a team member configured as crewly-agent with a ready in-process runtime', async () => {
        mockMembersBySession.set('crewly-product-quinn', { runtimeType: 'crewly-agent' });
        mockSessionState.exists = false;
        mockInProcessRegistryState.active = true;

        const result = await isAgentActive('crewly-product-quinn');
        expect(result).toBe(true);
      });

      it('returns true for a PTY-less antigravity-cli stream-json member when its runtime is ready in the registry', async () => {
        mockMembersBySession.set('crewly-dev-sam', { runtimeType: 'antigravity-cli' });
        mockSessionState.exists = false;
        mockInProcessRegistryState.active = true;

        const result = await isAgentActive('crewly-dev-sam');
        expect(result).toBe(true);
      });

      it('returns true for a PTY-less claude-code stream-json member when its runtime is ready in the registry', async () => {
        mockMembersBySession.set('crewly-product-leo', { runtimeType: 'claude-code' });
        mockSessionState.exists = false;
        mockInProcessRegistryState.active = true;

        expect(await isAgentActive('crewly-product-leo')).toBe(true);
      });

      it('returns false for a claude-code member with no PTY and no ready runtime (stopped or never registered)', async () => {
        mockMembersBySession.set('crewly-product-leo', { runtimeType: 'claude-code' });
        mockSessionState.exists = false;
        mockInProcessRegistryState.active = false;

        expect(await isAgentActive('crewly-product-leo')).toBe(false);
      });

      it('does NOT widen the gate to a runtime that always needs a PTY', async () => {
        mockMembersBySession.set('crewly-product-leo', { runtimeType: 'codex-cli' });
        mockSessionState.exists = false;
        mockInProcessRegistryState.active = true;

        expect(await isAgentActive('crewly-product-leo')).toBe(false);
      });

      it('returns false for a crewly-agent member when the in-process registry has no ready runtime', async () => {
        mockMembersBySession.set('crewly-product-quinn', { runtimeType: 'crewly-agent' });
        mockSessionState.exists = false;
        mockInProcessRegistryState.active = false;

        const result = await isAgentActive('crewly-product-quinn');
        expect(result).toBe(false);
      });

      it('returns false for an unknown session even when the registry reports active', async () => {
        mockSessionState.exists = false;
        mockInProcessRegistryState.active = true;
        mockOrchestratorData.value = null;

        const result = await isAgentActive('session-that-does-not-exist');
        expect(result).toBe(false);
      });

      it('returns true for a crewly-agent runtime when the session backend is entirely unavailable', async () => {
        mockMembersBySession.set('crewly-product-quinn', { runtimeType: 'crewly-agent' });
        mockSessionState.backendAvailable = false;
        mockInProcessRegistryState.active = true;

        const result = await isAgentActive('crewly-product-quinn');
        expect(result).toBe(true);
      });

      it('keeps the PTY path authoritative: a live PTY claude-code agent is active without any registry entry', async () => {
        mockMembersBySession.set('crewly-product-leo', { runtimeType: 'claude-code' });
        mockSessionState.exists = true;
        mockSessionState.childProcessAlive = true;
        mockInProcessRegistryState.active = false;

        const result = await isAgentActive('crewly-product-leo');
        expect(result).toBe(true);
      });
    });
  });

  describe('getOrchestratorOfflineMessage', () => {
    it('should include URL by default', () => {
      const message = getOrchestratorOfflineMessage();
      expect(message).toContain('http://localhost:');
    });

    it('should exclude URL when includeUrl is false', () => {
      const message = getOrchestratorOfflineMessage(false);
      expect(message).not.toContain('http://localhost:');
      expect(message).toContain('dashboard');
    });

    it('should always mention orchestrator is offline', () => {
      const messageWithUrl = getOrchestratorOfflineMessage(true);
      const messageWithoutUrl = getOrchestratorOfflineMessage(false);

      expect(messageWithUrl).toContain('offline');
      expect(messageWithoutUrl).toContain('offline');
    });
  });
});
