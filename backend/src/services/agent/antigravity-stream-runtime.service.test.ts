import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { InProcessTurnFailureService } from './in-process-turn-failure.service.js';
import { loadInterruptedTurns, saveInterruptedTurns } from '../restart/interrupted-turns.js';
import { PassThrough } from 'stream';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import {
  AntigravityStreamRuntimeService,
  ANTIGRAVITY_TRANSPORT_ENV,
  buildAntigravityStreamArgs,
  extractAntigravityModelFlags,
  formatAntigravityUserInput,
  hasReplyToolCall,
  isAntigravityModelSelectionError,
  isAntigravityResumeError,
  isAntigravityStreamTransportEnabled,
  parseAntigravityStreamLine,
} from './antigravity-stream-runtime.service.js';
import { RuntimeStartupBlockedError } from './runtime-startup-blocked.error.js';
import { InProcessLogBuffer } from './crewly-agent/in-process-log-buffer.js';
import { TokenUsageService } from '../monitoring/token-usage.service.js';
import { reportRuntimeOutput, reportRuntimeWorking } from '../runtime-fallback/effective-runtime.js';
import { RUNTIME_TYPES } from '../../constants.js';
import * as autorunWiring from '../autorun/autorun.wiring.js';

jest.mock('../runtime-fallback/effective-runtime.js', () => ({
  reportRuntimeOutput: jest.fn(),
  reportRuntimeWorking: jest.fn(),
}));

jest.mock('../runtime-terms/runtime-terms-consent.service.js', () => ({
  reportRuntimeTermsScreen: jest.fn(),
}));

jest.mock('./agent-heartbeat.service.js', () => ({
  updateAgentHeartbeat: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('./pty-activity-tracker.service.js', () => ({
  PtyActivityTrackerService: {
    getInstance: () => ({ recordApiActivity: jest.fn() }),
  },
}));

/** Fake ChildProcess backed by PassThrough streams for deterministic protocol tests. */
interface FakeChild {
  proc: ChildProcessWithoutNullStreams;
  stdinChunks: string[];
  stdinEnded: boolean;
  emitStdout: (data: string) => void;
  emitStderr: (data: string) => void;
  emitExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
  emitError: (err: Error) => void;
  killCalls: Array<string | undefined>;
}

function createFakeChild(pid = 4242): FakeChild {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  let stdinEnded = false;
  const killCalls: Array<string | undefined> = [];

  stdin.on('data', (buf: Buffer | string) => {
    stdinChunks.push(buf.toString('utf8'));
  });
  stdin.on('finish', () => {
    stdinEnded = true;
  });

  const proc = Object.assign(emitter, {
    pid,
    killed: false,
    stdin,
    stdout,
    stderr,
    kill: jest.fn((signal?: NodeJS.Signals) => {
      killCalls.push(signal);
      (proc as { killed: boolean }).killed = true;
      return true;
    }),
  }) as unknown as ChildProcessWithoutNullStreams;

  return {
    proc,
    stdinChunks,
    get stdinEnded() {
      return stdinEnded;
    },
    emitStdout: (data: string) => stdout.write(data),
    emitStderr: (data: string) => stderr.write(data),
    emitExit: (code: number | null, signal: NodeJS.Signals | null = null) => {
      emitter.emit('exit', code, signal);
    },
    emitError: (err: Error) => {
      emitter.emit('error', err);
    },
    killCalls,
  };
}

describe('AntigravityStreamRuntimeService helpers', () => {
  describe('isAntigravityStreamTransportEnabled', () => {
    it('defaults to true when env var is unset', () => {
      expect(isAntigravityStreamTransportEnabled({})).toBe(true);
    });

    it('returns true for stream-json and arbitrary non-pty values', () => {
      expect(isAntigravityStreamTransportEnabled({ [ANTIGRAVITY_TRANSPORT_ENV]: 'stream-json' })).toBe(true);
      expect(isAntigravityStreamTransportEnabled({ [ANTIGRAVITY_TRANSPORT_ENV]: '' })).toBe(true);
    });

    it('returns false when set to pty or tui (case-insensitive)', () => {
      expect(isAntigravityStreamTransportEnabled({ [ANTIGRAVITY_TRANSPORT_ENV]: 'pty' })).toBe(false);
      expect(isAntigravityStreamTransportEnabled({ [ANTIGRAVITY_TRANSPORT_ENV]: 'PTY' })).toBe(false);
      expect(isAntigravityStreamTransportEnabled({ [ANTIGRAVITY_TRANSPORT_ENV]: 'tui' })).toBe(false);
    });
  });

  describe('parseAntigravityStreamLine & formatAntigravityUserInput', () => {
    it('parses valid init, step_update, and result NDJSON lines', () => {
      expect(parseAntigravityStreamLine('{"event":"init","conversation_id":"abc"}')).toEqual({
        event: 'init',
        conversation_id: 'abc',
      });
      expect(parseAntigravityStreamLine('  {"event":"result","result":{"status":"SUCCESS"}}  ')).toEqual({
        event: 'result',
        result: { status: 'SUCCESS' },
      });
    });

    it('returns null for blank, non-JSON, or non-event lines', () => {
      expect(parseAntigravityStreamLine('')).toBeNull();
      expect(parseAntigravityStreamLine('warning: ignoring unsupported')).toBeNull();
      expect(parseAntigravityStreamLine('{"notAnEvent":1}')).toBeNull();
      expect(parseAntigravityStreamLine('{bad json')).toBeNull();
    });

    it('serializes user input as newline-terminated NDJSON with event="user"', () => {
      const line = formatAntigravityUserInput('hello\nworld');
      expect(line.endsWith('\n')).toBe(true);
      expect(JSON.parse(line)).toEqual({
        event: 'user',
        message: { content: 'hello\nworld' },
      });
    });
  });

  describe('error classifiers', () => {
    it('detects invalid model selection errors', () => {
      expect(isAntigravityModelSelectionError('error: invalid model selection (--model "gemini-2.5-flash")')).toBe(true);
      expect(isAntigravityModelSelectionError('--effort is not supported for model "Gemini 3 Flash"')).toBe(true);
      expect(isAntigravityModelSelectionError('network timeout')).toBe(false);
    });

    it('detects conversation resume errors', () => {
      expect(isAntigravityResumeError('failed to resume conversation 1234')).toBe(true);
      expect(isAntigravityResumeError('conversation abc not found')).toBe(true);
      expect(isAntigravityResumeError('HTTP 429 rate limited')).toBe(false);
    });
  });

  describe('hasReplyToolCall', () => {
    it('detects direct reply tools and bash reply skills', () => {
      expect(hasReplyToolCall([{ toolName: 'reply_slack', args: {}, result: {} }])).toBe(true);
      expect(hasReplyToolCall([{ toolName: 'reply-chat', args: {}, result: {} }])).toBe(true);
      expect(hasReplyToolCall([{ toolName: 'reply', args: {}, result: {} }])).toBe(true);
      expect(
        hasReplyToolCall([
          {
            toolName: 'run_command',
            args: { CommandLine: 'bash /app/config/skills/agent/core/reply/execute.sh \'{"text":"hi"}\'' },
            result: 'ok',
          },
        ]),
      ).toBe(true);
      expect(
        hasReplyToolCall([
          {
            toolName: 'run_command',
            args: { CommandLine: 'bash /app/config/skills/agent/core/send-chat-response/execute.sh \'{"text":"hi"}\'' },
            result: 'ok',
          },
        ]),
      ).toBe(true);
      expect(
        hasReplyToolCall([
          {
            toolName: 'run_command',
            args: { CommandLine: 'bash /app/config/skills/agent/core/slack-post/execute.sh \'{"text":"hi"}\'' },
            result: 'ok',
          },
        ]),
      ).toBe(true);
      expect(
        hasReplyToolCall([
          {
            toolName: 'run_command',
            args: { CommandLine: 'bash /app/config/skills/agent/core/reply-slack/execute.sh \'{"text":"hi"}\'' },
            result: 'ok',
          },
        ]),
      ).toBe(true);
      expect(
        hasReplyToolCall([
          {
            toolName: 'run_command',
            args: { CommandLine: 'curl -X POST http://localhost:8787/api/slack/send -d "{}"' },
            result: 'ok',
          },
        ]),
      ).toBe(true);
    });

    it('returns false for non-reply tools', () => {
      expect(hasReplyToolCall(undefined)).toBe(false);
      expect(hasReplyToolCall([])).toBe(false);
      expect(
        hasReplyToolCall([
          { toolName: 'run_command', args: { CommandLine: 'npm test' }, result: 'pass' },
          { toolName: 'view_file', args: { Path: '/tmp/a.ts' }, result: 'content' },
        ]),
      ).toBe(false);
    });
  });

  describe('buildAntigravityStreamArgs: session-only Gemini API key mode', () => {
    it('passes the provider in --settings only when asked', () => {
      const withKey = buildAntigravityStreamArgs({ addDirs: [], geminiApiKeyMode: true });
      const i = withKey.indexOf('--settings');
      expect(i).toBeGreaterThan(-1);
      expect(JSON.parse(withKey[i + 1])).toEqual({ modelProvider: 'gemini' });
      expect(buildAntigravityStreamArgs({ addDirs: [] })).not.toContain('--settings');
    });
  });

  describe('buildAntigravityStreamArgs & extractAntigravityModelFlags', () => {
    it('builds stream-json args with deduplicated --add-dir, model, effort, and conversation', () => {
      const args = buildAntigravityStreamArgs({
        addDirs: ['/tmp/a', '/tmp/b', '/tmp/a'],
        modelId: 'Gemini 4 Carbon (Low)',
        reasoningEffort: 'low',
        resumeSessionId: 'conv-123',
        extraFlags: ['--sandbox'],
      });
      expect(args).toEqual([
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--dangerously-skip-permissions',
        '--mode=accept-edits',
        '--disable-slash-commands',
        '--model',
        'Gemini 4 Carbon (Low)',
        '--effort',
        'low',
        '--conversation=conv-123',
        '--add-dir=/tmp/a',
        '--add-dir=/tmp/b',
        '--sandbox',
      ]);
    });

    it('extracts --model, --effort, and skips --conversation from mixed flags', () => {
      expect(
        extractAntigravityModelFlags([
          '--sandbox',
          '--model',
          'gemini-2.5-flash',
          '--effort=low',
          '--conversation=old-id',
          '--custom',
        ]),
      ).toEqual({
        modelId: 'gemini-2.5-flash',
        reasoningEffort: 'low',
        otherFlags: ['--sandbox', '--custom'],
      });
    });
  });
});

describe('AntigravityStreamRuntimeService lifecycle & protocol', () => {
  let recordUsageSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    InProcessLogBuffer.resetInstance();
    recordUsageSpy = jest.spyOn(TokenUsageService.getInstance(), 'recordUsage').mockImplementation(() => {});
  });

  afterEach(() => {
    recordUsageSpy.mockRestore();
    InProcessLogBuffer.resetInstance();
  });

  function makeService(
    spawnImpl: jest.Mock,
    overrides: Partial<ConstructorParameters<typeof AntigravityStreamRuntimeService>[1]> = {},
  ) {
    return new AntigravityStreamRuntimeService('/workspace/crewly', {
      spawnFn: spawnImpl as unknown as typeof import('child_process').spawn,
      resolveApiKey: jest.fn().mockResolvedValue(null),
      hasStoredApiKey: jest.fn().mockReturnValue(false),
      isGeminiProviderConfigured: jest.fn().mockResolvedValue(false),
      ensureSettings: jest.fn().mockResolvedValue('unchanged'),
      crewlyHome: () => '/home/user/.crewly',
      tmpDir: () => '/tmp',
      initTimeoutMs: 2_000,
      turnInactivityTimeoutMs: 2_000,
      turnMaxDurationMs: 5_000,
      ...overrides,
    });
  }

  it('writes its process down and drops it on exit (CREW-2018)', async () => {
    const fake = createFakeChild(7777);
    const processLedger = { record: jest.fn().mockResolvedValue(undefined), forget: jest.fn().mockResolvedValue(undefined) };
    const svc = makeService(jest.fn().mockReturnValue(fake.proc), { processLedger: processLedger as never, initTimeoutMs: 20 });
    const started = svc.initializeStream({ sessionName: 'agy-sam', role: 'developer', projectPath: '/project/app' } as never).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(processLedger.record).toHaveBeenCalledWith(7777, 'agy-sam');

    svc.prepareForServerExit();
    fake.proc.emit('exit', 0, null);
    await started;

    expect(processLedger.forget).toHaveBeenCalledWith(7777);
  });

  /** Real save-for-resume and failed-turn handling around a turn that the server exit cuts off. */
  async function cutOff(session: string, drainSavedIt: boolean): Promise<{ saved: number; queued: number }> {
    const dir = mkdtempSync(join(tmpdir(), 'crew-2018-'));
    const file = join(dir, 'interrupted-turns.json');
    const queueForAgent = jest.fn();
    const fake = createFakeChild(7777);
    const svc = makeService(jest.fn().mockReturnValue(fake.proc));
    const failures = new InProcessTurnFailureService({
      redeliver: jest.fn(),
      report: jest.fn(),
      isRunning: () => svc.isReady(),
      queueForAgent,
    });
    const ready = svc.initializeStream({ sessionName: session, role: 'developer', projectPath: '/project/app' } as never);
    await new Promise((resolve) => setImmediate(resolve));
    fake.emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-cut', init: {} }) + '\n');
    await ready;

    const message = `do the work (${session})`;
    const turn = svc.handleMessage(message).catch((e: Error) => failures.onTurnFailed(session, message, e));
    if (drainSavedIt) {
      saveInterruptedTurns(file, [
        { sessionName: session, runtime: 'in-process', since: Date.now(), messages: [{ text: message, preview: message, deliveredAt: Date.now() }] },
      ] as never);
    }
    svc.prepareForServerExit();
    fake.emitExit(143);
    await turn;
    const saved = loadInterruptedTurns(file).fresh.length;
    rmSync(dir, { recursive: true, force: true });
    return { saved, queued: queueForAgent.mock.calls.length };
  }

  it('keeps a turn the drain saved exactly once when the server exits (CREW-2018)', async () => {
    expect(await cutOff('agy-cut-saved', true)).toEqual({ saved: 1, queued: 0 });
  });

  it('still keeps a turn the drain did not save (CREW-2018)', async () => {
    expect(await cutOff('agy-cut-unsaved', false)).toEqual({ saved: 0, queued: 1 });
  });

  it('prepares OAuth mode without forcing gemini provider, and fails fast if gemini provider lacks a key', async () => {
    const ensureSettings = jest.fn().mockResolvedValue('written');
    const svcOauth = makeService(jest.fn(), {
      resolveApiKey: jest.fn().mockResolvedValue(null),
      isGeminiProviderConfigured: jest.fn().mockResolvedValue(false),
      ensureSettings,
    });
    await svcOauth.prepareLaunch('/project/a', ['/project/extra']);
    expect(ensureSettings).toHaveBeenCalledWith(
      ['/project/a', '/home/user/.crewly', '/tmp', '/project/extra'],
      'preserve',
    );

    const svcMissingKey = makeService(jest.fn(), {
      resolveApiKey: jest.fn().mockResolvedValue(null),
      isGeminiProviderConfigured: jest.fn().mockResolvedValue(true),
    });
    await expect(svcMissingKey.prepareLaunch('/project/a')).rejects.toThrow(RuntimeStartupBlockedError);
  });

  it('initializes on init event, persists conversationId, runs multi-turn FIFO with tool calls & per-turn token deltas', async () => {
    const fake = createFakeChild(7777);
    const spawnMock = jest.fn().mockReturnValue(fake.proc);
    const onConversationId = jest.fn();

    const svc = makeService(spawnMock);
    const initPromise = svc.initializeStream({
      sessionName: 'agy-sam',
      role: 'developer',
      projectPath: '/project/app',
      modelId: 'Gemini 4 Carbon (Low)',
      env: { CREWLY_SESSION_NAME: 'agy-sam', CREWLY_API_TOKEN: 'secret-should-strip' },
      onConversationId,
    });

    // Wait a tick for spawn to be invoked after prepareLaunch
    await new Promise((r) => setImmediate(r));
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [, args, spawnOpts] = spawnMock.mock.calls[0];
    expect(args).toContain('--input-format');
    expect(args).toContain('stream-json');
    expect(spawnOpts.shell).toBe(false);
    expect(spawnOpts.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(spawnOpts.env.CREWLY_API_TOKEN).toBeUndefined();

    // Emit init event
    fake.emitStdout(
      JSON.stringify({
        event: 'init',
        conversation_id: 'conv-abc-123',
        init: { model: 'Gemini 4 Carbon (Low)', cwd: '/project/app' },
      }) + '\n',
    );
    await initPromise;

    expect(svc.isReady()).toBe(true);
    expect(svc.isBusy()).toBe(false);
    expect(svc.childPid).toBe(7777);
    expect(svc.getConversationId()).toBe('conv-abc-123');
    expect(onConversationId).toHaveBeenCalledWith('conv-abc-123');

    // Queue TWO concurrent turns — FIFO serialization
    const turn1Promise = svc.handleMessage('Run echo hi');
    const turn2Promise = svc.handleMessage('What did you run?');
    expect(svc.isBusy()).toBe(true);

    // Emit Turn 1 across split chunks with a tool call
    const toolActive = JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hi' } },
      },
    });
    const toolDone = JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', output: 'hi\n' },
      },
    });
    const textChunk = JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: 'OK1',
        usage: { input_tokens: 1000, output_tokens: 40, cache_read_tokens: 500 },
      },
    });
    const result1 = JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-abc-123',
        status: 'SUCCESS',
        response: 'OK1\n',
        usage: { input_tokens: 1000, output_tokens: 40, cache_read_tokens: 500 },
      },
    });

    // Split right in the middle of a JSON line to test stdout buffering
    const combined1 = `${toolActive}\n${toolDone}\n${textChunk}\n${result1}\n`;
    fake.emitStdout(combined1.slice(0, 45));
    fake.emitStdout(combined1.slice(45));

    const r1 = await turn1Promise;
    expect(r1.text).toBe('OK1');
    expect(r1.toolCalls).toEqual([
      { toolName: 'run_command', args: { CommandLine: 'echo hi' }, result: 'hi\n' },
    ]);
    expect(r1.usage).toEqual({ input: 1000, output: 40, cachedInput: 500 });
    expect(svc.isBusy()).toBe(true); // Turn 2 still pending

    // Emit Turn 2 with CUMULATIVE usage (1300 total in => delta 300 in!)
    fake.emitStdout(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-abc-123',
          status: 'SUCCESS',
          response: 'echo hi',
          usage: { input_tokens: 1300, output_tokens: 55, cache_read_tokens: 1200 },
        },
      }) + '\n',
    );

    const r2 = await turn2Promise;
    expect(r2.text).toBe('echo hi');
    expect(r2.usage).toEqual({ input: 300, output: 15, cachedInput: 700 });
    expect(svc.isBusy()).toBe(false);

    // TokenUsageService recorded exact per-turn deltas with real model name
    expect(recordUsageSpy).toHaveBeenCalledTimes(2);
    expect(recordUsageSpy).toHaveBeenNthCalledWith(
      1,
      'agy-sam',
      'agy-sam',
      1000,
      40,
      'Gemini 4 Carbon (Low)',
      undefined,
      { cachedInput: 500, steps: 1 },
    );
    expect(recordUsageSpy).toHaveBeenNthCalledWith(
      2,
      'agy-sam',
      'agy-sam',
      300,
      15,
      'Gemini 4 Carbon (Low)',
      undefined,
      { cachedInput: 700, steps: 1 },
    );

    svc.shutdown();
    expect(svc.isReady()).toBe(false);
    expect(fake.proc.stdin.writableEnded).toBe(true);
  });

  it('automatically retries without --model/--effort when agy rejects model selection', async () => {
    const first = createFakeChild(1001);
    const second = createFakeChild(1002);
    const spawnMock = jest.fn()
      .mockReturnValueOnce(first.proc)
      .mockReturnValueOnce(second.proc);

    const svc = makeService(spawnMock);
    const initPromise = svc.initializeStream({
      sessionName: 'agy-worker',
      role: 'developer',
      projectPath: '/project/app',
      modelId: 'gemini-2.5-flash',
      reasoningEffort: 'low',
    });

    await new Promise((r) => setImmediate(r));
    expect(spawnMock.mock.calls[0][1]).toContain('--model');
    expect(spawnMock.mock.calls[0][1]).toContain('--effort');

    // First process fails with invalid model selection (e.g. OAuth catalog mismatch)
    first.emitStdout(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'ERROR',
          error: 'invalid model selection (--model "gemini-2.5-flash"): model gemini-2.5-flash is not recognized as a known model',
          finished_reason: 'error',
        },
      }) + '\n',
    );
    first.emitExit(1);

    // Wait for retry spawn
    await new Promise((r) => setImmediate(r));
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[1][1]).not.toContain('--model');
    expect(spawnMock.mock.calls[1][1]).not.toContain('--effort');

    second.emitStdout(
      JSON.stringify({
        event: 'init',
        conversation_id: 'conv-retry-ok',
        init: { model: 'Gemini 4 Carbon (Medium)' },
      }) + '\n',
    );
    await initPromise;

    expect(svc.isReady()).toBe(true);
    expect(svc.childPid).toBe(1002);
    expect(svc.getConversationId()).toBe('conv-retry-ok');
    svc.shutdown();
  });

  it('reports HTTP 429 / quota turn errors to runtime fallback service', async () => {
    const fake = createFakeChild(2001);
    const svc = makeService(jest.fn().mockReturnValue(fake.proc));

    const initPromise = svc.initializeStream({
      sessionName: 'agy-cole',
      role: 'developer',
      projectPath: '/project/app',
    });
    await new Promise((r) => setImmediate(r));
    fake.emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-cole' }) + '\n');
    await initPromise;

    const turnPromise = svc.handleMessage('Fix bug');
    fake.emitStdout(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-cole',
          status: 'ERROR',
          error: 'RESOURCE_EXHAUSTED: 429 quota exceeded',
          finished_reason: 'error',
        },
      }) + '\n',
    );

    await expect(turnPromise).rejects.toThrow('RESOURCE_EXHAUSTED: 429 quota exceeded');
    expect(reportRuntimeOutput).toHaveBeenCalledWith(
      'agy-cole',
      RUNTIME_TYPES.ANTIGRAVITY_CLI,
      expect.stringContaining('429 quota exceeded'),
      'error',
    );
    svc.shutdown();
  });

  it('recycles the subprocess with --conversation when agy exits unexpectedly mid-session', async () => {
    const first = createFakeChild(3001);
    const second = createFakeChild(3002);
    const spawnMock = jest.fn()
      .mockReturnValueOnce(first.proc)
      .mockReturnValueOnce(second.proc);

    const svc = makeService(spawnMock);
    const initPromise = svc.initializeStream({
      sessionName: 'agy-ella',
      role: 'marketing',
      projectPath: '/project/app',
    });
    await new Promise((r) => setImmediate(r));
    first.emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-persist-9' }) + '\n');
    await initPromise;

    const pendingTurn = svc.handleMessage('Draft post');
    const step = { step_type: 'agent_response', state: 'DONE', usage: { input_tokens: 400, output_tokens: 20, cache_read_tokens: 9000 } };
    first.emitStdout(JSON.stringify({ event: 'step_update', step_update: step }) + '\n');
    first.emitExit(137, 'SIGKILL');

    await expect(pendingTurn).rejects.toThrow(/exited/);
    // The step it finished was billed, so it is counted, once.
    expect(recordUsageSpy).toHaveBeenCalledTimes(1);
    expect(recordUsageSpy.mock.calls[0].slice(2, 4)).toEqual([400, 20]);
    expect(recordUsageSpy.mock.calls[0][6]).toEqual({ cachedInput: 9000, steps: 1 });

    // Recycle spawns a replacement with --conversation=conv-persist-9
    await new Promise((r) => setImmediate(r));
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[1][1]).toContain('--conversation=conv-persist-9');

    second.emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-persist-9' }) + '\n');
    await new Promise((r) => setImmediate(r));
    expect(svc.isReady()).toBe(true);
    expect(svc.childPid).toBe(3002);
    svc.shutdown();
  });

  it('does not restart agy when the project has auto-run commands that are not approved', async () => {
    const first = createFakeChild(3101);
    const spawnMock = jest.fn().mockReturnValue(first.proc);
    const check = jest.fn().mockRejectedValue(new Error('Waiting for your approval'));
    const wiring = jest
      .spyOn(autorunWiring, 'getAutorunGate')
      .mockReturnValue({ assertApproved: check } as unknown as ReturnType<typeof autorunWiring.getAutorunGate>);

    const svc = makeService(spawnMock);
    const initPromise = svc.initializeStream({ sessionName: 'agy-ella', role: 'marketing', projectPath: '/project/app' });
    await new Promise((r) => setImmediate(r));
    first.emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-1' }) + '\n');
    await initPromise;

    const pendingTurn = svc.handleMessage('Draft post');
    first.emitExit(137, 'SIGKILL');
    await expect(pendingTurn).rejects.toThrow(/exited/);
    await new Promise((r) => setImmediate(r));

    expect(check).toHaveBeenCalledWith('agy-ella', '/project/app');
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(svc.isReady()).toBe(false);
    svc.shutdown();
    wiring.mockRestore();
  });

  it('uses per-step usage on resumed conversations instead of historical cumulative result.usage', async () => {
    const fake = createFakeChild(4001);
    const svc = makeService(jest.fn().mockReturnValue(fake.proc));

    const initPromise = svc.initializeStream({
      sessionName: 'agy-resumed',
      role: 'developer',
      projectPath: '/project/app',
      resumeSessionId: 'conv-old-99',
    });
    await new Promise((r) => setImmediate(r));
    fake.emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-old-99' }) + '\n');
    await initPromise;

    const turnPromise = svc.handleMessage('Continue');
    fake.emitStdout(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 10,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'Resumed OK',
          usage: { input_tokens: 2300, output_tokens: 25, cache_read_tokens: 7600 },
        },
      }) + '\n' +
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-old-99',
          status: 'SUCCESS',
          response: 'Resumed OK',
          // Cumulative across prior sessions + this turn
          usage: { input_tokens: 18500, output_tokens: 240, cache_read_tokens: 29800 },
        },
      }) + '\n',
    );

    const res = await turnPromise;
    expect(res.text).toBe('Resumed OK');
    expect(res.usage).toEqual({ input: 2300, output: 25, cachedInput: 7600 });
    svc.shutdown();
  });

  it('dispatches strictly one turn at a time on stdin and does not time out queued turns while Turn 1 streams', async () => {
    const fake = createFakeChild(5001);
    const svc = makeService(jest.fn().mockReturnValue(fake.proc), {
      turnInactivityTimeoutMs: 120,
      turnMaxDurationMs: 2_000,
    });

    const initPromise = svc.initializeStream({
      sessionName: 'agy-fifo-timer',
      role: 'developer',
      projectPath: '/project/app',
    });
    await new Promise((r) => setImmediate(r));
    fake.emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-fifo' }) + '\n');
    await initPromise;

    const p1 = svc.handleMessage('Long Turn 1');
    const p2 = svc.handleMessage('Queued Turn 2');

    // Only Turn 1 should be written to stdin while Turn 1 is still active
    expect(fake.stdinChunks.join('')).toContain('Long Turn 1');
    expect(fake.stdinChunks.join('')).not.toContain('Queued Turn 2');

    // Keep Turn 1 alive past 120ms inactivity window via periodic step_update heartbeats;
    // Turn 2 must NOT trip its own inactivity timeout while queued behind Turn 1.
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 60));
      fake.emitStdout(
        JSON.stringify({
          event: 'step_update',
          step_update: { step_index: i + 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '.' },
        }) + '\n',
      );
    }

    fake.emitStdout(
      JSON.stringify({
        event: 'result',
        result: { conversation_id: 'conv-fifo', status: 'SUCCESS', response: 'Done 1' },
      }) + '\n',
    );
    expect((await p1).text).toBe('Done 1');

    // Now Turn 2 is written to stdin
    expect(fake.stdinChunks.join('')).toContain('Queued Turn 2');
    fake.emitStdout(
      JSON.stringify({
        event: 'result',
        result: { conversation_id: 'conv-fifo', status: 'SUCCESS', response: 'Done 2' },
      }) + '\n',
    );
    expect((await p2).text).toBe('Done 2');
    svc.shutdown();
  });

  it('calls onRecycled after an unexpected exit recycles the subprocess, and reportRuntimeWorking on SUCCESS', async () => {
    const first = createFakeChild(5001);
    const second = createFakeChild(5002);
    let spawns = 0;
    const spawnMock = jest.fn(() => (++spawns === 1 ? first.proc : second.proc));
    const onRecycled = jest.fn();

    const svc = makeService(spawnMock);
    const initPromise = svc.initializeStream({
      sessionName: 'agy-sam',
      role: 'team-leader',
      projectPath: '/project',
      onRecycled,
    });
    await new Promise((r) => setImmediate(r));
    first.emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-rec-1' }) + '\n');
    await initPromise;

    // Simulate an unexpected code=3 crash during a turn; recycle spawns `second`
    const failedTurn = svc.handleMessage('Check support messages');
    first.emitExit(3, null);
    await expect(failedTurn).rejects.toThrow(/code=3/);

    await new Promise((r) => setImmediate(r));
    second.emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-rec-1' }) + '\n');
    await new Promise((r) => setTimeout(r, 20));

    expect(onRecycled).toHaveBeenCalledWith('agy-sam');
    expect(svc.isReady()).toBe(true);

    // Next turn succeeds and reports live working evidence for runtime fallback
    const okTurn = svc.handleMessage('Retry check');
    second.emitStdout(
      JSON.stringify({
        event: 'result',
        result: { conversation_id: 'conv-rec-1', status: 'SUCCESS', response: 'All good.' },
      }) + '\n',
    );
    expect((await okTurn).text).toBe('All good.');
    expect(reportRuntimeWorking).toHaveBeenCalledWith('agy-sam');
    svc.shutdown();
  });

  it('abandons a conversation after two inactivity stalls and spawns a fresh one (CREW-1983)', async () => {
    const fakes = [createFakeChild(6001), createFakeChild(6002), createFakeChild(6003), createFakeChild(6004), createFakeChild(6005)];
    let spawns = 0;
    const spawnMock = jest.fn(() => fakes[spawns++].proc);
    const onRecycled = jest.fn();
    const onConversationDropped = jest.fn();
    const loadFreshKickoff = jest.fn(async () => 'KICKOFF role prompt');
    const svc = makeService(spawnMock, { turnInactivityTimeoutMs: 30 });
    const initPromise = svc.initializeStream({
      sessionName: 'agy-wren',
      role: 'developer',
      projectPath: '/project',
      resumeSessionId: 'conv-wedged',
      onRecycled,
      onConversationDropped,
      loadFreshKickoff,
    });
    await new Promise((r) => setImmediate(r));
    fakes[0].emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-wedged' }) + '\n');
    await initPromise;

    await expect(svc.handleMessage('verify')).rejects.toThrow(/no activity/);
    await new Promise((r) => setImmediate(r));
    expect(spawnMock.mock.calls[1]).toEqual(expect.arrayContaining([expect.arrayContaining(['--conversation=conv-wedged'])]));
    fakes[1].emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-wedged' }) + '\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(onConversationDropped).not.toHaveBeenCalled();
    expect(onRecycled).toHaveBeenLastCalledWith('agy-wren');
    expect(loadFreshKickoff).not.toHaveBeenCalled();

    // Second stall, this time after some progress: still counts. The turn in
    // flight and the one queued behind it wait for the fresh conversation.
    const outcomes: string[] = [];
    const inFlight = svc.handleMessage('MSG-A').then((r) => outcomes.push(r.text));
    const waiting = svc.handleMessage('MSG-B').then((r) => outcomes.push(r.text));
    fakes[1].emitStdout(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE' } }) + '\n');
    await new Promise((r) => setTimeout(r, 40));

    expect(onConversationDropped).toHaveBeenCalledWith('conv-wedged', { repeat: 1 });
    const args = (spawnMock.mock.calls[2] as unknown as [string, string[]])[1];
    expect(args.some((a) => a.startsWith('--conversation'))).toBe(false);
    expect(outcomes).toEqual([]);
    onRecycled.mockClear();
    fakes[2].emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-new' }) + '\n');
    await new Promise((r) => setImmediate(r));

    const sent = (): string => fakes[2].stdinChunks.join('');
    const count = (text: string): number => sent().split(text).length - 1;
    const answer = async (response: string): Promise<void> => {
      fakes[2].emitStdout(
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-new', status: 'SUCCESS', response } }) + '\n',
      );
      await new Promise((r) => setImmediate(r));
    };
    // The kickoff is written first, before the queue flush that onRecycled starts
    expect([count('KICKOFF'), count('MSG-A'), count('MSG-B')]).toEqual([1, 0, 0]);
    expect(onRecycled).toHaveBeenCalledTimes(1);
    await answer('primed');
    expect([count('MSG-A'), count('MSG-B')]).toEqual([1, 0]);
    await answer('did A');
    await answer('did B');
    await Promise.all([inFlight, waiting]);
    expect(outcomes).toEqual(['did A', 'did B']);
    expect([count('KICKOFF'), count('MSG-A'), count('MSG-B')]).toEqual([1, 1, 1]);
    expect(spawns).toBe(3);
    svc.shutdown();
  });

  it('fails carried messages once, in order, when the fresh conversation stalls on them too', async () => {
    const fakes = [createFakeChild(6101), createFakeChild(6102), createFakeChild(6103), createFakeChild(6104), createFakeChild(6105), createFakeChild(6106)];
    let spawns = 0;
    const spawnMock = jest.fn(() => fakes[spawns++].proc);
    const onConversationDropped = jest.fn();
    const svc = makeService(spawnMock, { turnInactivityTimeoutMs: 30 });
    const init = (fake: number, id: string): void =>
      fakes[fake].emitStdout(JSON.stringify({ event: 'init', conversation_id: id }) + '\n');
    const initPromise = svc.initializeStream({ sessionName: 'agy-wren', role: 'developer', projectPath: '/project', onConversationDropped });
    await new Promise((r) => setImmediate(r));
    init(0, 'conv-wedged');
    await initPromise;

    await expect(svc.handleMessage('one')).rejects.toThrow(/no activity/);
    await new Promise((r) => setImmediate(r));
    init(1, 'conv-wedged');
    await new Promise((r) => setTimeout(r, 10));

    const failed: string[] = [];
    const a = svc.handleMessage('MSG-A').catch(() => failed.push('A'));
    const b = svc.handleMessage('MSG-B').catch(() => failed.push('B'));
    await new Promise((r) => setTimeout(r, 40));
    init(2, 'conv-new');
    await Promise.all([a, b]);
    expect(failed).toEqual(['A', 'B']);

    // Nothing is sent again, and the second abandoned conversation is a repeat
    while (spawns < 4) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setImmediate(r));
    init(3, 'conv-new');
    await new Promise((r) => setTimeout(r, 10));
    expect(fakes[3].stdinChunks).toEqual([]);
    // A new message that stalls here is the second stall in a row, so conv-new
    // is dropped too and the message moves on once
    const three = svc.handleMessage('three');
    while (spawns < 5) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setImmediate(r));
    expect(onConversationDropped).toHaveBeenLastCalledWith('conv-new', { repeat: 2 });
    init(4, 'conv-third');
    await new Promise((r) => setImmediate(r));
    fakes[4].emitStdout(
      JSON.stringify({ event: 'result', result: { conversation_id: 'conv-third', status: 'SUCCESS', response: 'did three' } }) + '\n',
    );
    await expect(three).resolves.toMatchObject({ text: 'did three' });
    svc.shutdown();
  });

  it('fails the carried messages when the replacement process cannot start', async () => {
    const fakes = [createFakeChild(6201), createFakeChild(6202)];
    let spawns = 0;
    const spawnMock = jest.fn(() => {
      if (spawns >= fakes.length) throw new Error('spawn boom');
      return fakes[spawns++].proc;
    });
    const svc = makeService(spawnMock, { turnInactivityTimeoutMs: 30 });
    const initPromise = svc.initializeStream({ sessionName: 'agy-wren', role: 'developer', projectPath: '/project' });
    await new Promise((r) => setImmediate(r));
    fakes[0].emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-wedged' }) + '\n');
    await initPromise;
    await expect(svc.handleMessage('one')).rejects.toThrow(/no activity/);
    await new Promise((r) => setImmediate(r));
    fakes[1].emitStdout(JSON.stringify({ event: 'init', conversation_id: 'conv-wedged' }) + '\n');
    await new Promise((r) => setTimeout(r, 10));

    await expect(svc.handleMessage('two')).rejects.toThrow(/recycle failed/);
    expect(svc.isBusy()).toBe(false);
    svc.shutdown();
  });

  it('resets the stall count when a turn completes', async () => {
    const fakes = [createFakeChild(6101), createFakeChild(6102), createFakeChild(6103)];
    let spawns = 0;
    const spawnMock = jest.fn(() => fakes[spawns++].proc);
    const onConversationDropped = jest.fn();
    const svc = makeService(spawnMock, { turnInactivityTimeoutMs: 30 });
    const initPromise = svc.initializeStream({
      sessionName: 'agy-wren',
      role: 'developer',
      projectPath: '/project',
      onConversationDropped,
    });
    const init = JSON.stringify({ event: 'init', conversation_id: 'conv-ok' }) + '\n';
    await new Promise((r) => setImmediate(r));
    fakes[0].emitStdout(init);
    await initPromise;

    await expect(svc.handleMessage('one')).rejects.toThrow(/no activity/);
    await new Promise((r) => setImmediate(r));
    fakes[1].emitStdout(init);
    await new Promise((r) => setTimeout(r, 10));
    const ok = svc.handleMessage('two');
    fakes[1].emitStdout(
      JSON.stringify({ event: 'result', result: { conversation_id: 'conv-ok', status: 'SUCCESS', response: 'ok' } }) + '\n',
    );
    await ok;
    await expect(svc.handleMessage('three')).rejects.toThrow(/no activity/);
    expect(onConversationDropped).not.toHaveBeenCalled();
    svc.shutdown();
  });
});
