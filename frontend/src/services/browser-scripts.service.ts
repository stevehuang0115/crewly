/**
 * Browser scripts client: the fixed page scripts the owner approved, which
 * Crewly runs on a schedule in a tab of their own (`/api/browser-scripts`).
 *
 * @module services/browser-scripts.service
 */

/** Where a script is in its life. */
export type BrowserScriptStatus = 'pending' | 'approved' | 'paused' | 'rejected';

/** Something in the code the owner should read before approving. */
export interface BrowserScriptFlag {
	kind: string;
	note: string;
	line: number;
	source: string;
}

/** The part of a run shown in lists. */
export interface BrowserScriptRunSummary {
	runId: string;
	startedAt: string;
	outcome: string;
	message: string;
	trigger: 'schedule' | 'manual';
	durationMs: number;
}

/** One run, in full. */
export interface BrowserScriptRun extends BrowserScriptRunSummary {
	scriptId: string;
	version: number;
	timezone: string;
	slot?: string;
	urls: string[];
	steps: Array<{ name: string; at: number; ms: number; ok: boolean; detail?: string }>;
	logs: Array<{ t: number; source: 'script' | 'console'; level?: string; text: string }>;
	error?: { name?: string; message: string; line?: number; column?: number; source?: string; stack?: string };
	failedChecks?: string[];
	summary?: string;
	resultFile?: string;
	screenshotFile?: string;
}

/** A script as the backend shows it. */
export interface BrowserScript {
	id: string;
	name: string;
	description: string;
	code: string;
	startUrl: string;
	allowedUrls: string[];
	version: number;
	hash: string;
	status: BrowserScriptStatus;
	approved: boolean;
	pausedReason?: string;
	submittedBy: string;
	scheduleText: string;
	nextRunAt?: string;
	maxRunsPerDay: number;
	deliverTo: { kind: 'owner' } | { kind: 'agent'; session: string };
	flags: BrowserScriptFlag[];
	running: boolean;
	lastRun?: BrowserScriptRunSummary;
}

/** The library. */
export interface BrowserScriptList {
	stopped: boolean;
	timezone: string;
	scripts: BrowserScript[];
}

/** A request the backend turned down, with its own words. */
export class BrowserScriptRequestError extends Error {}

async function call<T>(path: string, body?: unknown): Promise<T> {
	const res = await fetch(`/api/browser-scripts${path}`, body === undefined
		? undefined
		: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
	const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: string };
	if (!res.ok || json.success === false) throw new BrowserScriptRequestError(json.error ?? `Request failed (${res.status})`);
	return json.data as T;
}

/** Every script, and the stop-all switch. */
export const fetchBrowserScripts = (): Promise<BrowserScriptList> => call('');

/**
 * A script's runs, newest first.
 *
 * @param id - Script id
 * @returns Run records
 */
export const fetchBrowserScriptRuns = (id: string): Promise<BrowserScriptRun[]> => call(`/${encodeURIComponent(id)}/runs`);

/**
 * Approve the exact version on screen.
 *
 * @param script - The script as shown
 * @returns The script
 */
export const approveBrowserScript = (script: Pick<BrowserScript, 'id' | 'hash'>): Promise<BrowserScript> =>
	call(`/${encodeURIComponent(script.id)}/approve`, { hash: script.hash });

/**
 * One of the owner's other actions on a script.
 *
 * @param id - Script id
 * @param action - What to do
 * @returns Whatever the backend answers
 */
export const actOnBrowserScript = (id: string, action: 'reject' | 'pause' | 'resume' | 'run' | 'delete'): Promise<unknown> =>
	call(`/${encodeURIComponent(id)}/${action}`, {});

/**
 * Flip the stop-all switch.
 *
 * @param stopped - On or off
 * @returns The new value
 */
export const setBrowserScriptsStopped = (stopped: boolean): Promise<{ stopped: boolean }> => call('/stop-all', { stopped });
