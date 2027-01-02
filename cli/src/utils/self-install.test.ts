/**
 * Tests for the npm arguments of a Crewly self-upgrade.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isUnderUserPrefix, refuseIfPartlyInstalled, selfInstallArgs, stageableInstall } from './self-install.js';

describe('selfInstallArgs', () => {
	let tmp: string;

	beforeEach(() => {
		tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crewly-self-install-')));
	});

	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('targets the user prefix when the running Crewly is installed there', () => {
		const prefix = path.join(tmp, '.crewly', 'npm-global');
		const root = path.join(prefix, 'lib', 'node_modules', 'crewly');
		fs.mkdirSync(root, { recursive: true });
		expect(selfInstallArgs('crewly@latest', root, prefix)).toEqual(['install', '-g', '--prefix', prefix, 'crewly@latest']);
	});

	it('uses a plain global install otherwise', () => {
		const prefix = path.join(tmp, '.crewly', 'npm-global');
		const root = path.join(tmp, 'usr', 'lib', 'node_modules', 'crewly');
		fs.mkdirSync(root, { recursive: true });
		expect(selfInstallArgs('crewly@latest', root, prefix)).toEqual(['install', '-g', 'crewly@latest']);
		expect(selfInstallArgs('crewly@latest', null, prefix)).toEqual(['install', '-g', 'crewly@latest']);
	});

	it('does not match a sibling directory that only shares the prefix string', () => {
		const prefix = path.join(tmp, 'npm-global');
		expect(isUnderUserPrefix(path.join(tmp, 'npm-global-old', 'lib', 'node_modules', 'crewly'), prefix)).toBe(false);
	});

	it('follows symlinks on either side', () => {
		const prefix = path.join(tmp, 'real-prefix');
		const root = path.join(prefix, 'lib', 'node_modules', 'crewly');
		fs.mkdirSync(root, { recursive: true });
		const link = path.join(tmp, 'link-prefix');
		fs.symlinkSync(prefix, link);
		expect(isUnderUserPrefix(path.join(link, 'lib', 'node_modules', 'crewly'), prefix)).toBe(true);
	});
});

describe('stageableInstall', () => {
	it.each([
		['a global install', '/usr/local/lib/node_modules/crewly', 'darwin', '/usr/local'],
		['a scoped global install', '/usr/local/lib/node_modules/@for1/os', 'linux', '/usr/local'],
		['Windows', 'C:\\npm\\node_modules\\crewly', 'win32', null],
		['a local dependency', '/home/me/proj/node_modules/crewly', 'darwin', null],
		['no package root', null, 'darwin', null],
	] as const)('%s', (_name, root, platform, prefix) => {
		expect(stageableInstall(root, platform)?.prefix ?? null).toBe(prefix);
	});
});

describe('refuseIfPartlyInstalled', () => {
	let tmp: string;
	let root: string;

	beforeEach(() => {
		tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crewly-refuse-')));
		root = path.join(tmp, 'lib', 'node_modules', 'crewly');
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'crewly', version: '1.0.0' }));
		jest.spyOn(console, 'log').mockImplementation(() => undefined);
	});

	afterEach(() => {
		jest.restoreAllMocks();
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('refuses to stop an npm install with files missing, unless forced', () => {
		expect(refuseIfPartlyInstalled('crewly stop', false, root)).toBe(true);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining('crewly upgrade'));
		expect(refuseIfPartlyInstalled('crewly stop', true, root)).toBe(false);
	});

	it('never refuses for a source checkout', () => {
		expect(refuseIfPartlyInstalled('crewly stop', false, tmp)).toBe(false);
	});
});
