import { createUsageAuditRouter } from './usage-audit.routes.js';

describe('createUsageAuditRouter', () => {
	it('mounts the read-only audit route only', () => {
		const router = createUsageAuditRouter({ teams: async () => [], audit: { audit: jest.fn() } }) as unknown as {
			stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
		};
		const paths = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route!.methods)[0]} ${l.route!.path}`);
		expect(paths).toEqual(['get /']);
	});
});
