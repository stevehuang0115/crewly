import { brand } from '../../../config/brand.js';
/**
 * Decides whether `crewly start` may open the dashboard in a local browser.
 *
 * Opening a tab on every start piles up tabs when a supervisor relaunches
 * Crewly after each restart, so the default is to print the URL and let the
 * owner open it. Opening is opt-in (`--open` or `CREWLY_OPEN_BROWSER=1`) and
 * is still suppressed for headless, non-interactive, CI and SSH starts.
 */

/** Inputs for {@link shouldOpenDashboard}. */
export interface OpenDashboardInput {
	/** `--headless` was passed */
	headless: boolean;
	/** `--open` was passed */
	open?: boolean;
	/** Commander sets this to false for `--no-browser` (always wins) */
	browser?: boolean;
	/** Process environment */
	env: NodeJS.ProcessEnv;
	/** Whether stdin and stdout are both interactive terminals */
	interactive: boolean;
}

/** Env var that opts in to opening the dashboard on start. */
export const OPEN_BROWSER_ENV_VAR = 'CREWLY_OPEN_BROWSER';

/**
 * Whether the dashboard should be opened in a browser.
 *
 * @param input - Flags, environment and terminal state
 * @returns true only for an explicit opt-in on an interactive, local start
 */
export function shouldOpenDashboard(input: OpenDashboardInput): boolean {
	const { headless, open, browser, env, interactive } = input;
	if (headless || browser === false) return false;
	const optedIn = open === true || /^(1|true|yes)$/i.test(env[OPEN_BROWSER_ENV_VAR] ?? '');
	if (!optedIn) return false;
	if (!interactive) return false;
	if (env['CI'] || env['SSH_CLIENT'] || env['SSH_TTY'] || env['SSH_CONNECTION'] || env['INVOCATION_ID']) {
		return false;
	}
	return true;
}

/**
 * One-line hint printed instead of auto-opening the dashboard.
 *
 * @param port - Web port
 * @returns The line to print
 */
export function dashboardHint(port: number): string {
	return brand`Crewly dashboard: http://localhost:${port}  (open it in your browser)`;
}

/** Where the backend says whether this computer has the new Crewly screens. */
export const IDE_STATUS_PATH = '/api/ide/status';

/** How long `crewly start` waits for that answer before opening the dashboard (ms). */
export const IDE_STATUS_TIMEOUT_MS = 1500;

/**
 * Read a JSON answer from the local backend, giving up quickly.
 *
 * @param url - The address
 * @returns The parsed answer, or null when there is none
 */
async function readJson(url: string): Promise<unknown> {
	const res = await fetch(url, { signal: AbortSignal.timeout(IDE_STATUS_TIMEOUT_MS) });
	return res.ok ? ((await res.json()) as unknown) : null;
}

/** How long `crewly start` waits for an IDE that is being fetched before opening the dashboard instead (ms). */
export const IDE_ARRIVAL_WAIT_MS = 8000;

/** How often it asks again while waiting (ms). */
export const IDE_ARRIVAL_POLL_MS = 500;

/** What {@link resolveOpenUrl} may be handed in place of the real clock and reads (tests). */
export interface OpenUrlOptions {
	/** Reads the backend's answer */
	read?: (url: string) => Promise<unknown>;
	/** Waits */
	sleep?: (ms: number) => Promise<void>;
	/** The clock (ms) */
	now?: () => number;
}

/**
 * The page `crewly start` opens: the new Crewly screens when this computer
 * has them, otherwise the dashboard as always. Never throws.
 *
 * A new install has no screens for its first seconds: the backend fetches
 * them right after it starts and says so (`arriving`). Only then is the
 * answer waited for, at most {@link IDE_ARRIVAL_WAIT_MS}; a computer that has
 * the screens, has downloads turned off, or gives no clear answer is never
 * kept waiting.
 *
 * @param port - Web port
 * @param options - Reads, waits and the clock (tests); a function is taken as `read`
 * @returns The URL to open
 *
 * @example
 * await open(await resolveOpenUrl(8787));
 */
export async function resolveOpenUrl(port: number, options: OpenUrlOptions | ((url: string) => Promise<unknown>) = {}): Promise<string> {
	const { read = readJson, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)), now = Date.now } = typeof options === 'function' ? { read: options } : options;
	const base = `http://localhost:${port}`;
	const until = now() + IDE_ARRIVAL_WAIT_MS;
	try {
		for (;;) {
			const body = await read(`${base}${IDE_STATUS_PATH}`);
			if (!body || typeof body !== 'object') return base;
			const { available, url, arriving } = body as { available?: unknown; url?: unknown; arriving?: unknown };
			// A path on this backend only.
			if (available === true) return typeof url === 'string' && /^\/[A-Za-z0-9/_-]*$/.test(url) && !url.startsWith('//') ? `${base}${url}` : base;
			if (arriving !== true || now() + IDE_ARRIVAL_POLL_MS > until) return base;
			await sleep(IDE_ARRIVAL_POLL_MS);
		}
	} catch {
		// No answer: the dashboard.
	}
	return base;
}
