/**
 * Which page the window opens: the new Crewly (the IDE) when this computer's
 * Crewly has it, else the dashboard it has always had.
 *
 * Crewly downloads the IDE a few seconds after it first starts, so on a first
 * run the answer is "not yet" for a moment: the app asks again for a short
 * while before it settles for the dashboard. A Crewly too old to know the
 * question is not asked twice.
 */

/** How long the app waits for the IDE to arrive before it opens the dashboard. */
export const IDE_WAIT_MS = 8_000;

/** Pause between two asks. */
export const IDE_ASK_EVERY_MS = 1_000;

/** Longest a single ask may take. */
export const IDE_ASK_TIMEOUT_MS = 2_000;

/** What is needed from the outside (replaceable in tests). */
export interface IdeAsk {
	fetch: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
}

const REAL: IdeAsk = {
	fetch: (url, init) => fetch(url, init),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	now: () => Date.now(),
};

/** The IDE's path from Crewly's answer, when it has one that stays on this Crewly. */
export function idePathOf(body: unknown): string | null {
	const data = body && typeof body === 'object' && 'data' in body ? (body as { data: unknown }).data : body;
	if (!data || typeof data !== 'object') return null;
	const { available, url } = data as { available?: unknown; url?: unknown };
	return available === true && typeof url === 'string' && /^\/(?!\/)[\w\-./]*$/.test(url) ? url : null;
}

/**
 * The address the window should open.
 *
 * @param base - This computer's Crewly, e.g. `http://localhost:8787`
 * @param waitMs - How long to wait for the IDE to arrive
 * @param ask - Network, clock and sleep (tests replace them)
 * @returns The IDE's address, or `base`
 */
export async function startUrl(base: string, waitMs: number = IDE_WAIT_MS, ask: IdeAsk = REAL): Promise<string> {
	const until = ask.now() + waitMs;
	for (;;) {
		try {
			const res = await ask.fetch(`${base}/api/ide/status`, { signal: AbortSignal.timeout(IDE_ASK_TIMEOUT_MS) });
			// A Crewly from before the IDE: it will not have one later either.
			if (!res.ok) return base;
			const path = idePathOf(await res.json());
			if (path) return `${base}${path}`;
		} catch {
			/* not answering this second: ask again */
		}
		if (ask.now() + IDE_ASK_EVERY_MS > until) return base;
		await ask.sleep(IDE_ASK_EVERY_MS);
	}
}

/** Longest the app waits to learn whether first-run setup is still owed. */
export const SETUP_ASK_TIMEOUT_MS = 4_000;

/**
 * Whether Crewly's first-run setup is still owed: the same rule the dashboard
 * uses to send a new owner to setup (no orchestrator tool chosen, or the
 * chosen one is not installed or is signed out).
 *
 * @param body - The parsed answer of `GET /api/harness`
 * @returns True when setup is owed; false when it is not, or the answer says nothing
 */
export function setupOwed(body: unknown): boolean {
	const data = body && typeof body === 'object' && 'data' in body ? (body as { data: unknown }).data : body;
	if (!data || typeof data !== 'object') return false;
	const { orcHarness, harnesses } = data as { orcHarness?: unknown; harnesses?: unknown };
	if (!Array.isArray(harnesses)) return false;
	if (!orcHarness) return true;
	const orc = (harnesses as Array<{ id?: unknown; installed?: unknown; loginState?: unknown }>).find((h) => h && h.id === orcHarness);
	if (!orc) return false;
	return orc.installed !== true || orc.loginState === 'logged_out';
}

/**
 * The first page of the window: the dashboard while first-run setup is owed
 * (it leads the owner through setup, and setup ends in the IDE), else what
 * {@link startUrl} picks.
 *
 * @param base - This computer's Crewly
 * @param waitMs - How long to wait for the IDE to arrive
 * @param ask - Network, clock and sleep (tests replace them)
 * @returns The address to open
 */
export async function firstUrl(base: string, waitMs: number = IDE_WAIT_MS, ask: IdeAsk = REAL): Promise<string> {
	try {
		const res = await ask.fetch(`${base}/api/harness`, { signal: AbortSignal.timeout(SETUP_ASK_TIMEOUT_MS) });
		if (res.ok && setupOwed(await res.json())) return base;
	} catch {
		/* no answer: the IDE question decides */
	}
	return startUrl(base, waitMs, ask);
}

/**
 * For the installers' automated tests only: the page named by
 * `CREWLY_DESKTOP_OPEN` (a path on this Crewly), so a test can take a picture
 * of the IDE on a computer where setup is still owed.
 *
 * @param base - This computer's Crewly
 * @param asked - The value of `CREWLY_DESKTOP_OPEN`
 * @returns The address, or null when nothing safe was asked for
 */
export function testOpenUrl(base: string, asked: string | undefined): string | null {
	return asked && /^\/(?!\/)[\w\-./]*$/.test(asked) ? `${base}${asked}` : null;
}
