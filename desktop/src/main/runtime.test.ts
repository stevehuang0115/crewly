import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'path';
import { RUNTIME, cliEnv, compareVersions, componentsToUnpack, mergeServiceEnv, runCounting, runtimePaths, serviceEnvEntries, unpackProgress } from './runtime';

// The Windows layout, whatever system the tests run on (the macOS one is in mac-backend.test.ts).
const p = runtimePaths(path.join('C:', 'app', 'resources'), path.join('C:', 'Users', 'me', 'AppData', 'Local'), path.join('C:', 'Users', 'me'), 'win32');

test('compareVersions orders by major, minor, patch', () => {
	assert.ok(compareVersions('1.48.1', '1.48.2') < 0);
	assert.ok(compareVersions('1.50.0', '1.48.9') > 0);
	assert.equal(compareVersions('v1.48.1', '1.48.1'), 0);
});

test('a first start unpacks everything, in order', () => {
	assert.deepEqual(componentsToUnpack({ node: '22.1.0', git: '2.50.0', jq: '1.7.1', crewly: '1.48.2' }, {}, null), ['node', 'git', 'jq', 'crewly']);
});

test('nothing is unpacked when the stamp matches and Crewly is the same or newer', () => {
	const manifest = { node: '22.1.0', git: '2.50.0', jq: '1.7.1', crewly: '1.48.2' };
	const stamp = { node: '22.1.0', git: '2.50.0', jq: '1.7.1', crewly: '1.48.2' };
	assert.deepEqual(componentsToUnpack(manifest, stamp, '1.48.2'), []);
	// Crewly updated itself since: the older seed must not replace it.
	assert.deepEqual(componentsToUnpack(manifest, stamp, '1.49.0'), []);
});

test('a newer installer replaces Node.js and an older Crewly', () => {
	const stamp = { node: '22.1.0', git: '2.50.0', jq: '1.7.1', crewly: '1.48.2' };
	assert.deepEqual(componentsToUnpack({ node: '22.2.0', git: '2.50.0', jq: '1.7.1', crewly: '1.50.0' }, stamp, '1.49.0'), ['node', 'crewly']);
});

test('service.env gets our keys and keeps the user\'s lines', () => {
	const entries = serviceEnvEntries(p);
	const merged = mergeServiceEnv(`# mine\r\nFOO=bar\r\n${RUNTIME.PATH_PREPEND_KEY}=old\r\n`, entries);
	const lines = merged.split('\r\n');
	assert.equal(lines[0], '# mine');
	assert.equal(lines[1], 'FOO=bar');
	assert.equal(lines.filter((l) => l.startsWith(`${RUNTIME.PATH_PREPEND_KEY}=`)).length, 1);
	assert.ok(merged.includes(`CREWLY_SHELL=${p.bashExe}`));
	// Writing it again changes nothing.
	assert.equal(mergeServiceEnv(merged, entries), merged);
});

test('the CLI environment has the shipped tools in front of PATH', () => {
	const env = cliEnv(p, { Path: 'C:\\Windows\\System32' });
	assert.ok(String(env.Path).startsWith(`${p.npm};${p.node};`));
	assert.ok(String(env.Path).endsWith(';C:\\Windows\\System32'));
	assert.equal(env.NPM_CONFIG_PREFIX, p.npm);
	assert.equal(env[RUNTIME.PATH_PREPEND_KEY], undefined);
});

test('unpack progress is the share of entries written, over all parts', () => {
	const totals = { node: 1000, git: 3000, crewly: 6000 };
	assert.equal(unpackProgress(['node', 'git', 'jq', 'crewly'], totals, {}), 0);
	assert.equal(unpackProgress(['node', 'git', 'jq', 'crewly'], totals, { node: 1000, git: 1500, crewly: 2500 }), 0.5);
	// tar may print a few lines more than the archive has entries: never past 100%.
	assert.equal(unpackProgress(['node'], totals, { node: 1200 }), 1);
	// Only the parts being unpacked count.
	assert.equal(unpackProgress(['crewly'], totals, { crewly: 3000 }), 0.5);
});

test('unpack progress is unknown without entry counts (an older seed)', () => {
	assert.equal(unpackProgress(['node', 'git'], { node: 1000 }, { node: 10 }), null);
	assert.equal(unpackProgress(['jq'], {}, {}), null);
});

test('runCounting reports the lines a program prints', async () => {
	const seen: number[] = [];
	const result = await runCounting(process.execPath, ['-e', "console.log('a\\nb'); console.error('c')"], 30_000, (n) => seen.push(n));
	assert.equal(result.ok, true);
	assert.equal(seen[seen.length - 1], 3);
});

test('runCounting reports a failing program with the end of its output', async () => {
	const result = await runCounting(process.execPath, ['-e', "console.error('boom'); process.exit(3)"], 30_000);
	assert.equal(result.ok, false);
	assert.equal(result.code, 3);
	assert.ok(result.output.includes('boom'));
});
