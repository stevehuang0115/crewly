/**
 * Log every call into the computer-use skill where it happens. The agent is
 * given a copy of the skill whose execute.sh is a wrapper around the real one,
 * so reading SKILL.md is not a desktop action, and two calls in one shell
 * command (or a loop) count as two or more.
 *
 * @module eval/desktop/desktop-eval-recorder
 */

import { cpSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseSkillJson } from './desktop-eval-skill.js';
import type { Invocation, Recorder } from './desktop-eval-types.js';

/** How long the wrapper lets the screen settle before the after-call probe. */
export const PROBE_SETTLE_SECONDS = 0.5;

/** Quote a value for bash. */
const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The wrapper script the agent runs instead of the real execute.sh.
 *
 * @param stateDir - Where calls are logged
 * @param realExecute - The real execute.sh
 * @returns Bash source
 */
export function wrapperScript(stateDir: string, realExecute: string): string {
  return `#!/bin/bash
# Logs each call for the desktop eval, then runs the real skill.
STATE=${quote(stateDir)}
REAL=${quote(realExecute)}
if [ $# -eq 0 ]; then set -- "$(cat)"; fi
E="$(mktemp -d "$STATE/calls/XXXXXXXX")"
case "$1" in
  @*) cat "\${1#@}" > "$E/input" 2>/dev/null ;;
  *) printf '%s' "$1" > "$E/input" ;;
esac
[ -f "$STATE/probe.sh" ] && bash "$STATE/probe.sh" > "$E/probe-before" 2>/dev/null
bash "$REAL" "$@" > "$E/output"
CODE=$?
if [ -f "$STATE/probe.sh" ]; then
  sleep ${PROBE_SETTLE_SECONDS}
  bash "$STATE/probe.sh" > "$E/probe-after" 2>/dev/null
fi
printf '%s' "$CODE" > "$E/code"
basename "$E" >> "$STATE/index"
cat "$E/output"
exit $CODE
`;
}

/** Read a file, or null when it does not exist. */
const maybe = (p: string): string | null => (existsSync(p) ? readFileSync(p, 'utf8') : null);

/**
 * Turn one logged call directory into a record.
 *
 * @param dir - Call directory
 * @returns The invocation
 */
function readCall(dir: string): Invocation {
  const input = maybe(join(dir, 'input')) ?? '';
  const parsed = parseSkillJson(input);
  const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return {
    action: text(parsed?.action),
    key: text(parsed?.key),
    input,
    output: parseSkillJson(maybe(join(dir, 'output')) ?? ''),
    code: Number(maybe(join(dir, 'code')) ?? 1),
    probeBefore: maybe(join(dir, 'probe-before'))?.trim() ?? null,
    probeAfter: maybe(join(dir, 'probe-after'))?.trim() ?? null,
  };
}

/**
 * Build the recording copy of a skill.
 *
 * @param realSkillDir - The resolved skill to wrap
 * @returns A recorder whose `dir` is what the agent should use
 */
export function createRecorder(realSkillDir: string): Recorder {
  const real = resolve(realSkillDir);
  const root = mkdtempSync(join(tmpdir(), 'crewly-eval-'));
  const dir = join(root, 'computer-use');
  const state = join(root, 'state');
  cpSync(real, dir, {
    recursive: true,
    filter: (src) => src === real || !['execute.sh', 'tests'].includes(basename(src)),
  });
  writeFileSync(join(dir, 'execute.sh'), wrapperScript(state, join(real, 'execute.sh')));
  chmodSync(join(dir, 'execute.sh'), 0o755);
  const reset = (probeCmd?: string): void => {
    rmSync(state, { recursive: true, force: true });
    mkdirSync(join(state, 'calls'), { recursive: true });
    if (probeCmd) writeFileSync(join(state, 'probe.sh'), probeCmd);
  };
  reset();
  return {
    dir,
    reset,
    read: () =>
      (maybe(join(state, 'index')) ?? '')
        .split('\n')
        .filter(Boolean)
        .map((name) => readCall(join(state, 'calls', name))),
  };
}
