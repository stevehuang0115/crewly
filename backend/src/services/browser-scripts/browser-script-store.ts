/**
 * Where browser scripts live on disk, under `CREWLY_HOME/browser-scripts/`:
 *
 * - `scripts.json`: the library (what was submitted, by anyone);
 * - `approvals.json`: the owner's approvals, each tied to the fingerprint of
 *   one exact version. A script runs only while its current fingerprint has
 *   an approval here, so editing a script by any route, this file included,
 *   takes its approval away;
 * - `state.json`: the stop-all switch and tabs a run left open;
 * - `runs/<scriptId>/<YYYY-MM>.jsonl`: one line per run, appended, never
 *   rewritten; `runs/<scriptId>/<runId>.result.json` and `.jpg` beside it.
 *
 * These are plain files on the owner's machine. They keep out mistakes and
 * agents acting through the API; they do not keep out a program on the same
 * machine that sets out to rewrite them.
 *
 * @module services/browser-scripts/browser-script-store
 */

import { promises as fs } from 'fs';
import * as path from 'path';
import { BROWSER_SCRIPT_CONSTANTS } from '../../constants.js';
import { atomicWriteFile, atomicWriteJson, safeReadJson } from '../../utils/file-io.utils.js';
import type { BrowserScriptApproval, BrowserScriptRecord, BrowserScriptRun } from './browser-script.types.js';

/** A tab a run opened and has not closed. */
export interface OpenScriptTab {
	scriptId: string;
	tabId: number;
	instance?: string;
	openedAt: string;
}

/** Machine-wide state. */
export interface BrowserScriptState {
	/** Stop-all: nothing runs while true */
	stopped: boolean;
	stoppedAt?: string;
	openTabs: OpenScriptTab[];
}

const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Files of the browser-script library. */
export class BrowserScriptStore {
	private chain: Promise<unknown> = Promise.resolve();

	/**
	 * @param dir - `CREWLY_HOME/browser-scripts`
	 */
	constructor(private readonly dir: string) {}

	/**
	 * The store in a Crewly home.
	 *
	 * @param crewlyHome - CREWLY_HOME
	 * @returns The store
	 */
	static inHome(crewlyHome: string): BrowserScriptStore {
		return new BrowserScriptStore(path.join(crewlyHome, BROWSER_SCRIPT_CONSTANTS.DIR));
	}

	/** One write at a time, so two changes never lose each other. */
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.chain.then(fn, fn);
		this.chain = next.catch(() => undefined);
		return next;
	}

	private file(name: string): string {
		return path.join(this.dir, name);
	}

	/** Write one of the store's JSON files, creating the folder on first use. */
	private async write(name: string, data: unknown): Promise<void> {
		await fs.mkdir(this.dir, { recursive: true });
		await atomicWriteJson(this.file(name), data);
	}

	/** Every script in the library. */
	async scripts(): Promise<BrowserScriptRecord[]> {
		const data = await safeReadJson<{ scripts?: BrowserScriptRecord[] }>(this.file(BROWSER_SCRIPT_CONSTANTS.SCRIPTS_FILE), {});
		return Array.isArray(data.scripts) ? data.scripts : [];
	}

	/**
	 * Change the library in one step.
	 *
	 * @param fn - Gets the scripts, returns the new list and a value
	 * @returns The value
	 */
	async updateScripts<T>(fn: (scripts: BrowserScriptRecord[]) => { scripts: BrowserScriptRecord[]; value: T }): Promise<T> {
		return this.serial(async () => {
			const out = fn(await this.scripts());
			await this.write(BROWSER_SCRIPT_CONSTANTS.SCRIPTS_FILE, { scripts: out.scripts });
			return out.value;
		});
	}

	/** Every approval. */
	async approvals(): Promise<BrowserScriptApproval[]> {
		const data = await safeReadJson<{ approvals?: BrowserScriptApproval[] }>(this.file(BROWSER_SCRIPT_CONSTANTS.APPROVALS_FILE), {});
		return Array.isArray(data.approvals) ? data.approvals : [];
	}

	/**
	 * Record the owner's approval of one version (replacing any earlier one of that script).
	 *
	 * @param approval - The approval
	 */
	async approve(approval: BrowserScriptApproval): Promise<void> {
		await this.serial(async () => {
			const rest = (await this.approvals()).filter((a) => a.scriptId !== approval.scriptId);
			await this.write(BROWSER_SCRIPT_CONSTANTS.APPROVALS_FILE, { approvals: [...rest, approval] });
		});
	}

	/**
	 * Take a script's approval away.
	 *
	 * @param scriptId - The script
	 */
	async revoke(scriptId: string): Promise<void> {
		await this.serial(async () => {
			const all = await this.approvals();
			if (!all.some((a) => a.scriptId === scriptId)) return;
			await this.write(BROWSER_SCRIPT_CONSTANTS.APPROVALS_FILE, { approvals: all.filter((a) => a.scriptId !== scriptId) });
		});
	}

	/** Stop-all switch and open tabs. */
	async state(): Promise<BrowserScriptState> {
		const data = await safeReadJson<Partial<BrowserScriptState>>(this.file(BROWSER_SCRIPT_CONSTANTS.STATE_FILE), {});
		return { stopped: data.stopped === true, ...(data.stoppedAt ? { stoppedAt: data.stoppedAt } : {}), openTabs: Array.isArray(data.openTabs) ? data.openTabs : [] };
	}

	/**
	 * Change the machine-wide state in one step.
	 *
	 * @param fn - Gets the state, returns the new one
	 * @returns The new state
	 */
	async updateState(fn: (state: BrowserScriptState) => BrowserScriptState): Promise<BrowserScriptState> {
		return this.serial(async () => {
			const next = fn(await this.state());
			await this.write(BROWSER_SCRIPT_CONSTANTS.STATE_FILE, next);
			return next;
		});
	}

	private runsDir(scriptId: string): string {
		if (!SAFE_ID.test(scriptId)) throw new Error('bad script id');
		return path.join(this.dir, BROWSER_SCRIPT_CONSTANTS.RUNS_DIR, scriptId);
	}

	/**
	 * Append a run record, with its result and screenshot beside it.
	 *
	 * @param run - The run
	 * @param extras - Result JSON and failure screenshot, when there are any
	 * @returns The run as stored (with the file paths filled in)
	 */
	async appendRun(run: BrowserScriptRun, extras: { result?: unknown; screenshot?: { base64: string } } = {}): Promise<BrowserScriptRun> {
		return this.serial(async () => {
			const dir = this.runsDir(run.scriptId);
			await fs.mkdir(dir, { recursive: true });
			const stored: BrowserScriptRun = { ...run };
			if (extras.result !== undefined) {
				stored.resultFile = path.join(dir, `${run.runId}.result.json`);
				await atomicWriteFile(stored.resultFile, JSON.stringify(extras.result, null, 2));
			}
			if (extras.screenshot) {
				stored.screenshotFile = path.join(dir, `${run.runId}.jpg`);
				await fs.writeFile(stored.screenshotFile, Buffer.from(extras.screenshot.base64, 'base64'));
			}
			await fs.appendFile(path.join(dir, `${run.startedAt.slice(0, 7)}.jsonl`), `${JSON.stringify(stored)}\n`, 'utf8');
			return stored;
		});
	}

	/**
	 * A script's runs, newest first.
	 *
	 * @param scriptId - The script
	 * @param limit - Most runs to return
	 * @returns Run records
	 */
	async runs(scriptId: string, limit: number = BROWSER_SCRIPT_CONSTANTS.RUN_LIST_LIMIT): Promise<BrowserScriptRun[]> {
		let files: string[];
		try {
			files = (await fs.readdir(this.runsDir(scriptId))).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort().reverse();
		} catch {
			return [];
		}
		const out: BrowserScriptRun[] = [];
		for (const f of files) {
			const lines = (await fs.readFile(path.join(this.runsDir(scriptId), f), 'utf8')).split('\n').filter(Boolean).reverse();
			for (const line of lines) {
				try {
					out.push(JSON.parse(line) as BrowserScriptRun);
				} catch {
					/* a line cut short by a crash */
				}
				if (out.length >= limit) return out;
			}
		}
		return out;
	}

	/**
	 * One run by id.
	 *
	 * @param scriptId - The script
	 * @param runId - The run
	 * @returns The run, or null
	 */
	async run(scriptId: string, runId: string): Promise<BrowserScriptRun | null> {
		return (await this.runs(scriptId, Number.MAX_SAFE_INTEGER)).find((r) => r.runId === runId) ?? null;
	}

	/**
	 * Delete run files older than the retention.
	 *
	 * @param now - Now (epoch ms)
	 * @returns How many files were removed
	 */
	async prune(now: number): Promise<number> {
		const root = path.join(this.dir, BROWSER_SCRIPT_CONSTANTS.RUNS_DIR);
		let removed = 0;
		let ids: string[];
		try {
			ids = await fs.readdir(root);
		} catch {
			return 0;
		}
		const cutoff = now - BROWSER_SCRIPT_CONSTANTS.RETENTION_MS;
		const cutoffMonth = new Date(cutoff).toISOString().slice(0, 7);
		for (const id of ids) {
			const dir = path.join(root, id);
			for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
				const full = path.join(dir, f);
				const month = /^(\d{4}-\d{2})\.jsonl$/.exec(f);
				// A month file goes once the whole month is past the retention.
				const old = month ? month[1] < cutoffMonth : (await fs.stat(full).catch(() => null))?.mtimeMs ?? now;
				if (month ? old : (old as number) < cutoff) {
					await fs.rm(full, { force: true });
					removed++;
				}
			}
		}
		return removed;
	}
}
