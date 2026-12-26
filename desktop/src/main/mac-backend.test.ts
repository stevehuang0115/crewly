import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'path';
import { ownedPid, startArgs } from './mac-backend';
import { DEFAULT_PORT, cliEnv, componentsToUnpack, desktopPort, macEnv, runtimePaths, seedFile } from './runtime';
import { stringsFor } from './strings';

const home = path.join('/Users', 'me');
const support = path.join(home, 'Library', 'Application Support');
const mac = runtimePaths(path.join('/Applications', 'Crewly.app', 'Contents', 'Resources'), support, home, 'darwin');
const win = runtimePaths(path.join('C:', 'app', 'resources'), path.join('C:', 'Users', 'me', 'AppData', 'Local'), path.join('C:', 'Users', 'me'), 'win32');

test('macOS: the runtime lives in Application Support, laid out as a Unix npm prefix', () => {
	const rt = path.join(support, 'Crewly', 'rt');
	assert.equal(mac.platform, 'darwin');
	assert.equal(mac.rt, rt);
	assert.equal(mac.seed, path.join('/Applications', 'Crewly.app', 'Contents', 'Resources', 'seed'));
	assert.equal(mac.nodeExe, path.join(rt, 'node', 'bin', 'node'));
	assert.equal(mac.pkg, path.join(rt, 'npm', 'lib', 'node_modules', 'crewly'));
	assert.equal(mac.cli, path.join(rt, 'npm', 'lib', 'node_modules', 'crewly', 'dist', 'cli', 'cli', 'src', 'index.js'));
	assert.equal(mac.stamp, path.join(rt, 'installed.json'));
	assert.equal(mac.backendPid, path.join(rt, 'backend.json'));
	// macOS has bash; none is shipped.
	assert.equal(mac.bashExe, '/bin/bash');
	assert.equal(mac.crewlyHome, path.join(home, '.crewly'));
	// The error screen and "Open the log folder" show the Crewly the app started.
	assert.equal(mac.serviceLog, path.join(support, 'Crewly', 'backend.log'));
	assert.equal(mac.desktopLog, path.join(support, 'Crewly', 'desktop.log'));
});

test('Windows: the layout is what it was', () => {
	const rt = path.join('C:', 'Users', 'me', 'AppData', 'Local', 'Crewly', 'rt');
	assert.equal(win.platform, 'win32');
	assert.equal(win.nodeExe, path.join(rt, 'node', 'node.exe'));
	assert.equal(win.bashExe, path.join(rt, 'git', 'bin', 'bash.exe'));
	assert.equal(win.pkg, path.join(rt, 'npm', 'node_modules', 'crewly'));
	assert.equal(win.cli, path.join(rt, 'npm', 'node_modules', 'crewly', 'dist', 'cli', 'cli', 'src', 'index.js'));
	assert.equal(win.serviceLog, path.join('C:', 'Users', 'me', '.crewly', 'logs', 'service.log'));
});

test('seed file names per platform', () => {
	assert.equal(seedFile('node', 'darwin'), 'node.tar');
	assert.equal(seedFile('crewly', 'darwin'), 'crewly.tar');
	assert.equal(seedFile('jq', 'darwin'), 'jq');
	assert.equal(seedFile('node', 'win32'), 'node.zip');
	assert.equal(seedFile('git', 'win32'), 'git.zip');
	assert.equal(seedFile('jq', 'win32'), 'jq.exe');
});

test('macOS: a seed without Git unpacks Node.js, jq and Crewly', () => {
	assert.deepEqual(componentsToUnpack({ node: 'v22.1.0', jq: 'jq-1.8.1', crewly: '1.48.2' }, {}, null), ['node', 'jq', 'crewly']);
	assert.deepEqual(componentsToUnpack({ node: 'v22.1.0', jq: 'jq-1.8.1', crewly: '1.48.2' }, { node: 'v22.1.0', jq: 'jq-1.8.1', crewly: '1.48.2' }, '1.49.0'), []);
});

test('macOS: the shipped Node.js comes first on PATH, before a Node.js of the Mac', () => {
	const env = macEnv(mac, { PATH: '/Users/me/.nvm/versions/node/v26.0.0/bin:/usr/bin:/bin', HOME: '/somewhere/else', ELECTRON_RUN_AS_NODE: '1' });
	const dirs = String(env.PATH).split(':');
	assert.deepEqual(dirs.slice(0, 3), [path.join(mac.npm, 'bin'), path.join(mac.node, 'bin'), mac.bin]);
	assert.ok(dirs.indexOf(path.join(mac.node, 'bin')) < dirs.indexOf('/Users/me/.nvm/versions/node/v26.0.0/bin'));
	assert.equal(env.HOME, home);
	assert.equal(env.NPM_CONFIG_PREFIX, mac.npm);
	assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
	// No Git Bash variables on macOS.
	assert.equal(env.CREWLY_SHELL, undefined);
	assert.equal(env.CLAUDE_CODE_GIT_BASH_PATH, undefined);
	// cliEnv is the same thing there.
	assert.equal(cliEnv(mac, { PATH: '/usr/bin' }).PATH, macEnv(mac, { PATH: '/usr/bin' }).PATH);
});

test('macOS: opened from Finder (no PATH worth the name), the system folders and the usual tool folders are there', () => {
	const dirs = String(macEnv(mac, {}).PATH).split(':');
	for (const dir of ['/usr/bin', '/bin', path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']) assert.ok(dirs.includes(dir), dir);
	assert.equal(new Set(dirs).size, dirs.length);
});

test('the port can be moved on macOS only', () => {
	assert.equal(desktopPort({}, 'darwin'), DEFAULT_PORT);
	assert.equal(desktopPort({ CREWLY_DESKTOP_PORT: '18787' }, 'darwin'), 18787);
	assert.equal(desktopPort({ CREWLY_DESKTOP_PORT: 'abc' }, 'darwin'), DEFAULT_PORT);
	assert.equal(desktopPort({ CREWLY_DESKTOP_PORT: '80' }, 'darwin'), DEFAULT_PORT);
	assert.equal(desktopPort({ CREWLY_DESKTOP_PORT: '18787' }, 'win32'), DEFAULT_PORT);
});

test('macOS: Crewly is started in the foreground on the port, without a browser', () => {
	assert.deepEqual(startArgs(mac, 18787), [mac.cli, 'start', '--port', '18787', '--no-browser']);
});

test('macOS: a recorded process is ours only while it runs our CLI on our port', () => {
	const running = (pid: number): string | null => (pid === 4242 ? `${mac.nodeExe} ${mac.cli} start --port 8787 --no-browser` : pid === 5000 ? '/usr/bin/some-other-program' : null);
	assert.equal(ownedPid({ pid: 4242, port: 8787 }, 8787, running, mac.cli), 4242);
	// Another port: not the Crewly this run of the app is about.
	assert.equal(ownedPid({ pid: 4242, port: 18787 }, 8787, running, mac.cli), null);
	// The pid now belongs to another program.
	assert.equal(ownedPid({ pid: 5000, port: 8787 }, 8787, running, mac.cli), null);
	// The process is gone.
	assert.equal(ownedPid({ pid: 6000, port: 8787 }, 8787, running, mac.cli), null);
	// No record (Crewly was started another way), or a broken one.
	assert.equal(ownedPid({}, 8787, running, mac.cli), null);
	assert.equal(ownedPid({ pid: 1, port: 8787 }, 8787, running, mac.cli), null);
});

test('texts: macOS says what it sets up and that quitting stops Crewly; Windows texts are unchanged', () => {
	const macTexts = stringsFor('en-US', 'darwin');
	const winTexts = stringsFor('en-US', 'win32');
	assert.equal(macTexts.steps.unpack, 'Setting up Node.js and Crewly…');
	assert.equal(macTexts.trayQuit, 'Quit Crewly');
	assert.equal(macTexts.steps.start, winTexts.steps.start);
	assert.equal(winTexts.steps.unpack, 'Setting up Node.js, Git Bash and Crewly…');
	assert.equal(winTexts.trayQuit, 'Close this window (Crewly keeps running)');
	assert.equal(stringsFor('zh-CN', 'darwin').trayQuit, '退出 Crewly');
	assert.equal(stringsFor('zh-CN', 'win32').trayQuit, '关闭窗口（Crewly 继续在后台运行）');
});
