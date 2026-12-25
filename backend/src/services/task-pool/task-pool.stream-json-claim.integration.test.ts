/**
 * A Claude Code stream-json agent has no PTY session. This runs the claim path
 * with the real liveness probe and the real in-process runtime registry.
 *
 * @module services/task-pool/task-pool.stream-json-claim.integration.test
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { TaskPoolService } from './task-pool.service.js';
import { PoolStorage } from './pool-storage.js';
import { isAgentActive } from '../orchestrator/orchestrator-status.service.js';
import {
  registerInProcessRuntime,
  unregisterInProcessRuntime,
  _resetInProcessRuntimeRegistryForTesting,
  type InProcessRuntimeHandle,
} from '../agent/crewly-agent/in-process-runtime-registry.js';
import { createWorkItem } from '../../types/v2/work-item.types.js';
import { RUNTIME_TYPES } from '../../constants.js';

const SESSION = 'ce-otto-member-1';

jest.mock('../core/storage.service', () => ({
  StorageService: {
    getInstance: () => ({
      findMemberBySessionName: async () => ({ team: { id: 't' }, member: { runtimeType: 'claude-code' } }),
      getOrchestratorStatus: async () => null,
    }),
  },
}));

/** Stream-json agents have no terminal session. */
jest.mock('../session/index', () => ({
  getSessionBackendSync: () => ({ sessionExists: () => false, isChildProcessAlive: () => false }),
}));

/** Registry handle whose readiness the test controls. */
function handle(ready: () => boolean): InProcessRuntimeHandle {
  return { isReady: ready } as unknown as InProcessRuntimeHandle;
}

describe('claim path for a claude-code stream-json agent', () => {
  let tempDir: string;
  let service: TaskPoolService;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stream-claim-'));
    service = new TaskPoolService(new PoolStorage({ dataDir: tempDir }));
    service.setIsAgentActive(isAgentActive);
    await service.addToPool(createWorkItem({ type: 'delegate', owner: 'agent', title: 'task', target: SESSION }));
  });

  afterEach(async () => {
    _resetInProcessRuntimeRegistryForTesting();
    TaskPoolService.resetInstance();
    await service.destroy();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('claims when the runtime is registered and ready', async () => {
    expect(RUNTIME_TYPES.CLAUDE_CODE).toBe('claude-code');
    registerInProcessRuntime(SESSION, handle(() => true));

    const result = await service.claimFromPool(SESSION);

    expect(result?.workItem.status).toBe('running');
  });

  it.each([
    ['never registered', (): void => undefined],
    ['unregistered after a stop', (): void => {
      registerInProcessRuntime(SESSION, handle(() => true));
      unregisterInProcessRuntime(SESSION);
    }],
    ['registered but not ready (process exited)', (): void => {
      registerInProcessRuntime(SESSION, handle(() => false));
    }],
  ])('refuses the claim when the runtime is %s', async (_label, arrange) => {
    arrange();

    expect(await service.claimFromPool(SESSION)).toBeNull();
    expect((await service.getPoolStatus()).byStatus.queued).toBe(1);
  });
});
