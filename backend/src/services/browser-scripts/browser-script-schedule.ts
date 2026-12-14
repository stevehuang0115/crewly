/**
 * When a browser script is due. Times are the local time of the machine
 * Crewly runs on: a script set for 09:00 runs at 09:00 on that machine's clock.
 *
 * A schedule is a set of slots (each listed time, on each matching day). A
 * script is due when a slot has passed that was not handled yet. Slots missed
 * while the machine was off or asleep collapse into one run: only the latest
 * one counts, and only if it is recent enough to still mean something.
 *
 * @module services/browser-scripts/browser-script-schedule
 */

import type { BrowserScriptSchedule } from './browser-script.types.js';

const pad = (n: number): string => String(n).padStart(2, '0');

/**
 * `YYYY-MM-DD` in local time.
 *
 * @param d - A moment
 * @returns Local date key
 */
export function localDateKey(d: Date): string {
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The machine's IANA timezone name (`America/Los_Angeles`). */
export function localTimezone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
	} catch {
		return 'UTC';
	}
}

function dayMatches(s: BrowserScriptSchedule, d: Date): boolean {
	if (s.daysOfMonth?.length && !s.daysOfMonth.includes(d.getDate())) return false;
	if (s.daysOfWeek?.length && !s.daysOfWeek.includes(d.getDay())) return false;
	return true;
}

/**
 * The latest slot at or before `now`, looking back at most `lookbackMs`.
 *
 * @param schedule - The script's schedule
 * @param now - The moment to look from
 * @param lookbackMs - How old a missed slot may be and still count
 * @returns Slot key `YYYY-MM-DDTHH:MM` (local), or null
 */
export function latestSlot(schedule: BrowserScriptSchedule, now: Date, lookbackMs: number): string | null {
	const times = [...schedule.times].sort().reverse();
	const oldest = now.getTime() - lookbackMs;
	// Today, then earlier days, until past the lookback.
	for (let back = 0; back <= Math.ceil(lookbackMs / 86_400_000) + 1; back++) {
		const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
		if (!dayMatches(schedule, day)) continue;
		for (const t of times) {
			const [h, m] = t.split(':').map(Number);
			const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0).getTime();
			if (at > now.getTime()) continue;
			if (at < oldest) return null;
			return `${localDateKey(day)}T${t}`;
		}
	}
	return null;
}

/**
 * The slot to run now, if any.
 *
 * @param schedule - The script's schedule
 * @param lastSlot - The slot last handled
 * @param now - Now
 * @param lookbackMs - How old a missed slot may be and still be made up
 * @returns The slot to handle, or null when nothing is due
 */
export function dueSlot(schedule: BrowserScriptSchedule, lastSlot: string | undefined, now: Date, lookbackMs: number): string | null {
	const slot = latestSlot(schedule, now, lookbackMs);
	if (!slot) return null;
	return lastSlot && slot <= lastSlot ? null : slot;
}

/**
 * The next time a schedule fires after `now`, for showing the owner.
 *
 * @param schedule - The script's schedule
 * @param now - Now
 * @returns The moment, or null when none within 62 days
 */
export function nextRunAt(schedule: BrowserScriptSchedule, now: Date): Date | null {
	const times = [...schedule.times].sort();
	for (let ahead = 0; ahead <= 62; ahead++) {
		const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead);
		if (!dayMatches(schedule, day)) continue;
		for (const t of times) {
			const [h, m] = t.split(':').map(Number);
			const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0);
			if (at.getTime() > now.getTime()) return at;
		}
	}
	return null;
}
