/**
 * Tests for the per-team usage-audit adoption store.
 */

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { UsageAuditAdoptionStore, type UsageAuditAdoption } from './usage-audit-adoptions.store.js';

const entry = (proposalId: string, over: Partial<UsageAuditAdoption> = {}): UsageAuditAdoption => ({
	proposalId,
	normId: 'colleague-messages',
	findingId: 'ack-replies',
	measureKey: 'finding:ack-replies',
	metric: 'Acknowledgements',
	baselineDailyTokens: 1000,
	baselineWindow: { since: '2026-12-01T00:00:00.000Z', until: '2026-12-08T00:00:00.000Z', days: 7 },
	adoptedAt: '2026-12-08T00:00:00.000Z',
	adoptedBy: 'ce-owen',
	...over,
});

describe('UsageAuditAdoptionStore', () => {
	let home: string;
	let store: UsageAuditAdoptionStore;

	beforeEach(async () => {
		home = await fs.mkdtemp(path.join(os.tmpdir(), 'adoptions-'));
		store = new UsageAuditAdoptionStore(home);
	});
	afterEach(async () => fs.rm(home, { recursive: true, force: true }));

	it('stores adoptions per team in a private file under the team dir', async () => {
		expect(await store.list('t-ce')).toEqual([]);
		const r = await store.add('t-ce', [entry('ack-replies')]);
		expect(r.added).toHaveLength(1);
		const file = path.join(home, 'teams', 't-ce', 'usage-audit-adoptions.json');
		expect(store.pathFor('t-ce')).toBe(file);
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		expect(await store.list('t-ce')).toEqual([entry('ack-replies')]);
		expect(await store.list('t-other')).toEqual([]);
	});

	it('keeps the first baseline when the same proposal is adopted again', async () => {
		await store.add('t-ce', [entry('ack-replies')]);
		const r = await store.add('t-ce', [entry('ack-replies', { baselineDailyTokens: 5 }), entry('noop-wakes')]);
		expect(r.added.map((a) => a.proposalId)).toEqual(['noop-wakes']);
		expect(r.existing[0].baselineDailyTokens).toBe(1000);
		expect((await store.list('t-ce')).map((a) => a.proposalId)).toEqual(['ack-replies', 'noop-wakes']);
	});

	it('serialises concurrent writes', async () => {
		await Promise.all(['a', 'b', 'c', 'd'].map((id) => store.add('t-ce', [entry(id)])));
		expect((await store.list('t-ce')).map((a) => a.proposalId).sort()).toEqual(['a', 'b', 'c', 'd']);
	});

	it('removes by proposal id or by norm id', async () => {
		await store.add('t-ce', [entry('ack-replies'), entry('noop-wakes'), entry('status-relay:x', { normId: 'handoff-publish-queue' })]);
		expect((await store.remove('t-ce', 'status-relay:x')).map((a) => a.proposalId)).toEqual(['status-relay:x']);
		expect((await store.remove('t-ce', 'colleague-messages')).map((a) => a.proposalId)).toEqual(['ack-replies', 'noop-wakes']);
		expect(await store.list('t-ce')).toEqual([]);
	});

	it('refuses a team id that would leave the teams directory', () => {
		expect(() => store.pathFor('../x')).toThrow('Invalid team id');
		expect(() => store.pathFor('..')).toThrow('Invalid team id');
	});
});
