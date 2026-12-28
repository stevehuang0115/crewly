/**
 * A session name with non-Latin letters through the real terminal routes:
 * real validator, real session-header and caller-identity middleware. Only the
 * PTY backend and the team store are faked.
 *
 * @module controllers/monitoring/terminal.controller.unicode.integration.test
 */

import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { execFile } from 'child_process';
import type { AddressInfo } from 'net';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockBackend = jest.fn<() => unknown>();
const mockTyped = jest.fn(async (_session: string, _message: string) => undefined);
jest.mock('../../services/session/index.js', () => ({
	getSessionBackendSync: () => mockBackend(),
	getSessionBackend: async () => mockBackend(),
	createSessionCommandHelper: () => ({ sendMessage: mockTyped }),
}));
jest.mock('../../services/core/storage.service.js', () => ({
	StorageService: { getInstance: () => ({ findMemberBySessionName: async () => null, getTeams: async () => [] }) },
}));

import type { ApiController } from '../api.controller.js';
import { registerTerminalRoutes } from '../../routes/modules/terminal.routes.js';
import { createCallerIdentityMiddleware } from '../../middleware/caller-identity.middleware.js';
import { sessionHeaderMiddleware } from '../../utils/session-header.utils.js';
import { internalAgentHeaders, mintAgentBadge } from '../../services/core/owner-auth.service.js';
import { PtySessionBackend } from '../../services/session/pty/pty-session-backend.js';

const NAME = '王律师增长团队-lead-4c55a743';
const URL_NAME = encodeURIComponent(NAME);
/** curl's raw UTF-8 header bytes, as a Node client has to spell them. */
const curlHeaders = { 'X-Agent-Session': Buffer.from(NAME, 'utf8').toString('latin1'), 'X-Agent-Badge': '' };

describe('terminal routes for a session named in Chinese', () => {
	let dir: string;
	const ptyWrite = jest.fn();
	const sendMessageToAgent = jest.fn(async (_session: string, _message: string) => ({ success: true }));
	const app = express();
	/** What the task-pool routes received; they are stand-ins, delegate-task sends the name in the body and header. */
	const poolCalls: { path: string; session: unknown; body: Record<string, unknown> }[] = [];

	beforeAll(() => {
		dir = mkdtempSync(path.join(os.tmpdir(), 'unicode-session-'));
		curlHeaders['X-Agent-Badge'] = mintAgentBadge(NAME);
		const logPath = path.join(dir, `${NAME}.log`);
		writeFileSync(logPath, 'first\nsecond');
		const backend = Object.assign(Object.create(PtySessionBackend.prototype), {
			sessionExists: (n: string) => n === NAME,
			getSession: (n: string) => (n === NAME ? { name: n, write: ptyWrite } : null),
			captureOutput: () => 'screen',
			getSessionLogPath: (n: string) => path.join(dir, `${n}.log`),
		});
		mockBackend.mockReturnValue(backend);

		const api = {
			agentRegistrationService: {
				getInProcessRuntime: () => undefined,
				sendMessageToAgent,
				waitForAgentReady: async () => true,
				holdIfMidTurn: async () => null,
			},
		} as unknown as ApiController;
		const router = express.Router();
		registerTerminalRoutes(router, api);
		app.use(sessionHeaderMiddleware, express.json(), createCallerIdentityMiddleware(), router);
		app.use('/api', router); // where the skills call
		app.post(['/api/task-pool/add', '/api/task-pool/claim', '/api/triggers'], (req, res) => {
			poolCalls.push({ path: req.path, session: req.headers['x-agent-session'], body: req.body });
			res.json({ success: true, data: { id: 'wi-1' } });
		});
	});

	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	/** Run a real bash skill against these routes, as an agent with the Chinese name. */
	async function runSkill(skill: string, args: string[]): Promise<string> {
		const server = app.listen(0);
		const script = path.resolve(__dirname, '../../../../config/skills', skill, 'execute.sh');
		const env = {
			...process.env,
			HOME: dir,
			CREWLY_HOME: dir,
			CREWLY_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			CREWLY_SESSION_NAME: NAME,
			CREWLY_AGENT_BADGE: curlHeaders['X-Agent-Badge'],
		};
		try {
			return await new Promise((resolve, reject) => {
				execFile('bash', [script, ...args], { env }, (error, stdout, stderr) =>
					error ? reject(new Error(`${error.message}\n${stdout}\n${stderr}`)) : resolve(stdout),
				);
			});
		} finally {
			server.close();
		}
	}

	it('skill: agent send-message types into the session', async () => {
		await runSkill('agent/core/send-message', ['--to', NAME, '--message', 'hello']);
		expect(mockTyped).toHaveBeenCalledWith(NAME, expect.stringContaining('hello'));
	});

	it('skill: orchestrator send-message delivers to the session', async () => {
		sendMessageToAgent.mockClear();
		await runSkill('orchestrator/send-message', [JSON.stringify({ sessionName: NAME, message: 'a brief' })]);
		expect(sendMessageToAgent.mock.calls[0][0]).toBe(NAME);
	});

	it('skill: orchestrator get-agent-logs reads the session', async () => {
		const out = await runSkill('orchestrator/get-agent-logs', [JSON.stringify({ sessionName: NAME, lines: 5 })]);
		expect(out).toContain('screen');
		expect(out).toContain(NAME);
	});

	it('skill: orchestrator delegate-task queues and claims for the name, sent by that name', async () => {
		await runSkill('orchestrator/delegate-task', [JSON.stringify({ to: NAME, task: 'a brief' })]);
		const add = poolCalls.find((c) => c.path === '/api/task-pool/add');
		expect(add?.body).toMatchObject({ target: NAME, metadata: { delegatedBy: NAME } });
		expect(add?.session).toBe(NAME);
		expect(poolCalls.find((c) => c.path === '/api/task-pool/claim')?.body).toMatchObject({ agentId: NAME });
	});

	it.each([
		['curl bytes', () => curlHeaders],
		['backend caller', () => internalAgentHeaders(NAME)],
	])('write: identifies the sender and reaches the session (%s)', async (_label, headers) => {
		ptyWrite.mockClear();
		const res = await request(app).post(`/terminal/${URL_NAME}/write`).set(headers()).send({ data: 'hello' });
		expect(res.status).toBe(200);
		expect(ptyWrite).toHaveBeenCalled();
	});

	it('deliver: reaches the session under its real name', async () => {
		const res = await request(app).post(`/terminal/${URL_NAME}/deliver`).set(curlHeaders).send({ message: 'a brief' });
		expect(res.status).toBe(200);
		expect(sendMessageToAgent.mock.calls[0][0]).toBe(NAME);
	});

	it('output and logs: read the session', async () => {
		const output = await request(app).get(`/terminal/${URL_NAME}/output`);
		expect(output.status).toBe(200);
		expect(output.body.data).toMatchObject({ output: 'screen', sessionName: NAME });
		const logs = await request(app).get(`/sessions/${URL_NAME}/logs`);
		expect(logs.status).toBe(200);
		expect(logs.body.data.lines).toEqual(['first', 'second']);
	});

	it('still refuses a name with a space or a slash', async () => {
		for (const bad of ['a%20b', 'a%2Fb', 'a%E2%80%8Bb']) {
			expect((await request(app).get(`/terminal/${bad}/output`)).status).toBe(400);
		}
	});
});
