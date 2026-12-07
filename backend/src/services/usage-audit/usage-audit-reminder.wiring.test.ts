/**
 * Tests for the reminder wiring: delivery to a running vs a stopped lead,
 * and the on/off switch.
 */

import { createReminderDelivery, remindersEnabled, type ReminderDeliveryDeps } from './usage-audit-reminder.wiring.js';

function deps(running: boolean, result = { success: true }) {
	const calls: string[] = [];
	const d: ReminderDeliveryDeps = {
		isRunning: () => running,
		send: jest.fn(async (s: string) => {
			calls.push(`send ${s}`);
			return result;
		}),
		enqueue: jest.fn((s: string, _t: string, key: string) => {
			calls.push(`enqueue ${s} ${key}`);
		}),
		noteTurn: jest.fn((s: string) => {
			calls.push(`note ${s}`);
		}),
		withMeta: jest.fn(<T,>(s: string, _t: string, key: string, fn: () => T): T => {
			calls.push(`meta ${s} ${key}`);
			return fn();
		}),
	};
	return { d, calls };
}

describe('createReminderDelivery', () => {
	it('delivers to a running lead as a system turn, with the supersede key for a held copy', async () => {
		const { d, calls } = deps(true);
		expect(await createReminderDelivery(d)('ce-owen', '[USAGE AUDIT] x', 'usage-audit:t')).toBe(true);
		expect(calls).toEqual(['note ce-owen', 'meta ce-owen usage-audit:t', 'send ce-owen']);
		expect(d.enqueue).not.toHaveBeenCalled();
	});

	it('counts a held (queued) delivery as delivered and a failure as not', async () => {
		expect(await createReminderDelivery(deps(true, { success: false, queued: true } as never).d)('a', 't', 'k')).toBe(true);
		expect(await createReminderDelivery(deps(true, { success: false }).d)('a', 't', 'k')).toBe(false);
	});

	it('queues for a stopped lead and does not start it', async () => {
		const { d, calls } = deps(false);
		expect(await createReminderDelivery(d)('ce-owen', 't', 'usage-audit:t')).toBe(true);
		expect(calls).toEqual(['enqueue ce-owen usage-audit:t']);
	});
});

describe('remindersEnabled', () => {
	it('is on by default, off by setting, and the env switch wins', () => {
		expect(remindersEnabled({}, undefined)).toBe(true);
		expect(remindersEnabled({}, false)).toBe(false);
		expect(remindersEnabled({ CREWLY_USAGE_AUDIT_REMINDERS: '0' }, true)).toBe(false);
		expect(remindersEnabled({ CREWLY_USAGE_AUDIT_REMINDERS: 'false' }, undefined)).toBe(false);
		expect(remindersEnabled({ CREWLY_USAGE_AUDIT_REMINDERS: '1' }, true)).toBe(true);
	});
});
