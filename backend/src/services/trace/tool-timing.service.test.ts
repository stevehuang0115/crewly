/**
 * Tests for tool timing: one `tool.call` per finished tool call, names and
 * numbers only.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TraceStore, setTraceStoreForTesting } from './trace-store.js';
import { setTraceContextForTesting } from './trace-context.service.js';
import { startGoalTrace } from './trace-recorder.js';
import { ToolTimingService, skillNameOf } from './tool-timing.service.js';
import { TOOL_TIMING_CONSTANTS as T, TRACE_CONSTANTS } from '../../constants.js';

const SKILLS = '/Users/x/.nvm/versions/node/v26/lib/node_modules/crewly/config/skills/agent';
const SECRET = 'sk-PLACEHOLDER-secret-value';

describe('skillNameOf', () => {
	it('finds the skill by name in the forms agents use, and nothing else', () => {
		expect(skillNameOf(`bash ${SKILLS}/core/send-message/execute.sh '{"to":"x"}'`)).toBe('send-message');
		expect(skillNameOf('bash $AGENT_SKILLS_PATH/core/report-status/execute.sh --status done')).toBe('report-status');
		expect(skillNameOf('bash ${AGENT_SKILLS_PATH}/core/recall/execute.sh')).toBe('recall');
		expect(skillNameOf(`bash ${SKILLS}/remote-browser/execute.sh '{}'`)).toBe('remote-browser');
		expect(skillNameOf('npm test')).toBeUndefined();
		expect(skillNameOf('bash ./scripts/execute.sh')).toBeUndefined();
		expect(skillNameOf(undefined)).toBeUndefined();
		expect(skillNameOf(`bash ${SKILLS}/core/Bad Name/execute.sh`)).toBeUndefined();
	});
});

describe('ToolTimingService', () => {
	let dir: string;
	let store: TraceStore;
	let svc: ToolTimingService;
	let traceId: string;

	const events = async () => (await store.read(traceId, 0, 3000))!.events.filter((e) => e.type === 'tool.call');
	const call = (id: string, tool: string, command: string | undefined, from: number, ms: number, failed = false, session = 'quinn') => {
		svc.onStart({ session, toolUseId: id, toolName: tool, ...(command ? { command } : {}), at: from });
		return svc.onEnd(session, id, failed, from + ms);
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-timing-'));
		store = new TraceStore({ dir, indexFlushDelayMs: 5 });
		setTraceStoreForTesting(store);
		setTraceContextForTesting(null);
		ToolTimingService.resetInstance();
		svc = ToolTimingService.getInstance();
		traceId = startGoalTrace({ kind: 'goal', summary: 'g', session: 'quinn' })!;
	});

	afterEach(async () => {
		await store.idle();
		setTraceStoreForTesting(null);
		setTraceContextForTesting(null);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('records tool, skill name, duration and outcome for each finished call', async () => {
		expect(call('t1', 'Bash', `bash ${SKILLS}/core/send-message/execute.sh '{"to":"sam"}'`, 1000, 1500)).toBe(true);
		expect(call('t2', 'WebSearch', undefined, 5000, 4200)).toBe(true);
		expect(call('t3', 'Bash', 'npm test', 9000, 30_000, true)).toBe(true);
		const evs = await events();
		expect(evs.map((e) => e.data)).toEqual([
			{ tool: 'Bash', skill: 'send-message', ms: 1500, failed: false, retry: false },
			{ tool: 'WebSearch', ms: 4200, failed: false, retry: false },
			{ tool: 'Bash', ms: 30_000, failed: true, retry: false },
		]);
		expect(evs.every((e) => e.outcome === 'info' && e.refs.session === 'quinn')).toBe(true);
	});

	it('NEGATIVE CONTROL: no command text, argument, URL, path or output reaches the trace', async () => {
		const command = `curl -H "Authorization: Bearer ${SECRET}" https://example.com/x?token=${SECRET} && bash ${SKILLS}/core/recall/execute.sh '{"context":"${SECRET}"}' > /Users/x/private/${SECRET}.txt`;
		call('t1', 'Bash', command, 0, 800);
		call('t2', 'Bash', command, 1000, 800, true);
		await store.idle();
		const raw = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
		expect(raw).toContain('"tool":"Bash"');
		expect(raw).toContain('"skill":"recall"');
		for (const leak of [SECRET, 'curl', 'example.com', 'Authorization', '/Users/x/private', 'token=']) expect(raw).not.toContain(leak);
		// positive control: the detector sees a leak when one is written
		expect(`x ${SECRET}`).toContain(SECRET);
	});

	it('a retry is the same call repeated after it failed, within the window; a different call, a success, or a late repeat is not', async () => {
		call('a1', 'Bash', 'git push origin x', 0, 100, true);
		call('a2', 'Bash', 'git push origin x', 1000, 100, false); // retry of the failed call
		call('a3', 'Bash', 'git push origin x', 2000, 100, false); // the success cleared it
		call('b1', 'Bash', 'git pull', 3000, 100, true);
		call('b2', 'Bash', 'git status', 4000, 100, false); // different command
		call('c1', 'Bash', 'make', 10_000, 100, true);
		call('c2', 'Bash', 'make', 10_000 + T.RETRY_WINDOW_MS + 5000, 100, false); // too late
		expect((await events()).map((e) => e.data?.retry)).toEqual([false, true, false, false, false, false, false]);
	});

	it('records nothing for an unknown tool-use id, a session on no trace, or a call that never started', () => {
		expect(svc.onEnd('quinn', 'nope', false, 1)).toBe(false);
		svc.onStart({ session: 'ghost', toolUseId: 'g1', toolName: 'Read', at: 0 });
		expect(svc.onEnd('ghost', 'g1', false, 10)).toBe(false);
		expect(svc.onEnd('quinn', 'g1', false, 10)).toBe(false);
	});

	it('a call that never reported back is dropped after the TTL and a negative duration is zero', async () => {
		svc.onStart({ session: 'quinn', toolUseId: 'old', toolName: 'Read', at: 0 });
		svc.onStart({ session: 'quinn', toolUseId: 'new', toolName: 'Read', at: T.PENDING_TTL_MS + 10 });
		expect(svc.onEnd('quinn', 'old', false, T.PENDING_TTL_MS + 20)).toBe(false);
		svc.onStart({ session: 'quinn', toolUseId: 'neg', toolName: 'Read', at: 5000 });
		svc.onEnd('quinn', 'neg', false, 4000);
		expect((await events()).map((e) => e.data?.ms)).toEqual([0]);
	});

	it('a trace keeps at most MAX_TOOL_CALLS_PER_TRACE tool calls so they cannot use up the run budget', async () => {
		let recorded = 0;
		for (let i = 0; i < TRACE_CONSTANTS.MAX_TOOL_CALLS_PER_TRACE + 5; i++) if (call(`c${i}`, 'Read', undefined, i, 1)) recorded += 1;
		expect(recorded).toBe(TRACE_CONSTANTS.MAX_TOOL_CALLS_PER_TRACE);
	});
});
