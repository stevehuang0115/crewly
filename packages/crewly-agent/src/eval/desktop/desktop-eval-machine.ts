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
import { parseSkillJson, SKILL_START_TIMEOUT_MS } from './desktop-eval-skill.js';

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

const osa = (...lines: string[]): string | null => {
  const r = runShell(`osascript ${lines.map((l) => `-e ${JSON.stringify(l)}`).join(' ')}`);
  return r.code === 0 ? r.out : null;
};

/**
 * Check the two permissions computer use needs, through the skill's own
 * check-permissions action. It only asks (preflight calls); it never prompts.
 *
 * @param out - Output of check-permissions
 * @returns A reason when either permission is missing or cannot be confirmed
 */
export function missingPermission(out: string): string | null {
  const report = parseSkillJson(out);
  const missing = [
    report?.['screenRecording'] === true ? null : 'Screen Recording',
    report?.['accessibility'] === true ? null : 'Accessibility',
  ].filter((n): n is string => n !== null);
  return missing.length ? `permission missing or not confirmed: ${missing.join(' and ')}` : null;
}

/**
 * Machine that talks to the real desktop (macOS only).
 *
 * @param skillExecute - execute.sh of the skill under test
 * @returns A Machine backed by osascript, pgrep and ps
 */
export function createRealMachine(skillExecute: string): Machine {
  const isAppRunning = (app: string): boolean => runShell(`pgrep -x ${JSON.stringify(app)}`).code === 0;
  return {
    sh: runShell,
    isAppRunning,
    snapshot(): MachineSnapshot {
      const front = osa('tell application "System Events" to get name of first process whose frontmost is true');
      // One title per line: a title may itself contain ", ".
      const wins = osa(
        'tell application "Finder" to set n to name of every Finder window',
        "set AppleScript's text item delimiters to linefeed",
        'n as text',
      );
      const pid = runShell('pgrep -xo Finder');
      const identity =
        pid.code === 0 && pid.out
          ? `${pid.out}@${runShell(`ps -o lstart= -p ${pid.out}`).out}`
          : null;
      const docs = isAppRunning('TextEdit') ? osa('tell application "TextEdit" to count documents') : '0';
      const prev = isAppRunning('Preview') ? osa('tell application "Preview" to count windows') : '0';
      return {
        frontApp: front,
        finderWindows: wins === null ? null : wins === '' ? [] : wins.split('\n'),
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
      const check = runShell(`bash ${JSON.stringify(skillExecute)} '{"action":"check-permissions"}'`, SKILL_START_TIMEOUT_MS);
      const missing = missingPermission(check.out);
      if (missing) return missing;
      // Scorers read app state through System Events.
      if (osa('tell application "System Events" to get name of first process whose frontmost is true') === null) {
        return 'System Events could not be queried';
      }
      return null;
    },
  };
}
