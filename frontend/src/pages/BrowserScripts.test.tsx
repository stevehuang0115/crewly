/**
 * Browser scripts page: reading and approving a submitted script, running and
 * pausing an approved one, the stop-all switch, and tracing a run.
 */
import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { BrowserScripts } from './BrowserScripts';

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const script = (over: Record<string, unknown> = {}) => ({
	id: 'visa-bulletin', name: 'Visa bulletin', description: 'Reads the bulletin tables',
	code: 'const t = document.querySelectorAll("table");\nawait fetch("/x");\nreturn { result: t.length };',
	startUrl: 'https://travel.state.gov/a', allowedUrls: ['travel.state.gov/content'], version: 2, hash: 'h2',
	status: 'pending', approved: false, submittedBy: 'owen', scheduleText: '09:00 and 21:00 every day (America/Los_Angeles time)',
	maxRunsPerDay: 6, deliverTo: { kind: 'owner' }, running: false,
	flags: [{ kind: 'network', note: 'sends a request from the page', line: 2, source: 'await fetch("/x");' }],
	...over,
});

const run = {
	runId: 'r1', scriptId: 'visa-bulletin', version: 2, timezone: 'America/Los_Angeles', trigger: 'schedule', slot: '2026-12-14T09:00',
	startedAt: '2026-12-14T17:00:00.000Z', durationMs: 4200, outcome: 'script_error', message: "Cannot read properties of null (reading 'length') at line 3",
	urls: ['https://travel.state.gov/a'],
	steps: [{ name: 'open tab', at: 0, ms: 120, ok: true, detail: 'tab 100' }, { name: 'run script (page 1)', at: 900, ms: 40, ok: true }],
	logs: [{ t: 3, source: 'script', text: '[page 1] start' }, { t: 5, source: 'console', level: 'error', text: 'Uncaught x' }],
	error: { name: 'TypeError', message: "Cannot read properties of null (reading 'length')", line: 3, source: 'return { result: t.length };', stack: 'TypeError\n    at script:3:20' },
	screenshotFile: '/home/.crewly/browser-scripts/runs/visa-bulletin/r1.jpg',
};

let state: { stopped: boolean; scripts: ReturnType<typeof script>[] };
const posts: Array<{ url: string; body: unknown }> = [];

beforeEach(() => {
	state = { stopped: false, scripts: [script()] };
	posts.length = 0;
	mockFetch.mockReset();
	mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });
		if (init?.method === 'POST') {
			posts.push({ url, body: JSON.parse(String(init.body)) });
			if (url.endsWith('/approve')) state.scripts = [script({ status: 'approved', approved: true, flags: [] })];
			if (url.endsWith('/pause')) state.scripts = [script({ status: 'paused', approved: true, pausedReason: 'Paused by you' })];
			if (url.endsWith('/stop-all')) state.stopped = (JSON.parse(String(init.body)) as { stopped: boolean }).stopped;
			if (url.endsWith('/run')) return { ok: false, status: 409, json: async () => ({ success: false, error: 'All browser scripts are stopped' }) };
			return ok({});
		}
		if (url.endsWith('/runs')) return ok([run]);
		return ok({ stopped: state.stopped, timezone: 'America/Los_Angeles', scripts: state.scripts });
	});
});

const page = () => render(<MemoryRouter><BrowserScripts /></MemoryRouter>);

describe('BrowserScripts', () => {
	it('shows a submitted script with its code open and the flagged lines named', async () => {
		page();
		const card = await screen.findByTestId('script-visa-bulletin');
		expect(within(card).getByText('Waiting for your approval')).toBeInTheDocument();
		expect(screen.getByTestId('scripts-waiting')).toHaveTextContent('1 script is waiting for your approval.');
		expect(within(card).getByTestId('script-review')).toHaveTextContent('Line 2: sends a request from the page');
		expect(within(card).getByTestId('script-code')).toHaveTextContent('await fetch("/x");');
		expect(card).toHaveTextContent('travel.state.gov/content');
		expect(card).toHaveTextContent('09:00 and 21:00 every day (America/Los_Angeles time)');
	});

	it('says the review found nothing, without calling the script safe', async () => {
		state.scripts = [script({ flags: [] })];
		page();
		const review = await screen.findByTestId('script-review');
		expect(review).toHaveTextContent('found no clicks');
		expect(review).toHaveTextContent('can be fooled');
	});

	it('approves the version on screen, by its hash', async () => {
		page();
		fireEvent.click(await screen.findByTestId('script-approve'));
		await waitFor(() => expect(posts).toEqual([{ url: '/api/browser-scripts/visa-bulletin/approve', body: { hash: 'h2' } }]));
		expect(await screen.findByTestId('script-run')).toBeInTheDocument();
		expect(screen.queryByTestId('script-approve')).toBeNull();
	});

	it('shows the backend\'s reason when an action is refused', async () => {
		state.scripts = [script({ status: 'approved', approved: true })];
		page();
		fireEvent.click(await screen.findByTestId('script-run'));
		expect(await screen.findByTestId('scripts-error')).toHaveTextContent('All browser scripts are stopped');
	});

	it('stops everything with one button, and says so', async () => {
		page();
		fireEvent.click(await screen.findByTestId('scripts-stop-all'));
		await waitFor(() => expect(posts[0]).toEqual({ url: '/api/browser-scripts/stop-all', body: { stopped: true } }));
		expect(await screen.findByTestId('scripts-stopped-note')).toBeInTheDocument();
		expect(screen.getByTestId('scripts-stop-all')).toHaveTextContent('Let scripts run again');
	});

	it('traces a run: steps, the script\'s log, the page console, the failing line, the screenshot', async () => {
		state.scripts = [script({ status: 'approved', approved: true, lastRun: run })];
		page();
		fireEvent.click(await screen.findByTestId('script-toggle-runs'));
		fireEvent.click(await screen.findByTestId('run-r1'));
		const detail = await screen.findByTestId('run-detail-r1');
		expect(detail).toHaveTextContent('scheduled for 2026-12-14T09:00');
		expect(detail).toHaveTextContent('America/Los_Angeles');
		expect(within(detail).getByTestId('run-error')).toHaveTextContent('script line 3');
		expect(within(detail).getByTestId('run-error')).toHaveTextContent('return { result: t.length };');
		expect(within(detail).getByTestId('run-logs')).toHaveTextContent('[script] [page 1] start');
		expect(within(detail).getByTestId('run-logs')).toHaveTextContent('[page console error] Uncaught x');
		expect(detail).toHaveTextContent('open tab');
		expect(detail).toHaveTextContent('r1.jpg');
	});

	it('asks twice before removing a script', async () => {
		page();
		fireEvent.click(await screen.findByTestId('script-delete'));
		expect(posts).toEqual([]);
		fireEvent.click(screen.getByTestId('script-delete-confirm'));
		await waitFor(() => expect(posts[0].url).toBe('/api/browser-scripts/visa-bulletin/delete'));
	});

	it('says how scripts get here when there are none', async () => {
		state.scripts = [];
		page();
		expect(await screen.findByText('No browser scripts yet.')).toBeInTheDocument();
	});
});
