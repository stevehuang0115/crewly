/**
 * Tests for POST /api/agent-permissions/ask.
 */

import { EventEmitter } from 'events';
import type { Request, Response } from 'express';
import { setCallerIdentity, type CallerIdentity } from '../../middleware/caller-identity.middleware.js';
import type { AgentPermissionLevel } from '../../services/agent/permission-level.js';
import type { PermissionAnswer, PermissionAskInput } from '../../services/permissions/permission-ask.service.js';
import { createAskPermissionHandler } from './agent-permissions.controller.js';

jest.mock('../../services/core/logger.service.js', () => ({
	LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }) },
}));

const AGENT: CallerIdentity = { kind: 'agent', via: 'agent-badge', session: 'dev-vera' };

interface FakeRes extends EventEmitter {
	statusCode: number;
	body: unknown;
	headersSent: boolean;
	writableEnded: boolean;
	status(code: number): FakeRes;
	json(body: unknown): FakeRes;
}

function makeRes(): FakeRes {
	const res = new EventEmitter() as FakeRes;
	res.statusCode = 200;
	res.body = undefined;
	res.headersSent = false;
	res.writableEnded = false;
	res.status = (code) => {
		res.statusCode = code;
		return res;
	};
	res.json = (body) => {
		res.body = body;
		res.headersSent = true;
		res.writableEnded = true;
		return res;
	};
	return res;
}

function makeReq(identity: CallerIdentity | null, body: unknown, headers: Record<string, string> = {}): Request & { socketTimeout?: number } {
	const req = { headers, body, method: 'POST', socket: { setTimeout: jest.fn() }, setTimeout: jest.fn() } as unknown as Request;
	if (identity) setCallerIdentity(req, identity);
	return req;
}

function setup(over: { level?: AgentPermissionLevel; answer?: PermissionAnswer | null; ask?: (input: PermissionAskInput) => Promise<PermissionAnswer | null>; noService?: boolean } = {}) {
	const calls: PermissionAskInput[] = [];
	const ask = jest.fn(async (input: PermissionAskInput) => {
		calls.push(input);
		return over.ask ? over.ask(input) : (over.answer ?? { behavior: 'allow' as const });
	});
	const levelOf = jest.fn(async () => over.level ?? 'ask-risky');
	const handler = createAskPermissionHandler({ asks: () => (over.noService ? null : { ask }), levelOf });
	return { handler, ask, calls, levelOf };
}

const BODY = { kind: 'permission', toolName: 'Bash', toolInput: { command: 'git push origin main', description: 'Push the branch' } };

describe('POST /api/agent-permissions/ask — who may call', () => {
	it('refuses a caller that is nobody with 401', async () => {
		const { handler, ask } = setup();
		const res = makeRes();
		await handler(makeReq({ kind: 'anonymous', via: 'none' }, BODY), res as unknown as Response);
		expect(res.statusCode).toBe(401);
		expect(ask).not.toHaveBeenCalled();
	});

	it.each<[string, CallerIdentity]>([
		['the owner', { kind: 'owner', via: 'owner-session' }],
		['the owner over the relay', { kind: 'relay-owner', via: 'owner-session' }],
		['an agent with only the session header', { kind: 'agent', via: 'legacy-header', session: 'dev-vera' }],
		['an agent with no known session', { kind: 'agent', via: 'process-tree' }],
	])('refuses %s with 403', async (_name, identity) => {
		const { handler, ask } = setup();
		const res = makeRes();
		await handler(makeReq(identity, BODY), res as unknown as Response);
		expect(res.statusCode).toBe(403);
		expect(ask).not.toHaveBeenCalled();
	});

	it('takes the agent from the verified identity, never from the body or a header', async () => {
		const { handler, calls } = setup();
		const res = makeRes();
		await handler(makeReq(AGENT, { ...BODY, agentSession: 'dev-other', session: 'dev-other' }, { 'x-agent-session': 'dev-other' }), res as unknown as Response);
		expect(res.statusCode).toBe(200);
		expect(calls[0].agentSession).toBe('dev-vera');
	});
});

describe('POST /api/agent-permissions/ask — validation', () => {
	it.each([
		['a missing kind', { toolName: 'Bash', toolInput: {} }],
		['an unknown kind', { ...BODY, kind: 'approve' }],
		['a missing tool name', { kind: 'permission', toolInput: {} }],
		['a tool name with a space', { ...BODY, toolName: 'Bash rm' }],
		['a tool name that is too long', { ...BODY, toolName: 'a'.repeat(129) }],
		['an array as input', { ...BODY, toolInput: [] }],
		['a string as input', { ...BODY, toolInput: 'git push' }],
		['a missing input', { kind: 'permission', toolName: 'Bash' }],
		['a question from another tool', { kind: 'question', toolName: 'Bash', toolInput: {} }],
		['no body', undefined],
	])('answers 400 for %s', async (_name, body) => {
		const { handler, ask } = setup();
		const res = makeRes();
		await handler(makeReq(AGENT, body), res as unknown as Response);
		expect(res.statusCode).toBe(400);
		expect(ask).not.toHaveBeenCalled();
	});

	it('answers 413 for an input over 16 KB', async () => {
		const { handler, ask } = setup();
		const res = makeRes();
		await handler(makeReq(AGENT, { ...BODY, toolInput: { command: 'x'.repeat(17 * 1024) } }), res as unknown as Response);
		expect(res.statusCode).toBe(413);
		expect(ask).not.toHaveBeenCalled();
	});

	it('accepts an MCP tool name', async () => {
		const { handler, calls } = setup();
		const res = makeRes();
		await handler(makeReq(AGENT, { kind: 'permission', toolName: 'mcp__git-hub__create.issue:v2', toolInput: { body: 'SECRET' } }), res as unknown as Response);
		expect(res.statusCode).toBe(200);
		expect(calls[0]).toMatchObject({ toolName: 'mcp__git-hub__create.issue:v2', toolInput: {} });
	});
});

describe('POST /api/agent-permissions/ask — reduction', () => {
	it('hands the service only the command of a Bash call', async () => {
		const { handler, calls } = setup();
		await handler(makeReq(AGENT, { ...BODY, toolInput: { command: 'c'.repeat(3000), description: 'SECRET' } }), makeRes() as unknown as Response);
		expect(Object.keys(calls[0].toolInput)).toEqual(['command']);
		expect(calls[0].toolInput.command).toHaveLength(2000);
	});

	it('hands the service only the path of a file change', async () => {
		const { handler, calls } = setup();
		await handler(makeReq(AGENT, { kind: 'permission', toolName: 'Write', toolInput: { file_path: '/etc/hosts', content: 'SECRET' } }), makeRes() as unknown as Response);
		expect(calls[0].toolInput).toEqual({ file_path: '/etc/hosts' });
	});

	it('hands the service only the text of a question', async () => {
		const { handler, calls } = setup({ answer: { behavior: 'answer', question: 'Which?', label: 'A' } });
		const res = makeRes();
		await handler(
			makeReq(AGENT, { kind: 'question', toolName: 'AskUserQuestion', toolInput: { questions: [{ question: 'Which?', options: [{ label: 'A', extra: 'SECRET' }, { label: 'B' }] }], metadata: 'SECRET' } }),
			res as unknown as Response,
		);
		expect(calls[0].kind).toBe('question');
		expect(calls[0].toolInput).toEqual({ questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] });
		expect(res.body).toEqual({ success: true, answer: { behavior: 'answer', question: 'Which?', label: 'A' } });
	});
});

describe('POST /api/agent-permissions/ask — answering', () => {
	it('answers with what the owner decided', async () => {
		const { handler } = setup({ answer: { behavior: 'deny', message: 'The owner said not to do this.' } });
		const req = makeReq(AGENT, BODY);
		const res = makeRes();
		await handler(req, res as unknown as Response);
		expect(res.statusCode).toBe(200);
		expect(res.body).toEqual({ success: true, answer: { behavior: 'deny', message: 'The owner said not to do this.' } });
		// A long poll: the socket timeout is switched off.
		expect((req.socket as unknown as { setTimeout: jest.Mock }).setTimeout).toHaveBeenCalledWith(0);
	});

	it('answers null and asks nobody when the agent is at the full level', async () => {
		const { handler, ask, levelOf } = setup({ level: 'full' });
		const res = makeRes();
		await handler(makeReq(AGENT, BODY), res as unknown as Response);
		expect(levelOf).toHaveBeenCalledWith('dev-vera');
		expect(res.body).toEqual({ success: true, answer: null });
		expect(ask).not.toHaveBeenCalled();
	});

	it('answers null when the wait ran out, the service is not running, or it throws', async () => {
		for (const over of [{ ask: async () => null }, { noService: true }, { ask: async () => Promise.reject(new Error('boom')) }]) {
			const { handler } = setup(over);
			const res = makeRes();
			await handler(makeReq(AGENT, BODY), res as unknown as Response);
			expect(res.statusCode).toBe(200);
			expect(res.body).toEqual({ success: true, answer: null });
		}
	});

	it('tells the service when the hook goes away before an answer', async () => {
		let signal: AbortSignal | undefined;
		const { handler } = setup({
			ask: (input) =>
				new Promise((resolve) => {
					signal = input.signal;
					input.signal?.addEventListener('abort', () => resolve(null));
				}),
		});
		const res = makeRes();
		const done = handler(makeReq(AGENT, BODY), res as unknown as Response);
		await new Promise((r) => setImmediate(r));
		expect(signal?.aborted).toBe(false);
		res.emit('close');
		await done;
		expect(signal?.aborted).toBe(true);
		expect(res.body).toBeUndefined();
	});

	it('does not report the hook as gone once it has its answer', async () => {
		let signal: AbortSignal | undefined;
		const { handler } = setup({
			ask: async (input) => {
				signal = input.signal;
				return { behavior: 'allow' };
			},
		});
		const res = makeRes();
		await handler(makeReq(AGENT, BODY), res as unknown as Response);
		res.emit('close');
		expect(signal?.aborted).toBe(false);
		expect(res.body).toEqual({ success: true, answer: { behavior: 'allow' } });
	});
});
