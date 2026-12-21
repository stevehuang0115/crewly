import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { LimitsBudgetError, LimitsBudgetsStore } from './limits-budgets.store.js';

let home: string;
beforeEach(() => {
	home = mkdtempSync(path.join(tmpdir(), 'limits-budgets-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('LimitsBudgetsStore', () => {
	it('sets, rounds to cents, keeps across instances, and clears', () => {
		const store = new LimitsBudgetsStore(home);
		expect(store.all()).toEqual({});
		expect(store.set('claude-code@key', 200)).toEqual({ 'claude-code@key': 200 });
		expect(store.set('antigravity-cli@api', 49.999)).toEqual({ 'claude-code@key': 200, 'antigravity-cli@api': 50 });
		expect(new LimitsBudgetsStore(home).all()).toEqual({ 'claude-code@key': 200, 'antigravity-cli@api': 50 });
		expect(store.set('claude-code@key', null)).toEqual({ 'antigravity-cli@api': 50 });
		expect(JSON.parse(readFileSync(path.join(home, 'limits.json'), 'utf8'))).toEqual({ budgets: { 'antigravity-cli@api': 50 } });
	});

	it('refuses a login that is not a runtime target, and an amount that is not a positive number', () => {
		const store = new LimitsBudgetsStore(home);
		for (const target of ['', '../x', 'claude code', 42, undefined]) expect(() => store.set(target, 10)).toThrow(LimitsBudgetError);
		for (const usd of [0, -5, Number.NaN, '10', 1e9, undefined]) expect(() => store.set('claude-code@key', usd)).toThrow(LimitsBudgetError);
		expect(store.all()).toEqual({});
	});

	it('reads only valid entries from a file edited by hand, and nothing from a broken one', () => {
		writeFileSync(path.join(home, 'limits.json'), JSON.stringify({ budgets: { 'claude-code@key': 20, 'bad target': 5, 'codex-cli': -1, 'crewly-agent': '9' } }));
		expect(new LimitsBudgetsStore(home).all()).toEqual({ 'claude-code@key': 20 });
		writeFileSync(path.join(home, 'limits.json'), '{');
		expect(new LimitsBudgetsStore(home).all()).toEqual({});
	});
});
