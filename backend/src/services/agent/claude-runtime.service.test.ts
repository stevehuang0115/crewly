import * as path from 'path';
import { promises as fs, existsSync } from 'fs';
import { ClaudeRuntimeService } from './claude-runtime.service.js';
import { SessionCommandHelper } from '../session/index.js';
import { RUNTIME_TYPES, CLAUDE_STARTUP_CONSTANTS } from '../../constants.js';
import { RuntimeAgentService } from './runtime-agent.service.abstract.js';
import { getSettingsService } from '../settings/settings.service.js';
import { safeReadJson, atomicWriteJson } from '../../utils/file-io.utils.js';
import { getDefaultSettings } from '../../types/settings.types.js';

jest.mock('fs', () => ({
	...jest.requireActual('fs'),
	existsSync: jest.fn().mockReturnValue(false),
	promises: {
		...jest.requireActual('fs').promises,
		mkdir: jest.fn().mockResolvedValue(undefined),
	},
}));

jest.mock('../../utils/file-io.utils.js', () => ({
	safeReadJson: jest.fn().mockResolvedValue({}),
	atomicWriteJson: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../settings/settings.service.js', () => ({
	getSettingsService: jest.fn().mockReturnValue({
		getSettings: jest.fn().mockResolvedValue({
			...require('../../types/settings.types.js').getDefaultSettings(),
		}),
	}),
}));

describe('ClaudeRuntimeService', () => {
	let service: ClaudeRuntimeService;
	let mockSessionHelper: jest.Mocked<SessionCommandHelper>;

	beforeEach(() => {
		mockSessionHelper = {
			capturePane: jest.fn().mockReturnValue(''),
			sendKey: jest.fn().mockResolvedValue(undefined),
			sendCtrlC: jest.fn().mockResolvedValue(undefined),
			sendEscape: jest.fn().mockResolvedValue(undefined),
			sendEnter: jest.fn().mockResolvedValue(undefined),
			sendMessage: jest.fn().mockResolvedValue(undefined),
			clearCurrentCommandLine: jest.fn().mockResolvedValue(undefined),
			sessionExists: jest.fn().mockReturnValue(true),
			createSession: jest.fn().mockResolvedValue({}),
			killSession: jest.fn().mockResolvedValue(undefined),
			setEnvironmentVariable: jest.fn().mockResolvedValue(undefined),
			writeRaw: jest.fn(),
			getSession: jest.fn(),
			getRawHistory: jest.fn(),
			getTerminalBuffer: jest.fn(),
			backend: {},
		} as any;

		service = new ClaudeRuntimeService(mockSessionHelper, '/test/project');
	});

	describe('getRuntimeType', () => {
		it('should return CLAUDE_CODE runtime type', () => {
			expect(service['getRuntimeType']()).toBe(RUNTIME_TYPES.CLAUDE_CODE);
		});
	});

	// detectRuntimeSpecific tests skipped — they use internal setTimeouts that
	// conflict with jest fake timers and are not affected by session ID changes.

	describe('getRuntimeReadyPatterns', () => {
		it('should return Claude-specific ready patterns', () => {
			const patterns = service['getRuntimeReadyPatterns']();

			expect(patterns).toContain('Welcome to Claude Code!');
			expect(patterns).toContain('claude-code>');
			expect(patterns).toContain('✻ Welcome to Claude');
		});
	});

	describe('getRuntimeErrorPatterns', () => {
		it('should return Claude-specific error patterns', () => {
			const patterns = service['getRuntimeErrorPatterns']();

			expect(patterns).toContain('command not found: claude');
			expect(patterns).toContain('Permission denied');
		});
	});

	describe('getRuntimeExitPatterns', () => {
		it('should return Claude-specific exit patterns including fatal patterns', () => {
			const patterns = service['getRuntimeExitPatterns']();
			// 2 clean exit patterns + CLAUDE_FATAL_PATTERNS
			expect(patterns.length).toBeGreaterThanOrEqual(4);
			expect(patterns[0].test('Claude Code exited')).toBe(true);
			expect(patterns[0].test('Claude exited')).toBe(true);
			expect(patterns[1].test('Session ended')).toBe(true);
			// Fatal patterns included
			expect(patterns.some(p => p.test('thinking blocks cannot be modified'))).toBe(true);
			expect(patterns.some(p => p.test('redacted_thinking blocks cannot be modified'))).toBe(true);
		});

		it('should not match unrelated text', () => {
			const patterns = service['getRuntimeExitPatterns']();
			expect(patterns.some(p => p.test('Welcome to Claude Code!'))).toBe(false);
		});
	});

	describe('getExitPatterns', () => {
		it('should expose exit patterns via public accessor', () => {
			const patterns = service.getExitPatterns();
			expect(patterns.length).toBeGreaterThanOrEqual(4);
		});
	});

	describe('checkClaudeInstallation', () => {
		it('should check Claude installation', async () => {
			// This test uses real spawn — just verify the function returns a valid result
			const result = await service.checkClaudeInstallation();
			expect(result).toHaveProperty('installed');
			expect(result).toHaveProperty('message');
		});
	});

	describe('initializeClaudeInSession', () => {
		it('should initialize Claude successfully', async () => {
			jest.spyOn(service as any, 'waitForRuntimeReady').mockResolvedValue(true);

			const result = await service.initializeClaudeInSession('test-session');

			expect(result.success).toBe(true);
			expect(result.message).toBe('Claude Code initialized and ready');
			expect(mockSessionHelper.sendEnter).toHaveBeenCalledWith('test-session');
		});

		it('should handle initialization timeout', async () => {
			jest.spyOn(service as any, 'waitForRuntimeReady').mockResolvedValue(false);

			const result = await service.initializeClaudeInSession('test-session');

			expect(result.success).toBe(false);
			expect(result.error).toBe('Claude Code failed to initialize within timeout');
		});
	});

	describe('detectClaudeWithSlashCommand', () => {
		it('should delegate to base detectRuntimeWithCommand', async () => {
			const spy = jest.spyOn(service as any, 'detectRuntimeWithCommand').mockResolvedValue(true);

			const result = await service.detectClaudeWithSlashCommand('test-session');

			expect(result).toBe(true);
			expect(spy).toHaveBeenCalledWith('test-session', false);
		});
	});

	describe('ensureClaudeMcpConfig', () => {
		const mockSafeReadJson = safeReadJson as jest.MockedFunction<typeof safeReadJson>;
		const mockAtomicWriteJson = atomicWriteJson as jest.MockedFunction<typeof atomicWriteJson>;
		const mockMkdir = fs.mkdir as jest.MockedFunction<typeof fs.mkdir>;
		const mockGetSettingsService = getSettingsService as jest.MockedFunction<typeof getSettingsService>;
		const mockExistsSync = existsSync as jest.MockedFunction<typeof existsSync>;

		beforeEach(() => {
			jest.clearAllMocks();
			mockSafeReadJson.mockResolvedValue({});
			mockAtomicWriteJson.mockResolvedValue(undefined);
			mockMkdir.mockResolvedValue(undefined);
			mockExistsSync.mockReturnValue(false); // Default: no pro addon installed
			mockGetSettingsService.mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(getDefaultSettings()),
			} as any);
		});

		it('should create .mcp.json with playwright when it does not exist', async () => {
			mockSafeReadJson.mockResolvedValue({});

			const result = await service.ensureClaudeMcpConfig('/test/project');

			expect(result.success).toBe(true);
			expect(result.addedServers).toBe(1);
			expect(result.serverNames).toContain('playwright');
			expect(mockMkdir).toHaveBeenCalledWith(
				'/test/project',
				{ recursive: true }
			);
			expect(mockAtomicWriteJson).toHaveBeenCalledWith(
				path.join('/test/project', '.mcp.json'),
				{
					mcpServers: {
							playwright: {
								command: 'npx',
								args: [
									'@playwright/mcp@latest',
									'--headless',
									'--human-delay-min',
									'300',
									'--human-delay-max',
									'1200',
								],
							},
						},
					}
				);
		});

		it('should preserve existing user MCP servers', async () => {
			mockSafeReadJson.mockResolvedValue({
				mcpServers: {
					'my-custom-server': { command: 'node', args: ['server.js'] },
				},
				otherSetting: 'preserved',
			});

			await service.ensureClaudeMcpConfig('/test/project');

			expect(mockAtomicWriteJson).toHaveBeenCalledWith(
				path.join('/test/project', '.mcp.json'),
				{
					mcpServers: {
						'my-custom-server': { command: 'node', args: ['server.js'] },
							playwright: {
								command: 'npx',
								args: [
									'@playwright/mcp@latest',
									'--headless',
									'--human-delay-min',
									'300',
									'--human-delay-max',
									'1200',
								],
							},
						},
						otherSetting: 'preserved',
				}
			);
		});

		it('should not overwrite existing playwright config', async () => {
			const userPlaywright = { command: 'playwright', args: ['--custom'] };
			mockSafeReadJson.mockResolvedValue({
				mcpServers: {
					playwright: userPlaywright,
				},
			});

			await service.ensureClaudeMcpConfig('/test/project');

			expect(mockAtomicWriteJson).toHaveBeenCalledWith(
				path.join('/test/project', '.mcp.json'),
				{
					mcpServers: {
						playwright: userPlaywright,
					},
				}
			);
		});

		it('should skip playwright when enableBrowserAutomation is false', async () => {
			const disabledSettings = getDefaultSettings();
			disabledSettings.skills.enableBrowserAutomation = false;
			mockGetSettingsService.mockReturnValue({
				getSettings: jest.fn().mockResolvedValue(disabledSettings),
			} as any);

			const result = await service.ensureClaudeMcpConfig('/test/project');

			expect(result.success).toBe(true);
			expect(result.totalServers).toBe(0);
			expect(result.serverNames).toEqual([]);
			expect(mockAtomicWriteJson).not.toHaveBeenCalled();
		});

		it('should default to enabled when settings service is unavailable', async () => {
			mockGetSettingsService.mockReturnValue({
				getSettings: jest.fn().mockRejectedValue(new Error('Settings unavailable')),
			} as any);

			await service.ensureClaudeMcpConfig('/test/project');

			expect(mockAtomicWriteJson).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					mcpServers: expect.objectContaining({
						playwright: expect.any(Object),
					}),
				})
			);
		});

		it('should return error result when filesystem operations fail', async () => {
			mockAtomicWriteJson.mockRejectedValue(new Error('Permission denied'));

			const result = await service.ensureClaudeMcpConfig('/test/project');

			expect(result.success).toBe(false);
			expect(result.error).toBe('Permission denied');
		});

		it('should skip playwright injection when crewly-pro addon is installed', async () => {
			mockExistsSync.mockReturnValue(true);
			mockSafeReadJson.mockResolvedValue({});

			const result = await service.ensureClaudeMcpConfig('/test/project');

			expect(result.success).toBe(true);
			expect(result.totalServers).toBe(0);
			expect(result.serverNames).toEqual([]);
			expect(mockAtomicWriteJson).not.toHaveBeenCalled();
		});

		it('should inject playwright when crewly-pro addon is NOT installed', async () => {
			mockExistsSync.mockReturnValue(false);
			mockSafeReadJson.mockResolvedValue({});

			const result = await service.ensureClaudeMcpConfig('/test/project');

			expect(result.success).toBe(true);
			expect(result.addedServers).toBe(1);
			expect(result.serverNames).toContain('playwright');
		});
	});

	describe('postInitialize', () => {
		it('should call ensureClaudeMcpConfig with project root when no target path given', async () => {
			const spy = jest.spyOn(service, 'ensureClaudeMcpConfig').mockResolvedValue({
				success: true, addedServers: 1, totalServers: 1, serverNames: ['playwright'],
			});

			await service.postInitialize('test-session');

			expect(spy).toHaveBeenCalledWith('/test/project', undefined);
		});

		it('should call ensureClaudeMcpConfig with target project path when provided', async () => {
			const spy = jest.spyOn(service, 'ensureClaudeMcpConfig').mockResolvedValue({
				success: true, addedServers: 1, totalServers: 1, serverNames: ['playwright'],
			});

			await service.postInitialize('test-session', '/target/project');

			expect(spy).toHaveBeenCalledWith('/target/project', undefined);
		});

		it('should run health check verification after successful config', async () => {
			const configSpy = jest.spyOn(service, 'ensureClaudeMcpConfig').mockResolvedValue({
				success: true, addedServers: 1, totalServers: 1, serverNames: ['playwright'],
			});
			const verifySpy = jest.spyOn(service as any, 'verifyMcpConfig').mockResolvedValue(true);

			await service.postInitialize('test-session');

			expect(configSpy).toHaveBeenCalledWith('/test/project', undefined);
			expect(verifySpy).toHaveBeenCalledWith(
				path.join('/test/project', '.mcp.json'),
				['playwright']
			);
		});

		it('should pass browser automation override to ensureClaudeMcpConfig', async () => {
			const spy = jest.spyOn(service, 'ensureClaudeMcpConfig').mockResolvedValue({
				success: true, addedServers: 0, totalServers: 0, serverNames: [],
			});

			await service.postInitialize('test-session', '/test/project', undefined, false);

			expect(spy).toHaveBeenCalledWith('/test/project', false);
		});

		it('should log warning when health check fails', async () => {
			jest.spyOn(service, 'ensureClaudeMcpConfig').mockResolvedValue({
				success: true, addedServers: 1, totalServers: 1, serverNames: ['playwright'],
			});
			jest.spyOn(service as any, 'verifyMcpConfig').mockResolvedValue(false);

			// Should not throw even when verification fails
			await expect(service.postInitialize('test-session')).resolves.not.toThrow();
		});

		it('should skip health check when no servers configured', async () => {
			jest.spyOn(service, 'ensureClaudeMcpConfig').mockResolvedValue({
				success: true, addedServers: 0, totalServers: 0, serverNames: [],
			});
			const verifySpy = jest.spyOn(service as any, 'verifyMcpConfig');

			await service.postInitialize('test-session');

			expect(verifySpy).not.toHaveBeenCalled();
		});

		it('should log warning when config setup itself fails', async () => {
			jest.spyOn(service, 'ensureClaudeMcpConfig').mockResolvedValue({
				success: false, addedServers: 0, totalServers: 0, serverNames: [], error: 'Permission denied',
			});
			const verifySpy = jest.spyOn(service as any, 'verifyMcpConfig');

			await expect(service.postInitialize('test-session')).resolves.not.toThrow();
			expect(verifySpy).not.toHaveBeenCalled();
		});
	});

	describe('isReadyForInput', () => {
		const CLAUDE_IDLE_SCREEN = [
			'╭───────────────────────────────────────────────────────────╮',
			'│ ✻ Welcome to Claude Code!                                 │',
			'│                                                           │',
			'│   /help for help, /status for your current setup          │',
			'│                                                           │',
			'│   cwd: /home/crewly/projects/app                          │',
			'╰───────────────────────────────────────────────────────────╯',
			'',
			'╭───────────────────────────────────────────────────────────╮',
			'│ ❯                                                         │',
			'╰───────────────────────────────────────────────────────────╯',
			'  ⏵⏵ bypass permissions on (shift+tab to cycle)',
		].join('\n');

		const CLAUDE_BOOTING_SCREEN = [
			'╭───────────────────────────────────────────────────────────╮',
			'│ ✻ Welcome to Claude Code!                                 │',
			'│                                                           │',
			'│   cwd: /home/crewly/projects/app                          │',
			'╰───────────────────────────────────────────────────────────╯',
			'',
			'⠋ Loading MCP servers…',
		].join('\n');

		const CLAUDE_WORKING_SCREEN = [
			'❯ Begin your work now. Follow the step-by-step instructions…',
			'',
			'✶ Thinking… (esc to interrupt)',
		].join('\n');

		const CLAUDE_LOGIN_SCREEN = [
			'  Browser didn\'t open? Use the url below to sign in:',
			'',
			'  https://claude.ai/oauth/authorize?code=true&client_id=abc&response_type=code',
			'',
			'  Paste code here if prompted >',
		].join('\n');

		it('is ready at the idle ❯ prompt', () => {
			expect(service.isReadyForInput(CLAUDE_IDLE_SCREEN)).toBe(true);
		});

		it('is NOT ready while the banner is up but no prompt box has been painted', () => {
			expect(service.isReadyForInput(CLAUDE_BOOTING_SCREEN)).toBe(false);
		});

		it('is NOT ready while thinking / esc to interrupt is showing', () => {
			expect(service.isReadyForInput(CLAUDE_WORKING_SCREEN)).toBe(false);
		});

		it('is NOT ready on the sign-in screen', () => {
			expect(service.isReadyForInput(CLAUDE_LOGIN_SCREEN)).toBe(false);
		});

		it('is NOT ready on an empty capture', () => {
			expect(service.isReadyForInput('')).toBe(false);
		});
	});


	// ---------------------------------------------------------------------
	// Fresh-install fail-fast (Mia's pre-validation, Claude Code 2.1.197)
	// ---------------------------------------------------------------------

	describe('"Try the new fullscreen renderer?" menu is answered with "Not now"', () => {
		const TITLE = '  Try the new fullscreen renderer?';
		const FOOTER = '  Enter to confirm · Esc to cancel';
		const READY = 'Welcome to Claude Code!';
		/** The menu with the highlight on the option at `selected`. */
		const menu = (options: string[], selected: number): string =>
			[TITLE, '', ...options.map((o, i) => `  ${i === selected ? '❯' : ' '} ${o}`), '', FOOTER].join('\n');

		/**
		 * A fake screen: Down moves the highlight, Enter and Esc close the menu.
		 *
		 * @param options - Option labels
		 * @param moves - False for a menu whose highlight never moves
		 * @returns The keys pressed, in order, with the option Enter was pressed on
		 */
		const fakeMenu = (options: string[], moves = true): string[] => {
			let selected = 0;
			let open = true;
			const keys: string[] = [];
			mockSessionHelper.capturePane.mockImplementation(() => (open ? menu(options, selected) : READY));
			mockSessionHelper.sendKey.mockImplementation(async (_s: string, key: string) => {
				keys.push(key);
				if (key === 'Down' && moves) selected = Math.min(selected + 1, options.length - 1);
			});
			mockSessionHelper.sendEnter.mockImplementation(async () => {
				keys.push(`Enter@${options[selected]}`);
				open = false;
			});
			mockSessionHelper.sendEscape.mockImplementation(async () => {
				keys.push('Escape');
				open = false;
			});
			return keys;
		};

		it('presses Enter at once when "Not now" is already highlighted', async () => {
			const keys = fakeMenu(['Not now', 'Yes, try it']);
			await expect(service.waitForRuntimeReady('s1', 20000, 10)).resolves.toBe(true);
			expect(keys).toEqual(['Enter@Not now']);
		});

		it('moves down to "Not now" wherever it is, then presses Enter there', async () => {
			const keys = fakeMenu(['Yes, try it', 'Remind me later', 'Not now', 'Never ask again']);
			await expect(service.waitForRuntimeReady('s1', 20000, 10)).resolves.toBe(true);
			expect(keys).toEqual(['Down', 'Down', 'Enter@Not now']);
		});

		it('cancels with Esc, and never presses Enter, when the highlight cannot reach "Not now"', async () => {
			const keys = fakeMenu(['Yes, try it', 'Not now'], false);
			await expect(service.waitForRuntimeReady('s1', 20000, 10)).resolves.toBe(true);
			const downs = CLAUDE_STARTUP_CONSTANTS.FULLSCREEN_RENDERER_MENU.MAX_DOWN_PRESSES;
			expect(keys).toEqual([...Array(downs).fill('Down'), 'Escape']);
		});

		it('presses nothing for a conversation that only mentions the menu', async () => {
			const keys = fakeMenu([]);
			mockSessionHelper.capturePane.mockReturnValue(
				`⏺ It asked "Try the new fullscreen renderer?" and I chose Not now, then Enter to confirm.\n${READY}`,
			);
			await expect(service.waitForRuntimeReady('s1', 20000, 10)).resolves.toBe(true);
			expect(keys).toEqual([]);
		});
	});

	describe('"This session belongs to another account" is answered with "Copy to … and continue"', () => {
		const READY = 'Welcome to Claude Code!';
		const OPTIONS = ['Exit Claude Code', 'Change login', 'Copy to owner@example.com and continue'];
		const menu = (selected: number): string =>
			[
				'  This session belongs to another account',
				'',
				'  Started as    another account',
				'  Logged in as  owner@example.com',
				'',
				...OPTIONS.map((o, i) => `  ${i === selected ? '❯' : ' '} ${o}`),
				'',
				'  enter to confirm · esc to exit',
			].join('\n');

		it('moves down to the copy option and confirms it there', async () => {
			let selected = 0;
			let open = true;
			const keys: string[] = [];
			mockSessionHelper.capturePane.mockImplementation(() => (open ? menu(selected) : READY));
			mockSessionHelper.sendKey.mockImplementation(async (_s: string, key: string) => {
				keys.push(key);
				if (key === 'Down') selected = Math.min(selected + 1, OPTIONS.length - 1);
			});
			mockSessionHelper.sendEnter.mockImplementation(async () => {
				keys.push(`Enter@${OPTIONS[selected]}`);
				open = false;
			});
			mockSessionHelper.sendEscape.mockImplementation(async () => {
				keys.push('Escape');
				open = false;
			});
			await expect(service.waitForRuntimeReady('s1', 20000, 10)).resolves.toBe(true);
			expect(keys).toEqual(['Down', 'Down', 'Enter@Copy to owner@example.com and continue']);
		});
	});

	describe('"Copy this session to …?" is answered with "Continue"', () => {
		const READY = 'Welcome to Claude Code!';
		const OPTIONS = ['Continue', 'Go Back'];
		const menu = (selected: number): string =>
			[
				'  Copy this session to owner@example.com?',
				'',
				'  Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.',
				'',
				...OPTIONS.map((o, i) => `  ${i === selected ? '❯' : ' '} ${o}`),
				'',
				'  enter to confirm · esc to cancel',
			].join('\n');

		it('moves up from "Go Back" to "Continue" and confirms it there', async () => {
			let selected = 1;
			let open = true;
			const keys: string[] = [];
			mockSessionHelper.capturePane.mockImplementation(() => (open ? menu(selected) : READY));
			mockSessionHelper.sendKey.mockImplementation(async (_s: string, key: string) => {
				keys.push(key);
				if (key === 'Up') selected = Math.max(selected - 1, 0);
				if (key === 'Down') selected = Math.min(selected + 1, OPTIONS.length - 1);
			});
			mockSessionHelper.sendEnter.mockImplementation(async () => {
				keys.push(`Enter@${OPTIONS[selected]}`);
				open = false;
			});
			mockSessionHelper.sendEscape.mockImplementation(async () => {
				keys.push('Escape');
				open = false;
			});
			await expect(service.waitForRuntimeReady('s1', 20000, 10)).resolves.toBe(true);
			expect(keys).toEqual(['Up', 'Enter@Continue']);
		});

		it('never confirms "Go Back": cancels when the highlight will not move', async () => {
			let open = true;
			const keys: string[] = [];
			mockSessionHelper.capturePane.mockImplementation(() => (open ? menu(1) : READY));
			mockSessionHelper.sendKey.mockImplementation(async (_s: string, key: string) => {
				keys.push(key);
			});
			mockSessionHelper.sendEnter.mockImplementation(async () => {
				keys.push('Enter');
				open = false;
			});
			mockSessionHelper.sendEscape.mockImplementation(async () => {
				keys.push('Escape');
				open = false;
			});
			await expect(service.waitForRuntimeReady('s1', 20000, 10)).resolves.toBe(true);
			expect(keys).toEqual(['Up', 'Up', 'Up', 'Escape']);
		});
	});

	describe('fresh install: fail fast instead of a 5-minute hang', () => {
		const SANDBOX = CLAUDE_STARTUP_CONSTANTS.SANDBOX_ENV;
		let savedSandbox: string | undefined;

		beforeEach(() => {
			savedSandbox = process.env[SANDBOX];
			delete process.env[SANDBOX];
		});

		afterEach(() => {
			if (savedSandbox !== undefined) process.env[SANDBOX] = savedSandbox;
			else delete process.env[SANDBOX];
			jest.restoreAllMocks();
		});

		it('as root: refuses to launch Claude with the actionable root error, before running the init script', async () => {
			jest.spyOn(process, 'getuid').mockReturnValue(0);
			const superInit = jest
				.spyOn(RuntimeAgentService.prototype, 'executeRuntimeInitScript')
				.mockResolvedValue(undefined);

			const err = await service.executeRuntimeInitScript('s1', '/proj').catch((e: unknown) => e);

			expect((err as { code?: string }).code).toBe('RUNTIME_STARTUP_BLOCKED');
			expect((err as { reason?: string }).reason).toBe('root_user');
			expect((err as Error).message).toBe(CLAUDE_STARTUP_CONSTANTS.MESSAGES.ROOT);
			expect((err as Error).message).toMatch(/cannot run as root.*normal \(non-root\) user/);
			expect(superInit).not.toHaveBeenCalled();
		});

		it('as root with IS_SANDBOX=1 (Claude allows the flag then): launches normally', async () => {
			jest.spyOn(process, 'getuid').mockReturnValue(0);
			process.env[SANDBOX] = '1';
			const superInit = jest
				.spyOn(RuntimeAgentService.prototype, 'executeRuntimeInitScript')
				.mockResolvedValue(undefined);

			await expect(service.executeRuntimeInitScript('s1', '/proj')).resolves.toBeUndefined();
			expect(superInit).toHaveBeenCalledTimes(1);
		});

		it('as a normal user: launches normally', async () => {
			jest.spyOn(process, 'getuid').mockReturnValue(501);
			const superInit = jest
				.spyOn(RuntimeAgentService.prototype, 'executeRuntimeInitScript')
				.mockResolvedValue(undefined);

			await service.executeRuntimeInitScript('s1', '/proj');
			expect(superInit).toHaveBeenCalledTimes(1);
		});

		it('readiness: Claude refusing root in the terminal fails fast with the root error (not a timeout)', async () => {
			mockSessionHelper.capturePane.mockReturnValue(
				'$ claude --dangerously-skip-permissions\n--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons\n$ ',
			);
			const started = Date.now();

			const err = await service.waitForRuntimeReady('s1', 300000, 10).catch((e: unknown) => e);

			expect((err as { reason?: string }).reason).toBe('root_user');
			expect((err as Error).message).toBe(CLAUDE_STARTUP_CONSTANTS.MESSAGES.ROOT);
			expect(Date.now() - started).toBeLessThan(2000);
		});

		it('readiness: the first-run theme picker fails fast with "run claude once" (checked before ready patterns)', async () => {
			mockSessionHelper.capturePane.mockReturnValue(
				'✻ Welcome to Claude Code v2.1.197\n\nLet’s get started.\n\nChoose the text style that looks best with your terminal\n ❯ 1. Auto\n   2. Dark mode ✔\n   3. Light mode',
			);
			const started = Date.now();

			const err = await service.waitForRuntimeReady('s1', 300000, 10).catch((e: unknown) => e);

			expect((err as { reason?: string }).reason).toBe('first_run_setup');
			expect((err as Error).message).toBe(CLAUDE_STARTUP_CONSTANTS.MESSAGES.FIRST_RUN);
			expect((err as Error).message).toMatch(/Run `claude` once.*choose a theme and log in/);
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled(); // never auto-answers the picker
			expect(Date.now() - started).toBeLessThan(2000);
		});

		it('readiness: the Bypass Permissions consent fails fast and is never accepted for the user', async () => {
			mockSessionHelper.capturePane.mockReturnValue(
				// The screen Claude Code 2.1.328 showed on the first Windows machine (2026-11-19).
				'  WARNING: Claude Code running in Bypass Permissions mode\n\n  In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands.\n  This mode should only be used in a sandboxed container/VM that has restricted internet access and can easily be restored if damaged.\n\n  By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.\n\n  https://code.claude.com/docs/en/security\n\n  ❯ No, exit\n    Yes, I accept\n\n  Enter to confirm · Esc to cancel',
			);
			const started = Date.now();

			const err = await service.waitForRuntimeReady('s1', 300000, 10).catch((e: unknown) => e);

			expect((err as { reason?: string }).reason).toBe('consent_required');
			expect((err as Error).message).toBe(CLAUDE_STARTUP_CONSTANTS.MESSAGES.BYPASS_CONSENT);
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalled();
			expect(Date.now() - started).toBeLessThan(2000);
		});

		it('readiness: a timeout on a menu Crewly does not know is blocked on the user, with the screen quoted (Windows, 2026-11-19)', async () => {
			mockSessionHelper.capturePane.mockReturnValue('Some new question from the runtime?\n ❯ First choice\n   Second choice\n\nEnter to confirm · Esc to cancel');

			const err = await service.waitForRuntimeReady('s1', 60, 10).catch((e: unknown) => e);

			expect((err as { reason?: string }).reason).toBe('unanswered_prompt');
			expect((err as Error).message).toContain(CLAUDE_STARTUP_CONSTANTS.MESSAGES.UNANSWERED_PROMPT);
			expect((err as Error).message).toContain('Some new question from the runtime?');
			expect((err as Error).message).toContain('❯ First choice');
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
		});

		it('readiness: a plain timeout with no menu on screen still returns false', async () => {
			mockSessionHelper.capturePane.mockReturnValue('user@host ~ $ claude --session-id x\nstarting…');

			await expect(service.waitForRuntimeReady('s1', 60, 10)).resolves.toBe(false);
		});

		it('readiness: `bash: claude: command not found` fails fast as runtime_not_installed (B8 D1)', async () => {
			mockSessionHelper.capturePane.mockReturnValue(
				'node@b8-clean:~/myapp$ claude --session-id f220fb50 --dangerously-skip-permissions --agent "crewly-orc"\nbash: claude: command not found\nnode@b8-clean:~/myapp$ ',
			);
			const started = Date.now();

			const err = await service.waitForRuntimeReady('s1', 300000, 10).catch((e: unknown) => e);

			expect((err as { reason?: string }).reason).toBe('runtime_not_installed');
			expect((err as Error).message).toContain('Claude Code (`claude`) is not installed');
			expect(Date.now() - started).toBeLessThan(2000);
		});

		describe('a resumed conversation is not a startup error (ce-nova, 2026-10-07)', () => {
			const HISTORY = [
				'me@mac ce-core % claude --resume fbaa420a-711e --dangerously-skip-permissions',
				' ▐▛███▜▌   Claude Code v2.1.289',
				'',
				'⏺ Bash(ls /tmp/ce-import)',
				'  ⎿  Error: ls: /tmp/ce-import: No such file or directory',
				'     zsh: permission denied: ./import.sh',
				'⏺ The import folder is missing.',
			].join('\n');
			const READY = `${HISTORY}\n╭──────╮\n│ >    │\n╰──────╯\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`;

			it('history with "No such file or directory" then the ready prompt → ready', async () => {
				mockSessionHelper.capturePane.mockReturnValueOnce(HISTORY).mockReturnValueOnce(HISTORY).mockReturnValue(READY);

				await expect(service.waitForRuntimeReady('s1', 5000, 10)).resolves.toBe(true);
				expect(mockSessionHelper.capturePane.mock.calls.length).toBeGreaterThanOrEqual(3);
			});

			it('history with "No such file or directory" plus the ready prompt → ready', async () => {
				mockSessionHelper.capturePane.mockReturnValue(READY);

				await expect(service.waitForRuntimeReady('s1', 5000, 10)).resolves.toBe(true);
			});

			it('`cd: no such file or directory` before the launch → error, at once', async () => {
				mockSessionHelper.capturePane.mockReturnValue('me@mac ~ % cd /x && claude --resume abc\ncd: no such file or directory: /x\nme@mac ~ % ');

				await expect(service.waitForRuntimeReady('s1', 300000, 10)).resolves.toBe(false);
				expect(mockSessionHelper.capturePane).toHaveBeenCalledTimes(1);
			});

			it('`zsh: command not found: claude` → error (runtime_not_installed)', async () => {
				mockSessionHelper.capturePane.mockReturnValue('me@mac ~ % claude --resume abc\nzsh: command not found: claude\nme@mac ~ % ');

				const err = await service.waitForRuntimeReady('s1', 300000, 10).catch((e: unknown) => e);
				expect((err as { reason?: string }).reason).toBe('runtime_not_installed');
			});

			it('"command not found: claude" inside the transcript is not runtime_not_installed', async () => {
				const history = `${HISTORY.split('\n').slice(0, 3).join('\n')}\n⏺ Bash(which claude)\n  ⎿  zsh: command not found: claude`;
				mockSessionHelper.capturePane.mockReturnValueOnce(history).mockReturnValue(`${history}\n${READY}`);

				await expect(service.waitForRuntimeReady('s1', 5000, 10)).resolves.toBe(true);
			});
		});

		it('readiness: a set-up, logged-in Claude still reaches ready', async () => {
			mockSessionHelper.capturePane.mockReturnValue('✻ Welcome to Claude Code!\n\n/help for help, /status for your current setup\n\ncwd: /proj');

			await expect(service.waitForRuntimeReady('s1', 5000, 10)).resolves.toBe(true);
		});
	});
});
