/**
 * Tests for the cached Limits view.
 */

import { getRuntimeFallbackService } from '../runtime-fallback/runtime-fallback.service.js';
import { LimitsService } from './limits.service.js';
import { clearLimitsCache, limitsView } from './limits.wiring.js';

jest.mock('../runtime-fallback/runtime-fallback.service.js', () => ({ getRuntimeFallbackService: jest.fn() }));

describe('limitsView', () => {
	it('is built again as soon as the order or a login changed, and kept otherwise', async () => {
		let revision = 1;
		(getRuntimeFallbackService as jest.Mock).mockReturnValue({ revision: () => revision, snapshot: jest.fn() });
		const build = jest.spyOn(LimitsService.prototype, 'view').mockImplementation(async () => ({ checkedAt: String(revision), groups: [] }));
		clearLimitsCache();
		try {
			expect((await limitsView()).checkedAt).toBe('1');
			await limitsView();
			expect(build).toHaveBeenCalledTimes(1);
			revision = 2;
			expect((await limitsView()).checkedAt).toBe('2');
			expect(build).toHaveBeenCalledTimes(2);
		} finally {
			build.mockRestore();
			clearLimitsCache();
		}
	});
});
