import { shouldOpenDashboard, dashboardHint, resolveOpenUrl, IDE_ARRIVAL_POLL_MS, IDE_ARRIVAL_WAIT_MS } from './open-dashboard.js';

const base = { headless: false, env: {} as NodeJS.ProcessEnv, interactive: true };

describe('shouldOpenDashboard', () => {
	it('does not open by default', () => {
		expect(shouldOpenDashboard(base)).toBe(false);
		expect(shouldOpenDashboard({ ...base, browser: true })).toBe(false);
	});
	it('opens with --open on an interactive start', () => {
		expect(shouldOpenDashboard({ ...base, open: true })).toBe(true);
	});
	it('opens with CREWLY_OPEN_BROWSER=1', () => {
		expect(shouldOpenDashboard({ ...base, env: { CREWLY_OPEN_BROWSER: '1' } })).toBe(true);
	});
	it('ignores CREWLY_OPEN_BROWSER=0', () => {
		expect(shouldOpenDashboard({ ...base, env: { CREWLY_OPEN_BROWSER: '0' } })).toBe(false);
	});
	it('never opens when headless, --no-browser, or non-interactive', () => {
		expect(shouldOpenDashboard({ ...base, open: true, headless: true })).toBe(false);
		expect(shouldOpenDashboard({ ...base, open: true, browser: false })).toBe(false);
		expect(shouldOpenDashboard({ ...base, open: true, interactive: false })).toBe(false);
	});
	it('never opens under CI, SSH or a systemd service', () => {
		for (const k of ['CI', 'SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION', 'INVOCATION_ID']) {
			expect(shouldOpenDashboard({ ...base, open: true, env: { [k]: '1' } })).toBe(false);
		}
	});
});

describe('dashboardHint', () => {
	it('prints the dashboard URL', () => {
		expect(dashboardHint(8787)).toBe('Crewly dashboard: http://localhost:8787  (open it in your browser)');
	});
});

describe('resolveOpenUrl', () => {
	it('opens the new screens when this computer has them', async () => {
		const read = jest.fn(async () => ({ available: true, version: '1.0.413', url: '/portal/next/home' }));
		expect(await resolveOpenUrl(8787, read)).toBe('http://localhost:8787/portal/next/home');
		expect(read).toHaveBeenCalledWith('http://localhost:8787/api/ide/status');
	});
	it('opens the dashboard when there are none, or there is no clear answer', async () => {
		expect(await resolveOpenUrl(8787, async () => ({ available: false, version: null, url: null }))).toBe('http://localhost:8787');
		expect(await resolveOpenUrl(8787, async () => null)).toBe('http://localhost:8787');
		expect(await resolveOpenUrl(8787, async () => 'yes')).toBe('http://localhost:8787');
		expect(await resolveOpenUrl(8787, async () => ({ available: true }))).toBe('http://localhost:8787');
		expect(
			await resolveOpenUrl(8787, async () => {
				throw new Error('ECONNREFUSED');
			}),
		).toBe('http://localhost:8787');
	});
	it('waits for screens that are being fetched, then opens them', async () => {
		let t = 0;
		const answers = [
			{ available: false, version: null, url: null, arriving: true },
			{ available: false, version: null, url: null, arriving: true },
			{ available: true, version: '1.0.414', url: '/portal/next/home', arriving: false },
		];
		const read = jest.fn(async () => answers.shift());
		const sleep = jest.fn(async (ms: number) => { t += ms; });
		expect(await resolveOpenUrl(8787, { read, sleep, now: () => t })).toBe('http://localhost:8787/portal/next/home');
		expect(read).toHaveBeenCalledTimes(3);
		expect(sleep).toHaveBeenCalledTimes(2);
	});
	it('gives up after a few seconds and opens the dashboard', async () => {
		let t = 0;
		const read = jest.fn(async () => ({ available: false, version: null, url: null, arriving: true }));
		const sleep = jest.fn(async (ms: number) => { t += ms; });
		expect(await resolveOpenUrl(8787, { read, sleep, now: () => t })).toBe('http://localhost:8787');
		expect(t).toBeLessThanOrEqual(IDE_ARRIVAL_WAIT_MS);
		expect(t).toBeGreaterThan(IDE_ARRIVAL_WAIT_MS - 2 * IDE_ARRIVAL_POLL_MS);
	});
	it('gives up when the fetch stops without screens', async () => {
		const answers = [{ available: false, arriving: true }, { available: false, arriving: false }];
		const sleep = jest.fn(async () => undefined);
		expect(await resolveOpenUrl(8787, { read: async () => answers.shift(), sleep, now: () => 0 })).toBe('http://localhost:8787');
		expect(sleep).toHaveBeenCalledTimes(1);
	});
	it('never waits when the screens are there, or when none are coming', async () => {
		const sleep = jest.fn(async () => undefined);
		await resolveOpenUrl(8787, { read: async () => ({ available: true, url: '/portal/next/home', arriving: false }), sleep });
		await resolveOpenUrl(8787, { read: async () => ({ available: false, version: null, url: null, arriving: false }), sleep });
		await resolveOpenUrl(8787, { read: async () => ({ available: false, version: null, url: null }), sleep });
		await resolveOpenUrl(8787, { read: async () => null, sleep });
		expect(sleep).not.toHaveBeenCalled();
	});
	it('never opens another site', async () => {
		for (const url of ['https://example.com/', '//example.com/', '/\\example.com', '@example.com', '/a?next=//x']) {
			expect(await resolveOpenUrl(8787, async () => ({ available: true, url }))).toBe('http://localhost:8787');
		}
	});
});
