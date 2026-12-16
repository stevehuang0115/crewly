/**
 * The real-machine side of the desktop eval: shell, snapshot, preflight.
 * Everything here is read-only apart from running a task's own
 * setup/verify/teardown. It never touches system settings or permission
 * prompts; a missing permission surfaces as a failed preflight.
 *
 * @module eval/desktop/desktop-eval-machine
 */

import { spawnSync } from 'node:child_process';
import type { MachineSnapshot } from './desktop-eval-types.js';

/** Seam the runner uses so tests can supply a fake machine. */
export interface Machine {
  /** Run a shell command; never throws. */
  sh(cmd: string, timeoutMs?: number): { code: number; out: string };
  /** Read the facts scorers need. Fields that cannot be read are null. */
  snapshot(): MachineSnapshot;
  /** Is this app currently running? */
  isAppRunning(app: string): boolean;
  /** Returns a reason when the desktop cannot be driven, else null. */
  preflight(): string | null;
}

/** Default timeout for one machine command. */
export const MACHINE_CMD_TIMEOUT_MS = 20_000;

/**
 * Run a shell command through zsh.
 *
 * @param cmd - Command line
 * @param timeoutMs - Kill after this long
 * @returns Exit code (1 when killed) and combined output
 */
export function runShell(cmd: string, timeoutMs = MACHINE_CMD_TIMEOUT_MS): { code: number; out: string } {
  const r = spawnSync('/bin/zsh', ['-c', cmd], { encoding: 'utf8', timeout: timeoutMs });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

const osa = (script: string): string | null => {
  const r = runShell(`osascript -e ${JSON.stringify(script)}`);
  return r.code === 0 ? r.out : null;
};

/**
 * Machine that talks to the real desktop (macOS only).
 *
 * @returns A Machine backed by osascript, pgrep and ps
 */
export function createRealMachine(): Machine {
  const isAppRunning = (app: string): boolean => runShell(`pgrep -x ${JSON.stringify(app)}`).code === 0;
  return {
    sh: runShell,
    isAppRunning,
    snapshot(): MachineSnapshot {
      const front = osa('tell application "System Events" to get name of first process whose frontmost is true');
      const wins = osa('tell application "Finder" to get name of every Finder window');
      const pid = runShell('pgrep -xo Finder');
      const identity =
        pid.code === 0 && pid.out
          ? `${pid.out}@${runShell(`ps -o lstart= -p ${pid.out}`).out}`
          : null;
      const docs = isAppRunning('TextEdit') ? osa('tell application "TextEdit" to count documents') : '0';
      const prev = isAppRunning('Preview') ? osa('tell application "Preview" to count windows') : '0';
      return {
        frontApp: front,
        finderWindows: wins === null ? null : wins === '' ? [] : wins.split(', '),
        finderIdentity: identity,
        textEditDocs: docs === null ? null : Number(docs),
        previewWindows: prev === null ? null : Number(prev),
      };
    },
    preflight(): string | null {
      if (process.platform !== 'darwin') return 'desktop eval runs on macOS only';
      if (runShell('ioreg -n Root -d1 -a | grep -A1 CGSSessionScreenIsLocked | grep -q true').code === 0) {
        return 'screen is locked';
      }
      if (osa('tell application "System Events" to get name of first process whose frontmost is true') === null) {
        return 'Accessibility permission missing (System Events could not be queried)';
      }
      return null;
    },
  };
}
