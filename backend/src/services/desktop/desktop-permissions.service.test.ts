/**
 * Tests for the computer-control setup service. Nothing here touches the real
 * screen, System Settings or the pointer: every command is a stub.
 */

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DESKTOP_PERMISSION_CONSTANTS } from '../../constants';
import { DesktopPermissionsService, appNameOf, isDesktopPermission, type DesktopPermissionsDeps, type ExecResult } from './desktop-permissions.service';

const silent = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never;

/** A process tree: pid → [parent pid, program path]. */
type Tree = Record<number, [number, string]>;

const TERMINAL_TREE: Tree = {
	500: [400, 'node'],
	400: [300, '/bin/bash'],
	300: [200, '-zsh'],
	200: [1, '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'],
};

interface Harness {
	svc: DesktopPermissionsService;
	exec: jest.Mock<Promise<ExecResult>, [string, string[], number?]>;
	runSkill: jest.Mock;
	notifyOwner: jest.Mock;
	tellAgent: jest.Mock;
	timers: Array<() => void>;
	home: string;
	clock: { now: number };
	perms: { accessibility: boolean; screenRecording: boolean };
	pointer: { x: number; y: number };
}

async function harness(over: Partial<DesktopPermissionsDeps> & { tree?: Tree; movesPointer?: boolean } = {}): Promise<Harness> {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), 'desk-perm-'));
	const tree = over.tree ?? TERMINAL_TREE;
	const perms = { accessibility: false, screenRecording: false };
	const pointer = { x: 600, y: 400 };
	const clock = { now: 1_000_000 };
	const timers: Array<() => void> = [];
	const exec = jest.fn(async (file: string, args: string[]): Promise<ExecResult> => {
		if (file === 'ps') {
			const row = tree[Number(args[args.length - 1])];
			return row ? { code: 0, stdout: `  ${row[0]} ${row[1]}\n` } : { code: 1, stdout: '' };
		}
		if (file === 'osascript' && args[args.length - 1]!.includes('CGEventGetLocation')) return { code: 0, stdout: `${pointer.x},${pointer.y}\n` };
		return { code: 0, stdout: 'no\n' };
	});
	const runSkill = jest.fn(async (input: Record<string, unknown>) => {
		switch (input['action']) {
			case 'check-permissions':
				return { status: 200, body: { success: true, ...perms } };
			case 'screenshot':
				return perms.screenRecording
					? { status: 200, body: { action: 'screenshot', path: path.join(home, 'shot.png'), width: 1512, height: 982 } }
					: { status: 503, body: { success: false, reason: 'permission_required', message: 'Screen Recording is not granted to Terminal.' } };
			case 'snapshot':
				return perms.accessibility
					? { status: 200, body: { success: true, app: 'Finder', elements: new Array(42).fill({}) } }
					: { status: 503, body: { success: false, reason: 'permission_required', message: 'Accessibility is not granted to Terminal.' } };
			case 'move':
				if (!perms.accessibility) return { status: 503, body: { success: false, reason: 'permission_required', message: 'Accessibility is not granted to Terminal.' } };
				if (over.movesPointer !== false) {
					pointer.x = Number(input['x']);
					pointer.y = Number(input['y']);
				}
				return { status: 200, body: { action: 'move', status: 'ok' } };
			default:
				return { status: 409, body: { success: false, reason: 'unknown_action' } };
		}
	});
	const notifyOwner = jest.fn(async () => true);
	const tellAgent = jest.fn(async () => undefined);
	const svc = new DesktopPermissionsService({
		runSkill,
		exec,
		platform: 'darwin',
		pid: 500,
		crewlyHome: home,
		notifyOwner,
		tellAgent,
		agentNameOf: async (s) => (s === 'lyra-1' ? 'Lyra' : undefined),
		setupUrl: () => 'http://localhost:8787/settings?tab=computer',
		now: () => clock.now,
		setTimer: (fn) => timers.push(fn),
		logger: silent,
		...over,
	});
	return { svc, exec, runSkill, notifyOwner, tellAgent, timers, home, clock, perms, pointer };
}

describe('appNameOf', () => {
	it('names the app a program is inside, as System Settings lists it', () => {
		expect(appNameOf('/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal')).toBe('Terminal');
		expect(appNameOf('/Applications/iTerm.app/Contents/MacOS/iTerm2')).toBe('iTerm');
		expect(appNameOf('/Applications/Visual Studio Code.app/Contents/MacOS/Electron')).toBe('Visual Studio Code');
	});

	it('is null for a program that is not in an app', () => {
		expect(appNameOf('node')).toBeNull();
		expect(appNameOf('/bin/bash')).toBeNull();
	});
});

describe('isDesktopPermission', () => {
	it('knows the two switches and nothing else', () => {
		expect(isDesktopPermission('accessibility')).toBe(true);
		expect(isDesktopPermission('screen-recording')).toBe(true);
		expect(isDesktopPermission('camera')).toBe(false);
		expect(isDesktopPermission(undefined)).toBe(false);
	});
});

describe('which app to switch on', () => {
	it('is the nearest parent that is an app, not the direct parent', async () => {
		const h = await harness();
		expect(await h.svc.grantTarget()).toEqual({ name: 'Terminal', source: 'ancestor' });
	});

	it('is remembered for a backend that no longer has an app above it', async () => {
		const h = await harness();
		await h.svc.grantTarget();
		const detached = new DesktopPermissionsService({ runSkill: h.runSkill, exec: h.exec, platform: 'darwin', pid: 900, crewlyHome: h.home, logger: silent });
		expect(await detached.grantTarget()).toEqual({ name: 'Terminal', source: 'remembered' });
	});

	it('is unknown, not a guess, when it was never found', async () => {
		const h = await harness({ tree: { 500: [1, 'node'] } });
		expect(await h.svc.grantTarget()).toEqual({ name: null, source: 'unknown' });
	});
});

describe('status', () => {
	it('reports both switches and the app', async () => {
		const h = await harness();
		h.perms.accessibility = true;
		expect(await h.svc.status()).toMatchObject({ supported: true, accessibility: true, screenRecording: false, grantTo: { name: 'Terminal' }, blocked: [] });
	});

	it('says macOS only on another platform, and runs nothing', async () => {
		const h = await harness({ platform: 'win32' });
		expect(await h.svc.status()).toMatchObject({ supported: false, platform: 'win32' });
		expect(h.runSkill).not.toHaveBeenCalled();
		expect(await h.svc.openSettings('accessibility')).toEqual({ opened: false, requested: false });
		expect(h.exec).not.toHaveBeenCalled();
	});
});

describe('opening System Settings', () => {
	it.each([
		['accessibility', 'Privacy_Accessibility', 'AXIsProcessTrustedWithOptions'],
		['screen-recording', 'Privacy_ScreenCapture', 'CGRequestScreenCaptureAccess'],
	] as const)('%s: asks macOS to list the app, then opens its page', async (permission, pane, call) => {
		const h = await harness();
		expect(await h.svc.openSettings(permission)).toEqual({ opened: true, requested: true });
		const calls = h.exec.mock.calls.map(([file, args]) => `${file} ${args.join(' ')}`);
		expect(calls.some((c) => c.startsWith('osascript') && c.includes(call))).toBe(true);
		expect(calls).toContain(`open x-apple.systempreferences:com.apple.preference.security?${pane}`);
	});

	it('still opens the page when macOS could not be asked', async () => {
		const h = await harness();
		h.exec.mockImplementation(async (file) => ({ code: file === 'osascript' ? 1 : 0, stdout: '' }));
		expect(await h.svc.openSettings('accessibility')).toEqual({ opened: true, requested: false });
	});
});

describe('the test', () => {
	it('passes with both switches on, and puts the pointer back', async () => {
		const h = await harness();
		h.perms.accessibility = true;
		h.perms.screenRecording = true;
		const result = await h.svc.runTest();
		expect(result.ok).toBe(true);
		expect(result.checks.map((c) => c.detail)).toEqual(['Took a screenshot (1512 × 982)', 'Read 42 controls in Finder', 'Moved the pointer and put it back']);
		expect(h.pointer).toEqual({ x: 600, y: 400 });
		const actions = h.runSkill.mock.calls.map(([input]) => input.action);
		expect(actions).toEqual(['screenshot', 'snapshot', 'move', 'move']);
	});

	it('clicks and types nothing', async () => {
		const h = await harness();
		h.perms.accessibility = true;
		h.perms.screenRecording = true;
		await h.svc.runTest();
		for (const [input] of h.runSkill.mock.calls) expect(['screenshot', 'snapshot', 'move']).toContain(input.action);
	});

	it("passes on the skill's own reason when a switch is off", async () => {
		const h = await harness();
		h.perms.accessibility = true;
		const result = await h.svc.runTest();
		expect(result.ok).toBe(false);
		expect(result.checks[0]).toMatchObject({ id: 'screenshot', ok: false, reason: 'permission_required', detail: 'Screen Recording is not granted to Terminal.' });
		expect(result.checks[1]!.ok).toBe(true);
	});

	it('fails the pointer check when the move was accepted but nothing moved', async () => {
		const h = await harness({ movesPointer: false });
		h.perms.accessibility = true;
		h.perms.screenRecording = true;
		const result = await h.svc.runTest();
		expect(result.checks[2]).toMatchObject({ id: 'pointer', ok: false });
		expect(result.ok).toBe(false);
	});

	it('nudges away from the left edge of the screen', async () => {
		const h = await harness();
		h.perms.accessibility = true;
		h.perms.screenRecording = true;
		h.pointer.x = 3;
		await h.svc.runTest();
		const firstMove = h.runSkill.mock.calls.find(([input]) => input.action === 'move')![0];
		expect(firstMove.x).toBe(3 + DESKTOP_PERMISSION_CONSTANTS.POINTER_NUDGE_PX);
	});
});

describe('an agent refused for a missing switch', () => {
	it('tells the owner once, with the app, the task and the page', async () => {
		const h = await harness();
		expect(await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'screen-recording', task: 'Move the invoices' })).toEqual({ ownerTold: true });
		expect(h.notifyOwner).toHaveBeenCalledTimes(1);
		const notice = h.notifyOwner.mock.calls[0]![0];
		expect(notice.title).toBe("Lyra can't see the screen on this Mac");
		expect(notice.message).toContain('Screen & System Audio Recording is off for Terminal.');
		expect(notice.message).toContain('Task: "Move the invoices".');
		expect(notice.message).toContain('http://localhost:8787/settings?tab=computer');

		await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'screen-recording' });
		await h.svc.reportBlocked({ agentSession: 'wren-1', permission: 'screen-recording' });
		expect(h.notifyOwner).toHaveBeenCalledTimes(1);
	});

	it('tells the owner again after the quiet time, and separately for the other switch', async () => {
		const h = await harness();
		await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'screen-recording' });
		await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'accessibility' });
		expect(h.notifyOwner).toHaveBeenCalledTimes(2);
		h.clock.now += DESKTOP_PERMISSION_CONSTANTS.NOTICE_EVERY_MS + 1;
		await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'screen-recording' });
		expect(h.notifyOwner).toHaveBeenCalledTimes(3);
	});

	it('says the owner was not told when Slack is off', async () => {
		const h = await harness();
		h.notifyOwner.mockResolvedValue(false);
		expect(await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'accessibility' })).toEqual({ ownerTold: false });
	});

	it('shows on the page, and the agent is told to retry once the switch is on', async () => {
		const h = await harness();
		await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'screen-recording', task: 'Move the invoices' });
		expect((await h.svc.status()).blocked).toEqual([expect.objectContaining({ agentSession: 'lyra-1', agentName: 'Lyra', permission: 'screen-recording', task: 'Move the invoices' })]);
		expect(h.tellAgent).not.toHaveBeenCalled();

		h.perms.screenRecording = true;
		expect((await h.svc.status()).blocked).toEqual([]);
		expect(h.tellAgent).toHaveBeenCalledTimes(1);
		expect(h.tellAgent).toHaveBeenCalledWith('lyra-1', '[DESKTOP] Screen & System Audio Recording is on now. Run the same computer-use call again.');

		await h.svc.status();
		expect(h.tellAgent).toHaveBeenCalledTimes(1);
	});

	it('releases only the agents whose own switch came on', async () => {
		const h = await harness();
		await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'screen-recording' });
		await h.svc.reportBlocked({ agentSession: 'wren-1', permission: 'accessibility' });
		h.perms.accessibility = true;
		const status = await h.svc.status();
		expect(h.tellAgent).toHaveBeenCalledTimes(1);
		expect(h.tellAgent.mock.calls[0]![0]).toBe('wren-1');
		expect(status.blocked.map((b) => b.agentSession)).toEqual(['lyra-1']);
	});

	it('is released with the page closed: the switch is re-checked while an agent waits', async () => {
		const h = await harness();
		await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'accessibility' });
		expect(h.timers).toHaveLength(1);
		h.perms.accessibility = true;
		h.timers[0]!();
		for (let i = 0; i < 100 && h.tellAgent.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
		await new Promise((r) => setTimeout(r, 20));
		expect(h.tellAgent).toHaveBeenCalledWith('lyra-1', expect.stringContaining('Accessibility is on now'));
		// Nobody waits any more, so no further check is scheduled.
		expect(h.timers).toHaveLength(1);
	});

	it('stops waiting for an agent after the longest wait', async () => {
		const h = await harness();
		await h.svc.reportBlocked({ agentSession: 'lyra-1', permission: 'accessibility' });
		h.clock.now += DESKTOP_PERMISSION_CONSTANTS.WAIT_MAX_MS + 1;
		expect((await h.svc.status()).blocked).toEqual([]);
		expect(h.tellAgent).not.toHaveBeenCalled();
	});
});
