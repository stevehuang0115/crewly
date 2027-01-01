/**
 * @module cli/utils/command-name.test
 */

import { readFileSync } from 'fs';
import path from 'path';
import { COMMAND_NAMES, commandNameOf } from './command-name.js';

describe('commandNameOf', () => {
	it('shows the name the person typed', () => {
		expect(commandNameOf('/usr/local/bin/for1')).toBe('for1');
		expect(commandNameOf('/usr/local/bin/crewly')).toBe('crewly');
		expect(commandNameOf('C:\\Users\\me\\AppData\\Roaming\\npm\\for1.cmd')).toBe('for1');
		expect(commandNameOf('C:\\Users\\me\\AppData\\Roaming\\npm\\FOR1.ps1')).toBe('for1');
	});

	it('falls back to the first name for a dev run or anything else', () => {
		expect(commandNameOf('/repo/dist/cli/cli/src/index.js')).toBe('crewly');
		expect(commandNameOf('/repo/cli/src/index.ts')).toBe('crewly');
		expect(commandNameOf('/usr/local/bin/something-else')).toBe('crewly');
		expect(commandNameOf(undefined)).toBe('crewly');
	});

	it('every name is installed by the package, pointing at the same program', () => {
		const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8')) as { bin: Record<string, string> };
		expect(Object.keys(pkg.bin).sort()).toEqual([...COMMAND_NAMES].sort());
		expect(new Set(Object.values(pkg.bin)).size).toBe(1);
	});
});
