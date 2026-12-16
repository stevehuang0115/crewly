/**
 * @module services/autorun/autorun-approval.store.test
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AutorunApprovalStore } from './autorun-approval.store.js';

describe('AutorunApprovalStore', () => {
	let home: string;
	const file = () => path.join(home, 'runtime', 'autorun-approvals', 'approvals.json');
	const answer = { kind: 'hook SessionStart', command: 'echo hi', decisionId: 'D-1', at: '2026-12-16T00:00:00Z' };

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-store-'));
	});
	afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

	it('is empty when there is no file', () => {
		expect(AutorunApprovalStore.inHome(home).read().approved).toEqual({});
	});

	it('keeps what was written, readable by the owner only', () => {
		AutorunApprovalStore.inHome(home).update((s) => {
			s.approved['abc'] = answer;
		});
		expect(AutorunApprovalStore.inHome(home).read().approved['abc']).toEqual(answer);
		expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
	});

	it.each(['not json', '{"version":99,"approved":{"abc":{}}}', 'null'])('approves nothing from %s', (content) => {
		fs.mkdirSync(path.dirname(file()), { recursive: true });
		fs.writeFileSync(file(), content);
		expect(AutorunApprovalStore.inHome(home).read().approved).toEqual({});
	});
});
