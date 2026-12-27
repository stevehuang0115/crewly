/**
 * AgentProcessLedger (CREW-2018). Every process here is started by the test.
 */

import { spawn, ChildProcess } from 'child_process';
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { AgentProcessLedger, readProcessStartTime, type AgentProcessLedgerDeps } from './agent-process-ledger.js';

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('AgentProcessLedger', () => {
	let dir: string;
	const children: ChildProcess[] = [];

	/** A stand-in process that runs until it is signalled. */
	const start = async (): Promise<ChildProcess> => {
		const child = spawn('sleep', ['60'], { stdio: 'ignore' });
		children.push(child);
		await new Promise((resolve) => child.once('spawn', resolve));
		return child;
	};
	const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;
	const ledger = (deps: AgentProcessLedgerDeps = {}): AgentProcessLedger => new AgentProcessLedger({ dir, ...deps });

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), 'agent-processes-'));
	});

	afterEach(() => {
		for (const child of children.splice(0)) if (!exited(child)) child.kill('SIGKILL');
		rmSync(dir, { recursive: true, force: true });
	});

	it('ends a child left by a server that is gone', async () => {
		const server = await start();
		const agent = await start();
		await ledger({ serverPid: server.pid }).record(agent.pid, 'dev-sam');
		server.kill('SIGKILL');
		await new Promise((resolve) => server.once('exit', resolve));

		const result = await ledger().reapLeftovers();

		expect(result.ended).toEqual([agent.pid]);
		expect(readdirSync(dir)).toEqual([]);
	});

	it('leaves the child of another running server alone', async () => {
		const server = await start();
		const agent = await start();
		await ledger({ serverPid: server.pid }).record(agent.pid, 'dev-sam');

		const result = await ledger().reapLeftovers();

		expect(result).toEqual({ ended: [], leftAlone: [agent.pid] });
		expect(exited(agent)).toBe(false);
	});

	it('leaves a process that only reuses a recorded pid alone', async () => {
		const stranger = await start();
		writeFileSync(
			path.join(dir, `${stranger.pid}.json`),
			JSON.stringify({ pid: stranger.pid, startedAt: 'Mon Jan  1 00:00:00 2001', sessionName: 'x', serverPid: 999_999_999, serverStartedAt: 'x' }),
		);

		const result = await ledger().reapLeftovers();

		expect(result.ended).toEqual([]);
		expect(exited(stranger)).toBe(false);
		expect(readdirSync(dir)).toEqual([]);
	});

	it('leaves a process alone when its start time cannot be read', async () => {
		const server = await start();
		const agent = await start();
		await ledger({ serverPid: server.pid }).record(agent.pid, 'dev-sam');

		const unsure = ledger({ isAlive: (pid) => pid === agent.pid, startTimeOf: async () => null });

		expect(await unsure.reapLeftovers()).toEqual({ ended: [], leftAlone: [agent.pid] });
		expect(exited(agent)).toBe(false);
	});

	it('never touches a process that is not in the ledger', async () => {
		const person = await start();

		expect(await ledger().reapLeftovers()).toEqual({ ended: [], leftAlone: [] });
		expect(exited(person)).toBe(false);
	});

	it('terminateOwn ends only the children of this server', async () => {
		const otherServer = await start();
		const mine = await start();
		const theirs = await start();
		await ledger().record(mine.pid, 'dev-mine');
		await ledger({ serverPid: otherServer.pid }).record(theirs.pid, 'dev-theirs');

		const result = await ledger().terminateOwn();

		expect(result.ended).toEqual([mine.pid]);
		expect(exited(theirs)).toBe(false);
	});

	it('forget removes the record, and Windows records nothing', async () => {
		const agent = await start();
		const own = ledger();
		void own.record(agent.pid, 'dev-sam');
		await own.forget(agent.pid);
		await ledger({ platform: 'win32' }).record(agent.pid, 'dev-sam');

		expect(readdirSync(dir)).toEqual([]);
	});

	it('reads a stable start time', async () => {
		expect(await readProcessStartTime(process.pid)).toBe(await readProcessStartTime(process.pid));
	});
});
