import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { InProcessTurnFailureService } from './in-process-turn-failure.service.js';
import { loadInterruptedTurns, saveInterruptedTurns } from '../restart/interrupted-turns.js';
import { PassThrough } from 'stream';
import type { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import {
	CLAUDE_API_KEY_TRANSPORT_ENV,
	ClaudeStreamRuntimeService,
	buildClaudeStreamArgs,
	extractClaudeSessionFlags,
	formatClaudeUserInput,
	isClaudeResumeError,
	isClaudeStreamTransportEnabled,
	parseClaudeStreamLine,
	splitClaudeFlags,
} from './claude-stream-runtime.service.js';
import { InProcessLogBuffer } from './crewly-agent/in-process-log-buffer.js';
import { TokenUsageService } from '../monitoring/token-usage.service.js';
import { reportRuntimeOutput, reportRuntimeWorking } from '../runtime-fallback/effective-runtime.js';
import { RUNTIME_TYPES } from '../../constants.js';

jest.mock('../runtime-fallback/effective-runtime.js', () => ({
	reportRuntimeOutput: jest.fn(),
	reportRuntimeWorking: jest.fn(),
}));

jest.mock('./agent-heartbeat.service.js', () => ({
	updateAgentHeartbeat: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('./pty-activity-tracker.service.js', () => ({
	PtyActivityTrackerService: { getInstance: () => ({ recordApiActivity: jest.fn() }) },
}));

interface FakeChild {
	proc: ChildProcessWithoutNullStreams;
	args: string[];
	env: NodeJS.ProcessEnv;
	stdin: string[];
	emit: (event: Record<string, unknown>) => void;
	exit: (code: number | null) => void;
}

/** A fake `spawn` that records each child and lets a test drive its stdout. */
function fakeSpawn(): { spawnFn: typeof spawn; children: FakeChild[] } {
	const children: FakeChild[] = [];
	const spawnFn = jest.fn((_bin: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
		const emitter = new EventEmitter();
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const written: string[] = [];
		stdin.on('data', (buf: Buffer) => written.push(buf.toString('utf8')));
		const proc = Object.assign(emitter, {
			pid: 5000 + children.length,
			killed: false,
			exitCode: null as number | null,
			stdin,
			stdout,
			stderr,
			kill: jest.fn(() => {
				(proc as { killed: boolean }).killed = true;
				return true;
			}),
		}) as unknown as ChildProcessWithoutNullStreams;
		const child: FakeChild = {
			proc,
			args,
			env: opts.env,
			stdin: written,
			emit: (event) => stdout.write(`${JSON.stringify(event)}\n`),
			exit: (code) => {
				(proc as unknown as { exitCode: number | null }).exitCode = code;
				emitter.emit('exit', code, null);
			},
		};
		children.push(child);
		return proc;
	}) as unknown as typeof spawn;
	return { spawnFn, children };
}

const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const INIT = { type: 'system', subtype: 'init', session_id: 'conv-1', model: 'claude-opus-5-5' };
const result = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	type: 'result',
	subtype: 'success',
	is_error: false,
	result: 'done',
	session_id: 'conv-1',
	stop_reason: 'end_turn',
	usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 7 },
	...extra,
});

function make(deps: { ids?: string[] } = {}): { rt: ClaudeStreamRuntimeService; children: FakeChild[]; autorun: jest.Mock } {
	const { spawnFn, children } = fakeSpawn();
	const ids = [...(deps.ids ?? ['fresh-1', 'fresh-2', 'fresh-3', 'fresh-4'])];
	const autorun = jest.fn().mockResolvedValue(undefined);
	const rt = new ClaudeStreamRuntimeService('/install', {
		spawnFn,
		startupSettleMs: 10,
		turnInactivityTimeoutMs: 60,
		turnMaxDurationMs: 500,
		logBuffer: InProcessLogBuffer.getInstance(),
		newId: () => ids.shift() ?? 'fresh-x',
		assertAutorunApproved: autorun,
	});
	return { rt, children, autorun };
}

const BASE = { sessionName: 'dev-1', role: 'developer', projectPath: '/proj' };

describe('claude stream helpers', () => {
	it('runs over stream-json unless the env asks for a terminal', () => {
		expect(isClaudeStreamTransportEnabled({})).toBe(true);
		expect(isClaudeStreamTransportEnabled({ [CLAUDE_API_KEY_TRANSPORT_ENV]: 'stream-json' })).toBe(true);
		expect(isClaudeStreamTransportEnabled({ [CLAUDE_API_KEY_TRANSPORT_ENV]: 'PTY' })).toBe(false);
		expect(isClaudeStreamTransportEnabled({ [CLAUDE_API_KEY_TRANSPORT_ENV]: 'tui' })).toBe(false);
	});

	it('parses event lines and ignores everything else', () => {
		expect(parseClaudeStreamLine(JSON.stringify(INIT))).toMatchObject({ type: 'system', subtype: 'init' });
		expect(parseClaudeStreamLine('')).toBeNull();
		expect(parseClaudeStreamLine('warning: something')).toBeNull();
		expect(parseClaudeStreamLine('{"no":"type"}')).toBeNull();
		expect(parseClaudeStreamLine('{broken')).toBeNull();
	});

	it('writes a user turn as one line', () => {
		expect(formatClaudeUserInput('hi\nthere')).toBe('{"type":"user","message":{"role":"user","content":"hi\\nthere"}}\n');
	});

	it('recognises a conversation that cannot be resumed', () => {
		expect(isClaudeResumeError('No conversation found with session ID: 79e5d6ab')).toBe(true);
		expect(isClaudeResumeError('Credit balance too low · Add funds')).toBe(false);
	});

	it('splits flags as a shell would', () => {
		expect(splitClaudeFlags(['--model', 'opus', '--mcp-config "/a b/c.json"', "--settings '/x y/s.json'", '--effort high'])).toEqual([
			'--model',
			'opus',
			'--mcp-config',
			'/a b/c.json',
			'--settings',
			'/x y/s.json',
			'--effort',
			'high',
		]);
	});

	it('takes the conversation flags out of a flag list', () => {
		expect(extractClaudeSessionFlags(['--model', 'opus', '--resume', 'abc'])).toEqual({ resumeSessionId: 'abc', otherFlags: ['--model', 'opus'] });
		expect(extractClaudeSessionFlags(['--session-id', 'new-1', '--chrome'])).toEqual({ presetSessionId: 'new-1', otherFlags: ['--chrome'] });
		expect(extractClaudeSessionFlags(undefined)).toEqual({ otherFlags: [] });
	});

	it('builds print-mode arguments', () => {
		expect(
			buildClaudeStreamArgs({
				presetSessionId: 'new-1',
				agentName: 'dev-1',
				disallowedTools: ['EnterPlanMode', 'ExitPlanMode'],
				settingsPath: '/home/.crewly/runtime/control-plane/dev-1.settings.json',
				extraFlags: ['--model', 'opus', '--dangerously-skip-permissions', '--output-format', 'text'],
			}),
		).toEqual([
			'-p',
			'--input-format',
			'stream-json',
			'--output-format',
			'stream-json',
			'--verbose',
			'--dangerously-skip-permissions',
			'--session-id',
			'new-1',
			'--model',
			'opus',
			'--agent',
			'dev-1',
			'--disallowedTools',
			'EnterPlanMode,ExitPlanMode',
			'--settings',
			'/home/.crewly/runtime/control-plane/dev-1.settings.json',
		]);
		// A conversation to resume wins over a preset id.
		expect(buildClaudeStreamArgs({ resumeSessionId: 'old', presetSessionId: 'new' })).toEqual(expect.arrayContaining(['--resume', 'old']));
		expect(buildClaudeStreamArgs({ resumeSessionId: 'old', presetSessionId: 'new' })).not.toContain('--session-id');
	});
});

describe('ClaudeStreamRuntimeService', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		jest.spyOn(TokenUsageService, 'getInstance').mockReturnValue({ recordUsage: jest.fn() } as unknown as TokenUsageService);
	});
	afterEach(() => jest.restoreAllMocks());

	it('starts the process with the account env and without the owner token', async () => {
		const { rt, children } = make();
		process.env.CREWLY_API_TOKEN = 'owner-token';
		process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
		try {
			await rt.initializeStream({ ...BASE, presetSessionId: 'new-1', env: { ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/acct', CLAUDE_CODE_OAUTH_TOKEN: '' } });
		} finally {
			delete process.env.CREWLY_API_TOKEN;
			delete process.env.CLAUDE_CODE_ENTRYPOINT;
		}
		expect(rt.isReady()).toBe(true);
		expect(rt.runtimeType).toBe(RUNTIME_TYPES.CLAUDE_CODE);
		expect(rt.getConversationId()).toBe('new-1');
		expect(children[0].args).toEqual(expect.arrayContaining(['-p', '--session-id', 'new-1']));
		expect(children[0].env).toMatchObject({ ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/acct', CLAUDE_CODE_OAUTH_TOKEN: '' });
		expect(children[0].env.CREWLY_API_TOKEN).toBeUndefined();
		expect(children[0].env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
		rt.shutdown();
	});

	it('runs turns one at a time and returns text, tool calls and usage', async () => {
		const { rt, children } = make();
		const seen: string[] = [];
		await rt.initializeStream({ ...BASE, presetSessionId: 'new-1', onConversationId: (id) => seen.push(id) });
		const first = rt.handleMessage('one');
		const second = rt.handleMessage('two');
		await tick();
		expect(rt.isBusy()).toBe(true);
		expect(children[0].stdin).toEqual([formatClaudeUserInput('one')]);

		const c = children[0];
		c.emit(INIT);
		c.emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo hi' } }] } });
		c.emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'hi' }] }] } });
		c.emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'It printed hi.' }] } });
		c.emit(result({ result: 'It printed hi.' }));
		await expect(first).resolves.toEqual({
			text: 'It printed hi.',
			steps: 2,
			usage: { input: 1002, output: 7, cachedInput: 900 },
			toolCalls: [{ toolName: 'Bash', args: { command: 'echo hi' }, result: 'hi' }],
			finishReason: 'stop',
		});
		expect(seen).toContain('conv-1');
		expect(rt.getConversationId()).toBe('conv-1');
		expect(reportRuntimeWorking).toHaveBeenCalledWith('dev-1');

		await tick();
		expect(c.stdin).toEqual([formatClaudeUserInput('one'), formatClaudeUserInput('two')]);
		c.emit(INIT);
		c.emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'second answer' }] } });
		c.emit(result({ result: '' }));
		await expect(second).resolves.toMatchObject({ text: 'second answer', steps: 1 });
		expect(rt.isBusy()).toBe(false);
		rt.shutdown();
	});

	it('fails the turn with the API notice and reports it to the runtime fallback', async () => {
		const { rt, children } = make();
		await rt.initializeStream({ ...BASE, presetSessionId: 'new-1' });
		const turn = rt.handleMessage('hello');
		await tick();
		const notice = 'Credit balance too low · Add funds: https://platform.claude.com/spending/billing';
		children[0].emit(INIT);
		children[0].emit({ type: 'assistant', error: 'billing_error', message: { content: [{ type: 'text', text: notice }] } });
		children[0].emit(result({ is_error: true, result: notice, api_error_status: 400 }));
		await expect(turn).rejects.toMatchObject({ message: notice, usageLimitKind: 'billing' });
		expect(reportRuntimeOutput).toHaveBeenCalledWith('dev-1', RUNTIME_TYPES.CLAUDE_CODE, notice, 'error');
		expect(reportRuntimeWorking).not.toHaveBeenCalled();
		// The process is still up: the next turn is taken.
		expect(rt.isReady()).toBe(true);
		rt.shutdown();
	});

	it('starts a fresh conversation when the one to resume is gone', async () => {
		const { rt, children } = make({ ids: ['fresh-1'] });
		const starting = rt.initializeStream({ ...BASE, resumeSessionId: 'gone' });
		await tick(2);
		children[0].emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: gone'] });
		await tick(2);
		children[0].exit(1);
		await starting;
		expect(children).toHaveLength(2);
		expect(children[0].args).toEqual(expect.arrayContaining(['--resume', 'gone']));
		expect(children[1].args).toEqual(expect.arrayContaining(['--session-id', 'fresh-1']));
		expect(children[1].args).not.toContain('--resume');
		expect(rt.getConversationId()).toBe('fresh-1');
		rt.shutdown();
	});

	it('fails the launch when the process dies for another reason', async () => {
		const { rt, children } = make();
		const starting = rt.initializeStream({ ...BASE, presetSessionId: 'new-1' });
		await tick(2);
		children[0].proc.stderr.emit('data', 'claude: command not found');
		children[0].exit(127);
		await expect(starting).rejects.toThrow('command not found');
		expect(children).toHaveLength(1);
	});

	it('restarts a crashed process on the same conversation and fails the turn that was running', async () => {
		const { rt, children, autorun } = make();
		const recycled = jest.fn();
		await rt.initializeStream({ ...BASE, presetSessionId: 'new-1', onRecycled: recycled });
		const first = rt.handleMessage('one');
		await tick();
		children[0].emit(INIT);
		children[0].emit(result());
		await first;

		const second = rt.handleMessage('two');
		await tick();
		children[0].exit(137);
		await expect(second).rejects.toThrow('exited');
		await tick(40);
		expect(children).toHaveLength(2);
		expect(children[1].args).toEqual(expect.arrayContaining(['--resume', 'conv-1']));
		expect(autorun).toHaveBeenCalledWith('dev-1', '/proj');
		expect(recycled).toHaveBeenCalledWith('dev-1');
		expect(rt.isReady()).toBe(true);
		rt.shutdown();
	});

	it('restarts a conversation that never finished a turn under a new id', async () => {
		const { rt, children } = make({ ids: ['fresh-1'] });
		await rt.initializeStream({ ...BASE, presetSessionId: 'new-1' });
		children[0].exit(1);
		await tick(40);
		expect(children).toHaveLength(2);
		expect(children[1].args).toEqual(expect.arrayContaining(['--session-id', 'fresh-1']));
		expect(children[1].args).not.toContain('--resume');
		rt.shutdown();
	});

	it('gives up after restarting three times without a finished turn', async () => {
		const { rt, children } = make();
		await rt.initializeStream({ ...BASE, presetSessionId: 'new-1' });
		for (let i = 0; i < 6 && rt.isReady(); i++) {
			children[children.length - 1].exit(1);
			await tick(40);
		}
		expect(children).toHaveLength(4);
		expect(rt.isReady()).toBe(false);
		rt.shutdown();
	});

	it('restarts the process when a turn goes silent', async () => {
		const { rt, children } = make();
		await rt.initializeStream({ ...BASE, presetSessionId: 'new-1' });
		const turn = rt.handleMessage('one');
		await expect(turn).rejects.toThrow('no activity');
		await tick(40);
		expect(children).toHaveLength(2);
		rt.shutdown();
	});

	it('refuses messages before it is started and after shutdown', async () => {
		const { rt } = make();
		await expect(rt.handleMessage('x')).rejects.toThrow('not initialized');
		await rt.initializeStream({ ...BASE, presetSessionId: 'new-1' });
		const pending = rt.handleMessage('x');
		rt.shutdown();
		await expect(pending).rejects.toThrow('shut down');
		expect(rt.isReady()).toBe(false);
	});
});

describe('ClaudeStreamRuntimeService process record (CREW-2018)', () => {
	it('writes the process down, drops it on exit, and does not restart it when the server is exiting', async () => {
		const { spawnFn, children } = fakeSpawn();
		const processLedger = { record: jest.fn().mockResolvedValue(undefined), forget: jest.fn().mockResolvedValue(undefined) };
		const rt = new ClaudeStreamRuntimeService('/install', {
			spawnFn,
			processLedger: processLedger as never,
			startupSettleMs: 10,
			logBuffer: InProcessLogBuffer.getInstance(),
			assertAutorunApproved: jest.fn().mockResolvedValue(undefined),
		});
		await rt.initializeStream(BASE);
		const pid = rt.childPid;
		expect(processLedger.record).toHaveBeenCalledWith(pid, BASE.sessionName);

		rt.prepareForServerExit();
		children[0].exit(0);
		await tick(30);

		expect(processLedger.forget).toHaveBeenCalledWith(pid);
		expect(children).toHaveLength(1);
	});
});

describe('ClaudeStreamRuntimeService turn cut off by a restart (CREW-2018)', () => {
	/** Real save-for-resume and failed-turn handling around a turn that the server exit cuts off. */
	async function cutOff(session: string, drainSavedIt: boolean): Promise<{ saved: number; queued: number }> {
		const dir = mkdtempSync(join(tmpdir(), 'crew-2018-'));
		const file = join(dir, 'interrupted-turns.json');
		const queueForAgent = jest.fn();
		const { rt, children } = make();
		const failures = new InProcessTurnFailureService({
			redeliver: jest.fn(),
			report: jest.fn(),
			isRunning: () => rt.isReady(),
			queueForAgent,
		});
		await rt.initializeStream({ ...BASE, sessionName: session });
		const message = `do the work (${session})`;
		const turn = rt.handleMessage(message).catch((e: Error) => failures.onTurnFailed(session, message, e));
		if (drainSavedIt) {
			saveInterruptedTurns(file, [
				{ sessionName: session, runtime: 'in-process', since: Date.now(), messages: [{ text: message, preview: message, deliveredAt: Date.now() }] },
			] as never);
		}
		rt.prepareForServerExit();
		children[0].exit(143);
		await turn;
		const saved = loadInterruptedTurns(file).fresh.length;
		rmSync(dir, { recursive: true, force: true });
		return { saved, queued: queueForAgent.mock.calls.length };
	}

	it('keeps a turn the drain saved exactly once', async () => {
		expect(await cutOff('cut-saved', true)).toEqual({ saved: 1, queued: 0 });
	});

	it('still keeps a turn the drain did not save', async () => {
		expect(await cutOff('cut-unsaved', false)).toEqual({ saved: 0, queued: 1 });
	});
});
