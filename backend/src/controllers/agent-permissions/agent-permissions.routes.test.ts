/**
 * Tests for the /api/agent-permissions router.
 */

import { createAgentPermissionsRouter } from './agent-permissions.routes.js';

describe('createAgentPermissionsRouter', () => {
	it('exposes exactly POST /ask', () => {
		const router = createAgentPermissionsRouter();
		const routes = (router.stack as Array<{ route?: { path: string; methods: Record<string, boolean> } }>)
			.filter((l) => l.route)
			.map((l) => ({ path: l.route!.path, methods: Object.keys(l.route!.methods) }));
		expect(routes).toEqual([{ path: '/ask', methods: ['post'] }]);
	});
});
