/**
 * The name this command line was run by.
 *
 * The same program is installed under two names: `crewly`, the first one, and
 * `for1`. Help and usage lines show the one the person typed, so what they
 * read matches what they ran. Anything else (a dev run through `node` or
 * `tsx`, a renamed link) shows the first name.
 *
 * @module cli/utils/command-name
 */

import path from 'path';

/** The names the program is installed under; the first is the default. */
export const COMMAND_NAMES = ['crewly', 'for1'] as const;

/** A name the program can be run by. */
export type CommandName = (typeof COMMAND_NAMES)[number];

/**
 * The command name behind a run.
 *
 * @param argv1 - The script path Node was started with (`process.argv[1]`)
 * @returns The installed name it was run by, else the first name
 */
export function commandNameOf(argv1: string | undefined): CommandName {
	// Windows shims end in .cmd / .ps1 / .exe; a dev run ends in .js / .ts.
	const base = path.basename(String(argv1 ?? '').replace(/\\/g, '/')).replace(/\.(cmd|ps1|exe|js|cjs|mjs|ts)$/i, '').toLowerCase();
	return (COMMAND_NAMES as readonly string[]).includes(base) ? (base as CommandName) : COMMAND_NAMES[0];
}
