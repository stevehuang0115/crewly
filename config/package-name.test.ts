/**
 * @module config/package-name.test
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	FIRST_PACKAGE_NAME,
	findOwnPackageRoot,
	isOwnPackageName,
	nodeModulesParent,
	packageNameAt,
	registryLatestUrl,
	runningPackageName,
} from './package-name';

describe('package-name', () => {
	let tmp: string;
	const install = (rel: string, name: string): string => {
		const root = path.join(tmp, rel);
		fs.mkdirSync(path.join(root, 'dist', 'cli'), { recursive: true });
		fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
		fs.writeFileSync(path.join(root, 'dist', 'cli', 'index.js'), '');
		return root;
	};

	beforeEach(() => {
		tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-name-')));
	});
	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('knows both published names and nothing else', () => {
		expect(isOwnPackageName('crewly')).toBe(true);
		expect(isOwnPackageName('@for1/os')).toBe(true);
		expect(isOwnPackageName('for1')).toBe(false);
		expect(isOwnPackageName(undefined)).toBe(false);
		expect(FIRST_PACKAGE_NAME).toBe('crewly');
	});

	it('a copy reads the name it was installed by', () => {
		const a = install('lib/node_modules/crewly', 'crewly');
		const b = install('lib/node_modules/@for1/os', '@for1/os');
		expect(packageNameAt(a)).toBe('crewly');
		expect(packageNameAt(b)).toBe('@for1/os');
		expect(runningPackageName(path.join(a, 'dist', 'cli', 'index.js'))).toBe('crewly');
		expect(runningPackageName(path.join(b, 'dist', 'cli', 'index.js'))).toBe('@for1/os');
		expect(findOwnPackageRoot(path.join(b, 'dist', 'cli'))).toBe(b);
	});

	it('falls back to the first name when it cannot tell', () => {
		const other = install('elsewhere/thing', 'something-else');
		expect(packageNameAt(other)).toBe('crewly');
		expect(packageNameAt(null)).toBe('crewly');
		expect(runningPackageName(undefined)).toBe('crewly');
		expect(runningPackageName(path.join(tmp, 'missing', 'index.js'))).toBe('crewly');
		expect(findOwnPackageRoot(path.join(other, 'dist'))).toBeNull();
	});

	it('asks npm for the copy\'s own name', () => {
		expect(registryLatestUrl('crewly')).toBe('https://registry.npmjs.org/crewly/latest');
		expect(registryLatestUrl('@for1/os')).toBe('https://registry.npmjs.org/@for1%2fos/latest');
	});

	it('finds the folder above node_modules for either name', () => {
		expect(nodeModulesParent('/usr/local/lib/node_modules/crewly', path.posix)).toBe('/usr/local/lib');
		expect(nodeModulesParent('/usr/local/lib/node_modules/@for1/os', path.posix)).toBe('/usr/local/lib');
		expect(nodeModulesParent('C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@for1\\os', path.win32)).toBe('C:\\Users\\me\\AppData\\Roaming\\npm');
		expect(nodeModulesParent('/home/me/src/crewly', path.posix)).toBeNull();
		expect(nodeModulesParent('/usr/local/lib/node_modules/os', path.posix)).toBeNull();
	});
});
