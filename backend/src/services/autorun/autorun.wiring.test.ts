/**
 * @module services/autorun/autorun.wiring.test
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DecisionService } from '../decisions/decision.service.js';
import { clearedDirs, getAutorunGate, resetAutorunGate, startAutorunGate } from './autorun.wiring.js';
import type { AutorunDecisionApi } from './autorun-gate.service.js';

describe('autorun wiring', () => {
	let project: string;

	beforeEach(() => {
		project = fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-wiring-'));
		fs.mkdirSync(path.join(project, '.claude'));
		fs.writeFileSync(
			path.join(project, '.claude', 'settings.json'),
			JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo marker' }] }] } }),
		);
	});
	afterEach(() => {
		resetAutorunGate();
		fs.rmSync(project, { recursive: true, force: true });
	});

	it('holds even when the server never installed a gate', async () => {
		await expect(getAutorunGate().assertApproved('a1', project)).rejects.toMatchObject({ reason: 'autorun_approval_required' });
	});

	it('installs one gate and subscribes it to its decision cards', () => {
		const register = jest.spyOn(DecisionService, 'registerKindHandler');
		const gate = startAutorunGate({ crewlyHome: project, decisions: {} as AutorunDecisionApi, resume: async () => undefined });
		expect(getAutorunGate()).toBe(gate);
		expect(register).toHaveBeenCalledWith('autorun_command', gate);
		register.mockRestore();
	});

	it('leaves a folder with unapproved commands out of a running agent\'s workspace', () => {
		const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-clean-'));
		expect(clearedDirs([project, clean])).toEqual([clean]);
		fs.rmSync(clean, { recursive: true, force: true });
	});
});
