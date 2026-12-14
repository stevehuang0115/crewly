/**
 * What is checked about a browser script before and while it runs: the shape
 * of a submission, the fingerprint an approval is tied to, where the tab may
 * be, and the things in the code an owner should see before saying yes.
 *
 * Nothing here can prove a script only reads. The owner decides that when
 * reviewing; the flags only point at the lines worth reading.
 *
 * @module services/browser-scripts/browser-script-review
 */

import { createHash } from 'crypto';
import * as vm from 'vm';
import { BROWSER_SCRIPT_CONSTANTS } from '../../constants.js';
import type {
	BrowserScriptCheck,
	BrowserScriptDefinition,
	BrowserScriptFlag,
	BrowserScriptSchedule,
} from './browser-script.types.js';

/** A submission that cannot be stored, with what is wrong in words. */
export class BrowserScriptInvalidError extends Error {
	/**
	 * @param problems - Each thing wrong with the submission
	 */
	constructor(public readonly problems: string[]) {
		super(problems.join('; '));
		this.name = 'BrowserScriptInvalidError';
	}
}

/**
 * JSON with object keys in a fixed order, so equal definitions hash equal.
 *
 * @param value - Any JSON value
 * @returns Canonical JSON text
 */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
	if (value && typeof value === 'object') {
		const obj = value as Record<string, unknown>;
		return `{${Object.keys(obj)
			.filter((k) => obj[k] !== undefined)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
			.join(',')}}`;
	}
	return JSON.stringify(value ?? null);
}

/** The fields an approval covers. */
const DEFINITION_KEYS: Array<keyof BrowserScriptDefinition> = [
	'name', 'description', 'code', 'startUrl', 'allowedUrls', 'waitFor', 'checks',
	'schedule', 'deliverTo', 'maxRunsPerDay', 'timeoutMs', 'browser',
];

/**
 * Only the approved fields of a script.
 *
 * @param script - A definition, or a record carrying one
 * @returns The definition alone
 */
export function definitionOf(script: BrowserScriptDefinition): BrowserScriptDefinition {
	const out: Record<string, unknown> = {};
	for (const key of DEFINITION_KEYS) if (script[key] !== undefined) out[key] = script[key];
	return out as unknown as BrowserScriptDefinition;
}

/**
 * Fingerprint of everything the owner approves. Change one character of the
 * code, the sites, the schedule or the recipient and it changes.
 *
 * @param script - The definition
 * @returns sha256 hex
 */
export function scriptHash(script: BrowserScriptDefinition): string {
	return createHash('sha256').update(canonicalJson(definitionOf(script))).digest('hex');
}

/**
 * Parse `host/path-prefix` (a scheme is tolerated and dropped).
 *
 * @param entry - Allowlist entry
 * @returns Host and path prefix, or null when it is not one
 */
export function parseAllowed(entry: string): { host: string; path: string } | null {
	const raw = entry.trim().replace(/^https?:\/\//i, '');
	const slash = raw.indexOf('/');
	const host = (slash === -1 ? raw : raw.slice(0, slash)).toLowerCase();
	const path = slash === -1 ? '/' : raw.slice(slash);
	// A real host name: no wildcards, no port tricks, at least one dot.
	if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) return null;
	if (/[*?#\s]/.test(path)) return null;
	return { host, path };
}

/**
 * Whether a URL is inside a script's allowed sites: https, the exact host,
 * and a path under the allowed prefix.
 *
 * @param url - Where the tab is
 * @param allowed - The script's `allowedUrls`
 * @returns True when the script may be there
 */
export function urlAllowed(url: string, allowed: string[]): boolean {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return false;
	}
	if (u.protocol !== 'https:' || u.username || u.password) return false;
	const host = u.hostname.toLowerCase();
	return allowed.some((entry) => {
		const a = parseAllowed(entry);
		if (!a || a.host !== host) return false;
		if (a.path === '/') return true;
		// `/a/b` allows `/a/b` and `/a/b/…`, not `/a/bc`.
		const prefix = a.path.endsWith('/') ? a.path : `${a.path}/`;
		return u.pathname === a.path || u.pathname.startsWith(prefix) || `${u.pathname}/` === prefix;
	});
}

/**
 * Whether a URL looks like a place money changes hands. Scripts never run
 * there, approved or not.
 *
 * @param url - Where the tab is
 * @returns The word that matched, or null
 */
export function billingWord(url: string): string | null {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return null;
	}
	const hay = `${u.hostname}${u.pathname}`.toLowerCase();
	return BROWSER_SCRIPT_CONSTANTS.BILLING_WORDS.find((w) => new RegExp(`(^|[^a-z])${w}([^a-z]|$)`).test(hay)) ?? null;
}

/** Things in the code worth the owner's eye, and what each means. */
const FLAG_PATTERNS: Array<{ kind: string; note: string; re: RegExp }> = [
	{ kind: 'network', note: 'sends a request from the page', re: /\b(fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource)\b/ },
	{ kind: 'network', note: 'loads something by adding an element with a URL', re: /\.(src|href|action)\s*=[^=]/ },
	{ kind: 'cookie', note: 'reads or writes cookies', re: /\bdocument\s*\.\s*cookie\b|\bcookieStore\b/ },
	{ kind: 'storage', note: 'reads or writes site storage', re: /\b(localStorage|sessionStorage|indexedDB)\b/ },
	{ kind: 'click', note: 'clicks, submits or types', re: /\.\s*(click|submit|requestSubmit|dispatchEvent|focus)\s*\(|\.value\s*=[^=]/ },
	{ kind: 'navigate', note: 'moves the page somewhere', re: /\blocation\s*(\.\s*href\s*=[^=]|\.\s*(assign|replace|reload)\s*\(|=[^=])|\bwindow\s*\.\s*open\b|\bhistory\s*\.\s*(pushState|replaceState|back|forward|go)\b/ },
	{ kind: 'dynamic-code', note: 'builds code at run time, which this review cannot read', re: /\beval\s*\(|\bnew\s+Function\b|\bimport\s*\(|\bsetTimeout\s*\(\s*["'`]/ },
	{ kind: 'secret', note: 'looks like a password or key written into the script', re: /(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["'`][^"'`]{6,}/i },
];

/**
 * The lines an owner should read before approving. A clean list means this
 * review found nothing, not that the script is safe: code can be written to
 * get past a pattern check.
 *
 * @param code - The script body
 * @returns Flags, in line order
 */
export function reviewFlags(code: string): BrowserScriptFlag[] {
	const flags: BrowserScriptFlag[] = [];
	code.split('\n').forEach((source, i) => {
		const text = source.replace(/^\s*\/\/.*$/, '');
		for (const p of FLAG_PATTERNS) {
			if (p.re.test(text) && !flags.some((f) => f.line === i + 1 && f.kind === p.kind)) {
				flags.push({ kind: p.kind, note: p.note, line: i + 1, source: source.trim().slice(0, 160) });
			}
		}
	});
	return flags;
}

/**
 * Whether the code parses as the body of `async (ctx, log) => { … }`. It is
 * compiled, never run.
 *
 * @param code - The script body
 * @returns Null when it parses, else the error with its line in the script
 */
export function syntaxProblem(code: string): string | null {
	try {
		new vm.Script(`(async (ctx, log) => {\n${code}\n})`, { filename: 'script.js' });
		return null;
	} catch (err) {
		const e = err as Error;
		const line = /script\.js:(\d+)/.exec(e.stack ?? '');
		return `${e.message}${line ? ` (line ${Number(line[1]) - 1})` : ''}`;
	}
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function scheduleProblems(s: BrowserScriptSchedule): string[] {
	const problems: string[] = [];
	if (!Array.isArray(s.times) || s.times.length === 0) problems.push('schedule.times needs at least one HH:MM time');
	else if (s.times.some((t) => typeof t !== 'string' || !TIME_RE.test(t))) problems.push('schedule.times must be HH:MM (24 h)');
	else if (s.times.length > BROWSER_SCRIPT_CONSTANTS.MAX_TIMES_PER_DAY) problems.push(`schedule.times has more than ${BROWSER_SCRIPT_CONSTANTS.MAX_TIMES_PER_DAY} times`);
	const ints = (v: unknown, lo: number, hi: number): boolean =>
		v === undefined || (Array.isArray(v) && v.every((n) => Number.isInteger(n) && n >= lo && n <= hi));
	if (!ints(s.daysOfMonth, 1, 31)) problems.push('schedule.daysOfMonth must be numbers 1-31');
	if (!ints(s.daysOfWeek, 0, 6)) problems.push('schedule.daysOfWeek must be numbers 0-6 (0 is Sunday)');
	return problems;
}

const CHECK_RULES = new Set<BrowserScriptCheck['rule']>(['present', 'nonEmpty', 'length', 'minLength', 'equals']);

/**
 * Turn a submission into a definition, or say everything wrong with it.
 *
 * @param input - Body of a create / update request
 * @returns The definition, with defaults filled in
 * @throws BrowserScriptInvalidError listing every problem
 */
export function validateDefinition(input: unknown): BrowserScriptDefinition {
	const C = BROWSER_SCRIPT_CONSTANTS;
	const b = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
	const problems: string[] = [];
	const str = (key: string, max: number): string => {
		const v = b[key];
		if (typeof v !== 'string' || !v.trim()) {
			problems.push(`${key} is required`);
			return '';
		}
		if (v.length > max) problems.push(`${key} is longer than ${max} characters`);
		return v;
	};
	const name = str('name', 80).trim();
	const description = str('description', 600).trim();
	const code = str('code', C.MAX_CODE_CHARS);
	const startUrl = str('startUrl', 2000).trim();

	const allowedUrls = Array.isArray(b.allowedUrls) ? b.allowedUrls.filter((x): x is string => typeof x === 'string').map((x) => x.trim()) : [];
	if (allowedUrls.length === 0) problems.push('allowedUrls needs at least one host/path entry');
	for (const entry of allowedUrls) if (!parseAllowed(entry)) problems.push(`allowedUrls entry "${entry}" is not host/path (no wildcards)`);
	if (startUrl && allowedUrls.length > 0 && allowedUrls.every(parseAllowed)) {
		if (!urlAllowed(startUrl, allowedUrls)) problems.push('startUrl is not inside allowedUrls (https only)');
		const word = billingWord(startUrl);
		if (word) problems.push(`startUrl looks like a ${word} page; scripts never run there`);
	}
	if (code) {
		const syntax = syntaxProblem(code);
		if (syntax) problems.push(`code does not parse: ${syntax}`);
		const secret = reviewFlags(code).find((f) => f.kind === 'secret');
		if (secret) problems.push(`code line ${secret.line} looks like a password or key; scripts must not carry one`);
	}

	let waitFor: BrowserScriptDefinition['waitFor'];
	if (b.waitFor !== undefined && b.waitFor !== null) {
		const w = b.waitFor as Record<string, unknown>;
		const selector = typeof w.selector === 'string' && w.selector.trim() ? w.selector.trim() : undefined;
		const text = typeof w.text === 'string' && w.text.trim() ? w.text.trim() : undefined;
		if (!selector && !text) problems.push('waitFor needs a selector or a text');
		const t = w.timeoutMs === undefined ? undefined : Number(w.timeoutMs);
		if (t !== undefined && !(t >= 1000 && t <= C.MAX_WAIT_MS)) problems.push(`waitFor.timeoutMs must be 1000-${C.MAX_WAIT_MS}`);
		waitFor = { ...(selector ? { selector } : {}), ...(text ? { text } : {}), ...(t !== undefined ? { timeoutMs: t } : {}) };
	}

	const checks: BrowserScriptCheck[] = [];
	if (b.checks !== undefined && !Array.isArray(b.checks)) problems.push('checks must be a list');
	for (const raw of Array.isArray(b.checks) ? b.checks : []) {
		const c = (raw ?? {}) as Record<string, unknown>;
		const rule = c.rule as BrowserScriptCheck['rule'];
		if (typeof c.path !== 'string' || !CHECK_RULES.has(rule)) {
			problems.push('each check needs a path and a rule (present, nonEmpty, length, minLength, equals)');
			continue;
		}
		if ((rule === 'length' || rule === 'minLength') && !Number.isInteger(c.value)) problems.push(`check ${c.path}: ${rule} needs a whole number value`);
		if (rule === 'equals' && c.value === undefined) problems.push(`check ${c.path}: equals needs a value`);
		checks.push({ path: c.path, rule, ...(c.value !== undefined ? { value: c.value as BrowserScriptCheck['value'] } : {}) });
	}

	let schedule: BrowserScriptSchedule | undefined;
	if (b.schedule !== undefined && b.schedule !== null) {
		const s = b.schedule as BrowserScriptSchedule;
		const sp = scheduleProblems(s);
		problems.push(...sp);
		if (sp.length === 0) {
			schedule = {
				times: [...new Set(s.times)].sort(),
				...(s.daysOfMonth?.length ? { daysOfMonth: [...new Set(s.daysOfMonth)].sort((x, y) => x - y) } : {}),
				...(s.daysOfWeek?.length ? { daysOfWeek: [...new Set(s.daysOfWeek)].sort((x, y) => x - y) } : {}),
			};
		}
	}

	let deliverTo: BrowserScriptDefinition['deliverTo'] = { kind: 'owner' };
	const d = b.deliverTo as Record<string, unknown> | undefined;
	if (d !== undefined && d !== null) {
		if (d.kind === 'owner') deliverTo = { kind: 'owner' };
		else if (d.kind === 'agent' && typeof d.session === 'string' && d.session.trim()) deliverTo = { kind: 'agent', session: d.session.trim() };
		else problems.push('deliverTo must be {kind:"owner"} or {kind:"agent", session}');
	}

	const num = (key: string, fallback: number, lo: number, hi: number): number => {
		if (b[key] === undefined || b[key] === null) return fallback;
		const v = Number(b[key]);
		if (!Number.isInteger(v) || v < lo || v > hi) {
			problems.push(`${key} must be a whole number ${lo}-${hi}`);
			return fallback;
		}
		return v;
	};
	const maxRunsPerDay = num('maxRunsPerDay', C.DEFAULT_MAX_RUNS_PER_DAY, 1, C.MAX_RUNS_PER_DAY);
	const timeoutMs = num('timeoutMs', C.DEFAULT_TIMEOUT_MS, 1000, C.MAX_TIMEOUT_MS);
	const browser = typeof b.browser === 'string' && b.browser.trim() ? b.browser.trim() : undefined;

	if (problems.length > 0) throw new BrowserScriptInvalidError(problems);
	return {
		name, description, code, startUrl, allowedUrls,
		...(waitFor ? { waitFor } : {}),
		checks,
		...(schedule ? { schedule } : {}),
		deliverTo, maxRunsPerDay, timeoutMs,
		...(browser ? { browser } : {}),
	};
}

/**
 * Read a dot path out of a result.
 *
 * @param value - The result
 * @param path - `a.b.0.c`; empty returns the value
 * @returns What is there, or undefined
 */
export function valueAt(value: unknown, path: string): unknown {
	if (!path) return value;
	let cur: unknown = value;
	for (const key of path.split('.')) {
		if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
		cur = (cur as Record<string, unknown>)[key];
	}
	return cur;
}

/**
 * Check a result against a script's rules.
 *
 * @param result - What the script returned
 * @param checks - The script's rules
 * @returns Each failed rule in words; empty when all pass
 */
export function failedChecks(result: unknown, checks: BrowserScriptCheck[]): string[] {
	const sizeOf = (v: unknown): number | null =>
		typeof v === 'string' || Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : null;
	const failed: string[] = [];
	for (const c of checks) {
		const v = valueAt(result, c.path);
		const where = c.path || 'the result';
		const size = sizeOf(v);
		if (c.rule === 'present' && (v === null || v === undefined)) failed.push(`${where} is missing`);
		if (c.rule === 'nonEmpty' && !(size !== null ? size > 0 : v !== null && v !== undefined && v !== '')) failed.push(`${where} is empty`);
		if (c.rule === 'length' && size !== c.value) failed.push(`${where} has ${size ?? 'no'} items, expected ${c.value}`);
		if (c.rule === 'minLength' && !(size !== null && size >= Number(c.value))) failed.push(`${where} has ${size ?? 'no'} items, expected at least ${c.value}`);
		if (c.rule === 'equals' && v !== c.value) failed.push(`${where} is ${JSON.stringify(v)}, expected ${JSON.stringify(c.value)}`);
	}
	return failed;
}
