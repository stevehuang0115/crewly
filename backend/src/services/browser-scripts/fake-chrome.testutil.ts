/**
 * A stand-in for Crewly in Chrome in tests: tabs with a URL and a page, and
 * `executeJs` that really runs the code it is sent, in a `vm` context shaped
 * like a page. So a runner test goes through the same wrapped script and
 * probe a real page would.
 */
import { brandText } from '../../../../config/brand.js';
import * as vm from 'vm';
import type { BrowserScriptRunnerDeps, RunnerCommandResponse } from './browser-script-runner.js';

/** What a URL serves. */
export interface FakePage {
	title?: string;
	/** Body text */
	text?: string;
	/** Selectors that match */
	selectors?: string[];
	/** Extra globals the script can see (`data`) */
	globals?: Record<string, unknown>;
	/** The tab ends up here instead (a redirect) */
	redirectTo?: string;
}

/** A scriptable fake of the extension. */
export class FakeChrome {
	readonly calls: Array<{ tool: string; params: Record<string, unknown>; instance?: string }> = [];
	readonly tabs = new Map<number, { url: string }>();
	readonly closed: number[] = [];
	pages: Record<string, FakePage> = {};
	connected = true;
	/** Tools that answer `success: false` */
	refuse = new Set<string>();
	/** Called after a script ran in a tab, to move it somewhere (a script that navigated) */
	afterScript: ((tabId: number) => void) | null = null;
	private nextTab = 100;

	readonly send: BrowserScriptRunnerDeps['send'] = async (tool, params, opts) => {
		this.calls.push({ tool, params, ...(opts.instance ? { instance: opts.instance } : {}) });
		if (!this.connected) throw new Error(brandText('No Chrome is connected (Crewly in Chrome)'));
		if (this.refuse.has(tool)) return { success: false, error: `${tool} refused` };
		const ok = (result: unknown): RunnerCommandResponse => ({ success: true, result, instanceId: 'chrome-mini' });
		const tabId = params.tabId as number;
		switch (tool) {
			case 'bindTab': {
				const id = this.nextTab++;
				this.tabs.set(id, { url: 'about:blank' });
				return ok({ tabId: id, windowId: 1 });
			}
			case 'navigate': {
				const url = String(params.url);
				this.tabs.get(tabId)!.url = this.pages[url]?.redirectTo ?? url;
				return ok({ url, title: '' });
			}
			case 'getTabs':
				return ok({ tabs: [...this.tabs.entries()].map(([id, t]) => ({ id, url: t.url })) });
			case 'executeJs': {
				const tab = this.tabs.get(tabId)!;
				const page = this.pages[tab.url] ?? {};
				const context = vm.createContext({
					location: { href: tab.url },
					document: {
						readyState: 'complete',
						title: page.title ?? 'Page',
						body: { innerText: page.text ?? '' },
						querySelector: (s: string) => ((page.selectors ?? []).includes(s) ? {} : null),
					},
					setTimeout, clearTimeout,
					...(page.globals ?? {}),
				});
				// The real extension evaluates with top-level await; `vm` cannot, so the promise is awaited here.
				const value = await new vm.Script(String(params.code).replace(/^await /, '')).runInContext(context);
				if (String(params.code).includes('__logs')) this.afterScript?.(tabId);
				return ok({ value });
			}
			case 'screenshot':
				return ok({ base64: Buffer.from('jpeg').toString('base64'), format: 'jpeg' });
			case 'getConsoleMessages':
				return ok({ messages: [{ level: 'error', text: 'Uncaught ReferenceError: x is not defined', timestamp: 5 }] });
			case 'unbindTab':
				this.tabs.delete(tabId);
				this.closed.push(tabId);
				return ok({ tabId, closed: true });
			default:
				return { success: false, error: `Unknown tool: ${tool}` };
		}
	};

	/** Tools called, in order. */
	tools(): string[] {
		return this.calls.map((c) => c.tool);
	}
}
