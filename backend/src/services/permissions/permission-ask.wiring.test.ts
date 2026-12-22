import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DecisionService } from '../decisions/decision.service.js';
import { PermissionAskService } from './permission-ask.service.js';
import { startPermissionAsks } from './permission-ask.wiring.js';

const written: string[] = [];
const backend = {
	sessionExists: jest.fn((name: string) => name === 'dev-vera'),
	captureOutput: jest.fn(() => 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n\n\n'),
	getSession: jest.fn(() => ({ write: (data: string) => void written.push(data) })),
};

jest.mock('../session/index.js', () => {
	const actual = jest.requireActual('../session/session-command-helper.js');
	return {
		getSessionBackendSync: () => backend,
		createSessionCommandHelper: actual.createSessionCommandHelper,
	};
});

describe('startPermissionAsks', () => {
	let home: string;
	const register = jest.spyOn(DecisionService, 'registerKindHandler');

	beforeEach(async () => {
		home = await fs.mkdtemp(path.join(os.tmpdir(), 'perm-wiring-'));
		written.length = 0;
	});

	afterEach(async () => {
		PermissionAskService.setInstance(null);
		DecisionService.registerKindHandler('tool_permission', null);
		await fs.rm(home, { recursive: true, force: true });
	});

	it('makes the service the running one and the handler of tool_permission cards', () => {
		const service = startPermissionAsks({ crewlyHome: home, agentNameOf: async () => 'Vera' });
		expect(PermissionAskService.getInstance()).toBe(service);
		expect(register).toHaveBeenCalledWith('tool_permission', service);
	});

	it('gives no answer while decision cards are not running', async () => {
		const service = startPermissionAsks({ crewlyHome: home, agentNameOf: async () => 'Vera' });
		expect(DecisionService.getInstance()).toBeNull();
		expect(await service.ask({ agentSession: 'dev-vera', kind: 'permission', toolName: 'Bash', toolInput: { command: 'git push' } })).toBeNull();
		expect(await service.withdrawOrphans()).toBe(0);
	});
});
