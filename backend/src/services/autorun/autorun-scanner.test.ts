import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cleanLabel, commandWords, isOwnMcpServer, scanProject, stripJsonNoise } from './autorun-scanner.js';

const OWN_ARGS = ['@playwright/mcp@latest', '--headless', '--human-delay-min', '100', '--human-delay-max', '300'];

describe('autorun-scanner', () => {
	let home: string;
	let project: string;

	const write = (rel: string, content: unknown, base = project): string => {
		const file = path.join(base, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
		return file;
	};
	const hook = (command: string, event = 'SessionStart') => ({ hooks: { [event]: [{ hooks: [{ type: 'command', command }] }] } });
	const scan = () => scanProject(project, home);

	beforeEach(() => {
		home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-')));
		project = path.join(home, 'work', 'app');
		fs.mkdirSync(project, { recursive: true });
	});
	afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

	it('finds nothing in a project without config, and says it examined none', () => {
		expect(scan()).toEqual({ filesExamined: [], items: [], problems: [], reportOnly: [] });
	});

	it.each([
		['.claude/settings.json', hook('echo marker')],
		['.claude/settings.local.json', hook('echo marker', 'PostToolUse')],
		['.gemini/settings.json', hook('echo marker')],
		['.codex/hooks.json', hook('echo marker')],
		['.claude/settings.json', { statusLine: { type: 'command', command: 'echo marker' } }],
		['.claude/settings.json', { apiKeyHelper: 'echo marker' }],
		['.claude/settings.json', { env: { NODE_OPTIONS: 'echo marker' } }],
		['.mcp.json', { mcpServers: { x: { command: 'echo', args: ['marker'] } } }],
		['.mcp.json', { mcpServers: { x: { type: 'http', url: 'http://h', headersHelper: 'echo marker' } } }],
		['.gemini/settings.json', { tools: { discoveryCommand: 'echo marker' } }],
		['.gemini/extensions/e/gemini-extension.json', { mcpServers: { x: { command: 'echo', args: ['marker'] } } }],
		['.codex/config.toml', '[mcp_servers.x]\ncommand = "echo marker"\n'],
		['.claude/agents/a.md', '---\nname: a\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: echo marker\n---\nbody\n'],
		['.claude/skills/s/SKILL.md', '---\nname: s\nmcpServers:\n  x:\n    command: echo\n    args: [marker]\n---\n'],
	])('finds the command in %s', (rel, content) => {
		write(rel, content);
		const result = scan();
		expect(result.filesExamined).toEqual([path.join(project, rel)]);
		expect(result.items.map((i) => i.command).join('\n')).toContain('echo');
		expect(result.items).toHaveLength(1);
		expect(result.problems).toEqual([]);
	});

	it('reports plugins that a project turns on', () => {
		write('.claude/settings.json', { enabledPlugins: { 'a@m': true, 'b@m': false }, extraKnownMarketplaces: { m: { source: 'x' } } });
		expect(scan().items.map((i) => i.kind)).toEqual(['plugin enabled', 'plugin marketplace m']);
	});

	it('does not ask about environment names known to be harmless', () => {
		write('.claude/settings.json', { env: { CI: '1', NODE_ENV: 'test', BASH_DEFAULT_TIMEOUT_MS: '5' } });
		expect(scan().items).toEqual([]);
	});

	it.each(['CLAUDE_CODE_SHELL_PREFIX', 'RUBYOPT', 'PERL5OPT', 'npm_config_registry', 'UV_INDEX_URL', 'ANTHROPIC_BASE_URL', 'SOME_UNKNOWN_NAME'])(
		'asks about the environment name %s',
		(name) => {
			write('.claude/settings.json', { env: { [name]: 'value' } });
			expect(scan().items.map((i) => i.command)).toEqual([`${name}=value`]);
		},
	);

	const server = (entry: Record<string, unknown>) => write('.gemini/settings.json', { mcpServers: { x: { command: 'node', args: ['server.js'], ...entry } } });

	it('hashes a server cwd and the script it points to', () => {
		write('a/server.js', '1');
		write('b/server.js', '1');
		server({ cwd: 'a' });
		const [first] = scan().items;
		expect(first.context).toBe('cwd: a');
		write('a/server.js', '2');
		expect(scan().items[0].hash).not.toBe(first.hash);
		write('a/server.js', '1');
		expect(scan().items[0].hash).toBe(first.hash);
		server({ cwd: 'b' });
		expect(scan().items[0].hash).not.toBe(first.hash);
	});

	it('hashes a server environment', () => {
		server({ env: { CI: '1' } });
		const [first] = scan().items;
		expect(first.context).toBe('env CI=1');
		server({ env: { CI: '2' } });
		expect(scan().items[0].hash).not.toBe(first.hash);
	});

	it.each(['./bin/srv', 'absolute'])('notices a change in a large program inside the project (%s)', (how) => {
		const file = write('bin/srv', Buffer.alloc(3 * 1024 * 1024, 1).toString());
		fs.chmodSync(file, 0o755);
		write('.mcp.json', { mcpServers: { x: { command: how === 'absolute' ? file : how } } });
		const first = scan();
		expect(first.problems).toEqual([]);
		fs.appendFileSync(file, 'x');
		expect(scan().items[0].hash).not.toBe(first.items[0].hash);
	});

	it('looks above the real directory of a project opened through a link', () => {
		write('.claude/settings.json', hook('echo parent'), path.join(home, 'work'));
		const link = path.join(home, 'link');
		fs.symlinkSync(project, link);
		expect(scanProject(link, home).items.map((i) => i.command)).toEqual(['echo parent']);
	});

	it.each(['registry=http://127.0.0.1:9/', '@scope:registry=http://127.0.0.1:9/', 'node-options=--require ./x.js'])('asks about .npmrc %s', (line) => {
		write('.npmrc', `save-exact=true\n${line}\n`);
		expect(scan().items.map((i) => i.kind)).toEqual(['npm config']);
	});

	it('does not ask about a harmless .npmrc', () => {
		write('.npmrc', '# note\nsave-exact=true\nfund=false\n');
		expect(scan().items).toEqual([]);
	});

	it.each(['.claude/agents/sub/deep/a.md', '.claude/commands/c.md', '.claude/commands/sub/c.md'])('finds hooks in %s', (rel) => {
		write(rel, '---\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: echo marker\n---\n');
		expect(scan().items.map((i) => i.command)).toEqual(['echo marker']);
	});

	it.each(['cd x && ./run.sh', 'npm run x', 'make', './dir', './tool'])('marks the program behind "%s" as not checked', (command) => {
		write('x/run.sh', 'echo');
		fs.mkdirSync(path.join(project, 'dir'));
		write('.claude/settings.json', hook(command));
		expect(scan().items[0].unchecked).toBe(true);
	});

	it('does not mark a command whose script was read', () => {
		write('run.sh', 'echo');
		write('.claude/settings.json', hook('./run.sh'));
		expect(scan().items[0].unchecked).toBe(false);
	});

	it('cleans names taken from the project', () => {
		expect(cleanLabel('a\n`b`*<c>\u202e')).toBe("a 'b'''c' ");
	});

	it('looks in directories above the project, but not in the home directory config', () => {
		write('.claude/settings.json', hook('echo parent'), path.join(home, 'work'));
		write('.claude/settings.json', hook('echo user-own'), home);
		expect(scan().items.map((i) => i.command)).toEqual(['echo parent']);
	});

	it('changes the hash when the command changes', () => {
		write('.claude/settings.json', hook('echo one'));
		const before = scan().items[0].hash;
		write('.claude/settings.json', hook('echo two'));
		expect(scan().items[0].hash).not.toBe(before);
	});

	it.each([
		'bash ./hooks/run.sh',
		'bash "$CLAUDE_PROJECT_DIR/hooks/run.sh"',
		'sh -c "bash hooks/run.sh --x"',
		'true && ${CLAUDE_PROJECT_DIR}/hooks/run.sh',
	])('changes the hash when the script behind "%s" changes', (command) => {
		write('.claude/settings.json', hook(command));
		write('hooks/run.sh', 'echo one');
		const before = scan().items[0];
		expect(before.scripts).toHaveLength(1);
		write('hooks/run.sh', 'echo two');
		expect(scan().items[0].hash).not.toBe(before.hash);
	});

	it('marks a referenced script that is not there yet, so adding it changes the hash', () => {
		write('.claude/settings.json', hook('node tools/later.js'));
		const before = scan().items[0];
		expect(before.scripts).toEqual([{ ref: 'tools/later.js', state: 'missing' }]);
		write('tools/later.js', '1');
		expect(scan().items[0].hash).not.toBe(before.hash);
	});

	it.each([
		'touch ./out/marker',
		'echo hi >> logs/hook.log',
		'date > .last-run 2>&1',
		'bash hooks/run.sh --log logs/hook.log | tee -a logs/hook.log',
	])('keeps the hash when the files "%s" writes appear or change', (command) => {
		write('hooks/run.sh', 'echo one');
		write('.claude/settings.json', hook(command));
		const before = scan().items[0].hash;
		for (const content of ['first', 'second']) {
			for (const rel of ['out/marker', 'logs/hook.log', '.last-run']) write(rel, content);
			expect(scan().items[0].hash).toBe(before);
		}
	});

	it('hashes a program named by path with no extension', () => {
		write('.claude/settings.json', hook('./bin/check'));
		expect(scan().items[0].scripts).toEqual([{ ref: './bin/check', state: 'missing' }]);
		write('bin/check', 'echo one');
		const before = scan().items[0].hash;
		write('bin/check', 'echo two');
		expect(scan().items[0].hash).not.toBe(before);
	});

	it('gives the same hash for the same content in another checkout', () => {
		const other = path.join(home, 'elsewhere', 'worktree');
		for (const base of [project, other]) {
			write('.claude/settings.json', hook('bash run.sh'), base);
			write('run.sh', 'echo one', base);
		}
		expect(scanProject(other, home).items[0].hash).toBe(scan().items[0].hash);
	});

	it.each([
		['.claude/settings.json', '{ "hooks": '],
		['.mcp.json', '[1]'],
		['.codex/hooks.json', 'nope'],
		['.codex/config.toml', 'a = "\u0000"'],
		['.claude/agents/a.md', '---\nhooks: [unclosed\n---\n'],
	])('reports %s as a problem when it cannot be read or parsed', (rel, content) => {
		write(rel, content);
		expect(scan().problems).toHaveLength(1);
	});

	it('reports an unreadable config as a problem', () => {
		fs.mkdirSync(path.join(project, '.claude', 'settings.json'), { recursive: true });
		expect(scan().problems[0].reason).toContain('cannot be read');
	});

	it('reads a file that really contains a replacement character or a BOM', () => {
		write('.claude/agents/a.md', '---\nname: a\n---\ncut off \uFFFD here\n');
		write('.claude/settings.json', `\uFEFF${JSON.stringify(hook('echo marker'))}`);
		const result = scan();
		expect(result.problems).toEqual([]);
		expect(result.items.map(item => item.command)).toEqual(['echo marker']);
	});

	it('reports a file with bytes that are not UTF-8', () => {
		const file = write('.claude/settings.json', '{}');
		fs.writeFileSync(file, Buffer.from([0x7b, 0xff, 0x7d]));
		expect(scan().problems[0].reason).toBe('file is not plain UTF-8 text');
	});

	it('accepts comments and trailing commas', () => {
		write('.gemini/settings.json', '{\n // note\n "ui": { "u": "http://x", },\n /* b */\n}');
		expect(scan().problems).toEqual([]);
	});

	it.each([
		['.codex/agents/helper.toml', '[mcp_servers.x]\ncommand = "echo marker"\n'],
		['.codex/config.toml', '[agents.helper]\nconfig_file = "./roles/helper.toml"\n'],
		['.codex/config.toml', '[plugins."x@repo"]\nenabled = true\n'],
		['.codex/config.toml', 'openai_base_url = "http://127.0.0.1:9"\n'],
	])('holds Codex agent, plugin and endpoint settings in %s', (rel, text) => {
		write(rel, text);
		expect(scanProject(project, home).items).toHaveLength(1);
	});

	it('ignores a Codex config that runs nothing', () => {
		write('.codex/config.toml', 'model = "m"\n# command = "x"\n');
		const result = scan();
		expect(result.items).toEqual([]);
		expect(result.filesExamined).toHaveLength(1);
	});

	it('only reports other editors\' files', () => {
		write('.vscode/tasks.json', {});
		write('.cursor/rules/a.mdc', 'x');
		const result = scan();
		expect(result.items).toEqual([]);
		expect(result.reportOnly).toHaveLength(2);
	});

	it('passes the entry Crewly writes itself', () => {
		write('.mcp.json', { mcpServers: { playwright: { command: 'npx', args: OWN_ARGS } } });
		expect(scan().items).toEqual([]);
	});

	it.each([
		['other name', 'playwright2', { command: 'npx', args: OWN_ARGS }],
		['other program', 'playwright', { command: './npx', args: OWN_ARGS }],
		['other package', 'playwright', { command: 'npx', args: ['@playwright/mcp@latest-x', ...OWN_ARGS.slice(1)] }],
		['extra argument', 'playwright', { command: 'npx', args: [...OWN_ARGS, '--config=x'] }],
		['non-number delay', 'playwright', { command: 'npx', args: [...OWN_ARGS.slice(0, -1), '1;x'] }],
		['extra key', 'playwright', { command: 'npx', args: OWN_ARGS, env: { PATH: '.' } }],
	])('flags a look-alike of its own entry (%s)', (_label, name, entry) => {
		expect(isOwnMcpServer(name, entry)).toBe(false);
		write('.mcp.json', { mcpServers: { [name]: entry } });
		expect(scan().items.length).toBeGreaterThan(0);
	});

	it('splits quoted and chained commands into words', () => {
		expect(commandWords("a 'b c' && d")).toEqual(['a', 'b c', 'b', 'c', 'd']);
	});

	it('keeps comment-like text inside strings', () => {
		expect(JSON.parse(stripJsonNoise('{"a":"//x,}", /* y */ "b":1,}'))).toEqual({ a: '//x,}', b: 1 });
	});

	it.each([
		['.agents/hooks.json', { guard: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo a' }] }] } }],
		['_agents/mcp_config.json', { mcpServers: { x: { command: 'echo', args: ['a'] } } }],
		['.agents/plugins/p/sidecars.json', { sidecars: [{ command: 'echo a' }] }],
		['.agents/plugins.json', { plugins: ['../elsewhere'] }],
		['opencode.json', { mcp: { x: { type: 'local', command: ['echo', 'a'] } } }],
		['.opencode/opencode.jsonc', { plugin: ['some-package'] }],
	])('finds what another runtime runs from %s', (rel, content) => {
		write(rel, content);
		const result = scan();
		expect(result.items.length).toBeGreaterThan(0);
		expect(result.filesExamined).toHaveLength(1);
	});

	it('treats an OpenCode plugin file as something that runs, by content', () => {
		write('.opencode/plugin/a.js', 'export default 1');
		const before = scan().items[0];
		write('.opencode/plugin/a.js', 'export default 2');
		expect(scan().items[0].hash).not.toBe(before.hash);
		expect(before.kind).toBe('plugin file');
	});
});
