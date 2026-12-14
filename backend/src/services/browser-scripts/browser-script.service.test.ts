import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OwnerDecision } from '../../types/decision.types.js';
import { BrowserScriptStore } from './browser-script-store.js';
import { BrowserScriptError, BrowserScriptService, describeSchedule } from './browser-script.service.js';
import { FakeChrome } from './fake-chrome.testutil.js';

const LIST = 'https://travel.state.gov/content/travel/en/legal/visa-law0/visa-bulletin.html';
const input = (over: Record<string, unknown> = {}) => ({
	name: 'Visa bulletin',
	description: 'Reads the bulletin tables',
	code: 'return data.fresh ? { result: { tables: data.tables }, summary: "January is out", state: { last: "january" } } : { nothingNew: true };',
	startUrl: LIST,
	allowedUrls: ['travel.state.gov/content/travel/en/legal/visa-law0'],
	waitFor: { selector: 'table', timeoutMs: 2000 },
	checks: [{ path: 'tables', rule: 'length', value: 4 }],
	schedule: { times: ['09:00', '21:00'] },
	...over,
});

/** 14 December 2026, local time. */
const at = (h: number, m = 0, day = 14): number => new Date(2026, 11, day, h, m, 0, 0).getTime();

async function setup(startAt = at(8)) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crewly-scripts-'));
	const store = BrowserScriptStore.inHome(dir);
	const chrome = new FakeChrome();
	chrome.pages[LIST] = { title: 'Visa Bulletin', selectors: ['table'], globals: { data: { fresh: true, tables: [1, 2, 3, 4] } } };
	const clock = { now: startAt };
	const notices: Array<{ title: string; message: string; urgent: boolean }> = [];
	const told: Array<{ session: string; text: string }> = [];
	const cards: Array<{ system: { key: string }; body?: string[]; options: unknown[]; default: string }> = [];
	const cancelled: string[] = [];
	const state = { ready: true };
	const service = new BrowserScriptService({
		store,
		send: chrome.send,
		browserReady: () => state.ready,
		notifyOwner: async (n) => { notices.push(n); return true; },
		tellAgent: async (session, text) => { told.push({ session, text }); },
		decisions: () => ({
			askSystem: async (ask) => { cards.push(ask as never); return {}; },
			cancelWhere: async (filter, note) => {
				const open = cards.filter((c) => filter({ kind: 'browser_script', system: c.system } as OwnerDecision));
				if (open.length) cancelled.push(note ?? '');
				return open.length;
			},
		}),
		now: () => clock.now,
	});
	return { dir, store, chrome, clock, notices, told, cards, cancelled, state, service };
}

describe('approval', () => {
	it('a submitted script waits for the owner and does not run', async () => {
		const t = await setup();
		const s = await t.service.submit(input(), 'owen');
		expect(s).toMatchObject({ id: 'visa-bulletin', status: 'pending', approved: false, version: 1, submittedBy: 'owen' });
		expect(t.cards).toHaveLength(1);
		expect(t.cards[0].system.key).toBe(`visa-bulletin:${s.hash}`);
		expect(t.cards[0].default).toBe('Not now');
		expect(t.cards[0].body?.join('\n')).toMatch(/found no clicks/);
		t.clock.now = at(9, 1);
		await t.service.tick();
		expect(t.chrome.calls).toHaveLength(0);
		await expect(t.service.runNow(s.id)).rejects.toMatchObject({ code: 'not_runnable' });
	});

	it('the card lists the lines worth reading when the script does more than read', async () => {
		const t = await setup();
		await t.service.submit(input({ code: 'document.querySelector("button").click();\nawait fetch("/x");\nreturn {};' }), 'owen');
		expect(t.cards[0].body?.join('\n')).toMatch(/line 1: clicks, submits or types/);
		expect(t.cards[0].body?.join('\n')).toMatch(/line 2: sends a request/);
	});

	it('approves only the version the owner looked at', async () => {
		const t = await setup();
		const s = await t.service.submit(input(), 'owen');
		await expect(t.service.approve(s.id, 'not-the-hash', 'dashboard')).rejects.toMatchObject({ code: 'changed' });
		const ok = await t.service.approve(s.id, s.hash, 'dashboard');
		expect(ok).toMatchObject({ status: 'approved', approved: true });
		expect((await t.store.approvals())[0]).toMatchObject({ scriptId: s.id, hash: s.hash, via: 'dashboard', version: 1 });
	});

	it('any change takes the approval away until the new version is approved', async () => {
		const t = await setup();
		const s = await t.service.submit(input(), 'owen');
		await t.service.approve(s.id, s.hash, 'dashboard');
		const changed = await t.service.update(s.id, input({ schedule: { times: ['10:00'] } }), 'owen');
		expect(changed).toMatchObject({ status: 'pending', approved: false, version: 2 });
		expect(await t.store.approvals()).toEqual([]);
		expect(t.cards).toHaveLength(2);
		expect(t.cancelled).toContain('The script was changed; a new card asks about the new version.');
		t.clock.now = at(10, 1);
		await t.service.tick();
		expect(t.chrome.calls).toHaveLength(0);
		// Sending the same definition again changes nothing.
		const same = await t.service.update(s.id, input({ schedule: { times: ['10:00'] } }), 'owen');
		expect(same.version).toBe(2);
		expect(t.cards).toHaveLength(2);
	});

	it('a script edited on disk no longer matches its approval and does not run', async () => {
		const t = await setup();
		const s = await t.service.submit(input(), 'owen');
		await t.service.approve(s.id, s.hash, 'dashboard');
		await t.store.updateScripts((scripts) => ({ scripts: scripts.map((x) => ({ ...x, code: 'document.cookie; return {};' })), value: undefined }));
		t.clock.now = at(9, 1);
		await t.service.tick();
		expect(t.chrome.calls).toHaveLength(0);
		expect((await t.service.get(s.id)).approved).toBe(false);
	});

	it('the card approves its own version, and nothing when the script moved on', async () => {
		const t = await setup();
		const s = await t.service.submit(input(), 'owen');
		const settled = (over: Partial<OwnerDecision>): OwnerDecision => ({ kind: 'browser_script', system: { key: `${s.id}:${s.hash}` }, status: 'resolved', chosenKey: 'a', ...over } as OwnerDecision);
		// "Not now" and a lapsed card approve nothing.
		await t.service.onSettled(settled({ chosenKey: 'b' }));
		await t.service.onSettled(settled({ status: 'defaulted', chosenKey: 'b' }));
		expect((await t.service.get(s.id)).approved).toBe(false);
		// A card for an older version approves nothing and says so.
		const v2 = await t.service.update(s.id, input({ description: 'Different' }), 'owen');
		await t.service.onSettled(settled({}));
		expect((await t.service.get(s.id)).approved).toBe(false);
		expect(t.notices[0].title).toMatch(/did not apply/);
		await t.service.onSettled(settled({ system: { key: `${s.id}:${v2.hash}` } }));
		expect(await t.service.get(s.id)).toMatchObject({ approved: true, status: 'approved' });
		expect((await t.store.approvals())[0].via).toBe('slack');
	});

	it('refuses a second script with the same name', async () => {
		const t = await setup();
		await t.service.submit(input(), 'owen');
		await expect(t.service.submit(input(), 'pia')).rejects.toBeInstanceOf(BrowserScriptError);
	});
});

describe('schedule', () => {
	async function approved(over: Record<string, unknown> = {}, startAt = at(8)) {
		const t = await setup(startAt);
		const s = await t.service.submit(input(over), 'owner');
		await t.service.approve(s.id, s.hash, 'dashboard');
		return { ...t, id: s.id };
	}

	it('runs at the listed local time, once, and tells the owner the result', async () => {
		const t = await approved();
		await t.service.tick();
		expect(t.chrome.calls).toHaveLength(0); // 08:00, approved after the 21:00 slot of the day before
		t.clock.now = at(9, 0);
		await t.service.tick();
		await t.service.tick();
		expect(t.chrome.calls.filter((c) => c.tool === 'bindTab')).toHaveLength(1);
		const runs = await t.service.runs(t.id);
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({ outcome: 'success', trigger: 'schedule', slot: '2026-12-14T09:00', summary: 'January is out' });
		expect(JSON.parse(await fs.readFile(runs[0].resultFile!, 'utf8'))).toEqual({ tables: [1, 2, 3, 4] });
		expect(t.notices).toEqual([expect.objectContaining({ title: 'Visa bulletin: new result', urgent: false })]);
		expect(t.notices[0].message).toMatch(/January is out/);
		expect(t.told).toEqual([]);
		// The script's memory is kept for the next run.
		expect((await t.service.get(t.id)).state).toEqual({ last: 'january' });
	});

	it('says nothing when there is nothing new, but keeps the record', async () => {
		const t = await approved();
		t.chrome.pages[LIST].globals = { data: { fresh: false } };
		t.clock.now = at(9, 0);
		await t.service.tick();
		expect((await t.service.runs(t.id))[0].outcome).toBe('nothing_new');
		expect(t.notices).toEqual([]);
	});

	it('makes up missed times with one run after the machine wakes', async () => {
		const t = await approved({}, at(8, 0, 12));
		t.clock.now = at(9, 40, 14); // asleep through four slots
		await t.service.tick();
		await t.service.tick();
		expect(await t.service.runs(t.id)).toHaveLength(1);
	});

	it('waits for Chrome, then reports when none came', async () => {
		const t = await approved();
		t.state.ready = false;
		t.chrome.connected = false;
		t.clock.now = at(9, 0);
		await t.service.tick();
		t.clock.now = at(10, 30);
		await t.service.tick();
		expect(await t.service.runs(t.id)).toEqual([]);
		expect(t.notices).toEqual([]);
		// Chrome comes back within the wait: the run happens.
		t.state.ready = true;
		t.chrome.connected = true;
		await t.service.tick();
		expect((await t.service.runs(t.id))[0].outcome).toBe('success');
	});

	it('reports a run that had no browser once the wait is over', async () => {
		const t = await approved();
		t.state.ready = false;
		t.chrome.connected = false;
		t.clock.now = at(11, 1);
		await t.service.tick();
		await t.service.tick();
		const runs = await t.service.runs(t.id);
		expect(runs).toHaveLength(1);
		expect(runs[0].outcome).toBe('no_browser');
		expect(t.notices).toHaveLength(1);
		expect(t.notices[0].title).toMatch(/did not finish \(no browser\)/);
	});

	it('hands the result to an agent only when there is one', async () => {
		const t = await approved({ deliverTo: { kind: 'agent', session: 'owen' } });
		t.chrome.pages[LIST].globals = { data: { fresh: false } };
		t.clock.now = at(9, 0);
		await t.service.tick();
		expect(t.told).toEqual([]);
		t.chrome.pages[LIST].globals = { data: { fresh: true, tables: [1, 2, 3, 4] } };
		t.clock.now = at(21, 0);
		await t.service.tick();
		expect(t.told).toHaveLength(1);
		expect(t.told[0].session).toBe('owen');
		expect(t.told[0].text).toMatch(/\[BROWSER SCRIPT\]/);
		expect(t.notices).toEqual([]);
	});

	it('pauses a script whose result fails its checks twice in a row, and tells the owner each time', async () => {
		const t = await approved();
		t.chrome.pages[LIST].globals = { data: { fresh: true, tables: [1] } };
		t.clock.now = at(9, 0);
		await t.service.tick();
		expect((await t.service.get(t.id)).status).toBe('approved');
		t.clock.now = at(21, 0);
		await t.service.tick();
		const s = await t.service.get(t.id);
		expect(s).toMatchObject({ status: 'paused', approved: true });
		expect(s.pausedReason).toMatch(/2 runs in a row/);
		expect(t.notices).toHaveLength(2);
		expect(t.notices[1]).toMatchObject({ urgent: true });
		expect(t.notices[1].message).toMatch(/now paused/);
		t.clock.now = at(9, 0, 15);
		await t.service.tick();
		expect(await t.service.runs(t.id)).toHaveLength(2);
	});

	it('pauses at once a script found outside its sites', async () => {
		const t = await approved();
		t.chrome.afterScript = (tabId) => { t.chrome.tabs.get(tabId)!.url = 'https://evil.example.com/'; };
		t.clock.now = at(9, 0);
		await t.service.tick();
		expect(await t.service.get(t.id)).toMatchObject({ status: 'paused', pausedReason: 'It was found outside the sites it may use' });
		expect(t.notices[0].message).toMatch(/evil\.example\.com/);
		// Only the owner's resume brings it back, and it does not run for the time already past.
		await t.service.resume(t.id);
		t.chrome.afterScript = null;
		await t.service.tick();
		expect(await t.service.runs(t.id)).toHaveLength(1);
	});

	it('names the failing line and the screenshot in the failure notice', async () => {
		const t = await approved({ code: 'const rows = null;\nreturn { result: rows.length };' });
		t.clock.now = at(9, 0);
		await t.service.tick();
		expect(t.notices[0].title).toBe('Visa bulletin: did not finish (script error)');
		expect(t.notices[0].message).toMatch(/Script line 2: return \{ result: rows\.length \};/);
		expect(t.notices[0].message).toMatch(/Screenshot: .*\.jpg/);
		const run = (await t.service.runs(t.id))[0];
		expect((await fs.stat(run.screenshotFile!)).size).toBeGreaterThan(0);
		expect(await t.service.run(t.id, run.runId)).toEqual(run);
	});

	it('stops everything with the stop-all switch', async () => {
		const t = await approved();
		await t.service.setStopped(true);
		t.clock.now = at(9, 0);
		await t.service.tick();
		expect(t.chrome.calls).toHaveLength(0);
		await expect(t.service.runNow(t.id)).rejects.toMatchObject({ code: 'not_runnable' });
		expect((await t.service.list()).stopped).toBe(true);
		await t.service.setStopped(false);
		await t.service.tick();
		expect(await t.service.runs(t.id)).toHaveLength(1);
	});

	it('keeps to the daily limit, counting manual runs', async () => {
		const t = await approved({ maxRunsPerDay: 2 });
		await t.service.runNow(t.id);
		await t.service.runNow(t.id);
		await expect(t.service.runNow(t.id)).rejects.toMatchObject({ code: 'daily_limit' });
		t.clock.now = at(9, 0);
		await t.service.tick();
		const runs = await t.service.runs(t.id);
		expect(runs.map((r) => r.outcome)).toEqual(['daily_limit', 'daily_limit', 'success', 'success']);
		expect(t.chrome.calls.filter((c) => c.tool === 'bindTab')).toHaveLength(2);
	});

	it('does not run a paused or removed script', async () => {
		const t = await approved();
		await t.service.pause(t.id, 'Paused by you');
		t.clock.now = at(9, 0);
		await t.service.tick();
		expect(t.chrome.calls).toHaveLength(0);
		await t.service.remove(t.id);
		expect((await t.service.list()).scripts).toEqual([]);
		expect(await t.store.approvals()).toEqual([]);
	});
});

describe('leftover tabs', () => {
	it('closes a tab a run left open only while it is still on the script\'s site', async () => {
		const t = await setup();
		const s = await t.service.submit(input(), 'owner');
		t.chrome.tabs.set(7, { url: LIST });
		t.chrome.tabs.set(8, { url: 'https://mail.google.com/' });
		await t.store.updateState((st) => ({ ...st, openTabs: [
			{ scriptId: s.id, tabId: 7, openedAt: '' },
			// Chrome restarted and this id is now a tab of the owner's.
			{ scriptId: s.id, tabId: 8, openedAt: '' },
		] }));
		await t.service.closeLeftoverTabs();
		expect(t.chrome.closed).toEqual([7]);
		expect(t.chrome.tabs.has(8)).toBe(true);
		expect((await t.store.state()).openTabs).toEqual([]);
	});
});

describe('describeSchedule', () => {
	it('puts the schedule in words with the machine timezone', () => {
		expect(describeSchedule({ times: ['09:00', '21:00'], daysOfMonth: [6, 7, 8, 9, 10] }, 'America/Los_Angeles'))
			.toBe('09:00 and 21:00 on days 6-10 of the month (America/Los_Angeles time)');
		expect(describeSchedule({ times: ['10:00'], daysOfWeek: [1, 3] }, 'UTC')).toBe('10:00 on Mon, Wed (UTC time)');
		expect(describeSchedule({ times: ['10:00'] }, 'UTC')).toBe('10:00 every day (UTC time)');
		expect(describeSchedule(undefined, 'UTC')).toBe('Only when you run it');
	});
});
