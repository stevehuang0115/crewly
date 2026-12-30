import { judgeReviewRepeat } from './review-verdict-guard.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';

const item = (over: Record<string, unknown>): WorkItem => ({ id: 'v', target: 'lead', status: 'running', ...over }) as unknown as WorkItem;
const done = (verdict: string): WorkItem => item({ status: 'done', output: { verdict, completedBy: 'lead' } });

describe('judgeReviewRepeat', () => {
	it('proceeds while there is no verdict', () => {
		expect(judgeReviewRepeat(item({}), item({ status: 'done_by_worker' }), {}, 'lead')).toEqual({ action: 'proceed' });
	});

	it('refuses the opposite verdict and names the recorded one', () => {
		expect(judgeReviewRepeat(done('rejected'), item({ status: 'rejected' }), {}, 'lead')).toEqual({ action: 'refuse', verdict: 'rejected' });
	});

	it('lets the same caller repeat the same verdict', () => {
		expect(judgeReviewRepeat(done('rejected'), undefined, { verdict: 'rejected' }, 'lead')).toEqual({ action: 'already_recorded', verdict: 'rejected' });
	});

	it('refuses a repeat by another caller', () => {
		expect(judgeReviewRepeat(done('verified'), undefined, {}, 'other')).toEqual({ action: 'refuse', verdict: 'verified' });
	});

	it('reads the verdict from the source when the review item is still open', () => {
		expect(judgeReviewRepeat(item({}), item({ status: 'verified' }), { verdict: 'rejected' }, 'lead')).toEqual({ action: 'refuse', verdict: 'verified' });
		expect(judgeReviewRepeat(item({}), item({ status: 'verified' }), {}, 'lead')).toEqual({ action: 'proceed' });
	});
});
