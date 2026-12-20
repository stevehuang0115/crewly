import {
	BrowserScriptInvalidError, billingWord, canonicalJson, failedChecks, parseAllowed, reviewFlags,
	scriptHash, syntaxProblem, urlAllowed, validateDefinition,
} from './browser-script-review.js';

const base = {
	name: 'Visa bulletin',
	description: 'Reads the visa bulletin tables',
	code: 'return { result: { tables: [] } };',
	startUrl: 'https://travel.state.gov/content/travel/en/legal/visa-law0/visa-bulletin.html',
	allowedUrls: ['travel.state.gov/content/travel/en/legal/visa-law0'],
};

describe('scriptHash', () => {
	it('is the same for the same definition whatever the key order', () => {
		const a = validateDefinition(base);
		const b = validateDefinition(Object.fromEntries(Object.entries(base).reverse()));
		expect(scriptHash(a)).toBe(scriptHash(b));
		expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
	});

	it('changes when the code, the sites, the schedule or the recipient change', () => {
		const h = scriptHash(validateDefinition(base));
		expect(scriptHash(validateDefinition({ ...base, code: `${base.code} ` }))).not.toBe(h);
		expect(scriptHash(validateDefinition({ ...base, allowedUrls: ['travel.state.gov'] }))).not.toBe(h);
		expect(scriptHash(validateDefinition({ ...base, schedule: { times: ['09:00'] } }))).not.toBe(h);
		expect(scriptHash(validateDefinition({ ...base, deliverTo: { kind: 'agent', session: 'owen' } }))).not.toBe(h);
		expect(scriptHash(validateDefinition({ ...base, startUrl: `${base.startUrl}?x=1` }))).not.toBe(h);
	});

	it('ignores fields that are not part of what the owner approves', () => {
		const def = validateDefinition(base);
		expect(scriptHash({ ...def, status: 'approved', state: { a: 1 }, lastSlot: 'x' } as never)).toBe(scriptHash(def));
	});
});

describe('urlAllowed', () => {
	const allowed = ['travel.state.gov/content/travel/en/legal/visa-law0'];
	it('allows the prefix and what is under it, on https and that host only', () => {
		expect(urlAllowed('https://travel.state.gov/content/travel/en/legal/visa-law0/visa-bulletin.html', allowed)).toBe(true);
		expect(urlAllowed('https://travel.state.gov/content/travel/en/legal/visa-law0', allowed)).toBe(true);
		expect(urlAllowed('https://travel.state.gov/content/travel/en/legal/visa-law0x/a', allowed)).toBe(false);
		expect(urlAllowed('https://travel.state.gov/content/travel/en/passports.html', allowed)).toBe(false);
		expect(urlAllowed('http://travel.state.gov/content/travel/en/legal/visa-law0/a', allowed)).toBe(false);
		expect(urlAllowed('https://evil.travel.state.gov/content/travel/en/legal/visa-law0/a', allowed)).toBe(false);
		expect(urlAllowed('https://travel.state.gov.evil.com/content/travel/en/legal/visa-law0/a', allowed)).toBe(false);
		expect(urlAllowed('https://user@travel.state.gov/content/travel/en/legal/visa-law0/a', allowed)).toBe(false);
		expect(urlAllowed('about:blank', allowed)).toBe(false);
	});

	it('cannot be walked out of with dot segments', () => {
		expect(urlAllowed('https://travel.state.gov/content/travel/en/legal/visa-law0/../../passports.html', allowed)).toBe(false);
	});

	it('has no wildcard form', () => {
		expect(parseAllowed('*')).toBeNull();
		expect(parseAllowed('*.state.gov')).toBeNull();
		expect(parseAllowed('localhost')).toBeNull();
		expect(parseAllowed('example.com/a*')).toBeNull();
		expect(parseAllowed('https://Example.com')).toEqual({ host: 'example.com', path: '/' });
	});
});

describe('billingWord', () => {
	it('finds pages where money changes hands', () => {
		expect(billingWord('https://example.com/account/billing')).toBe('billing');
		expect(billingWord('https://example.com/checkout/step-2')).toBe('checkout');
		expect(billingWord('https://pay.example.com/')).toBe('pay');
		expect(billingWord('https://example.com/display/papers')).toBeNull();
		expect(billingWord('https://travel.state.gov/content/travel/en/legal/visa-law0/visa-bulletin.html')).toBeNull();
	});
});

describe('reviewFlags', () => {
	it('points at requests, cookies, clicks, navigation and run-time code, with the line', () => {
		const code = [
			'const t = document.querySelectorAll("table");',
			'await fetch("/x");',
			'const c = document.cookie;',
			'document.querySelector("button").click();',
			'location.href = "https://x";',
			'// fetch in a comment is not a finding',
			'eval("1");',
		].join('\n');
		const flags = reviewFlags(code);
		expect(flags.map((f) => [f.line, f.kind])).toEqual([[2, 'network'], [3, 'cookie'], [4, 'click'], [5, 'network'], [5, 'navigate'], [7, 'dynamic-code']]);
		expect(flags[0].source).toBe('await fetch("/x");');
	});

	it('does not flag reading where the page is', () => {
		expect(reviewFlags('const url = location.href;\nif (location.href === "https://x") return { result: url };')).toEqual([]);
		expect(reviewFlags('location.assign("/x");').map((f) => f.kind)).toEqual(['navigate']);
	});

	it('finds nothing in a script that only reads', () => {
		expect(reviewFlags('const rows = Array.from(document.querySelectorAll("tr")).map((r) => r.textContent);\nreturn { result: rows };')).toEqual([]);
	});
});

describe('validateDefinition', () => {
	const problemsOf = (input: unknown): string[] => {
		try {
			validateDefinition(input);
			return [];
		} catch (err) {
			return (err as BrowserScriptInvalidError).problems;
		}
	};

	it('fills in defaults', () => {
		expect(validateDefinition(base)).toMatchObject({ deliverTo: { kind: 'owner' }, checks: [], maxRunsPerDay: 6, timeoutMs: 30_000 });
	});

	it('lists everything wrong at once', () => {
		const p = problemsOf({ name: '', code: 'return {', startUrl: 'https://other.com/', allowedUrls: ['*'] });
		expect(p.join('\n')).toMatch(/name is required/);
		expect(p.join('\n')).toMatch(/description is required/);
		expect(p.join('\n')).toMatch(/not host\/path/);
		expect(p.join('\n')).toMatch(/does not parse/);
	});

	it('refuses a start page outside the allowed sites, or on a billing page', () => {
		expect(problemsOf({ ...base, startUrl: 'https://travel.state.gov/other' }).join()).toMatch(/startUrl is not inside allowedUrls/);
		expect(problemsOf({ ...base, startUrl: 'https://example.com/billing', allowedUrls: ['example.com'] }).join()).toMatch(/billing page/);
	});

	it('refuses a script that carries a password or key', () => {
		expect(problemsOf({ ...base, code: 'const password = "hunter2hunter2"; return {};' }).join()).toMatch(/password or key/);
	});

	it('checks the schedule, the checks and the recipient', () => {
		expect(problemsOf({ ...base, schedule: { times: ['9:00'] } }).join()).toMatch(/HH:MM/);
		expect(problemsOf({ ...base, schedule: { times: ['09:00'], daysOfMonth: [0] } }).join()).toMatch(/1-31/);
		expect(problemsOf({ ...base, checks: [{ path: 'tables', rule: 'length' }] }).join()).toMatch(/whole number/);
		expect(problemsOf({ ...base, deliverTo: { kind: 'agent' } }).join()).toMatch(/deliverTo/);
		expect(validateDefinition({ ...base, schedule: { times: ['21:00', '09:00', '09:00'], daysOfMonth: [8, 6, 7] } }).schedule)
			.toEqual({ times: ['09:00', '21:00'], daysOfMonth: [6, 7, 8] });
	});

	it('reports the line of a syntax error', () => {
		expect(syntaxProblem('const a = 1;\nconst b = ;\nreturn a;')).toMatch(/line 2/);
		expect(syntaxProblem('const x = await Promise.resolve(1);\nreturn { result: x };')).toBeNull();
	});
});

describe('failedChecks', () => {
	const result = { tables: [1, 2, 3, 4], spot: { chinaEb2: '01JAN21', empty: '' }, month: 'january' };
	it('passes a result that meets every rule', () => {
		expect(failedChecks(result, [
			{ path: 'tables', rule: 'length', value: 4 },
			{ path: 'spot.chinaEb2', rule: 'nonEmpty' },
			{ path: 'month', rule: 'equals', value: 'january' },
			{ path: 'tables', rule: 'minLength', value: 2 },
			{ path: '', rule: 'present' },
		])).toEqual([]);
	});

	it('says what failed in words', () => {
		expect(failedChecks(result, [
			{ path: 'tables', rule: 'length', value: 5 },
			{ path: 'spot.empty', rule: 'nonEmpty' },
			{ path: 'spot.missing', rule: 'present' },
			{ path: 'month', rule: 'equals', value: 'march' },
		])).toEqual([
			'tables has 4 items, expected 5',
			'spot.empty is empty',
			'spot.missing is missing',
			'month is "january", expected "march"',
		]);
		expect(failedChecks(null, [{ path: 'tables', rule: 'minLength', value: 1 }])).toEqual(['tables has no items, expected at least 1']);
	});
});
