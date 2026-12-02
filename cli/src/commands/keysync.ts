/**
 * `crewly keysync` — Settings API key sync across this account's machines
 * (CREW-1393, specs/2026-12-02-settings-key-sync.md).
 *
 *   crewly keysync status
 *   crewly keysync enable
 *   crewly keysync approve <machineId> --fingerprint <XXXX-XXXX-XXXX-XXXX>
 *   crewly keysync reject <machineId>
 *   crewly keysync revoke <machineId>
 *   crewly keysync leave
 *   crewly keysync sync
 *
 * Talks to the local backend; key values never appear in the output.
 *
 * @module cli/commands/keysync
 */

import chalk from 'chalk';
import axios from 'axios';
import { DEFAULT_WEB_PORT } from '../constants.js';

const BACKEND_URL = `http://localhost:${DEFAULT_WEB_PORT}`;
const KEYSYNC_API = '/api/keysync';
const API_TIMEOUT_MS = 30_000;

/** One machine as the status endpoint returns it. */
interface MachineView {
  machineId: string;
  deviceName: string;
  state: 'this-machine' | 'trusted' | 'pending' | 'revoked';
  fingerprint: string;
  lastSeenAt?: string;
  isGenesis: boolean;
}

/** The status endpoint's data. */
export interface KeysyncStatusData {
  state: 'off' | 'waiting' | 'active' | 'circle-changed' | 'revoked';
  fingerprint?: string;
  genesis?: { deviceName: string; fingerprint: string };
  machines: MachineView[];
  lastSyncAt?: string;
  lastError?: string;
  updatesMissing: boolean;
  replacedCount: number;
  lastUpdatedFrom?: { deviceName: string; at: string };
}

const STATE_TEXT: Record<KeysyncStatusData['state'], string> = {
  off: 'off (run: crewly keysync enable)',
  waiting: 'waiting for approval on one of your other machines',
  active: 'on',
  'circle-changed': 'NOT TRUSTED: this account\'s sync circle changed. Sync is stopped; turn it off and on again only if you expect this.',
  revoked: 'this machine was removed from the circle',
};

async function call(method: 'get' | 'post', path: string, body?: unknown): Promise<KeysyncStatusData | undefined> {
  try {
    const url = `${BACKEND_URL}${KEYSYNC_API}${path}`;
    const res = method === 'get'
      ? await axios.get(url, { timeout: API_TIMEOUT_MS })
      : await axios.post(url, body ?? {}, { timeout: API_TIMEOUT_MS });
    return res.data?.data as KeysyncStatusData | undefined;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ECONNREFUSED') {
        console.log(chalk.red('  ✗ Crewly is not running. Start it with: crewly start'));
      } else {
        console.log(chalk.red(`  ✗ ${error.response?.data?.error ?? error.message}`));
      }
    } else {
      console.log(chalk.red(`  ✗ ${error instanceof Error ? error.message : String(error)}`));
    }
    process.exitCode = 1;
    return undefined;
  }
}

/**
 * Print a status the way the owner needs it: state, fingerprints to compare, machines.
 *
 * @param s - Status data
 */
export function printStatus(s: KeysyncStatusData): void {
  console.log(`  Key sync:    ${s.state === 'active' ? chalk.green(STATE_TEXT[s.state]) : chalk.yellow(STATE_TEXT[s.state])}`);
  if (s.fingerprint) console.log(`  This machine's fingerprint: ${chalk.white(s.fingerprint)}`);
  if (s.genesis) console.log(`  First machine of the circle: ${s.genesis.deviceName} (${s.genesis.fingerprint})`);
  for (const m of s.machines) {
    const tag = m.state === 'this-machine' ? 'this machine' : m.state;
    console.log(`    - ${m.deviceName} [${tag}${m.isGenesis ? ', first' : ''}] ${m.fingerprint}  id ${m.machineId}`);
  }
  const pending = s.machines.filter((m) => m.state === 'pending');
  if (pending.length > 0) {
    console.log(chalk.yellow('  Waiting for your approval. Compare the fingerprint with the one on that machine\'s screen, then:'));
    for (const m of pending) console.log(chalk.gray(`    crewly keysync approve ${m.machineId} --fingerprint ${m.fingerprint}   # only if they match`));
  }
  if (s.lastSyncAt) console.log(`  Last sync:   ${chalk.gray(s.lastSyncAt)}`);
  if (s.lastUpdatedFrom) console.log(`  Last change received from ${s.lastUpdatedFrom.deviceName} at ${s.lastUpdatedFrom.at}`);
  if (s.updatesMissing) console.log(chalk.yellow('  Some updates are missing; a full copy is requested automatically.'));
  if (s.replacedCount > 0) console.log(chalk.gray(`  ${s.replacedCount} local key(s) were replaced when this machine joined; they are kept for 7 days.`));
  if (s.lastError) console.log(chalk.red(`  Last error:  ${s.lastError}`));
}

/** `crewly keysync status` */
export async function keysyncStatusCommand(): Promise<void> {
  const s = await call('get', '/status');
  if (s) printStatus(s);
}

/** `crewly keysync enable` */
export async function keysyncEnableCommand(): Promise<void> {
  const s = await call('post', '/enable');
  if (!s) return;
  console.log(chalk.green('  ✓ Key sync turned on for this machine.'));
  printStatus(s);
}

/** `crewly keysync sync` */
export async function keysyncSyncCommand(): Promise<void> {
  const s = await call('post', '/sync');
  if (s) printStatus(s);
}

/**
 * `crewly keysync approve <machineId> --fingerprint <fp>`
 *
 * @param machineId - The pending machine
 * @param options - `fingerprint` read on the other machine's screen
 */
export async function keysyncApproveCommand(machineId: string, options: { fingerprint?: string }): Promise<void> {
  if (!options.fingerprint) {
    console.log(chalk.red('  ✗ Give the fingerprint shown on the other machine: --fingerprint XXXX-XXXX-XXXX-XXXX'));
    console.log(chalk.gray('    Run `crewly keysync status` to see waiting machines.'));
    process.exitCode = 1;
    return;
  }
  const s = await call('post', '/approve', { machineId, fingerprint: options.fingerprint });
  if (s) {
    console.log(chalk.green(`  ✓ Approved ${machineId}. Your keys are on their way to it.`));
    printStatus(s);
  }
}

/**
 * `crewly keysync reject <machineId>`
 *
 * @param machineId - The pending machine
 */
export async function keysyncRejectCommand(machineId: string): Promise<void> {
  if (await call('post', '/reject', { machineId })) console.log(chalk.green(`  ✓ Rejected ${machineId} (blocked for 24 hours).`));
}

/**
 * `crewly keysync revoke <machineId>`
 *
 * @param machineId - The machine to remove from the circle
 */
export async function keysyncRevokeCommand(machineId: string): Promise<void> {
  const s = await call('post', '/revoke', { machineId });
  if (!s) return;
  console.log(chalk.green(`  ✓ Revoked ${machineId}. It receives nothing new.`));
  console.log(chalk.yellow('  Keys that machine already holds cannot be recalled: rotate the provider keys you synced (Anthropic, OpenAI, Gemini, DeepSeek) at the provider.'));
}

/** `crewly keysync leave` */
export async function keysyncLeaveCommand(): Promise<void> {
  if (await call('post', '/leave')) console.log(chalk.green('  ✓ Key sync is off on this machine. Your local keys were not touched.'));
}
