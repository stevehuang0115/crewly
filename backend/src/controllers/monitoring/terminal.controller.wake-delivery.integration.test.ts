/**
 * A delegation to a stopped agent: the brief waits on the agent's queue while
 * it starts. The real dispatcher, queue, controller and undelivered-delegation
 * finder run here; only storage, the pool, the session and the waker are faked.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Request, Response } from 'express';
import * as terminalController from './terminal.controller.js';
import { SubAgentMessageQueue } from '../../services/messaging/sub-agent-message-queue.service.js';
import { WorkItemDispatchSubscriber } from '../../services/v3/workitem-dispatch.subscriber.js';
import { findUndeliveredDelegations } from '../../services/reconciler/undelivered-delegation-notice.js';
import { resetOfflineAgentWakes, setOfflineAgentWaker } from '../../services/messaging/offline-agent-message.js';
import { createWorkItem, type WorkItem } from '../../types/v2/work-item.types.js';

const TARGET = 'ce-team-wren-1';
const LEAD = 'ce-team-lead-1';

const items = new Map<string, WorkItem>();
jest.mock('../../services/task-pool/task-pool.service.js', () => ({
	TaskPoolService: {
		getInstance: () => ({
			findWorkItem: async (id: string) => items.get(id) ?? null,
			mergeItemMetadata: async (id: string, patch: Record<string, unknown>) => {
				const wi = items.get(id)!;
				items.set(id, { ...wi, metadata: { ...wi.metadata, ...patch } });
			},
		}),
	},
}));

jest.mock('../../services/core/storage.service.js', () => ({
	StorageService: {
		getInstance: () => ({
			findMemberBySessionName: async (name: string) => ({
				team: { id: 't', members: [{ sessionName: 'ce-team-lead-1', agentStatus: 'active' }] },
				member: { id: name, name, sessionName: name, agentStatus: 'inactive' },
			}),
		}),
	},
}));

// No live session for anyone: the target is stopped.
jest.mock('../../services/session/index.js', () => ({
	getSessionBackendSync: () => ({ getSession: () => null, sessionExists: () => false }),
	getSessionBackend: async () => ({ getSession: () => null, sessionExists: () => false }),
	createSessionCommandHelper: jest.fn(),
}));

jest.mock('../../services/agent/fresh-task-conversation.service.js', () => ({
	FreshTaskConversationService: { getInstance: () => ({ prepareForTask: async () => ({ cleared: false }) }) },
	freshConversationNote: () => '',
}));

describe('delegation to a stopped agent: the queued brief', () => {
	let storePath: string;
	let queue: SubAgentMessageQueue;
	let wi: WorkItem;
	let brief: string;

	const undelivered = (): string[] =>
		findUndeliveredDelegations([...items.values()], Date.parse(wi.createdAt) + 10 * 60_000).map((d) => d.workItem.id);
	const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

	const deliver = async (): Promise<number> => {
		let status = 200;
		const res: { status: jest.Mock; json: jest.Mock } = {
			status: jest.fn((code: number): unknown => {
				status = code;
				return res;
			}),
			json: jest.fn(() => res),
		};
		const req = {
			params: { sessionName: TARGET },
			headers: { 'x-agent-session': LEAD },
			body: { message: brief, workItemId: wi.id },
		};
		await terminalController.deliverMessage.call(
			{ agentRegistrationService: { sendMessageToAgent: jest.fn(), getInProcessRuntime: () => null } } as never,
			req as unknown as Request,
			res as unknown as Response,
		);
		return status;
	};

	beforeEach(() => {
		SubAgentMessageQueue.resetInstance();
		WorkItemDispatchSubscriber.resetInstance();
		resetOfflineAgentWakes();
		setOfflineAgentWaker(async () => ({ success: true }));
		storePath = path.join(os.tmpdir(), `wake-delivery-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
		queue = SubAgentMessageQueue.getInstance(storePath);
		const dispatcher = WorkItemDispatchSubscriber.getInstance();
		// The wiring of index.ts: a queued brief gets its hand-over at delivery.
		queue.setHandOverPreparer((session, id, data) => terminalController.prepareWorkItemHandOver(session, id, data));
		wi = { ...createWorkItem({ type: 'delegate', owner: 'agent', title: 'task', target: TARGET }), metadata: { delegatedBy: LEAD } };
		brief = `WorkItem ${wi.id} — do the thing`;
		items.clear();
		items.set(wi.id, wi);
		expect(dispatcher.isDelivered(wi.id, TARGET)).toBe(false);
	});

	afterEach(() => {
		setOfflineAgentWaker(null);
		queue.setHandOverPreparer(null);
		fs.rmSync(storePath, { force: true });
	});

	it('is written once when the agent is up, marks the item delivered, and no review fires', async () => {
		expect(await deliver()).toBe(202);
		// Still only queued: not delivered yet.
		await settle();
		expect(undelivered()).toEqual([wi.id]);

		const written: string[] = [];
		await queue.flush(TARGET, async (data) => {
			written.push(data);
			return { success: true };
		});
		await settle();

		expect(written).toHaveLength(1);
		expect(written[0]).toContain('do the thing');
		expect(items.get(wi.id)!.metadata?.deliveredTo).toBe(TARGET);
		expect(items.get(wi.id)!.metadata?.deliveredAt).toBeTruthy();
		expect(WorkItemDispatchSubscriber.getInstance().isDelivered(wi.id, TARGET)).toBe(true);
		expect(undelivered()).toEqual([]);
	});

	it('a write that is held keeps the key, and the next flush delivers it', async () => {
		await deliver();
		await queue.flush(TARGET, async () => ({ success: false, error: 'not ready' }));
		await settle();
		const dispatcher = WorkItemDispatchSubscriber.getInstance();
		// The dispatcher must not push a second copy while the brief waits.
		expect(dispatcher.isHeldForQueuedBrief(wi.id, TARGET)).toBe(true);
		expect(undelivered()).toEqual([wi.id]);

		const written: string[] = [];
		await queue.flush(TARGET, async (data) => {
			written.push(data);
			return { success: true };
		});
		await settle();
		expect(written).toHaveLength(1);
		expect(undelivered()).toEqual([]);
	});

	it('a brief that never arrives is still reported', async () => {
		await deliver();
		await settle();
		expect(undelivered()).toEqual([wi.id]);
	});

	it('is dropped if the dispatcher delivered the task from its own notice meanwhile', async () => {
		await deliver();
		WorkItemDispatchSubscriber.getInstance().noteDeliveredFromQueue(wi.id, TARGET);
		const written: string[] = [];
		await queue.flush(TARGET, async (data) => {
			written.push(data);
			return { success: true };
		});
		expect(written).toEqual([]);
	});
});
