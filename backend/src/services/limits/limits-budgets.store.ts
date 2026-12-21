/**
 * The monthly limits the owner typed for pay-per-use logins.
 *
 * No vendor tells a local program what an API key has left, so the bar on the
 * Limits page compares what Crewly counted with a number the owner gives
 * (their credit, or what they are willing to spend).
 *
 * @module services/limits/limits-budgets.store
 */

import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { LIMITS_CONSTANTS } from '../../constants.js';
import { atomicWriteFileSync } from '../../utils/file-io.utils.js';

/** A runtime target: a runtime id, optionally `@account`. */
const TARGET_PATTERN = /^[a-z][a-z0-9-]{1,40}(@[A-Za-z0-9._-]{1,64})?$/;

/** A request the store refuses, with words for the owner. */
export class LimitsBudgetError extends Error {}

/**
 * Reads and writes `<CREWLY_HOME>/limits.json`.
 */
export class LimitsBudgetsStore {
	/**
	 * @param crewlyHome - CREWLY_HOME
	 */
	constructor(private readonly crewlyHome: string) {}

	private file(): string {
		return path.join(this.crewlyHome, LIMITS_CONSTANTS.BUDGETS_FILE);
	}

	/**
	 * Monthly limits by runtime target (USD).
	 *
	 * @returns The limits; empty when none is set or the file cannot be read
	 */
	all(): Record<string, number> {
		try {
			if (!existsSync(this.file())) return {};
			const doc = JSON.parse(readFileSync(this.file(), 'utf8')) as { budgets?: Record<string, unknown> };
			const out: Record<string, number> = {};
			for (const [target, value] of Object.entries(doc.budgets ?? {})) {
				if (TARGET_PATTERN.test(target) && typeof value === 'number' && value > 0 && value <= LIMITS_CONSTANTS.MAX_BUDGET_USD) out[target] = value;
			}
			return out;
		} catch {
			return {};
		}
	}

	/**
	 * Set or clear one login's monthly limit.
	 *
	 * @param target - Runtime target
	 * @param monthlyUsd - USD a month; null clears it
	 * @returns The limits after the change
	 * @throws LimitsBudgetError when the target or the amount is not valid
	 */
	set(target: unknown, monthlyUsd: unknown): Record<string, number> {
		if (typeof target !== 'string' || !TARGET_PATTERN.test(target)) throw new LimitsBudgetError('That login is not known.');
		const budgets = this.all();
		if (monthlyUsd === null) {
			delete budgets[target];
		} else if (typeof monthlyUsd === 'number' && Number.isFinite(monthlyUsd) && monthlyUsd > 0 && monthlyUsd <= LIMITS_CONSTANTS.MAX_BUDGET_USD) {
			budgets[target] = Math.round(monthlyUsd * 100) / 100;
		} else {
			throw new LimitsBudgetError(`A monthly limit is an amount in USD above 0, up to ${LIMITS_CONSTANTS.MAX_BUDGET_USD}.`);
		}
		atomicWriteFileSync(this.file(), `${JSON.stringify({ budgets }, null, 2)}\n`);
		return budgets;
	}
}
