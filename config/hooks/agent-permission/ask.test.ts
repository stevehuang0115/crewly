import { spawn, spawnSync } from 'child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { createServer, type IncomingHttpHeaders, type Server } from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';

/**
 * Tests for the permission-ask hook (specs/2026-12-22-agent-permission-levels.md).
 *
 * Each test runs the real script with a Claude Code hook payload on stdin and
 * a throwaway HTTP server standing in for the backend, then inspects what
 * reached the server and what the script printed for Claude Code. Every case
 * runs twice: with jq, and with node only.
 */

const HOOK = join(__dirname, 'ask.sh');

interface Captured {
	url: string;
	headers: IncomingHttpHeaders;
	body: string;
}

let server: Server;
let received: Captured[];
let apiUrl: string;
/** What the stand-in backend answers. */
let responseBody = '{"success":true,"answer":null}';
let responseStatus = 200;

beforeEach(async () => {
	received = [];
	responseBody = '{"success":true,"answer":null}';
	responseStatus = 200;
	server = createServer((req, res) => {
		let body = '';
		req.on('data', (c) => (body += c));
		req.on('end', () => {
			received.push({ url: req.url ?? '', headers: req.headers, body });
			res.statusCode = responseStatus;
			res.end(responseBody);
		});
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
	apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
	await new Promise<void>((r) => server.close(() => r()));
});

/**
 * Run the hook with a payload on stdin (async, so the test server can answer).
 *
 * @param payload - Hook JSON (object is serialised; a string is sent as-is)
 * @param env - Extra environment
 * @returns Exit status and stdout/stderr
 */
function runHook(payload: unknown, env: Record<string, string | undefined> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn('bash', [HOOK], {
			env: { ...process.env, CREWLY_API_URL: apiUrl, CREWLY_SESSION_NAME: 'crewly-dev-1', CREWLY_AGENT_BADGE: 'badge-1', CREWLY_AGENT_AUTHORIZATION: '', ...env },
		});
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (c) => (stdout += c));
		child.stderr.on('data', (c) => (stderr += c));
		child.on('close', (status) => resolve({ status, stdout, stderr }));
		child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
	});
}

/**
 * Build a PATH directory holding only the given tools (symlinks), so a test
 * can prove which parser the script had available.
 *
 * @param tools - Tool names to expose
 * @returns The directory (caller removes it)
 */
function pathWith(tools: string[]): string {
	const bin = mkdtempSync(join(tmpdir(), 'askhookpath-'));
	for (const tool of tools) {
		const found = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf-8' }).stdout.trim();
		if (found) symlinkSync(found, join(bin, tool));
	}
	return bin;
}
const BASE_TOOLS = ['bash', 'cat', 'curl', 'base64', 'tr'];
const hasJq = spawnSync('bash', ['-c', 'command -v jq']).status === 0;

const SECRET = 'sk-ant-api03-THISISAFAKEKEYFORTESTING0123456789abcdef';

const BASH_REQUEST = {
	session_id: 'abc',
	transcript_path: `/home/user/.claude/projects/x/${SECRET}.jsonl`,
	cwd: '/home/user/project',
	permission_mode: 'acceptEdits',
	hook_event_name: 'PermissionRequest',
	tool_name: 'Bash',
	tool_input: { command: 'git push origin feat/x', description: `Push it ${SECRET}` },
	permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: SECRET }] }],
};

const QUESTIONS = [
	{
		question: 'Which database should we use?',
		header: 'Database',
		options: [
			{ label: 'Postgres', description: 'The usual choice' },
			{ label: 'SQLite', description: 'One file' },
		],
		multiSelect: false,
	},
];
const QUESTION_REQUEST = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_1', tool_input: { questions: QUESTIONS, metadata: { source: SECRET } } };

describe.each([
	['jq', [...BASE_TOOLS, 'jq'], hasJq],
	['node (no jq)', [...BASE_TOOLS, 'node'], true],
])('permission-ask hook (ask.sh) — %s', (_name, tools, available) => {
	const maybe = available ? it : it.skip;
	let bin: string;

	beforeAll(() => {
		bin = pathWith(tools);
	});
	afterAll(() => {
		rmSync(bin, { recursive: true, force: true });
	});
	const run = (payload: unknown, env: Record<string, string | undefined> = {}) => runHook(payload, { PATH: bin, ...env });

	maybe('sends only the tool name and the command of a Bash request, with the agent\'s credentials', async () => {
		const r = await run(BASH_REQUEST);
		expect(r.status).toBe(0);
		expect(r.stdout).toBe('');
		expect(received).toHaveLength(1);
		expect(received[0].url).toBe('/api/agent-permissions/ask');
		expect(received[0].headers['x-agent-session']).toBe('crewly-dev-1');
		expect(received[0].headers['x-agent-badge']).toBe('badge-1');
		expect(received[0].headers['user-agent']).toMatch(/^crewly-agent-permission-hook\//);
		expect(JSON.parse(received[0].body)).toEqual({ kind: 'permission', toolName: 'Bash', toolInput: { command: 'git push origin feat/x' } });
		expect(received[0].body + JSON.stringify(received[0].headers)).not.toContain('sk-ant');
	});

	maybe('sends only the path of a file change, never its contents', async () => {
		for (const [tool, input] of [
			['Write', { file_path: '/etc/hosts', content: SECRET }],
			['Edit', { file_path: '/etc/hosts', old_string: SECRET, new_string: `${SECRET}2` }],
			['NotebookEdit', { notebook_path: '/etc/hosts', new_source: SECRET }],
		] as const) {
			received = [];
			await run({ hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: input });
			expect(JSON.parse(received[0].body)).toEqual({ kind: 'permission', toolName: tool, toolInput: { file_path: '/etc/hosts' } });
			expect(received[0].body).not.toContain('sk-ant');
		}
	});

	maybe('sends nothing of any other tool\'s input, and cuts a long command', async () => {
		await run({ hook_event_name: 'PermissionRequest', tool_name: 'mcp__github__create_issue', tool_input: { body: SECRET } });
		expect(JSON.parse(received[0].body)).toEqual({ kind: 'permission', toolName: 'mcp__github__create_issue', toolInput: {} });
		await run({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'x'.repeat(5000) } });
		expect(JSON.parse(received[1].body).toolInput.command).toHaveLength(2000);
	});

	maybe('prints the allow decision', async () => {
		responseBody = JSON.stringify({ success: true, answer: { behavior: 'allow' } });
		const r = await run(BASH_REQUEST);
		expect(r.status).toBe(0);
		expect(JSON.parse(r.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
	});

	maybe('prints the deny decision with the owner\'s message, quoted safely', async () => {
		const message = 'The owner said not to do this. The owner wrote: "no — use `gh pr create` & wait\\n" $(whoami)';
		responseBody = JSON.stringify({ success: true, answer: { behavior: 'deny', message } });
		const r = await run(BASH_REQUEST);
		expect(JSON.parse(r.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } } });
	});

	maybe('sends the text of a question and answers it with the questions exactly as received', async () => {
		responseBody = JSON.stringify({ success: true, answer: { behavior: 'answer', question: 'Which database should we use?', label: 'SQLite' } });
		const r = await run(QUESTION_REQUEST);
		expect(JSON.parse(received[0].body)).toEqual({
			kind: 'question',
			toolName: 'AskUserQuestion',
			toolInput: {
				questions: [
					{
						question: 'Which database should we use?',
						header: 'Database',
						options: [
							{ label: 'Postgres', description: 'The usual choice' },
							{ label: 'SQLite', description: 'One file' },
						],
					},
				],
			},
		});
		expect(received[0].body).not.toContain('sk-ant');
		expect(JSON.parse(r.stdout)).toEqual({
			hookSpecificOutput: {
				hookEventName: 'PreToolUse',
				permissionDecision: 'allow',
				updatedInput: { questions: QUESTIONS, answers: { 'Which database should we use?': 'SQLite' } },
			},
		});
	});

	maybe('answers with the full question and label when the backend only saw them cut', async () => {
		const longQuestion = `Which one? ${'q'.repeat(400)}`;
		const longLabel = `Option ${'l'.repeat(400)}`;
		const questions = [{ question: longQuestion, options: [{ label: longLabel }, { label: 'Other' }] }];
		responseBody = JSON.stringify({ success: true, answer: { behavior: 'answer', question: longQuestion.slice(0, 300), label: longLabel.slice(0, 300) } });
		const r = await run({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions } });
		const sent = JSON.parse(received[0].body).toolInput.questions[0];
		expect(sent.question).toHaveLength(300);
		expect(sent.options[0].label).toHaveLength(300);
		expect(JSON.parse(r.stdout).hookSpecificOutput.updatedInput).toEqual({ questions, answers: { [longQuestion]: longLabel } });
	});

	maybe('passes the owner\'s own words through as the answer', async () => {
		responseBody = JSON.stringify({ success: true, answer: { behavior: 'answer', question: 'Which database should we use?', label: 'MySQL "8"' } });
		const r = await run(QUESTION_REQUEST);
		expect(JSON.parse(r.stdout).hookSpecificOutput.updatedInput.answers).toEqual({ 'Which database should we use?': 'MySQL "8"' });
	});

	maybe('treats a subagent\'s request like the agent\'s own', async () => {
		responseBody = JSON.stringify({ success: true, answer: { behavior: 'allow' } });
		const r = await run({ ...BASH_REQUEST, agent_id: 'agent-7', agent_type: 'general-purpose' });
		expect(JSON.parse(received[0].body)).toEqual({ kind: 'permission', toolName: 'Bash', toolInput: { command: 'git push origin feat/x' } });
		expect(JSON.parse(r.stdout).hookSpecificOutput.decision).toEqual({ behavior: 'allow' });
	});

	maybe('prints nothing when there is no answer, the backend refuses, or it answers nonsense', async () => {
		for (const [status, body] of [
			[200, '{"success":true,"answer":null}'],
			[200, '{"success":true}'],
			[200, 'not json'],
			[200, '{"success":true,"answer":{"behavior":"shrug"}}'],
			[200, '{"success":true,"answer":"allow"}'],
			[403, '{"success":false,"answer":{"behavior":"allow"}}'],
			[500, '{"answer":{"behavior":"allow"}}'],
			[202, '{"success":true,"answer":{"behavior":"allow"}}'],
		] as const) {
			responseStatus = status;
			responseBody = body;
			const r = await run(BASH_REQUEST);
			expect({ body, status: r.status, stdout: r.stdout }).toEqual({ body, status: 0, stdout: '' });
		}
	});

	maybe('never prints a permission decision for a question, or an answer for a permission', async () => {
		responseBody = JSON.stringify({ success: true, answer: { behavior: 'allow' } });
		expect((await run(QUESTION_REQUEST)).stdout).toBe('');
		responseBody = JSON.stringify({ success: true, answer: { behavior: 'answer', question: 'q', label: 'l' } });
		expect((await run(BASH_REQUEST)).stdout).toBe('');
	});

	maybe('asks nothing for other events, other PreToolUse tools, a bad tool name or a payload that is not JSON', async () => {
		for (const payload of [
			{ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } },
			{ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: QUESTIONS } },
			{ hook_event_name: 'Stop' },
			{ hook_event_name: 'PermissionRequest', tool_name: 'Bash"; rm -rf /', tool_input: {} },
			{ tool_input: { hook_event_name: 'PermissionRequest', tool_name: 'Bash' } },
			'not json at all',
			'[]',
			'',
		]) {
			const r = await run(payload);
			expect(r.status).toBe(0);
			expect(r.stdout).toBe('');
		}
		expect(received).toHaveLength(0);
	});

	maybe('does nothing without a session', async () => {
		const r = await run(BASH_REQUEST, { CREWLY_SESSION_NAME: '' });
		expect(r.status).toBe(0);
		expect(r.stdout).toBe('');
		expect(received).toHaveLength(0);
	});

	maybe('prints nothing and exits 0 when the backend is down', async () => {
		const r = await run(BASH_REQUEST, { CREWLY_API_URL: 'http://127.0.0.1:1' });
		expect(r.status).toBe(0);
		expect(r.stdout).toBe('');
	});
});

describe('permission-ask hook (ask.sh) — neither jq nor node', () => {
	it('asks nothing and exits 0', async () => {
		const bin = pathWith(BASE_TOOLS);
		const r = await runHook(BASH_REQUEST, { PATH: bin });
		rmSync(bin, { recursive: true, force: true });
		expect(r.status).toBe(0);
		expect(r.stdout).toBe('');
		expect(received).toHaveLength(0);
	});
});
