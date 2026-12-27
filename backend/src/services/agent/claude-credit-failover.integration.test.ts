/**
 * CREW-2021: a Claude Code account that runs out of credit, end to end through
 * the real stream-json runtime, turn-failure service and runtime fallback
 * service. Only the CLI process and the service's outside effects are fakes.
 */
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import { ClaudeStreamRuntimeService } from './claude-stream-runtime.service.js';
import { InProcessLogBuffer } from './crewly-agent/in-process-log-buffer.js';
import { InProcessTurnFailureService } from './in-process-turn-failure.service.js';
import { resolveLaunchRuntime, runtimeFallbackBeforeDelivery, setRuntimeFallbackHooks } from '../runtime-fallback/effective-runtime.js';
import { RuntimeFallbackService, type RuntimeFallbackDeps } from '../runtime-fallback/runtime-fallback.service.js';
import { MemoryRuntimeFallbackStore } from '../runtime-fallback/runtime-fallback.store.js';

jest.mock('./agent-heartbeat.service.js', () => ({
	updateAgentHeartbeat: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('./pty-activity-tracker.service.js', () => ({
	PtyActivityTrackerService: { getInstance: () => ({ recordApiActivity: jest.fn() }) },
}));

/** The notice as the current CLI prints it. */
const NOTICE = 'Credit balance is too low · Add funds: clau.de/add-funds';
const EMPTY = 'claude-code@empty';
const SECOND = 'claude-code@second';
const OWNER_MESSAGE = '[SLACK:D1] ship the fix';

const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A stream runtime for one session whose fake CLI the test drives. */
async function startRuntime(sessionName: string): Promise<{ rt: ClaudeStreamRuntimeService; emit: (e: Record<string, unknown>) => void }> {
	const stdout = new PassThrough();
	const spawnFn = (() =>
		Object.assign(new EventEmitter(), {
			pid: 4242,
			killed: false,
			exitCode: null,
			stdin: new PassThrough().resume(),
			stdout,
			stderr: new PassThrough(),
			kill: () => true,
		}) as unknown as ChildProcessWithoutNullStreams) as unknown as typeof spawn;
	const rt = new ClaudeStreamRuntimeService('/install', {
		spawnFn,
		startupSettleMs: 10,
		turnInactivityTimeoutMs: 2_000,
		turnMaxDurationMs: 5_000,
		logBuffer: InProcessLogBuffer.getInstance(),
		newId: () => `${sessionName}-conv`,
		assertAutorunApproved: jest.fn().mockResolvedValue(undefined),
	});
	await rt.initializeStream({ sessionName, role: 'developer', projectPath: '/proj', presetSessionId: `${sessionName}-conv` });
	return { rt, emit: (event) => void stdout.write(`${JSON.stringify(event)}\n`) };
}

/** The real fallback service, installed as the runtime hooks. */
function makeFallback(): { service: RuntimeFallbackService; store: MemoryRuntimeFallbackStore; relaunched: string[] } {
	const relaunched: string[] = [];
	const store = new MemoryRuntimeFallbackStore({ settings: { chain: [EMPTY, SECOND, 'claude-code'] } });
	const deps: RuntimeFallbackDeps = {
		store,
		getAgent: async (s) => ({ sessionName: s, name: s, primary: 'claude-code', memberId: s, teamId: 't1', isOrchestrator: false }),
		countAgentsOnRuntime: async () => 3,
		isLive: () => true,
		isBusy: async () => false,
		getAvailability: async () => [EMPTY, SECOND, 'claude-code'].map((runtime) => ({ runtime, label: runtime, selectable: true })),
		probe: async () => 'limited',
		writeHandover: async () => '/tmp/handover.md',
		getActiveWorkItem: async () => null,
		conversation: { get: () => undefined, set: () => undefined, clear: () => undefined },
		relaunch: async (a) => (relaunched.push(a.sessionName), true),
		redeliver: async () => undefined,
		flushQueued: async () => undefined,
		machineName: () => 'test-machine',
		notifier: () => ({ sendToOwner: async () => true }),
		now: () => Date.now(),
		sleep: async () => undefined,
		timeZone: 'UTC',
	};
	const service = new RuntimeFallbackService(deps);
	setRuntimeFallbackHooks(service);
	return { service, store, relaunched };
}

/** Launch an agent the way the registration service asks which login to use. */
const launch = (sessionName: string) => resolveLaunchRuntime({ sessionName, configured: 'claude-code', isOrchestrator: false });

describe('a Claude Code account out of credit (CREW-2021)', () => {
	afterEach(() => setRuntimeFallbackHooks(null));

	it('parks the owner message without a retry, moves every agent off the account and re-delivers', async () => {
		const fallback = makeFallback();
		expect(await launch('dev-1')).toMatchObject({ claudeAccount: 'empty' });
		expect(await launch('dev-2')).toMatchObject({ claudeAccount: 'empty' });

		const parked: string[] = [];
		const redelivered: string[] = [];
		const setTimer = jest.fn();
		const notes = jest.fn(async (_s: string, _d: string, _o: { needsCredit: boolean }) => (parked.push(OWNER_MESSAGE), 1));
		const turnFailure = new InProcessTurnFailureService({
			redeliver: async () => ({ success: true }),
			noteOwnerMessages: notes,
			resumeOwnerMessages: async () => (redelivered.push(...parked.splice(0)), redelivered.length),
			report: jest.fn(),
			setTimer,
		});

		const first = await startRuntime('dev-1');
		const turn = first.rt.handleMessage(OWNER_MESSAGE);
		await tick();
		first.emit({ type: 'system', subtype: 'init', session_id: 'dev-1-conv', model: 'claude-opus-5-5' });
		first.emit({ type: 'result', subtype: 'success', is_error: true, result: NOTICE, api_error_status: 400, session_id: 'dev-1-conv' });
		const error = await turn.then(
			() => null,
			(err: unknown) => err,
		);
		expect(error).toMatchObject({ message: NOTICE, usageLimitKind: 'billing' });
		turnFailure.onTurnFailed('dev-1', OWNER_MESSAGE, error);
		await tick(50);
		first.rt.shutdown();

		expect(setTimer).not.toHaveBeenCalled();
		expect(notes).toHaveBeenCalledWith('dev-1', 'the model account is out of credit', { needsCredit: true });
		expect(parked).toEqual([OWNER_MESSAGE]);
		expect(fallback.store.load().exhausted[EMPTY]).toMatchObject({ kind: 'billing', ruleId: 'claude.cli_credit_balance' });
		expect(fallback.service.accountFor('dev-1')).toBe('second');
		expect(fallback.relaunched).toEqual(['dev-1']);

		// An agent not yet started does not get the empty account.
		expect(await launch('dev-3')).toMatchObject({ claudeAccount: 'second' });
		// An agent already on it that has not failed moves before its next message.
		expect(fallback.service.accountFor('dev-2')).toBe('empty');
		expect(runtimeFallbackBeforeDelivery('dev-2', 'claude-code')).toBe('queue');
		await tick(50);
		expect(fallback.service.accountFor('dev-2')).toBe('second');
		expect(fallback.relaunched).toEqual(['dev-1', 'dev-2']);

		// The agent works on the next account: the parked message is delivered again.
		const next = await startRuntime('dev-1');
		const retry = next.rt.handleMessage('kickoff');
		await tick();
		next.emit({ type: 'system', subtype: 'init', session_id: 'dev-1-conv', model: 'claude-opus-5-5' });
		next.emit({ type: 'result', subtype: 'success', is_error: false, result: 'ready', session_id: 'dev-1-conv' });
		await retry;
		turnFailure.onTurnSucceeded('dev-1');
		await tick();
		next.rt.shutdown();
		expect(redelivered).toEqual([OWNER_MESSAGE]);
		expect(parked).toEqual([]);
	});
});
