/**
 * Ledger of the stream agent processes this server started (CREW-2018).
 *
 * `claude -p` and `agy` are plain child processes talking over pipes. When the
 * server goes away without signalling them (an in-process restart request, a
 * crash, SIGKILL) they can keep running, and the next server resumes the same
 * conversation beside them. Each child is written down as one file, so the
 * server can end its own on the way out and the next one can end what is left.
 *
 * A process is ended only when it is proven to be ours: same pid AND same
 * start time as recorded, and the server that started it is gone. Anything
 * unsure is left alone and logged. Windows is not covered.
 *
 * @module services/agent/agent-process-ledger
 */

import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { LoggerService } from '../core/logger.service.js';

/** How long a process gets to exit after SIGTERM before SIGKILL (ms). */
const TERM_GRACE_MS = 3_000;

/** How often a process is checked while it is exiting (ms). */
const EXIT_POLL_MS = 100;

/** One recorded agent process. */
export interface AgentProcessRecord {
	pid: number;
	/** Start time of `pid` as the OS reports it */
	startedAt: string;
	sessionName: string;
	serverPid: number;
	serverStartedAt: string;
}

/** OS access, replaceable in tests. */
export interface AgentProcessLedgerDeps {
	dir?: string;
	serverPid?: number;
	platform?: NodeJS.Platform;
	/** Start time of a live process, or null when it cannot be read */
	startTimeOf?: (pid: number) => Promise<string | null>;
	isAlive?: (pid: number) => boolean;
	kill?: (pid: number, signal: NodeJS.Signals) => void;
}

/** What a sweep did, by pid. */
export interface AgentProcessSweep {
	ended: number[];
	leftAlone: number[];
}

/**
 * Start time of a process from `ps`, in a fixed locale and zone so two servers agree.
 *
 * @param pid - Process id
 * @returns The start time, or null when `ps` fails or prints nothing
 */
export function readProcessStartTime(pid: number): Promise<string | null> {
	return new Promise((resolve) => {
		execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 5_000 }, (error, stdout) => {
			resolve(error ? null : String(stdout).trim() || null);
		});
	});
}

/**
 * Whether a pid names a live process. A permission error means it is alive.
 *
 * @param pid - Process id
 * @returns False only when the OS says there is no such process
 */
function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== 'ESRCH';
	}
}

/** Records agent processes and ends the ones that are provably ours. */
export class AgentProcessLedger {
	private readonly logger = LoggerService.getInstance().createComponentLogger('AgentProcessLedger');
	private readonly dirOverride?: string;
	private readonly serverPid: number;
	private readonly platform: NodeJS.Platform;
	private readonly startTimeOf: (pid: number) => Promise<string | null>;
	private readonly isAlive: (pid: number) => boolean;
	private readonly kill: (pid: number, signal: NodeJS.Signals) => void;
	/** Writes and removals in order, so a quick exit cannot leave its record behind */
	private queue: Promise<void> = Promise.resolve();

	constructor(deps: AgentProcessLedgerDeps = {}) {
		this.dirOverride = deps.dir;
		this.serverPid = deps.serverPid ?? process.pid;
		this.platform = deps.platform ?? process.platform;
		this.startTimeOf = deps.startTimeOf ?? readProcessStartTime;
		this.isAlive = deps.isAlive ?? processExists;
		this.kill = deps.kill ?? ((pid, signal) => void process.kill(pid, signal));
	}

	private get dir(): string {
		return this.dirOverride ?? path.join(getCrewlyHomePath(), 'agent-processes');
	}

	private fileFor(pid: number): string {
		return path.join(this.dir, `${pid}.json`);
	}

	/**
	 * Write down a child this server just started. Never throws.
	 *
	 * @param pid - Child pid (ignored when the spawn gave none)
	 * @param sessionName - Agent session it serves
	 * @returns Resolves once the record is on disk (or given up on)
	 */
	record(pid: number | undefined, sessionName: string): Promise<void> {
		if (!pid || this.platform === 'win32') return Promise.resolve();
		return this.enqueue(async () => {
			const [startedAt, serverStartedAt] = await Promise.all([this.startTimeOf(pid), this.startTimeOf(this.serverPid)]);
			if (!startedAt || !serverStartedAt) return;
			const entry: AgentProcessRecord = { pid, startedAt, sessionName, serverPid: this.serverPid, serverStartedAt };
			await fs.mkdir(this.dir, { recursive: true });
			await fs.writeFile(this.fileFor(pid), JSON.stringify(entry), 'utf8');
		});
	}

	/**
	 * Drop the record of a child that exited. Never throws.
	 *
	 * @param pid - Child pid
	 * @returns Resolves once the record is gone
	 */
	forget(pid: number | undefined): Promise<void> {
		if (!pid) return Promise.resolve();
		return this.enqueue(() => fs.rm(this.fileFor(pid), { force: true }));
	}

	/**
	 * On shutdown: end every child this server started that is still running.
	 *
	 * @returns What was ended and what was left alone
	 */
	terminateOwn(): Promise<AgentProcessSweep> {
		return this.sweep(async (entry) => entry.serverPid === this.serverPid && entry.serverStartedAt === (await this.startTimeOf(this.serverPid)));
	}

	/**
	 * On start, before any session is resumed: end children left by a server that is gone.
	 *
	 * @returns What was ended and what was left alone
	 */
	reapLeftovers(): Promise<AgentProcessSweep> {
		return this.sweep(async (entry) => {
			if (!this.isAlive(entry.serverPid)) return true;
			const startedAt = await this.startTimeOf(entry.serverPid);
			// Same start time: that server is running. Unreadable: unsure. A different one: the pid was reused.
			return startedAt !== null && startedAt !== entry.serverStartedAt;
		});
	}

	/** End each recorded process that `mayEnd` allows and that is still the recorded one. */
	private async sweep(mayEnd: (entry: AgentProcessRecord) => Promise<boolean>): Promise<AgentProcessSweep> {
		const result: AgentProcessSweep = { ended: [], leftAlone: [] };
		if (this.platform === 'win32') return result;
		await this.queue;
		const names = await fs.readdir(this.dir).catch(() => [] as string[]);
		await Promise.all(
			names.filter((name) => name.endsWith('.json')).map(async (name) => {
				const entry = await this.readRecord(path.join(this.dir, name));
				if (!entry) return;
				const context = { pid: entry.pid, sessionName: entry.sessionName, serverPid: entry.serverPid };
				if (!this.isAlive(entry.pid)) {
					await this.forget(entry.pid);
					return;
				}
				if (!(await mayEnd(entry))) {
					result.leftAlone.push(entry.pid);
					this.logger.info('Agent process left alone: it belongs to a server that is running, or that cannot be checked', context);
					return;
				}
				const startedAt = await this.startTimeOf(entry.pid);
				if (startedAt === null) {
					result.leftAlone.push(entry.pid);
					this.logger.warn('Agent process left alone: its start time cannot be read', context);
					return;
				}
				if (startedAt !== entry.startedAt) {
					// The pid now belongs to some other process.
					await this.forget(entry.pid);
					return;
				}
				if (await this.end(entry.pid)) {
					result.ended.push(entry.pid);
					this.logger.warn('Ended a leftover agent process', context);
					await this.forget(entry.pid);
				} else {
					result.leftAlone.push(entry.pid);
					this.logger.warn('Agent process could not be ended', context);
				}
			}),
		);
		return result;
	}

	/** SIGTERM, then SIGKILL after the grace period. Returns whether the process is gone. */
	private async end(pid: number): Promise<boolean> {
		for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
			try {
				this.kill(pid, signal);
			} catch {
				// Already gone, or not ours to signal; the check below tells which.
			}
			for (let waited = 0; waited < TERM_GRACE_MS; waited += EXIT_POLL_MS) {
				if (!this.isAlive(pid)) return true;
				await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_MS));
			}
		}
		return !this.isAlive(pid);
	}

	private async readRecord(file: string): Promise<AgentProcessRecord | null> {
		try {
			const entry = JSON.parse(await fs.readFile(file, 'utf8')) as AgentProcessRecord;
			const valid = Number.isInteger(entry.pid) && entry.pid > 1 && Number.isInteger(entry.serverPid) && !!entry.startedAt && !!entry.serverStartedAt;
			return valid ? entry : null;
		} catch {
			return null;
		}
	}

	private enqueue(task: () => Promise<void>): Promise<void> {
		this.queue = this.queue.then(task).catch((error) => {
			this.logger.warn('Agent process ledger write failed', { error: error instanceof Error ? error.message : String(error) });
		});
		return this.queue;
	}
}

let instance: AgentProcessLedger | null = null;

/**
 * The server's ledger.
 *
 * @returns The shared instance
 */
export function getAgentProcessLedger(): AgentProcessLedger {
	instance ??= new AgentProcessLedger();
	return instance;
}
