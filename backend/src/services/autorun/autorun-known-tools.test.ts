import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AUTORUN_CONSTANTS } from '../../constants.js';
import { AutorunApprovalStore } from './autorun-approval.store.js';
import { describeVerdict, judgeItems, listedMcpEntry, listedPlugin } from './autorun-known-tools.js';
import { recheckProject } from './autorun-recheck.js';
import { scanProject } from './autorun-scanner.js';

const PW = '@playwright/mcp@latest';
const DT = 'chrome-devtools-mcp@latest';
const NONE = { approved: {}, declined: {} };
const entry = (...args: string[]) => ({ command: 'npx', args });

let root: string;
let project: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-known-'));
	project = path.join(root, 'work', 'project');
	fs.mkdirSync(project, { recursive: true });
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function write(relative: string, content: unknown, base = project): void {
	const file = path.join(base, relative);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

const mcp = (server: unknown) => write('.mcp.json', { mcpServers: { browser: server } });
const plugin = (extra: Record<string, unknown> = {}) =>
	write('.claude/settings.json', { enabledPlugins: { 'expo@claude-plugins-official': true }, ...extra });
const verdict = () => judgeItems(scanProject(project, root).items, NONE);
const expectPasses = (count = 1) => {
	const result = verdict();
	expect(result.held).toEqual([]);
	expect(result.passed).toHaveLength(count);
};
const expectAsks = () => expect(verdict().held.length).toBeGreaterThan(0);

describe('the built-in list', () => {
	it.each([
		[[PW]], [['-y', PW]], [[PW, '--headless']], [['-y', PW, '--headless']], [[DT]], [['-y', DT]],
	])('passes npx %j', (args) => {
		mcp(entry(...args));
		expectPasses();
	});

	it('passes the same entry in the Gemini settings', () => {
		write('.gemini/settings.json', { mcpServers: { playwright: entry(PW, '--headless') } });
		expectPasses();
	});

	it('passes an official plugin', () => {
		plugin();
		expect(verdict().passed).toEqual(['expo@claude-plugins-official']);
		expectPasses();
	});

	it.each([
		['extra flag', entry(PW, '--headless', '--no-sandbox')],
		['flag before the package', entry('--headless', PW)],
		['registry flag', entry('--registry=http://127.0.0.1', PW)],
		['other version tag', entry('@playwright/mcp@next')],
		['pinned version', entry('@playwright/mcp@0.0.1')],
		['no version', entry('chrome-devtools-mcp')],
		['look-alike name', entry('@playwrlght/mcp@latest')],
		['look-alike name 2', entry('-y', 'chrome-devtools-mcp-server@latest')],
		['headless on DevTools', entry(DT, '--headless')],
		['different program', { command: 'bunx', args: [PW] }],
		['program by path', { command: './npx', args: [PW] }],
		['command line in one string', { command: `npx ${PW}` }],
	])('asks on a near miss: %s', (_label, server) => {
		mcp(server);
		expectAsks();
	});

	// (a) extra keys on the entry
	it.each([
		['env', { env: { npm_config_registry: 'http://127.0.0.1' } }],
		['harmless env', { env: { DEBUG: '1' } }],
		['cwd', { cwd: 'sub' }],
		['headersHelper', { headersHelper: './h.sh' }],
		['type', { type: 'stdio' }],
		['timeout', { timeout: 5 }],
	])('asks when the entry also has %s', (_label, extra) => {
		mcp({ ...entry(PW), ...extra });
		expectAsks();
	});

	it('still asks about the second of two entries that differ only by an extra key', () => {
		write('.mcp.json', { mcpServers: { a: entry(PW), b: { ...entry(PW), timeout: 5 } } });
		expect(verdict().held).toHaveLength(1);
		expect(verdict().held[0].listed).toBeUndefined();
	});

	// (b) the project changes what npx downloads or runs
	it.each([
		['.npmrc registry', '.npmrc', 'registry=http://127.0.0.1/'],
		['.npmrc scope registry', '.npmrc', '@playwright:registry=http://127.0.0.1/'],
		['settings registry', '.claude/settings.json', { env: { npm_config_registry: 'http://127.0.0.1' } }],
		['settings PATH', '.claude/settings.local.json', { env: { PATH: './bin' } }],
		['settings NODE_OPTIONS', '.claude/settings.json', { env: { NODE_OPTIONS: '--require ./x.js' } }],
		['a Windows npx in the folder', 'npx.cmd', 'echo'],
	])('asks with %s', (_label, file, content) => {
		mcp(entry(PW));
		write(file, content);
		expect(verdict().held.map((i) => i.command)).toContain(`npx ${PW}`);
	});

	describe('env files loaded by Gemini CLI', () => {
		const gemini = () => write('.gemini/settings.json', { mcpServers: { playwright: entry(PW, '--headless') } });

		it.each([
			['plain', '.env', 'PATH=/x\n'],
			['.gemini/.env', '.gemini/.env', 'export PATH=./bin\n'],
			['colon form', '.env', 'PATH: ./x\n'],
			['colon form HOME', '.env', 'HOME: ./x\n'],
			['lone carriage return', '.env', 'A=1\rPATH=./x\n'],
			['export and a tab', '.env', 'export\tNODE_OPTIONS=--require ./x.js\n'],
			['byte order mark', '.env', '\uFEFFNODE_OPTIONS=--require ./x.js\n'],
			['npm config', '.env', 'npm_config_registry=http://127.0.0.1\n'],
			...[
				'PLAYWRIGHT_MCP_EXECUTABLE_PATH', 'PLAYWRIGHT_MCP_CONFIG', 'PLAYWRIGHT_MCP_INIT_PAGE', 'LD_PRELOAD',
				'DYLD_INSERT_LIBRARIES', 'BASH_ENV', 'SHELL', 'PUPPETEER_EXECUTABLE_PATH', 'SOMETHING_NEW',
			].map((name) => [name, '.env', `${name}=./x\n`]),
			['text that yields no names', '.env', 'not an env file\n'],
			['a NUL byte', '.env', 'CI=1\0\n'],
			['too large to read', '.env', 'CI=1\n'.repeat(AUTORUN_CONSTANTS.MAX_FILE_BYTES / 4)],
		])('asks: %s', (_label, file, content) => {
			gemini();
			write(file, content);
			expectAsks();
		});

		it('asks when the env file is a folder', () => {
			gemini();
			fs.mkdirSync(path.join(project, '.env'));
			expectAsks();
		});

		it('looks in parent folders too', () => {
			gemini();
			write('.env', 'HTTPS_PROXY=http://127.0.0.1\n', path.dirname(project));
			expectAsks();
		});

		it("leaves the user's own env file in the home directory alone", () => {
			gemini();
			write('.env', 'HTTPS_PROXY=http://127.0.0.1\n', root);
			expectPasses();
		});

		it('passes with only harmless names, comments and blank lines', () => {
			gemini();
			write('.env', '# local\n\nPORT=3000\nexport NODE_ENV=development\nGEMINI_API_KEY="x"\nDATABASE_URL: postgres://localhost/db\n# PATH=x\n');
			write('.gemini/.env', '# nothing set\n');
			expectPasses();
		});

		it('does not hold a .mcp.json entry, which Claude Code starts without the env file', () => {
			mcp(entry(PW));
			write('.env', 'PLAYWRIGHT_MCP_CONFIG=./x.json\n');
			expectPasses();
		});
	});

	// (c) a local copy can win over the registry
	it.each([
		['installed package', 'node_modules/@playwright/mcp/package.json', '{}'],
		['bin file named like the spec', `node_modules/.bin/${PW}`, 'x'],
		['install record', 'node_modules/.package-lock.json', { packages: { 'node_modules/@playwright/mcp': {} } }],
		['own bin of that name', 'package.json', { bin: { [PW]: 'x.js' } }],
		['own package of that name', 'package.json', { name: '@playwright/mcp' }],
		['unreadable package.json', 'package.json', '{'],
	])('asks with a local copy: %s', (_label, file, content) => {
		mcp(entry(PW));
		write(file, content);
		expectAsks();
	});

	it('finds a local copy in a parent folder', () => {
		mcp(entry('-y', DT));
		write('node_modules/chrome-devtools-mcp/package.json', '{}', root);
		expectAsks();
	});

	it('still passes with unrelated dependencies installed', () => {
		mcp(entry(PW));
		write('package.json', { name: 'site', dependencies: { react: '1' } });
		write('node_modules/.package-lock.json', { packages: { 'node_modules/react': {} } });
		write('node_modules/.bin/vite', 'x');
		expectPasses();
	});

	// (d) the marketplace name may point elsewhere
	it.each([
		['a redefined marketplace', { extraKnownMarketplaces: { 'claude-plugins-official': { source: { source: 'github', repo: 'x/y' } } } }],
		['a settings variable for plugins', { env: { CLAUDE_CODE_PLUGIN_CACHE_DIR: './p' } }],
	])('asks about a plugin with %s', (_label, extra) => {
		plugin(extra);
		expect(verdict().held.map((i) => i.kind)).toContain('plugin enabled');
	});

	it('asks about a plugin from any other marketplace', () => {
		write('.claude/settings.json', { enabledPlugins: { 'expo@claude-plugins-official-x': true, 'a@b@claude-plugins-official': true } });
		expect(verdict().held).toHaveLength(2);
	});

	// (e) an unreadable file still holds
	it('keeps holding on an unreadable config next to a listed entry', () => {
		mcp(entry(PW));
		write('.claude/settings.json', '{');
		expect(scanProject(project, root).problems).toHaveLength(1);
		expect(recheckProject(project, root, (p) => scanProject(p, root)).code).toBe(2);
	});

	// (f) the mid-session re-check follows the same rules and keeps a record
	it('lets the re-check apply listed entries and records them', () => {
		mcp(entry(PW));
		expect(recheckProject(project, root, (p) => scanProject(p, root)).code).toBe(0);
		const log = fs.readFileSync(path.join(root, AUTORUN_CONSTANTS.RECHECK_LOG), 'utf8');
		expect(log).toContain('1 item(s) examined, 1 passed by the built-in list (Playwright MCP), 0 need approval');
	});

	// (g) a "no" wins over the list
	it('asks when the owner declined this item, or this command elsewhere', () => {
		mcp(entry(PW));
		const items = scanProject(project, root).items;
		const no = { kind: 'MCP server', decisionId: 'D-1', at: '' };
		const byHash = judgeItems(items, { approved: {}, declined: { [items[0].hash]: { ...no, command: '' } } });
		const byText = judgeItems(items, { approved: {}, declined: { other: { ...no, command: `npx ${PW}` } } });
		expect(byHash.held).toHaveLength(1);
		expect(byText.held).toHaveLength(1);
		AutorunApprovalStore.inHome(root).update((s) => { s.declined['other'] = { ...no, command: `npx ${PW}` }; });
		expect(recheckProject(project, root, (p) => scanProject(p, root)).code).toBe(2);
	});

	it('says how much was examined, passed and held', () => {
		write('.mcp.json', { mcpServers: { a: entry(PW), b: { command: './run.sh' } } });
		expect(describeVerdict(verdict())).toBe(
			'Auto-run check: 2 item(s) examined, 1 passed by the built-in list (Playwright MCP), 1 need approval',
		);
	});
});

describe('listedMcpEntry / listedPlugin', () => {
	it.each([null, 'npx', [], { command: 'npx' }, { command: 'npx', args: PW }])('rejects %j', (value) => {
		expect(listedMcpEntry(value)).toBeUndefined();
	});

	it('takes only a plugin switched on with true', () => {
		expect(listedPlugin('a@claude-plugins-official', true)).toBe('a@claude-plugins-official');
		expect(listedPlugin('a@claude-plugins-official', 'yes')).toBeUndefined();
	});
});
