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
 *   crewly keysync restore-replaced [--list] [--yes]
 *   crewly keysync sync
 *
 * Talks to the local backend; key values never appear in the output.
 *
 * @module cli/commands/keysync
 */

import { brandText } from '../../../config/brand.js';
import chalk from 'chalk';
import axios from 'axios';
import { DEFAULT_WEB_PORT } from '../constants.js';

/**
 * The local backend's URL: `WEB_PORT` (the setting every other crewly command
 * uses) or the default port. A `WEB_PORT` that is set but not a valid port is an
 * error, never a silent fall back to the default: that would send an isolated
 * home's command to a different, live backend.
 *
 * @param env - Environment (tests inject one)
 * @returns `http://localhost:<port>`
 * @throws Error when `WEB_PORT` is set to something that is not a port number
 */
export function backendUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.WEB_PORT;
  if (raw === undefined || raw === '') return `http://localhost:${DEFAULT_WEB_PORT}`;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1 || port > 65535) throw new Error(`WEB_PORT is "${raw}", which is not a port number (1-65535). Unset it to use the default port ${DEFAULT_WEB_PORT}.`);
  return `http://localhost:${port}`;
}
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
  approvedByRemoved?: string[];
  circleHint?: 'none' | 'started-elsewhere';
}

/** One replaced value as the API lists it: names and dates only. */
export interface ReplacedItem {
  id: string;
  provider: string;
  scope: 'global' | 'runtime' | 'skill';
  name?: string;
  replacedAt: string;
  expiresAt: string;
}

const STATE_TEXT: Record<KeysyncStatusData['state'], string> = {
  off: 'off (run: crewly keysync enable)',
  waiting: 'waiting for approval on one of your other machines',
  active: 'on',
  'circle-changed': 'NOT TRUSTED: this account\'s sync circle changed. Sync is stopped; turn it off and on again only if you expect this.',
  revoked: 'this machine was removed from the circle',
};

async function call<T = KeysyncStatusData>(method: 'get' | 'post', path: string, body?: unknown): Promise<T | undefined> {
  try {
    const url = `${backendUrl()}${KEYSYNC_API}${path}`;
    const res = method === 'get'
      ? await axios.get(url, { timeout: API_TIMEOUT_MS })
      : await axios.post(url, body ?? {}, { timeout: API_TIMEOUT_MS });
    return res.data?.data as T | undefined;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ECONNREFUSED') {
        console.log(chalk.red(brandText('  ✗ Crewly is not running. Start it with: crewly start')));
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
    // a waiting machine's fingerprint is never printed here: the owner reads it on THAT machine's screen
    const fp = m.state === 'pending' ? '' : ` ${m.fingerprint}`;
    console.log(`    - ${m.deviceName} [${tag}${m.isGenesis ? ', first' : ''}]${fp}  id ${m.machineId}`);
  }
  const pending = s.machines.filter((m) => m.state === 'pending');
  if (pending.length > 0) {
    console.log(chalk.yellow('  Waiting for your approval. Read the fingerprint on that machine\'s own screen, then:'));
    for (const m of pending) console.log(chalk.gray(`    crewly keysync approve ${m.machineId} --fingerprint <the fingerprint shown on ${m.deviceName}>`));
  }
  if (s.lastSyncAt) console.log(`  Last sync:   ${chalk.gray(s.lastSyncAt)}`);
  if (s.lastUpdatedFrom) console.log(`  Last change received from ${s.lastUpdatedFrom.deviceName} at ${s.lastUpdatedFrom.at}`);
  if (s.circleHint === 'started-elsewhere') console.log(chalk.yellow('  Another machine already started key sync. Finish it there, or run `crewly keysync leave` on every machine and turn it on again.'));
  for (const id of s.approvedByRemoved ?? []) {
    const m = s.machines.find((x) => x.machineId === id);
    console.log(chalk.yellow(`  ${m?.deviceName ?? id} was approved by a machine that was removed. Remove it if you do not recognise it: crewly keysync revoke ${id}`));
  }
  if (s.updatesMissing) console.log(chalk.yellow('  Some updates are missing; a full copy is requested automatically.'));
  if (s.replacedCount > 0) console.log(chalk.gray(`  ${s.replacedCount} local key(s) were replaced when this machine joined; they are kept for 7 days. To get them back: crewly keysync restore-replaced`));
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

/** Where a replaced value lived, for people: `openai (global)`, `openai (runtime codex)`. */
const labelOf = (r: ReplacedItem): string => `${r.provider} (${r.scope === 'global' ? 'global' : `${r.scope} ${r.name ?? ''}`.trim()})`;

/** Read one answer from the terminal. */
async function askLine(question: string): Promise<string> {
  const { createInterface } = await import('readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/**
 * `crewly keysync restore-replaced [--list] [--yes]`: list the local values a
 * join replaced (provider and dates only) and put chosen ones back as normal
 * edits, which then sync to the other machines.
 *
 * @param options - `list` prints only; `yes` skips the confirmation
 * @param ask - Question prompt (tests inject one)
 */
export async function keysyncRestoreReplacedCommand(options: { list?: boolean; yes?: boolean } = {}, ask: (q: string) => Promise<string> = askLine): Promise<void> {
  const items = await call<ReplacedItem[]>('get', '/replaced');
  if (!items) return;
  if (items.length === 0) {
    console.log('  Nothing to restore: no replaced values are kept.');
    return;
  }
  console.log(`  Replaced when this machine joined (kept until ${items.map((i) => i.expiresAt).sort()[0].slice(0, 10)} at the earliest):`);
  items.forEach((it, i) => console.log(`    ${i + 1}. ${labelOf(it)}  replaced ${it.replacedAt.slice(0, 16).replace('T', ' ')}`));
  if (options.list) return;
  const answer = (await ask('  Restore which? (numbers like 1,3, "all", or empty to cancel): ')).toLowerCase();
  if (!answer) { console.log('  Cancelled.'); return; }
  const picks = answer === 'all' ? items : answer.split(/[\s,]+/).map((n) => items[Number(n) - 1]).filter((x): x is ReplacedItem => !!x);
  if (picks.length === 0) {
    console.log(chalk.red('  ✗ No valid choice.'));
    process.exitCode = 1;
    return;
  }
  if (!options.yes) {
    const ok = (await ask(`  Restore ${picks.map(labelOf).join(', ')}? This also replaces the value on your other machines. (y/N) `)).toLowerCase();
    if (ok !== 'y' && ok !== 'yes') { console.log('  Cancelled.'); return; }
  }
  const r = await call<{ restored: number }>('post', '/restore-replaced', { ids: picks.map((p) => p.id) });
  if (r) console.log(chalk.green(`  ✓ Restored ${r.restored} value(s).`));
}
