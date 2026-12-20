/** Resolve a command to an absolute path, since bench runs use their own PATH. */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * @param name - Command name
 * @returns Its absolute path
 * @throws When it is not on PATH
 */
export async function which(name: string): Promise<string> {
  const path = (await run('/usr/bin/which', [name])).stdout.trim();
  if (!path) throw new Error(`${name} is not on PATH`);
  return path;
}
