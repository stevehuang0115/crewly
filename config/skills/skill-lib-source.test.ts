import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';

/**
 * Guard: a skill script that calls a helper defined in `_common/lib.sh`
 * must source `lib.sh` first. Five marketplace skills once called
 * `read_json_input` without sourcing it and stopped at line 5 with
 * "command not found" (CREW-1687).
 */

const SKILLS_ROOT = __dirname;
const LIB_PATH = path.join(SKILLS_ROOT, '_common', 'lib.sh');

/** Helpers named like real commands (`jq`, `curl`) are wrappers; a bare call is fine without lib.sh. */
const WRAPPER_NAMES = new Set(['jq', 'curl']);

/** Names of the helper functions lib.sh defines, minus the wrappers above. */
export function libHelperNames(libSource: string): string[] {
	const names: string[] = [];
	for (const m of libSource.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\(\)/gm)) {
		if (!WRAPPER_NAMES.has(m[1])) names.push(m[1]);
	}
	return names;
}

/** Every `execute.sh` under the skills tree. */
export function listExecuteScripts(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (entry === 'node_modules') continue;
		const full = path.join(dir, entry);
		if (statSync(full).isDirectory()) found.push(...listExecuteScripts(full));
		else if (entry === 'execute.sh') found.push(full);
	}
	return found;
}

/** Code lines only: comments and blank lines dropped. */
function codeLines(source: string): string[] {
	return source.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
}

/** True when the script sources a `lib.sh` (`source` or `.`). */
export function sourcesLib(source: string): boolean {
	return codeLines(source).some((l) => /^\s*(source|\.)\s+.*lib\.sh/.test(l));
}

/** Helpers a script calls as a command (first word of a line or after `$(`, `|`, `&&`, `||`, `;`, `!`). */
export function calledHelpers(source: string, helpers: string[]): string[] {
	const used = new Set<string>();
	// A script that defines its own helper of the same name does not need lib.sh for it.
	const ownFunctions = new Set([...source.matchAll(/^\s*(?:function\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(\)/gm)].map((m) => m[1]));
	for (const line of codeLines(source)) {
		for (const h of helpers) {
			if (ownFunctions.has(h)) continue;
			const re = new RegExp(`(^|[\\s$(|&;!{])${h}(\\s|$|\\)|;|")`);
			if (re.test(line)) used.add(h);
		}
	}
	return [...used];
}

describe('skill scripts source lib.sh before using its helpers', () => {
	const helpers = libHelperNames(readFileSync(LIB_PATH, 'utf8'));
	const scripts = listExecuteScripts(SKILLS_ROOT);

	it('finds lib.sh helpers and skill scripts to check (never passes on an empty set)', () => {
		expect(helpers).toContain('read_json_input');
		expect(scripts.length).toBeGreaterThan(0);
	});

	it('every script that calls a helper sources lib.sh', () => {
		const offenders: string[] = [];
		let checked = 0;
		for (const script of scripts) {
			checked += 1;
			const source = readFileSync(script, 'utf8');
			const used = calledHelpers(source, helpers);
			if (used.length > 0 && !sourcesLib(source)) {
				offenders.push(`${path.relative(SKILLS_ROOT, script)} calls ${used.join(', ')} without sourcing lib.sh`);
			}
		}
		// Reported so a green run shows what it examined.
		console.log(`skill-lib-source: ${checked} execute.sh scripts checked against ${helpers.length} lib.sh helpers`);
		expect(checked).toBeGreaterThan(0);
		expect(offenders).toEqual([]);
	});

	it('the detector flags a script that calls read_json_input without sourcing', () => {
		const bad = '#!/bin/bash\nset -euo pipefail\nINPUT=$(read_json_input "${1:-}")\n';
		const good = '#!/bin/bash\nsource "${SCRIPT_DIR}/../../_common/lib.sh"\nINPUT=$(read_json_input "${1:-}")\n';
		expect(calledHelpers(bad, helpers)).toEqual(['read_json_input']);
		expect(sourcesLib(bad)).toBe(false);
		expect(sourcesLib(good)).toBe(true);
		expect(calledHelpers('# read_json_input is described here\n', helpers)).toEqual([]);
		expect(calledHelpers('error_exit() { exit 1; }\nerror_exit "x"\n', helpers)).toEqual([]);
	});
});
