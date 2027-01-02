import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { ScheduledDropNoticeService, type ScheduledDropMessage, type NoticeTrigger } from './scheduled-drop-notice.service.js';
import { DIRECT_DELIVERY_CONSTANTS, SCHEDULED_WORK_CONSTANTS } from '../../constants.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import type { Team } from '../../types/index.js';

const team = (member: Record<string, unknown>, over: Record<string, unknown> = {}): Team =>
	({ id: 'team-1', name: 'Ops', members: [{ id: 'm1', name: 'Lee', agentId: 'ops-lee', sessionName: '', ...member }], ...over }) as unknown as Team;

const cronItem = (over: Partial<WorkItem> = {}): WorkItem =>
	({ id: 'w1', type: 'cron_run', status: 'queued', target: 'ops-lee', title: 'Cron: weekly report', description: 'Write the weekly report', metadata: { cronTaskId: 'cron-1' }, ...over }) as WorkItem;

describe('ScheduledDropNoticeService', () => {
	let dir: string;
	let sent: ScheduledDropMessage[];
	let connected: boolean;
	let now: number;
	let teams: Team[];
	let service: ScheduledDropNoticeService;
	let trigger: NoticeTrigger | undefined;

	const make = (): ScheduledDropNoticeService =>
		new ScheduledDropNoticeService({
			notify: async (n) => {
				if (connected) sent.push(n);
				return connected;
			},
			getTeams: async () => teams,
			trigger: () => trigger,
			statePath: path.join(dir, 'state.json'),
			now: () => now,
		});

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), 'drop-notice-'));
		sent = [];
		connected = true;
		now = 1_000_000;
		teams = [team({ dropoutReason: 'manual' })];
		trigger = { type: 'time', createdBy: 'user' };
		service = make();
	});

	afterEach(() => {
		service.stop();
		rmSync(dir, { recursive: true, force: true });
	});

	it('tells the owner once, naming the task, the agent and the reason', async () => {
		await service.dropped(cronItem());
		expect(sent).toHaveLength(1);
		expect(sent[0].message).toBe(
			'"Write the weekly report" for Lee (Ops) was not delivered in time and has been dropped. Reason: the agent was stopped and not started again.',
		);
	});

	it('covers a one-time trigger item', async () => {
		await service.dropped(cronItem({ type: 'delegate', triggerId: 't1', metadata: {} }));
		expect(sent).toHaveLength(1);
	});

	const triggerItem = (): WorkItem => cronItem({ type: 'delegate', triggerId: 't1', metadata: {} });

	it.each<[string, NoticeTrigger]>([
		['an agent', { type: 'time', createdBy: 'agent', createdBySession: 'ops-lee' }],
		['the orchestrator', { type: 'time', createdBy: 'orchestrator', createdBySession: 'crewly-orc' }],
		['delegate-task', { type: 'time', createdBy: 'delegate-task', internal: true }],
	])('does not message the owner about a timer made by %s', async (_who, made) => {
		trigger = made;
		await service.dropped(triggerItem());
		expect(sent).toHaveLength(0);
	});

	it('does not message the owner when the creator is unknown', async () => {
		trigger = undefined;
		await service.dropped(triggerItem());
		expect(sent).toHaveLength(0);
	});

	it('messages the owner for a cron task', async () => {
		trigger = undefined;
		await service.dropped(cronItem());
		expect(sent).toHaveLength(1);
	});

	it('names a start failure over an older manual stop', async () => {
		teams = [team({ dropoutReason: 'manual', lastStartError: { reason: 'runtime not signed in', at: 'x' } })];
		await service.dropped(cronItem());
		expect(sent[0].message).toContain('Reason: the agent failed to start: runtime not signed in.');
	});

	it('does not pile up repeats of the same schedule, also after a restart', async () => {
		await service.dropped(cronItem());
		now += SCHEDULED_WORK_CONSTANTS.NOTICE_REPEAT_MS - 1;
		await make().dropped(cronItem({ id: 'w2' }));
		expect(sent).toHaveLength(1);
		now += 2;
		await make().dropped(cronItem({ id: 'w3' }));
		expect(sent).toHaveLength(2);
	});

	it('keeps a message Slack could not take and sends it later', async () => {
		connected = false;
		await service.dropped(cronItem());
		expect(sent).toHaveLength(0);
		connected = true;
		await make().flush();
		expect(sent).toHaveLength(1);
	});

	it.each([
		[team({}, { paused: { pausedAt: '2027-01-01T00:00:00Z' } }), 'the team is paused'],
		[team({ lastStartError: { reason: 'runtime not signed in', at: 'x' } }), 'the agent failed to start: runtime not signed in'],
		[team({ agentId: 'someone-else' }), 'the agent it was meant for no longer exists'],
	])('names why', async (t, reason) => {
		teams = [t];
		await service.dropped(cronItem());
		expect(sent[0].message).toContain(`Reason: ${reason}.`);
	});

	it('says nothing about delivered work, claimed work or ordinary work', async () => {
		await service.dropped(cronItem({ metadata: { cronTaskId: 'cron-1', [DIRECT_DELIVERY_CONSTANTS.DELIVERED_AT_KEY]: 'x' } }));
		await service.dropped(cronItem({ status: 'running' }));
		await service.dropped(cronItem({ type: 'delegate', metadata: {} }));
		expect(sent).toHaveLength(0);
	});
});
