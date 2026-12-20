import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BROWSER_SCRIPT_CONSTANTS } from '../../constants.js';
import { BrowserScriptStore } from './browser-script-store.js';
import type { BrowserScriptRun } from './browser-script.types.js';

const run = (id: string, startedAt: string, over: Partial<BrowserScriptRun> = {}): BrowserScriptRun => ({
	runId: id, scriptId: 'visa', scriptName: 'Visa', version: 1, hash: 'h', trigger: 'schedule', startedAt, endedAt: startedAt,
	timezone: 'UTC', durationMs: 5, outcome: 'success', message: 'Done', urls: [], steps: [], logs: [], ...over,
});

async function store() {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), 'crewly-scripts-store-'));
	return { home, store: BrowserScriptStore.inHome(home) };
}

describe('BrowserScriptStore', () => {
	it('starts empty', async () => {
		const { store: s } = await store();
		expect(await s.scripts()).toEqual([]);
		expect(await s.approvals()).toEqual([]);
		expect(await s.state()).toEqual({ stopped: false, openTabs: [] });
		expect(await s.runs('visa')).toEqual([]);
	});

	it('keeps one approval per script, apart from the scripts', async () => {
		const { home, store: s } = await store();
		await s.approve({ scriptId: 'visa', hash: 'h1', version: 1, approvedAt: 'a', via: 'dashboard' });
		await s.approve({ scriptId: 'visa', hash: 'h2', version: 2, approvedAt: 'b', via: 'slack' });
		expect(await s.approvals()).toEqual([{ scriptId: 'visa', hash: 'h2', version: 2, approvedAt: 'b', via: 'slack' }]);
		const files = await fs.readdir(path.join(home, BROWSER_SCRIPT_CONSTANTS.DIR));
		expect(files).toContain(BROWSER_SCRIPT_CONSTANTS.APPROVALS_FILE);
		await s.revoke('visa');
		expect(await s.approvals()).toEqual([]);
	});

	it('appends runs, newest first, with the result and screenshot beside them', async () => {
		const { store: s } = await store();
		await s.appendRun(run('r1', '2026-11-30T09:00:00.000Z'), { result: { tables: 4 } });
		await s.appendRun(run('r2', '2026-12-01T09:00:00.000Z', { outcome: 'script_error' }), { screenshot: { base64: Buffer.from('x').toString('base64') } });
		await s.appendRun(run('r3', '2026-12-02T09:00:00.000Z'));
		const runs = await s.runs('visa');
		expect(runs.map((r) => r.runId)).toEqual(['r3', 'r2', 'r1']);
		expect(JSON.parse(await fs.readFile(runs[2].resultFile!, 'utf8'))).toEqual({ tables: 4 });
		expect(runs[1].screenshotFile).toMatch(/r2\.jpg$/);
		expect((await s.runs('visa', 2)).map((r) => r.runId)).toEqual(['r3', 'r2']);
		expect((await s.run('visa', 'r1'))?.runId).toBe('r1');
		expect(await s.run('visa', 'nope')).toBeNull();
	});

	it('does not lose a change when two are made at once', async () => {
		const { store: s } = await store();
		await Promise.all([1, 2, 3, 4, 5].map((n) =>
			s.updateState((st) => ({ ...st, openTabs: [...st.openTabs, { scriptId: 'visa', tabId: n, openedAt: '' }] }))));
		expect((await s.state()).openTabs.map((t) => t.tabId).sort()).toEqual([1, 2, 3, 4, 5]);
	});

	it('refuses a script id that could leave its folder', async () => {
		const { store: s } = await store();
		await expect(s.appendRun(run('r1', '2026-12-01T09:00:00.000Z', { scriptId: '../x' }))).rejects.toThrow(/bad script id/);
	});

	it('deletes run records past the retention and keeps the rest', async () => {
		const { home, store: s } = await store();
		const now = Date.parse('2026-12-14T00:00:00Z');
		await s.appendRun(run('old', '2026-07-10T09:00:00.000Z'), { result: { a: 1 } });
		await s.appendRun(run('new', '2026-12-10T09:00:00.000Z'), { result: { a: 2 } });
		const dir = path.join(home, BROWSER_SCRIPT_CONSTANTS.DIR, BROWSER_SCRIPT_CONSTANTS.RUNS_DIR, 'visa');
		const longAgo = new Date(now - BROWSER_SCRIPT_CONSTANTS.RETENTION_MS - 86_400_000);
		await fs.utimes(path.join(dir, 'old.result.json'), longAgo, longAgo);
		expect(await s.prune(now)).toBe(2);
		expect((await fs.readdir(dir)).sort()).toEqual(['2026-12.jsonl', 'new.result.json']);
	});
});
