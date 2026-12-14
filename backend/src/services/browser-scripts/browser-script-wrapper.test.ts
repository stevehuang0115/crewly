import * as vm from 'vm';
import { CODE_LINE_OFFSET, TOP_LEVEL_AWAIT, isBotCheckTitle, readAnswer, readyProbe, wrapScript } from './browser-script-wrapper.js';

/** Run the wrapped script the way the page would, in a bare context with a `location`. */
async function inPage(code: string, ctx = { step: 0, prev: null as unknown, state: null as unknown }, timeoutMs = 5_000, extra: Record<string, unknown> = {}) {
	const context = vm.createContext({ location: { href: 'https://example.com/page' }, setTimeout, clearTimeout, Promise, JSON, Date, Error, Object, String, ...extra });
	// `vm` has no top-level await; the promise is awaited here instead.
	const value = await new vm.Script(wrapScript(code, ctx, timeoutMs).slice(TOP_LEVEL_AWAIT.length)).runInContext(context);
	return readAnswer(value, code);
}

describe('wrapScript + readAnswer', () => {
	it('returns what the script returned, its log lines and where the page was', async () => {
		const a = await inPage('log("rows", 3, { a: 1 });\nreturn { result: { n: ctx.step + 1 }, summary: "ok", state: { seen: "dec" } };');
		expect(a.ok).toBe(true);
		expect(a.out).toEqual({ result: { n: 1 }, summary: 'ok', state: { seen: 'dec' } });
		expect(a.logs.map((l) => l.text)).toEqual(['rows 3 {"a":1}']);
		expect(a.logs[0].source).toBe('script');
		expect(a.url).toBe('https://example.com/page');
	});

	it('hands the script its step, the previous return and its kept state', async () => {
		const a = await inPage('return { result: [ctx.step, ctx.prev.next, ctx.state.seen] };', { step: 1, prev: { next: '/b' }, state: { seen: 'nov' } });
		expect(a.out?.result).toEqual([1, '/b', 'nov']);
	});

	it('cannot be broken out of through the context', async () => {
		const a = await inPage('return { result: ctx.state };', { step: 0, prev: null, state: '"); globalThis.hacked = 1; ("' });
		expect(a.out?.result).toBe('"); globalThis.hacked = 1; ("');
	});

	it('reports a thrown error with the line of the script, not of the wrapper', async () => {
		const code = 'const a = 1;\nlog("before");\nconst t = null;\nreturn { result: t.rows.length };';
		const a = await inPage(code);
		expect(a.ok).toBe(false);
		expect(a.error?.name).toBe('TypeError');
		expect(a.error?.line).toBe(4);
		expect(a.error?.source).toBe('return { result: t.rows.length };');
		expect(a.error?.stack).toMatch(/script:4:\d+/);
		expect(a.error?.stack).not.toMatch(/crewly-browser-script\.js|evalmachine/);
		// What it logged before failing is still there.
		expect(a.logs.map((l) => l.text)).toEqual(['before']);
	});

	it('places an error thrown inside a helper function', async () => {
		const code = 'function cell(row) {\n  return row.cells[2].textContent;\n}\nreturn { result: cell({}) };';
		const a = await inPage(code);
		expect(a.error?.line).toBe(2);
	});

	it('ends a script that does not finish, and says so', async () => {
		const a = await inPage('await new Promise(() => {});', undefined, 30);
		expect(a.ok).toBe(false);
		expect(a.timedOut).toBe(true);
		expect(a.error?.message).toMatch(/did not finish/);
	});

	it('treats a bare return value as the result', async () => {
		const a = await inPage('return [1, 2];');
		expect(a.out).toEqual({ result: [1, 2] });
	});

	it('reads anything else as a failure', () => {
		expect(readAnswer(undefined, '').ok).toBe(false);
		expect(readAnswer('not json', '').ok).toBe(false);
		expect(readAnswer('{"x":1}', '').error?.message).toMatch(/did not return an answer/);
	});

	it('keeps the line offset in step with the wrapper', () => {
		const lines = wrapScript('MARK', { step: 0, prev: null, state: null }, 1000).split('\n');
		expect(lines[CODE_LINE_OFFSET]).toBe('MARK');
		expect(lines[0].startsWith(TOP_LEVEL_AWAIT)).toBe(true);
	});
});

describe('readyProbe / isBotCheckTitle', () => {
	it('is ready only when the page is complete and shows what was asked for', () => {
		const run = (doc: unknown, selector?: string, text?: string) =>
			JSON.parse(new vm.Script(readyProbe(selector, text)).runInContext(vm.createContext({ document: doc, JSON })) as string) as { ready: boolean; title: string };
		const doc = (over: Record<string, unknown> = {}) => ({
			readyState: 'complete', title: 'Visa Bulletin', body: { innerText: 'FINAL ACTION DATES' },
			querySelector: (s: string) => (s === 'table' ? {} : null), ...over,
		});
		expect(run(doc(), 'table', 'FINAL ACTION DATES').ready).toBe(true);
		expect(run(doc(), '.missing').ready).toBe(false);
		expect(run(doc(), 'table', 'DATES FOR FILING').ready).toBe(false);
		expect(run(doc({ readyState: 'loading' }), 'table').ready).toBe(false);
		expect(run(doc(), undefined, undefined).ready).toBe(true);
	});

	it('knows the interstitial titles', () => {
		expect(isBotCheckTitle('Just a moment...')).toBe(true);
		expect(isBotCheckTitle('请稍候…')).toBe(true);
		expect(isBotCheckTitle('Visa Bulletin For January 2027')).toBe(false);
		expect(isBotCheckTitle(undefined)).toBe(false);
	});
});
