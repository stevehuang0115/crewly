/**
 * Auto-Update Service
 *
 * Keeps an npm-installed Crewly on the latest release with nobody at the
 * keyboard (specs/auto-update.md):
 *
 * 1. about 10 min after boot, then every 30 min, ask the npm registry for the
 *    latest `crewly`;
 * 2. when it is newer and auto-update is on, wait for a quiet window — no
 *    agent in_progress and no turn in flight, seen twice ~60 s apart;
 * 3. `npm install -g --prefix <the running copy's prefix> crewly@<version>`,
 *    run from CREWLY_HOME — never from the package root, which every global
 *    install deletes (npm dies with `uv_cwd` ENOENT, exit 7, in a deleted cwd);
 * 4. verify the installed package.json says `<version>`;
 * 5. write a marker and ask for the graceful restart (drain, exit 120, the
 *    `crewly start` parent respawns the backend from the new files);
 * 6. on the next boot, read the marker and DM the owner once.
 *
 * Failures (install error, verify mismatch, no restart path) back off 6 h
 * and never restart onto a broken install. Dev checkouts, non-npm installs
 * and backends without a respawning parent are skipped.
 *
 * All I/O goes through {@link AutoUpdateDeps} so the rules are unit-testable
 * with a mocked registry, npm and clock; {@link createAutoUpdateService}
 * wires the real ones.
 *
 * @module services/system/auto-update.service
 */

import { brandText } from '../../../../config/brand.js';
import { runningPackageName } from '../../../../config/package-name.js';
import { cancelDeferredInstall, startDeferredInstall } from './windows-deferred-install.js';
import { holdAwake, manualRepairCommand, recoverInterruptedSwap, removeNpmLeftovers, setAsideNpmLeftovers, stagedInstall, verifyInstall, type InstallHealth } from './staged-install.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { AUTO_UPDATE_CONSTANTS, PROCESS_EXIT_CODES, CREWLY_CONSTANTS, INPUT_GUARD_CHECK_CONSTANTS } from '../../constants.js';
import {
	clearBlockedBuild,
	composeBlockNotice,
	describeBlock,
	onDiskWarning,
	recordBlockNotified,
	wasBlockNotified,
	writeBlockedBuild,
	type InputGuardReport,
} from './input-guard-release-check.js';
import { LoggerService } from '../core/logger.service.js';
import {
	type AutoUpdateOutcome,
	type AutoUpdateState,
	type InstallInfo,
	type PendingUpgradeMarker,
	composeFailureNotice,
	composeUpgradedNotice,
	consumePendingMarker,
	describeInstallFailure,
	detectInstall,
	hasRestartSupervisor,
	installOutputTail,
	isNewerVersion,
	isSwitchOn,
	npmInstallArgs,
	readAutoUpdateState,
	readInstalledVersion,
	resolveAutoUpdateSwitch,
	resolveInstallCwd,
	sanitizeNpmOutput,
	quoteForWindowsShell,
	resolveNpmCommand,
	resolveRunningPackageRoot,
	safeProcessCwd,
	writeAutoUpdateState,
	writePendingMarker,
} from './auto-update.utils.js';

/** Result of one `npm install` run. */
export interface InstallRunResult {
	/** True when npm exited 0 */
	ok: boolean;
	/** Exit code (null when killed) */
	code: number | null;
	/** Tail of the combined output, for the failure reason */
	outputTail: string;
}

/** Result of {@link AutoUpdateService.installVersion}. */
export type InstallAttempt =
	| { ok: true; /** Windows: npm runs after the exit ({@link AutoUpdateService.beginDeferredInstall}) */ deferred?: boolean }
	| { ok: false; outcome: AutoUpdateOutcome; reason: string; details: Record<string, unknown> };

/** What is keeping the machine busy right now. */
export interface BusySnapshot {
	/** Sessions with a turn in flight (InFlightTurnTracker) */
	midTurn: string[];
	/** Active agents whose workingStatus is in_progress */
	inProgress: string[];
}

/** Minimal logger. */
export interface AutoUpdateLogger {
	info(message: string, meta?: Record<string, unknown>): void;
	warn(message: string, meta?: Record<string, unknown>): void;
	error(message: string, meta?: Record<string, unknown>): void;
}

/** Everything the service touches outside itself. */
export interface AutoUpdateDeps {
	/** Crewly home (state, marker and log live here) */
	crewlyHome: string;
	/** Where/how the running copy is installed */
	install: InstallInfo;
	/** Version this process is running (read at boot, before any install) */
	currentVersion: string | null;
	/** `settings.general.autoUpdate` (undefined = default on) */
	getSettingEnabled: () => Promise<boolean | undefined>;
	/** Environment (for CREWLY_AUTO_UPDATE) */
	env: NodeJS.ProcessEnv;
	/** Whether a parent will respawn the backend after exit 120 */
	hasSupervisor: () => boolean;
	/** Latest version on npm (null on failure) */
	fetchLatestVersion: (currentVersion: string) => Promise<string | null>;
	/** True when a shutdown / restart is already under way */
	isRestartInProgress: () => boolean;
	/** Busy agents and turns */
	getBusy: () => Promise<BusySnapshot>;
	/** Run npm in `cwd`; resolves when it exits */
	runInstall: (command: string, args: string[], cwd: string) => Promise<InstallRunResult>;
	/** npm executable */
	npmCommand: string;
	/**
	 * Directory npm runs in. Must outlive the install: not the package root
	 * (and not this process's cwd, which is the package root).
	 */
	getInstallCwd: () => string;
	/** Read the installed version from disk */
	readInstalledVersion: (packageRoot: string) => string | null;
	/** Check that the install on disk has its files (absent: not checked) */
	verifyInstall?: (packageRoot: string) => InstallHealth;
	/** Ask for the graceful restart; false when nothing can restart us */
	requestRestart: (reason: string) => boolean;
	/** Whether the owner channel (Slack) is up */
	isNotifyReady: () => boolean;
	/** Send one owner notification */
	notifyOwner: (title: string, message: string) => Promise<unknown>;
	/** This machine's display name */
	getDeviceName: () => Promise<string>;
	/**
	 * Windows only: hand the install to a helper that runs npm after Crewly
	 * has exited (npm cannot replace a running copy there). Throws when the
	 * helper cannot be started. Absent elsewhere: npm runs in place.
	 */
	deferInstall?: (version: string, npmArgs: string[]) => void;
	/** Call a handed-over install off (the restart did not happen) */
	cancelDeferredInstall?: () => void;
	/** Called after a successful install, before the restart (e.g. re-anchor the cwd) */
	afterInstall: (packageRoot: string) => void;
	/**
	 * Release input-guard check against the freshly installed build
	 * (specs/2026-10-04-release-input-guard-check.md). Absent = no gate.
	 */
	checkInputGuard?: (packageRoot: string) => Promise<InputGuardReport>;
	/** Append a line to auto-update.log */
	appendLog: (line: string) => void;
	/** Logger */
	logger: AutoUpdateLogger;
	/** Clock */
	now: () => number;
	/** Sleep */
	sleep: (ms: number) => Promise<void>;
	/** Schedule a callback (returns a handle for cancel) */
	schedule: (fn: () => void, ms: number) => unknown;
	/** Cancel a scheduled callback */
	cancel: (handle: unknown) => void;
}

/** Result of one {@link AutoUpdateService.runCycle}. */
export interface CycleResult {
	/** How it ended */
	outcome: AutoUpdateOutcome | 'backoff';
	/** Detail for logs/tests */
	detail?: string;
	/** Target version, when one was chosen */
	version?: string;
}

/**
 * Periodically upgrades the running npm install and restarts into it.
 */
export class AutoUpdateService {
	private static instance: AutoUpdateService | null = null;
	private timer: unknown = null;
	private running = false;
	private installing = false;
	private stopped = false;
	private lastLoggedMode: string | null = null;
	private busySince: number | null = null;
	private pendingNotice: PendingUpgradeMarker | null = null;
	private readonly statePath: string;
	private readonly markerPath: string;

	/**
	 * @param deps - Injected I/O
	 */
	constructor(private readonly deps: AutoUpdateDeps) {
		this.statePath = path.join(deps.crewlyHome, AUTO_UPDATE_CONSTANTS.STATE_FILE);
		this.markerPath = path.join(deps.crewlyHome, AUTO_UPDATE_CONSTANTS.MARKER_FILE);
	}

	/**
	 * Register the process-wide instance (index.ts).
	 *
	 * @param service - Instance, or null to clear
	 */
	static setInstance(service: AutoUpdateService | null): void {
		AutoUpdateService.instance = service;
	}

	/**
	 * The process-wide instance, when one was registered.
	 *
	 * @returns The instance or null
	 */
	static getInstance(): AutoUpdateService | null {
		return AutoUpdateService.instance;
	}

	/**
	 * Boot: consume the pending-upgrade marker (and report it), log the mode,
	 * and schedule the first check.
	 */
	start(): void {
		this.stopped = false;
		this.handleBootMarker();
		void this.describeMode().then(async (mode) => {
			this.logModeOnce(mode);
			await this.checkInstallHealth(mode);
		}).catch((error: unknown) => this.log(`Install check failed: ${error instanceof Error ? error.message : String(error)}`));
		this.scheduleNext(AUTO_UPDATE_CONSTANTS.FIRST_CHECK_DELAY_MS);
	}

	/**
	 * Stop scheduling (shutdown).
	 */
	stop(): void {
		this.stopped = true;
		if (this.timer !== null) this.deps.cancel(this.timer);
		this.timer = null;
	}

	/**
	 * Whether this boot is the result of an auto-upgrade whose notice is still
	 * owed — the generic "back online" announcement is skipped then, so the
	 * owner gets one message per upgrade, not two.
	 *
	 * @returns True while the upgrade notice is pending or was just sent
	 */
	isUpgradeBoot(): boolean {
		return this.pendingNotice !== null;
	}

	/**
	 * Current persisted status.
	 *
	 * @returns The state
	 */
	getState(): AutoUpdateState {
		return readAutoUpdateState(this.statePath);
	}

	/**
	 * The on/off/skip mode as a short string (also what update-status shows).
	 *
	 * @returns e.g. `enabled`, `dev-checkout`, `disabled-env`
	 */
	async describeMode(): Promise<string> {
		const { install } = this.deps;
		if (install.kind === 'dev-checkout') return 'dev-checkout';
		if (install.kind === 'unmanaged') return 'unmanaged';
		let setting: boolean | undefined;
		try {
			setting = await this.deps.getSettingEnabled();
		} catch {
			setting = undefined;
		}
		const sw = resolveAutoUpdateSwitch(setting, this.deps.env);
		if (!isSwitchOn(sw)) return sw;
		if (!this.deps.hasSupervisor()) return 'no-supervisor';
		return sw;
	}

	/**
	 * One check → (maybe) install → verify → restart pass.
	 *
	 * @returns How it ended
	 */
	async runCycle(): Promise<CycleResult> {
		if (this.running) return { outcome: 'skipped', detail: 'cycle already running' };
		this.running = true;
		try {
			return await this.runCycleInner();
		} finally {
			this.running = false;
		}
	}

	/**
	 * Body of {@link runCycle}.
	 *
	 * @returns How it ended
	 */
	private async runCycleInner(): Promise<CycleResult> {
		const mode = await this.describeMode();
		this.logModeOnce(mode);
		this.updateState({ mode, currentVersion: this.deps.currentVersion });
		const repaired = await this.checkInstallHealth(mode);
		if (repaired) return repaired;
		if (mode !== 'enabled' && mode !== 'enabled-env') {
			return { outcome: 'skipped', detail: mode };
		}
		if (this.deps.isRestartInProgress()) {
			return { outcome: 'skipped', detail: 'restart already in progress' };
		}
		const current = this.deps.currentVersion;
		const packageRoot = this.deps.install.packageRoot;
		const prefix = this.deps.install.prefix;
		if (!current || !packageRoot || !prefix) {
			return { outcome: 'skipped', detail: 'running version or prefix unknown' };
		}

		const state = this.getState();
		const now = this.deps.now();
		if (state.backoffUntil && Date.parse(state.backoffUntil) > now) {
			return { outcome: 'backoff', detail: `until ${state.backoffUntil}` };
		}

		const latest = await this.deps.fetchLatestVersion(current);
		this.updateState({ lastCheckAt: new Date(now).toISOString(), ...(latest ? { latestVersion: latest } : {}) });
		if (!latest) {
			this.log('Registry check failed; will retry at the next interval');
			return { outcome: 'check-failed' };
		}
		if (!isNewerVersion(latest, current)) {
			this.busySince = null;
			return { outcome: 'up-to-date', version: latest };
		}
		if (state.stoppedVersion) {
			if (state.stoppedVersion === latest) {
				return { outcome: 'skipped', detail: `stopped after repeated identical failures on ${latest}` };
			}
			// A newer version is out: a fresh start.
			this.updateState({ stoppedVersion: null, lastFailureSignature: null, sameFailureCount: 0, consecutiveFailures: 0, backoffUntil: null });
		}

		// Quiet window: idle now, and still idle a minute later.
		const quiet = await this.isQuiet();
		if (!quiet.ok) return this.deferBusy(latest, quiet.reason);
		await this.deps.sleep(AUTO_UPDATE_CONSTANTS.QUIET_CONFIRM_MS);
		const stillQuiet = await this.isQuiet();
		if (!stillQuiet.ok) return this.deferBusy(latest, stillQuiet.reason);
		if (this.deps.isRestartInProgress()) {
			return { outcome: 'skipped', detail: 'restart already in progress' };
		}
		this.busySince = null;

		// Install into the prefix the running copy lives in, then verify.
		// A version the input-guard check already blocked is on disk: re-run the
		// check, not npm.
		const lastResult = this.getState().lastResult;
		const blockedBefore = lastResult?.outcome === 'input-guard-blocked' && lastResult.version === latest;
		let deferred = false;
		if (blockedBefore && this.getInstalledVersion() === latest) {
			this.log(`${latest} is already installed (blocked by the input-guard check earlier); re-checking without reinstalling`);
		} else {
			const attempt = await this.installVersion(latest);
			if (!attempt.ok) {
				if (attempt.outcome === 'skipped') return { outcome: 'skipped', detail: attempt.reason };
				return this.recordFailure(attempt.outcome, latest, attempt.reason, attempt.details);
			}
			deferred = attempt.deferred === true;
		}

		// A deferred install has no new build on disk to check yet.
		const blocked = deferred ? null : await this.inputGuardBlock(latest);
		if (blocked) return blocked;

		this.writeUpgradeMarker(current, latest);
		if (deferred) {
			const handed = this.beginDeferredInstall(latest);
			if (!handed.ok) {
				this.clearUpgradeMarker();
				return this.recordFailure('install-failed', latest, handed.reason);
			}
		}
		const restarting = this.deps.requestRestart(`auto-update ${current} -> ${latest}`);
		if (!restarting) {
			this.clearUpgradeMarker();
			if (deferred) this.cancelDeferredInstall();
			return this.recordFailure('restart-unavailable', latest, 'no graceful restart handler is registered');
		}
		this.log(`Restarting into ${latest}`);
		this.updateState({ lastResult: { outcome: 'installed-restarting', at: new Date(this.deps.now()).toISOString(), version: latest } });
		return { outcome: 'installed-restarting', version: latest };
	}

	/**
	 * Find a half-installed copy and reinstall it. The running process keeps
	 * its loaded code, so the reinstall needs no restart. When Crewly may not
	 * or cannot install, the owner gets the command once.
	 *
	 * @param mode - Result of {@link describeMode}
	 * @returns null when the install is complete or not ours to check
	 */
	async checkInstallHealth(mode: string): Promise<CycleResult | null> {
		const { packageRoot, prefix, kind } = this.deps.install;
		if (!this.deps.verifyInstall || kind !== 'npm-global' || !packageRoot || !prefix || this.installing) return null;
		const health = this.deps.verifyInstall(packageRoot);
		if (health.complete) {
			// A copy checked file by file is in place: older copies can go.
			if (health.hasManifest) removeNpmLeftovers(packageRoot, prefix);
			return null;
		}

		const onDisk = this.deps.readInstalledVersion(packageRoot);
		const current = this.deps.currentVersion;
		const version = onDisk && (!current || isNewerVersion(onDisk, current)) ? onDisk : current;
		if (!version) return null;
		const problem = describeMissing(health);
		this.log(`Install is incomplete: ${problem} (e.g. ${health.sample.join(', ')})`);

		const state = this.getState();
		const backingOff = Boolean(state.backoffUntil && Date.parse(state.backoffUntil) > this.deps.now());
		const mayInstall = !this.deps.deferInstall && (mode === 'enabled' || mode === 'enabled-env' || mode === 'no-supervisor');
		if (mayInstall && !backingOff) {
			const attempt = await this.installVersion(version);
			if (attempt.ok) {
				this.log(`Repaired the install by reinstalling ${version}`);
				this.updateState({ repairNotifiedVersion: null });
				return null;
			}
			if (attempt.outcome === 'skipped') return { outcome: 'skipped', detail: attempt.reason };
			this.recordFailure(attempt.outcome, version, attempt.reason, attempt.details, false);
		}
		if (this.getState().repairNotifiedVersion !== version) {
			const command = manualRepairCommand(packageRoot, npmInstallArgs(prefix, version));
			const sent = await this.notify(async (device) => ({
				title: brandText(`Crewly is partly installed (machine: ${device})`),
				message: brandText(`Crewly on this machine is missing files (${problem}). Close Crewly, then run: ${command}`),
			}));
			if (sent) this.updateState({ repairNotifiedVersion: version });
		}
		return { outcome: 'verify-failed', detail: problem };
	}

	/**
	 * What is wrong with the install on disk, or null when it is whole (or is
	 * not one we installed with npm).
	 *
	 * @returns e.g. "3 of 900 checked files are missing"
	 */
	getInstallProblem(): string | null {
		const { packageRoot, kind } = this.deps.install;
		if (!this.deps.verifyInstall || kind !== 'npm-global' || !packageRoot) return null;
		const health = this.deps.verifyInstall(packageRoot);
		return health.complete ? null : describeMissing(health);
	}

	/**
	 * Reinstall a damaged copy so it can be started again. Never restarts.
	 * Not possible on Windows while Crewly runs.
	 *
	 * @returns ok, or why it stays damaged (with the command to run by hand)
	 */
	async repairInstall(): Promise<{ ok: true } | { ok: false; reason: string }> {
		const { packageRoot, prefix } = this.deps.install;
		if (!this.getInstallProblem() || !packageRoot || !prefix) return { ok: true };
		const onDisk = this.deps.readInstalledVersion(packageRoot);
		const current = this.deps.currentVersion;
		const version = onDisk && (!current || isNewerVersion(onDisk, current)) ? onDisk : current;
		if (!version) return { ok: false, reason: 'the installed version cannot be read' };
		const command = manualRepairCommand(packageRoot, npmInstallArgs(prefix, version));
		if (this.deps.deferInstall) return { ok: false, reason: `close Crewly, then run: ${command}` };
		const attempt = await this.installVersion(version);
		return attempt.ok ? { ok: true } : { ok: false, reason: `${attempt.reason}; close Crewly, then run: ${command}` };
	}

	/**
	 * Version of the package on disk (null when unknown).
	 *
	 * @returns The version
	 */
	getInstalledVersion(): string | null {
		const root = this.deps.install.packageRoot;
		return root ? this.deps.readInstalledVersion(root) : null;
	}

	/**
	 * Release input-guard gate: the new build must read every idle agent's
	 * input box before Crewly restarts onto it. A failure keeps the old
	 * version running, is logged, backs off like other failures and tells the
	 * owner once per version. `CREWLY_SKIP_INPUT_GUARD_CHECK=1` skips it.
	 *
	 * @param version - Installed target version
	 * @returns A cycle result when blocked, null when the restart may go ahead
	 */
	private async inputGuardBlock(version: string): Promise<CycleResult | null> {
		const check = this.deps.checkInputGuard;
		const packageRoot = this.deps.install.packageRoot;
		if (!check || !packageRoot) return null;
		if (this.deps.env[INPUT_GUARD_CHECK_CONSTANTS.SKIP_ENV] === '1') {
			this.log(`Input-guard check skipped (${INPUT_GUARD_CHECK_CONSTANTS.SKIP_ENV}=1)`);
			clearBlockedBuild(this.deps.crewlyHome);
			return null;
		}
		let report: InputGuardReport;
		try {
			report = await check(packageRoot);
		} catch (error) {
			report = { ok: false, checkedAt: new Date(this.deps.now()).toISOString(), agents: [], error: `check crashed: ${error instanceof Error ? error.message : String(error)}` };
		}
		if (report.unavailable) {
			this.log(`Input-guard check unavailable: ${report.error ?? 'no script'}; not blocking`);
			return null;
		}
		if (report.ok) {
			this.log(`Input-guard check passed (${report.agents.length} agents)`);
			clearBlockedBuild(this.deps.crewlyHome);
			return null;
		}
		const running = this.deps.currentVersion;
		const failing = report.agents.filter((a) => a.verdict === 'fail').map((a) => a.session);
		writeBlockedBuild(this.deps.crewlyHome, { version, at: new Date(this.deps.now()).toISOString(), failing });
		const result = this.recordFailure('input-guard-blocked', version, `${describeBlock(report, version)} ${onDiskWarning(version, running)}`, { failing }, false);
		if (!wasBlockNotified(this.deps.crewlyHome, version)) {
			const { title, message } = composeBlockNotice(report, version, running);
			void this.notify(async (device) => ({ title: `${title} (machine: ${device})`, message }))
				.then((sent) => { if (sent) recordBlockNotified(this.deps.crewlyHome, version); });
		}
		return result;
	}

	/**
	 * Install `crewly@<version>` into the prefix the running copy lives in
	 * and verify the installed package.json. This is the one install path:
	 * the timer cycle uses it, and so does the owner's "Upgrade" button
	 * (SystemControlService). It does not restart and does not touch the
	 * failure/backoff state — callers decide what a failure means.
	 *
	 * @param version - Exact target version
	 * @returns ok, or the failure kind, reason and log-only details
	 */
	async installVersion(version: string): Promise<InstallAttempt> {
		const current = this.deps.currentVersion;
		const packageRoot = this.deps.install.packageRoot;
		const prefix = this.deps.install.prefix;
		if (this.deps.install.kind !== 'npm-global' || !packageRoot || !prefix) {
			return { ok: false, outcome: 'skipped', reason: `not an npm global install (${this.deps.install.detail})`, details: {} };
		}
		if (this.installing) {
			return { ok: false, outcome: 'skipped', reason: 'another install is already running', details: {} };
		}
		if (this.deps.deferInstall) {
			// The helper installs in place, so npm needs its folder name free.
			const moved = setAsideNpmLeftovers(packageRoot);
			if (moved) this.log(`Set aside ${moved} leftover npm folder(s) from an interrupted install`);
			this.log(`Install of ${runningPackageName()}@${version} waits until Crewly has exited (npm cannot replace a running copy on Windows)`);
			return { ok: true, deferred: true };
		}
		this.installing = true;
		try {
			const args = npmInstallArgs(prefix, version);
			const cwd = this.deps.getInstallCwd();
			this.log(`Installing ${runningPackageName()}@${version} (running ${current ?? 'unknown'}): ${this.deps.npmCommand} ${args.join(' ')} (cwd ${cwd})`);
			let result: InstallRunResult;
			try {
				result = await this.deps.runInstall(this.deps.npmCommand, args, cwd);
			} catch (error) {
				result = { ok: false, code: null, outputTail: error instanceof Error ? error.message : String(error) };
			}
			if (!result.ok) {
				return {
					ok: false,
					outcome: 'install-failed',
					reason: describeInstallFailure(result.code, result.outputTail),
					details: {
						command: `${this.deps.npmCommand} ${args.join(' ')}`,
						cwd,
						exitCode: result.code,
						outputTail: installOutputTail(result.outputTail),
					},
				};
			}
			const installed = this.deps.readInstalledVersion(packageRoot);
			if (installed !== version) {
				return { ok: false, outcome: 'verify-failed', reason: `installed package.json says ${installed ?? 'nothing'}, expected ${version}`, details: {} };
			}
			const health = this.deps.verifyInstall?.(packageRoot);
			if (health && !health.complete) {
				return { ok: false, outcome: 'verify-failed', reason: `${describeMissing(health)} after installing ${version}`, details: { sample: health.sample } };
			}
			this.log(`Installed and verified ${version} at ${packageRoot}${health ? ` (${health.checked} files checked)` : ''}`);
			try {
				this.deps.afterInstall(packageRoot);
			} catch {
				// Best-effort
			}
			return { ok: true };
		} finally {
			this.installing = false;
		}
	}

	/**
	 * Windows: start the helper that installs `version` once this process and
	 * its `crewly start` parent have exited, then starts Crewly again. Call it
	 * right before the restart; {@link cancelDeferredInstall} when the restart
	 * does not happen.
	 *
	 * @param version - Target version
	 * @returns Whether the helper was started
	 */
	beginDeferredInstall(version: string): { ok: true } | { ok: false; reason: string } {
		const prefix = this.deps.install.prefix;
		if (!this.deps.deferInstall || !prefix) return { ok: false, reason: 'no deferred install path on this machine' };
		try {
			this.deps.deferInstall(version, npmInstallArgs(prefix, version));
			this.log(`Handed the install of ${version} to the helper; it runs npm after Crewly exits and starts Crewly again`);
			return { ok: true };
		} catch (error) {
			return { ok: false, reason: `could not start the install helper: ${error instanceof Error ? error.message : String(error)}` };
		}
	}

	/**
	 * Call a handed-over install off. Best-effort.
	 */
	cancelDeferredInstall(): void {
		try {
			this.deps.cancelDeferredInstall?.();
			this.log('Restart did not happen; the handed-over install was called off');
		} catch {
			// best-effort
		}
	}

	/**
	 * Write the pending-upgrade marker the next boot reads (owner notice,
	 * version check, and the CLI's respawn fallback). Best-effort.
	 *
	 * @param fromVersion - Version running now
	 * @param toVersion - Version just installed
	 */
	writeUpgradeMarker(fromVersion: string, toVersion: string): void {
		const marker: PendingUpgradeMarker = { fromVersion, toVersion, at: new Date(this.deps.now()).toISOString() };
		try {
			writePendingMarker(this.markerPath, marker);
		} catch (error) {
			this.log(`Could not write the upgrade marker (the owner notice will be missing): ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * Remove the pending-upgrade marker (the restart did not happen).
	 */
	clearUpgradeMarker(): void {
		try {
			fs.unlinkSync(this.markerPath);
		} catch {
			// Not written
		}
	}

	/**
	 * Whether a timer cycle or an install is running right now.
	 *
	 * @returns True while busy
	 */
	isBusy(): boolean {
		return this.running || this.installing;
	}

	/**
	 * Where and how the running copy is installed.
	 *
	 * @returns Install info
	 */
	getInstallInfo(): InstallInfo {
		return this.deps.install;
	}

	/**
	 * The version this process runs (read at boot).
	 *
	 * @returns The version, or null when unknown
	 */
	getCurrentVersion(): string | null {
		return this.deps.currentVersion;
	}

	/**
	 * Append a line to auto-update.log (manual upgrades log here too, so the
	 * install history stays in one file).
	 *
	 * @param line - Text
	 */
	appendLogLine(line: string): void {
		this.log(line);
	}

	/**
	 * Whether nothing is busy. A stale in_progress flag stops blocking after
	 * MAX_BUSY_DEFER_MS; a turn in flight always blocks.
	 *
	 * @returns ok, or the reason it is not
	 */
	private async isQuiet(): Promise<{ ok: boolean; reason: string }> {
		let busy: BusySnapshot;
		try {
			busy = await this.deps.getBusy();
		} catch (error) {
			return { ok: false, reason: `busy check failed: ${error instanceof Error ? error.message : String(error)}` };
		}
		if (busy.midTurn.length > 0) return { ok: false, reason: `turns in flight: ${busy.midTurn.join(', ')}` };
		if (busy.inProgress.length > 0) {
			const deferredFor = this.busySince === null ? 0 : this.deps.now() - this.busySince;
			if (deferredFor < AUTO_UPDATE_CONSTANTS.MAX_BUSY_DEFER_MS) {
				return { ok: false, reason: `agents in_progress: ${busy.inProgress.join(', ')}` };
			}
			this.log(`Agents still marked in_progress after ${Math.round(deferredFor / 3_600_000)} h with no turn in flight; not waiting for them any longer: ${busy.inProgress.join(', ')}`);
		}
		return { ok: true, reason: '' };
	}

	/**
	 * Record a busy deferral.
	 *
	 * @param version - Target version
	 * @param reason - What is busy
	 * @returns Cycle result
	 */
	private deferBusy(version: string, reason: string): CycleResult {
		if (this.busySince === null) this.busySince = this.deps.now();
		this.log(`Update to ${version} deferred: ${reason}`);
		this.updateState({ lastResult: { outcome: 'deferred-busy', at: new Date(this.deps.now()).toISOString(), version, message: reason } });
		return { outcome: 'deferred-busy', version, detail: reason };
	}

	/**
	 * Record a failure, back off, and tell the owner once per target version
	 * after repeated failures.
	 *
	 * @param outcome - Failure kind
	 * @param version - Target version
	 * @param reason - Why
	 * @param details - Extra context for the backend log only (e.g. the sanitised npm output tail)
	 * @returns Cycle result
	 */
	private recordFailure(outcome: AutoUpdateOutcome, version: string, reason: string, details: Record<string, unknown> = {}, sendOwnerNotice = true): CycleResult {
		const state = this.getState();
		const failures = state.consecutiveFailures + 1;
		const now = this.deps.now();
		const backoffUntil = new Date(now + AUTO_UPDATE_CONSTANTS.FAILURE_BACKOFF_MS).toISOString();
		this.log(`Auto-update to ${version} failed (${outcome}, ${failures} in a row): ${reason}. Next attempt after ${backoffUntil}; not restarting.`);
		this.deps.logger.warn('Auto-update failed; backing off', { outcome, version, failures, reason, ...details });
		const signature = `${outcome}|${version}|${reason.slice(0, AUTO_UPDATE_CONSTANTS.FAILURE_SIGNATURE_MAX_CHARS)}`;
		const sameCount = state.lastFailureSignature === signature ? state.sameFailureCount + 1 : 1;
		const stopped = sameCount >= AUTO_UPDATE_CONSTANTS.FAILURE_STOP_THRESHOLD;
		if (stopped) this.log(`Auto-update to ${version} failed the same way ${sameCount} times; not retrying ${version}. A newer version starts again.`);
		const notify = sendOwnerNotice && (failures >= AUTO_UPDATE_CONSTANTS.FAILURE_NOTIFY_THRESHOLD || stopped) && state.failureNotifiedVersion !== version;
		this.updateState({
			consecutiveFailures: failures,
			lastFailureSignature: signature,
			sameFailureCount: sameCount,
			stoppedVersion: stopped ? version : state.stoppedVersion,
			backoffUntil,
			lastResult: { outcome, at: new Date(now).toISOString(), version, message: reason },
			...(notify ? { failureNotifiedVersion: version } : {}),
		});
		if (notify) {
			void this.notify(async (device) => ({
				title: `Crewly auto-upgrade failed (machine: ${device})`,
				message: composeFailureNotice(version, device, stopped ? sameCount : failures, reason, stopped),
			}));
		}
		return { outcome, version, detail: reason };
	}

	/**
	 * Boot half of the upgrade: consume the marker; when this process runs the
	 * version it names, record success and DM the owner.
	 */
	private handleBootMarker(): void {
		let marker: PendingUpgradeMarker | null = null;
		try {
			marker = consumePendingMarker(this.markerPath);
		} catch {
			marker = null;
		}
		if (!marker) return;
		const age = this.deps.now() - Date.parse(marker.at);
		if (!(age >= 0 && age < AUTO_UPDATE_CONSTANTS.MARKER_MAX_AGE_MS)) {
			this.log(`Ignoring a stale upgrade marker (${marker.fromVersion} -> ${marker.toVersion}, written ${marker.at})`);
			return;
		}
		const running = this.deps.currentVersion;
		if (running !== marker.toVersion) {
			this.log(`Restarted after installing ${marker.toVersion} but running ${running ?? 'unknown'}`);
			this.recordFailure('verify-failed', marker.toVersion, `restarted onto ${running ?? 'an unknown version'} instead of ${marker.toVersion}`);
			return;
		}
		this.pendingNotice = marker;
		this.log(`Now running ${marker.toVersion} (upgraded from ${marker.fromVersion})`);
		this.updateState({
			consecutiveFailures: 0,
			backoffUntil: null,
			failureNotifiedVersion: null,
			lastFailureSignature: null,
			sameFailureCount: 0,
			stoppedVersion: null,
			currentVersion: running,
			lastResult: { outcome: 'upgraded', at: new Date(this.deps.now()).toISOString(), version: running, message: `from ${marker.fromVersion}` },
		});
		const { toVersion, fromVersion } = marker;
		void this.notify(async (device) => ({ title: composeUpgradedNotice(toVersion, device), message: `Previous version: ${fromVersion}` }));
	}

	/**
	 * Send an owner notice once the channel is up (waits up to NOTIFY_WAIT_MS).
	 *
	 * @param compose - Builds the notice from the device name
	 * @returns True when sent
	 */
	private async notify(compose: (deviceName: string) => Promise<{ title: string; message: string }>): Promise<boolean> {
		try {
			const deadline = this.deps.now() + AUTO_UPDATE_CONSTANTS.NOTIFY_WAIT_MS;
			while (!this.deps.isNotifyReady()) {
				if (this.stopped || this.deps.now() >= deadline) {
					this.log('Owner channel not connected; notice not sent');
					return false;
				}
				await this.deps.sleep(AUTO_UPDATE_CONSTANTS.NOTIFY_POLL_MS);
			}
			let device: string;
			try {
				device = await this.deps.getDeviceName();
			} catch {
				device = os.hostname();
			}
			const { title, message } = await compose(device);
			await this.deps.notifyOwner(title, message);
			this.log(`Owner notified: ${title}`);
			return true;
		} catch (error) {
			this.log(`Owner notice failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	}

	/**
	 * Schedule the next cycle.
	 *
	 * @param ms - Delay
	 */
	private scheduleNext(ms: number): void {
		if (this.stopped) return;
		if (this.timer !== null) this.deps.cancel(this.timer);
		this.timer = this.deps.schedule(() => {
			this.timer = null;
			void this.tick();
		}, ms);
	}

	/**
	 * Timer body: run a cycle and pick the next delay from its outcome.
	 */
	private async tick(): Promise<void> {
		let result: CycleResult;
		try {
			result = await this.runCycle();
		} catch (error) {
			this.deps.logger.error('Auto-update cycle crashed', { error: error instanceof Error ? error.message : String(error) });
			result = { outcome: 'check-failed' };
		}
		if (result.outcome === 'installed-restarting') return;
		this.scheduleNext(
			result.outcome === 'deferred-busy' ? AUTO_UPDATE_CONSTANTS.BUSY_RETRY_MS : AUTO_UPDATE_CONSTANTS.CHECK_INTERVAL_MS,
		);
	}

	/**
	 * Log the mode when it changes (so "dev checkout — auto-update off" is
	 * said once, not every 30 minutes).
	 *
	 * @param mode - Current mode
	 */
	private logModeOnce(mode: string): void {
		if (mode === this.lastLoggedMode) return;
		this.lastLoggedMode = mode;
		const line = describeModeLine(mode, this.deps.install);
		this.deps.logger.info(line, { mode });
		this.log(line);
	}

	/**
	 * Merge a patch into the status file (best-effort).
	 *
	 * @param patch - Fields to change
	 */
	private updateState(patch: Partial<AutoUpdateState>): void {
		try {
			writeAutoUpdateState(this.statePath, { ...this.getState(), ...patch });
		} catch (error) {
			this.deps.logger.warn('Could not write auto-update state', { error: error instanceof Error ? error.message : String(error) });
		}
	}

	/**
	 * Append a timestamped line to auto-update.log.
	 *
	 * @param line - Text
	 */
	private log(line: string): void {
		try {
			this.deps.appendLog(`${new Date(this.deps.now()).toISOString()} ${line}`);
		} catch {
			// Logging must never break the updater
		}
	}
}

/**
 * Human-readable line for a mode.
 *
 * @param mode - Mode from {@link AutoUpdateService.describeMode}
 * @param install - Install info
 * @returns Log line
 */
export function describeModeLine(mode: string, install: InstallInfo): string {
	switch (mode) {
		case 'dev-checkout':
			return `dev checkout — auto-update off (${install.packageRoot})`;
		case 'unmanaged':
			return `not an npm global install — auto-update off (${install.detail})`;
		case 'disabled-setting':
			return 'auto-update off (Settings → General)';
		case 'disabled-env':
			return `auto-update off (${AUTO_UPDATE_CONSTANTS.ENV_VAR})`;
		case 'no-supervisor':
			return 'auto-update off: no crewly start parent to bring the backend back after a restart';
		default:
			return `auto-update on (${install.detail})`;
	}
}

/**
 * One line with the counts of an incomplete install.
 *
 * @param health - Result of the check
 * @returns e.g. `3 of 812 checked files are missing`
 */
export function describeMissing(health: InstallHealth): string {
	return `${health.missing} of ${health.checked} checked files are missing`;
}

/**
 * Run npm, appending its (sanitised) output to the log, killing it after
 * the timeout.
 *
 * @param command - npm executable
 * @param args - Arguments
 * @param appendLog - Log sink
 * @param timeoutMs - Kill after this long
 * @param cwd - Directory to run in (never the package being replaced)
 * @returns Exit status and output tail
 */
export function runNpmInstall(
	command: string,
	args: string[],
	appendLog: (line: string) => void,
	timeoutMs: number = AUTO_UPDATE_CONSTANTS.INSTALL_TIMEOUT_MS,
	cwd?: string,
): Promise<InstallRunResult> {
	return new Promise((resolve) => {
		let output = '';
		// npm is npm.cmd on Windows, which needs a shell; the shell splits on spaces, so quote
		// each word there (`C:\Program Files\nodejs\npm.cmd`). Elsewhere no shell, so paths
		// with spaces stay one argument.
		const viaShell = process.platform === 'win32';
		const child = spawn(viaShell ? quoteForWindowsShell(command) : command, viaShell ? args.map(quoteForWindowsShell) : args, {
			stdio: ['ignore', 'pipe', 'pipe'],
			shell: viaShell,
			env: process.env,
			...(cwd ? { cwd } : {}),
		});
		const onData = (chunk: Buffer): void => {
			const text = chunk.toString();
			output = (output + text).slice(-8_000);
			for (const line of sanitizeNpmOutput(text).split('\n')) if (line.trim()) appendLog(`  npm: ${line.trimEnd()}`);
		};
		holdAwake(child.pid);
		child.stdout?.on('data', onData);
		child.stderr?.on('data', onData);
		const timer = setTimeout(() => {
			appendLog(`  npm: timed out after ${timeoutMs} ms; killing`);
			child.kill('SIGKILL');
		}, timeoutMs);
		child.on('error', (error) => {
			clearTimeout(timer);
			resolve({ ok: false, code: null, outputTail: error.message });
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			resolve({ ok: code === 0, code, outputTail: output });
		});
	});
}

/** Live hooks the server provides to {@link createAutoUpdateService}. */
export interface AutoUpdateWiring {
	/** Crewly home */
	crewlyHome: string;
	/** `settings.general.autoUpdate` */
	getSettingEnabled: () => Promise<boolean | undefined>;
	/** Latest version on npm */
	fetchLatestVersion: (currentVersion: string) => Promise<string | null>;
	/** Restart already under way */
	isRestartInProgress: () => boolean;
	/** Busy snapshot */
	getBusy: () => Promise<BusySnapshot>;
	/** Graceful restart with RESTART_REQUESTED */
	requestRestart: (reason: string, exitCode: number) => boolean;
	/** Owner channel up */
	isNotifyReady: () => boolean;
	/** Owner notification */
	notifyOwner: (title: string, message: string) => Promise<unknown>;
	/** Device name */
	getDeviceName: () => Promise<string>;
	/** Release input-guard check of the installed build */
	checkInputGuard?: (packageRoot: string) => Promise<InputGuardReport>;
}

/**
 * Build the service with the real filesystem, npm, clock and timers.
 *
 * @param wiring - Server hooks
 * @returns The service (not started)
 */
export function createAutoUpdateService(wiring: AutoUpdateWiring): AutoUpdateService {
	const packageRoot = resolveRunningPackageRoot(process.argv[1], safeProcessCwd());
	const install = detectInstall(packageRoot);
	if (install.kind === 'npm-global' && packageRoot) recoverInterruptedSwap(packageRoot);
	const logDir = path.join(wiring.crewlyHome, CREWLY_CONSTANTS.PATHS.LOGS_DIR);
	const logFile = path.join(logDir, AUTO_UPDATE_CONSTANTS.LOG_FILE);
	const appendLog = (line: string): void => {
		fs.mkdirSync(logDir, { recursive: true });
		fs.appendFileSync(logFile, `${line}\n`, 'utf-8');
	};
	const logger = LoggerService.getInstance().createComponentLogger('AutoUpdate');
	return new AutoUpdateService({
		crewlyHome: wiring.crewlyHome,
		install,
		currentVersion: packageRoot ? readInstalledVersion(packageRoot) : null,
		getSettingEnabled: wiring.getSettingEnabled,
		env: process.env,
		hasSupervisor: () => hasRestartSupervisor(process.env),
		fetchLatestVersion: wiring.fetchLatestVersion,
		isRestartInProgress: wiring.isRestartInProgress,
		getBusy: wiring.getBusy,
		runInstall: (command, args, cwd) => {
			const runNpm = (npmArgs: string[]) => runNpmInstall(command, npmArgs, appendLog, AUTO_UPDATE_CONSTANTS.INSTALL_TIMEOUT_MS, cwd);
			// Windows installs from its helper after exit; everywhere else stage and swap.
			if (process.platform === 'win32' || !packageRoot || !install.prefix) return runNpm(args);
			return stagedInstall({ packageRoot, packageName: runningPackageName(), prefix: install.prefix, spec: args[args.length - 1] as string, runNpm });
		},
		verifyInstall: (root) => verifyInstall(root, runningPackageName()),
		npmCommand: resolveNpmCommand(),
		// Not the inherited cwd: that is the package root npm is about to replace
		// (after one upgrade it is already a deleted directory).
		getInstallCwd: () => resolveInstallCwd([wiring.crewlyHome, os.homedir(), os.tmpdir()]),
		readInstalledVersion,
		requestRestart: (reason) => wiring.requestRestart(reason, PROCESS_EXIT_CODES.RESTART_REQUESTED),
		isNotifyReady: wiring.isNotifyReady,
		notifyOwner: wiring.notifyOwner,
		getDeviceName: wiring.getDeviceName,
		checkInputGuard: wiring.checkInputGuard,
		// npm replaced the package directory (new inode): the old cwd is gone,
		// and anything calling process.cwd() during shutdown would throw ENOENT.
		afterInstall: (root) => process.chdir(root),
		...(process.platform === 'win32' && packageRoot
			? {
					deferInstall: (version: string, npmArgs: string[]): void => {
						startDeferredInstall({ crewlyHome: wiring.crewlyHome, packageRoot, npmCommand: resolveNpmCommand(), npmArgs, version, logFile });
					},
					cancelDeferredInstall: (): void => cancelDeferredInstall(wiring.crewlyHome),
				}
			: {}),
		appendLog,
		logger,
		now: Date.now,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		schedule: (fn, ms) => {
			const t = setTimeout(fn, ms);
			t.unref?.();
			return t;
		},
		cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	});
}
