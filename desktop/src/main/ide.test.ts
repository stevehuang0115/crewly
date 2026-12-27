import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstUrl, idePathOf, setupOwed, startUrl, testOpenUrl, type IdeAsk } from './ide';

/** A clock that only moves when the code sleeps, and answers given in turn. */
function fake(answers: Array<{ status: number; body?: unknown } | Error>): IdeAsk & { asked: number } {
	let t = 0;
	const state = {
		asked: 0,
		fetch: async () => {
			const a = answers[Math.min(state.asked++, answers.length - 1)];
			if (a instanceof Error) throw a;
			return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body };
		},
		sleep: async (ms: number) => {
			t += ms;
		},
		now: () => t,
	};
	return state;
}

const BASE = 'http://localhost:8787';
const YES = { status: 200, body: { available: true, version: '1.0.413', url: '/portal/next/home' } };
const NOT_YET = { status: 200, body: { available: false, version: null, url: null } };

test('opens the IDE when Crewly has it', async () => {
	assert.equal(await startUrl(BASE, 8000, fake([YES])), `${BASE}/portal/next/home`);
});

test('waits for an IDE that is still arriving (first run)', async () => {
	const ask = fake([NOT_YET, new Error('busy'), NOT_YET, YES]);
	assert.equal(await startUrl(BASE, 8000, ask), `${BASE}/portal/next/home`);
	assert.equal(ask.asked, 4);
});

test('settles for the dashboard when no IDE arrives in time', async () => {
	const ask = fake([NOT_YET]);
	assert.equal(await startUrl(BASE, 3000, ask), BASE);
	assert.equal(ask.asked, 4);
});

test('does not wait on a Crewly from before the IDE', async () => {
	const ask = fake([{ status: 404 }]);
	assert.equal(await startUrl(BASE, 8000, ask), BASE);
	assert.equal(ask.asked, 1);
});

test('takes only a path on this Crewly', () => {
	assert.equal(idePathOf({ success: true, data: { available: true, url: '/portal/next/home' } }), '/portal/next/home');
	assert.equal(idePathOf({ available: true, url: 'https://elsewhere.test/x' }), null);
	assert.equal(idePathOf({ available: true, url: '//elsewhere.test/x' }), null);
	assert.equal(idePathOf({ available: false, url: '/portal/next/home' }), null);
	assert.equal(idePathOf(null), null);
});

const READY = { success: true, data: { orcHarness: 'claude-code', harnesses: [{ id: 'claude-code', installed: true, loginState: 'logged_in' }] } };
const FRESH = { success: true, data: { orcHarness: null, harnesses: [{ id: 'claude-code', installed: false, loginState: 'unknown' }] } };

test('setup is owed with no orchestrator tool, one not installed, or one signed out; never on an empty answer', () => {
	assert.equal(setupOwed(FRESH), true);
	assert.equal(setupOwed({ data: { orcHarness: 'codex-cli', harnesses: [{ id: 'codex-cli', installed: false }] } }), true);
	assert.equal(setupOwed({ data: { orcHarness: 'codex-cli', harnesses: [{ id: 'codex-cli', installed: true, loginState: 'logged_out' }] } }), true);
	assert.equal(setupOwed(READY), false);
	assert.equal(setupOwed({ data: { orcHarness: 'crewly-agent', harnesses: [{ id: 'claude-code', installed: false }] } }), false);
	assert.equal(setupOwed(null), false);
	assert.equal(setupOwed({ data: {} }), false);
});

test('a new computer opens the dashboard (which leads through setup), a set-up one the IDE', async () => {
	assert.equal(await firstUrl(BASE, 8000, fake([{ status: 200, body: FRESH }, YES])), BASE);
	assert.equal(await firstUrl(BASE, 8000, fake([{ status: 200, body: READY }, YES])), `${BASE}/portal/next/home`);
	assert.equal(await firstUrl(BASE, 8000, fake([new Error('busy'), YES])), `${BASE}/portal/next/home`);
});

test('a test may name the page to open, on this Crewly only', () => {
	assert.equal(testOpenUrl(BASE, '/portal/next/home'), `${BASE}/portal/next/home`);
	assert.equal(testOpenUrl(BASE, undefined), null);
	assert.equal(testOpenUrl(BASE, '//evil.example/x'), null);
	assert.equal(testOpenUrl(BASE, 'https://evil.example'), null);
	assert.equal(testOpenUrl(BASE, '/a?b=c'), null);
});
