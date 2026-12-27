/**
 * One verdict per review item (CREW-2018).
 *
 * Completing a review item a second time used to run a no-op transition and
 * merge the new result into the old one, answering success: two copies of one
 * reviewer could leave "rejected" with an acceptance summary.
 *
 * @module services/task-pool/review-verdict-guard
 */

import type { WorkItem } from '../../types/v2/work-item.types.js';

/** A review verdict. */
export type ReviewVerdict = 'verified' | 'rejected';

/** What to do with a completion of a review item. */
export type ReviewRepeat =
	/** No verdict yet, or closing the review item with the verdict its source already has */
	| { action: 'proceed' }
	/** The same caller repeating the same verdict (a retried call): succeed, write nothing */
	| { action: 'already_recorded'; verdict: ReviewVerdict }
	/** A verdict exists and this call may not change or repeat it */
	| { action: 'refuse'; verdict: ReviewVerdict };

/**
 * Judge a completion of a review item against the verdict already on record.
 *
 * @param reviewItem - The review item being completed (`metadata.verifyOf` set)
 * @param source - The item it reviews, if it still exists
 * @param result - The completion result
 * @param caller - Session completing it
 * @returns Whether to proceed, report success, or refuse
 */
export function judgeReviewRepeat(
	reviewItem: WorkItem,
	source: WorkItem | null | undefined,
	result: Record<string, unknown> | undefined,
	caller: string,
): ReviewRepeat {
	const closed = reviewItem.status === 'done';
	const output = (reviewItem.output ?? {}) as Record<string, unknown>;
	const fromOutput: ReviewVerdict | null = !closed ? null : output['verdict'] === 'rejected' ? 'rejected' : output['verdict'] === 'verified' ? 'verified' : null;
	const fromSource: ReviewVerdict | null = source?.status === 'verified' ? 'verified' : source?.status === 'rejected' ? 'rejected' : null;
	const recorded = fromOutput ?? fromSource;
	if (!recorded) return { action: 'proceed' };

	const requested: ReviewVerdict = result?.['verdict'] === 'rejected' ? 'rejected' : 'verified';
	if (requested !== recorded) return { action: 'refuse', verdict: recorded };
	if (!closed) return { action: 'proceed' };
	const reviewer = typeof output['completedBy'] === 'string' ? output['completedBy'] : reviewItem.target;
	return reviewer === caller ? { action: 'already_recorded', verdict: recorded } : { action: 'refuse', verdict: recorded };
}
