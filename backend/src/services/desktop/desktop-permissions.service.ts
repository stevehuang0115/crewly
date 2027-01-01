/**
 * Setting up computer control on macOS.
 *
 * Agents drive the screen through the computer-use skill, which needs two
 * macOS switches: Accessibility (click, type, read a window) and Screen
 * Recording (see the screen). macOS gives them to the app that started
 * Crewly, for example Terminal, not to Crewly by name. This service is what
 * Settings › Computer control talks to:
 *
 * - {@link DesktopPermissionsService.status}: are the switches on, and which
 *   app must be switched on in System Settings;
 * - {@link DesktopPermissionsService.openSettings}: open System Settings on
 *   the right page and ask macOS to list the app there;
 * - {@link DesktopPermissionsService.runTest}: look at the screen, read a
 *   window, move the pointer and put it back; nothing is clicked;
 * - {@link DesktopPermissionsService.reportBlocked}: an agent was refused for
 *   a missing switch: tell the owner once, and tell the agent to retry when
 *   the switch is on.
 *
 * @module services/desktop/desktop-permissions.service
 */

import { brandText } from '../../../../config/brand.js';
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { DESKTOP_PERMISSION_CONSTANTS } from '../../constants.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';

/** A macOS switch computer control needs. */
export type DesktopPermission = 'accessibility' | 'screen-recording';

/** Result of one command. */
export interface ExecResult {
	/** Exit code (null: it could not run) */
	code: number | null;
	stdout: string;
}

/** Runs a command; injected so tests touch nothing. */
export type ExecFn = (file: string, args: string[], timeoutMs?: number) => Promise<ExecResult>;

/** Runs one computer-use skill action. */
export type SkillRunner = (input: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;

/** The app macOS gives the switches to. */
export interface GrantTarget {
	/** Name as System Settings lists it ("Terminal"), or null when not known */
	name: string | null;
	/** `ancestor`: found among this process's parents; `remembered`: from the last time it was found */
	source: 'ancestor' | 'remembered' | 'unknown';
}

/** What the page shows. */
export interface DesktopPermissionStatus {
	/** False off macOS: computer control is macOS only for now */
	supported: boolean;
	platform: string;
	accessibility: boolean;
	screenRecording: boolean;
	/** The app to switch on in System Settings */
	grantTo: GrantTarget;
	/** Agents refused for a missing switch and not yet told to retry */
	blocked: BlockedAgent[];
}

/** One agent waiting on a switch. */
export interface BlockedAgent {
	agentSession: string;
	agentName: string;
	permission: DesktopPermission;
	/** What it was doing, when the skill said */
	task?: string;
	/** When it was refused (ms) */
	since: number;
}

/** One line of the test. */
export interface DesktopTestCheck {
	id: 'screenshot' | 'read-window' | 'pointer';
	ok: boolean;
	/** One sentence for the owner */
	detail: string;
	/** The skill's refusal reason, when it refused */
	reason?: string;
}

/** Result of the test. */
export interface DesktopTestResult {
	ok: boolean;
	checks: DesktopTestCheck[];
}

/** Collaborators. */
export interface DesktopPermissionsDeps {
	runSkill: SkillRunner;
	exec?: ExecFn;
	platform?: string;
	/** This process (tests) */
	pid?: number;
	crewlyHome: string;
	/** Tell the owner (Slack); false when it could not be sent */
	notifyOwner?: (notice: { title: string; message: string; urgent: boolean }) => Promise<boolean>;
	tellAgent?: (agentSession: string, message: string) => Promise<unknown>;
	agentNameOf?: (agentSession: string) => Promise<string | undefined>;
	/** Address of the setup page for the owner's card */
	setupUrl?: () => string;
	now?: () => number;
	/** Timer (tests) */
	setTimer?: (fn: () => void, ms: number) => unknown;
	logger?: ComponentLogger;
}

const PANES: Record<DesktopPermission, string> = {
	accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
	'screen-recording': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
};

/** What each switch is called in System Settings. */
export const PERMISSION_LABELS: Record<DesktopPermission, string> = {
	accessibility: 'Accessibility',
	'screen-recording': 'Screen & System Audio Recording',
};

/**
 * Ask macOS to list the app under the switch, with its own prompt.
 * `AXIsProcessTrustedWithOptions` with the prompt option and
 * `CGRequestScreenCaptureAccess` are the documented calls for this; both are
 * attributed to the app that started this process.
 */
const REQUEST_SCRIPTS: Record<DesktopPermission, string> = {
	accessibility:
		'ObjC.import("ApplicationServices"); ObjC.import("Foundation"); ' +
		'var o = $.NSDictionary.dictionaryWithObjectForKey($.kCFBooleanTrue, "AXTrustedCheckOptionPrompt"); ' +
		'$.AXIsProcessTrustedWithOptions(o) ? "yes" : "no"',
	'screen-recording':
		'ObjC.import("CoreGraphics"); ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]); ' +
		'$.CGRequestScreenCaptureAccess() ? "yes" : "no"',
};

const POINTER_SCRIPT =
	'ObjC.import("CoreGraphics"); var p = $.CGEventGetLocation($.CGEventCreate(null)); Math.round(p.x) + "," + Math.round(p.y)';

/**
 * Run a command and never throw.
 *
 * @param file - Program
 * @param args - Arguments
 * @param timeoutMs - Kill it after this long
 * @returns Exit code and stdout
 */
export const defaultExec: ExecFn = (file, args, timeoutMs = 10_000) =>
	new Promise((resolve) => {
		execFile(file, args, { timeout: timeoutMs }, (err, stdout) => {
			const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null) : 0;
			resolve({ code, stdout: String(stdout ?? '') });
		});
	});

/**
 * The app bundle a program path is inside, as System Settings names it.
 *
 * @param comm - Program path from `ps` ("/Applications/iTerm.app/Contents/MacOS/iTerm2")
 * @returns "iTerm", or null when the path is not inside an app
 */
export function appNameOf(comm: string): string | null {
	const match = /([^/]+)\.app\/Contents\/MacOS\//.exec(comm);
	return match ? match[1]! : null;
}

/**
 * Is the permission value one of ours.
 *
 * @param value - Anything
 * @returns True for a known permission
 */
export function isDesktopPermission(value: unknown): value is DesktopPermission {
	return value === 'accessibility' || value === 'screen-recording';
}

/** Setup and upkeep of the two macOS switches. */
export class DesktopPermissionsService {
	private static instance: DesktopPermissionsService | null = null;
	private readonly exec: ExecFn;
	private readonly platform: string;
	private readonly now: () => number;
	private readonly logger: ComponentLogger;
	private readonly waiting = new Map<string, BlockedAgent>();
	private readonly lastNotice = new Map<DesktopPermission, number>();
	private watching = false;

	constructor(private readonly deps: DesktopPermissionsDeps) {
		this.exec = deps.exec ?? defaultExec;
		this.platform = deps.platform ?? process.platform;
		this.now = deps.now ?? (() => Date.now());
		this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('DesktopPermissions');
	}

	static getInstance(): DesktopPermissionsService | null {
		return DesktopPermissionsService.instance;
	}

	static setInstance(instance: DesktopPermissionsService | null): void {
		DesktopPermissionsService.instance = instance;
	}

	/** Is this a Mac. */
	get supported(): boolean {
		return this.platform === 'darwin';
	}

	/**
	 * The app to switch on in System Settings: the nearest parent of this
	 * process that is an app. A backend that was restarted by itself has no
	 * such parent any more, so the last one found is remembered.
	 *
	 * @returns The app, or `unknown`
	 */
	async grantTarget(): Promise<GrantTarget> {
		const file = path.join(this.deps.crewlyHome, DESKTOP_PERMISSION_CONSTANTS.TARGET_FILENAME);
		let pid = this.deps.pid ?? process.pid;
		for (let hop = 0; hop < DESKTOP_PERMISSION_CONSTANTS.MAX_ANCESTORS && pid > 1; hop++) {
			const { code, stdout } = await this.exec('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], 3_000);
			if (code !== 0) break;
			const match = /^\s*(\d+)\s+(.*)$/.exec(stdout.trim());
			if (!match) break;
			const name = appNameOf(match[2]!);
			if (name) {
				await fs.mkdir(this.deps.crewlyHome, { recursive: true }).catch(() => undefined);
				await fs.writeFile(file, JSON.stringify({ name }) + '\n').catch(() => undefined);
				return { name, source: 'ancestor' };
			}
			pid = Number(match[1]);
		}
		try {
			const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { name?: unknown };
			if (typeof saved.name === 'string' && saved.name) return { name: saved.name, source: 'remembered' };
		} catch {
			// Never found: the page says so instead of guessing a name.
		}
		return { name: null, source: 'unknown' };
	}

	/**
	 * The two switches, the app to switch on, and who is waiting.
	 *
	 * @returns The page's state
	 */
	async status(): Promise<DesktopPermissionStatus> {
		if (!this.supported) {
			return { supported: false, platform: this.platform, accessibility: false, screenRecording: false, grantTo: { name: null, source: 'unknown' }, blocked: [] };
		}
		const [{ body }, grantTo] = await Promise.all([this.deps.runSkill({ action: 'check-permissions' }), this.grantTarget()]);
		const status: DesktopPermissionStatus = {
			supported: true,
			platform: this.platform,
			accessibility: body['accessibility'] === true,
			screenRecording: body['screenRecording'] === true,
			grantTo,
			blocked: [],
		};
		await this.release(status);
		status.blocked = [...this.waiting.values()].sort((a, b) => a.since - b.since);
		return status;
	}

	/**
	 * Open System Settings on a switch's page, and ask macOS to put the app in
	 * its list. The request is best effort: the page opens either way.
	 *
	 * @param permission - Which switch
	 * @returns Whether System Settings was opened, and whether macOS was asked to list the app
	 */
	async openSettings(permission: DesktopPermission): Promise<{ opened: boolean; requested: boolean }> {
		if (!this.supported) return { opened: false, requested: false };
		const asked = await this.exec('osascript', ['-l', 'JavaScript', '-e', REQUEST_SCRIPTS[permission]], 8_000);
		const opened = await this.exec('open', [PANES[permission]], 8_000);
		this.logger.info('Opened System Settings for a desktop permission', { permission, opened: opened.code === 0, requested: asked.code === 0 });
		return { opened: opened.code === 0, requested: asked.code === 0 };
	}

	/**
	 * Check that computer control works: take a screenshot, read the window in
	 * front, move the pointer a little and put it back. Nothing is clicked.
	 *
	 * @returns One line per check
	 */
	async runTest(): Promise<DesktopTestResult> {
		if (!this.supported) return { ok: false, checks: [] };
		const checks: DesktopTestCheck[] = [];
		const refusal = (body: Record<string, unknown>): { detail: string; reason?: string } => ({
			detail: typeof body['message'] === 'string' && body['message'] ? (body['message'] as string) : 'It did not work, and macOS gave no reason.',
			...(typeof body['reason'] === 'string' ? { reason: body['reason'] as string } : {}),
		});

		const shot = (await this.deps.runSkill({ action: 'screenshot' })).body;
		if (shot['success'] !== false && typeof shot['width'] === 'number' && typeof shot['height'] === 'number') {
			checks.push({ id: 'screenshot', ok: true, detail: `Took a screenshot (${shot['width']} × ${shot['height']})` });
			if (typeof shot['path'] === 'string') await fs.unlink(shot['path']).catch(() => undefined);
		} else {
			checks.push({ id: 'screenshot', ok: false, ...refusal(shot) });
		}

		const snap = (await this.deps.runSkill({ action: 'snapshot', max: 200 })).body;
		const elements = Array.isArray(snap['elements']) ? snap['elements'].length : typeof snap['count'] === 'number' ? (snap['count'] as number) : null;
		if (snap['success'] !== false && elements !== null) {
			const app = typeof snap['app'] === 'string' && snap['app'] ? (snap['app'] as string) : 'the app in front';
			checks.push({ id: 'read-window', ok: true, detail: `Read ${elements} ${elements === 1 ? 'control' : 'controls'} in ${app}` });
		} else {
			checks.push({ id: 'read-window', ok: false, ...refusal(snap) });
		}

		checks.push(await this.pointerCheck(refusal));
		return { ok: checks.every((c) => c.ok), checks };
	}

	private async pointerAt(): Promise<{ x: number; y: number } | null> {
		const { code, stdout } = await this.exec('osascript', ['-l', 'JavaScript', '-e', POINTER_SCRIPT], 5_000);
		const match = /^(-?\d+),(-?\d+)$/.exec(stdout.trim());
		return code === 0 && match ? { x: Number(match[1]), y: Number(match[2]) } : null;
	}

	private async pointerCheck(refusal: (body: Record<string, unknown>) => { detail: string; reason?: string }): Promise<DesktopTestCheck> {
		const start = await this.pointerAt();
		if (!start) return { id: 'pointer', ok: false, detail: 'Could not read where the pointer is.' };
		const nudge = DESKTOP_PERMISSION_CONSTANTS.POINTER_NUDGE_PX;
		// Away from the screen edge it is nearest, so the move is never clamped.
		const there = { x: start.x >= nudge ? start.x - nudge : start.x + nudge, y: start.y };
		const moved = (await this.deps.runSkill({ action: 'move', x: there.x, y: there.y })).body;
		if (moved['success'] === false) return { id: 'pointer', ok: false, ...refusal(moved) };
		const after = await this.pointerAt();
		await this.deps.runSkill({ action: 'move', x: start.x, y: start.y });
		if (!after || Math.abs(after.x - there.x) > 2 || Math.abs(after.y - there.y) > 2) {
			return { id: 'pointer', ok: false, detail: brandText('The pointer did not move. macOS drops the move when Accessibility is off for the app that started Crewly.') };
		}
		return { id: 'pointer', ok: true, detail: 'Moved the pointer and put it back' };
	}

	/**
	 * An agent was refused because a switch is off. The owner is told (at most
	 * once per switch in {@link DESKTOP_PERMISSION_CONSTANTS.NOTICE_EVERY_MS}),
	 * and the agent is told to retry once the switch is on.
	 *
	 * @param input - Who, which switch, and what it was doing
	 * @returns Whether the owner was told now, or had been told recently
	 */
	async reportBlocked(input: { agentSession: string; permission: DesktopPermission; task?: string }): Promise<{ ownerTold: boolean }> {
		const now = this.now();
		const agentName = (await this.deps.agentNameOf?.(input.agentSession).catch(() => undefined)) ?? input.agentSession;
		const task = (input.task ?? '').replace(/\s+/g, ' ').trim().slice(0, DESKTOP_PERMISSION_CONSTANTS.MAX_TASK_CHARS);
		this.waiting.set(`${input.agentSession}|${input.permission}`, {
			agentSession: input.agentSession,
			agentName,
			permission: input.permission,
			...(task ? { task } : {}),
			since: this.waiting.get(`${input.agentSession}|${input.permission}`)?.since ?? now,
		});
		this.watch();

		const last = this.lastNotice.get(input.permission);
		if (last !== undefined && now - last < DESKTOP_PERMISSION_CONSTANTS.NOTICE_EVERY_MS) return { ownerTold: true };
		if (!this.deps.notifyOwner) return { ownerTold: false };
		const label = PERMISSION_LABELS[input.permission];
		const app = (await this.grantTarget()).name ?? brandText('the app that started Crewly');
		const can = input.permission === 'accessibility' ? "can't click or type" : "can't see the screen";
		const url = this.deps.setupUrl?.();
		let sent = false;
		try {
			sent = await this.deps.notifyOwner({
				title: `${agentName} ${can} on this Mac`,
				message:
					`${label} is off for ${app}.` +
					(task ? ` Task: "${task}".` : '') +
					` Turn it on in Settings › Computer control${url ? ` (${url})` : ''}. ${agentName} retries by itself once it is on.`,
				urgent: false,
			});
		} catch (err) {
			this.logger.warn('Could not tell the owner about a missing desktop permission', { error: err instanceof Error ? err.message : String(err) });
		}
		if (sent) this.lastNotice.set(input.permission, now);
		return { ownerTold: sent };
	}

	/**
	 * Tell every waiting agent whose switch is now on to retry.
	 *
	 * @param status - Fresh switch state
	 */
	private async release(status: Pick<DesktopPermissionStatus, 'accessibility' | 'screenRecording'>): Promise<void> {
		const now = this.now();
		for (const [key, agent] of [...this.waiting]) {
			const on = agent.permission === 'accessibility' ? status.accessibility : status.screenRecording;
			if (!on) {
				if (now - agent.since > DESKTOP_PERMISSION_CONSTANTS.WAIT_MAX_MS) this.waiting.delete(key);
				continue;
			}
			this.waiting.delete(key);
			try {
				await this.deps.tellAgent?.(
					agent.agentSession,
					`[DESKTOP] ${PERMISSION_LABELS[agent.permission]} is on now. Run the same computer-use call again.`,
				);
				this.logger.info('Told an agent its desktop permission is on', { agentSession: agent.agentSession, permission: agent.permission });
			} catch (err) {
				this.logger.warn('Could not tell an agent its desktop permission is on', { agentSession: agent.agentSession, error: err instanceof Error ? err.message : String(err) });
			}
		}
	}

	/** Re-check the switches while an agent waits, so it is released even with the page closed. */
	private watch(): void {
		if (this.watching || !this.supported) return;
		this.watching = true;
		const setTimer = this.deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
		const tick = (): void => {
			void this.status()
				.catch(() => undefined)
				.then(() => {
					if (this.waiting.size === 0) {
						this.watching = false;
						return;
					}
					setTimer(tick, DESKTOP_PERMISSION_CONSTANTS.WATCH_EVERY_MS);
				});
		};
		setTimer(tick, DESKTOP_PERMISSION_CONSTANTS.WATCH_EVERY_MS);
	}
}

/**
 * The running service.
 *
 * @returns The service, or null before startup wired it
 */
export function getDesktopPermissions(): DesktopPermissionsService | null {
	return DesktopPermissionsService.getInstance();
}
