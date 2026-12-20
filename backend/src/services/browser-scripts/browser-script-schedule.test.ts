import { dueSlot, latestSlot, localDateKey, nextRunAt } from './browser-script-schedule.js';

const HOUR = 60 * 60_000;
/** A local time on a given day of December 2026. */
const at = (day: number, h: number, m = 0): Date => new Date(2026, 11, day, h, m, 0, 0);

describe('latestSlot / dueSlot', () => {
	const twice = { times: ['09:00', '21:00'] };

	it('is the latest listed time that has passed, in local time', () => {
		expect(latestSlot(twice, at(14, 8, 59), 12 * HOUR)).toBe('2026-12-13T21:00');
		expect(latestSlot(twice, at(14, 9, 0), 12 * HOUR)).toBe('2026-12-14T09:00');
		expect(latestSlot(twice, at(14, 23, 30), 12 * HOUR)).toBe('2026-12-14T21:00');
	});

	it('is due once per slot', () => {
		expect(dueSlot(twice, undefined, at(14, 9, 1), 12 * HOUR)).toBe('2026-12-14T09:00');
		expect(dueSlot(twice, '2026-12-14T09:00', at(14, 9, 2), 12 * HOUR)).toBeNull();
		expect(dueSlot(twice, '2026-12-14T09:00', at(14, 21, 0), 12 * HOUR)).toBe('2026-12-14T21:00');
	});

	it('makes up several missed slots with one run', () => {
		// Asleep from the 12th to the morning of the 14th: only the last slot counts.
		expect(dueSlot(twice, '2026-12-12T09:00', at(14, 9, 30), 12 * HOUR)).toBe('2026-12-14T09:00');
	});

	it('does not make up a slot that is too old', () => {
		const daily = { times: ['09:00'] };
		expect(dueSlot(daily, '2026-12-12T09:00', at(14, 8, 0), 12 * HOUR)).toBeNull();
		expect(dueSlot(daily, '2026-12-12T09:00', at(13, 20, 0), 12 * HOUR)).toBe('2026-12-13T09:00');
	});

	it('keeps to the days of the month', () => {
		const window = { times: ['09:00', '21:00'], daysOfMonth: [6, 7, 8] };
		expect(latestSlot(window, at(9, 9, 5), 12 * HOUR)).toBeNull();
		expect(latestSlot(window, at(9, 1, 0), 12 * HOUR)).toBe('2026-12-08T21:00');
		expect(latestSlot(window, at(6, 9, 5), 12 * HOUR)).toBe('2026-12-06T09:00');
	});

	it('keeps to the days of the week', () => {
		// 14 December 2026 is a Monday.
		const mondays = { times: ['10:00'], daysOfWeek: [1] };
		expect(latestSlot(mondays, at(14, 10, 1), 12 * HOUR)).toBe('2026-12-14T10:00');
		expect(latestSlot(mondays, at(15, 10, 1), 12 * HOUR)).toBeNull();
	});
});

describe('nextRunAt', () => {
	it('is the next listed time, today or on the next matching day', () => {
		expect(nextRunAt({ times: ['09:00', '21:00'] }, at(14, 10))).toEqual(at(14, 21));
		expect(nextRunAt({ times: ['09:00'] }, at(14, 10))).toEqual(at(15, 9));
		expect(nextRunAt({ times: ['09:00'], daysOfMonth: [6] }, at(14, 10))).toEqual(new Date(2027, 0, 6, 9, 0, 0, 0));
		expect(nextRunAt({ times: ['09:00'], daysOfMonth: [31], daysOfWeek: [] }, new Date(2027, 1, 1))).toEqual(new Date(2027, 2, 31, 9));
	});
});

describe('localDateKey', () => {
	it('is the local calendar day', () => {
		expect(localDateKey(at(4, 23, 59))).toBe('2026-12-04');
	});
});
