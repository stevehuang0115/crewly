import path from 'path';
import fs from 'fs';
import os from 'os';
import { findPackageRoot, rememberPackageRoot, runningPackageRoot } from './package-root.js';

describe('findPackageRoot', () => {
	it('should find the package root from the utils directory', () => {
		const root = findPackageRoot(__dirname);
		const pkgPath = path.join(root, 'package.json');
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
		expect(pkg.name).toBe('crewly');
	});

	it('should find the package root from a deeply nested directory', () => {
		const deepDir = path.join(__dirname, '..', 'services', 'session', 'pty');
		const root = findPackageRoot(deepDir);
		const pkgPath = path.join(root, 'package.json');
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
		expect(pkg.name).toBe('crewly');
	});

	it('should find the package root when starting from the root itself', () => {
		const expectedRoot = findPackageRoot(__dirname);
		const root = findPackageRoot(expectedRoot);
		expect(root).toBe(expectedRoot);
	});

	it('should throw if no crewly package.json is found', () => {
		expect(() => findPackageRoot('/')).toThrow(
			'Could not find Crewly package root'
		);
	});
});

describe('runningPackageRoot — for modules with no __dirname', () => {
	const argv1 = process.argv[1];
	const cwd = process.cwd();
	afterEach(() => {
		process.argv[1] = argv1;
		process.chdir(cwd);
		rememberPackageRoot(os.tmpdir());
	});

	it('is the root the entry file remembered, wherever the program and the working directory are', () => {
		const root = findPackageRoot(__dirname);
		expect(rememberPackageRoot(__dirname)).toBe(root);
		process.argv[1] = path.join(os.tmpdir(), 'elsewhere.js');
		process.chdir(os.tmpdir());
		expect(runningPackageRoot()).toBe(root);
	});

	it('is found from the running program when nothing was remembered', () => {
		expect(rememberPackageRoot(os.tmpdir())).toBeNull();
		process.argv[1] = path.join(__dirname, 'package-root.ts');
		process.chdir(os.tmpdir());
		expect(runningPackageRoot()).toBe(findPackageRoot(__dirname));
	});

	it('throws when neither the program nor the working directory is inside Crewly', () => {
		rememberPackageRoot(os.tmpdir());
		process.argv[1] = path.join(os.tmpdir(), 'elsewhere.js');
		process.chdir(os.tmpdir());
		expect(() => runningPackageRoot()).toThrow(/package root/);
	});
});
