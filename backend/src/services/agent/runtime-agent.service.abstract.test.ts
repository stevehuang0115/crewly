import { RuntimeAgentService } from './runtime-agent.service.abstract.js';
import { SessionCommandHelper } from '../session/index.js';
import { RUNTIME_TYPES, ORCHESTRATOR_SESSION_NAME, ROLE_DISALLOWED_TOOLS, type RuntimeType } from '../../constants.js';
import * as settingsServiceModule from '../settings/settings.service.js';
import { getDefaultSettings } from '../../types/settings.types.js';
import { readFile } from 'fs/promises';
import { safeReadJson } from '../../utils/file-io.utils.js';
import { codexSupportsNoDaemon, codexSupportsFlag } from './codex-daemon.utils.js';

// Mock fs/promises at module level so the static import in the source file is intercepted
jest.mock('fs/promises', () => ({
	readFile: jest.fn(),
}));

jest.mock('../../utils/file-io.utils.js', () => ({
	safeReadJson: jest.fn(),
	atomicWriteJson: jest.fn().mockResolvedValue(undefined),
}));

// `codex --help` must not run in unit tests; the launch tests assume a Codex
// that has --no-daemon (0.157+) unless a test says otherwise.
jest.mock('./codex-daemon.utils.js', () => {
	const actual = jest.requireActual('./codex-daemon.utils.js');
	// codexSupportsFlag: the credential guard's --dangerously-bypass-hook-trust
	// probe. False by default (never spawns a real codex); its own tests set it.
	return { ...actual, codexSupportsNoDaemon: jest.fn().mockResolvedValue(true), codexSupportsFlag: jest.fn().mockResolvedValue(false) };
});

const mockReadFile = readFile as jest.MockedFunction<typeof readFile>;
const mockCodexSupportsNoDaemon = codexSupportsNoDaemon as jest.MockedFunction<typeof codexSupportsNoDaemon>;
const mockSafeReadJson = safeReadJson as jest.MockedFunction<typeof safeReadJson>;

// Test implementation of abstract class
class TestRuntimeService extends RuntimeAgentService {
	runtime: RuntimeType = RUNTIME_TYPES.CLAUDE_CODE;
	constructor(sessionHelper: SessionCommandHelper, projectRoot: string) {
		super(sessionHelper, projectRoot);
	}

	protected getRuntimeType(): RuntimeType {
		return this.runtime;
	}

	protected async detectRuntimeSpecific(sessionName: string): Promise<boolean> {
		return sessionName === 'test-session-running';
	}

	protected getRuntimeReadyPatterns(): string[] {
		return ['Ready', 'Welcome'];
	}

	protected getRuntimeErrorPatterns(): string[] {
		return ['Error', 'Failed'];
	}

	protected getRuntimeExitPatterns(): RegExp[] {
		return [/Test exited/i, /Session ended/i];
	}
}

describe('RuntimeAgentService (Abstract)', () => {
	let service: TestRuntimeService;
	let mockSessionHelper: jest.Mocked<SessionCommandHelper>;
	const guardEnvBefore = process.env.CREWLY_CONTROL_PLANE_GUARD;

	afterAll(() => {
		if (guardEnvBefore === undefined) delete process.env.CREWLY_CONTROL_PLANE_GUARD;
		else process.env.CREWLY_CONTROL_PLANE_GUARD = guardEnvBefore;
	});

	beforeEach(() => {
		// The launch-command tests below assert exact command lines and are not
		// about the control-plane guard; it is switched on explicitly in its own
		// describe ('control-plane guard injection').
		process.env.CREWLY_CONTROL_PLANE_GUARD = '0';
		mockSessionHelper = {
			capturePane: jest.fn(),
			sendKey: jest.fn(),
			sendEnter: jest.fn(),
			sendCtrlC: jest.fn(),
			sendMessage: jest.fn(),
			sendShellLine: jest.fn(),
			sendEscape: jest.fn(),
			clearCurrentCommandLine: jest.fn(),
			sessionExists: jest.fn(),
			createSession: jest.fn(),
			killSession: jest.fn(),
			setEnvironmentVariable: jest.fn(),
			writeRaw: jest.fn(),
			getSession: jest.fn(),
			getRawHistory: jest.fn(),
			getTerminalBuffer: jest.fn(),
			backend: {},
		} as any;

		// Reset the mock for readFile before each test
		mockReadFile.mockReset();

		service = new TestRuntimeService(mockSessionHelper, '/test/project');
	});

	describe('sendShellCommandsToSession — shell history stays off', () => {
		const shellBefore = process.env.SHELL;
		afterEach(() => {
			if (shellBefore === undefined) delete process.env.SHELL;
			else process.env.SHELL = shellBefore;
		});

		it('types the history-off line first and space-prefixes every other line', async () => {
			process.env.SHELL = '/bin/zsh';
			await service['sendShellCommandsToSession']('s1', ['claude --dangerously-skip-permissions'], '/proj');

			const typed = mockSessionHelper.sendShellLine.mock.calls.map((c: unknown[]) => c[1] as string);
			expect(typed[0]).toMatch(/^ unset HISTFILE;/);
			expect(typed[0]).toContain('setopt HIST_IGNORE_SPACE');
			expect(typed[0]).toContain('set +o history');
			expect(typed[1]).toBe(" cd '/proj'");
			expect(typed[2]).toMatch(/^ export PATH=/);
			expect(typed[3]).toBe(' claude --dangerously-skip-permissions');
			for (const line of typed) {
				expect(line.startsWith(' ')).toBe(true);
				expect(line).not.toMatch(/export \w*(API_KEY|TOKEN|SECRET)=/);
			}
		});

		it('skips the history-off line for a shell it does not know, still space-prefixing', async () => {
			process.env.SHELL = '/usr/local/bin/nu';
			await service['sendShellCommandsToSession']('s1', ['codex'], '/proj');

			const typed = mockSessionHelper.sendShellLine.mock.calls.map((c: unknown[]) => c[1] as string);
			expect(typed[0]).toBe(" cd '/proj'");
			expect(typed[typed.length - 1]).toBe(' codex');
		});
	});

	describe('sendShellCommandsToSession — project path is quoted (CREW-967)', () => {
		it.each([
			['$(touch x)', "/p/$(touch x)"],
			['backtick', '/p/`touch x`'],
			['double quote', '/p/a"; touch x; "'],
			['single quote', "/p/a'; touch x; '"],
			['newline', '/p/a\ntouch x'],
		])('keeps a %s payload inside one single-quoted word', async (_name, evil) => {
			await service['sendShellCommandsToSession']('s1', ['codex'], evil);
			const typed = mockSessionHelper.sendShellLine.mock.calls.map((c: unknown[]) => c[1] as string);
			const cd = typed.find((l: string) => l.startsWith(' cd ')) as string;
			expect(cd).toBe(` cd '${evil.replace(/'/g, `'\\''`)}'`);
			// Nothing after the opening quote is outside quotes except the '\'' escapes.
			const body = cd.slice(' cd '.length).replace(/'\\''/g, '');
			expect(body.startsWith("'")).toBe(true);
			expect(body.endsWith("'")).toBe(true);
			expect(body.slice(1, -1)).not.toContain("'");
		});
	});

	describe('constructor', () => {
		it('should initialize with session helper and project root', () => {
			expect(service['sessionHelper']).toBe(mockSessionHelper);
			expect(service['projectRoot']).toBe('/test/project');
			expect(service['logger']).toBeDefined();
		});

		it('should initialize detection state maps', () => {
			expect(service['detectionInProgress']).toBeInstanceOf(Map);
			expect(service['detectionResults']).toBeInstanceOf(Map);
		});
	});

	describe('detectRuntimeWithCommand', () => {
		it('should return true for running runtime session', async () => {
			const result = await service.detectRuntimeWithCommand('test-session-running');
			expect(result).toBe(true);
		});

		it('should return false for non-running runtime session', async () => {
			const result = await service.detectRuntimeWithCommand('test-session-stopped');
			expect(result).toBe(false);
		});

		it('should use cached results within cache timeout', async () => {
			// First call
			await service.detectRuntimeWithCommand('test-session-running');

			// Mock the concrete implementation to return different value
			const spy = jest.spyOn(service as any, 'detectRuntimeSpecific');
			spy.mockResolvedValue(false);

			// Second call should use cache (not call detectRuntimeSpecific again)
			const result = await service.detectRuntimeWithCommand('test-session-running');

			expect(result).toBe(true); // Should still be true from cache
		});

		it('should not run concurrent detections for same session', async () => {
			const spy = jest.spyOn(service as any, 'detectRuntimeSpecific');
			spy.mockImplementation(async () => {
				await new Promise(resolve => setTimeout(resolve, 100));
				return true;
			});

			// Start two concurrent detections
			const promise1 = service.detectRuntimeWithCommand('test-session');
			const promise2 = service.detectRuntimeWithCommand('test-session');

			const [result1, result2] = await Promise.all([promise1, promise2]);

			// Should only call detectRuntimeSpecific once due to concurrency protection
			expect(spy).toHaveBeenCalledTimes(1);
			expect(result1).toBe(true);
			expect(result2).toBe(true);
		});
	});

	describe('clearDetectionCache', () => {
		it('should clear cached detection result for session', async () => {
			// First call to cache result
			await service.detectRuntimeWithCommand('test-session-running');

			// Clear cache
			service.clearDetectionCache('test-session-running');

			// Mock to return different value
			const spy = jest.spyOn(service as any, 'detectRuntimeSpecific');
			spy.mockResolvedValue(false);

			// Should call detectRuntimeSpecific again since cache was cleared
			const result = await service.detectRuntimeWithCommand('test-session-running');
			expect(result).toBe(false);
			expect(spy).toHaveBeenCalled();
		});
	});

	describe('waitForRuntimeReady', () => {
		it('should return true when ready pattern is found', async () => {
			mockSessionHelper.capturePane.mockReturnValue('Welcome to the system');

			const result = await service['waitForRuntimeReady']('test-session', 1000);

			expect(result).toBe(true);
		});

		it('should return false when error pattern is found', async () => {
			mockSessionHelper.capturePane.mockReturnValue('Error: Failed to start');

			const result = await service['waitForRuntimeReady']('test-session', 1000);

			expect(result).toBe(false);
		});

		it('throws runtime_not_installed at once when bash cannot find the runtime CLI (B8 D1)', async () => {
			mockSessionHelper.capturePane.mockReturnValue('user@box:~$ claude --agent x\nbash: claude: command not found\nuser@box:~$ ');

			const err = await service['waitForRuntimeReady']('test-session', 30000, 2000).catch((e: unknown) => e);

			expect((err as { reason?: string }).reason).toBe('runtime_not_installed');
			expect((err as Error).message).toContain('Claude Code (`claude`) is not installed');
			expect(mockSessionHelper.capturePane).toHaveBeenCalledTimes(1);
		});

		it('should return false when timeout is reached', async () => {
			mockSessionHelper.capturePane.mockReturnValue('Loading...');

			const result = await service['waitForRuntimeReady']('test-session', 100);

			expect(result).toBe(false);
		});

		it('should return false immediately when error pattern is detected without waiting for timeout', async () => {
			mockSessionHelper.capturePane.mockReturnValue('Failed to initialize runtime');

			const startTime = Date.now();
			// Use a very long timeout to prove fail-fast behavior
			const result = await service['waitForRuntimeReady']('test-session', 30000, 2000);
			const elapsed = Date.now() - startTime;

			expect(result).toBe(false);
			// Should return well before the 30s timeout; allow generous margin for CI but
			// it must be significantly less than the timeout to prove fail-fast
			expect(elapsed).toBeLessThan(5000);
			// capturePane should only be called once since error is found on first check
			expect(mockSessionHelper.capturePane).toHaveBeenCalledTimes(1);
		});

		it('should detect the "Error" pattern alone in output', async () => {
			mockSessionHelper.capturePane.mockReturnValue('Error: something went wrong');

			const result = await service['waitForRuntimeReady']('test-session', 5000, 500);

			expect(result).toBe(false);
			expect(mockSessionHelper.capturePane).toHaveBeenCalledTimes(1);
		});

		it('should detect the "Failed" pattern alone in output', async () => {
			mockSessionHelper.capturePane.mockReturnValue('Connection Failed');

			const result = await service['waitForRuntimeReady']('test-session', 5000, 500);

			expect(result).toBe(false);
			expect(mockSessionHelper.capturePane).toHaveBeenCalledTimes(1);
		});

		it('should not false-positive when output contains no error or ready patterns', async () => {
			// Output that does not contain "Error", "Failed", "Ready", or "Welcome"
			mockSessionHelper.capturePane.mockReturnValue('Initializing system... please wait');

			const result = await service['waitForRuntimeReady']('test-session', 200, 50);

			expect(result).toBe(false);
			// Should have been called multiple times since it polled until timeout
			expect(mockSessionHelper.capturePane.mock.calls.length).toBeGreaterThan(1);
		});

		it('should match error pattern as a substring (includes-based matching)', async () => {
			// "Error" appears as a substring inside "RuntimeError" -- since the code uses
			// output.includes(pattern), this WILL match. This test documents that behavior.
			mockSessionHelper.capturePane.mockReturnValue('Caught a RuntimeError in module');

			const result = await service['waitForRuntimeReady']('test-session', 5000, 500);

			expect(result).toBe(false);
			expect(mockSessionHelper.capturePane).toHaveBeenCalledTimes(1);
		});

		it('should prioritize ready pattern over error pattern when both are present', async () => {
			// The code checks ready patterns BEFORE error patterns, so when both match,
			// the method should return true (ready takes priority).
			mockSessionHelper.capturePane.mockReturnValue('Welcome - Error log cleared');

			const result = await service['waitForRuntimeReady']('test-session', 5000, 500);

			expect(result).toBe(true);
			expect(mockSessionHelper.capturePane).toHaveBeenCalledTimes(1);
		});

		it('should detect error pattern appearing after initial clean output', async () => {
			// Simulate output changing over time: first call clean, second call has error
			let callCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				callCount++;
				if (callCount === 1) {
					return 'Initializing...';
				}
				return 'Initializing... Failed to connect';
			});

			const result = await service['waitForRuntimeReady']('test-session', 10000, 50);

			expect(result).toBe(false);
			// Should have been called at least twice: first clean, then with error
			expect(mockSessionHelper.capturePane.mock.calls.length).toBeGreaterThanOrEqual(2);
		});

		it('should handle capturePane throwing an error gracefully and continue polling', async () => {
			let callCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				callCount++;
				if (callCount === 1) {
					throw new Error('Session not found');
				}
				return 'Welcome to the runtime';
			});

			const result = await service['waitForRuntimeReady']('test-session', 10000, 50);

			expect(result).toBe(true);
			// Should have recovered from the error on first call and found ready on second
			expect(mockSessionHelper.capturePane.mock.calls.length).toBeGreaterThanOrEqual(2);
		});
	});

	describe('executeRuntimeInitScript', () => {
		it('should handle script execution method existence', async () => {
			// Test that the method exists and can be called
			expect(typeof service.executeRuntimeInitScript).toBe('function');
		});

		it('should handle script execution with different target paths', async () => {
			// Test that the method exists and can be called with different parameters
			const result = service.executeRuntimeInitScript('test-session', '/target/path');
			expect(result).toBeDefined();
		});
	});

	describe('runtime configuration', () => {
		it('should have access to runtime configuration', () => {
			// Test that the service has runtime configuration properties
			expect(service['getRuntimeType']()).toBe(RUNTIME_TYPES.CLAUDE_CODE);
		});

		it('should handle runtime configuration initialization', () => {
			// Test that runtime type is properly set during construction
			const runtimeType = service['getRuntimeType']();
			expect(runtimeType).toBeDefined();
			expect(typeof runtimeType).toBe('string');
		});
	});

	describe('script path resolution', () => {
		beforeEach(() => {
			mockReadFile.mockReset();
		});

		it('should construct correct path for initialization scripts in runtime_scripts directory', async () => {
			const scriptContent = 'echo "test command"\necho "another command"';
			mockReadFile.mockResolvedValue(scriptContent as any);

			const projectRoot = '/test/project';
			const testService = new TestRuntimeService(mockSessionHelper, projectRoot);

			const commands = await testService['loadInitScript']('initialize_gemini.sh');

			// Verify readFile was called with correct path including runtime_scripts directory
			expect(mockReadFile).toHaveBeenCalledWith(
				'/test/project/config/runtime_scripts/initialize_gemini.sh',
				'utf8'
			);
			expect(commands).toEqual(['echo "test command"', 'echo "another command"']);
		});

		it('should construct correct path for claude initialization script', async () => {
			const scriptContent = 'claude --version\necho "Claude ready"';
			mockReadFile.mockResolvedValue(scriptContent as any);

			const projectRoot = '/test/project';
			const testService = new TestRuntimeService(mockSessionHelper, projectRoot);

			await testService['loadInitScript']('initialize_claude.sh');

			expect(mockReadFile).toHaveBeenCalledWith(
				'/test/project/config/runtime_scripts/initialize_claude.sh',
				'utf8'
			);
		});

		it('should construct correct path for codex initialization script', async () => {
			const scriptContent = 'codex --help';
			mockReadFile.mockResolvedValue(scriptContent as any);

			const projectRoot = '/test/project';
			const testService = new TestRuntimeService(mockSessionHelper, projectRoot);

			await testService['loadInitScript']('initialize_codex.sh');

			expect(mockReadFile).toHaveBeenCalledWith(
				'/test/project/config/runtime_scripts/initialize_codex.sh',
				'utf8'
			);
		});

		it('should filter out empty lines and comments from script', async () => {
			const scriptContent = `
# This is a comment
echo "first command"

# Another comment
echo "second command"

`;
			mockReadFile.mockResolvedValue(scriptContent as any);

			const projectRoot = '/test/project';
			const testService = new TestRuntimeService(mockSessionHelper, projectRoot);

			const commands = await testService['loadInitScript']('test_script.sh');

			expect(commands).toEqual(['echo "first command"', 'echo "second command"']);
		});
	});

	describe('control-plane guard injection (Request 72c9427a)', () => {
		/** Stub the init script and capture the launched commands. */
		function stubLaunch(svc: RuntimeAgentService, command: string): jest.SpyInstance {
			jest.spyOn(svc as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(svc as any, 'loadInitScript').mockResolvedValue([command]);
			return jest.spyOn(svc as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);
		}

		// prepareControlPlaneGuard() (called from executeRuntimeInitScript) reads the
		// REAL filesystem via `getCrewlyHomePath()` — only 'fs/promises' is jest.mock'd
		// above, with just a `readFile` stub, so this describe block's tests were
		// already writing their generated settings/paths files under the real
		// developer machine's `~/.crewly/runtime/control-plane/`. WorkItem 70e54fbc:
		// since the fix enumerates real team directories under `<crewlyHome>/teams`
		// (control-plane-guard.service.ts listExistingTeamIds), that enumeration must
		// not depend on whatever teams happen to exist on the machine running the
		// test. Point CREWLY_HOME at an isolated temp dir with one known team.
		const realFs = jest.requireActual('fs') as typeof import('fs');
		const realOs = jest.requireActual('os') as typeof import('os');
		const realPath = jest.requireActual('path') as typeof import('path');
		const ORIGINAL_CREWLY_HOME = process.env.CREWLY_HOME;
		let cpgHome: string;
		let cpgTeamId: string;

		beforeEach(() => {
			delete process.env.CREWLY_CONTROL_PLANE_GUARD;
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockImplementation(() => {
				throw new Error('settings unavailable');
			});
			cpgHome = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'cpg-runtime-agent-'));
			cpgTeamId = 'team-cpg-test';
			realFs.mkdirSync(realPath.join(cpgHome, 'teams', cpgTeamId), { recursive: true });
			realFs.writeFileSync(realPath.join(cpgHome, 'teams', cpgTeamId, 'config.json'), '{}\n');
			process.env.CREWLY_HOME = cpgHome;
		});

		afterEach(() => {
			if (ORIGINAL_CREWLY_HOME === undefined) {
				delete process.env.CREWLY_HOME;
			} else {
				process.env.CREWLY_HOME = ORIGINAL_CREWLY_HOME;
			}
			realFs.rmSync(cpgHome, { recursive: true, force: true });
		});

		it('appends --settings <per-session file> after --disallowedTools for Claude Code', async () => {
			const send = stubLaunch(service, 'claude --dangerously-skip-permissions');
			await service.executeRuntimeInitScript('cpg-session', '/test/path');
			const [, commands] = send.mock.calls[0] as [string, string[]];
			expect(commands).toHaveLength(1);
			expect(commands[0]).toMatch(
				/^claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode --settings ".*\/runtime\/control-plane\/cpg-session\.settings\.json"$/,
			);
		});

		it('the injected settings file exists and holds the deny rules and the Bash hook', async () => {
			const send = stubLaunch(service, 'claude --dangerously-skip-permissions');
			await service.executeRuntimeInitScript('cpg-file', '/test/path');
			const [, commands] = send.mock.calls[0] as [string, string[]];
			const settingsPath = /--settings "([^"]+)"/.exec(commands[0])![1];
			const settings = JSON.parse(realFs.readFileSync(settingsPath, 'utf-8'));
			// WorkItem 70e54fbc / #798 review: only each existing team's own
			// config.json is protected, not the whole `teams/**` subtree (a team
			// dir also holds norms/wiki/prompts/sops/cron-tasks.json, which agents
			// write routinely). cpgTeamId is the one team fixture seeded above.
			expect(settings.permissions.deny).toContain(
				`Edit(/${realPath.join(cpgHome, 'teams', cpgTeamId, 'config.json')})`,
			);
			expect(settings.permissions.deny).not.toEqual(
				expect.arrayContaining([expect.stringMatching(/^Edit\(\/\/.*\/teams\/\*\*\)$/)]),
			);
			expect(settings.permissions.deny).toContain('Edit(//test/path/.claude/agents/**)');
			expect(settings.hooks.PreToolUse[0].matcher).toBe('Bash');
		});

		it('does not inject when the kill switch CREWLY_CONTROL_PLANE_GUARD=0 is set on the backend', async () => {
			process.env.CREWLY_CONTROL_PLANE_GUARD = '0';
			const send = stubLaunch(service, 'claude --dangerously-skip-permissions');
			await service.executeRuntimeInitScript('cpg-off', '/test/path');
			const [, commands] = send.mock.calls[0] as [string, string[]];
			expect(commands[0]).not.toContain('--settings');
		});

		it('keeps an owner-configured --settings instead of adding a second one', async () => {
			const send = stubLaunch(service, 'claude --dangerously-skip-permissions --settings /mine.json');
			await service.executeRuntimeInitScript('cpg-own', '/test/path');
			const [, commands] = send.mock.calls[0] as [string, string[]];
			expect(commands[0].match(/--settings/g)).toHaveLength(1);
			expect(commands[0]).toContain('--settings /mine.json');
		});

		describe('permission level', () => {
			it('stays on skip-permissions when the level is full', async () => {
				jest.spyOn(service as any, 'resolvePermissionLevel').mockResolvedValue('full');
				const send = stubLaunch(service, 'claude --dangerously-skip-permissions');
				await service.executeRuntimeInitScript('perm-full', '/test/path');
				const [, commands] = send.mock.calls[0] as [string, string[]];
				expect(commands[0]).toContain('--dangerously-skip-permissions');
				expect(commands[0]).not.toContain('--permission-mode');
				// No ask hook at full: nothing may create permission cards.
				const settings = JSON.parse(realFs.readFileSync(/--settings "([^"]+)"/.exec(commands[0])![1], 'utf-8'));
				expect(JSON.stringify(settings.hooks)).not.toContain('agent-permission/ask.sh');
			});

			it('ask-risky: swaps the flag, keeps the guard and the other flags, and writes the rules next to the guard\'s', async () => {
				jest.spyOn(service as any, 'resolvePermissionLevel').mockResolvedValue('ask-risky');
				const send = stubLaunch(service, 'claude --dangerously-skip-permissions');
				await service.executeRuntimeInitScript('perm-risky', '/test/path', undefined, undefined, 'perm-risky');
				const [, commands] = send.mock.calls[0] as [string, string[]];
				expect(commands[0]).toMatch(
					/^claude --permission-mode acceptEdits --agent "perm-risky" --disallowedTools EnterPlanMode,ExitPlanMode --settings ".*\/perm-risky\.settings\.json"$/,
				);
				const settings = JSON.parse(realFs.readFileSync(/--settings "([^"]+)"/.exec(commands[0])![1], 'utf-8'));
				expect(settings.permissions.ask).toContain('Bash(git push *)');
				expect(settings.permissions.allow).toContain('Bash');
				// The guards are still there.
				expect(settings.permissions.deny).toContain('Edit(//test/path/.claude/agents/**)');
				expect(settings.hooks.PreToolUse[0].matcher).toBe('Bash');
				// The owner can answer from a card: the ask hook is registered after the hooks already there.
				const askHook = { type: 'command', command: expect.stringMatching(/^bash '.*\/config\/hooks\/agent-permission\/ask\.sh'$/), timeout: 1620 };
				expect(settings.hooks.PermissionRequest.at(-1)).toEqual({ matcher: '', hooks: [askHook] });
				expect(settings.hooks.PreToolUse.at(-1)).toEqual({ matcher: 'AskUserQuestion', hooks: [askHook] });
				expect(settings.hooks.PermissionRequest.length).toBeGreaterThan(1);
			});

			it('ask-all: runs the runtime\'s own default mode with the guard still attached', async () => {
				jest.spyOn(service as any, 'resolvePermissionLevel').mockResolvedValue('ask-all');
				const send = stubLaunch(service, 'claude --dangerously-skip-permissions');
				await service.executeRuntimeInitScript('perm-all', '/test/path');
				const [, commands] = send.mock.calls[0] as [string, string[]];
				expect(commands[0]).toMatch(/^claude --permission-mode default --disallowedTools EnterPlanMode,ExitPlanMode --settings "/);
				const settings = JSON.parse(realFs.readFileSync(/--settings "([^"]+)"/.exec(commands[0])![1], 'utf-8'));
				expect(settings.permissions.ask).toBeUndefined();
				expect(settings.permissions.deny.length).toBeGreaterThan(0);
				expect(settings.hooks.PermissionRequest.at(-1).hooks[0].command).toContain('config/hooks/agent-permission/ask.sh');
				expect(settings.hooks.PreToolUse.at(-1).matcher).toBe('AskUserQuestion');
			});

			it('ask-risky with the guard switched off asks for everything rather than nothing', async () => {
				process.env.CREWLY_CONTROL_PLANE_GUARD = '0';
				jest.spyOn(service as any, 'resolvePermissionLevel').mockResolvedValue('ask-risky');
				const send = stubLaunch(service, 'claude --dangerously-skip-permissions');
				await service.executeRuntimeInitScript('perm-noguard', '/test/path');
				const [, commands] = send.mock.calls[0] as [string, string[]];
				expect(commands[0]).toContain('--permission-mode default');
				expect(commands[0]).not.toContain('--dangerously-skip-permissions');
			});

			it('starts with full access (not blocked) when the level cannot be worked out', async () => {
				jest.spyOn(service as any, 'resolvePermissionLevel').mockRejectedValue(new Error('boom'));
				const send = stubLaunch(service, 'claude --dangerously-skip-permissions');
				await service.executeRuntimeInitScript('perm-err', '/test/path');
				const [, commands] = send.mock.calls[0] as [string, string[]];
				expect(commands[0]).toContain('--dangerously-skip-permissions');
			});
		});

		it('launches unguarded (not blocked) when the settings file cannot be written', async () => {
			const guard = await import('./control-plane-guard.service.js');
			jest.spyOn(guard, 'prepareControlPlaneGuard').mockRejectedValueOnce(new Error('EACCES'));
			const send = stubLaunch(service, 'claude --dangerously-skip-permissions');
			await service.executeRuntimeInitScript('cpg-err', '/test/path');
			const [, commands] = send.mock.calls[0] as [string, string[]];
			expect(commands[0]).toBe('claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode');
		});
	});

	describe('runtime flag injection', () => {
		it('should inject runtime flags before --dangerously-skip-permissions', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', ['--chrome']);

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --chrome --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should inject multiple runtime flags', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', ['--chrome', '--verbose']);

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --chrome --verbose --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should not modify commands when runtimeFlags is undefined', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', undefined);

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should not modify commands when runtimeFlags is empty array', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', []);

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should append --append-system-prompt-file when promptFilePath is provided', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript(
				'test-session',
				'/test/path',
				undefined,
				'/home/test/.crewly/prompts/test-session-init.md'
			);

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --dangerously-skip-permissions --append-system-prompt-file "/home/test/.crewly/prompts/test-session-init.md" --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should append --append-system-prompt-file after runtime flags', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript(
				'test-session',
				'/test/path',
				['--chrome'],
				'/home/test/.crewly/prompts/test-session-init.md'
			);

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --chrome --dangerously-skip-permissions --append-system-prompt-file "/home/test/.crewly/prompts/test-session-init.md" --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should silently skip prompt file injection when command lacks --dangerously-skip-permissions', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'custom_script.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'echo "no flag marker here"',
			]);
			// Force settings to not return a command, so it falls through to loadInitScript
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockImplementation(() => {
				throw new Error('Settings unavailable');
			});
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript(
				'test-session',
				'/test/path',
				undefined,
				'/home/test/.crewly/prompts/test-session-init.md'
			);

			// Command should be unchanged — no --dangerously-skip-permissions to anchor on
			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['echo "no flag marker here"'],
				'/test/path',
			);
		});

		it('should handle promptFilePath with spaces', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript(
				'test-session',
				'/test/path',
				undefined,
				'/home/test user/.crewly/prompts/my session-init.md'
			);

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --dangerously-skip-permissions --append-system-prompt-file "/home/test user/.crewly/prompts/my session-init.md" --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should not append --append-system-prompt-file when promptFilePath is undefined', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', undefined, undefined);

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should use --agent flag when agentName is provided (#207)', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh', displayName: 'Claude Code',
				welcomeMessage: 'Welcome', timeout: 120000, description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue(['claude --dangerously-skip-permissions']);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', undefined, '/path/to/agent.md', 'test-session');

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --dangerously-skip-permissions --agent "test-session" --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should prefer --agent over --append-system-prompt-file (#207)', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh', displayName: 'Claude Code',
				welcomeMessage: 'Welcome', timeout: 120000, description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue(['claude --dangerously-skip-permissions']);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', undefined, '/some/prompt.md', 'my-agent');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).toContain('--agent "my-agent"');
			expect(calledCmd).not.toContain('--append-system-prompt-file');
		});

		it('should fall back to --append-system-prompt-file when agentName is undefined (#207)', async () => {
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh', displayName: 'Claude Code',
				welcomeMessage: 'Welcome', timeout: 120000, description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue(['claude --dangerously-skip-permissions']);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', undefined, '/some/prompt.md', undefined);

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).toContain('--append-system-prompt-file "/some/prompt.md"');
			expect(calledCmd).not.toContain('--agent');
		});
		it('#229: should inject GEMINI_NO_UPDATE=1 for gemini-cli runtime', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('gemini-cli');
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_gemini.sh', displayName: 'Gemini CLI',
				welcomeMessage: 'Welcome', timeout: 120000, description: 'Gemini CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue(['gemini']);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).toContain('GEMINI_NO_UPDATE=1');
		});

		it('#234: should inject --full-auto for codex-cli when no approval flag present', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_codex.sh', displayName: 'Codex CLI',
				welcomeMessage: 'Welcome', timeout: 120000, description: 'Codex CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue(['codex --dangerously-skip-permissions']);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).toContain('--full-auto');
		});

		it('#246: should NOT inject --full-auto when -a flag is already present', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['codex-cli'] = 'codex -a never -s danger-full-access';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).not.toContain('--full-auto');
			expect(calledCmd).toContain('-a never');
			expect(calledCmd).toContain('-s danger-full-access');
		});

		it('resumes a Codex conversation by rewriting the launch to `codex resume … <id>`', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['codex-cli'] = 'codex -a never -s danger-full-access';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', undefined, undefined, undefined, '01a0b5a6-f945-7743-a765-788a23a838cc');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).toBe('codex resume --no-daemon -a never -s danger-full-access 01a0b5a6-f945-7743-a765-788a23a838cc');
		});

		it('per-agent model: injects -m / -c after the codex binary and keeps them on resume', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['codex-cli'] = 'codex -a never -s danger-full-access';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', ['-m', 'gpt-5.6-sol', '-c', 'model_reasoning_effort="high"']);
			expect((sendCommandsSpy.mock.calls[0][1] as string[])[0]).toBe(
				'codex --no-daemon -m gpt-5.6-sol -c model_reasoning_effort="high" -a never -s danger-full-access',
			);

			await service.executeRuntimeInitScript('test-session', '/test/path', ['-m', 'gpt-5.6-sol'], undefined, undefined, '01a0b5a6-f945-7743-a765-788a23a838cc');
			expect((sendCommandsSpy.mock.calls[1][1] as string[])[0]).toBe(
				'codex resume --no-daemon -m gpt-5.6-sol -a never -s danger-full-access 01a0b5a6-f945-7743-a765-788a23a838cc',
			);
		});

		it('launches Codex with --no-daemon so its shell commands keep this agent\'s identity', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['codex-cli'] = 'codex -a never -s danger-full-access';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			expect((sendCommandsSpy.mock.calls[0][1] as string[])[0]).toBe('codex --no-daemon -a never -s danger-full-access');
		});

		it('attaches the credential guard to Codex as a session hook when Codex knows the trust flag (after the resume rewrite)', async () => {
			(codexSupportsFlag as jest.Mock).mockResolvedValueOnce(true);
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['codex-cli'] = 'codex -a never -s danger-full-access';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', undefined, undefined, undefined, 'abc-id');

			const cmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(cmd).toMatch(/^codex resume --dangerously-bypass-hook-trust -c 'hooks\.PreToolUse=\[\{matcher="Bash",hooks=\[\{type="command",command="[^"]+\/runtime\/credential-guard\/hook-codex\.sh"\}\]\},\{matcher="Bash\|apply_patch\|Edit\|Write",hooks=\[\{type="command",command="[^"]*live-checkout-guard\/guard\.mjs[^"]*"\}\]\}\]' --no-daemon -a never -s danger-full-access abc-id$/);
			expect(codexSupportsFlag).toHaveBeenCalledWith('--dangerously-bypass-hook-trust');
		});

		it('writes the Gemini CLI system settings with the guard hook and points Gemini at it', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('gemini-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['gemini-cli'] = 'gemini --yolo';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const cmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(cmd).toMatch(/GEMINI_CLI_SYSTEM_SETTINGS_PATH='[^']+gemini-system-settings\.json' gemini --yolo/);
		});

		it("adds the guard to agy's global hooks file for Antigravity", async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('antigravity-cli');
			const result = await (service as any).applyCredentialGuardNonClaude('test-session', ['agy --dangerously-skip-permissions']);
			expect(result).toEqual(['agy --dangerously-skip-permissions']);
			const hooks = JSON.parse(require('fs').readFileSync(require('path').join(process.env.HOME as string, '.gemini', 'config', 'hooks.json'), 'utf8'));
			expect(hooks['crewly-credential-guard'].PreToolUse[0].hooks[0].command).toMatch(/hook-antigravity\.sh'$/);
		});

		it('launches Codex unchanged when the installed Codex has no --no-daemon (it would refuse to start)', async () => {
			mockCodexSupportsNoDaemon.mockResolvedValueOnce(false);
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['codex-cli'] = 'codex -a never -s danger-full-access';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			expect((sendCommandsSpy.mock.calls[0][1] as string[])[0]).toBe('codex -a never -s danger-full-access');
		});

		it('does not add --no-daemon to other runtimes', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('gemini-cli');
			const mockSettings = getDefaultSettings();
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			expect((sendCommandsSpy.mock.calls[0][1] as string[])[0]).not.toContain('--no-daemon');
		});

		it('per-agent model: injects -m after the gemini binary (flags used to be dropped for non-Claude runtimes)', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('gemini-cli');
			const mockSettings = getDefaultSettings();
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path', ['-m', 'gemini-2.5-pro']);

			// (The credential guard's system-settings variable sits between them.)
			expect((sendCommandsSpy.mock.calls[0][1] as string[])[0]).toMatch(/^GEMINI_NO_UPDATE=1 GEMINI_CLI_SYSTEM_SETTINGS_PATH='[^']+' gemini -m gemini-2\.5-pro --yolo$/);
		});

		it('#246: should NOT inject --full-auto when --approval-mode is present', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['codex-cli'] = 'codex --approval-mode full-auto';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).not.toContain('codex --full-auto');
			expect(calledCmd).toContain('--approval-mode full-auto');
		});

		it('#306: should inject --auto and OPENCODE_DISABLE_AUTOUPDATE=1 for opencode-cli when --auto is missing', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('opencode-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['opencode-cli'] = 'opencode';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).toBe('OPENCODE_DISABLE_AUTOUPDATE=1 opencode --auto');
		});

		it('#306: should NOT double-inject --auto or the env prefix for the default opencode-cli command', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('opencode-cli');
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['opencode-cli'] = 'OPENCODE_DISABLE_AUTOUPDATE=1 opencode --auto -m anthropic/claude-sonnet-4';
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).toBe('OPENCODE_DISABLE_AUTOUPDATE=1 opencode --auto -m anthropic/claude-sonnet-4');
		});

		it('#306: should leave the opencode `--auto` flag alone when the runtime is codex-cli', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			const mockSettings = getDefaultSettings();
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).not.toContain('OPENCODE_DISABLE_AUTOUPDATE');
			expect(calledCmd).not.toContain('--auto');
		});

		it('prefixes AGY_CLI_DISABLE_AUTO_UPDATE=true for antigravity-cli only, once', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('antigravity-cli');
			const mockSettings = getDefaultSettings();
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).toBe('AGY_CLI_DISABLE_AUTO_UPDATE=true agy --dangerously-skip-permissions --mode=accept-edits');
		});

		it('never adds the Antigravity env prefix to other runtimes', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			const mockSettings = getDefaultSettings();
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			expect((sendCommandsSpy.mock.calls[0][1] as string[])[0]).not.toContain('AGY_CLI_DISABLE_AUTO_UPDATE');
		});

		it('#243: should NOT inject --no-update-check for codex-cli (invalid flag)', async () => {
			jest.spyOn(service as any, 'getRuntimeType').mockReturnValue('codex-cli');
			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_codex.sh', displayName: 'Codex CLI',
				welcomeMessage: 'Welcome', timeout: 120000, description: 'Codex CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue(['codex --dangerously-skip-permissions']);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			const calledCmd = (sendCommandsSpy.mock.calls[0][1] as string[])[0];
			expect(calledCmd).not.toContain('--no-update-check');
		});
	});

	describe('settings-based init command', () => {
		it('should use command from settings when available', async () => {
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['claude-code'] = '/custom/claude --dangerously-skip-permissions';

			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);

			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['/custom/claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should append --append-system-prompt-file to settings-based command', async () => {
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['claude-code'] = 'claude --dangerously-skip-permissions';

			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);

			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript(
				'test-session',
				'/test/path',
				undefined,
				'/home/test/.crewly/prompts/test-session-init.md'
			);

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --dangerously-skip-permissions --append-system-prompt-file "/home/test/.crewly/prompts/test-session-init.md" --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should fallback to init script when settings command is empty', async () => {
			const mockSettings = getDefaultSettings();
			mockSettings.general.runtimeCommands['claude-code'] = '  ';

			jest.spyOn(settingsServiceModule, 'getSettingsService').mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(mockSettings),
			} as any);

			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});

		it('should fallback to init script when settings service throws', async () => {
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockImplementation(() => {
				throw new Error('Settings unavailable');
			});

			jest.spyOn(service as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'initialize_claude.sh',
				displayName: 'Claude Code',
				welcomeMessage: 'Welcome',
				timeout: 120000,
				description: 'Claude Code CLI',
			});
			jest.spyOn(service as any, 'loadInitScript').mockResolvedValue([
				'claude --dangerously-skip-permissions',
			]);
			const sendCommandsSpy = jest.spyOn(service as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('test-session', '/test/path');

			expect(sendCommandsSpy).toHaveBeenCalledWith(
				'test-session',
				['claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode'],
				'/test/path',
			);
		});
	});

	describe('orchestrator tool restriction (#1539)', () => {
		const ORC_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'mcp__playwright', 'mcp__chrome-devtools'];

		async function launch(svc: RuntimeAgentService, session: string, cmd = 'claude --dangerously-skip-permissions'): Promise<string> {
			jest.spyOn(svc as any, 'getRuntimeConfig').mockReturnValue({
				initScript: 'x.sh', displayName: 'X', welcomeMessage: 'Welcome', timeout: 1000, description: 'X',
			});
			jest.spyOn(svc as any, 'loadInitScript').mockResolvedValue([cmd]);
			const send = jest.spyOn(svc as any, 'sendShellCommandsToSession').mockResolvedValue(undefined);
			await svc.executeRuntimeInitScript(session, '/test/path');
			return (send.mock.calls[0] as [string, string[]])[1][0];
		}

		beforeEach(() => {
			jest.spyOn(settingsServiceModule, 'getSettingsService').mockImplementation(() => {
				throw new Error('settings unavailable');
			});
		});

		it('config lists exactly the orchestrator implementation tools', () => {
			expect([...ROLE_DISALLOWED_TOOLS.orchestrator]).toEqual(ORC_TOOLS);
		});

		it('orchestrator launch removes plan mode plus the implementation tools, keeps Bash and Read', async () => {
			const cmd = await launch(service, ORCHESTRATOR_SESSION_NAME);
			expect(cmd).toBe(`claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode,${ORC_TOOLS.join(',')}`);
			const flag = cmd.split('--disallowedTools ')[1].split(',');
			expect(flag).not.toContain('Bash');
			expect(flag).not.toContain('Read');
		});

		it('a worker launch only removes plan mode', async () => {
			const cmd = await launch(service, 'some-worker-session');
			expect(cmd).toBe('claude --dangerously-skip-permissions --disallowedTools EnterPlanMode,ExitPlanMode');
		});

		it('other runtimes get no flag; the orchestrator warning is logged once', async () => {
			const svc = new TestRuntimeService(mockSessionHelper, '/test/project');
			svc.runtime = RUNTIME_TYPES.CODEX_CLI;
			const warn = jest.spyOn((svc as any).logger, 'warn');
			const first = await launch(svc, ORCHESTRATOR_SESSION_NAME, 'codex -a never');
			const second = await launch(svc, ORCHESTRATOR_SESSION_NAME, 'codex -a never');
			expect(first).not.toContain('--disallowedTools');
			expect(second).not.toContain('--disallowedTools');
			expect(warn.mock.calls.filter(c => String(c[0]).includes('without tool restriction')).length).toBeLessThanOrEqual(1);
		});
	});

	describe('postInitialize', () => {
		it('should be a no-op by default (does not throw)', async () => {
			await expect(service.postInitialize('test-session')).resolves.not.toThrow();
		});
	});

	describe('abstract method implementations', () => {
		it('getRuntimeType should return correct runtime type', () => {
			expect(service['getRuntimeType']()).toBe(RUNTIME_TYPES.CLAUDE_CODE);
		});

		it('getRuntimeReadyPatterns should return array of patterns', () => {
			const patterns = service['getRuntimeReadyPatterns']();
			expect(patterns).toEqual(['Ready', 'Welcome']);
		});

		it('getRuntimeErrorPatterns should return array of error patterns', () => {
			const patterns = service['getRuntimeErrorPatterns']();
			expect(patterns).toEqual(['Error', 'Failed']);
		});

		it('getRuntimeExitPatterns should return array of exit patterns', () => {
			const patterns = service['getRuntimeExitPatterns']();
			expect(patterns).toHaveLength(2);
			expect(patterns[0]).toBeInstanceOf(RegExp);
		});
	});

	describe('getExitPatterns', () => {
		it('should return exit patterns via public accessor', () => {
			const patterns = service.getExitPatterns();
			expect(patterns).toHaveLength(2);
			expect(patterns[0].test('Test exited')).toBe(true);
			expect(patterns[1].test('Session ended')).toBe(true);
		});

		it('should not match unrelated text', () => {
			const patterns = service.getExitPatterns();
			expect(patterns.some(p => p.test('Hello world'))).toBe(false);
		});
	});

	describe('verifyMcpConfig', () => {
		let verifyMcpConfig: (configFilePath: string, expectedServers: string[]) => Promise<boolean>;

		beforeEach(() => {
			verifyMcpConfig = (service as any).verifyMcpConfig.bind(service);
		});

		it('should return true when all expected servers are present', async () => {
			mockSafeReadJson.mockResolvedValue({
				mcpServers: {
					'crewly-server': { command: 'node', args: ['server.js'] },
					'chrome-mcp': { command: 'node', args: ['chrome.js'] },
				},
			});

			const result = await verifyMcpConfig('/path/to/config.json', ['crewly-server', 'chrome-mcp']);
			expect(result).toBe(true);
		});

		it('should return false when expected servers are missing', async () => {
			mockSafeReadJson.mockResolvedValue({
				mcpServers: {
					'crewly-server': { command: 'node', args: ['server.js'] },
				},
			});

			const result = await verifyMcpConfig('/path/to/config.json', ['crewly-server', 'chrome-mcp']);
			expect(result).toBe(false);
		});

		it('should return false when mcpServers key is missing', async () => {
			mockSafeReadJson.mockResolvedValue({});

			const result = await verifyMcpConfig('/path/to/config.json', ['crewly-server']);
			expect(result).toBe(false);
		});

		it('should return true for empty expected servers list', async () => {
			mockSafeReadJson.mockResolvedValue({ mcpServers: {} });

			const result = await verifyMcpConfig('/path/to/config.json', []);
			expect(result).toBe(true);
		});

		it('should return false when file read throws', async () => {
			mockSafeReadJson.mockRejectedValue(new Error('ENOENT'));

			const result = await verifyMcpConfig('/path/to/config.json', ['crewly-server']);
			expect(result).toBe(false);
		});
	});

	describe('isReadyForInput (base behaviour)', () => {
		it('is ready when a prompt line is in the tail and nothing is busy', () => {
			expect(service.isReadyForInput('Welcome\n\n❯ ')).toBe(true);
		});

		it('is NOT ready when the tail shows a spinner even with a prompt line above it', () => {
			expect(service.isReadyForInput('❯ do the thing\n⠋ Working…')).toBe(false);
		});

		it('is NOT ready when the tail shows the esc-to-interrupt busy bar', () => {
			expect(service.isReadyForInput('❯ \n  (esc to interrupt)')).toBe(false);
		});

		it('is NOT ready when no prompt line is present', () => {
			expect(service.isReadyForInput('Loading…\nstill loading')).toBe(false);
		});

		it('returns false for empty / non-string input', () => {
			expect(service.isReadyForInput('')).toBe(false);
			expect(service.isReadyForInput(undefined as unknown as string)).toBe(false);
		});

		it('only inspects the tail — an old prompt far above busy output does not count', () => {
			const oldPrompt = '❯ old command';
			const filler = Array.from({ length: 30 }, (_, i) => `output line ${i}`).join('\n');
			expect(service.isReadyForInput(`${oldPrompt}\n${filler}`)).toBe(false);
		});

		it('has no not-ready markers by default (concrete runtimes add their own)', () => {
			expect(service['getNotReadyMarkers']()).toEqual([]);
		});
	});
});

describe('runtimePathExport (2026-09-26, Nova: Intel node first on PATH)', () => {
	it('puts the backend node dir and the user npm prefix first, keeping $PATH', async () => {
		const { runtimePathExport } = await import('./runtime-agent.service.abstract.js');
		const line = runtimePathExport('/opt/node/bin');
		expect(line.startsWith("export PATH='/opt/node/bin':'")).toBe(true);
		expect(line.endsWith(':"$PATH"')).toBe(true);
		expect(runtimePathExport("/we'ird/bin")).toContain("'/we'\\''ird/bin'");
	});
});
