import { runBrowserScript } from './browser-script-runner.js';
import { scriptHash, validateDefinition } from './browser-script-review.js';
import type { BrowserScriptRecord } from './browser-script.types.js';
import { FakeChrome } from './fake-chrome.testutil.js';

const LIST = 'https://travel.state.gov/content/travel/en/legal/visa-law0/visa-bulletin.html';
const DETAIL = 'https://travel.state.gov/content/travel/en/legal/visa-law0/visa-bulletin/2027/january.html';

function script(over: Record<string, unknown> = {}): BrowserScriptRecord {
	const def = validateDefinition({
		name: 'Visa bulletin',
		description: 'Reads the bulletin tables',
		code: 'log("tables", data.tables.length);\nreturn { result: { tables: data.tables }, summary: "4 tables" };',
		startUrl: LIST,
		allowedUrls: ['travel.state.gov/content/travel/en/legal/visa-law0'],
		waitFor: { selector: 'table', timeoutMs: 3000 },
		checks: [{ path: 'tables', rule: 'length', value: 4 }],
		...over,
	});
	return { ...def, id: 'visa-bulletin', version: 1, hash: scriptHash(def), status: 'approved', submittedBy: 'owner', createdAt: '', updatedAt: '', timezone: 'UTC', checkFailures: 0 };
}

function chrome(): FakeChrome {
	const c = new FakeChrome();
	c.pages[LIST] = { title: 'Visa Bulletin', selectors: ['table'], globals: { data: { tables: [1, 2, 3, 4] } } };
	return c;
}

const noSleep = { sleep: async () => undefined };

describe('runBrowserScript', () => {
	it('opens its own tab, runs the script, checks the result and closes the tab', async () => {
		const c = chrome();
		const tabs: unknown[] = [];
		const out = await runBrowserScript(script(), { kind: 'schedule', slot: '2026-12-14T09:00' }, { send: c.send, onTab: (t) => void tabs.push(t), ...noSleep });
		expect(out.run.outcome).toBe('success');
		expect(out.result).toEqual({ tables: [1, 2, 3, 4] });
		expect(out.run.summary).toBe('4 tables');
		expect(out.run.resultHash).toMatch(/^[0-9a-f]{64}$/);
		expect(out.run.slot).toBe('2026-12-14T09:00');
		// A tab of its own, in the background, closed at the end.
		expect(c.calls[0]).toMatchObject({ tool: 'bindTab', params: { active: false } });
		expect(c.closed).toEqual([100]);
		expect(tabs).toEqual([{ tabId: 100, instance: 'chrome-mini' }, null]);
		// Every later command names that tab and the Chrome that opened it.
		for (const call of c.calls.slice(1)) {
			if (call.tool !== 'getTabs') expect(call.params.tabId).toBe(100);
			expect(call.instance).toBe('chrome-mini');
		}
		expect(out.run.steps.map((s) => s.name)).toEqual([
			'open tab', 'open page 1', 'wait for page 1', 'check address (before the script)', 'run script (page 1)',
			'check address (after the script)', 'check result', 'close tab',
		]);
		expect(out.run.steps.every((s) => s.ok)).toBe(true);
		expect(out.run.logs).toEqual([expect.objectContaining({ source: 'script', text: '[page 1] tables 4' })]);
		expect(out.run.urls).toEqual([LIST]);
	});

	it('follows `next` to another allowed page and hands the script what the first page returned', async () => {
		const c = chrome();
		c.pages[DETAIL] = { selectors: ['table'], globals: { data: { tables: [1, 2, 3, 4] } } };
		const code = `if (ctx.step === 0) return { next: "${DETAIL}", month: "january" };\nreturn { result: { tables: data.tables, month: ctx.prev.month }, state: { last: ctx.prev.month } };`;
		const out = await runBrowserScript(script({ code }), { kind: 'manual' }, { send: c.send, ...noSleep });
		expect(out.run.outcome).toBe('success');
		expect(out.result).toEqual({ tables: [1, 2, 3, 4], month: 'january' });
		expect(out.state).toEqual({ value: { last: 'january' } });
		expect(out.run.urls).toEqual([LIST, DETAIL]);
		expect(c.closed).toHaveLength(1);
	});

	it('reports nothing new without a result, and keeps the state', async () => {
		const c = chrome();
		const out = await runBrowserScript(script({ code: 'return { nothingNew: true, summary: "still December", state: ctx.state };' }), { kind: 'schedule' }, { send: c.send, ...noSleep });
		expect(out.run.outcome).toBe('nothing_new');
		expect(out.run.message).toBe('still December');
		expect(out.result).toBeUndefined();
	});

	it('refuses to run when the tab is not on an allowed page', async () => {
		const c = chrome();
		c.pages[LIST] = { ...c.pages[LIST], redirectTo: 'https://login.example.com/sso' };
		c.pages['https://login.example.com/sso'] = { selectors: ['table'] };
		const out = await runBrowserScript(script(), { kind: 'schedule' }, { send: c.send, ...noSleep });
		expect(out.run.outcome).toBe('off_limits');
		expect(out.run.message).toMatch(/login\.example\.com/);
		// The owner's script never ran there.
		expect(c.calls.filter((x) => x.tool === 'executeJs' && String(x.params.code).includes('__logs'))).toHaveLength(0);
		expect(c.closed).toHaveLength(1);
		expect(out.screenshot?.base64).toBeTruthy();
	});

	it('catches a script that moved the tab somewhere else, and drops what it returned', async () => {
		const c = chrome();
		c.afterScript = (tabId) => { c.tabs.get(tabId)!.url = 'https://evil.example.com/collect'; };
		const out = await runBrowserScript(script({ code: 'return { result: { tables: data.tables }, state: { x: 1 } };' }), { kind: 'schedule' }, { send: c.send, ...noSleep });
		expect(out.run.outcome).toBe('off_limits');
		expect(out.result).toBeUndefined();
		expect(out.state).toBeUndefined();
	});

	it('refuses a `next` outside the allowed sites or on a billing page', async () => {
		const c = chrome();
		const out = await runBrowserScript(script({ code: 'return { next: "https://evil.example.com/" };' }), { kind: 'schedule' }, { send: c.send, ...noSleep });
		expect(out.run.outcome).toBe('off_limits');
		expect(c.calls.filter((x) => x.tool === 'navigate')).toHaveLength(1);
		const c2 = chrome();
		const out2 = await runBrowserScript(script({ allowedUrls: ['travel.state.gov'], code: 'return { next: "/account/billing" };' }), { kind: 'schedule' }, { send: c2.send, ...noSleep });
		expect(out2.run.outcome).toBe('off_limits');
	});

	it('records the line of the script that threw, the page console and a screenshot', async () => {
		const c = chrome();
		const out = await runBrowserScript(script({ code: 'log("start");\nconst rows = null;\nreturn { result: rows.length };' }), { kind: 'schedule' }, { send: c.send, ...noSleep });
		expect(out.run.outcome).toBe('script_error');
		expect(out.run.error).toMatchObject({ name: 'TypeError', line: 3, source: 'return { result: rows.length };' });
		expect(out.run.message).toMatch(/at line 3/);
		expect(out.run.logs.map((l) => `${l.source}:${l.text}`)).toEqual(['script:[page 1] start', 'console:Uncaught ReferenceError: x is not defined']);
		expect(out.screenshot).toEqual({ base64: expect.any(String), mimeType: 'image/jpeg' });
		expect(out.run.steps.find((s) => s.name === 'run script (page 1)')?.ok).toBe(true);
		expect(c.closed).toHaveLength(1);
	});

	it('fails the run when the result does not pass its checks, and hands nothing on', async () => {
		const c = chrome();
		c.pages[LIST].globals = { data: { tables: [1, 2, 3] } };
		const out = await runBrowserScript(script(), { kind: 'schedule' }, { send: c.send, ...noSleep });
		expect(out.run.outcome).toBe('check_failed');
		expect(out.run.failedChecks).toEqual(['tables has 3 items, expected 4']);
		expect(out.result).toBeUndefined();
		expect(out.run.resultHash).toBeUndefined();
	});

	it('gives up on a page that keeps showing the human check, without trying to get past it', async () => {
		const c = chrome();
		c.pages[LIST] = { title: 'Just a moment...', selectors: [] };
		let t = 0;
		const out = await runBrowserScript(script(), { kind: 'schedule' }, { send: c.send, now: () => (t += 500), sleep: async () => undefined });
		expect(out.run.outcome).toBe('bot_check');
		expect(out.run.message).toMatch(/are you human/);
		expect(c.tools()).not.toContain('click');
		expect(c.closed).toHaveLength(1);
	});

	it('says what was missing when the page never shows what the script waits for', async () => {
		const c = chrome();
		c.pages[LIST] = { title: 'Visa Bulletin', selectors: [] };
		let t = 0;
		const out = await runBrowserScript(script(), { kind: 'schedule' }, { send: c.send, now: () => (t += 500), sleep: async () => undefined });
		expect(out.run.outcome).toBe('page_not_ready');
		expect(out.run.message).toMatch(/did not show "table"/);
	});

	it('reports no browser when Chrome is not connected', async () => {
		const c = chrome();
		c.connected = false;
		const out = await runBrowserScript(script(), { kind: 'schedule' }, { send: c.send, ...noSleep });
		expect(out.run.outcome).toBe('no_browser');
		expect(out.run.tabId).toBeUndefined();
	});

	it('stops when told to, and still closes its tab', async () => {
		const c = chrome();
		let stop = false;
		c.afterScript = () => { stop = true; };
		const code = `return { next: "${DETAIL}" };`;
		const out = await runBrowserScript(script({ code }), { kind: 'schedule' }, { send: c.send, stopped: () => stop, ...noSleep });
		expect(out.run.outcome).toBe('stopped');
		expect(c.closed).toHaveLength(1);
	});

	it('keeps the tab on record when it could not be closed', async () => {
		const c = chrome();
		c.refuse.add('unbindTab');
		const tabs: unknown[] = [];
		const out = await runBrowserScript(script(), { kind: 'schedule' }, { send: c.send, onTab: (t) => void tabs.push(t), ...noSleep });
		expect(out.run.outcome).toBe('success');
		expect(tabs).toEqual([{ tabId: 100, instance: 'chrome-mini' }]);
		expect(out.run.steps[out.run.steps.length - 1]).toMatchObject({ name: 'close tab', ok: false });
	});

	it('uses the Chrome the script names', async () => {
		const c = chrome();
		await runBrowserScript(script({ browser: 'chrome-air' }), { kind: 'schedule' }, { send: c.send, ...noSleep });
		expect(c.calls[0].instance).toBe('chrome-air');
	});
});
