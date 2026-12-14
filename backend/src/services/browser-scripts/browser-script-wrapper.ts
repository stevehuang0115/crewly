/**
 * The code Crewly actually sends to the page for one step of a browser
 * script, and how its answer is read back.
 *
 * The owner's code is wrapped so that a run can be traced afterwards without
 * running it again: the script's `log()` lines come back with the answer, a
 * thrown error comes back with its stack, and the stack's line numbers are
 * turned into line numbers of the script as the owner reads it.
 *
 * @module services/browser-scripts/browser-script-wrapper
 */

import { BROWSER_SCRIPT_CONSTANTS } from '../../constants.js';
import type { BrowserScriptError, BrowserScriptLogLine } from './browser-script.types.js';

/** Name the page's engine reports for the script in stacks. */
const SOURCE_NAME = 'crewly-browser-script.js';

/**
 * A stack frame inside the evaluated code. The engine uses the source name
 * when it honours `sourceURL`, and `<anonymous>` when it does not.
 */
const frameRe = (): RegExp => /(?:crewly-browser-script\.js|evalmachine\.<anonymous>|<anonymous>):(\d+):(\d+)/g;

/** What the script is told about the run. */
export interface ScriptContext {
	/** 0 for the first page, +1 for each `next` */
	step: number;
	/** What the previous step returned */
	prev: unknown;
	/** What the script kept from earlier runs */
	state: unknown;
}

/** What a step of the script returned, as read back. */
export interface ScriptAnswer {
	ok: boolean;
	/** The script's return value (ok) */
	out?: {
		result?: unknown;
		summary?: string;
		nothingNew?: boolean;
		next?: string;
		state?: unknown;
	};
	error?: BrowserScriptError;
	timedOut?: boolean;
	logs: BrowserScriptLogLine[];
	/** `location.href` as the page reported it */
	url?: string;
}

/**
 * The extension evaluates in REPL mode, where an expression that is a
 * promise comes back as an empty object instead of its value; only a
 * top-level `await` is waited for (checked against Chrome 158).
 */
export const TOP_LEVEL_AWAIT = 'await ';

const HEAD = [
	`${TOP_LEVEL_AWAIT}(async () => {`,
	'const __t0 = Date.now(); const __logs = [];',
	'const __s = (v) => { try { return typeof v === "string" ? v : JSON.stringify(v); } catch (e) { return String(v); } };',
	`const log = (...a) => { if (__logs.length < ${BROWSER_SCRIPT_CONSTANTS.MAX_LOG_LINES}) __logs.push({ t: Date.now() - __t0, m: a.map(__s).join(" ").slice(0, ${BROWSER_SCRIPT_CONSTANTS.MAX_LOG_LINE_CHARS}) }); };`,
	'const __done = (o) => JSON.stringify(Object.assign(o, { logs: __logs, url: location.href }));',
	'let __timer;',
	'try {',
	'const __out = await Promise.race([',
	'(async (ctx, log) => {',
];

/** Lines of wrapper before the first line of the owner's code. */
export const CODE_LINE_OFFSET = HEAD.length;

/**
 * The expression sent to the page for one step.
 *
 * @param code - The owner's script body
 * @param ctx - What the script is told
 * @param timeoutMs - Longest the step may take
 * @returns JavaScript that evaluates to a JSON string ({@link readAnswer})
 */
export function wrapScript(code: string, ctx: ScriptContext, timeoutMs: number): string {
	// The context goes in as a JSON string literal, so nothing in it can be read as code.
	const ctxLiteral = JSON.stringify(JSON.stringify(ctx ?? null));
	return [
		...HEAD,
		code,
		`})(JSON.parse(${ctxLiteral}), log),`,
		`new Promise((_, rej) => { __timer = setTimeout(() => rej(Object.assign(new Error("The script did not finish in ${Math.round(timeoutMs / 1000)} s"), { name: "CrewlyTimeout" })), ${timeoutMs}); }),`,
		']);',
		'return __done({ ok: true, out: __out === undefined ? null : __out });',
		'} catch (e) {',
		'return __done({ ok: false, error: { name: e && e.name, message: String(e && e.message !== undefined ? e.message : e), stack: e && e.stack ? String(e.stack) : undefined } });',
		'} finally { clearTimeout(__timer); }',
		'})()',
		`//# sourceURL=${SOURCE_NAME}`,
	].join('\n');
}

/**
 * Where in the owner's script an error was thrown, from its stack.
 *
 * @param stack - `Error.stack` from the page
 * @param code - The owner's script body
 * @returns Line (1-based, in the script), column and the line's text; empty when the stack has no frame in the script
 */
export function locateError(stack: string | undefined, code: string): Pick<BrowserScriptError, 'line' | 'column' | 'source'> {
	if (!stack) return {};
	const lines = code.split('\n');
	const re = frameRe();
	for (let m = re.exec(stack); m; m = re.exec(stack)) {
		const line = Number(m[1]) - CODE_LINE_OFFSET;
		if (line >= 1 && line <= lines.length) {
			return { line, column: Number(m[2]), source: lines[line - 1].trim().slice(0, 200) };
		}
	}
	return {};
}

/**
 * A stack with the wrapper's line numbers replaced by the script's, and the
 * wrapper's own frames left out.
 *
 * @param stack - `Error.stack` from the page
 * @param code - The owner's script body
 * @returns The stack as the owner should read it
 */
export function ownerStack(stack: string | undefined, code: string): string | undefined {
	if (!stack) return undefined;
	const count = code.split('\n').length;
	const out: string[] = [];
	for (const frame of stack.split('\n')) {
		const m = frameRe().exec(frame);
		if (!m) {
			out.push(frame);
			continue;
		}
		const line = Number(m[1]) - CODE_LINE_OFFSET;
		if (line >= 1 && line <= count) out.push(frame.replace(frameRe(), `script:${line}:${m[2]}`));
	}
	return out.slice(0, 12).join('\n');
}

/**
 * Read what the page sent back for a step.
 *
 * @param value - The extension's `executeJs` value
 * @param code - The owner's script body, to place an error
 * @returns The answer; a value that is not ours is an error answer
 */
export function readAnswer(value: unknown, code: string): ScriptAnswer {
	let parsed: Record<string, unknown> | null = null;
	try {
		parsed = typeof value === 'string' ? (JSON.parse(value) as Record<string, unknown>) : null;
	} catch {
		parsed = null;
	}
	if (!parsed || typeof parsed.ok !== 'boolean') {
		return { ok: false, logs: [], error: { message: 'The page did not return an answer from the script' } };
	}
	const logs: BrowserScriptLogLine[] = (Array.isArray(parsed.logs) ? parsed.logs : []).map((l) => {
		const line = l as { t?: number; m?: string };
		return { t: Number(line.t) || 0, source: 'script' as const, text: String(line.m ?? '') };
	});
	const url = typeof parsed.url === 'string' ? parsed.url : undefined;
	if (parsed.ok) {
		const out = parsed.out && typeof parsed.out === 'object' && !Array.isArray(parsed.out) ? (parsed.out as ScriptAnswer['out']) : { result: parsed.out };
		return { ok: true, out, logs, url };
	}
	const e = (parsed.error ?? {}) as { name?: string; message?: string; stack?: string };
	return {
		ok: false,
		logs,
		url,
		timedOut: e.name === 'CrewlyTimeout',
		error: {
			...(e.name ? { name: e.name } : {}),
			message: e.message || 'The script threw',
			...locateError(e.stack, code),
			...(e.stack ? { stack: ownerStack(e.stack, code) } : {}),
		},
	};
}

/**
 * The fixed probe Crewly runs to see whether a page is ready. Not the
 * owner's code.
 *
 * @param selector - Selector that must match, if any
 * @param text - Text the body must contain, if any
 * @returns JavaScript that evaluates to a JSON string
 */
export function readyProbe(selector: string | undefined, text: string | undefined): string {
	return [
		'(() => {',
		`const sel = ${JSON.stringify(selector ?? null)}; const txt = ${JSON.stringify(text ?? null)};`,
		'let hasSel = true; try { hasSel = sel ? !!document.querySelector(sel) : true; } catch (e) { hasSel = false; }',
		'const body = document.body ? document.body.innerText || document.body.textContent || "" : "";',
		'return JSON.stringify({ ready: document.readyState === "complete" && hasSel && (txt ? body.indexOf(txt) > -1 : true), title: document.title, state: document.readyState, chars: body.length });',
		'})()',
	].join('\n');
}

/**
 * Whether a page title is a "checking you are human" interstitial.
 *
 * @param title - The page title
 * @returns True for the known interstitial titles
 */
export function isBotCheckTitle(title: string | undefined): boolean {
	return BROWSER_SCRIPT_CONSTANTS.BOT_CHECK_TITLES.some((re) => re.test(title ?? ''));
}
