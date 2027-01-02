/**
 * Tests for the staged self-install, on real files in a scratch prefix.
 *
 * @module services/system/staged-install.test
 */

// chalk is ESM-only; service.ts imports it.
jest.mock('chalk', () => ({ __esModule: true, default: {} }));

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { previousInstallPath, recoverInterruptedSwap, stagedInstall, verifyInstall, INSTALL_MANIFEST_FILE, removeNpmLeftovers, setAsideNpmLeftovers, removeLeftoversIfWhole, manualRepairCommand } from './staged-install.js';
import { generateLinuxWrapper } from '../../../../cli/src/commands/service.js';

const FILES = ['dist/backend/backend/src/index.js', 'dist/cli/cli/src/index.js', 'config/skills/a/execute.sh', 'config/skills/b/execute.sh'];

/** Write a package with its manifest into `root`. */
function writePackage(root: string, version: string, opts: { name?: string; bin?: Record<string, string> } = {}): void {
	const write = (rel: string, body: string): void => {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), body);
	};
	for (const file of FILES) write(file, `// ${version} ${file}\n`);
	write('node_modules/dep/package.json', '{}');
	write(
		'package.json',
		JSON.stringify({ name: opts.name ?? 'crewly', version, bin: opts.bin ?? { crewly: './dist/cli/cli/src/index.js' }, dependencies: { dep: '1' }, installManifest: INSTALL_MANIFEST_FILE }),
	);
	write(INSTALL_MANIFEST_FILE, JSON.stringify({ files: ['package.json', ...FILES].map((p) => ({ path: p, size: fs.statSync(path.join(root, p)).size })) }));
}

/** Every file of the package with its content. */
function snapshot(root: string): string {
	return ['package.json', ...FILES].map((f) => `${f}:${fs.readFileSync(path.join(root, f), 'utf-8')}`).join('|');
}

describe('staged install', () => {
	let tmp: string;
	let prefix: string;
	let root: string;

	beforeEach(() => {
		tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'staged-')));
		prefix = path.join(tmp, 'prefix');
		root = path.join(prefix, 'lib', 'node_modules', 'crewly');
		writePackage(root, '1.0.0');
		fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
		fs.symlinkSync('../lib/node_modules/crewly/dist/cli/cli/src/index.js', path.join(prefix, 'bin', 'crewly'));
	});

	afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

	const install = (runNpm: (staged: string) => Promise<{ ok: boolean; code: number | null }>) =>
		stagedInstall({
			packageRoot: root,
			packageName: 'crewly',
			prefix,
			spec: 'crewly@2.0.0',
			runNpm: async (args) => ({ outputTail: '', ...(await runNpm(path.join(args[3] as string, 'lib', 'node_modules', 'crewly'))) }),
		});

	const leftovers = () => fs.readdirSync(path.dirname(root)).filter((n) => n !== 'crewly');

	it('swaps in a complete copy, keeps the command and adds new ones', async () => {
		const result = await install(async (staged) => {
			writePackage(staged, '2.0.0', { bin: { crewly: './dist/cli/cli/src/index.js', for1: './dist/cli/cli/src/index.js' } });
			return { ok: true, code: 0 };
		});
		expect(result.ok).toBe(true);
		expect(snapshot(root)).toContain('2.0.0');
		for (const bin of ['crewly', 'for1']) expect(fs.realpathSync(path.join(prefix, 'bin', bin))).toBe(path.join(root, 'dist/cli/cli/src/index.js'));
		expect(leftovers()).toEqual([]);
	});

	it('leaves the old version whole when npm is killed part-way', async () => {
		const before = snapshot(root);
		const result = await install(async (staged) => {
			// A real child that writes half a package and is killed.
			const script = `const fs=require('fs');fs.mkdirSync(${JSON.stringify(staged)},{recursive:true});fs.writeFileSync(${JSON.stringify(path.join(staged, 'package.json'))},'{"version":"2.0.0"}');process.kill(process.pid,'SIGKILL')`;
			const killed = spawnSync(process.execPath, ['-e', script]);
			expect(killed.signal).toBe('SIGKILL');
			return { ok: false, code: null };
		});
		expect(result.ok).toBe(false);
		expect(snapshot(root)).toBe(before);
		expect(verifyInstall(root)).toMatchObject({ complete: true, missing: 0 });
		expect(leftovers()).toEqual([]);
	});

	it('does not swap in a copy with missing files even when npm says it worked', async () => {
		const before = snapshot(root);
		const result = await install(async (staged) => {
			writePackage(staged, '2.0.0');
			fs.rmSync(path.join(staged, 'config/skills/b/execute.sh'));
			return { ok: true, code: 0 };
		});
		expect(result.ok).toBe(false);
		expect(result.outputTail).toContain('1 of');
		expect(snapshot(root)).toBe(before);
	});

	it('sweeps the staging directory a killed installer left', async () => {
		const stale = path.join(path.dirname(root), '.crewly.staging-999999999');
		fs.mkdirSync(stale);
		await install(async () => ({ ok: false, code: 1 }));
		expect(fs.existsSync(stale)).toBe(false);
	});

	it('restores the previous copy when a swap stopped between the two renames', () => {
		fs.renameSync(root, previousInstallPath(root));
		expect(recoverInterruptedSwap(root)).toBe(true);
		expect(snapshot(root)).toContain('1.0.0');
		expect(recoverInterruptedSwap(root)).toBe(false);
	});

	it('the service wrapper restores it too', () => {
		fs.renameSync(root, previousInstallPath(root));
		const fn = /restore_previous_install\(\) \{[\s\S]*?\n\}/.exec(generateLinuxWrapper(root))?.[0];
		expect(fn).toBeDefined();
		execFileSync('bash', ['-c', `set -euo pipefail\nCREWLY_DIR="$1"\n${fn}\nrestore_previous_install`, 'bash', root]);
		expect(snapshot(root)).toContain('1.0.0');
	});

	describe('verifyInstall', () => {
		it('reports right version but missing files, with counts', () => {
			fs.rmSync(path.join(root, 'config/skills/a/execute.sh'));
			fs.rmSync(path.join(root, 'node_modules/dep'), { recursive: true });
			const health = verifyInstall(root);
			expect(health).toMatchObject({ complete: false, missing: 2, checked: 6 });
			expect(health.sample).toEqual(['config/skills/a/execute.sh', 'node_modules/dep']);
		});

		it('reports a truncated compiled file', () => {
			fs.writeFileSync(path.join(root, FILES[0] as string), '');
			expect(verifyInstall(root)).toMatchObject({ complete: false, missing: 1 });
		});

		it('ignores an edited file outside dist', () => {
			fs.writeFileSync(path.join(root, 'config/skills/a/execute.sh'), 'edited by hand');
			expect(verifyInstall(root).complete).toBe(true);
		});

		it.each([
			['a missing manifest', () => fs.rmSync(path.join(root, INSTALL_MANIFEST_FILE))],
			['an empty manifest', () => fs.writeFileSync(path.join(root, INSTALL_MANIFEST_FILE), '{"files":[]}')],
			['no package.json', () => fs.rmSync(path.join(root, 'package.json'))],
			['an empty directory', () => fs.rmSync(root, { recursive: true })],
		])('never passes %s', (_name, damage) => {
			damage();
			const health = verifyInstall(root);
			expect(health.complete).toBe(false);
			expect(health.checked).toBeGreaterThan(0);
		});

		it('checks entry points and dependencies of a release without a manifest', () => {
			fs.rmSync(path.join(root, INSTALL_MANIFEST_FILE));
			fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.0.0', bin: { crewly: './dist/cli/cli/src/index.js' }, dependencies: { dep: '1' } }));
			expect(verifyInstall(root)).toMatchObject({ complete: true, checked: 4, hasManifest: false });
		});
	});
});

describe('a real ENOTEMPTY left by a killed npm install', () => {
	let root: string;
	let prefix: string;
	let live: string;
	const npm = (args: string[]) =>
		spawnSync('npm', [...args, '--cache', path.join(root, 'cache'), '--no-audit', '--no-fund', '--offline'], { cwd: root, encoding: 'utf-8' });
	const pack = (version: string): string => {
		const dir = path.join(root, `src-${version}`);
		fs.mkdirSync(path.join(dir, 'dist/backend/backend/src'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'crewly', version }));
		fs.writeFileSync(path.join(dir, 'dist/backend/backend/src/index.js'), '');
		expect(npm(['pack', dir]).status).toBe(0);
		return path.join(root, `crewly-${version}.tgz`);
	};

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'enotempty-')));
		prefix = path.join(root, 'prefix');
		live = path.join(prefix, 'lib/node_modules/crewly');
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it('breaks a plain npm install, and a staged install recovers and clears the leftover', async () => {
		expect(npm(['install', '-g', '--prefix', prefix, pack('1.0.0')]).status).toBe(0);
		const next = pack('1.0.1');
		// The name npm renames the live folder to (arborist retire-path).
		const hash = createHash('sha1').update(live).digest('base64').replace(/[^a-zA-Z0-9]+/g, '').slice(0, 8);
		const leftover = path.join(path.dirname(live), `.crewly-${hash}`);
		fs.mkdirSync(path.join(leftover, 'dist'), { recursive: true });
		fs.writeFileSync(path.join(leftover, 'dist/half'), 'x');

		// npm 10 and older fail on that folder (npm 11 deletes it and retries). Prove
		// it first: a failed install leaves the leftover where it was.
		if (Number(npm(['--version']).stdout.split('.')[0]) < 11) {
			const plain = npm(['install', '-g', '--prefix', prefix, next]);
			expect(plain.status).not.toBe(0);
			expect(plain.stderr).toContain('ENOTEMPTY');
		}

		const result = await stagedInstall({
			packageRoot: live,
			packageName: 'crewly',
			prefix,
			spec: next,
			runNpm: async (args) => {
				const run = npm(args);
				return { ok: run.status === 0, code: run.status, outputTail: run.stderr };
			},
		});

		expect(result.ok).toBe(true);
		expect(JSON.parse(fs.readFileSync(path.join(live, 'package.json'), 'utf-8')).version).toBe('1.0.1');
		expect(fs.existsSync(leftover)).toBe(false);
	}, 60_000);

	it('only removes npm leftovers', () => {
		const parent = path.dirname(live);
		for (const name of ['crewly', '.crewly-Ab3dEf9h', '.crewly.previous', '.crewly.staging-1', '.crewly-web-Ab3dEf9h', 'crewly-abcdefgh']) {
			fs.mkdirSync(path.join(parent, name), { recursive: true });
		}
		expect(removeNpmLeftovers(live, prefix)).toBe(1);
		expect(fs.readdirSync(parent).sort()).toEqual(['.crewly-web-Ab3dEf9h', '.crewly.previous', '.crewly.staging-1', 'crewly', 'crewly-abcdefgh']);
	});
});

describe('a leftover that is the only whole copy', () => {
	let root: string;
	let prefix: string;
	let live: string;
	let leftover: string;
	const put = (dir: string, whole: boolean) => {
		fs.mkdirSync(path.join(dir, 'dist/backend/backend/src'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'crewly', version: '1.0.0' }));
		if (whole) fs.writeFileSync(path.join(dir, 'dist/backend/backend/src/index.js'), '');
	};
	const staged = (outcome: 'network-down' | 'incomplete' | 'ok') =>
		stagedInstall({
			packageRoot: live,
			packageName: 'crewly',
			prefix,
			spec: 'crewly@1.0.1',
			runNpm: async (args) => {
				if (outcome === 'network-down') return { ok: false, code: 1, outputTail: 'network down' };
				put(path.join(args[3] as string, 'lib/node_modules/crewly'), outcome === 'ok');
				return { ok: true, code: 0, outputTail: '' };
			},
		});

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'only-copy-'));
		prefix = path.join(root, 'prefix');
		live = path.join(prefix, 'lib/node_modules/crewly');
		leftover = path.join(path.dirname(live), '.crewly-mNfjI4ly');
		put(live, false);
		put(leftover, true);
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it.each(['network-down', 'incomplete'] as const)('survives a %s install', async (outcome) => {
		expect((await staged(outcome)).ok).toBe(false);
		expect(verifyInstall(leftover, 'crewly').complete).toBe(true);
	});

	it('is removed once a checked copy is in place', async () => {
		expect((await staged('ok')).ok).toBe(true);
		expect(fs.existsSync(leftover)).toBe(false);
	});

	it('is moved aside, not deleted, for an in-place install, and again without overwriting', () => {
		expect(setAsideNpmLeftovers(live)).toBe(1);
		// npm failed: nothing is whole at the live path, so the kept copy stays.
		expect(removeLeftoversIfWhole(live, 'crewly')).toBe(0);
		put(leftover, false);
		expect(setAsideNpmLeftovers(live)).toBe(1);
		const kept = path.join(path.dirname(live), '.crewly.kept-mNfjI4ly');
		expect(verifyInstall(kept, 'crewly').complete).toBe(true);
		expect(fs.existsSync(`${kept}-2`)).toBe(true);

		put(live, true);
		expect(removeLeftoversIfWhole(live, 'crewly')).toBe(2);
	});

	it('gives a hand command that renames it first', () => {
		const command = manualRepairCommand(live, ['install', '-g', 'crewly@1.0.0'], 'linux');
		expect(command).toBe(`mv "${leftover}" "${path.join(path.dirname(live), '.crewly.kept-mNfjI4ly')}" && npm install -g crewly@1.0.0`);
		expect(execFileSync('sh', ['-c', command.split(' && ')[0] as string]).toString()).toBe('');
		expect(fs.existsSync(leftover)).toBe(false);
		expect(manualRepairCommand(live, ['install'], 'linux')).toBe('npm install');
	});
});
