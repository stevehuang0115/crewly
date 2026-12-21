jest.mock('chalk', () => {
	const plain = (text: string): string => text;
	return { __esModule: true, default: { blue: plain, gray: plain, green: plain, yellow: plain, red: plain } };
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandResult, HarnessStatus } from '../../../backend/src/services/harness/harness.types.js';
import { CONNECT_CONSTANTS, claudeCommandPath, connectCommand, crewlyCommandFile, describeTool, mcpServerCommandLine, type ConnectDeps } from './connect.js';

const ok: CommandResult = { code: 0, stdout: '', stderr: '' };

function tool(id: string, displayName: string, installed: boolean, loginState: HarnessStatus['loginState'], retired = false): HarnessStatus {
	return { id, displayName, installed, loginState, retired } as unknown as HarnessStatus;
}

describe('crewly connect', () => {
	let home: string;
	let lines: string[];
	let calls: string[];

	function deps(over: Partial<ConnectDeps> = {}): ConnectDeps {
		return {
			homeDir: home,
			env: { PATH: '/usr/bin' },
			log: (line) => lines.push(line),
			listStatuses: async () => [tool('claude-code', 'Claude Code', true, 'logged_in'), tool('codex-cli', 'Codex', true, 'logged_out'), tool('gemini-cli', 'Gemini CLI', false, 'unknown', true)],
			resolve: (command) => (command === 'claude' || command === 'codex' ? `/bin/${command}` : null),
			run: async (command, args) => {
				calls.push(`${path.basename(command)} ${args.join(' ')}`);
				return command.endsWith('codex') && args[1] === 'get' ? { code: 1, stdout: '', stderr: 'No MCP server named crewly' } : ok;
			},
			ensureBackend: async () => 'started',
			...over,
		};
	}

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'crewly-connect-'));
		lines = [];
		calls = [];
	});

	afterEach(() => {
		fs.rmSync(home, { recursive: true, force: true });
	});

	it('adds the MCP server to Claude Code and Codex, writes /crewly and starts the backend', async () => {
		const ensureBackend = jest.fn().mockResolvedValue('started');
		const code = await connectCommand({}, deps({ ensureBackend }));

		expect(code).toBe(0);
		expect(calls).toEqual([
			'claude mcp add --scope user crewly -- npx -y crewly mcp-server',
			'codex mcp get crewly',
			'codex mcp add crewly -- npx -y crewly mcp-server',
		]);
		const file = path.join(home, '.claude', 'commands', 'crewly.md');
		expect(fs.readFileSync(file, 'utf8')).toBe(crewlyCommandFile());
		expect(ensureBackend).toHaveBeenCalledTimes(1);
		const out = lines.join('\n');
		expect(out).toContain('Claude Code: signed in');
		expect(out).toContain('Codex: installed, not signed in');
		expect(out).not.toContain('Gemini CLI');
		expect(out).toContain('Crewly is connected.');
	});

	it('uses the installed crewly when there is one', async () => {
		await connectCommand({}, deps({ resolve: (command) => `/bin/${command}` }));
		expect(calls[0]).toBe('claude mcp add --scope user crewly -- crewly mcp-server');
	});

	it('is safe to run twice', async () => {
		const run: ConnectDeps['run'] = async (command, args) => {
			calls.push(`${path.basename(command)} ${args.join(' ')}`);
			if (command.endsWith('claude')) return { code: 1, stdout: '', stderr: 'MCP server crewly already exists in user config' };
			return ok;
		};
		const code = await connectCommand({}, deps({ run, ensureBackend: async () => 'running' }));
		expect(code).toBe(0);
		expect(calls).toEqual(['claude mcp add --scope user crewly -- npx -y crewly mcp-server', 'codex mcp get crewly']);
		expect(lines.join('\n')).toContain('Claude Code: already connected');
		expect(lines.join('\n')).toContain('Codex: already connected');
		expect(lines.join('\n')).toContain('Already running.');
	});

	it('stops with exit 2, changing nothing, when no tool is signed in', async () => {
		const ensureBackend = jest.fn();
		const code = await connectCommand({}, deps({ ensureBackend, listStatuses: async () => [tool('claude-code', 'Claude Code', true, 'logged_out')] }));
		expect(code).toBe(CONNECT_CONSTANTS.EXIT_NEEDS_SIGN_IN);
		expect(calls).toEqual([]);
		expect(ensureBackend).not.toHaveBeenCalled();
		expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
	});

	it('--dry-run and --no-start change nothing they should not', async () => {
		const ensureBackend = jest.fn();
		expect(await connectCommand({ dryRun: true }, deps({ ensureBackend }))).toBe(0);
		expect(calls).toEqual([]);
		expect(ensureBackend).not.toHaveBeenCalled();
		expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);

		expect(await connectCommand({ start: false }, deps({ ensureBackend }))).toBe(0);
		expect(ensureBackend).not.toHaveBeenCalled();
		expect(lines.join('\n')).toContain('Not started (--no-start)');
	});

	it('never replaces or removes a /crewly command it did not write', async () => {
		const file = claudeCommandPath(home, {});
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, 'my own command');
		await connectCommand({}, deps());
		await connectCommand({ undo: true }, deps());
		expect(fs.readFileSync(file, 'utf8')).toBe('my own command');
	});

	it('reports a failure with exit 1 and still does the other steps', async () => {
		const run: ConnectDeps['run'] = async (command, args) => (command.endsWith('claude') ? { code: 1, stdout: '', stderr: 'error: unknown option\nmore' } : args[1] === 'get' ? { code: 1, stdout: '', stderr: '' } : ok);
		const code = await connectCommand({}, deps({ run }));
		expect(code).toBe(1);
		expect(lines.join('\n')).toContain('Claude Code: could not add it: error: unknown option');
		expect(lines.join('\n')).toContain('Codex: added');
	});

	it('--undo removes the MCP entries and its own command file, and leaves the backend', async () => {
		await connectCommand({}, deps());
		calls = [];
		const ensureBackend = jest.fn();
		expect(await connectCommand({ undo: true }, deps({ ensureBackend }))).toBe(0);
		expect(calls).toEqual(['claude mcp remove --scope user crewly', 'codex mcp get crewly']);
		expect(lines.join('\n')).toContain('Codex: no "crewly" MCP server to remove');
		expect(fs.existsSync(claudeCommandPath(home, {}))).toBe(false);
		expect(ensureBackend).not.toHaveBeenCalled();
	});

	it('helpers', () => {
		expect(mcpServerCommandLine(() => null)).toEqual(['npx', '-y', 'crewly', 'mcp-server']);
		expect(claudeCommandPath('/h', { CLAUDE_CONFIG_DIR: '/cfg' })).toBe(path.join('/cfg', 'commands', 'crewly.md'));
		expect(describeTool(tool('x', 'X', true, 'unknown'))).toBe('X: installed, sign-in not confirmed');
		expect(describeTool(tool('x', 'X', false, 'unknown'))).toBe('X: not installed');
		expect(crewlyCommandFile()).toContain('$ARGUMENTS');
	});
});
