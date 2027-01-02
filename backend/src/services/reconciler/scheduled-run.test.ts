import { mayStartForSchedule, scheduleKeyOf } from './scheduled-run.js';
import { markOwnerStopped, resetOwnerStoppedForTesting } from '../agent/owner-stopped.registry.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';

const wi = (over: Partial<WorkItem>): WorkItem => ({ id: 'w1', type: 'delegate', status: 'queued', ...over }) as WorkItem;

describe('scheduleKeyOf', () => {
	it('keys a cron run by its cron task (recurring)', () => {
		expect(scheduleKeyOf(wi({ type: 'cron_run', metadata: { cronTaskId: 'cron-1' } }))).toBe('cron:cron-1');
	});

	it('keys a time trigger item by its trigger (one-time)', () => {
		expect(scheduleKeyOf(wi({ triggerId: 't1' }), () => 'time')).toBe('trigger:t1');
		// A fired one-time trigger may be gone already.
		expect(scheduleKeyOf(wi({ triggerId: 't1' }), () => undefined)).toBe('trigger:t1');
	});

	it('leaves out event watchers, chores and ordinary work', () => {
		expect(scheduleKeyOf(wi({ triggerId: 't1' }), () => 'signal')).toBeNull();
		expect(scheduleKeyOf(wi({ type: 'cron_run', metadata: { autoCreated: true } }))).toBeNull();
		expect(scheduleKeyOf(wi({}))).toBeNull();
	});
});

describe('mayStartForSchedule', () => {
	afterEach(() => resetOwnerStoppedForTesting());

	it.each([undefined, 'idle_exit', 'idle_exit_pressure', 'crash', 'startup_timeout', 'update_exit'] as const)(
		'starts a member that dropped out with %s',
		(dropoutReason) => {
			expect(mayStartForSchedule({ dropoutReason }, 'a1')).toBe(true);
		},
	);

	it.each(['manual', 'invalid_role', 'loop_detected'] as const)('leaves a %s stop alone', (dropoutReason) => {
		expect(mayStartForSchedule({ dropoutReason }, 'a1')).toBe(false);
	});

	it('leaves a member with a standing stop mark alone', () => {
		markOwnerStopped('a1');
		expect(mayStartForSchedule({}, 'a1')).toBe(false);
	});
});
