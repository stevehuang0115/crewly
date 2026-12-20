import express from 'express';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import request from 'supertest';
import { setCallerIdentity, type CallerIdentity } from '../../middleware/caller-identity.middleware.js';
import { BrowserScriptStore } from '../../services/browser-scripts/browser-script-store.js';
import { BrowserScriptService } from '../../services/browser-scripts/browser-script.service.js';
import { FakeChrome } from '../../services/browser-scripts/fake-chrome.testutil.js';
import { createBrowserScriptsRouter } from './browser-scripts.routes.js';

const LIST = 'https://example.org/reports/list.html';
const body = {
	name: 'Report',
	description: 'Reads the report table',
	code: 'return { result: { rows: 2 } };',
	startUrl: LIST,
	allowedUrls: ['example.org/reports'],
};

const OWNER: CallerIdentity = { kind: 'owner', via: 'owner-token' as CallerIdentity['via'] };
const AGENT: CallerIdentity = { kind: 'agent', via: 'agent-badge' as CallerIdentity['via'], session: 'owen' };
const PORTAL: CallerIdentity = { kind: 'relay-owner', via: 'relay' as CallerIdentity['via'] };

function app(who: CallerIdentity) {
	const a = express();
	a.use(express.json());
	a.use((req, _res, next) => {
		setCallerIdentity(req, who);
		next();
	});
	a.use('/api/browser-scripts', createBrowserScriptsRouter());
	return a;
}

let chrome: FakeChrome;

beforeEach(async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crewly-scripts-routes-'));
	chrome = new FakeChrome();
	chrome.pages[LIST] = { title: 'Report' };
	BrowserScriptService.setInstance(new BrowserScriptService({
		store: BrowserScriptStore.inHome(dir),
		send: chrome.send,
		browserReady: () => true,
		notifyOwner: async () => true,
		tellAgent: async () => undefined,
		decisions: () => null,
	}));
});

afterEach(() => BrowserScriptService.setInstance(null));

describe('browser-scripts routes', () => {
	it('an agent can submit and change a script, and read the library', async () => {
		const made = await request(app(AGENT)).post('/api/browser-scripts').send(body);
		expect(made.status).toBe(200);
		expect(made.body.data).toMatchObject({ id: 'report', status: 'pending', submittedBy: 'owen', approved: false });
		const changed = await request(app(AGENT)).post('/api/browser-scripts/report').send({ ...body, description: 'Reads two tables' });
		expect(changed.body.data).toMatchObject({ version: 2, status: 'pending' });
		const list = await request(app(AGENT)).get('/api/browser-scripts');
		expect(list.body.data.scripts).toHaveLength(1);
		expect(list.body.data.stopped).toBe(false);
	});

	it('an agent cannot approve, resume, run, remove or lift the stop-all switch', async () => {
		const made = await request(app(AGENT)).post('/api/browser-scripts').send(body);
		const hash = made.body.data.hash as string;
		for (const [route, payload] of [
			['/report/approve', { hash }], ['/report/reject', {}], ['/report/resume', {}], ['/report/run', {}],
			['/report/delete', {}], ['/stop-all', { stopped: false }],
		] as const) {
			const res = await request(app(AGENT)).post(`/api/browser-scripts${route}`).send(payload);
			expect([route, res.status, res.body.code]).toEqual([route, 403, 'agent_not_owner']);
		}
		expect((await request(app(AGENT)).get('/api/browser-scripts/report')).body.data.approved).toBe(false);
		expect(chrome.calls).toHaveLength(0);
	});

	it('the owner approves the version they were shown, runs it, and reads the run', async () => {
		const made = await request(app(AGENT)).post('/api/browser-scripts').send(body);
		const noHash = await request(app(OWNER)).post('/api/browser-scripts/report/approve').send({});
		expect(noHash.status).toBe(400);
		const stale = await request(app(OWNER)).post('/api/browser-scripts/report/approve').send({ hash: 'old' });
		expect([stale.status, stale.body.code]).toEqual([409, 'changed']);
		const ok = await request(app(OWNER)).post('/api/browser-scripts/report/approve').send({ hash: made.body.data.hash });
		expect(ok.body.data).toMatchObject({ approved: true, status: 'approved' });

		const run = await request(app(OWNER)).post('/api/browser-scripts/report/run').send({});
		expect(run.body.data).toMatchObject({ outcome: 'success', trigger: 'manual' });
		const runs = await request(app(AGENT)).get('/api/browser-scripts/report/runs');
		expect(runs.body.data).toHaveLength(1);
		const one = await request(app(AGENT)).get(`/api/browser-scripts/report/runs/${run.body.data.runId}`);
		expect(one.body.data.steps.length).toBeGreaterThan(3);
	});

	it('records an approval made from the portal as such', async () => {
		const made = await request(app(OWNER)).post('/api/browser-scripts').send(body);
		expect(made.body.data.submittedBy).toBe('owner');
		const ok = await request(app(PORTAL)).post('/api/browser-scripts/report/approve').send({ hash: made.body.data.hash });
		expect(ok.status).toBe(200);
	});

	it('anyone may pause; the owner stops and removes', async () => {
		const made = await request(app(OWNER)).post('/api/browser-scripts').send(body);
		await request(app(OWNER)).post('/api/browser-scripts/report/approve').send({ hash: made.body.data.hash });
		const paused = await request(app(AGENT)).post('/api/browser-scripts/report/pause').send({});
		expect(paused.body.data).toMatchObject({ status: 'paused', pausedReason: 'Paused by owen' });
		const stop = await request(app(OWNER)).post('/api/browser-scripts/stop-all').send({});
		expect(stop.body.data).toEqual({ stopped: true });
		const gone = await request(app(OWNER)).post('/api/browser-scripts/report/delete').send({});
		expect(gone.body.data).toEqual({ removed: true });
		expect((await request(app(OWNER)).get('/api/browser-scripts/report')).status).toBe(404);
	});

	it('says what is wrong with a bad submission', async () => {
		const res = await request(app(AGENT)).post('/api/browser-scripts').send({ ...body, allowedUrls: ['*'], code: 'return {' });
		expect(res.status).toBe(400);
		expect(res.body.code).toBe('invalid');
		expect(res.body.problems.length).toBeGreaterThanOrEqual(2);
	});

	it('answers 503 before the service has started', async () => {
		BrowserScriptService.setInstance(null);
		expect((await request(app(OWNER)).get('/api/browser-scripts')).status).toBe(503);
	});
});
