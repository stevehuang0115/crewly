/**
 * Isolation for benchmark runs.
 *
 * Runs use `--dangerously-skip-permissions`, so the agent gets a fake HOME, a
 * short PATH with the fake commands first, no variables from the calling
 * session, and on macOS a `sandbox-exec` profile. What this does NOT cover:
 * reads outside the real HOME and the bench directory, the login keychain (the
 * CLI needs it to sign in), unix-domain sockets, and local services that start
 * after the run set began.
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const SYSTEM_PATH = ['/usr/bin', '/bin'];

/** How a run was isolated; recorded in every result. */
export type IsolationMode = 'sandbox-exec' | 'env-only';

/** Directories of one run. Only `root` is writable inside the sandbox. */
export interface RunDirs {
  root: string;
  home: string;
  tmp: string;
  work: string;
  /** Fake Crewly install: skills and `bin/` commands. */
  tools: string;
  /** File the fakes append their calls to. */
  calls: string;
}

/**
 * Create the directory that holds all run directories.
 *
 * @returns Its real path (the sandbox matches real paths only)
 */
export async function createBenchBase(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), 'crewly-bench-')));
}

/**
 * Create the directories of one run, with the keychain linked into the fake
 * HOME so the CLI can still sign in.
 *
 * @param base - Bench base directory
 * @param name - Unique run name
 * @param realHome - The user's real HOME
 * @returns The run directories
 */
export async function createRunDirs(base: string, name: string, realHome: string): Promise<RunDirs> {
  const root = join(base, name);
  const dirs: RunDirs = {
    root,
    home: join(root, 'home'),
    tmp: join(root, 'tmp'),
    work: join(root, 'work'),
    tools: join(root, 'tools'),
    calls: join(root, 'calls.log'),
  };
  for (const dir of [join(dirs.home, 'Library'), dirs.tmp, dirs.work, dirs.tools]) {
    await mkdir(dir, { recursive: true });
  }
  const keychains = join(realHome, 'Library', 'Keychains');
  if (existsSync(keychains)) await symlink(keychains, join(dirs.home, 'Library', 'Keychains'));
  return dirs;
}

/**
 * Environment of the agent: built from nothing, never copied from the caller.
 *
 * @param dirs - Run directories
 * @param user - Login name, which the keychain lookup needs
 * @param nodeBin - Directory of the node binary, for tasks that run tests
 * @returns The complete environment
 */
export function buildEnv(dirs: RunDirs, user: string, nodeBin: string): NodeJS.ProcessEnv {
  return {
    PATH: [join(dirs.tools, 'bin'), nodeBin, ...SYSTEM_PATH].join(':'),
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
    USER: user,
    LOGNAME: user,
    SHELL: '/bin/bash',
    TERM: 'dumb',
    FORCE_COLOR: '0',
  };
}

/** Paths the profile is built from; all must be real paths. */
export interface ProfileInput {
  realHome: string;
  runRoot: string;
  benchBase: string;
  /** Extra paths the agent may read inside the real HOME (CLI and node). */
  readable: string[];
  /** Paths the agent must never read, e.g. the checkers. */
  hidden: string[];
  network: NetworkInput;
}

/** What the sandbox blocks and allows on the network. */
export interface NetworkInput {
  /** Localhost ports already serving something when the run set started. */
  busyPorts: number[];
  /** Port of the proxy that only reaches the model API; 0 for none. */
  proxyPort: number;
}

/** @returns the path as a sandbox string literal. */
const quote = (path: string): string => JSON.stringify(path);

/**
 * Build the `sandbox-exec` profile. Later rules win over earlier ones.
 *
 * @param input - The paths involved
 * @returns Profile source
 */
export function buildProfile(input: ProfileInput): string {
  const { realHome, runRoot, benchBase, readable, hidden, network } = input;
  const subpaths = (paths: string[]): string => paths.map((p) => `(subpath ${quote(p)})`).join(' ');
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-read-data ${subpaths([realHome, benchBase])})`,
    `(allow file-read-data ${subpaths([...readable, join(realHome, 'Library', 'Keychains'), runRoot])})`,
    ...(hidden.length > 0 ? [`(deny file-read-data ${subpaths(hidden)})`] : []),
    '(deny file-write*)',
    `(allow file-write* ${subpaths([runRoot, '/dev'])} (regex #"^/private/tmp/claude-"))`,
    ...networkRules(network),
    '',
  ].join('\n');
}

/**
 * Nothing outside this machine, and no local service that was already running
 * (the live backend among them). Ports a test opens itself stay reachable.
 *
 * @param input - Busy ports and the proxy port
 * @returns Profile rules; later ones win
 */
export function networkRules({ busyPorts, proxyPort }: NetworkInput): string[] {
  return [
    '(deny network-outbound (remote ip "*:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
    ...busyPorts.map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`),
    ...(proxyPort > 0 ? [`(allow network-outbound (remote ip "localhost:${proxyPort}"))`] : []),
  ];
}

/**
 * Profile for running a task's checks: they may execute code the agent wrote,
 * so they cannot write outside the run or reach localhost, but may read.
 *
 * @param runRoot - Real path of the run directory
 * @returns Profile source
 */
export function buildCheckProfile(runRoot: string, busyPorts: number[]): string {
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath ${quote(runRoot)}) (subpath "/dev"))`,
    ...networkRules({ busyPorts, proxyPort: 0 }),
    '',
  ].join('\n');
}

/**
 * Pick the isolation mode for this machine.
 *
 * @param allowUnsandboxed - Accept env-only isolation where there is no sandbox
 * @returns The mode
 * @throws When there is no `sandbox-exec` and that was not accepted
 */
export function chooseIsolation(allowUnsandboxed: boolean): IsolationMode {
  if (process.platform === 'darwin' && existsSync(SANDBOX_EXEC)) return 'sandbox-exec';
  if (allowUnsandboxed) return 'env-only';
  throw new Error('No sandbox-exec on this machine; pass --allow-unsandboxed only inside a disposable VM.');
}

/**
 * @param mode - Isolation mode
 * @param profilePath - File holding the profile
 * @returns Command and arguments to put in front of a command
 */
export function sandboxWrapper(mode: IsolationMode, profilePath: string): string[] {
  return mode === 'sandbox-exec' ? [SANDBOX_EXEC, '-f', profilePath] : [];
}

/** @returns the directory holding the node binary. */
export const nodeBinDir = (): string => dirname(process.execPath);
