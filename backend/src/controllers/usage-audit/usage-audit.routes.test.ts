import { createUsageAuditRouter } from './usage-audit.routes.js';

describe('createUsageAuditRouter', () => {
	it('mounts the audit read and the two adoption writes', () => {
		const router = createUsageAuditRouter({ teams: async () => [], audit: { audit: jest.fn() }, adoptions: { add: jest.fn(), remove: jest.fn() } }) as unknown as {
			stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
		};
		const paths = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route!.methods)[0]} ${l.route!.path}`);
		expect(paths).toEqual(['get /', 'post /adopt', 'post /unadopt']);
	});
});
