/**
 * Command (stdio) MCP servers: what the owner may ask this machine to run.
 *
 * A custom connection is either an address (streamable HTTP) or a command:
 * a program started on this machine that speaks MCP over its stdin and
 * stdout (`npx -y @modelcontextprotocol/server-filesystem /data`, a Python
 * script, a binary). Its keys go in as environment variables.
 *
 * Rules, all enforced here:
 * - The program is one word found on PATH (`npx`, `uvx`, `python3`) or an
 *   absolute path. It is started with an argument array and **never through
 *   a shell**, so `;`, `|`, `$(…)` and friends in an argument are plain text.
 * - Arguments typed as one line are split on spaces, honouring quotes; no
 *   variable, glob or command substitution happens.
 * - Environment values (and the arguments, which often carry a key too) are
 *   secrets: stored encrypted, never returned by the API, never logged.
 * - The command gets a short list of the backend's own variables (PATH,
 *   HOME, locale, proxy) plus what the owner gave, not the backend's whole
 *   environment.
 *
 * @module services/connector/remote-mcp-command
 */

import * as path from 'path';
import { REMOTE_MCP_CONSTANTS } from '../../constants.js';
import { RemoteMcpValidationError } from './remote-mcp.service.js';

const S = REMOTE_MCP_CONSTANTS.STDIO;

/** A validated command, ready to start. */
export interface RemoteMcpCommandSpec {
  /** Program name (looked up on PATH) or absolute path. */
  command: string;
  /** Arguments, passed as they are. */
  args: string[];
  /** Extra environment variables (secret values). */
  env: Record<string, string>;
}

/** Control characters, NUL included. */
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Validate the program to run.
 *
 * @param raw - `command` from the request
 * @returns The trimmed program name or absolute path
 * @throws RemoteMcpValidationError when it is not one program (never a shell line)
 *
 * @example
 * ```typescript
 * validateCommandProgram('npx');            // 'npx'
 * validateCommandProgram('/usr/bin/python3'); // '/usr/bin/python3'
 * validateCommandProgram('npx -y foo');     // throws: arguments go in `args`
 * ```
 */
export function validateCommandProgram(raw: unknown): string {
  const command = typeof raw === 'string' ? raw.trim() : '';
  if (!command) throw new RemoteMcpValidationError('Give the command to run (the program only, e.g. npx).');
  if (command.length > S.MAX_COMMAND_LENGTH || CONTROL.test(command)) throw new RemoteMcpValidationError('That command is not valid: one program name or path, on one line.');
  if (path.isAbsolute(command)) {
    if (command.split(/[\\/]/).includes('..')) throw new RemoteMcpValidationError('Give the program\'s full path without "..".');
    return command;
  }
  if (S.BARE_COMMAND_PATTERN.test(command)) return command;
  if (/\s/.test(command)) throw new RemoteMcpValidationError('The command is the program only (e.g. npx). Put everything after it in the arguments.');
  throw new RemoteMcpValidationError('The command must be a program name (e.g. npx, uvx, python3) or a full path starting with "/". It is never run through a shell.');
}

/**
 * Split one line of arguments the way a person types them: on spaces, with
 * single or double quotes keeping a part together and a backslash escaping
 * the next character (outside single quotes). Nothing is expanded.
 *
 * @param line - e.g. `-y @scope/server "/Users/me/My Files"`
 * @returns The arguments
 * @throws RemoteMcpValidationError on an unclosed quote
 */
export function splitCommandArgs(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let open = false;
  let quote: '"' | '\'' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < line.length && (line[i + 1] === '"' || line[i + 1] === '\\')) cur += line[++i];
      else cur += ch;
    } else if (ch === '"' || ch === '\'') {
      quote = ch;
      open = true;
    } else if (ch === '\\' && i + 1 < line.length) {
      cur += line[++i];
      open = true;
    } else if (/\s/.test(ch)) {
      if (open || cur) out.push(cur);
      cur = '';
      open = false;
    } else {
      cur += ch;
    }
  }
  if (quote) throw new RemoteMcpValidationError('The arguments have a quote that is never closed.');
  if (open || cur) out.push(cur);
  return out;
}

/**
 * Validate the arguments: an array of strings, or one line to split.
 *
 * @param raw - `args` from the request
 * @returns The arguments (empty when none)
 * @throws RemoteMcpValidationError on anything else (never echoes an argument)
 */
export function validateCommandArgs(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  let args: unknown[];
  if (typeof raw === 'string') {
    if (/[\u0000\r\n]/.test(raw)) throw new RemoteMcpValidationError('The arguments must be on one line.');
    args = splitCommandArgs(raw);
  } else if (Array.isArray(raw)) {
    args = raw;
  } else {
    throw new RemoteMcpValidationError('args must be a list of text values (or one line of text).');
  }
  if (args.length > S.MAX_ARGS) throw new RemoteMcpValidationError(`At most ${S.MAX_ARGS} arguments.`);
  return args.map((a, i) => {
    if (typeof a !== 'string' || a.includes('\u0000') || a.length > S.MAX_ARG_LENGTH) throw new RemoteMcpValidationError(`Argument ${i + 1} is not valid text.`);
    return a;
  });
}

/**
 * Validate environment variables: `{ NAME: 'value' }`.
 *
 * @param raw - `env` from the request
 * @returns The variables (empty when none)
 * @throws RemoteMcpValidationError on a bad name or value (never echoes a value)
 */
export function validateCommandEnv(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RemoteMcpValidationError('env must be an object of NAME → value.');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > S.MAX_ENV) throw new RemoteMcpValidationError(`At most ${S.MAX_ENV} environment variables.`);
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!S.ENV_NAME_PATTERN.test(name)) throw new RemoteMcpValidationError(`"${name.slice(0, 64)}" is not a valid environment variable name (letters, digits and _, not starting with a digit).`);
    if (typeof value !== 'string' || value.includes('\u0000') || value.length > S.MAX_ENV_VALUE_LENGTH) throw new RemoteMcpValidationError(`${name} needs a text value.`);
    out[name] = value;
  }
  return out;
}

/**
 * Validate a whole command.
 *
 * @param input - `{ command, args?, env? }`
 * @returns The spec
 * @throws RemoteMcpValidationError on anything unusable
 */
export function validateRemoteMcpCommand(input: { command?: unknown; args?: unknown; env?: unknown }): RemoteMcpCommandSpec {
  return { command: validateCommandProgram(input.command), args: validateCommandArgs(input.args), env: validateCommandEnv(input.env) };
}

/**
 * The environment a command is started with: the short inherited list, then
 * the owner's variables on top.
 *
 * @param env - The owner's variables
 * @param base - The backend's environment (tests)
 * @returns The child's environment
 */
export function commandEnvironment(env: Record<string, string>, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of S.INHERITED_ENV) {
    const value = base[name];
    if (typeof value === 'string') out[name] = value;
  }
  return { ...out, ...env };
}

/**
 * The program's name without its directory, for display and logs.
 *
 * @param command - Program name or path
 * @returns e.g. `npx`, `python3`
 */
export function commandProgramName(command: string): string {
  return command.split(/[\\/]/).filter(Boolean).pop() ?? command;
}

/**
 * The secrets of a command, for scrubbing a message before it is shown: its
 * environment values. (Arguments are not scrubbed: the program's own error
 * usually quotes them, and that is what tells the owner what to fix.)
 *
 * @param spec - The command
 * @returns Values to hide
 */
export function commandSecrets(spec: Pick<RemoteMcpCommandSpec, 'env'>): string[] {
  return Object.values(spec.env);
}
