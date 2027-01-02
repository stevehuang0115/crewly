/**
 * CREW-2271 reproduction: a due scheduled item for a stopped member whose
 * session name is blank was never woken for, and expired unnoticed.
 */
const pool = {
	getAllItems: jest.fn(),
	getActiveClaims: jest.fn(async () => []),
	findWorkItem: jest.fn(),
	updateItemStatus: jest.fn(),
};
const storage = { getTeams: jest.fn(), getOrchestratorStatus: jest.fn(async () => null) };

jest.mock('../task-pool/task-pool.service.js', () => ({ TaskPoolService: { getInstance: () => pool } }));
jest.mock('../core/storage.service.js', () => ({ StorageService: { getInstance: () => storage } }));

import { LiveReconcilerDataProvider } from './reconciler-data-provider.js';
import { detectTTLExpiredWorkItems, detectUnclaimedTasks } from './reconcile-rules.js';
import { resetOwnerStoppedForTesting } from '../agent/owner-stopped.registry.js';
import { syncPausedTeams, resetTeamPauseRegistryForTesting } from '../team/team-pause.registry.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';

const HOUR = 60 * 60 * 1000;
const item = (over: Partial<WorkItem>): WorkItem =>
	({
		id: 'cron-1-slot', type: 'cron_run', owner: 'orchestrator', status: 'queued', target: 'ops-lee', title: 'Cron: weekly report',
		createdAt: new Date(Date.now() - HOUR).toISOString(), metadata: { source: 'cron', cronTaskId: 'cron-1' }, retryCount: 0, maxRetries: 3, ...over,
	}) as WorkItem;
const member = (over: Record<string, unknown>): Record<string, unknown> => ({
	id: 'm1', name: 'Lee', role: 'team-leader', agentId: 'ops-lee', sessionName: '', agentStatus: 'inactive', updatedAt: new Date().toISOString(), ...over,
});

describe('scheduled work for a stopped member (CREW-2271)', () => {
	let provider: LiveReconcilerDataProvider;

	const wakes = async (items: WorkItem[], m: Record<string, unknown>, teamId = 'team-1'): Promise<string[]> => {
		pool.getAllItems.mockResolvedValue(items);
		storage.getTeams.mockResolvedValue([{ id: teamId, name: 'Ops', members: [m] }]);
		const health = await provider.getAgentHealthMap();
		return detectUnclaimedTasks(items, health).wakeActions.map((a) => `${a.strategy}:${a.agentSessionName}`);
	};

	beforeEach(() => {
		jest.clearAllMocks();
		resetOwnerStoppedForTesting();
		provider = new LiveReconcilerDataProvider();
	});

	afterEach(() => resetTeamPauseRegistryForTesting());

	it('starts the agent for a recurring (cron) item after its session name was blanked', async () => {
		expect(await wakes([item({})], member({}))).toEqual(['start:ops-lee']);
	});

	it('starts the agent for a one-time (trigger) item', async () => {
		expect(await wakes([item({ type: 'delegate', triggerId: 't1', metadata: {} })], member({}))).toEqual(['start:ops-lee']);
	});

	it('starts an idle-stopped agent, which keeps its session name', async () => {
		expect(await wakes([item({})], member({ sessionName: 'ops-lee', dropoutReason: 'idle_exit' }))).toEqual(['start:ops-lee']);
	});

	it('tries again after a failed start', async () => {
		expect(await wakes([item({})], member({ lastStartError: { reason: 'boom', at: 'x' } }))).toEqual(['start:ops-lee']);
	});

	it('does not start an agent stopped and not asked to start since, also after a restart', async () => {
		expect(await wakes([item({})], member({ dropoutReason: 'manual' }))).toEqual([]);
	});

	it('does not start an agent of a paused team', async () => {
		syncPausedTeams([{ id: 'team-1', name: 'Ops', paused: { pausedAt: new Date().toISOString() }, members: [member({})] } as never]);
		expect(await wakes([item({})], member({}))).toEqual([]);
	});

	it('leaves ordinary queued work for a stopped member as before', async () => {
		expect(await wakes([item({ type: 'delegate', metadata: {} })], member({}))).toEqual([]);
	});

	it('hands the item the TTL drops to the listener, as it was', async () => {
		const stored = item({ createdAt: new Date(Date.now() - 25 * HOUR).toISOString() });
		pool.findWorkItem.mockResolvedValue(stored);
		pool.updateItemStatus.mockImplementation(async () => {
			stored.status = 'cancelled';
		});
		const listener = jest.fn(async () => {});
		provider.setExpiredWorkItemListener(listener);
		const [correction] = detectTTLExpiredWorkItems([stored]).corrections;
		await provider.applyCorrection(correction);
		expect(listener).toHaveBeenCalledWith(expect.objectContaining({ id: 'cron-1-slot', status: 'queued' }));
	});
});
