/**
 * One run of a browser script: open a tab of its own, go to the start page,
 * wait for it, make sure the tab is where the script is allowed to be, run
 * the script, check the result, and close the tab. No agent takes part.
 *
 * Every step is timed and recorded, so a failed run can be read afterwards:
 * which step, what the page was, the script's own log lines, the line of the
 * script that threw, the page's console, and a screenshot of the tab.
 *
 * @module services/browser-scripts/browser-script-runner
 */

import { createHash, randomUUID } from 'crypto';
import { BROWSER_SCRIPT_CONSTANTS } from '../../constants.js';
import { billingWord, failedChecks, urlAllowed } from './browser-script-review.js';
import { localTimezone } from './browser-script-schedule.js';
import { isBotCheckTitle, readAnswer, readyProbe, wrapScript, type ScriptAnswer } from './browser-script-wrapper.js';
import type {
	BrowserScriptLogLine,
	BrowserScriptOutcome,
	BrowserScriptRecord,
	BrowserScriptRun,
	BrowserScriptStep,
} from './browser-script.types.js';

/** What the extension answers. */
export interface RunnerCommandResponse {
	success: boolean;
	result?: unknown;
	error?: string;
	instanceId?: string;
}

/** What a run needs from outside. */
export interface BrowserScriptRunnerDeps {
	/**
	 * Send one command to the extension.
	 *
	 * @param tool - Extension tool
	 * @param params - Its params
	 * @param opts - Which Chrome, and how long to wait
	 * @returns The extension's answer
	 * @throws When no Chrome is reachable
	 */
	send: (tool: string, params: Record<string, unknown>, opts: { instance?: string; timeoutMs: number }) => Promise<RunnerCommandResponse>;
	/** Called as soon as the run has a tab, and again (null) when it is closed */
	onTab?: (tab: { tabId: number; instance?: string } | null) => void | Promise<void>;
	/** Whether the run should stop now (stop-all, pause) */
	stopped?: () => boolean;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

/** A finished run and what it produced. */
export interface BrowserScriptRunResult {
	run: BrowserScriptRun;
	/** The result (success only) */
	result?: unknown;
	/** What the script asked to keep, when it returned a `state` */
	state?: { value: unknown };
	/** Screenshot of the tab at the failure, base64 */
	screenshot?: { base64: string; mimeType: string };
}

/** A step failed in a way that ends the run. */
class RunStop extends Error {
	constructor(public readonly outcome: BrowserScriptOutcome, message: string) {
		super(message);
	}
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Run a script once.
 *
 * @param script - The approved script
 * @param trigger - What started it
 * @param deps - The extension and the clock
 * @returns The run record, and the result when it succeeded
 */
export async function runBrowserScript(
	script: BrowserScriptRecord,
	trigger: { kind: 'schedule' | 'manual'; slot?: string },
	deps: BrowserScriptRunnerDeps,
): Promise<BrowserScriptRunResult> {
	const C = BROWSER_SCRIPT_CONSTANTS;
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const t0 = now();
	const steps: BrowserScriptStep[] = [];
	const logs: BrowserScriptLogLine[] = [];
	const urls: string[] = [];
	let tabId: number | undefined;
	let instance: string | undefined = script.browser;
	let outcome: BrowserScriptOutcome = 'error';
	let message = '';
	let answer: ScriptAnswer | undefined;
	let result: unknown;
	let summary: string | undefined;
	let keptState: { value: unknown } | undefined;
	let failed: string[] | undefined;
	let screenshot: BrowserScriptRunResult['screenshot'];

	/** Time a step and record it. */
	const step = async <T>(name: string, fn: () => Promise<T>, detailOf?: (v: T) => string | undefined): Promise<T> => {
		const at = now() - t0;
		try {
			const v = await fn();
			steps.push({ name, at, ms: now() - t0 - at, ok: true, ...(detailOf?.(v) ? { detail: detailOf(v) } : {}) });
			return v;
		} catch (err) {
			steps.push({ name, at, ms: now() - t0 - at, ok: false, detail: errText(err).slice(0, 300) });
			throw err;
		}
	};

	/** Send a command; a refusal by the extension is an error. */
	const call = async (tool: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> => {
		let res: RunnerCommandResponse;
		try {
			res = await deps.send(tool, params, { instance, timeoutMs });
		} catch (err) {
			throw new RunStop(tabId === undefined ? 'no_browser' : 'error', `${tool}: ${errText(err)}`);
		}
		if (res.instanceId && !instance) instance = res.instanceId;
		if (!res.success) throw new RunStop('error', `${tool}: ${res.error ?? 'the extension refused'}`);
		return res.result;
	};

	/** Where the tab is, as Chrome reports it (not as the page says). */
	const tabUrl = async (): Promise<string> => {
		const r = (await call('getTabs', {})) as { tabs?: Array<{ id?: number; url?: string }> } | undefined;
		const tab = r?.tabs?.find((t) => t.id === tabId);
		if (!tab) throw new RunStop('error', 'The script tab was closed');
		return tab.url ?? '';
	};

	/** The tab must be on an allowed page that is not a billing page. */
	const requireAllowed = async (when: string): Promise<string> =>
		step(`check address (${when})`, async () => {
			const url = await tabUrl();
			if (urls[urls.length - 1] !== url) urls.push(url);
			const word = billingWord(url);
			if (word) throw new RunStop('off_limits', `The tab was on a ${word} page (${url}); scripts never run there`);
			if (!urlAllowed(url, script.allowedUrls)) throw new RunStop('off_limits', `The tab was at ${url}, outside the sites this script may use`);
			return url;
		}, (url) => url);

	const checkStopped = (): void => {
		if (deps.stopped?.()) throw new RunStop('stopped', 'Stopped by the owner');
	};

	try {
		checkStopped();
		tabId = await step('open tab', async () => {
			const r = (await call('bindTab', { active: false })) as { tabId?: number } | undefined;
			if (typeof r?.tabId !== 'number') throw new RunStop('error', 'Chrome did not open a tab');
			return r.tabId;
		}, (id) => `tab ${id}`);
		await deps.onTab?.({ tabId, ...(instance ? { instance } : {}) });

		let url = script.startUrl;
		let prev: unknown = null;
		for (let i = 0; i < C.MAX_STEPS; i++) {
			checkStopped();
			await step(`open page ${i + 1}`, () => call('navigate', { tabId, url }, 60_000), () => url);

			const waitMs = script.waitFor?.timeoutMs ?? C.DEFAULT_WAIT_MS;
			await step(`wait for page ${i + 1}`, async () => {
				const until = now() + waitMs;
				let last: { ready?: boolean; title?: string; state?: string } = {};
				for (;;) {
					checkStopped();
					try {
						const r = (await call('executeJs', { tabId, code: readyProbe(script.waitFor?.selector, script.waitFor?.text) })) as { value?: unknown };
						last = typeof r?.value === 'string' ? (JSON.parse(r.value) as typeof last) : {};
					} catch (err) {
						if (err instanceof RunStop && err.outcome === 'stopped') throw err;
						// The page may be mid-navigation; look again.
					}
					if (last.ready && !isBotCheckTitle(last.title)) return last.title ?? '';
					if (now() >= until) break;
					await sleep(C.WAIT_POLL_MS);
				}
				if (isBotCheckTitle(last.title)) {
					throw new RunStop('bot_check', `The site kept showing its "are you human" check ("${last.title}") for ${Math.round(waitMs / 1000)} s`);
				}
				const want = [script.waitFor?.selector && `"${script.waitFor.selector}"`, script.waitFor?.text && `the text "${script.waitFor.text}"`].filter(Boolean).join(' and ');
				throw new RunStop('page_not_ready', `The page did not show ${want || 'itself fully'} within ${Math.round(waitMs / 1000)} s (title "${last.title ?? ''}")`);
			}, (title) => title);

			await requireAllowed('before the script');
			answer = await step(`run script (page ${i + 1})`, async () => {
				const code = wrapScript(script.code, { step: i, prev, state: script.state ?? null }, script.timeoutMs);
				const r = (await call('executeJs', { tabId, code }, script.timeoutMs + C.COMMAND_GRACE_MS)) as { value?: unknown };
				return readAnswer(r?.value, script.code);
			});
			logs.push(...answer.logs.map((l) => ({ ...l, text: `[page ${i + 1}] ${l.text}` })));
			await requireAllowed('after the script');
			if (!answer.ok) {
				const where = answer.error?.line ? ` at line ${answer.error.line}` : '';
				throw new RunStop(answer.timedOut ? 'timeout' : 'script_error', `${answer.error?.message ?? 'The script threw'}${where}`);
			}
			const out = answer.out ?? {};
			if (out.state !== undefined) keptState = { value: out.state };
			if (typeof out.next === 'string' && out.next) {
				if (i === C.MAX_STEPS - 1) throw new RunStop('error', `The script asked for more than ${C.MAX_STEPS} pages`);
				let next: string;
				try {
					next = new URL(out.next, url).toString();
				} catch {
					throw new RunStop('off_limits', `The script asked to open "${out.next}", which is not an address`);
				}
				if (!urlAllowed(next, script.allowedUrls) || billingWord(next)) {
					throw new RunStop('off_limits', `The script asked to open ${next}, outside the sites it may use`);
				}
				prev = out;
				url = next;
				continue;
			}
			summary = typeof out.summary === 'string' ? out.summary.slice(0, 500) : undefined;
			if (out.nothingNew === true) {
				outcome = 'nothing_new';
				message = summary || 'Nothing new';
				break;
			}
			result = out.result;
			const size = JSON.stringify(result ?? null).length;
			if (size > C.MAX_RESULT_CHARS) throw new RunStop('check_failed', `The result is ${size} characters, more than the ${C.MAX_RESULT_CHARS} allowed`);
			failed = failedChecks(result, script.checks);
			steps.push({ name: 'check result', at: now() - t0, ms: 0, ok: failed.length === 0, ...(failed.length ? { detail: failed.join('; ').slice(0, 300) } : {}) });
			if (failed.length > 0) throw new RunStop('check_failed', `The result did not pass: ${failed.join('; ')}`);
			outcome = 'success';
			message = summary || 'Done';
			break;
		}
	} catch (err) {
		outcome = err instanceof RunStop ? err.outcome : 'error';
		message = errText(err);
		result = undefined;
		// A script that was somewhere it may not be keeps nothing from that run.
		if (outcome === 'off_limits') keptState = undefined;
		if (tabId !== undefined && outcome !== 'stopped') {
			// What the tab looked like and what the page logged. Best effort.
			try {
				const shot = (await deps.send('screenshot', { tabId, format: 'jpeg', quality: 60 }, { instance, timeoutMs: 15_000 })) as RunnerCommandResponse;
				const r = shot.result as { base64?: string; dataUrl?: string; mimeType?: string } | undefined;
				const base64 = r?.base64 ?? (typeof r?.dataUrl === 'string' ? r.dataUrl.replace(/^data:[^,]*,/, '') : undefined);
				if (shot.success && base64) screenshot = { base64, mimeType: r?.mimeType ?? 'image/jpeg' };
			} catch {
				/* no picture */
			}
			try {
				const con = (await deps.send('getConsoleMessages', { tabId }, { instance, timeoutMs: 8_000 })) as RunnerCommandResponse;
				const msgs = (con.result as { messages?: Array<{ level?: string; type?: string; text?: string; message?: string; timestamp?: number }> } | undefined)?.messages ?? [];
				for (const m of msgs.slice(-C.MAX_CONSOLE_LINES)) {
					logs.push({ t: Number(m.timestamp) || 0, source: 'console', level: m.level ?? m.type, text: String(m.text ?? m.message ?? '').slice(0, C.MAX_LOG_LINE_CHARS) });
				}
			} catch {
				/* no console */
			}
		}
	} finally {
		if (tabId !== undefined) {
			const at = now() - t0;
			let ok = true;
			try {
				const res = await deps.send('unbindTab', { tabId }, { instance, timeoutMs: 15_000 });
				ok = res.success;
			} catch {
				ok = false;
			}
			steps.push({ name: 'close tab', at, ms: now() - t0 - at, ok });
			// A tab that could not be closed stays on record, to be closed later.
			if (ok) await deps.onTab?.(null);
		}
	}

	const ended = now();
	const run: BrowserScriptRun = {
		runId: randomUUID(),
		scriptId: script.id,
		scriptName: script.name,
		version: script.version,
		hash: script.hash,
		trigger: trigger.kind,
		...(trigger.slot ? { slot: trigger.slot } : {}),
		startedAt: new Date(t0).toISOString(),
		endedAt: new Date(ended).toISOString(),
		timezone: localTimezone(),
		durationMs: ended - t0,
		outcome,
		message,
		...(instance ? { browser: instance } : {}),
		...(tabId !== undefined ? { tabId } : {}),
		urls,
		steps,
		logs,
		...(answer && !answer.ok && answer.error ? { error: answer.error } : {}),
		...(failed?.length ? { failedChecks: failed } : {}),
		...(outcome === 'success' ? { resultHash: createHash('sha256').update(JSON.stringify(result ?? null)).digest('hex') } : {}),
		...(summary ? { summary } : {}),
	};
	return {
		run,
		...(outcome === 'success' ? { result } : {}),
		...(keptState && (outcome === 'success' || outcome === 'nothing_new') ? { state: keptState } : {}),
		...(screenshot ? { screenshot } : {}),
	};
}
