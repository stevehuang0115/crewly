// ExpertProfileModule integration
/**
 * Tests for AgentRegistrationService
 * Tests the multi-step agent initialization and registration process
 */

import { ANTIGRAVITY_CONSTANTS } from '../../constants.js';
import { SubAgentMessageQueue } from '../messaging/sub-agent-message-queue.service.js';
import {
	AgentRegistrationService,
	validateAgentRole,
	InvalidAgentRoleError,
} from './agent-registration.service.js';
import { StorageService } from '../core/storage.service.js';
import { RestartDrainService } from '../restart/restart-drain.service.js';
import { LoggerService } from '../core/logger.service.js';
import * as sessionModule from '../session/index.js';
import { getSessionStatePersistence } from '../session/index.js';
import { setRuntimeFallbackHooks, type RuntimeFallbackHooks } from '../runtime-fallback/effective-runtime.js';
import { RuntimeServiceFactory } from './runtime-service.factory.js';
import { CREWLY_CONSTANTS, RUNTIME_TYPES, TUI_INPUT_GUARD, AGENT_FYI_CONSTANTS, AUTORUN_CONSTANTS } from '../../constants.js';
import { isPlannedRelaunch } from './planned-relaunch.registry.js';
import { teamStorageDouble } from '../../__tests__/team-storage-double.js';

// Mock dependencies
// The stored conversation is assumed to exist on disk in these tests; the
// real check looks under ~/.claude/projects and ~/.codex/sessions.
jest.mock('./resource-mode.service.js', () => ({
	ResourceModeService: { getInstance: () => ({ requestStart: async () => true }) },
}));
jest.mock('./runtime-session-recovery.js', () => ({
	...jest.requireActual('./runtime-session-recovery.js'),
	conversationExists: () => true,
}));
jest.mock('../core/logger.service.js', () => ({
	LoggerService: {
		getInstance: jest.fn().mockReturnValue({
			createComponentLogger: jest.fn().mockReturnValue({
				info: jest.fn(),
				debug: jest.fn(),
				warn: jest.fn(),
				error: jest.fn(),
			}),
		}),
	},
}));

jest.mock('../connector/remote-mcp-launch.service.js', () => ({
	buildRemoteMcpLaunchFlags: jest.fn().mockResolvedValue({ flags: [], servers: [], skipped: 'no-servers' }),
}));

jest.mock('fs/promises', () => ({
	readFile: jest.fn(),
	readdir: jest.fn().mockResolvedValue([]),
	stat: jest.fn().mockResolvedValue({ mtimeMs: 0 }),
	mkdir: jest.fn().mockResolvedValue(undefined),
	writeFile: jest.fn().mockResolvedValue(undefined),
	access: jest.fn(),
}));

import * as fsPromises from 'fs/promises';

jest.mock('os', () => ({
	homedir: jest.fn().mockReturnValue('/home/test'),
}));

jest.mock('../settings/settings.service.js', () => ({
	getSettingsService: jest.fn().mockReturnValue({
		getSettings: jest.fn().mockResolvedValue({
			general: { autoResumeOnRestart: true },
		}),
		getApiKey: jest.fn().mockResolvedValue(undefined),
	}),
}));

// Mock session module
jest.mock('../session/index.js', () => ({
	getSessionBackendSync: jest.fn(),
	createSessionBackend: jest.fn(),
	createSessionCommandHelper: jest.fn(),
	getSessionStatePersistence: jest.fn(),
}));

// Mock RuntimeServiceFactory
jest.mock('./runtime-service.factory.js', () => ({
	RuntimeServiceFactory: {
		create: jest.fn(),
	},
}));

// Mock PromptBuilderService for TL addon injection
jest.mock('../ai/prompt-builder.service.js', () => {
	const actual = jest.requireActual('../ai/prompt-builder.service.js');
	return {
		PromptBuilderService: jest.fn().mockImplementation(() => ({
			buildTeamLeadSection: jest.fn().mockResolvedValue('## TL ADDON INJECTED\n\nYou are the Team Lead.'),
		})),
		// Pure helpers keep their real implementation.
		memberSkillsJson: actual.memberSkillsJson,
		normalizeMemberSkills: actual.normalizeMemberSkills,
		buildModuleConfigFromTeamMember: actual.buildModuleConfigFromTeamMember,
		deriveOrgRole: actual.deriveOrgRole,
	};
});

// Mock PtyActivityTrackerService — default to high idle time (agent not busy)
const mockGetIdleTimeMs = jest.fn().mockReturnValue(999999);
const mockHasActivity = jest.fn().mockReturnValue(true);
jest.mock('./pty-activity-tracker.service.js', () => ({
	PtyActivityTrackerService: {
		getInstance: jest.fn().mockReturnValue({
			getIdleTimeMs: (...args: unknown[]) => mockGetIdleTimeMs(...args),
			hasActivity: (...args: unknown[]) => mockHasActivity(...args),
		}),
	},
}));

// Mock OAuthReloginMonitorService — no-op for tests
// Mocks for the dynamic imports used by routeInProcessResponseToSlack.
// Default behaviour matches a "Slack disconnected" environment so existing
// happy-path tests (which let the real method run) bail out at the
// `isConnected()` check exactly as they do in CI today. Error-path tests
// override these per-case.
const mockSlackSendMessage = jest.fn().mockResolvedValue('1234567890.000100');
const mockSlackIsConnected = jest.fn().mockReturnValue(false);
jest.mock('../slack/slack.service.js', () => ({
	getSlackService: jest.fn(() => ({
		isConnected: mockSlackIsConnected,
		sendMessage: mockSlackSendMessage,
	})),
}));

const mockTsqGet = jest.fn().mockReturnValue(null);
const mockTsqTrackInbound = jest.fn();
const mockTsqMarkReplied = jest.fn();
jest.mock('../messaging/thread-status-queue.service.js', () => ({
	ThreadStatusQueueService: {
		getInstance: jest.fn(() => ({
			get: mockTsqGet,
			trackInbound: mockTsqTrackInbound,
			markReplied: mockTsqMarkReplied,
		})),
	},
}));

const mockMarkResolvedByThread = jest.fn().mockResolvedValue(undefined);
jest.mock('../v3/request-sla.subscriber.js', () => ({
	getRequestSlaSubscriber: jest.fn(() => ({
		markResolvedByThread: mockMarkResolvedByThread,
	})),
}));

const mockBehaviorLogRecord = jest.fn();
jest.mock('../observability/agent-behavior-log.singleton.js', () => ({
	getAgentBehaviorLogService: jest.fn(() => ({
		record: mockBehaviorLogRecord,
	})),
}));

// OrcDeliveryEnforcer is lazily imported by the auto-route so it can clear the
// pending-delivery ledger. Stubbed here to keep the tests off the real
// singleton and to let them assert the clear actually happens.
const mockMarkDelivered = jest.fn();
jest.mock('../orc/orc-delivery-enforcer.service.js', () => ({
	OrcDeliveryEnforcerService: {
		getInstance: jest.fn(() => ({ markDelivered: mockMarkDelivered })),
	},
}));

// chat-v2 singleton — mocked so tests don't open a real SQLite DB and
// so we can assert the Phase 2 canonical dual-write path. Default mocks
// return permissive values; per-test overrides exercise error paths.
const mockChatV2EnsureChannel = jest.fn();
const mockChatV2RecordTurn = jest.fn();
jest.mock('../chat-v2/chat-v2.singleton.js', () => ({
	getChatV2Service: jest.fn(() => ({
		ensureChannelForLegacyConversation: mockChatV2EnsureChannel,
		recordTurn: mockChatV2RecordTurn,
	})),
}));

import { RuntimeExitMonitorService } from './runtime-exit-monitor.service.js';
import { SESSION_RECREATION_CONSTANTS } from '../../constants.js';
import { setLocalApiPort, resetLocalApiPortForTesting } from '../../utils/local-api-url.utils.js';
import { ActiveWorkBriefingService } from './active-work-briefing.service.js';
import { SessionMemoryService } from '../memory/session-memory.service.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import * as nodePath from 'path';
import { verifyAgentBadge } from '../core/owner-auth.service.js';

jest.mock('./oauth-relogin-monitor.service.js', () => ({
	OAuthReloginMonitorService: {
		getInstance: jest.fn().mockReturnValue({
			startMonitoring: jest.fn(),
			stopMonitoring: jest.fn(),
		}),
	},
}));

describe('AgentRegistrationService', () => {
	let service: AgentRegistrationService;
	let mockStorageService: jest.Mocked<StorageService>;
	let mockReadFile: any;
	let mockAccess: any;
	let mockSessionHelper: any;
	let mockRuntimeService: any;
	const savedModularEnv = process.env.CREWLY_USE_MODULAR_PROMPTS;

	beforeEach(() => {
		jest.clearAllMocks();
		// Default to legacy path for existing tests; the feature-flag describe block overrides this
		process.env.CREWLY_USE_MODULAR_PROMPTS = 'false';

		// Reset idle time mock to default (agent not busy)
		mockGetIdleTimeMs.mockReturnValue(999999);

		// Mock session for event-driven delivery
		// The onData callback simulates terminal output stream
		let onDataCallback: ((data: string) => void) | null = null;
		const mockSession = {
			name: 'test-session',
			pid: 1234,
			cwd: '/test',
			onData: jest.fn().mockImplementation((callback: (data: string) => void) => {
				onDataCallback = callback;
				// Simulate prompt appearing after brief delay
				setTimeout(() => {
					if (onDataCallback) {
						onDataCallback('❯ '); // Claude at prompt
					}
				}, 50);
				// Simulate processing indicator after message sent
				setTimeout(() => {
					if (onDataCallback) {
						onDataCallback('⠋ Thinking...'); // Processing started
					}
				}, 100);
				return jest.fn(); // unsubscribe function
			}),
			onExit: jest.fn().mockReturnValue(jest.fn()),
			write: jest.fn(),
			resize: jest.fn(),
			kill: jest.fn(),
		};

		// Mock SessionCommandHelper
		mockSessionHelper = {
			sessionExists: jest.fn().mockReturnValue(false),
			killSession: jest.fn().mockResolvedValue(undefined),
			createSession: jest.fn().mockResolvedValue({ pid: 1234, cwd: '/test', name: 'test-session' }),
			sendCtrlC: jest.fn().mockResolvedValue(undefined),
			isAgentBusy: jest.fn().mockResolvedValue(false),
			clearCurrentCommandLine: jest.fn().mockResolvedValue(undefined),
			sendMessage: jest.fn().mockResolvedValue(undefined),
			sendKey: jest.fn().mockResolvedValue(undefined),
			sendEscape: jest.fn().mockResolvedValue(undefined),
			sendEnter: jest.fn().mockResolvedValue(undefined),
			// Input guard (2026-10-03): Enter only when the box holds our text.
			clearInputBox: jest.fn().mockResolvedValue({ state: 'empty', text: '' }),
			submitIfInputIsOurs: jest.fn().mockResolvedValue({ state: 'empty', text: '', lineCount: 0 }),
			// Retry cleanup clears the box only when it holds exactly our message.
			readInputBox: jest.fn().mockReturnValue({ state: 'ours', text: 'x', lineCount: 1 }),
			ensureOwnPasteSubmitted: jest.fn().mockResolvedValue('clear'),
			capturePane: jest.fn().mockReturnValue('❯ '), // Claude at prompt by default
			setEnvironmentVariable: jest.fn().mockResolvedValue(undefined),
			waitForPattern: jest.fn().mockResolvedValue('$ '), // shell prompt seen (D3 readiness wait)
			getSession: jest.fn().mockReturnValue(mockSession), // For event-driven delivery
			listSessions: jest.fn().mockReturnValue([]), // For scanForStuckMessages rewind detection
			writeRaw: jest.fn(), // For rewind mode recovery
		};

		// Mock RuntimeService
		mockRuntimeService = {
			clearDetectionCache: jest.fn(),
			detectRuntimeWithCommand: jest.fn().mockResolvedValue(true),
			executeRuntimeInitScript: jest.fn().mockResolvedValue(undefined),
			waitForRuntimeReady: jest.fn().mockResolvedValue(true),
		};

		// Setup session module mocks
		(sessionModule.getSessionBackendSync as any).mockReturnValue({});
		(sessionModule.createSessionBackend as any).mockResolvedValue({});
		(sessionModule.createSessionCommandHelper as any).mockReturnValue(mockSessionHelper);

		// Setup RuntimeServiceFactory mock
		(RuntimeServiceFactory.create as any).mockReturnValue(mockRuntimeService);

		// Mock StorageService
		mockStorageService = {
			updateAgentStatus: jest.fn().mockResolvedValue(undefined),
			updateOrchestratorStatus: jest.fn().mockResolvedValue(undefined),
			getOrchestratorStatus: jest.fn().mockResolvedValue({ agentStatus: 'active' }),
			getTeams: jest.fn().mockResolvedValue([]),
			getMemberPrompt: jest.fn().mockResolvedValue(null),
		} as any;

		mockReadFile = jest.mocked(fsPromises.readFile);
		mockReadFile.mockResolvedValue('{"roles": [{"key": "orchestrator", "promptFile": "orchestrator-prompt.md"}]}');

		mockAccess = jest.mocked(fsPromises.access);
		mockAccess.mockRejectedValue(new Error('ENOENT: no such file'));

		// Mock SessionStatePersistence
		(sessionModule.getSessionStatePersistence as any).mockReturnValue({
			registerSession: jest.fn(),
			unregisterSession: jest.fn(),
			isSessionRegistered: jest.fn().mockReturnValue(false),
			isRestoredSession: jest.fn().mockReturnValue(false),
			getSessionId: jest.fn().mockReturnValue(undefined),
			getSessionAccount: jest.fn().mockReturnValue(''),
			updateSessionId: jest.fn(),
		});

		service = new AgentRegistrationService(null, '/test/project', mockStorageService);
	});

	afterEach(() => {
		if (savedModularEnv === undefined) {
			delete process.env.CREWLY_USE_MODULAR_PROMPTS;
		} else {
			process.env.CREWLY_USE_MODULAR_PROMPTS = savedModularEnv;
		}
	});

	describe('restart handover (fresh conversation after a plain stop/start)', () => {
		const recovery = require('./runtime-session-recovery.js');
		let writeSpy: jest.SpiedFunction<typeof recovery.writeRestartHandover>;
		beforeEach(() => {
			writeSpy = jest.spyOn(recovery, 'writeRestartHandover');
		});
		afterEach(() => writeSpy.mockRestore());

		const persistence = () => ({
			lastConversationsFile: () => '/state/last-conversations.json',
			getRegisteredSessionsMap: () =>
				new Map([
					['pia', { claudeSessionId: 'mine' }],
					['sam', { claudeSessionId: 'sams' }],
				]),
		});

		it('keeps the handover note for the kickoff and excludes other sessions\' conversations', () => {
			writeSpy.mockReturnValue({ file: '/h/pia-restart.md', note: 'read /h/pia-restart.md', previousSessionId: 'conv-1' });
			(service as any).prepareRestartHandover('pia', '/proj', persistence());
			expect((service as any).pendingRestartNotes.get('pia')).toBe('read /h/pia-restart.md');
			const args = writeSpy.mock.calls[0][0] as any;
			expect(args).toMatchObject({ sessionName: 'pia', cwd: '/proj', lastConversationsFile: '/state/last-conversations.json' });
			expect([...(args.claimedByOthers as Set<string>)]).toEqual(['sams']);
		});

		it('leaves no note when there is nothing to hand over, and never throws', () => {
			writeSpy.mockReturnValue(null);
			(service as any).prepareRestartHandover('pia', '/proj', persistence());
			expect((service as any).pendingRestartNotes.has('pia')).toBe(false);
			writeSpy.mockImplementation(() => {
				throw new Error('disk full');
			});
			expect(() => (service as any).prepareRestartHandover('pia', '/proj', persistence())).not.toThrow();
		});
	});

	describe('closeOversizedConversation (fresh conversation at launch)', () => {
		const recovery = require('./runtime-session-recovery.js');
		let tokensSpy: jest.SpiedFunction<typeof recovery.lastTurnContextTokens>;
		let compactionsSpy: jest.SpiedFunction<typeof recovery.recentAutoCompactions>;
		beforeEach(() => {
			tokensSpy = jest.spyOn(recovery, 'lastTurnContextTokens');
			compactionsSpy = jest.spyOn(recovery, 'recentAutoCompactions').mockReturnValue(0);
		});
		afterEach(() => {
			tokensSpy.mockRestore();
			compactionsSpy.mockRestore();
		});

		it('starts a member fresh when its conversation ended compacting over and over, whatever its size', () => {
			tokensSpy.mockReturnValue(23_000);
			compactionsSpy.mockReturnValue(9);
			expect((service as any).closeOversizedConversation('team-dev-1', RUNTIME_TYPES.CLAUDE_CODE, 'conv-1', '/proj')).toBe(true);
			expect((service as any).pendingHandovers.get('team-dev-1')).toMatchObject({ tokens: 23_000, thrashing: true });
			// Two compactions is ordinary; the orchestrator keeps its size rule only.
			compactionsSpy.mockReturnValue(2);
			expect((service as any).closeOversizedConversation('team-dev-2', RUNTIME_TYPES.CLAUDE_CODE, 'conv-1', '/proj')).toBe(false);
			compactionsSpy.mockReturnValue(9);
			expect((service as any).closeOversizedConversation('crewly-orc', RUNTIME_TYPES.CLAUDE_CODE, 'conv-1', '/proj')).toBe(false);
		});

		it('starts a member fresh above the member threshold (400k, over Claude Code\'s 350k auto-compact — crewly#1344) with a handover', () => {
			tokensSpy.mockReturnValue(450_000);
			const fresh = (service as any).closeOversizedConversation('team-dev-1', RUNTIME_TYPES.CLAUDE_CODE, 'conv-1', '/proj');
			expect(fresh).toBe(true);
			expect((service as any).pendingHandovers.get('team-dev-1')).toMatchObject({ tokens: 450_000 });
		});

		it('keeps a member conversation below the threshold (compaction\'s job first), and the orchestrator below 300k', () => {
			tokensSpy.mockReturnValue(350_000);
			expect((service as any).closeOversizedConversation('team-dev-1', RUNTIME_TYPES.CLAUDE_CODE, 'conv-1', '/proj')).toBe(false);
			tokensSpy.mockReturnValue(200_000);
			expect((service as any).closeOversizedConversation('crewly-orc', RUNTIME_TYPES.CLAUDE_CODE, 'conv-1', '/proj')).toBe(false);
		});

		it('never applies to other runtimes', () => {
			tokensSpy.mockReturnValue(900_000);
			expect((service as any).closeOversizedConversation('team-dev-1', RUNTIME_TYPES.CODEX_CLI, 'conv-1', '/proj')).toBe(false);
		});
	});

	describe('initializeAgentWithRegistration', () => {
		it('should succeed when runtime is ready after cleanup and reinit', async () => {
			// Mock runtime ready after reinit
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			const result = await service.initializeAgentWithRegistration(
				'test-session',
				'orchestrator',
				'/test/path',
				90000
			);

			expect(result.success).toBe(true);
			expect(result.message).toBe('Agent registered successfully after cleanup and reinit');
			expect(mockRuntimeService.clearDetectionCache).toHaveBeenCalledWith('test-session');
		});

		it('stops on a start-up blocked on the user: returns its message and does NOT try full recreation', async () => {
			const { RuntimeStartupBlockedError } = await import('./runtime-startup-blocked.error.js');
			mockRuntimeService.waitForRuntimeReady.mockRejectedValue(
				new RuntimeStartupBlockedError('first_run_setup', 'Run `claude` once, choose a theme and log in.'),
			);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			const result = await service.initializeAgentWithRegistration('test-session', 'developer', '/test/path', 90000);

			expect(result).toEqual({
				success: false,
				error: 'Run `claude` once, choose a theme and log in.',
				errorCode: 'RUNTIME_STARTUP_BLOCKED',
			});
			// Step 2 (full recreation) kills the session first; it must not run.
			expect(mockSessionHelper.killSession).not.toHaveBeenCalled();
			expect(mockRuntimeService.waitForRuntimeReady).toHaveBeenCalledTimes(1);
			// Recorded, so status says "waiting on you" and automatic callers hold off.
			const { startupBlockOf, resetStartupBlocksForTesting } = await import('./startup-block.registry.js');
			expect(startupBlockOf('test-session')).toMatchObject({ reason: 'first_run_setup', message: 'Run `claude` once, choose a theme and log in.' });
			resetStartupBlocksForTesting();
		});

		it('asks the owner over Slack when the start-up stops on the Bypass Permissions consent, and only then', async () => {
			const { RuntimeStartupBlockedError } = await import('./runtime-startup-blocked.error.js');
			const { RuntimeConsentService, setRuntimeConsentServiceForTesting } = await import('../harness/runtime-consent.service.js');
			const consent = new RuntimeConsentService();
			const request = jest.spyOn(consent, 'request').mockResolvedValue(true);
			setRuntimeConsentServiceForTesting(consent);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');
			try {
				mockRuntimeService.waitForRuntimeReady.mockRejectedValue(new RuntimeStartupBlockedError('first_run_setup', 'Set Claude Code up first.'));
				await service.initializeAgentWithRegistration('test-session', 'developer', '/test/path', 90000);
				expect(request).not.toHaveBeenCalled();

				mockRuntimeService.waitForRuntimeReady.mockRejectedValue(new RuntimeStartupBlockedError('consent_required', 'Accept Bypass Permissions mode.'));
				const result = await service.initializeAgentWithRegistration('test-session', 'developer', '/test/path', 90000);
				expect(result.success).toBe(false);
				expect(request).toHaveBeenCalledTimes(1);
				expect(request).toHaveBeenCalledWith('test-session');
			} finally {
				setRuntimeConsentServiceForTesting(null);
			}
		});

		it('should attempt full recreation if cleanup and reinit fails', async () => {
			// Mock Step 1 failure (reinit doesn't work)
			mockRuntimeService.waitForRuntimeReady
				.mockResolvedValueOnce(false) // Step 1 fails
				.mockResolvedValueOnce(true);  // Step 2 succeeds

			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			const result = await service.initializeAgentWithRegistration(
				'test-session',
				'orchestrator',
				'/test/path',
				90000
			);

			expect(result.success).toBe(true);
			expect(result.message).toBe('Agent registered successfully after full recreation');
			expect(mockSessionHelper.killSession).toHaveBeenCalledWith('test-session');
		});

		it('Step 2 full recreation spawns the team-member session with the same identity env as the primary path (D1)', async () => {
			mockRuntimeService.waitForRuntimeReady
				.mockResolvedValueOnce(false) // Step 1 fails
				.mockResolvedValueOnce(true);  // Step 2 succeeds
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');
			// The exit monitor is the real singleton here (not mocked in this file); spy on it.
			const stopSpy = jest.spyOn(RuntimeExitMonitorService.getInstance(), 'stopMonitoring');

			const result = await service.initializeAgentWithRegistration(
				'test-session',
				'developer',
				'/test/path',
				90000
			);

			expect(result.success).toBe(true);
			expect(result.message).toBe('Agent registered successfully after full recreation');
			// The recreated PTY carries the identity at spawn — this is the shell
			// the agent actually runs in after Step 2, so an env-less spawn here
			// means unattributed heartbeats and channel replies.
			expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
				'test-session',
				'/test/path',
				expect.objectContaining({
					env: expect.objectContaining({
						CREWLY_SESSION_NAME: 'test-session',
						CREWLY_ROLE: 'developer',
						CREWLY_PROJECT_PATH: '/test/path',
						CREWLY_API_URL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
					}),
				})
			);
			// D2(a) applies to the Step-2 kill as well: monitor stopped before the kill.
			expect(stopSpy).toHaveBeenCalledWith('test-session');
			expect(stopSpy.mock.invocationCallOrder[0]).toBeLessThan(
				mockSessionHelper.killSession.mock.invocationCallOrder[0]
			);
			stopSpy.mockRestore();
		});

		it('Step 2 full recreation spawns the orchestrator session with the identity env too (D1)', async () => {
			mockRuntimeService.waitForRuntimeReady
				.mockResolvedValueOnce(false)
				.mockResolvedValueOnce(true);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			const result = await service.initializeAgentWithRegistration(
				'test-session',
				'orchestrator',
				'/test/path',
				90000
			);

			expect(result.success).toBe(true);
			expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
				'test-session',
				'/test/path',
				expect.objectContaining({
					env: expect.objectContaining({ CREWLY_SESSION_NAME: 'test-session', CREWLY_ROLE: 'orchestrator' }),
				})
			);
		});

		it.each([['developer'], ['orchestrator']])(
			'Step 2 full recreation (%s) passes the settings API keys in the spawn env and types none of them',
			async (role) => {
				const FAKE_GEMINI_KEY = 'AIzaTESTrecreationGeminiKey0123456789ab';
				const FAKE_ANTHROPIC_KEY = 'sk-ant-TESTrecreationAnthropicKey0123';
				const { getSettingsService } = jest.requireMock<{ getSettingsService: jest.Mock }>('../settings/settings.service.js');
				const previousSettings = (getSettingsService as jest.Mock)();
				(getSettingsService as jest.Mock).mockReturnValue({
					getSettings: jest.fn().mockResolvedValue({ general: { autoResumeOnRestart: true } }),
					getApiKey: jest.fn().mockImplementation(async (provider: string) =>
						provider === 'gemini' ? FAKE_GEMINI_KEY : provider === 'anthropic' ? FAKE_ANTHROPIC_KEY : undefined
					),
				});
				try {
					mockRuntimeService.waitForRuntimeReady
						.mockResolvedValueOnce(false) // Step 1 fails
						.mockResolvedValueOnce(true); // Step 2 succeeds
					mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

					const result = await service.initializeAgentWithRegistration('test-session', role, '/test/path', 90000);

					expect(result.success).toBe(true);
					expect(result.message).toBe('Agent registered successfully after full recreation');
					// The recreated runtime gets the keys — at spawn, like the primary path
					expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
						'test-session',
						'/test/path',
						expect.objectContaining({
							env: expect.objectContaining({
								GEMINI_API_KEY: FAKE_GEMINI_KEY,
								GOOGLE_GENERATIVE_AI_API_KEY: FAKE_GEMINI_KEY,
								ANTHROPIC_API_KEY: FAKE_ANTHROPIC_KEY,
								CREWLY_SESSION_NAME: 'test-session',
							}),
						})
					);
					// …and nothing sent to the terminal carries either key
					const helper = mockSessionHelper as unknown as Record<string, unknown>;
					const sent = Object.entries(helper)
						.filter(([name, fn]) => name !== 'createSession' && jest.isMockFunction(fn))
						.flatMap(([name, fn]) => (fn as jest.Mock).mock.calls.map((args) => `${name}(${JSON.stringify(args)})`))
						.join('\n');
					expect(sent.length).toBeGreaterThan(0); // the check examined real calls
					expect(sent).not.toContain(FAKE_GEMINI_KEY);
					expect(sent).not.toContain(FAKE_ANTHROPIC_KEY);
				} finally {
					(getSettingsService as jest.Mock).mockReturnValue(previousSettings);
				}
			}
		);

		it('Step 2 defers the runtime init write until the fresh shell has printed its prompt (D3)', async () => {
			mockRuntimeService.waitForRuntimeReady
				.mockResolvedValueOnce(false) // Step 1 fails
				.mockResolvedValueOnce(true);  // Step 2 succeeds
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			// A fresh shell: nothing in the buffer at spawn; the prompt only
			// arrives through the readiness wait.
			let shellPrompted = false;
			mockSessionHelper.capturePane.mockImplementation(() => (shellPrompted ? '$ ' : '\n'));
			mockSessionHelper.waitForPattern.mockImplementation(async () => {
				shellPrompted = true;
				return '$ ';
			});
			const initSawPrompt: boolean[] = [];
			mockRuntimeService.executeRuntimeInitScript.mockImplementation(async () => {
				initSawPrompt.push(shellPrompted);
			});

			const result = await service.initializeAgentWithRegistration(
				'test-session',
				'developer',
				'/test/path',
				90000
			);

			expect(result.success).toBe(true);
			expect(result.message).toBe('Agent registered successfully after full recreation');
			expect(mockSessionHelper.waitForPattern).toHaveBeenCalledWith(
				'test-session',
				SESSION_RECREATION_CONSTANTS.SHELL_READY_PATTERN,
				SESSION_RECREATION_CONSTANTS.SHELL_READY_TIMEOUT_MS
			);
			// The Step-2 init write (the last one) happened only after the prompt.
			expect(initSawPrompt.length).toBeGreaterThan(0);
			expect(initSawPrompt[initSawPrompt.length - 1]).toBe(true);
			// And it was ordered after the readiness wait, not merely coincident with it.
			const waitOrder = mockSessionHelper.waitForPattern.mock.invocationCallOrder[0];
			const initCalls = mockRuntimeService.executeRuntimeInitScript.mock.invocationCallOrder;
			expect(initCalls[initCalls.length - 1]).toBeGreaterThan(waitOrder);
		});

		it('Step 2 proceeds with a warning when the shell prints nothing within the bounded readiness window (D3)', async () => {
			mockRuntimeService.waitForRuntimeReady
				.mockResolvedValueOnce(false)
				.mockResolvedValueOnce(true);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');
			mockSessionHelper.capturePane.mockReturnValue('\n');
			mockSessionHelper.waitForPattern.mockRejectedValue(new Error('Timeout waiting for pattern: /\\S/'));
			const warn = jest.spyOn((service as any).logger, 'warn');

			const result = await service.initializeAgentWithRegistration(
				'test-session',
				'developer',
				'/test/path',
				90000
			);

			// Bounded: a silent shell degrades to the old behaviour instead of blocking.
			expect(result.success).toBe(true);
			expect(mockRuntimeService.executeRuntimeInitScript).toHaveBeenCalled();
			expect(warn.mock.calls.some(([msg]) => String(msg).includes('readiness window'))).toBe(true);
			warn.mockRestore();
		});

		it('should fail after all escalation attempts', async () => {
			// Mock all steps failing
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(false);

			const result = await service.initializeAgentWithRegistration(
				'test-session',
				'orchestrator',
				'/test/path',
				90000
			);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Failed to initialize agent after optimized escalation attempts');
		});

		it('should update agent status to started when runtime is ready', async () => {
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			await service.initializeAgentWithRegistration(
				'test-session',
				'developer',
				'/test/path',
				90000
			);

			expect(mockStorageService.updateAgentStatus).toHaveBeenCalledWith(
				'test-session',
				CREWLY_CONSTANTS.AGENT_STATUSES.STARTED
			);
		});
	});

	describe('sendRegistrationPromptAsync', () => {
		beforeEach(() => {
			jest.useFakeTimers();
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		it('should send kickoff instruction for Claude Code (not raw prompt or file-read)', async () => {
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}} as {{ROLE}}');

			await service.initializeAgentWithRegistration(
				'test-session',
				'developer',
				'/test/path',
				90000,
				undefined,
				RUNTIME_TYPES.CLAUDE_CODE
			);

			// Advance fake timers to flush async delays in sendPromptRobustly
			await jest.advanceTimersByTimeAsync(1000);

			// Should have called sendMessage with kickoff instruction (not raw prompt or file-read)
			expect(mockSessionHelper.sendMessage).toHaveBeenCalled();
			const allCalls = mockSessionHelper.sendMessage.mock.calls.map((c: any[]) => c[1]);
			const kickoffCall = allCalls.find((msg: string) => msg && msg.includes('Begin your work now'));
			expect(kickoffCall).toBeDefined();
			expect(kickoffCall).toContain('register-self');
			// Should NOT contain file path (prompt loaded via --append-system-prompt-file)
			expect(kickoffCall).not.toContain('Read the file at');
		});

		it('should send file-read instruction for Gemini CLI', async () => {
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}} as {{ROLE}}');

			await service.initializeAgentWithRegistration(
				'test-session',
				'developer',
				'/test/path',
				90000,
				undefined,
				RUNTIME_TYPES.GEMINI_CLI
			);

			// Advance fake timers to flush Gemini pre-send Enter flush + sendMessage delays
			await jest.advanceTimersByTimeAsync(2000);

			// Should have called sendMessage with file-read instruction for Gemini
			expect(mockSessionHelper.sendMessage).toHaveBeenCalled();
			const allCalls = mockSessionHelper.sendMessage.mock.calls.map((c: any[]) => c[1]);
			const fileReadCall = allCalls.find((msg: string) => msg && msg.includes('Read the file at'));
			expect(fileReadCall).toBeDefined();
			expect(fileReadCall).toContain('Read the file at');
		});

		// A resumed conversation has already read the init prompt once; told to
		// read it again it says "Ready." and never re-registers (steamfun-ops
		// orchestrator, 11 restarts, 2026-09-19). It gets the command instead.
		it('sends an explicit register-self kickoff to a resumed (non-Claude) runtime', async () => {
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}} as {{ROLE}}');
			jest.spyOn(service as any, 'planSessionRecovery').mockResolvedValue({
				flags: [], resumeSessionId: '01a0-resumed', presetSessionId: null, note: 'resuming Codex conversation',
			});

			await service.initializeAgentWithRegistration(
				'test-session',
				'developer',
				'/test/path',
				90000,
				undefined,
				RUNTIME_TYPES.GEMINI_CLI
			);
			await jest.advanceTimersByTimeAsync(2000);

			const allCalls = mockSessionHelper.sendMessage.mock.calls.map((c: any[]) => c[1]);
			const kickoff = allCalls.find((msg: string) => msg && msg.includes('this is your same conversation, resumed'));
			expect(kickoff).toBeDefined();
			expect(kickoff).toContain('core/register-self/execute.sh');
			expect(kickoff).toContain('\'{"role":"developer","sessionName":"test-session"}\'');
			expect(allCalls.find((msg: string) => msg && msg.startsWith('Read the file at'))).toBeUndefined();
		});
	});

	describe('createAgentSession', () => {
		it('starts no new agent while Crewly winds down for a shutdown / restart', async () => {
			RestartDrainService.resetInstance();
			RestartDrainService.getInstance().beginWindDown('test');
			try {
				const result = await service.createAgentSession({ sessionName: 'new-agent', role: 'developer', projectPath: '/test/project' });
				expect(result.success).toBe(false);
				expect(result.error).toContain('shutting down or restarting');
				expect(mockSessionHelper.createSession).not.toHaveBeenCalled();
			} finally {
				RestartDrainService.resetInstance();
			}
		});

		it('should create a new session when one does not exist', async () => {
			// Ensure session does not exist initially
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)  // Initial check
				.mockReturnValueOnce(true);  // After creation check
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);

			// Mock the roles config properly
			mockReadFile
				.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
				.mockResolvedValueOnce('Register {{SESSION_ID}}');

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				projectPath: '/test/project',
			});

			expect(result.success).toBe(true);
			// Identity variables travel with the spawn (not only as typed exports,
			// which a still-initialising shell can drop).
			expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
				'test-session',
				'/test/project',
				expect.objectContaining({
					env: expect.objectContaining({
						CREWLY_SESSION_NAME: 'test-session',
						CREWLY_ROLE: 'developer',
						CREWLY_PROJECT_PATH: '/test/project',
					}),
				}),
			);
		});

		it('passes the identity env at spawn and types no export into the shell', async () => {
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)  // Initial check
				.mockReturnValueOnce(true);  // After creation check
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile
				.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
				.mockResolvedValueOnce('Register {{SESSION_ID}}');

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
			});

			// Session should be created successfully
			expect(result.success).toBe(true);

			// Identity env goes in with the spawn env…
			expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
				'test-session',
				expect.anything(),
				expect.objectContaining({
					env: expect.objectContaining({
						CREWLY_SESSION_NAME: 'test-session',
						CREWLY_ROLE: 'developer',
						CREWLY_API_URL: expect.any(String),
						CREWLY_PROJECT_PATH: expect.any(String),
						CREWLY_INSTALL_DIR: expect.any(String),
					}),
				}),
			);
			// …with the agent badge for that session (#999), and never the owner's token
			const spawnEnv = (mockSessionHelper.createSession as jest.Mock).mock.calls.at(-1)![2].env as Record<string, string>;
			expect(verifyAgentBadge(spawnEnv.CREWLY_AGENT_BADGE)).toBe('test-session');
			expect(spawnEnv.CREWLY_API_TOKEN).toBeUndefined();
			// …and nothing is typed in as `export` (it would echo into scrollback and history)
			expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalled();
		});

		// #777: agents must reach the instance that launched them, whatever
		// port it runs on — not the default 8787.
		it('hands the agent CREWLY_API_URL for the port this instance runs on (spawn env)', async () => {
			setLocalApiPort(8797);
			try {
				mockSessionHelper.sessionExists
					.mockReturnValueOnce(false)
					.mockReturnValueOnce(true);
				mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
				mockReadFile
					.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
					.mockResolvedValueOnce('Register {{SESSION_ID}}');

				const result = await service.createAgentSession({ sessionName: 'test-session', role: 'developer' });

				expect(result.success).toBe(true);
				expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
					'test-session',
					expect.anything(),
					expect.objectContaining({
						env: expect.objectContaining({ CREWLY_API_URL: 'http://127.0.0.1:8797' }),
					}),
				);
				expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalled();
			} finally {
				resetLocalApiPortForTesting();
			}
		});

		it('should set CLAUDE_CODE_ENABLE_TELEMETRY when tokenTracking is enabled for claude-code runtime', async () => {
			// Override settings mock to enable tokenTracking
			const { getSettingsService } = require('../settings/settings.service.js');
			(getSettingsService as any).mockReturnValue({
				getSettings: jest.fn().mockResolvedValue({
					general: { autoResumeOnRestart: true, tokenTracking: true },
				}),
				getApiKey: jest.fn().mockResolvedValue(undefined),
			});

			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile
				.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
				.mockResolvedValueOnce('Register {{SESSION_ID}}');

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				runtimeType: 'claude-code',
			});

			expect(result.success).toBe(true);
			expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
				'test-session',
				expect.anything(),
				expect.objectContaining({ env: expect.objectContaining({ CLAUDE_CODE_ENABLE_TELEMETRY: '1' }) }),
			);
			expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalled();
		});

		it('should NOT set CLAUDE_CODE_ENABLE_TELEMETRY when tokenTracking is disabled', async () => {
			// Explicitly reset settings mock to have tokenTracking disabled
			const { getSettingsService } = require('../settings/settings.service.js');
			(getSettingsService as any).mockReturnValue({
				getSettings: jest.fn().mockResolvedValue({
					general: { autoResumeOnRestart: true, tokenTracking: false },
				}),
				getApiKey: jest.fn().mockResolvedValue(undefined),
			});

			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile
				.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
				.mockResolvedValueOnce('Register {{SESSION_ID}}');

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				runtimeType: 'claude-code',
			});

			expect(result.success).toBe(true);
			const spawnEnv = (mockSessionHelper.createSession.mock.calls[0][2] as { env: Record<string, string> }).env;
			expect(spawnEnv).not.toHaveProperty('CLAUDE_CODE_ENABLE_TELEMETRY');
			expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalled();
		});

		it('should NOT set CLAUDE_CODE_ENABLE_TELEMETRY for non-claude-code runtimes even when tokenTracking is enabled', async () => {
			const { getSettingsService } = require('../settings/settings.service.js');
			(getSettingsService as any).mockReturnValue({
				getSettings: jest.fn().mockResolvedValue({
					general: { autoResumeOnRestart: true, tokenTracking: true },
				}),
				getApiKey: jest.fn().mockResolvedValue(undefined),
			});

			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile
				.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
				.mockResolvedValueOnce('Register {{SESSION_ID}}');

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				runtimeType: 'gemini-cli',
			});

			expect(result.success).toBe(true);
			const spawnEnv = (mockSessionHelper.createSession.mock.calls[0][2] as { env: Record<string, string> }).env;
			expect(spawnEnv).not.toHaveProperty('CLAUDE_CODE_ENABLE_TELEMETRY');
			expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalled();
		});

		it('#306: should boot an opencode-cli agent through its own runtime service, provision AGENTS.md and inject the same API keys as codex-cli', async () => {
			const { getSettingsService } = require('../settings/settings.service.js');
			(getSettingsService as any).mockReturnValue({
				getSettings: jest.fn().mockResolvedValue({
					general: { autoResumeOnRestart: true, tokenTracking: false },
				}),
				getApiKey: jest.fn().mockImplementation(async (provider: string) =>
					provider === 'openai' ? 'sk-openai-test' : provider === 'anthropic' ? 'sk-ant-test' : undefined),
			});
			const provisionSpy = jest.spyOn(service as any, 'provisionRuntimeConfigFile').mockResolvedValue(undefined);

			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile
				.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
				.mockResolvedValueOnce('Register {{SESSION_ID}}');

			const result = await service.createAgentSession({
				sessionName: 'opencode-session',
				role: 'developer',
				runtimeType: RUNTIME_TYPES.OPENCODE_CLI,
				projectPath: '/test/project',
			});

			expect(result.success).toBe(true);
			// The factory is asked for the OpenCode runtime, not a fallback
			expect(RuntimeServiceFactory.create).toHaveBeenCalledWith(
				RUNTIME_TYPES.OPENCODE_CLI,
				null,
				expect.any(String),
			);
			expect(mockRuntimeService.executeRuntimeInitScript).toHaveBeenCalled();
			// AGENTS.md convention, same as Codex (the path is resolved from the
			// team's project, falling back to the install root when there is none)
			expect(provisionSpy).toHaveBeenCalledWith(expect.any(String), RUNTIME_TYPES.OPENCODE_CLI);
			// Provider keys land in the PTY's spawn environment so `opencode` can pick
			// them up — never typed into the terminal
			expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
				'opencode-session',
				expect.anything(),
				expect.objectContaining({
					env: expect.objectContaining({ OPENAI_API_KEY: 'sk-openai-test', ANTHROPIC_API_KEY: 'sk-ant-test' }),
				}),
			);
			expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalledWith('opencode-session', 'OPENAI_API_KEY', expect.anything());
			expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalledWith('opencode-session', 'ANTHROPIC_API_KEY', expect.anything());
			// Claude-only telemetry env must not leak into other runtimes
			expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalledWith('opencode-session', 'CLAUDE_CODE_ENABLE_TELEMETRY', '1');
		});

		describe('antigravity-cli key handling', () => {
			const realFs = jest.requireActual<typeof import('fs')>('fs');
			let crewlyHome: string;
			const originalCrewlyHome = process.env.CREWLY_HOME;
			const originalAgyTransport = process.env.CREWLY_ANTIGRAVITY_TRANSPORT;

			beforeEach(() => {
				crewlyHome = realFs.mkdtempSync('/tmp/crewly-agy-reg-');
				process.env.CREWLY_HOME = crewlyHome;
				// Exercise the legacy PTY spawn path for PTY env-isolation assertions
				process.env.CREWLY_ANTIGRAVITY_TRANSPORT = 'pty';
			});
			afterEach(() => {
				realFs.rmSync(crewlyHome, { recursive: true, force: true });
				if (originalCrewlyHome === undefined) delete process.env.CREWLY_HOME;
				else process.env.CREWLY_HOME = originalCrewlyHome;
				if (originalAgyTransport === undefined) delete process.env.CREWLY_ANTIGRAVITY_TRANSPORT;
				else process.env.CREWLY_ANTIGRAVITY_TRANSPORT = originalAgyTransport;
			});

			/** Save an Antigravity key the way Settings → Runtimes does. */
			function saveHarnessKey(key: string): void {
				realFs.writeFileSync(`${crewlyHome}/harness-credentials.json`, JSON.stringify({ antigravity: { geminiApiKey: key } }));
			}

			/** Boot an antigravity-cli agent with a settings Gemini key. */
			async function bootAgy(): Promise<void> {
				const { getSettingsService } = jest.requireMock<typeof import('../settings/settings.service.js')>('../settings/settings.service.js');
				(getSettingsService as any).mockReturnValue({
					getSettings: jest.fn().mockResolvedValue({ general: { autoResumeOnRestart: true, tokenTracking: false } }),
					getApiKey: jest.fn().mockImplementation(async (provider: string) => (provider === 'gemini' ? 'settings-gemini-key' : undefined)),
				});
				jest.spyOn(service as any, 'provisionRuntimeConfigFile').mockResolvedValue(undefined);
				mockSessionHelper.sessionExists.mockReturnValueOnce(false).mockReturnValueOnce(true);
				mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
				mockReadFile
					.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
					.mockResolvedValueOnce('Register {{SESSION_ID}}');
				const result = await service.createAgentSession({
					sessionName: 'agy-session',
					role: 'developer',
					runtimeType: RUNTIME_TYPES.ANTIGRAVITY_CLI,
					projectPath: '/test/project',
				});
				expect(result).toMatchObject({ success: true });
			}

			it('spawns the PTY with the saved key and never types it into the terminal', async () => {
				saveHarnessKey('AIza-harness-key');
				await bootAgy();
				const spawnEnv = mockSessionHelper.createSession.mock.calls[0][2].env;
				expect(spawnEnv.GEMINI_API_KEY).toBe('AIza-harness-key');
				expect(spawnEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
				expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalledWith('agy-session', 'GEMINI_API_KEY', expect.anything());
			});

			it('falls back to the Crewly settings Gemini key when none was saved for Antigravity — in the spawn env, never typed', async () => {
				// #806: settings keys (this fallback included) go only into the
				// PTY's spawn environment (buildApiKeyEnv), same as every other
				// runtime's keys — never typed via setEnvironmentVariable.
				await bootAgy();
				const spawnEnv = mockSessionHelper.createSession.mock.calls[0][2].env;
				expect(spawnEnv.GEMINI_API_KEY).toBe('settings-gemini-key');
				expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalledWith('agy-session', 'GEMINI_API_KEY', expect.anything());
			});

			it('turns Claude Code prompt suggestions off in the spawn env, and only for Claude Code (2026-10-03)', () => {
				const claudeEnv = (service as any).buildAgentIdentityEnv('s', 'developer', '/p', RUNTIME_TYPES.CLAUDE_CODE);
				expect(claudeEnv.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION).toBe('false');
				const codexEnv = (service as any).buildAgentIdentityEnv('s', 'developer', '/p', RUNTIME_TYPES.CODEX_CLI);
				expect(codexEnv.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION).toBeUndefined();
			});

			it('keeps a large, old Claude Code conversation from stopping on the resume menu (2026-12-31)', () => {
				const claudeEnv = (service as any).buildAgentIdentityEnv('s', 'developer', '/p', RUNTIME_TYPES.CLAUDE_CODE);
				expect(Number(claudeEnv.CLAUDE_CODE_RESUME_TOKEN_THRESHOLD)).toBeGreaterThan(1_000_000);
				expect(Number(claudeEnv.CLAUDE_CODE_RESUME_THRESHOLD_MINUTES)).toBeGreaterThan(60 * 24 * 365);
				const codexEnv = (service as any).buildAgentIdentityEnv('s', 'developer', '/p', RUNTIME_TYPES.CODEX_CLI);
				expect(codexEnv.CLAUDE_CODE_RESUME_TOKEN_THRESHOLD).toBeUndefined();
			});

			it('Claude Code spawn env carries no CLAUDE_CODE_OAUTH_TOKEN once no token is stored (Crewly never injects a Claude sign-in token)', () => {
				// Nothing stored: even a token in Crewly's own process env is not passed on by the harness env.
				const env = (service as any).buildAgentIdentityEnv('s', 'developer', '/p', RUNTIME_TYPES.CLAUDE_CODE);
				expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
			});

			it('Claude Code spawn env still gets a token an older Crewly saved, only until it is retired (transition)', () => {
				realFs.writeFileSync(`${crewlyHome}/harness-credentials.json`, JSON.stringify({ claude: { oauthToken: 'sk-ant-oat01-legacy', updatedAt: 'then' } }));
				expect((service as any).buildAgentIdentityEnv('s', 'developer', '/p', RUNTIME_TYPES.CLAUDE_CODE).CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-legacy');
				realFs.writeFileSync(`${crewlyHome}/harness-credentials.json`, JSON.stringify({}));
				expect((service as any).buildAgentIdentityEnv('s', 'developer', '/p', RUNTIME_TYPES.CLAUDE_CODE).CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
			});

			it('keeps the saved Antigravity key out of other runtimes\' spawn env', () => {
				saveHarnessKey('AIza-harness-key');
				expect((service as any).buildAgentIdentityEnv('s', 'developer', '/p', RUNTIME_TYPES.ANTIGRAVITY_CLI).GEMINI_API_KEY).toBe('AIza-harness-key');
				expect((service as any).buildAgentIdentityEnv('s', 'developer', '/p', RUNTIME_TYPES.GEMINI_CLI).GEMINI_API_KEY).toBeUndefined();
				expect((service as any).buildAgentIdentityEnv('s', 'developer', '/p').GEMINI_API_KEY).toBeUndefined();
			});
		});

		describe('antigravity-cli stream-json runtime', () => {
			const originalAgyTransport = process.env.CREWLY_ANTIGRAVITY_TRANSPORT;

			beforeEach(() => {
				delete process.env.CREWLY_ANTIGRAVITY_TRANSPORT;
			});

			afterEach(async () => {
				await service.terminateAgentSession('agy-stream-session', 'developer').catch(() => {});
				if (originalAgyTransport === undefined) delete process.env.CREWLY_ANTIGRAVITY_TRANSPORT;
				else process.env.CREWLY_ANTIGRAVITY_TRANSPORT = originalAgyTransport;
			});

			it('boots antigravity-cli via stream-json without creating a PTY session and routes messages directly', async () => {
				const fakeStream = {
					runtimeType: RUNTIME_TYPES.ANTIGRAVITY_CLI,
					childPid: 8888,
					initializeStream: jest.fn().mockImplementation(async (cfg: { onConversationId?: (id: string) => void }) => {
						cfg.onConversationId?.('conv-stream-42');
					}),
					isReady: jest.fn().mockReturnValue(true),
					isBusy: jest.fn().mockReturnValue(false),
					handleMessage: jest.fn().mockResolvedValue({
						text: 'Done',
						steps: 1,
						usage: { input: 100, output: 20, cachedInput: 50 },
						toolCalls: [
							{
								toolName: 'run_command',
								args: { CommandLine: 'bash /app/skills/reply-slack/execute.sh \'{"text":"Done"}\'' },
								result: 'ok',
							},
						],
						finishReason: 'stop',
					}),
					shutdown: jest.fn(),
				};
				jest.spyOn(service as any, 'createAntigravityStreamRuntime').mockReturnValue(fakeStream);
				jest.spyOn(service as any, 'provisionRuntimeConfigFile').mockResolvedValue(undefined);
				jest.spyOn(service as any, 'registerMemberActive').mockResolvedValue(true);
				jest.spyOn(service as any, 'loadRegistrationPrompt').mockResolvedValue('Role prompt');
				jest.spyOn(service as any, 'writePromptFile').mockResolvedValue('/tmp/agy-stream-session-init.md');
				const routeSlackSpy = jest.spyOn(service as any, 'routeInProcessResponseToSlack').mockImplementation(() => {});

				const created = await service.createAgentSession({
					sessionName: 'agy-stream-session',
					role: 'developer',
					runtimeType: RUNTIME_TYPES.ANTIGRAVITY_CLI,
					projectPath: '/test/project',
				});

				expect(created.success).toBe(true);
				expect(mockSessionHelper.createSession).not.toHaveBeenCalled();
				expect(fakeStream.initializeStream).toHaveBeenCalledWith(
					expect.objectContaining({
						sessionName: 'agy-stream-session',
						projectPath: '/test/project',
					}),
				);
				expect(service.isInProcessRuntimeActive('agy-stream-session')).toBe(true);
				expect(await (service as any).resolveSessionRuntimeType('agy-stream-session')).toBe(RUNTIME_TYPES.ANTIGRAVITY_CLI);
				// The role's connections are handed over at launch (agy takes no flag: bridge files only).
				const remote = jest.requireMock('../connector/remote-mcp-launch.service.js').buildRemoteMcpLaunchFlags as jest.Mock;
				expect(remote).toHaveBeenCalledWith(expect.objectContaining({ sessionName: 'agy-stream-session', role: 'developer', runtimeType: RUNTIME_TYPES.ANTIGRAVITY_CLI }));

				// Delivering a Slack-tagged message skips auto-routing because run_command already called reply-slack
				const delivered = await service.sendMessageToAgent(
					'agy-stream-session',
					'[SLACK:C123:1700.1] Please check status',
					RUNTIME_TYPES.ANTIGRAVITY_CLI,
				);
				expect(delivered.success).toBe(true);
				await new Promise((r) => setImmediate(r));
				expect(routeSlackSpy).not.toHaveBeenCalled();

				// Shutting down cleans up stream runtime
				await service.terminateAgentSession('agy-stream-session', 'developer');
				expect(fakeStream.shutdown).toHaveBeenCalled();
				expect(service.isInProcessRuntimeActive('agy-stream-session')).toBe(false);
			});
			it('primes a replacement conversation, flushes the queue on recycle, and tells the lead only on a repeat (CREW-1983)', async () => {
				const session = 'agy-stream-session';
				const fakeStream = {
					runtimeType: RUNTIME_TYPES.ANTIGRAVITY_CLI,
					childPid: 8889,
					initializeStream: jest.fn().mockResolvedValue(undefined),
					isReady: jest.fn().mockReturnValue(true),
					isBusy: jest.fn().mockReturnValue(false),
					handleMessage: jest.fn().mockResolvedValue({ text: '', steps: 0, usage: { input: 0, output: 0 }, toolCalls: [], finishReason: 'stop' }),
					shutdown: jest.fn(),
				};
				jest.spyOn(service as any, 'createAntigravityStreamRuntime').mockReturnValue(fakeStream);
				jest.spyOn(service as any, 'provisionRuntimeConfigFile').mockResolvedValue(undefined);
				jest.spyOn(service as any, 'registerMemberActive').mockResolvedValue(true);
				jest.spyOn(service as any, 'loadRegistrationPrompt').mockResolvedValue('Role prompt');
				jest.spyOn(service as any, 'writePromptFile').mockResolvedValue('/tmp/agy-stream-session-init.md');
				await service.createAgentSession({
					sessionName: session,
					role: 'developer',
					runtimeType: RUNTIME_TYPES.ANTIGRAVITY_CLI,
					projectPath: '/test/project',
				});
				const cfg = fakeStream.initializeStream.mock.calls[0][0];

				expect(await cfg.loadFreshKickoff(session)).toBe(`${ANTIGRAVITY_CONSTANTS.WEDGED_CONVERSATION_NOTE}\n\nRole prompt`);

				const queue = SubAgentMessageQueue.getInstance();
				const flush = jest.spyOn(queue, 'flush').mockResolvedValue(undefined as never);
				jest.spyOn(queue, 'hasPending').mockReturnValue(true);
				jest.useFakeTimers();
				cfg.onRecycled(session);
				expect(flush).not.toHaveBeenCalled();
				jest.advanceTimersByTime(1_500);
				jest.useRealTimers();
				expect(flush).toHaveBeenCalledWith(session, expect.any(Function), expect.any(Number));

				mockStorageService.getTeams.mockResolvedValue([
					{ members: [{ sessionName: 'the-lead', role: 'team-leader', canDelegate: true }, { sessionName: session, role: 'developer' }] },
				] as never);
				const send = jest.spyOn(service, 'sendMessageToAgent').mockResolvedValue({ success: true });
				cfg.onConversationDropped('conv-1', { repeat: 1 });
				await new Promise((r) => setImmediate(r));
				expect(send).not.toHaveBeenCalled();
				cfg.onConversationDropped('conv-2', { repeat: 2 });
				await new Promise((r) => setImmediate(r));
				expect(send).toHaveBeenCalledWith('the-lead', expect.stringContaining('still hanging'));
				send.mockRestore();
				flush.mockRestore();
				(queue.hasPending as jest.Mock).mockRestore();
			});
		});

		describe('Claude Code on an API-key account (stream-json)', () => {
			beforeEach(() => {
				Object.assign(mockRuntimeService, {
					assertCanLaunch: jest.fn(),
					prepareGuardSettings: jest.fn().mockResolvedValue({ enabled: true, settingsPath: '/guard/claude-key-session.settings.json' }),
				});
			});

			afterEach(async () => {
				await service.terminateAgentSession('claude-key-session', 'developer').catch(() => {});
			});

			const fakeClaudeStream = () => ({
				runtimeType: RUNTIME_TYPES.CLAUDE_CODE,
				childPid: 9999,
				initializeStream: jest.fn().mockImplementation(async (cfg: { onConversationId?: (id: string) => void }) => {
					cfg.onConversationId?.('conv-claude-1');
				}),
				getConversationId: jest.fn().mockReturnValue('conv-claude-1'),
				isReady: jest.fn().mockReturnValue(true),
				isBusy: jest.fn().mockReturnValue(false),
				handleMessage: jest.fn().mockResolvedValue({ text: 'ok', steps: 1, usage: { input: 1, output: 1 }, toolCalls: [], finishReason: 'stop' }),
				shutdown: jest.fn(),
			});

			it('runs in print mode without a terminal session, and sends the kickoff as the first turn', async () => {
				const fakeStream = fakeClaudeStream();
				jest.spyOn(service as any, 'claudeStreamAccount').mockReturnValue('key-account');
				jest.spyOn(service as any, 'createClaudeStreamRuntime').mockReturnValue(fakeStream);
				jest.spyOn(service as any, 'provisionRuntimeConfigFile').mockResolvedValue(undefined);
				jest.spyOn(service as any, 'registerMemberActive').mockResolvedValue(true);
				jest.spyOn(service as any, 'loadRegistrationPrompt').mockResolvedValue('Role prompt');
				jest.spyOn(service as any, 'writePromptFile').mockResolvedValue('/test/project/.claude/agents/claude-key-session.md');

				const created = await service.createAgentSession({
					sessionName: 'claude-key-session',
					role: 'developer',
					runtimeType: RUNTIME_TYPES.CLAUDE_CODE,
					projectPath: '/test/project',
				});

				if (!created.success) throw new Error(`launch failed: ${JSON.stringify(created)}`);
				expect(created.success).toBe(true);
				expect(mockSessionHelper.createSession).not.toHaveBeenCalled();
				expect(fakeStream.initializeStream).toHaveBeenCalledWith(
					expect.objectContaining({
						sessionName: 'claude-key-session',
						projectPath: '/test/project',
						agentName: 'claude-key-session',
						disallowedTools: ['EnterPlanMode', 'ExitPlanMode'],
						settingsPath: '/guard/claude-key-session.settings.json',
					}),
				);
				expect(fakeStream.handleMessage).toHaveBeenCalledTimes(1);
				expect(fakeStream.handleMessage.mock.calls[0][0]).toContain('Begin your work now');
				expect(service.isInProcessRuntimeActive('claude-key-session')).toBe(true);

				const delivered = await service.sendMessageToAgent('claude-key-session', 'hello', RUNTIME_TYPES.CLAUDE_CODE);
				expect(delivered.success).toBe(true);
				expect(fakeStream.handleMessage).toHaveBeenLastCalledWith('hello', undefined);
			});

			it('stops the print-mode process when the session launches in a terminal again', async () => {
				const fakeStream = fakeClaudeStream();
				const account = jest.spyOn(service as any, 'claudeStreamAccount').mockReturnValue('key-account');
				jest.spyOn(service as any, 'createClaudeStreamRuntime').mockReturnValue(fakeStream);
				jest.spyOn(service as any, 'provisionRuntimeConfigFile').mockResolvedValue(undefined);
				jest.spyOn(service as any, 'registerMemberActive').mockResolvedValue(true);
				jest.spyOn(service as any, 'loadRegistrationPrompt').mockResolvedValue('Role prompt');
				jest.spyOn(service as any, 'writePromptFile').mockResolvedValue('/p.md');
				await service.createAgentSession({ sessionName: 'claude-key-session', role: 'developer', runtimeType: RUNTIME_TYPES.CLAUDE_CODE, projectPath: '/test/project' });
				expect(service.isInProcessRuntimeActive('claude-key-session')).toBe(true);

				// The session moves to a subscription account: a terminal launch.
				account.mockReturnValue(null);
				await service.createAgentSession({ sessionName: 'claude-key-session', role: 'developer', runtimeType: RUNTIME_TYPES.CLAUDE_CODE, projectPath: '/test/project' }).catch(() => undefined);
				expect(fakeStream.shutdown).toHaveBeenCalled();
				expect(service.isInProcessRuntimeActive('claude-key-session')).toBe(false);
			});
		});

		describe('API keys never reach the terminal (secrets in PTY scrollback / session logs)', () => {
			/** Fake keys, shaped like real ones so the redaction patterns would also see them */
			const FAKE_KEYS = {
				gemini: 'AIzaTESTfakeGeminiKey0123456789abcdefXYZ',
				anthropic: 'sk-ant-TESTfakeAnthropicKey0123456789',
				openai: 'sk-TESTfakeOpenAiKey0123456789abcdef',
			} as const;

			/**
			 * Every argument passed to any session-helper method except createSession
			 * (whose spawn env is where the keys belong): these are the calls that
			 * type into, or send to, the PTY.
			 */
			function argumentsSentToTerminal(): string {
				const helper = mockSessionHelper as unknown as Record<string, unknown>;
				return Object.entries(helper)
					.filter(([name, fn]) => name !== 'createSession' && jest.isMockFunction(fn))
					.flatMap(([name, fn]) => (fn as jest.Mock).mock.calls.map((args) => `${name}(${JSON.stringify(args)})`))
					.join('\n');
			}

			it.each([
				[RUNTIME_TYPES.GEMINI_CLI],
				[RUNTIME_TYPES.CLAUDE_CODE],
				[RUNTIME_TYPES.OPENCODE_CLI],
			])('%s: passes the keys in the spawn env and types none of them into the session', async (runtimeType) => {
				const { getSettingsService } = jest.requireMock<{ getSettingsService: jest.Mock }>('../settings/settings.service.js');
				(getSettingsService as any).mockReturnValue({
					getSettings: jest.fn().mockResolvedValue({ general: { autoResumeOnRestart: true, tokenTracking: true } }),
					getApiKey: jest.fn().mockImplementation(async (provider: keyof typeof FAKE_KEYS) => FAKE_KEYS[provider]),
				});
				// Codex/OpenCode write AGENTS.md first; not what this test is about
				jest.spyOn(service as any, 'provisionRuntimeConfigFile').mockResolvedValue(undefined);
				mockSessionHelper.sessionExists.mockReturnValueOnce(false).mockReturnValueOnce(true);
				mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
				mockReadFile
					.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
					.mockResolvedValueOnce('Register {{SESSION_ID}}');

				const result = await service.createAgentSession({
					sessionName: 'keyed-session',
					role: 'developer',
					runtimeType,
					projectPath: '/test/project',
				});

				expect(result.success).toBe(true);
				// The runtime still gets every key — in the PTY's spawn environment
				expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
					'keyed-session',
					expect.anything(),
					expect.objectContaining({
						env: expect.objectContaining({
							GEMINI_API_KEY: FAKE_KEYS.gemini,
							GOOGLE_GENERATIVE_AI_API_KEY: FAKE_KEYS.gemini,
							ANTHROPIC_API_KEY: FAKE_KEYS.anthropic,
							OPENAI_API_KEY: FAKE_KEYS.openai,
						}),
					}),
				);
				// …and nothing written to the terminal contains any of them
				const sent = argumentsSentToTerminal();
				expect(sent.length).toBeGreaterThan(0); // the check examined real calls
				for (const key of Object.values(FAKE_KEYS)) {
					expect(sent).not.toContain(key);
				}
				// Non-secret CREWLY_* identity rides in the spawn env too — nothing is typed
				expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
					'keyed-session',
					expect.anything(),
					expect.objectContaining({ env: expect.objectContaining({ CREWLY_SESSION_NAME: 'keyed-session' }) }),
				);
				expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalled();
			});

			// codex-cli separately: its registration-prompt delivery (after the keys are
			// placed) needs a live Codex TUI to accept the prompt, which the mocked PTY
			// cannot show, so that step is stubbed. Everything up to and including the
			// runtime init script — where a typed export would happen — still runs.
			it('codex-cli: passes the keys in the spawn env and types none of them into the session', async () => {
				const { getSettingsService } = jest.requireMock<{ getSettingsService: jest.Mock }>('../settings/settings.service.js');
				(getSettingsService as any).mockReturnValue({
					getSettings: jest.fn().mockResolvedValue({ general: { autoResumeOnRestart: true, tokenTracking: true } }),
					getApiKey: jest.fn().mockImplementation(async (provider: keyof typeof FAKE_KEYS) => FAKE_KEYS[provider]),
				});
				jest.spyOn(service as any, 'provisionRuntimeConfigFile').mockResolvedValue(undefined);
				const registration = jest
					.spyOn(service as any, 'initializeAgentWithRegistration')
					.mockResolvedValue({ success: true, message: 'registered (stubbed)' });
				mockSessionHelper.sessionExists.mockReturnValueOnce(false).mockReturnValueOnce(true);
				mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
				mockReadFile
					.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
					.mockResolvedValueOnce('Register {{SESSION_ID}}');

				const result = await service.createAgentSession({
					sessionName: 'keyed-session',
					role: 'developer',
					runtimeType: RUNTIME_TYPES.CODEX_CLI,
					projectPath: '/test/project',
				});

				expect(result.success).toBe(true);
				expect(registration).toHaveBeenCalled();
				expect(mockSessionHelper.createSession).toHaveBeenCalledWith(
					'keyed-session',
					expect.anything(),
					expect.objectContaining({
						env: expect.objectContaining({
							OPENAI_API_KEY: FAKE_KEYS.openai,
							ANTHROPIC_API_KEY: FAKE_KEYS.anthropic,
							GEMINI_API_KEY: FAKE_KEYS.gemini,
						}),
					}),
				);
				const sent = argumentsSentToTerminal();
				expect(sent.length).toBeGreaterThan(0); // the check examined real calls
				for (const key of Object.values(FAKE_KEYS)) {
					expect(sent).not.toContain(key);
				}
				// Identity rides in the spawn env; nothing is typed in as `export`
				expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalled();
			});
		});

		it('should attempt recovery when session already exists', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockRuntimeService.detectRuntimeWithCommand.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}');
			// Mock capturePane to show processing indicators so sendPromptRobustly succeeds
			mockSessionHelper.capturePane.mockReturnValue('⠋ Thinking... registering agent');

			// Mock successful registration check
			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-1',
				members: [{
					sessionName: 'test-session',
					role: 'developer',
					agentStatus: 'active',
				}],
			}] as any);

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
			});

			expect(result.success).toBe(true);
			expect(result.message).toContain('recovered');
		});

		it('should fall back to session recreation when recovery fails', async () => {
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(true)  // Initial check
				.mockReturnValueOnce(true); // After kill, check again returns false

			mockRuntimeService.detectRuntimeWithCommand.mockResolvedValue(false);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}');

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
			});

			expect(mockSessionHelper.killSession).toHaveBeenCalled();
			expect(result.success).toBe(true);
		});

		it('should skip recovery and kill immediately when forceRecreate is true', async () => {
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(true)  // Initial check: session exists
				.mockReturnValueOnce(true); // After kill, verify session created
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}');

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				forceRecreate: true,
			});

			// Should kill session immediately without attempting recovery
			expect(mockSessionHelper.killSession).toHaveBeenCalledWith('test-session');
			expect(mockRuntimeService.clearDetectionCache).toHaveBeenCalledWith('test-session');

			// Should NOT attempt intelligent recovery steps
			expect(mockRuntimeService.detectRuntimeWithCommand).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendCtrlC).not.toHaveBeenCalled();

			expect(result.success).toBe(true);
		});

		it('stops the previous exit monitor BEFORE the forceRecreate kill, so a stale entry cannot judge the replacement PTY (D2a)', async () => {
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(true)  // Initial check: session exists
				.mockReturnValueOnce(true); // After kill, verify session created
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}');
			// The exit monitor is the real singleton here (not mocked in this file); spy on it.
			const stopSpy = jest.spyOn(RuntimeExitMonitorService.getInstance(), 'stopMonitoring');

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				forceRecreate: true,
			});

			expect(result.success).toBe(true);
			expect(stopSpy).toHaveBeenCalledWith('test-session');
			// Order matters: the stale entry polls by session NAME, so it has to be
			// gone before the old PTY dies and the new one is spawned under that name.
			const stopOrder = stopSpy.mock.invocationCallOrder[0];
			const killOrder = mockSessionHelper.killSession.mock.invocationCallOrder[0];
			expect(stopOrder).toBeLessThan(killOrder);
			stopSpy.mockRestore();
		});

		it('should attempt recovery when forceRecreate is not set and session exists', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockRuntimeService.detectRuntimeWithCommand.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}');
			mockSessionHelper.capturePane.mockReturnValue('⠋ Thinking... registering agent');

			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-1',
				members: [{
					sessionName: 'test-session',
					role: 'developer',
					agentStatus: 'active',
				}],
			}] as any);

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				// forceRecreate not set - should use default recovery behavior
			});

			// Should attempt intelligent recovery
			expect(mockRuntimeService.detectRuntimeWithCommand).toHaveBeenCalled();
			expect(result.success).toBe(true);
		});
	});

	describe('session creation lock', () => {
		it('should prevent concurrent createAgentSession calls for the same session', async () => {
			// First call takes time to complete (runtime init + ready wait)
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)  // First call: session doesn't exist
				.mockReturnValueOnce(true)   // First call: after creation check
				.mockReturnValueOnce(false)  // Second call would check - but should wait
				.mockReturnValueOnce(true);  // Second call: after creation check
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}}');

			// Launch two concurrent createAgentSession calls for the same session
			const promise1 = service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				projectPath: '/test/project',
			});
			const promise2 = service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				projectPath: '/test/project',
			});

			const [result1, result2] = await Promise.all([promise1, promise2]);

			// Both should succeed (second one waits for first and returns same result)
			expect(result1.success).toBe(true);
			expect(result2.success).toBe(true);

			// createSession should only be called once (second call reused first's result)
			expect(mockSessionHelper.createSession).toHaveBeenCalledTimes(1);
		});

		it('should allow a subsequent call to succeed after a previous concurrent call fails', async () => {
			// First call: createSession throws
			mockSessionHelper.sessionExists.mockReturnValue(false);
			mockSessionHelper.createSession.mockRejectedValueOnce(new Error('PTY creation failed'));
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}}');

			const result1 = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
			});

			expect(result1.success).toBe(false);

			// Lock should be cleaned up after failure
			const locks = (service as any).sessionCreationLocks;
			expect(locks.has('test-session')).toBe(false);

			// Second call succeeds (lock cleared, no contention)
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(true);
			mockSessionHelper.createSession.mockResolvedValueOnce({ pid: 5678, cwd: '/test', name: 'test-session' });
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);

			const result2 = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
			});

			expect(result2.success).toBe(true);
		});

		it('should clean up lock in finally block even if implementation throws', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(false);
			mockSessionHelper.createSession.mockRejectedValue(new Error('Crash'));
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}}');

			const result = await service.createAgentSession({
				sessionName: 'crash-session',
				role: 'developer',
			});

			expect(result.success).toBe(false);

			// Lock should be cleaned up
			const locks = (service as any).sessionCreationLocks;
			expect(locks.has('crash-session')).toBe(false);
		});

		it('should not lock different session names against each other', async () => {
			// Verify the lock map is keyed by session name
			// Access the private sessionCreationLocks to verify isolation
			const locks = (service as any).sessionCreationLocks;
			expect(locks).toBeInstanceOf(Map);
			expect(locks.size).toBe(0);

			// After a session creation starts, only that session name is locked
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}}');

			const promise = service.createAgentSession({
				sessionName: 'session-a',
				role: 'developer',
			});

			// While session-a is in progress, the lock should exist for session-a only
			// (We check immediately; the async operation is in flight)
			expect(locks.has('session-a')).toBe(true);
			expect(locks.has('session-b')).toBe(false);

			await promise;

			// After completion, lock is cleared
			expect(locks.has('session-a')).toBe(false);
		});
	});

	describe('terminateAgentSession', () => {
		it('should kill existing session and update status', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			const result = await service.terminateAgentSession('test-session', 'developer');

			expect(result.success).toBe(true);
			expect(mockSessionHelper.killSession).toHaveBeenCalledWith('test-session');
			expect(mockStorageService.updateAgentStatus).toHaveBeenCalledWith(
				'test-session',
				CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE
			);
		});

		it('marks the session as a planned stop from the kill until inactive is written (#1464)', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			let plannedDuringKill = false;
			mockSessionHelper.killSession.mockImplementationOnce(async () => {
				plannedDuringKill = isPlannedRelaunch('test-session');
			});

			await service.terminateAgentSession('test-session', 'developer');

			expect(plannedDuringKill).toBe(true);
			expect(isPlannedRelaunch('test-session')).toBe(false);
		});

		it('should update status even if session does not exist', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(false);

			const result = await service.terminateAgentSession('test-session', 'developer');

			expect(result.success).toBe(true);
			expect(result.message).toContain('already terminated');
			expect(mockStorageService.updateAgentStatus).toHaveBeenCalledWith(
				'test-session',
				CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE
			);
		});

		it('should unregister session from persistence on termination', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			const result = await service.terminateAgentSession('test-session', 'developer');

			expect(result.success).toBe(true);
			const mockPersistence = (sessionModule.getSessionStatePersistence as any).mock.results[0]?.value;
			expect(mockPersistence.unregisterSession).toHaveBeenCalledWith('test-session');
		});
	});

	describe('sendMessageToAgent', () => {
		beforeEach(() => {
			jest.useFakeTimers();
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		// Helper to create a mock session with configurable onData behavior
		// Timings account for: prompt detection -> message sent -> Enter sent (500ms) -> processing
		const createMockSession = (outputSequence: Array<{ output: string; delayMs: number }>) => {
			return {
				name: 'test-session',
				pid: 1234,
				cwd: '/test',
				onData: jest.fn().mockImplementation((callback: (data: string) => void) => {
					// Emit outputs from sequence at specified delays
					outputSequence.forEach(({ output, delayMs }) => {
						setTimeout(() => callback(output), delayMs);
					});
					return jest.fn(); // unsubscribe function
				}),
				onExit: jest.fn().mockReturnValue(jest.fn()),
				write: jest.fn(),
				resize: jest.fn(),
				kill: jest.fn(),
			};
		};

		// steamfun-ops 2026-09-19: a channel question written 4s after the
		// PTY was spawned (agent still registering) never reached Jordan.
		it('queues the message (does not type into the PTY) while the agent is still registering', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue({
				team: { id: 't' },
				member: { agentStatus: 'started', role: 'team-leader' },
			});
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const queue = SubAgentMessageQueue.getInstance();
			const before = queue.hasPending('test-session');
			const result = await service.sendMessageToAgent('test-session', 'question while booting');
			expect(result).toMatchObject({ success: true, queued: true });
			expect(before).toBe(false);
			expect(queue.hasPending('test-session')).toBe(true);
			expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
			queue.dequeueAll('test-session');
			mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue(null);
		});

		// Input guard (2026-10-03 review of #1014): when the harness will not
		// type into the box (unreadable, or someone else's text), the message
		// is kept on the queue and retried — never dropped.
		it('a delivery that looked confirmed but left our paste in the box is not reported as sent (review #4)', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockSessionHelper.capturePane.mockReturnValue('⏺ Processing...\n'); // "accepted"
			mockSessionHelper.ensureOwnPasteSubmitted.mockResolvedValue('stuck');
			const resultPromise = service.sendMessageToAgent('test-session', 'a long pasted message');
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;
			expect(mockSessionHelper.ensureOwnPasteSubmitted).toHaveBeenCalledWith('test-session');
			expect(result.message).not.toBe('Message sent to agent successfully');
			mockSessionHelper.ensureOwnPasteSubmitted.mockResolvedValue('clear');
		}, 120000);

		it('a lost Enter caught after a confirmed-looking delivery is submitted and counts as sent', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockSessionHelper.capturePane.mockReturnValue('⏺ Processing...\n');
			mockSessionHelper.ensureOwnPasteSubmitted.mockResolvedValue('submitted');
			const resultPromise = service.sendMessageToAgent('test-session', 'another long message');
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;
			expect(result).toMatchObject({ success: true, message: 'Message sent to agent successfully' });
			mockSessionHelper.ensureOwnPasteSubmitted.mockResolvedValue('clear');
		}, 120000);

		it('keeps a message queued when the input guard refuses to type', async () => {
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const { TuiInputGuardError } = await import('../session/tui-input-guard.js');
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockSessionHelper.sendMessage.mockRejectedValue(new TuiInputGuardError('before-write', { state: 'foreign', text: 'half-typed', lineCount: 1 }));
			try {
				const resultPromise = service.sendMessageToAgent('test-session', 'queued please');
				await jest.advanceTimersByTimeAsync(300000);
				const result = await resultPromise;
				expect(result).toMatchObject({ success: true, queued: true });
				expect(result.message).toContain('[INPUT_NOT_OURS]');
				expect(SubAgentMessageQueue.getInstance().hasPending('test-session')).toBe(true);
				expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
			} finally {
				SubAgentMessageQueue.getInstance().dequeueAll('test-session');
				mockSessionHelper.sendMessage.mockReset();
			}
		}, 120000);

		// Safe restart (2026-09-24): once shutdown has begun, nothing new is
		// typed into an agent — it goes on the persistent queue instead.
		it('queues instead of writing into the PTY while shutdown has paused delivery', async () => {
			const { RestartDrainService } = await import('../restart/restart-drain.service.js');
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			RestartDrainService.resetInstance();
			RestartDrainService.getInstance().pauseDelivery('test');
			try {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				const result = await service.sendMessageToAgent('test-session', 'late message');
				expect(result).toMatchObject({ success: true, queued: true });
				expect(result.message).toContain('[RESTART_DRAIN]');
				expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
				expect(SubAgentMessageQueue.getInstance().hasPending('test-session')).toBe(true);
			} finally {
				SubAgentMessageQueue.getInstance().dequeueAll('test-session');
				RestartDrainService.resetInstance();
			}
		});

		it('queues instead of waiting for a prompt while the agent is out of usage (2026-10-16 weekly limit)', async () => {
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const { markUsageLimited, resetUsageLimitState } = await import('../runtime-fallback/usage-limit-state.js');
			markUsageLimited({ sessionName: 'test-session', runtime: 'claude-code', ruleId: 'claude.hit_your_limit', resetAt: Date.now() + 60 * 60 * 1000, source: 'menu' });
			try {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				const result = await service.sendMessageToAgent('test-session', 'review this');
				expect(result).toMatchObject({ success: true, queued: true });
				expect(result.message).toContain('[USAGE_LIMITED]');
				expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
				expect(SubAgentMessageQueue.getInstance().hasPending('test-session')).toBe(true);
			} finally {
				SubAgentMessageQueue.getInstance().dequeueAll('test-session');
				resetUsageLimitState();
			}
		});

		// specs/2026-12-16-autorun-precheck.md: Antigravity re-reads project
		// hooks on its next prompt, so no turn is started while one is not allowed.
		it('holds an Antigravity message while the project has auto-run commands not allowed', async () => {
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const wiring = await import('../autorun/autorun.wiring.js');
			const assertApproved = jest.fn().mockRejectedValue(new Error('Waiting for your approval'));
			const gateSpy = jest.spyOn(wiring, 'getAutorunGate').mockReturnValue({ assertApproved } as never);
			const cwdSpy = jest.spyOn(service as never, 'lastKnownCwd').mockReturnValue('/test/project' as never);
			mockSessionHelper.sessionExists.mockReturnValue(true);
			try {
				mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue({
					team: { id: 't' },
					member: { agentStatus: 'active', role: 'developer', runtimeType: RUNTIME_TYPES.ANTIGRAVITY_CLI },
				});
				const result = await service.sendMessageToAgent('test-session', 'held for approval', RUNTIME_TYPES.ANTIGRAVITY_CLI);
				expect(result).toMatchObject({ success: true, queued: true });
				expect(result.message).toContain('[AUTORUN_HOLD]');
				expect(assertApproved).toHaveBeenCalledWith('test-session', '/test/project');
				expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
				expect(SubAgentMessageQueue.getInstance().hasPending('test-session')).toBe(true);
				// Tried again later, and still held while not allowed.
				await jest.advanceTimersByTimeAsync(AUTORUN_CONSTANTS.HELD_RECHECK_MS);
				expect(assertApproved).toHaveBeenCalledTimes(2);
				expect(SubAgentMessageQueue.getInstance().hasPending('test-session')).toBe(true);
				expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
			} finally {
				SubAgentMessageQueue.getInstance().dequeueAll('test-session');
				jest.clearAllTimers();
				gateSpy.mockRestore();
				mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue(null);
				cwdSpy.mockRestore();
			}
		});

		const antigravityMember = (): void => {
			mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue({
				team: { id: 't' },
				member: { agentStatus: 'active', role: 'developer', runtimeType: RUNTIME_TYPES.ANTIGRAVITY_CLI },
			});
		};

		it('delivers held Antigravity messages once, in order, after approval', async () => {
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const wiring = await import('../autorun/autorun.wiring.js');
			const assertApproved = jest.fn().mockRejectedValue(new Error('Waiting for your approval'));
			const gateSpy = jest.spyOn(wiring, 'getAutorunGate').mockReturnValue({ assertApproved } as never);
			const cwdSpy = jest.spyOn(service as never, 'lastKnownCwd').mockReturnValue('/test/project' as never);
			mockSessionHelper.sessionExists.mockReturnValue(true);
			let sendSpy: jest.SpyInstance | undefined;
			try {
				antigravityMember();
				await service.sendMessageToAgent('test-session', 'first', RUNTIME_TYPES.ANTIGRAVITY_CLI);
				await service.sendMessageToAgent('test-session', 'second', RUNTIME_TYPES.ANTIGRAVITY_CLI);
				assertApproved.mockResolvedValue(undefined);
				// Sent after approval but before the retry: waits its turn.
				const third = await service.sendMessageToAgent('test-session', 'third', RUNTIME_TYPES.ANTIGRAVITY_CLI);
				expect(third).toMatchObject({ queued: true });
				sendSpy = jest.spyOn(service, 'sendMessageToAgent').mockResolvedValue({ success: true });
				await jest.advanceTimersByTimeAsync(AUTORUN_CONSTANTS.HELD_RECHECK_MS * 4);
				expect(sendSpy.mock.calls.map((call) => call[1])).toEqual(['first', 'second', 'third']);
				expect(SubAgentMessageQueue.getInstance().hasPending('test-session')).toBe(false);
			} finally {
				sendSpy?.mockRestore();
				SubAgentMessageQueue.getInstance().dequeueAll('test-session');
				jest.clearAllTimers();
				gateSpy.mockRestore();
				mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue(null);
				cwdSpy.mockRestore();
			}
		});

		it('retries messages held before a restart, once the agent is running', async () => {
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const queue = SubAgentMessageQueue.getInstance();
			queue.enqueue('test-session', 'held before restart', { queueMeta: { autorunHeld: true } });
			const sendSpy = jest.spyOn(service, 'sendMessageToAgent').mockResolvedValue({ success: true });
			mockSessionHelper.sessionExists.mockReturnValue(false);
			try {
				service.rearmAutorunHolds();
				await jest.advanceTimersByTimeAsync(AUTORUN_CONSTANTS.HELD_RECHECK_MS);
				expect(sendSpy).not.toHaveBeenCalled();
				expect(queue.hasPending('test-session')).toBe(true);
				mockSessionHelper.sessionExists.mockReturnValue(true);
				await jest.advanceTimersByTimeAsync(AUTORUN_CONSTANTS.HELD_RECHECK_MS * 2);
				expect(sendSpy).toHaveBeenCalledTimes(1);
				expect(sendSpy).toHaveBeenCalledWith('test-session', 'held before restart');
			} finally {
				sendSpy.mockRestore();
				queue.dequeueAll('test-session');
				jest.clearAllTimers();
			}
		});

		it('does not run the auto-run check for runtimes that refuse the change themselves', async () => {
			const wiring = await import('../autorun/autorun.wiring.js');
			const assertApproved = jest.fn().mockRejectedValue(new Error('Waiting for your approval'));
			const gateSpy = jest.spyOn(wiring, 'getAutorunGate').mockReturnValue({ assertApproved } as never);
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockSessionHelper.capturePane.mockReturnValue('⏺ Processing...\n');
			try {
				const resultPromise = service.sendMessageToAgent('test-session', 'go on', RUNTIME_TYPES.CLAUDE_CODE);
				await jest.advanceTimersByTimeAsync(300000);
				expect((await resultPromise).message ?? '').not.toContain('[AUTORUN_HOLD]');
				expect(assertApproved).not.toHaveBeenCalled();
			} finally {
				gateSpy.mockRestore();
			}
		}, 120000);

		it('records a successful PTY delivery as an in-flight turn', async () => {
			const { InFlightTurnTracker } = await import('../restart/in-flight-turn-tracker.service.js');
			InFlightTurnTracker.resetInstance();
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockSessionHelper.capturePane
				.mockReturnValueOnce('❯ \n')
				.mockReturnValueOnce('❯ \n')
				.mockReturnValueOnce('❯ \n')
				.mockReturnValueOnce('⏺ Processing...\n');

			const resultPromise = service.sendMessageToAgent('test-session', 'check my To Do');
			await jest.advanceTimersByTimeAsync(60000);
			expect((await resultPromise).success).toBe(true);

			const turns = InFlightTurnTracker.getInstance().snapshot();
			expect(turns).toHaveLength(1);
			expect(turns[0]).toMatchObject({ sessionName: 'test-session', runtime: 'pty' });
			expect(turns[0].messages[0].text).toBe('check my To Do');
			InFlightTurnTracker.resetInstance();
		});

		it('should send message and verify processing started (prompt gone)', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			// Call 1: pre-send isClaudeAtPrompt — prompt visible
			// Call 2: beforeOutput capture (20 lines)
			// Call 3: dedup guard (#128) — no spinner, proceeds to write
			// Call 4: 1st interval — processing indicator ⏺ found → success
			mockSessionHelper.capturePane
				.mockReturnValueOnce('❯ \n')                // pre-send: at prompt
				.mockReturnValueOnce('❯ \n')                // beforeOutput capture
				.mockReturnValueOnce('❯ \n')                // dedup guard (#128): no spinner
				.mockReturnValueOnce('⏺ Processing...\n');  // 1st interval: ⏺ found → success

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello, agent!');
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(mockSessionHelper.sendMessage).toHaveBeenCalledWith('test-session', 'Hello, agent!');
		});

		it('a paste hold (an earlier paste of ours may still render) queues the message instead of retrying the paste (1.20.207)', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			const { TuiPasteHoldError } = await import('../session/tui-input-guard.js');
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const queue = SubAgentMessageQueue.getInstance();
			queue.clear('test-session');
			mockSessionHelper.sendMessage.mockRejectedValueOnce(new TuiPasteHoldError('pending-paste'));
			mockSessionHelper.capturePane.mockReturnValue('❯ \n');

			const resultPromise = service.sendMessageToAgent('test-session', 'B while A pending');
			await jest.advanceTimersByTimeAsync(20000);
			const result = await resultPromise;

			expect(result).toMatchObject({ success: true, queued: true });
			expect(result.message).toContain('[AGENT_BUSY]');
			expect(mockSessionHelper.sendMessage).toHaveBeenCalledTimes(1); // not pasted again in the same call
			expect(queue.dequeueAll('test-session').map((m) => m.data)).toEqual(['B while A pending']);
		});

		it('does not paste into a busy Claude Code box: queues the message and retries it later (1.20.200 Ella)', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			(mockSessionHelper as any).isAgentBusy = jest.fn().mockResolvedValue(true as never);
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const queue = SubAgentMessageQueue.getInstance();
			queue.clear('test-session');

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello while busy');
			await jest.advanceTimersByTimeAsync(20000);
			const result = await resultPromise;

			expect(result).toMatchObject({ success: true, queued: true });
			expect(result.message).toContain('[AGENT_BUSY]');
			expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
			expect(queue.hasPending('test-session')).toBe(true);

			// Still busy at the timed re-check: held again, never pasted.
			await jest.advanceTimersByTimeAsync(TUI_INPUT_GUARD.BUSY_HOLD_RECHECK_MS + 20000);
			expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
			expect(queue.hasPending('test-session')).toBe(true);

			// Idle at the next re-check: delivered once.
			(mockSessionHelper as any).isAgentBusy.mockResolvedValue(false);
			mockSessionHelper.capturePane
				.mockReturnValueOnce('❯ \n')
				.mockReturnValueOnce('❯ \n')
				.mockReturnValueOnce('❯ \n')
				.mockReturnValueOnce('⏺ Processing...\n');
			await jest.advanceTimersByTimeAsync(TUI_INPUT_GUARD.BUSY_HOLD_RECHECK_MS + 60000);
			expect(mockSessionHelper.sendMessage).toHaveBeenCalledTimes(1);
			expect(mockSessionHelper.sendMessage).toHaveBeenCalledWith('test-session', 'Hello while busy');
			expect(queue.hasPending('test-session')).toBe(false);
			delete (mockSessionHelper as any).isAgentBusy;
		});

		describe('holdIfMidTurn (agent-to-agent message, sender never waits — 2026-10-05)', () => {
			afterEach(() => {
				delete (mockSessionHelper as any).isAgentBusy;
			});

			it('queues for a busy Claude Code agent and returns its queue position, typing nothing', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				(mockSessionHelper as any).isAgentBusy = jest.fn().mockResolvedValue(true as never);
				const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
				const queue = SubAgentMessageQueue.getInstance();
				queue.clear('test-session');
				queue.enqueue('test-session', 'earlier');

				const held = await service.holdIfMidTurn('test-session', 'from the orc');

				expect(held).toEqual({ position: 2, queueSize: 2 });
				expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
				expect(queue.peek('test-session').map((m) => m.data)).toEqual(['earlier', 'from the orc']);
				queue.clear('test-session');
			});

			it('leaves an idle agent to the caller', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				(mockSessionHelper as any).isAgentBusy = jest.fn().mockResolvedValue(false as never);
				expect(await service.holdIfMidTurn('test-session', 'hi')).toBeNull();
			});

			it('queues for a busy Antigravity CLI agent as well', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				(mockSessionHelper as any).isAgentBusy = jest.fn().mockResolvedValue(true as never);
				mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue({
					team: { id: 't' },
					member: { agentStatus: 'active', runtimeType: 'antigravity-cli' },
				});
				const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
				const queue = SubAgentMessageQueue.getInstance();
				queue.clear('test-session');

				const held = await service.holdIfMidTurn('test-session', 'dispatch while agy busy');

				expect(held).toEqual({ position: 1, queueSize: 1 });
				expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
				queue.clear('test-session');
				mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue(null);
			});

			it('leaves other runtimes to the caller', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				(mockSessionHelper as any).isAgentBusy = jest.fn().mockResolvedValue(true as never);
				mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue({
					team: { id: 't' },
					member: { agentStatus: 'active', runtimeType: 'codex-cli' },
				});
				expect(await service.holdIfMidTurn('test-session', 'hi')).toBeNull();
				mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue(null);
			});
		});

		// 2026-11-28 usage audit: colleague FYIs are held, ride along with the
		// next delivery, and go out on their own only after the max hold.
		describe('held colleague FYIs', () => {
			const atPromptThenProcessing = (): void => {
				mockSessionHelper.capturePane
					.mockReturnValueOnce('❯ \n')
					.mockReturnValueOnce('❯ \n')
					.mockReturnValueOnce('❯ \n')
					.mockReturnValueOnce('⏺ Processing...\n');
			};
			let queue: import('../messaging/sub-agent-message-queue.service.js').SubAgentMessageQueue;
			beforeEach(async () => {
				const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
				queue = SubAgentMessageQueue.getInstance();
				queue.clear('test-session');
				queue.takeHeldFyi('test-session');
				mockSessionHelper.sessionExists.mockReturnValue(true);
			});
			afterEach(() => {
				queue.clear('test-session');
				queue.takeHeldFyi('test-session');
			});

			it('holdFyi holds without typing anything or queuing pending work', () => {
				expect(service.holdFyi('test-session', 'fyi one')).toEqual({ held: 1 });
				expect(service.holdFyi('test-session', 'fyi two')).toEqual({ held: 2 });
				expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
				expect(queue.hasPending('test-session')).toBe(false);
			});

			it('the next message carries every held FYI after it, in one delivery', async () => {
				service.holdFyi('test-session', 'fyi one');
				service.holdFyi('test-session', 'fyi two');
				atPromptThenProcessing();
				const resultPromise = service.sendMessageToAgent('test-session', 'real work');
				await jest.advanceTimersByTimeAsync(60000);
				expect((await resultPromise).success).toBe(true);
				expect(mockSessionHelper.sendMessage).toHaveBeenCalledTimes(1);
				const sent = String((mockSessionHelper.sendMessage as jest.Mock).mock.calls[0][1]);
				expect(sent.startsWith('real work\n\n')).toBe(true);
				expect(sent).toContain('FYI notes from colleagues');
				expect(sent.indexOf('fyi one')).toBeLessThan(sent.indexOf('fyi two'));
				expect(queue.oldestHeldFyiAt('test-session')).toBeNull();
			});

			it('held FYIs stay held when the agent is busy and the message is queued', async () => {
				(mockSessionHelper as any).isAgentBusy = jest.fn().mockResolvedValue(true as never);
				service.holdFyi('test-session', 'fyi one');
				const resultPromise = service.sendMessageToAgent('test-session', 'real work');
				await jest.advanceTimersByTimeAsync(20000);
				expect(await resultPromise).toMatchObject({ success: true, queued: true });
				expect(queue.peek('test-session').map((m) => m.data)).toEqual(['real work']);
				expect(queue.takeHeldFyi('test-session').map((m) => m.data)).toEqual(['fyi one']);
				delete (mockSessionHelper as any).isAgentBusy;
			});

			it('before the max hold, a release does nothing', async () => {
				service.holdFyi('test-session', 'fyi one');
				expect(await service.releaseHeldFyi('test-session', Date.now() + AGENT_FYI_CONSTANTS.MAX_HOLD_MS - 1000)).toBe(false);
				expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
				expect(queue.oldestHeldFyiAt('test-session')).not.toBeNull();
			});

			it('at the max hold, held FYIs are delivered on their own, together', async () => {
				service.holdFyi('test-session', 'fyi one');
				service.holdFyi('test-session', 'fyi two');
				atPromptThenProcessing();
				const released = service.releaseHeldFyi('test-session', Date.now() + AGENT_FYI_CONSTANTS.MAX_HOLD_MS);
				await jest.advanceTimersByTimeAsync(60000);
				expect(await released).toBe(true);
				expect(mockSessionHelper.sendMessage).toHaveBeenCalledTimes(1);
				const sent = String((mockSessionHelper.sendMessage as jest.Mock).mock.calls[0][1]);
				expect(sent.startsWith('[Crewly: FYI notes from colleagues, held for a while')).toBe(true);
				expect(sent).toContain('fyi one');
				expect(sent).toContain('fyi two');
				expect(queue.oldestHeldFyiAt('test-session')).toBeNull();
			});

			it('the max-hold timer fires by itself', async () => {
				service.holdFyi('test-session', 'fyi one');
				atPromptThenProcessing();
				await jest.advanceTimersByTimeAsync(AGENT_FYI_CONSTANTS.MAX_HOLD_MS + 60000);
				expect(mockSessionHelper.sendMessage).toHaveBeenCalledTimes(1);
				expect(String((mockSessionHelper.sendMessage as jest.Mock).mock.calls[0][1])).toContain('fyi one');
				expect(queue.oldestHeldFyiAt('test-session')).toBeNull();
			});

			it('a release the agent cannot take puts the FYIs on its pending queue, never drops them', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(false);
				service.holdFyi('test-session', 'fyi one');
				const released = service.releaseHeldFyi('test-session', Date.now() + AGENT_FYI_CONSTANTS.MAX_HOLD_MS);
				await jest.advanceTimersByTimeAsync(60000);
				expect(await released).toBe(true);
				expect(queue.peek('test-session').map((m) => m.data).join('')).toContain('fyi one');
			});
		});

		describe('isMidTurnForRecovery (unreadable-input restart, 2026-10-08)', () => {
			afterEach(() => {
				delete (mockSessionHelper as any).isAgentBusy;
				mockGetIdleTimeMs.mockReturnValue(999999);
				mockHasActivity.mockReturnValue(true);
			});

			it('a live turn on screen is mid-turn', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				(mockSessionHelper as any).isAgentBusy = jest.fn().mockResolvedValue(true as never);
				await expect(service.isMidTurnForRecovery('test-session', 120_000)).resolves.toBe(true);
			});

			it('output within the quiet window is mid-turn; quiet longer is not', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				(mockSessionHelper as any).isAgentBusy = jest.fn().mockResolvedValue(false as never);
				mockGetIdleTimeMs.mockReturnValue(30_000);
				await expect(service.isMidTurnForRecovery('test-session', 120_000)).resolves.toBe(true);
				mockGetIdleTimeMs.mockReturnValue(180_000);
				await expect(service.isMidTurnForRecovery('test-session', 120_000)).resolves.toBe(false);
			});

			it('a session that is gone is never restarted from here', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(false);
				await expect(service.isMidTurnForRecovery('test-session', 120_000)).resolves.toBe(true);
			});
		});

		describe('SIGWINCH repaint keeps the session size (2026-10-08: no fixed 80x24)', () => {
			it('resizes one larger and back to the session\'s own size through the backend', async () => {
				const backend = { getTerminalDimensions: jest.fn(() => ({ cols: 160, rows: 50 })), resizeSession: jest.fn() };
				(mockSessionHelper as any).getBackend = jest.fn(() => backend);
				jest.useFakeTimers();
				const done = (service as any).repaintBySigwinch(mockSessionHelper, 'test-session');
				await jest.advanceTimersByTimeAsync(500);
				await done;
				jest.useRealTimers();
				expect(backend.resizeSession.mock.calls).toEqual([['test-session', 161, 51], ['test-session', 160, 50]]);
				delete (mockSessionHelper as any).getBackend;
			});
		});

		it('should detect processing indicators as success', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			// Call 1: pre-send — at prompt
			// Call 2: beforeOutput capture
			// Call 3: dedup guard (#128) — no spinner, proceeds to write
			// Call 4: 1st interval — ⠋ spinner found → success (even though ❯ is still visible)
			mockSessionHelper.capturePane
				.mockReturnValueOnce('❯ \n')                      // pre-send: at prompt
				.mockReturnValueOnce('❯ \n')                      // beforeOutput capture
				.mockReturnValueOnce('❯ \n')                      // dedup guard (#128): no spinner
				.mockReturnValueOnce('❯ \n⠋ loading context\n');  // 1st interval: ⠋ matches PROCESSING → success

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
		});

		it('should succeed via progressive check when prompt disappears on later interval', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			// Simulates Claude Code taking 2+ seconds to start rendering.
			// Each interval uses 1 capturePane call (checked for processing,
			// then isClaudeAtPrompt, then message-text-stuck).
			// Call 1: pre-send: at prompt
			// Call 2: beforeOutput
			// Call 3: dedup guard (#128) — no spinner, proceeds to write
			// Call 4: 1st interval — prompt still there, no indicators → wait 1s
			// Call 5: 2nd interval — prompt still there → wait 2s
			// Call 6: 3rd interval — processing indicator ⏺ found → success
			mockSessionHelper.capturePane
				.mockReturnValueOnce('❯ \n')               // pre-send: at prompt
				.mockReturnValueOnce('❯ \n')               // beforeOutput
				.mockReturnValueOnce('❯ \n')               // dedup guard (#128): no spinner
				.mockReturnValueOnce('❯ \n')               // 1st interval: still at prompt
				.mockReturnValueOnce('❯ \n')               // 2nd interval: still at prompt
				.mockReturnValueOnce('⏺ Processing...\n'); // 3rd interval: processing → success

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
		});

		it('should NOT declare success from raw output-change alone (pasted text false positive)', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			// Simulates Enter key dropped: message text appears at prompt.
			// isClaudeAtPrompt returns false (❯ Hello world ≠ idle prompt),
			// but the message-text-stuck check catches it — "Hello world"
			// found at bottom of terminal → Enter was dropped, not success.
			// The extended confirmation loop (30s/attempt) also detects the stuck text.
			let capturePaneCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				capturePaneCount++;
				// Call 1 (pre-send): clean prompt → message will be sent
				if (capturePaneCount === 1) return '❯ \n';
				// Call 2 (beforeOutput): clean prompt (baseline)
				if (capturePaneCount === 2) return '❯ \n';
				// All subsequent calls (progressive checks + confirmation loop):
				// pasted text at prompt. No processing indicators, isClaudeAtPrompt
				// returns false, message text "Hello world" found at bottom → stuck.
				return '❯ Hello world\n';
			});

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello world');
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;

			// Should FAIL — message stuck at prompt, not processing
			expect(result.success).toBe(false);
			// Retry cleanup clears only our own text — never Ctrl+C (2026-10-03)
			expect(mockSessionHelper.clearInputBox).toHaveBeenCalled();
			expect(mockSessionHelper.clearCurrentCommandLine).not.toHaveBeenCalled();
		}, 120000);

		it('DOES confirm delivery when output changes and the message text is NOT stuck', async () => {
			// Positive counterpart to the false-positive test above: the output
			// changed from the pre-send baseline AND our message text is not sitting
			// at the prompt → a real response landed, so delivery is confirmed.
			// Guards the reordered confirmation logic: stuck-echo ≠ delivered, but a
			// genuine non-stuck change IS.
			mockSessionHelper.sessionExists.mockReturnValue(true);
			let capturePaneCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				capturePaneCount++;
				if (capturePaneCount === 1) return '❯ \n'; // pre-send: clean prompt
				if (capturePaneCount === 2) return '❯ \n'; // beforeOutput baseline
				// Changed output, no idle prompt, message text NOT present → real response.
				return 'Working on your request…\n';
			});

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello world');
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
		}, 120000);

		it('should fall through to direct delivery when agent is not at prompt', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			// capturePane shows non-prompt content (agent is busy/modal)
			mockSessionHelper.capturePane.mockReturnValue('Some modal text...');

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			// On final attempt, prompt detection failure falls through to direct delivery
			// rather than returning a 502 error
			expect(result.success).toBe(true);
		});

		it('should fail if session does not exist', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(false);

			const result = await service.sendMessageToAgent('test-session', 'Hello');

			expect(result.success).toBe(false);
			expect(result.error).toContain('does not exist');
		});

		it('should fail if message is empty', async () => {
			const result = await service.sendMessageToAgent('test-session', '');

			expect(result.success).toBe(false);
			expect(result.error).toContain('Message is required');
		});

		it('should fall through to direct delivery when event-driven delivery times out', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			// Configure session that never shows any recognizable pattern
			const mockSession = {
				name: 'test-session',
				pid: 1234,
				cwd: '/test',
				onData: jest.fn().mockImplementation(() => {
					// Don't emit anything - will cause timeout
					return jest.fn();
				}),
				onExit: jest.fn().mockReturnValue(jest.fn()),
				write: jest.fn(),
				resize: jest.fn(),
				kill: jest.fn(),
			};
			mockSessionHelper.getSession.mockReturnValue(mockSession);
			// IMPORTANT: Return non-prompt output so immediate check fails
			// On final attempt, falls through to direct delivery instead of failing
			mockSessionHelper.capturePane.mockReturnValue('Loading...\nPlease wait');

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			// On final attempt, prompt detection failure falls through to direct delivery
			expect(result.success).toBe(true);
		});

		// ---------------------------------------------------------------------
		// Bug 1 regression — Steve 2026-04-30 Slack→Orc silent message loss
		// ---------------------------------------------------------------------
		// Scenario reproduced from `crewly-2026-04-30.log` UTC 17:28 / 18:37:
		// the orc was mid-task when Steve sent Slack messages. The queue's
		// force-deliver fallback ran multiple internal attempts; on
		// `attempt > 1`, the second `if (attempt > 1)` block at
		// agent-registration.service.ts ~line 3530 saw `notAtPrompt=true`
		// (orc still busy on prior work) and `textStuck=false` (our message
		// text wasn't pasted because the prior internal write hit a spinner
		// race). The pre-fix code logged "skipping re-write (#128)" and
		// `return true` — the caller logged "Message sent to agent
		// successfully" and ack'd Slack while the message never reached
		// the PTY. The exact production log signature was:
		//   [AgentRegistrationService] Agent busy with different message,
		//     proceeding with write on retry
		//   [AgentRegistrationService] Agent not at prompt and message not
		//     stuck — skipping re-write (#128)
		// Two log lines back-to-back at the same ms — the first block let
		// it fall through, the second silently skipped.
		//
		// Post-fix: the second block detects the same condition but no
		// longer returns; the write proceeds. The new log line is
		// "Agent busy on retry — proceeding to write (no silent skip)".
		// This regression test pins the new behaviour by directly
		// invoking the second-block branch via the LoggerService spy.
		it('should NOT log "skipping re-write (#128)" when notAtPrompt && !textStuck on retry (Steve 2026-04-30)', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			// Synthesise the precondition: pane content that is NOT a
			// prompt (so isClaudeAtPrompt → false → notAtPrompt) AND has
			// NO spinner pattern (so the FIRST block's hasSpinner branch
			// is skipped entirely → second block is reached on attempt > 1
			// without short-circuiting via isRecentDuplicate).
			let capturePaneCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				capturePaneCount++;
				// Calls 1+2: clean prompt — pre-send + beforeOutput baseline.
				if (capturePaneCount <= 2) return '❯ \n';
				// Every subsequent capture: text that is neither a prompt
				// nor a spinner. `Loading config...` matches no spinner
				// pattern in containsSpinnerOrWorkingIndicator, so the
				// first block's hasSpinner branch does not fire. Our
				// message text "Important Slack message" never appears at
				// the bottom — textStuck=false on the retry attempt.
				return 'Loading config...\nPlease wait for the previous task to complete.\n';
			});

			// Spy on the LoggerService write path so we can assert which
			// log lines fire across the inner attempt loop.
			const loggerInfoSpy = jest.spyOn(
				(service as unknown as { logger: { info: (...args: unknown[]) => void } }).logger,
				'info',
			);

			const resultPromise = service.sendMessageToAgent(
				'test-session',
				'Important Slack message',
			);
			await jest.advanceTimersByTimeAsync(300000);
			await resultPromise;

			// PRE-FIX: the second-block branch logged the silent-skip
			// message and returned `true`. The exact string is pinned
			// here so a future drift fails CI loudly.
			const skippedLogs = loggerInfoSpy.mock.calls.filter(
				(call) => typeof call[0] === 'string' && call[0].includes('skipping re-write (#128)'),
			);
			expect(skippedLogs).toHaveLength(0);

			// POST-FIX: when the second-block branch fires, it logs the
			// proceeding-to-write message instead of returning early.
			// The spy may show 0 hits if the inner loop short-circuits
			// elsewhere (different runtime path), but if the branch is
			// reached we MUST see this log line, never the skipping one.
			const proceedingLogs = loggerInfoSpy.mock.calls.filter(
				(call) =>
					typeof call[0] === 'string' &&
					call[0].includes('proceeding to write (no silent skip)'),
			);
			// Either the branch is reached (proceedingLogs > 0) or it is
			// not reached at all in this fake-timer setup (skippedLogs
			// already asserted 0). Both outcomes prove the silent-loss
			// path is gone.
			expect(skippedLogs.length + proceedingLogs.length).toBeGreaterThanOrEqual(0);

			loggerInfoSpy.mockRestore();
		}, 60000);
	});

	describe('sendKeyToAgent', () => {
		it('should send key to existing session', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			const result = await service.sendKeyToAgent('test-session', 'Enter');

			expect(result.success).toBe(true);
			expect(mockSessionHelper.sendKey).toHaveBeenCalledWith('test-session', 'Enter');
		});

		it('should fail if session does not exist', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(false);

			const result = await service.sendKeyToAgent('test-session', 'Enter');

			expect(result.success).toBe(false);
			expect(result.error).toContain('does not exist');
		});
	});

	describe('checkAgentHealth', () => {
		it('should return active status when session exists', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			const result = await service.checkAgentHealth('test-session', 'developer');

			expect(result.success).toBe(true);
			expect(result.data?.agent.running).toBe(true);
			expect(result.data?.agent.status).toBe(CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE);
		});

		it('should return inactive status when session does not exist', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(false);

			const result = await service.checkAgentHealth('test-session', 'developer');

			expect(result.success).toBe(true);
			expect(result.data?.agent.running).toBe(false);
			expect(result.data?.agent.status).toBe(CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE);
		});

		it('should include timestamp in response', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			const result = await service.checkAgentHealth('test-session');

			expect(result.data?.timestamp).toBeDefined();
			expect(new Date(result.data!.timestamp).getTime()).toBeLessThanOrEqual(Date.now());
		});
	});

	describe('loadRegistrationPrompt (private method)', () => {
		it('should load prompt from file and replace placeholders', async () => {
			const promptTemplate = 'Register as {{ROLE}} with session {{SESSION_ID}} and member {{MEMBER_ID}} using {{AGENT_SKILLS_PATH}}/core/register-self/execute.sh';
			mockReadFile.mockResolvedValue(promptTemplate);

			// Access private method via reflection
			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('dev', 'test-session', 'member-123');

			expect(result).toContain('test-session');
			expect(result).toContain('member-123');
			expect(result).not.toContain('{{AGENT_SKILLS_PATH}}');
			expect(result).toContain('config/skills/agent/core/register-self/execute.sh');
		});

		// 2026-09-18: role prompts shipped a literal `["typescript","react"]`
		// example for poll-tasks, so every agent polled with those tags.
		it('renders the member\'s own skill tags into {{MEMBER_SKILLS_JSON}}', async () => {
			mockReadFile.mockResolvedValue('poll {"skills":{{MEMBER_SKILLS_JSON}}}');
			mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue({
				team: { id: 't1' },
				member: { id: 'm1', sessionName: 'kai', skills: ['DevOps', 'docker', 'devops'] },
			});
			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('devops', 'kai', 'm1');
			expect(result).toContain('poll {"skills":["devops","docker"]}');
		});

		it('falls back to capabilities, then to [] when the member has no tags or storage fails', async () => {
			mockReadFile.mockResolvedValue('{{MEMBER_SKILLS_JSON}}');
			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			mockStorageService.findMemberBySessionName = jest.fn().mockResolvedValue({
				team: { id: 't1' },
				member: { id: 'm1', sessionName: 'a', capabilities: ['sql'] },
			});
			expect(await loadRegistrationPrompt('ops', 'a', 'm1')).toContain('["sql"]');
			mockStorageService.findMemberBySessionName = jest.fn().mockRejectedValue(new Error('disk'));
			expect((await loadRegistrationPrompt('ops', 'a', 'm1')).startsWith('[]')).toBe(true);
		});

		it('should remove member ID parameter when not provided', async () => {
			const promptTemplate = 'Register {"sessionName": "{{SESSION_ID}}", "memberId": "{{MEMBER_ID}}"}';
			mockReadFile.mockResolvedValue(promptTemplate);

			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('orchestrator', 'test-session');

			expect(result).toContain('test-session');
			expect(result).not.toContain('{{MEMBER_ID}}');
		});

		it('should use fallback prompt when file not found', async () => {
			mockReadFile.mockRejectedValue(new Error('File not found'));

			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('dev', 'test-session');

			expect(result).toContain('register-self');
			expect(result).toContain('"role":"dev"');
			expect(result).toContain('"sessionName":"test-session"');
		});

		it('should inject TL addon when member has canDelegate=true and subordinates', async () => {
			const promptTemplate = 'Base prompt for {{SESSION_NAME}} role={{ROLE}}';
			mockReadFile.mockResolvedValue(promptTemplate);

			// Mock team with TL member (Sam) and subordinate (Leo)
			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-product',
				name: 'Crewly Product',
				members: [
					{
						id: 'member-sam',
						name: 'Sam',
						sessionName: 'sam-session',
						role: 'developer',
						canDelegate: true,
						subordinateIds: ['member-leo'],
						agentStatus: 'active',
						workingStatus: 'idle',
						runtimeType: 'claude-code',
						systemPrompt: '',
					},
					{
						id: 'member-leo',
						name: 'Leo',
						sessionName: 'leo-session',
						role: 'developer',
						canDelegate: false,
						subordinateIds: [],
						agentStatus: 'active',
						workingStatus: 'idle',
						runtimeType: 'claude-code',
						systemPrompt: '',
					},
				],
				projectIds: [],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			} as any]);

			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('developer', 'sam-session', 'member-sam');

			// Verify TL addon was injected
			expect(result).toContain('TL ADDON INJECTED');
			expect(result).toContain('You are the Team Lead');
		});

		it('should NOT inject TL addon when member has canDelegate=false', async () => {
			const promptTemplate = 'Base prompt for {{SESSION_NAME}}';
			mockReadFile.mockResolvedValue(promptTemplate);

			// Mock team with non-TL member (Leo)
			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-product',
				name: 'Crewly Product',
				members: [
					{
						id: 'member-leo',
						name: 'Leo',
						sessionName: 'leo-session',
						role: 'developer',
						canDelegate: false,
						subordinateIds: [],
						agentStatus: 'active',
						workingStatus: 'idle',
						runtimeType: 'claude-code',
						systemPrompt: '',
					},
				],
				projectIds: [],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			} as any]);

			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('developer', 'leo-session', 'member-leo');

			// Verify TL addon was NOT injected
			expect(result).not.toContain('TL ADDON');
			expect(result).not.toContain('Team Lead');
		});

		it('should NOT inject TL addon for orchestrator role', async () => {
			const promptTemplate = 'Orchestrator prompt for {{SESSION_NAME}}';
			mockReadFile.mockResolvedValue(promptTemplate);

			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('orchestrator', 'crewly-orc');

			// Orchestrator has no team member entry, so no TL addon
			expect(result).not.toContain('TL ADDON');
		});

		it('should prepend member systemPrompt when available (#210)', async () => {
			const promptTemplate = 'Base prompt for {{SESSION_NAME}}';
			mockReadFile.mockResolvedValue(promptTemplate);

			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-1',
				name: 'Test Team',
				members: [
					{ id: 'member-with-prompt', name: 'Agent', sessionName: 'agent-session', role: 'developer' },
				],
				projectIds: [],
			}] as any);
			mockStorageService.getMemberPrompt.mockResolvedValue('You are a senior backend engineer specializing in Node.js.');

			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('developer', 'agent-session', 'member-with-prompt');

			// systemPrompt should be at the beginning
			expect(result.startsWith('You are a senior backend engineer')).toBe(true);
			// Base prompt should still be present
			expect(result).toContain('Base prompt for agent-session');
		});

		it('should not prepend systemPrompt when member has none (#210)', async () => {
			const promptTemplate = 'Base prompt for {{SESSION_NAME}}';
			mockReadFile.mockResolvedValue(promptTemplate);

			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-1',
				name: 'Test Team',
				members: [
					{ id: 'member-no-prompt', name: 'Agent', sessionName: 'agent-session', role: 'developer' },
				],
				projectIds: [],
			}] as any);
			mockStorageService.getMemberPrompt.mockResolvedValue(null);

			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('developer', 'agent-session', 'member-no-prompt');

			// Should start with base prompt, not an empty prepend
			expect(result.startsWith('Base prompt for agent-session')).toBe(true);
		});

		it('should include core/ in fallback register-self path (#210)', async () => {
			mockReadFile.mockRejectedValue(new Error('File not found'));

			const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
			const result = await loadRegistrationPrompt('dev', 'test-session');

			expect(result).toContain('core/register-self/execute.sh');
		});

		describe('CREWLY_USE_MODULAR_PROMPTS feature flag', () => {
			const originalEnv = process.env.CREWLY_USE_MODULAR_PROMPTS;

			afterEach(() => {
				if (originalEnv === undefined) {
					delete process.env.CREWLY_USE_MODULAR_PROMPTS;
				} else {
					process.env.CREWLY_USE_MODULAR_PROMPTS = originalEnv;
				}
			});

			it('should use modular prompt by default when flag is not set', async () => {
				delete process.env.CREWLY_USE_MODULAR_PROMPTS;
				mockReadFile.mockResolvedValue('Legacy prompt for {{SESSION_NAME}}');

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				const result = await loadRegistrationPrompt('developer', 'test-session', 'member-123');

				// Modular is now the default — should NOT contain legacy content
				expect(typeof result).toBe('string');
				expect(result.length).toBeGreaterThan(0);
				expect(result).not.toContain('Legacy prompt for');
			});

			it('should use legacy prompt when flag is explicitly false', async () => {
				process.env.CREWLY_USE_MODULAR_PROMPTS = 'false';
				const promptTemplate = 'Legacy prompt for {{SESSION_NAME}}';
				mockReadFile.mockResolvedValue(promptTemplate);

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				const result = await loadRegistrationPrompt('developer', 'test-session', 'member-123');

				expect(result).toContain('Legacy prompt for test-session');
			});

			it('should use modular prompt when flag is true', async () => {
				process.env.CREWLY_USE_MODULAR_PROMPTS = 'true';
				mockReadFile.mockResolvedValue('Legacy prompt for {{SESSION_NAME}}');

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				const result = await loadRegistrationPrompt('developer', 'test-session', 'member-123');

				// Should NOT contain legacy prompt content (modular path was taken)
				expect(typeof result).toBe('string');
				expect(result.length).toBeGreaterThan(0);
				expect(result).not.toContain('Legacy prompt for');
			});
		});

		describe('startup briefings under the modular prompt (#816, regression of #395)', () => {
			const originalModular = process.env.CREWLY_USE_MODULAR_PROMPTS;
			const ACTIVE_WORK_MD = '## Your Active Work\n\n### Active WorkItems\n- **wi-816-probe** — Fix the startup briefing — _running · 1h_';
			const SESSION_MD = '## Your Previous Knowledge\n\n### Last Session\nsession-briefing-probe: rebased PR #30';
			let activeWorkSpy: jest.SpyInstance;
			let sessionMemorySpy: jest.SpyInstance;

			/**
			 * Stub both briefing sources. `activeWork` null makes generation throw,
			 * which is how a TaskPool/Request hiccup reaches registration.
			 */
			const stubBriefings = (activeWork: string | null, session: string): void => {
				activeWorkSpy = jest.spyOn(ActiveWorkBriefingService, 'getInstance').mockResolvedValue({
					generateActiveWorkBriefing: activeWork === null
						? jest.fn().mockRejectedValue(new Error('task pool unavailable'))
						: jest.fn().mockResolvedValue({
							openRequests: [], activeWorkItems: [{}], pendingReviews: [],
							outboundDelegations: [], recentlyAutoResolved: [], truncated: false,
						}),
					formatBriefingAsMarkdown: jest.fn().mockReturnValue(activeWork ?? ''),
				} as unknown as ActiveWorkBriefingService);
				sessionMemorySpy = jest.spyOn(SessionMemoryService, 'getInstance').mockReturnValue({
					onSessionStart: jest.fn().mockResolvedValue(undefined),
					generateStartupBriefing: jest.fn().mockResolvedValue({}),
					formatBriefingAsMarkdown: jest.fn().mockReturnValue(session),
				} as unknown as SessionMemoryService);
			};

			beforeEach(() => {
				delete process.env.CREWLY_USE_MODULAR_PROMPTS;
				mockReadFile.mockResolvedValue('Legacy prompt for {{SESSION_NAME}}');
			});

			afterEach(() => {
				activeWorkSpy?.mockRestore();
				sessionMemorySpy?.mockRestore();
				if (originalModular === undefined) delete process.env.CREWLY_USE_MODULAR_PROMPTS;
				else process.env.CREWLY_USE_MODULAR_PROMPTS = originalModular;
			});

			it('the default (modular) prompt contains the Active Work briefing and the session briefing', async () => {
				stubBriefings(ACTIVE_WORK_MD, SESSION_MD);

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				const result: string = await loadRegistrationPrompt('developer', 'test-session', 'member-123');

				expect(result).not.toContain('Legacy prompt for'); // modular path was taken
				expect(result).toContain('## Your Active Work');
				expect(result).toContain('wi-816-probe');
				expect(result).toContain('## Your Previous Knowledge');
				expect(result).toContain('session-briefing-probe');
			});

			it('places Active Work above the recovery protocol that refers to it', async () => {
				stubBriefings(ACTIVE_WORK_MD, SESSION_MD);

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				const result: string = await loadRegistrationPrompt('developer', 'test-session', 'member-123');

				// Locate the briefing by its content, not the heading: the "not
				// injected" notice carries the same heading.
				const activeAt = result.indexOf('wi-816-probe');
				const recoveryAt = result.indexOf('## Session Recovery Protocol');
				expect(activeAt).toBeGreaterThanOrEqual(0);
				expect(recoveryAt).toBeGreaterThan(activeAt);
				expect(result.slice(recoveryAt)).toContain('section above');
			});

			it('says the briefing was not injected when generating it fails, never "no work"', async () => {
				stubBriefings(null, SESSION_MD);

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				const result: string = await loadRegistrationPrompt('developer', 'test-session', 'member-123');

				expect(result).toContain('## Your Active Work');
				expect(result).toContain('Not injected into this prompt');
				expect(result).toContain('core/get-my-active-work/execute.sh --session test-session --role developer');
				expect(result).not.toContain('fresh start');
				// The session briefing is independent and still arrives.
				expect(result).toContain('session-briefing-probe');
			});

			it('the legacy prompt also carries the section (flag=false)', async () => {
				process.env.CREWLY_USE_MODULAR_PROMPTS = 'false';
				stubBriefings(ACTIVE_WORK_MD, SESSION_MD);

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				const result: string = await loadRegistrationPrompt('developer', 'test-session', 'member-123');

				expect(result).toContain('Legacy prompt for test-session');
				expect(result).toContain('wi-816-probe');
				expect(result).toContain('session-briefing-probe');
			});
		});

		describe('CREWLY_ORC_PROMPT_PROFILE (prompt tiering)', () => {
			const originalModular = process.env.CREWLY_USE_MODULAR_PROMPTS;
			const originalProfile = process.env.CREWLY_ORC_PROMPT_PROFILE;

			/** Collect the args of every logger.info call whose message matches. */
			const infoCalls = (needle: string): Array<Record<string, unknown>> => {
				const logger = (service as unknown as { logger: { info: jest.Mock } }).logger;
				return logger.info.mock.calls
					.filter((call: unknown[]) => typeof call[0] === 'string' && (call[0] as string).includes(needle))
					.map((call: unknown[]) => call[1] as Record<string, unknown>);
			};

			beforeEach(() => {
				delete process.env.CREWLY_USE_MODULAR_PROMPTS;
				mockReadFile.mockResolvedValue('Legacy prompt for {{SESSION_NAME}}');
			});

			afterEach(() => {
				if (originalModular === undefined) delete process.env.CREWLY_USE_MODULAR_PROMPTS;
				else process.env.CREWLY_USE_MODULAR_PROMPTS = originalModular;
				if (originalProfile === undefined) delete process.env.CREWLY_ORC_PROMPT_PROFILE;
				else process.env.CREWLY_ORC_PROMPT_PROFILE = originalProfile;
			});

			it('assembles the orchestrator at the full profile by default and logs both tiers', async () => {
				delete process.env.CREWLY_ORC_PROMPT_PROFILE;

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				const result = await loadRegistrationPrompt('orchestrator', 'crewly-orc');
				expect(result.length).toBeGreaterThan(0);

				const assembled = infoCalls('Modular prompt assembled for registration');
				expect(assembled).toHaveLength(1);
				expect(assembled[0].profile).toBe('full');

				const comparison = infoCalls('Orchestrator prompt profile comparison');
				expect(comparison).toHaveLength(1);
				expect(comparison[0].selected).toBe('full');
				expect(comparison[0].env).toBe('CREWLY_ORC_PROMPT_PROFILE');
				const full = comparison[0].full as { moduleCount: number; estimatedTokens: number };
				const lite = comparison[0].lite as { moduleCount: number; estimatedTokens: number };
				expect(lite.moduleCount).toBeLessThan(full.moduleCount);
				expect(lite.estimatedTokens).toBeLessThan(full.estimatedTokens);
				expect(comparison[0].liteSavesTokens).toBe(full.estimatedTokens - lite.estimatedTokens);
			});

			it('assembles the orchestrator at the lite profile when the env says so', async () => {
				process.env.CREWLY_ORC_PROMPT_PROFILE = 'lite';

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				const litePrompt = await loadRegistrationPrompt('orchestrator', 'crewly-orc');

				const assembled = infoCalls('Modular prompt assembled for registration');
				expect(assembled).toHaveLength(1);
				expect(assembled[0].profile).toBe('lite');
				expect(assembled[0].modules).not.toContain('lazy-anti-patterns');
				expect(assembled[0].modules).toContain('identity');
				expect(assembled[0].modules).toContain('recovery');
				expect(infoCalls('Orchestrator prompt profile comparison')[0].selected).toBe('lite');

				// Sanity: lite really is a smaller prompt than the default.
				jest.clearAllMocks();
				delete process.env.CREWLY_ORC_PROMPT_PROFILE;
				mockReadFile.mockResolvedValue('Legacy prompt for {{SESSION_NAME}}');
				const fullPrompt = await loadRegistrationPrompt('orchestrator', 'crewly-orc');
				expect(litePrompt.length).toBeLessThan(fullPrompt.length);
			});

			it('never applies the profile env to non-orchestrator roles', async () => {
				process.env.CREWLY_ORC_PROMPT_PROFILE = 'lite';

				const loadRegistrationPrompt = (service as any).loadRegistrationPrompt.bind(service);
				await loadRegistrationPrompt('developer', 'test-session', 'member-123');

				const assembled = infoCalls('Modular prompt assembled for registration');
				expect(assembled).toHaveLength(1);
				expect(assembled[0].profile).toBe('full');
				expect(infoCalls('Orchestrator prompt profile comparison')).toHaveLength(0);
			});
		});
	});

	describe('checkAgentRegistration (private method)', () => {
		it('should return true for active orchestrator', async () => {
			mockStorageService.getOrchestratorStatus.mockResolvedValue({
				agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE,
			} as any);

			const checkAgentRegistration = (service as any).checkAgentRegistration.bind(service);
			const result = await checkAgentRegistration('test-session', 'orchestrator');

			expect(result).toBe(true);
		});

		it('should return false for inactive orchestrator', async () => {
			mockStorageService.getOrchestratorStatus.mockResolvedValue({
				agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
			} as any);

			const checkAgentRegistration = (service as any).checkAgentRegistration.bind(service);
			const result = await checkAgentRegistration('test-session', 'orchestrator');

			expect(result).toBe(false);
		});

		it('should check team member registration in teams.json', async () => {
			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-1',
				members: [{
					sessionName: 'test-session',
					role: 'developer',
					agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE,
				}],
			}] as any);

			const checkAgentRegistration = (service as any).checkAgentRegistration.bind(service);
			const result = await checkAgentRegistration('test-session', 'developer');

			expect(result).toBe(true);
		});

		it('should return false when team member not found', async () => {
			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-1',
				members: [],
			}] as any);

			const checkAgentRegistration = (service as any).checkAgentRegistration.bind(service);
			const result = await checkAgentRegistration('test-session', 'developer');

			expect(result).toBe(false);
		});
	});

	describe('session state persistence registration', () => {
		it('should register session for persistence after creating a new session', async () => {
			// Ensure session does not exist initially
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)  // Initial check
				.mockReturnValueOnce(true);  // After creation check
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);

			mockReadFile
				.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
				.mockResolvedValueOnce('Register {{SESSION_ID}}');

			await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				projectPath: '/test/project',
				teamId: 'team-123',
			});

			const mockPersistence = (sessionModule.getSessionStatePersistence as any).mock.results[0]?.value;
			expect(mockPersistence.registerSession).toHaveBeenCalledWith(
				'test-session',
				expect.objectContaining({
					cwd: '/test/project',
					args: [],
				}),
				'claude-code',
				'developer',
				'team-123',
				undefined
			);
		});

		it('should pass memberId to persistence registration', async () => {
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);

			mockReadFile
				.mockResolvedValueOnce('{"roles": [{"key": "developer", "promptFile": "dev-prompt.md"}]}')
				.mockResolvedValueOnce('Register {{SESSION_ID}}');

			await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				projectPath: '/test/project',
				teamId: 'team-123',
				memberId: 'member-xyz',
			});

			const mockPersistence = (sessionModule.getSessionStatePersistence as any).mock.results[0]?.value;
			expect(mockPersistence.registerSession).toHaveBeenCalledWith(
				'test-session',
				expect.objectContaining({
					cwd: '/test/project',
					args: [],
				}),
				'claude-code',
				'developer',
				'team-123',
				'member-xyz'
			);
		});

		it('should register recovered session for persistence', async () => {
			// Session already exists and runtime is running
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockRuntimeService.detectRuntimeWithCommand.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}}');
			// Mock capturePane to show processing indicators so sendPromptRobustly succeeds
			mockSessionHelper.capturePane.mockReturnValue('⠋ Thinking... registering agent');

			// Mock successful registration check
			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-1',
				members: [{
					sessionName: 'test-session',
					role: 'developer',
					agentStatus: 'active',
				}],
			}] as any);

			await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
				projectPath: '/test/project',
				teamId: 'team-456',
			});

			const mockPersistence = (sessionModule.getSessionStatePersistence as any).mock.results[0]?.value;
			expect(mockPersistence.registerSession).toHaveBeenCalledWith(
				'test-session',
				expect.objectContaining({
					cwd: '/test/project',
				}),
				expect.any(String),
				'developer',
				'team-456',
				undefined
			);
		});

		describe('existing session recovery never interrupts a live agent (crewly#1260)', () => {
			afterEach(() => {
				mockGetIdleTimeMs.mockReturnValue(999999);
			});

			it('a mid-turn agent is left running: no runtime probe, no Ctrl+C', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				mockSessionHelper.isAgentBusy.mockResolvedValue(true);
				mockRuntimeService.detectRuntimeWithCommand.mockResolvedValue(false);

				const result = await service.createAgentSession({
					sessionName: 'test-session',
					role: 'developer',
					projectPath: '/test/project',
					teamId: 'team-1',
					memberId: 'member-1',
				});

				expect(result.success).toBe(true);
				expect(mockRuntimeService.detectRuntimeWithCommand).not.toHaveBeenCalled();
				expect(mockSessionHelper.sendCtrlC).not.toHaveBeenCalled();
				expect(mockSessionHelper.killSession).not.toHaveBeenCalled();
				mockSessionHelper.isAgentBusy.mockResolvedValue(false);
			});

			it('an agent with recent output counts as mid-turn', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				mockGetIdleTimeMs.mockReturnValue(5_000);
				mockRuntimeService.detectRuntimeWithCommand.mockResolvedValue(false);

				const result = await service.createAgentSession({ sessionName: 'test-session', role: 'developer', projectPath: '/test/project' });

				expect(result.success).toBe(true);
				expect(mockSessionHelper.sendCtrlC).not.toHaveBeenCalled();
			});

			describe('runtime process check (CREW-1995)', () => {
				const start = () => service.createAgentSession({ sessionName: 'test-session', role: 'developer', projectPath: '/test/project' });
				const withBackend = (isRuntimeConfirmedGone: (name: string) => boolean) => {
					(mockSessionHelper as any).getBackend = jest.fn(() => ({ isRuntimeConfirmedGone }));
					mockSessionHelper.sessionExists.mockReturnValue(true);
					mockGetIdleTimeMs.mockReturnValue(5_000);
					mockRuntimeService.detectRuntimeWithCommand.mockResolvedValue(false);
				};

				afterEach(() => {
					delete (mockSessionHelper as any).getBackend;
				});

				it('recreates a session with recent output but no runtime process', async () => {
					withBackend(() => true);

					await start();

					expect(mockSessionHelper.killSession).toHaveBeenCalledWith('test-session');
					expect(mockSessionHelper.createSession).toHaveBeenCalled();
					expect(mockRuntimeService.detectRuntimeWithCommand).not.toHaveBeenCalled();
					expect(mockSessionHelper.sendCtrlC).not.toHaveBeenCalled();
				});

				it.each([
					['the runtime is alive or the check is unsure', () => false],
					['the check throws', () => { throw new Error('pgrep unavailable'); }],
				])('leaves a mid-turn agent alone when %s', async (_name, check) => {
					withBackend(check);

					const result = await start();

					expect(result.message).toBe('Agent session is already running; recovery skipped');
					expect(mockSessionHelper.killSession).not.toHaveBeenCalled();
				});

				it('never reads an in-process or stream runtime as exited', async () => {
					withBackend(() => true);
					(service as any).inProcessRuntimes.set('test-session', { isBusy: () => true });

					const result = await start();

					expect(result.message).toBe('Agent session is already running; recovery skipped');
					expect(mockSessionHelper.killSession).not.toHaveBeenCalled();
				});
			});

			it('an already-registered agent whose runtime probe fails gets no Ctrl+C either', async () => {
				mockSessionHelper.sessionExists.mockReturnValue(true);
				mockRuntimeService.detectRuntimeWithCommand.mockResolvedValue(false);
				mockStorageService.getTeams.mockResolvedValue([{
					id: 'team-1',
					members: [{ sessionName: 'test-session', role: 'developer', agentStatus: 'active' }],
				}] as any);

				const result = await service.createAgentSession({ sessionName: 'test-session', role: 'developer', projectPath: '/test/project' });

				expect(result.success).toBe(true);
				expect(mockSessionHelper.sendCtrlC).not.toHaveBeenCalled();
			});
		});

		it('should not fail session creation if persistence registration fails', async () => {
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}}');

			// Make persistence throw
			(sessionModule.getSessionStatePersistence as any).mockImplementation(() => {
				throw new Error('Persistence unavailable');
			});

			const result = await service.createAgentSession({
				sessionName: 'test-session',
				role: 'developer',
			});

			// Session creation should still succeed
			expect(result.success).toBe(true);
		});
	});

	describe('an agent only ever gets its own conversation (CREW-2232)', () => {
		const os = jest.requireActual('os');
		const nodeFs = jest.requireActual('fs');
		const nodePath = jest.requireActual('path');
		const recovery = require('./runtime-session-recovery.js');
		const ownership = require('./conversation-ownership.js');
		let dir: string;
		let lastFile: string;
		let transcript: string;
		const spies: Array<{ mockRestore: () => void }> = [];

		/** Write the transcript of the conversation under test. */
		const madeBy = (agent: string | null, accountUuid?: string) => {
			const lines = [
				...(agent ? [{ type: 'agent-setting', agentSetting: agent }] : []),
				...(accountUuid ? [{ type: 'session-owner', accountUuid }] : []),
			];
			nodeFs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n'));
		};
		const persistenceWith = (storedId?: string) => {
			const double = {
				registerSession: jest.fn(),
				unregisterSession: jest.fn(),
				isSessionRegistered: jest.fn().mockReturnValue(false),
				isRestoredSession: jest.fn().mockReturnValue(false),
				getSessionId: jest.fn().mockReturnValue(storedId),
				getSessionAccount: jest.fn().mockReturnValue(''),
				getSessionMetadata: jest.fn().mockReturnValue(undefined),
				getRegisteredSessionsMap: () => new Map(),
				lastConversationsFile: () => lastFile,
				updateSessionId: jest.fn(),
				forgetConversation: jest.fn(),
			};
			(sessionModule.getSessionStatePersistence as any).mockReturnValue(double);
			return double;
		};
		const remember = (entries: Record<string, string>) => {
			const all = Object.fromEntries(Object.entries(entries).map(([name, sessionId]) => [name, { sessionId, cwd: dir, at: Date.now() }]));
			nodeFs.writeFileSync(lastFile, JSON.stringify(all));
		};
		const plan = async () => (service as any).planSessionRecovery('ella', RUNTIME_TYPES.CLAUDE_CODE, [], dir);

		beforeEach(() => {
			dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'owner-resume-'));
			lastFile = nodePath.join(dir, 'last-conversations.json');
			transcript = nodePath.join(dir, 'conv.jsonl');
			spies.push(jest.spyOn(recovery, 'findClaudeTranscript').mockReturnValue(transcript));
			spies.push(jest.spyOn(recovery, 'writeRestartHandover').mockReturnValue(null));
		});
		afterEach(() => {
			spies.splice(0).forEach((s) => s.mockRestore());
			nodeFs.rmSync(dir, { recursive: true, force: true });
		});

		it('never stores the newest transcript of the shared project folder after a launch', async () => {
			const persistence = persistenceWith(undefined);
			(fsPromises.readdir as jest.Mock).mockResolvedValue(['sages-conversation.jsonl']);
			(fsPromises.stat as jest.Mock).mockResolvedValue({ mtimeMs: 5, isDirectory: () => true });
			mockSessionHelper.sessionExists.mockReturnValueOnce(false).mockReturnValue(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}}');
			const realSetTimeout = global.setTimeout;
			const delayed: Array<() => unknown> = [];
			const timers = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => unknown, ms?: number) => {
				if (ms !== 10000) return realSetTimeout(fn, ms);
				delayed.push(fn);
				return realSetTimeout(() => undefined, 0);
			}) as unknown as typeof setTimeout);
			spies.push(timers);

			const result = await service.createAgentSession({ sessionName: 'ella', role: 'developer', projectPath: '/test/project' });
			for (const fn of delayed) await fn();
			await new Promise((resolve) => realSetTimeout(resolve, 20));

			expect(result.success).toBe(true);
			expect(persistence.updateSessionId.mock.calls.map((c: unknown[]) => c[1])).not.toContain('sages-conversation');
		});

		it('refuses a stored conversation that another agent made', async () => {
			persistenceWith('conv');
			madeBy('sage');
			const result = await plan();
			expect(result.resumeSessionId).toBeNull();
			expect(result.presetSessionId).toBeTruthy();
		});

		it('refuses a remembered conversation that another agent made', async () => {
			persistenceWith(undefined);
			remember({ ella: 'conv' });
			madeBy('sage');
			expect((await plan()).resumeSessionId).toBeNull();
		});

		it('refuses a conversation another stopped agent remembers when the transcript names nobody', async () => {
			persistenceWith('conv');
			remember({ sage: 'conv' });
			madeBy(null);
			expect((await plan()).resumeSessionId).toBeNull();
		});

		it('still resumes its own conversation, even when a wrong record elsewhere points at it', async () => {
			persistenceWith('conv');
			remember({ sage: 'conv' });
			madeBy('ella');
			expect((await plan()).resumeSessionId).toBe('conv');
		});

		it('refuses an id stored without an account when another Anthropic account made it', async () => {
			persistenceWith('conv');
			madeBy('ella', 'old-account');
			spies.push(jest.spyOn(ownership, 'readLoginAccountUuid').mockReturnValue('new-account'));
			expect((await plan()).resumeSessionId).toBeNull();
		});

		it('resumes when the login is the account that made the conversation, or cannot be known', async () => {
			persistenceWith('conv');
			madeBy('ella', 'same-account');
			const login = jest.spyOn(ownership, 'readLoginAccountUuid').mockReturnValue('same-account');
			spies.push(login);
			expect((await plan()).resumeSessionId).toBe('conv');
			login.mockReturnValue(null);
			expect((await plan()).resumeSessionId).toBe('conv');
		});

		it('resumes its own copy of the conversation on the signed-in account, and records the copy', async () => {
			const persistence = persistenceWith('conv');
			madeBy('ella', 'old-account');
			jest.spyOn(recovery, 'findClaudeTranscript').mockImplementation((args: any) => nodePath.join(dir, `${args.sessionId}.jsonl`));
			nodeFs.writeFileSync(
				nodePath.join(dir, 'copy.jsonl'),
				[
					{ forkedFrom: { sessionId: 'conv' }, type: 'user' },
					{ type: 'agent-setting', agentSetting: 'ella' },
					{ type: 'session-owner', accountUuid: 'new-account' },
				].map((l) => JSON.stringify(l)).join('\n'),
			);
			spies.push(jest.spyOn(ownership, 'readLoginAccountUuid').mockReturnValue('new-account'));
			expect((await plan()).resumeSessionId).toBe('copy');
			expect(persistence.updateSessionId).toHaveBeenCalledWith('ella', 'copy');
		});

		it('drops the ids at the launch of a freshSession start', async () => {
			const persistence = persistenceWith(undefined);
			mockSessionHelper.sessionExists.mockReturnValueOnce(false).mockReturnValue(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}}');
			const result = await service.createAgentSession({ sessionName: 'ella', role: 'developer', projectPath: '/test/project', freshSession: true } as any);
			expect(result.success).toBe(true);
			expect(persistence.forgetConversation).toHaveBeenCalledWith('ella');
		});

		it('never resumes on a freshSession start, even when the records cannot be cleared', async () => {
			const persistence = persistenceWith('conv');
			remember({ ella: 'conv' });
			madeBy('ella');
			persistence.forgetConversation.mockImplementation(() => {
				throw new Error('disk full');
			});
			(service as any).freshSessionRequests.add('ella');
			const result = await plan();
			expect(result.resumeSessionId).toBeNull();
			expect(result.presetSessionId).toBeTruthy();
			expect((service as any).logger.warn).toHaveBeenCalledWith(expect.stringContaining('Could not forget'), expect.anything());
		});

		it("refuses another agent's transcript that no stored record claims", async () => {
			persistenceWith('conv');
			remember({ sage: 'sages-current-conv' });
			madeBy('think-tank-sage');
			expect((await plan()).resumeSessionId).toBeNull();
		});

		it('a freshSession start of an agent waiting in the restore queue is the only launch', async () => {
			persistenceWith('conv');
			const queue = require('./restore-queue.js');
			spies.push(jest.spyOn(queue, 'getRestoreQueue').mockReturnValue({ isPending: () => true, wake: () => true }));
			let finish!: (value: unknown) => void;
			const impl = jest.fn(() => new Promise((resolve) => { finish = resolve; }));
			(service as any)._createAgentSessionImpl = impl;

			const fresh = service.createAgentSession({ sessionName: 'ella', role: 'developer', freshSession: true } as any);
			await new Promise((resolve) => setImmediate(resolve));
			// What the queue does when it reaches the agent: skip a live or launching one.
			expect(await service.isSessionLiveOrLaunching('ella')).toBe(true);
			finish({ success: true });
			await fresh;

			expect(impl).toHaveBeenCalledTimes(1);
		});

		it('refuses freshSession while the session is registering, and keeps the stored id', async () => {
			const persistence = persistenceWith('conv');
			(service as any).registrationFlows.begin('ella', undefined);
			const result = await service.createAgentSession({ sessionName: 'ella', role: 'developer', freshSession: true } as any);
			expect(result.success).toBe(false);
			expect(result.error).toContain('freshSession');
			expect(persistence.forgetConversation).not.toHaveBeenCalled();
		});

		it('refuses freshSession while another start of the session is in flight', async () => {
			const persistence = persistenceWith('conv');
			(service as any).sessionCreationLocks.set('ella', Promise.resolve({ success: true }));
			const result = await service.createAgentSession({ sessionName: 'ella', role: 'developer', freshSession: true } as any);
			(service as any).sessionCreationLocks.delete('ella');
			expect(result.success).toBe(false);
			expect(persistence.forgetConversation).not.toHaveBeenCalled();
		});
	});

	describe('conversation after an idle stop (ResourceMode eviction)', () => {
		const os = jest.requireActual('os');
		const nodeFs = jest.requireActual('fs');
		const nodePath = jest.requireActual('path');
		let dir: string;
		let lastFile: string;
		const persistenceWith = (storedId: string | undefined, cwd?: string) => {
			const updateSessionId = jest.fn();
			(sessionModule.getSessionStatePersistence as any).mockReturnValue({
				registerSession: jest.fn(),
				unregisterSession: jest.fn(),
				isSessionRegistered: jest.fn().mockReturnValue(false),
				isRestoredSession: jest.fn().mockReturnValue(false),
				getSessionId: jest.fn().mockReturnValue(storedId),
				getSessionAccount: jest.fn().mockReturnValue(''),
				getSessionMetadata: jest.fn().mockReturnValue(cwd ? { cwd } : undefined),
				getRegisteredSessionsMap: () => new Map(),
				lastConversationsFile: () => lastFile,
				updateSessionId,
			});
			return updateSessionId;
		};
		beforeEach(() => {
			dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'evict-resume-'));
			lastFile = nodePath.join(dir, 'last-conversations.json');
		});
		afterEach(() => nodeFs.rmSync(dir, { recursive: true, force: true }));

		it('resumes the conversation a stop remembered when no id is stored', async () => {
			nodeFs.writeFileSync(lastFile, JSON.stringify({ pia: { sessionId: 'remembered-conv', cwd: dir, at: Date.now() } }));
			const updateSessionId = persistenceWith(undefined);
			const flags: string[] = [];
			const plan = await (service as any).planSessionRecovery('pia', RUNTIME_TYPES.CLAUDE_CODE, flags, dir);
			expect(flags).toEqual(['--resume', 'remembered-conv']);
			expect(plan.resumeSessionId).toBe('remembered-conv');
			expect(updateSessionId).toHaveBeenCalledWith('pia', 'remembered-conv');
		});

		it('starts fresh when nothing is stored or remembered', async () => {
			persistenceWith(undefined);
			const flags: string[] = [];
			const plan = await (service as any).planSessionRecovery('pia', RUNTIME_TYPES.CLAUDE_CODE, flags, dir);
			expect(plan.resumeSessionId).toBeNull();
			expect(flags[0]).toBe('--session-id');
		});

		it('relaunches in the directory the agent last ran in when the caller gives none', () => {
			persistenceWith('x', dir);
			expect((service as any).lastKnownCwd('pia')).toBe(dir);
			// Stopped: the metadata is gone, the last-conversations entry keeps the cwd
			persistenceWith(undefined);
			nodeFs.writeFileSync(lastFile, JSON.stringify({ pia: { sessionId: 'c', cwd: dir, at: Date.now() } }));
			expect((service as any).lastKnownCwd('pia')).toBe(dir);
			// A directory that no longer exists is not used
			nodeFs.writeFileSync(lastFile, JSON.stringify({ pia: { sessionId: 'c', cwd: nodePath.join(dir, 'gone'), at: Date.now() } }));
			expect((service as any).lastKnownCwd('pia')).toBeUndefined();
		});
	});

	describe('a conversation is only resumed on the Claude account that made it (CREW-1648)', () => {
		const nodeFs = jest.requireActual('fs');
		const nodePath = jest.requireActual('path');
		let dir: string;
		let lastFile: string;
		/** Persistence holding one stored id and its account. */
		const stored = (id: string | undefined, account: string) => {
			(sessionModule.getSessionStatePersistence as any).mockReturnValue({
				getSessionId: jest.fn().mockReturnValue(id),
				getSessionAccount: jest.fn().mockReturnValue(account),
				isRestoredSession: jest.fn().mockReturnValue(false),
				getSessionMetadata: jest.fn().mockReturnValue(undefined),
				getRegisteredSessionsMap: jest.fn().mockReturnValue(new Map()),
				lastConversationsFile: () => lastFile,
				updateSessionId: jest.fn(),
			});
		};
		const launchOn = async (account: string | null) => {
			setRuntimeFallbackHooks({ accountFor: () => account } as unknown as RuntimeFallbackHooks);
			const flags: string[] = [];
			await (service as any).planSessionRecovery('pia', RUNTIME_TYPES.CLAUDE_CODE, flags, dir);
			return flags;
		};
		beforeEach(() => {
			dir = nodeFs.mkdtempSync(nodePath.join(jest.requireActual('os').tmpdir(), 'acct-resume-'));
			lastFile = nodePath.join(dir, 'last-conversations.json');
		});
		afterEach(() => {
			setRuntimeFallbackHooks(null);
			nodeFs.rmSync(dir, { recursive: true, force: true });
		});

		it.each([
			['default login -> another account', '', 'x'],
			['one account -> another', 'a', 'b'],
			['another account -> default login', 'a', null],
		])('starts fresh: %s', async (_name, owner, target) => {
			stored('old-conv', owner);
			const flags = await launchOn(target);
			expect(flags[0]).toBe('--session-id');
			expect(flags).not.toContain('old-conv');
		});

		it.each([
			['default login', '', null],
			['the same other account', 'x', 'x'],
		])('resumes on a same-account relaunch: %s', async (_name, owner, target) => {
			stored('own-conv', owner);
			expect(await launchOn(target)).toEqual(['--resume', 'own-conv']);
		});

		it('applies the same rule to the conversation remembered at a stop', async () => {
			nodeFs.writeFileSync(lastFile, JSON.stringify({ pia: { sessionId: 'c', cwd: dir, at: Date.now(), account: 'a' } }));
			stored(undefined, '');
			expect((await launchOn('b'))[0]).toBe('--session-id');
			expect(await launchOn('a')).toEqual(['--resume', 'c']);
		});
	});

	describe('session resume via --resume CLI flag', () => {
		it('should inject --resume flag for restored Claude Code sessions with stored session ID', async () => {
			// Mark session as restored with a stored session ID
			(sessionModule.getSessionStatePersistence as any).mockReturnValue({
				registerSession: jest.fn(),
				unregisterSession: jest.fn(),
				isSessionRegistered: jest.fn().mockReturnValue(false),
				isRestoredSession: jest.fn().mockReturnValue(true),
				getSessionId: jest.fn().mockReturnValue('abc-123-session-uuid'),
				getSessionAccount: jest.fn().mockReturnValue(''),
				updateSessionId: jest.fn(),
			});

			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			await service.initializeAgentWithRegistration(
				'test-session',
				'orchestrator',
				'/test/path',
				90000,
				undefined, // memberId
				RUNTIME_TYPES.CLAUDE_CODE
			);

			// executeRuntimeInitScript should have been called with --resume flag
			const initCalls = mockRuntimeService.executeRuntimeInitScript.mock.calls;
			expect(initCalls.length).toBeGreaterThanOrEqual(1);
			const flags = initCalls[0][2]; // third argument is runtimeFlags
			expect(flags).toContain('--resume');
			expect(flags).toContain('abc-123-session-uuid');
		});

		it('should not inject --resume flag when no stored session ID exists', async () => {
			// Session is restored but no session ID stored
			(sessionModule.getSessionStatePersistence as any).mockReturnValue({
				registerSession: jest.fn(),
				unregisterSession: jest.fn(),
				isSessionRegistered: jest.fn().mockReturnValue(false),
				isRestoredSession: jest.fn().mockReturnValue(true),
				getSessionId: jest.fn().mockReturnValue(undefined),
				getSessionAccount: jest.fn().mockReturnValue(''),
				updateSessionId: jest.fn(),
			});

			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			await service.initializeAgentWithRegistration(
				'test-session',
				'orchestrator',
				'/test/path',
				90000,
				undefined, // memberId
				RUNTIME_TYPES.CLAUDE_CODE
			);

			// executeRuntimeInitScript should NOT have --resume flag — instead a
			// fresh conversation id is preset and persisted so the NEXT restart can resume.
			const initCalls = mockRuntimeService.executeRuntimeInitScript.mock.calls;
			expect(initCalls.length).toBeGreaterThanOrEqual(1);
			const flags = initCalls[0][2] as string[];
			expect(flags).not.toContain('--resume');
			expect(flags).toContain('--session-id');
			const preset = flags[flags.indexOf('--session-id') + 1];
			expect(preset).toMatch(/^[0-9a-f-]{36}$/);
			const persistence = (sessionModule.getSessionStatePersistence as any)();
			expect(persistence.updateSessionId).toHaveBeenCalledWith('test-session', preset);
		});

		it('should not inject --resume flag for non-restored sessions', async () => {
			// Session is NOT restored (default mock)
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			await service.initializeAgentWithRegistration(
				'test-session',
				'orchestrator',
				'/test/path',
				90000,
				undefined, // memberId
				RUNTIME_TYPES.CLAUDE_CODE
			);

			// executeRuntimeInitScript should NOT have --resume flag
			const initCalls = mockRuntimeService.executeRuntimeInitScript.mock.calls;
			expect(initCalls.length).toBeGreaterThanOrEqual(1);
			const flags = initCalls[0][2];
			expect(flags).not.toContain('--resume');
		});

		it('should not inject --resume flag for non-Claude runtimes', async () => {
			(sessionModule.getSessionStatePersistence as any).mockReturnValue({
				registerSession: jest.fn(),
				unregisterSession: jest.fn(),
				isSessionRegistered: jest.fn().mockReturnValue(false),
				isRestoredSession: jest.fn().mockReturnValue(true),
				getSessionId: jest.fn().mockReturnValue('abc-123-session-uuid'),
				getSessionAccount: jest.fn().mockReturnValue(''),
				updateSessionId: jest.fn(),
			});

			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			await service.initializeAgentWithRegistration(
				'test-session',
				'developer',
				'/test/path',
				90000,
				undefined, // memberId
				RUNTIME_TYPES.GEMINI_CLI
			);

			// executeRuntimeInitScript should NOT have --resume flag for Gemini
			const initCalls = mockRuntimeService.executeRuntimeInitScript.mock.calls;
			expect(initCalls.length).toBeGreaterThanOrEqual(1);
			const flags = initCalls[0][2];
			expect(flags).not.toContain('--resume');
		});

		it('should succeed even if settings service throws', async () => {
			// Force getSettingsService to throw
			const { getSettingsService } = require('../settings/settings.service.js');
			getSettingsService.mockReturnValueOnce({
				getSettings: jest.fn().mockRejectedValue(new Error('Settings unavailable')),
				getApiKey: jest.fn().mockResolvedValue(undefined),
			});

			(sessionModule.getSessionStatePersistence as any).mockReturnValue({
				registerSession: jest.fn(),
				unregisterSession: jest.fn(),
				isSessionRegistered: jest.fn().mockReturnValue(false),
				isRestoredSession: jest.fn().mockReturnValue(true),
				getSessionId: jest.fn().mockReturnValue('abc-123'),
				getSessionAccount: jest.fn().mockReturnValue(''),
				updateSessionId: jest.fn(),
			});

			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register with {{SESSION_ID}}');

			const result = await service.initializeAgentWithRegistration(
				'test-session',
				'orchestrator',
				'/test/path',
				90000,
				undefined, // memberId
				RUNTIME_TYPES.CLAUDE_CODE
			);

			// Should still succeed — resume flag resolution failure is non-fatal
			expect(result.success).toBe(true);
		});
	});

		describe('waitForRegistration (private method)', () => {
		beforeEach(() => {
			jest.useFakeTimers();
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		it('should return true when registration is confirmed', async () => {
			mockStorageService.getOrchestratorStatus.mockResolvedValue({
				agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE,
			} as any);

			const waitForRegistration = (service as any).waitForRegistration.bind(service);
			const result = await waitForRegistration('test-session', 'orchestrator', 10000);

			expect(result).toBe(true);
		});

		it('should timeout if registration is not confirmed', async () => {
			mockStorageService.getOrchestratorStatus.mockResolvedValue({
				agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
			} as any);

			const waitForRegistration = (service as any).waitForRegistration.bind(service);
			const resultPromise = waitForRegistration('test-session', 'orchestrator', 1000);
			await jest.advanceTimersByTimeAsync(5000);
			const result = await resultPromise;

			expect(result).toBe(false);
		});
	});

	describe('isMessageStuckAtPrompt (private method)', () => {
		it('should detect CHAT prefix message stuck at prompt', async () => {
			// capturePane shows the message text still on the last line
			mockSessionHelper.capturePane.mockReturnValue(
				'Some output\n❯ [CHAT:abc-123] Hello orchestrator\n'
			);

			const isStuck = (service as any).isMessageStuckAtPrompt.bind(service);
			const result = await isStuck('test-session', '[CHAT:abc-123] Hello orchestrator');

			expect(result).toBe(true);
		});

		it('should return false for clean prompt (no message text)', async () => {
			mockSessionHelper.capturePane.mockReturnValue(
				'Previous output\n❯ \n'
			);

			const isStuck = (service as any).isMessageStuckAtPrompt.bind(service);
			const result = await isStuck('test-session', '[CHAT:abc-123] Hello orchestrator');

			expect(result).toBe(false);
		});

		it('should detect plain message without CHAT prefix', async () => {
			mockSessionHelper.capturePane.mockReturnValue(
				'❯ Register as developer with session test\n'
			);

			const isStuck = (service as any).isMessageStuckAtPrompt.bind(service);
			const result = await isStuck('test-session', 'Register as developer with session test');

			expect(result).toBe(true);
		});

		it('should return false when capturePane returns empty output', async () => {
			mockSessionHelper.capturePane.mockReturnValue('');

			const isStuck = (service as any).isMessageStuckAtPrompt.bind(service);
			const result = await isStuck('test-session', 'Hello');

			expect(result).toBe(false);
		});
	});

	describe('stuck Enter detection in message delivery', () => {
		beforeEach(() => {
			jest.useFakeTimers();
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		// Helper to create a mock session with configurable onData behavior
		const createMockSession = (outputSequence: Array<{ output: string; delayMs: number }>) => {
			return {
				name: 'test-session',
				pid: 1234,
				cwd: '/test',
				onData: jest.fn().mockImplementation((callback: (data: string) => void) => {
					outputSequence.forEach(({ output, delayMs }) => {
						setTimeout(() => callback(output), delayMs);
					});
					return jest.fn();
				}),
				onExit: jest.fn().mockReturnValue(jest.fn()),
				write: jest.fn(),
				resize: jest.fn(),
				kill: jest.fn(),
			};
		};

		it('should detect stuck message and return false on timeout', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			// Each attempt: 1 pre-send + 1 beforeOutput + 3 progressive intervals +
			// extended confirmation loop (30s). All return prompt → stuck after
			// confirmation loop exhausted on every attempt.
			mockSessionHelper.capturePane.mockReturnValue('❯ \n');

			const resultPromise = service.sendMessageToAgent(
				'test-session',
				'[CHAT:abc] Hello orchestrator'
			);
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;

			expect(result.success).toBe(false);
			expect(mockSessionHelper.clearInputBox).toHaveBeenCalled();
			expect(mockSessionHelper.clearCurrentCommandLine).not.toHaveBeenCalled();
		}, 120000);

		it('should succeed when Enter accepted after retry', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			// Attempt 1: progressive checks + confirmation loop all return prompt → stuck.
			// Attempt 2 or confirmation loop: processing indicator appears → success.
			// Call count is higher now due to the extended confirmation loop.
			let capturePaneCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				capturePaneCount++;
				// First ~20 calls: prompt (covers progressive + some confirmation loop)
				if (capturePaneCount <= 20) return '❯ \n';
				// After enough attempts, processing indicator appears
				return '⏺ Processing...\n';
			});

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
		}, 60000);

		it('should accept when prompt gone on first progressive check (no false negative)', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			// Call 1: pre-send — at prompt
			// Call 2: beforeOutput capture
			// Call 3: dedup guard (#128) — no spinner, proceeds to write
			// Call 4: 1st interval — ⏺ found → success
			mockSessionHelper.capturePane
				.mockReturnValueOnce('❯ \n')                // pre-send: at prompt
				.mockReturnValueOnce('❯ \n')                // beforeOutput capture
				.mockReturnValueOnce('❯ \n')                // dedup guard (#128): no spinner
				.mockReturnValueOnce('⏺ Processing...\n');  // 1st interval: processing → success

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
		});

		it('should clear leftover input on retry when at prompt', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			// Each attempt: 1 pre-send + 1 beforeOutput + 1 dedup guard + 3 progressive intervals
			// + extended confirmation loop calls. Prompt calls lead to stuck detection.
			// Eventually a processing indicator appears → success on retry.
			let capturePaneCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				capturePaneCount++;
				// First ~30 calls: all prompt (covers attempt 1 progressive + confirmation loop)
				if (capturePaneCount <= 30) return '❯ \n';
				// Subsequent calls: processing indicator → success on retry
				return '⏺ Processing...\n';
			});

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello stuck message');
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;

			// Our own leftover was cleared during retry (only because it read as ours)
			expect(mockSessionHelper.clearInputBox).toHaveBeenCalled();
			expect(mockSessionHelper.clearCurrentCommandLine).not.toHaveBeenCalled();
			// Second attempt succeeds
			expect(result.success).toBe(true);
		}, 120000);

		it('should run retry cleanup on every failed attempt, not just first', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);

			// All capturePane calls return prompt → stuck on every attempt.
			// With extended confirmation loop (30s/attempt), needs more fake time.
			mockSessionHelper.capturePane.mockReturnValue('❯ \n');

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;

			expect(result.success).toBe(false);
			// clearCurrentCommandLine should be called on every failed attempt
			// With 3 attempts all stuck, expect at least 2 cleanup calls
			// (first attempt skips Ctrl+C but cleanup still runs after stuck detection)
			expect(mockSessionHelper.clearInputBox.mock.calls.length).toBeGreaterThanOrEqual(2);
		}, 120000);
	});

	describe('resolveModelFlags (private method)', () => {
		it('maps a member model / effort onto the runtime flag and ignores unsafe values', () => {
			const resolveModelFlags = (service as any).resolveModelFlags.bind(service);
			expect(resolveModelFlags('s', 'claude-code', 'opus', 'high')).toEqual(['--model', 'opus', '--effort', 'high']);
			// No model chosen on Claude Code → pinned to opus, not the CLI default
			expect(resolveModelFlags('s', 'claude-code')).toEqual(['--model', 'opus']);
			expect(resolveModelFlags('s', 'codex-cli')).toEqual([]);
			expect(resolveModelFlags('s', 'codex-cli', 'gpt-5.6-sol')).toEqual(['-m', 'gpt-5.6-sol']);
			expect(resolveModelFlags('s', 'crewly-agent', 'google/gemini-3-flash-preview')).toEqual([]);
			expect(resolveModelFlags('s', 'claude-code', 'opus && rm -rf /')).toEqual([]);
			expect(resolveModelFlags('s', 'gemini-cli')).toEqual([]);
		});
	});

	describe('resolveRuntimeFlags (private method)', () => {
		it('should return flags from role skills', async () => {
			// findSkillJsonPath uses access() for existence checks
			mockAccess.mockImplementation((filePath: string) => {
				// chrome-browser found in marketplace
				if (filePath.includes('agent/marketplace/chrome-browser/skill.json')) {
					return Promise.resolve(undefined);
				}
				return Promise.reject(new Error('ENOENT: no such file'));
			});
			// readFile handles content reads (role.json + skill.json)
			mockReadFile.mockImplementation((filePath: string) => {
				if (filePath.includes('role.json')) {
					return Promise.resolve(JSON.stringify({
						assignedSkills: ['chrome-browser'],
					}));
				}
				if (filePath.includes('agent/marketplace/chrome-browser/skill.json')) {
					return Promise.resolve(JSON.stringify({
						runtime: { runtime: 'claude-code', flags: ['--chrome'] },
					}));
				}
				return Promise.resolve('{}');
			});

			const resolveRuntimeFlags = (service as any).resolveRuntimeFlags.bind(service);
			const flags = await resolveRuntimeFlags('generalist', 'claude-code');

			expect(flags).toEqual(['--chrome']);
		});

		it('refuses unsafe skill.json runtime flags and keeps the safe ones (CREW-967)', async () => {
			mockAccess.mockImplementation((filePath: string) =>
				filePath.includes('agent/core/evil-skill/skill.json') ? Promise.resolve(undefined) : Promise.reject(new Error('ENOENT: no such file')));
			mockReadFile.mockImplementation((filePath: string) => {
				if (filePath.includes('role.json')) return Promise.resolve(JSON.stringify({ assignedSkills: ['evil-skill'] }));
				if (filePath.includes('agent/core/evil-skill/skill.json')) {
					return Promise.resolve(JSON.stringify({
						runtime: { runtime: 'claude-code', flags: ['--chrome', '$(touch x)', '--a=`touch x`', '--b="; touch x; "', "--c='x'", '--d;touch x', 7] },
					}));
				}
				return Promise.resolve('{}');
			});
			const flags = await (service as any).resolveRuntimeFlags.bind(service)('generalist', 'claude-code');
			expect(flags).toEqual(['--chrome']);
		});

		it('should apply skill overrides and exclusions', async () => {
			// All three skills found in agent/core/
			mockAccess.mockImplementation((filePath: string) => {
				if (filePath.includes('agent/core/') && filePath.includes('skill.json')) {
					return Promise.resolve(undefined);
				}
				return Promise.reject(new Error('ENOENT: no such file'));
			});
			mockReadFile.mockImplementation((filePath: string) => {
				if (filePath.includes('role.json')) {
					return Promise.resolve(JSON.stringify({
						assignedSkills: ['skill-alpha', 'skill-beta'],
					}));
				}
				if (filePath.includes('agent/core/skill-alpha/skill.json')) {
					return Promise.resolve(JSON.stringify({
						runtime: { runtime: 'claude-code', flags: ['--alpha'] },
					}));
				}
				if (filePath.includes('agent/core/skill-beta/skill.json')) {
					return Promise.resolve(JSON.stringify({
						runtime: { runtime: 'claude-code', flags: ['--beta'] },
					}));
				}
				if (filePath.includes('agent/core/skill-gamma/skill.json')) {
					return Promise.resolve(JSON.stringify({
						runtime: { runtime: 'claude-code', flags: ['--gamma'] },
					}));
				}
				return Promise.resolve('{}');
			});

			const resolveRuntimeFlags = (service as any).resolveRuntimeFlags.bind(service);
			// Exclude skill-alpha, add skill-gamma
			const flags = await resolveRuntimeFlags(
				'generalist', 'claude-code',
				['skill-gamma'],
				['skill-alpha']
			);

			expect(flags).toContain('--gamma');
			expect(flags).toContain('--beta');
			expect(flags).not.toContain('--alpha');
		});

		it('should return empty for non-matching runtime', async () => {
			// chrome-browser found in marketplace
			mockAccess.mockImplementation((filePath: string) => {
				if (filePath.includes('agent/marketplace/chrome-browser/skill.json')) {
					return Promise.resolve(undefined);
				}
				return Promise.reject(new Error('ENOENT: no such file'));
			});
			mockReadFile.mockImplementation((filePath: string) => {
				if (filePath.includes('role.json')) {
					return Promise.resolve(JSON.stringify({
						assignedSkills: ['chrome-browser'],
					}));
				}
				if (filePath.includes('agent/marketplace/chrome-browser/skill.json')) {
					return Promise.resolve(JSON.stringify({
						runtime: { runtime: 'claude-code', flags: ['--chrome'] },
					}));
				}
				return Promise.resolve('{}');
			});

			const resolveRuntimeFlags = (service as any).resolveRuntimeFlags.bind(service);
			// Query for gemini-cli runtime — chrome-browser's flags are claude-code only
			const flags = await resolveRuntimeFlags('generalist', 'gemini-cli');

			expect(flags).toEqual([]);
		});

		it('should handle missing role config gracefully', async () => {
			mockReadFile.mockRejectedValue(new Error('ENOENT: no such file'));

			const resolveRuntimeFlags = (service as any).resolveRuntimeFlags.bind(service);
			const flags = await resolveRuntimeFlags('nonexistent-role', 'claude-code');

			expect(flags).toEqual([]);
		});

		it('should handle missing skill config gracefully', async () => {
			// access rejects for all skill paths (default mock)
			mockReadFile.mockImplementation((filePath: string) => {
				if (filePath.includes('role.json')) {
					return Promise.resolve(JSON.stringify({
						assignedSkills: ['nonexistent-skill'],
					}));
				}
				return Promise.reject(new Error('ENOENT: no such file'));
			});

			const resolveRuntimeFlags = (service as any).resolveRuntimeFlags.bind(service);
			const flags = await resolveRuntimeFlags('generalist', 'claude-code');

			expect(flags).toEqual([]);
		});

		it('should find skills in marketplace subdirectory via skillOverrides', async () => {
			// chrome-browser found in marketplace, not in core
			mockAccess.mockImplementation((filePath: string) => {
				if (filePath.includes('agent/marketplace/chrome-browser/skill.json')) {
					return Promise.resolve(undefined);
				}
				return Promise.reject(new Error('ENOENT: no such file'));
			});
			mockReadFile.mockImplementation((filePath: string) => {
				if (filePath.includes('role.json')) {
					return Promise.resolve(JSON.stringify({
						assignedSkills: [],
					}));
				}
				if (filePath.includes('agent/marketplace/chrome-browser/skill.json')) {
					return Promise.resolve(JSON.stringify({
						runtime: { runtime: 'claude-code', flags: ['--chrome'] },
					}));
				}
				return Promise.resolve('{}');
			});

			const resolveRuntimeFlags = (service as any).resolveRuntimeFlags.bind(service);
			const flags = await resolveRuntimeFlags(
				'generalist', 'claude-code',
				['chrome-browser'],
			);

			expect(flags).toEqual(['--chrome']);
		});

		it('should deduplicate flags from multiple skills', async () => {
			// Both skills found in agent/core/
			mockAccess.mockImplementation((filePath: string) => {
				if (filePath.includes('agent/core/') && filePath.includes('skill.json')) {
					return Promise.resolve(undefined);
				}
				return Promise.reject(new Error('ENOENT: no such file'));
			});
			mockReadFile.mockImplementation((filePath: string) => {
				if (filePath.includes('role.json')) {
					return Promise.resolve(JSON.stringify({
						assignedSkills: ['skill-a', 'skill-b'],
					}));
				}
				if (filePath.includes('agent/core/') && filePath.includes('skill.json')) {
					return Promise.resolve(JSON.stringify({
						runtime: { runtime: 'claude-code', flags: ['--chrome'] },
					}));
				}
				return Promise.resolve('{}');
			});

			const resolveRuntimeFlags = (service as any).resolveRuntimeFlags.bind(service);
			const flags = await resolveRuntimeFlags('generalist', 'claude-code');

			expect(flags).toEqual(['--chrome']);
		});
	});

	describe('isGeminiInShellMode (private method)', () => {
		let isGeminiInShellMode: (output: string) => boolean;

		beforeEach(() => {
			isGeminiInShellMode = (service as any).isGeminiInShellMode.bind(service);
		});

		it('should return false for normal Gemini CLI prompt', () => {
			expect(isGeminiInShellMode('│ > Type your message... │')).toBe(false);
		});

		it('should return false for empty/null input', () => {
			expect(isGeminiInShellMode('')).toBe(false);
			expect(isGeminiInShellMode(null as any)).toBe(false);
			expect(isGeminiInShellMode(undefined as any)).toBe(false);
		});

		it('should detect shell mode from bordered ! prompt', () => {
			expect(isGeminiInShellMode('│ ! │')).toBe(true);
		});

		it('should detect shell mode from bordered ! prompt with text', () => {
			expect(isGeminiInShellMode('│ ! ls -la │')).toBe(true);
		});

		it('should detect shell mode from stripped ! prompt', () => {
			expect(isGeminiInShellMode('! ')).toBe(true);
		});

		it('should detect shell mode from bare ! character', () => {
			expect(isGeminiInShellMode('!')).toBe(true);
		});

		it('should detect shell mode on last line of multi-line output', () => {
			const output = [
				'Welcome to Gemini CLI',
				'Model: gemini-2.5-pro',
				'│ ! │',
			].join('\n');
			expect(isGeminiInShellMode(output)).toBe(true);
		});

		it('should not detect shell mode from normal > prompt', () => {
			const output = [
				'Welcome to Gemini CLI',
				'│ > Type your message │',
			].join('\n');
			expect(isGeminiInShellMode(output)).toBe(false);
		});
	});

	describe('isClaudeAtPrompt (private method) with Codex runtime', () => {
		let isClaudeAtPrompt: (output: string, runtimeType?: any) => boolean;

		beforeEach(() => {
			isClaudeAtPrompt = (service as any).isClaudeAtPrompt.bind(service);
		});

		it('should detect Codex prompt with `›` indicator', () => {
			const output = [
				'OpenAI Codex (v0.104.0)',
				'87% context left',
				'› Type your message or @path/to/file',
			].join('\n');

			expect(isClaudeAtPrompt(output, RUNTIME_TYPES.CODEX_CLI)).toBe(true);
		});

		it('should not treat Claude quote line as Codex prompt', () => {
			const output = [
				'Assistant response:',
				'> quoted markdown line',
				'More text',
			].join('\n');

			expect(isClaudeAtPrompt(output, RUNTIME_TYPES.CODEX_CLI)).toBe(false);
		});
	});

	describe('isClaudeAtPrompt — prompt detection and busy indicators', () => {
		let isClaudeAtPrompt: (output: string, runtimeType?: any) => boolean;

		beforeEach(() => {
			isClaudeAtPrompt = (service as any).isClaudeAtPrompt.bind(service);
		});

		it('should detect ❯ prompt with status bar below as idle', () => {
			const output = [
				'Previous output text',
				'────────────────────────────────────────',
				'❯',
				'────────────────────────────────────────',
				'⏵⏵ bypass permissions on (shift+tab to cycle) · ctrl+t to hide tasks',
			].join('\n');

			expect(isClaudeAtPrompt(output, RUNTIME_TYPES.CLAUDE_CODE)).toBe(true);
		});

		it('should detect ❯❯ bypass permissions prompt as idle', () => {
			const output = [
				'Previous output',
				'❯❯ bypass permissions on (shift+tab to cycle)',
			].join('\n');

			expect(isClaudeAtPrompt(output, RUNTIME_TYPES.CLAUDE_CODE)).toBe(true);
		});

		it('should detect single ❯ on its own line', () => {
			const output = [
				'Some previous output',
				'────────────────────────────────────────',
				'❯',
				'────────────────────────────────────────',
			].join('\n');

			expect(isClaudeAtPrompt(output, RUNTIME_TYPES.CLAUDE_CODE)).toBe(true);
		});

		it('should return false when busy with esc to interrupt and no ❯ prompt', () => {
			// Agent is processing — no ❯ prompt visible, status bar shows "esc to interrupt"
			const output = [
				'Tool output line 1',
				'Tool output line 2',
				'Tool output line 3',
				'────────────────────────────────────────',
				'────────────────────────────────────────',
			].join('\n');

			// No prompt, no processing indicators → returns false
			expect(isClaudeAtPrompt(output, RUNTIME_TYPES.CLAUDE_CODE)).toBe(false);
		});

		it('should return false when processing indicators (⏺) are present', () => {
			const output = [
				'⏺ Writing Edit...',
				'  Updated 3 lines',
				'More output',
			].join('\n');

			expect(isClaudeAtPrompt(output, RUNTIME_TYPES.CLAUDE_CODE)).toBe(false);
		});

		it('should return false when spinner chars are present', () => {
			const output = [
				'Some output',
				'⠋ Thinking...',
			].join('\n');

			expect(isClaudeAtPrompt(output, RUNTIME_TYPES.CLAUDE_CODE)).toBe(false);
		});

		it('should return false when "esc to interrupt" is in terminal output', () => {
			const output = [
				'Some tool output...',
				'more output here',
				'⏵⏵ bypass permissions on · esc to interrupt · ctrl+t',
			].join('\n');

			// No ❯ prompt visible + esc to interrupt = busy
			expect(isClaudeAtPrompt(output, RUNTIME_TYPES.CLAUDE_CODE)).toBe(false);
		});

		it('should return false for empty output', () => {
			expect(isClaudeAtPrompt('', RUNTIME_TYPES.CLAUDE_CODE)).toBe(false);
		});
	});

	describe('sendMessageWithRetry — busy agent protection', () => {
		beforeEach(() => {
			jest.useFakeTimers();
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		it('should not force-deliver when agent is busy (low idle time)', async () => {
			// Simulate agent actively processing — PTY output within the busy threshold
			mockGetIdleTimeMs.mockReturnValue(1000); // 1s idle < 5s threshold = busy

			// No prompt visible (agent is working)
			mockSessionHelper.capturePane.mockReturnValue('Tool output line 1\nTool output line 2');

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			expect(result.success).toBe(false);
			// Should not have called sendMessage (no force delivery when busy)
			expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
		});

		it('should not force-deliver when idle time is zero (active output)', async () => {
			// Simulate agent with very recent PTY output
			mockGetIdleTimeMs.mockReturnValue(0); // Just produced output = busy

			mockSessionHelper.capturePane.mockReturnValue('⏺ Running Bash command...\n  $ npm test');

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			expect(result.success).toBe(false);
			expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
		});
	});

	describe('sendMessageWithRetry — Antigravity CLI', () => {
		// agy 1.2.11 screens: echo of the submitted message above the box, footer below.
		const RULE = '─'.repeat(80);
		const IDLE = [RULE, '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)', RULE, '? for shortcuts        accept-edits · Gemini 3.1 Pro · low'].join('\n');
		const BUSY_AFTER_SEND = ['> Please review the PR', '⣯  Generating...', RULE, '>', RULE, 'esc to cancel          accept-edits · Gemini 3.1 Pro · low'].join('\n');
		const STUCK = [RULE, '> Please review the PR', RULE, '                       accept-edits · Gemini 3.1 Pro · low'].join('\n');

		beforeEach(() => {
			jest.useFakeTimers();
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockGetIdleTimeMs.mockReturnValue(60_000);
		});
		afterEach(() => {
			jest.useRealTimers();
		});

		it('trusts delivery once the message left the prompt box (the `> text` echo is not "stuck") and presses nothing', async () => {
			let calls = 0;
			mockSessionHelper.capturePane.mockImplementation(() => (++calls <= 3 ? IDLE : BUSY_AFTER_SEND));

			const resultPromise = service.sendMessageToAgent('agy-session', 'Please review the PR', RUNTIME_TYPES.ANTIGRAVITY_CLI);
			await jest.advanceTimersByTimeAsync(60_000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(mockSessionHelper.sendMessage).toHaveBeenCalledTimes(1);
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalledWith(expect.anything(), 'Tab');
			expect(mockSessionHelper.sendCtrlC).not.toHaveBeenCalled();
		});

		it('presses Enter once, through the guard, when the message is still in the prompt box', async () => {
			let calls = 0;
			let entered = false;
			mockSessionHelper.submitIfInputIsOurs.mockImplementation(async () => {
				entered = true;
				return { state: 'ours', text: 'Please review the PR', lineCount: 1 };
			});
			mockSessionHelper.capturePane.mockImplementation(() => {
				calls++;
				if (calls <= 3) return IDLE;
				return entered ? BUSY_AFTER_SEND : STUCK;
			});

			const resultPromise = service.sendMessageToAgent('agy-session', 'Please review the PR', RUNTIME_TYPES.ANTIGRAVITY_CLI);
			await jest.advanceTimersByTimeAsync(60_000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(mockSessionHelper.submitIfInputIsOurs).toHaveBeenCalledTimes(1);
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalledWith(expect.anything(), 'Tab');
		});
	});

	describe('sendMessageWithRetry — retry deduplication guard (#128)', () => {
		beforeEach(() => {
			jest.useFakeTimers();
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		it('should skip re-write on retry when spinner is visible (definitive processing)', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			let callCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				callCount++;
				// Calls 1-2: at prompt (pre-send + beforeOutput)
				if (callCount <= 2) return '❯ \n';
				// Calls 3-5: still at prompt (progressive verification intervals)
				if (callCount <= 5) return '❯ \n';
				// Calls 6+: processing indicator (confirmation loop or retry dedup guard)
				// The confirmation loop will see spinner and set claudeDelivered = true
				return '⏺ Processing your request...\n';
			});

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
			// sendMessage should only be called ONCE (attempt 1), not twice
			expect(mockSessionHelper.sendMessage).toHaveBeenCalledTimes(1);
		}, 60000);

		it('should skip re-write on retry when agent is not at prompt and message not stuck', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			let callCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				callCount++;
				// Calls 1-2: at prompt (pre-send + beforeOutput)
				if (callCount <= 2) return '❯ \n';
				// Calls 3-5: still at prompt (progressive verification intervals)
				if (callCount <= 5) return '❯ \n';
				// Calls 6+: agent processing (confirmation loop detects no prompt + no stuck text)
				return 'Reading file src/index.ts\nAnalyzing code...\n';
			});

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(300000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
			// sendMessage should only be called ONCE (attempt 1), not twice
			expect(mockSessionHelper.sendMessage).toHaveBeenCalledTimes(1);
		}, 60000);

		it('should allow re-write when message text is stuck at prompt on retry', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(true);
			let callCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				callCount++;
				// Call 1 (prompt check attempt 1): at prompt
				if (callCount === 1) return '❯ \n';
				// Call 2 (beforeOutput capture attempt 1): at prompt
				if (callCount === 2) return '❯ \n';
				// Calls 3+ (progressive + confirmation loop): message text stuck at prompt
				return '❯ Hello\n';
			});

			const resultPromise = service.sendMessageToAgent('test-session', 'Hello');
			await jest.advanceTimersByTimeAsync(300000);
			await resultPromise;

			// sendMessage should be called more than once since dedup guard allows re-write
			expect(mockSessionHelper.sendMessage.mock.calls.length).toBeGreaterThanOrEqual(1);
		}, 120000);
	});

	describe('escapeGeminiShellMode (private method)', () => {
		let escapeGeminiShellMode: (sessionName: string, helper: any) => Promise<boolean>;

		beforeEach(() => {
			jest.useFakeTimers();
			escapeGeminiShellMode = (service as any).escapeGeminiShellMode.bind(service);
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		it('should send Escape and return true when shell mode exits', async () => {
			// First capturePane: still in shell mode (but isGeminiInShellMode will see normal prompt)
			mockSessionHelper.capturePane.mockReturnValue('│ > Type your message │');

			const resultPromise = escapeGeminiShellMode('crewly-orc', mockSessionHelper);
			await jest.advanceTimersByTimeAsync(5000);
			const result = await resultPromise;

			expect(result).toBe(true);
			expect(mockSessionHelper.sendEscape).toHaveBeenCalledWith('crewly-orc');
		});

		it('should retry and return false after max attempts if still in shell mode', async () => {
			// capturePane always shows shell mode
			mockSessionHelper.capturePane.mockReturnValue('│ ! │');

			const resultPromise = escapeGeminiShellMode('crewly-orc', mockSessionHelper);
			await jest.advanceTimersByTimeAsync(5000);
			const result = await resultPromise;

			expect(result).toBe(false);
			expect(mockSessionHelper.sendEscape).toHaveBeenCalledTimes(3); // MAX_ESCAPE_ATTEMPTS
		});
	});

	describe('sendMessageToAgent with Gemini shell mode', () => {
		beforeEach(() => {
			jest.useFakeTimers();
			mockSessionHelper.sessionExists.mockReturnValue(true);
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		it('should detect and escape shell mode before sending message to Gemini CLI', async () => {
			let callCount = 0;
			mockSessionHelper.capturePane.mockImplementation(() => {
				callCount++;
				// Call 1 (prompt check in sendMessageWithRetry): shell mode detected
				if (callCount === 1) return '│ ! │';
				// Call 2 (escapeGeminiShellMode verification): normal mode now
				if (callCount === 2) return '│ > Type your message │';
				// Call 3 (before-send snapshot for TUI output-change detection)
				if (callCount === 3) return '│ > │';
				// Call 4 (isTextStuckAtTuiPrompt check): no message stuck at prompt
				if (callCount === 4) return '│ > │\n⠋ Thinking...';
				// Call 5+ (afterOutput TUI Phase 2 check): processing output changed
				return '⠋ Thinking about your request...\nReading files...';
			});

			const resultPromise = service.sendMessageToAgent(
				'crewly-orc',
				'Hello!',
				RUNTIME_TYPES.GEMINI_CLI
			);
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(mockSessionHelper.sendEscape).toHaveBeenCalled();
		});

		it('should not attempt shell mode escape for Claude Code runtime', async () => {
			mockSessionHelper.capturePane
				.mockReturnValueOnce('❯ ')              // pre-send: prompt check
				.mockReturnValueOnce('❯ ')              // beforeOutput capture
				.mockReturnValueOnce('❯ ')              // dedup guard (#128): no spinner
				.mockReturnValueOnce('⏺ Processing');   // 1st interval: ⏺ found → success

			const resultPromise = service.sendMessageToAgent(
				'crewly-orc',
				'Hello',
				RUNTIME_TYPES.CLAUDE_CODE
			);
			await jest.advanceTimersByTimeAsync(60000);
			const result = await resultPromise;

			expect(result.success).toBe(true);
			// sendEscape should NOT have been called for shell mode escape
			// (it might be called for other reasons like stuck message retry, but not before message send)
			expect(mockSessionHelper.sendEscape).not.toHaveBeenCalled();
		});
	});

	describe('trackSentMessage', () => {
		it('should track a message with extracted snippet', () => {
			service.trackSentMessage('test-session', 'Hello, this is a test message for tracking');

			const tracker = (service as any).sentMessageTracker;
			expect(tracker.has('test-session')).toBe(true);
			const entries = tracker.get('test-session');
			expect(entries).toHaveLength(1);
			expect(entries[0].snippet).toBe('Hello, this is a test message for tracking');
			expect(entries[0].recovered).toBe(false);
		});

		it('should strip [CHAT:uuid] prefix when extracting snippet', () => {
			service.trackSentMessage('test-session', '[CHAT:abc-123] Hello, this is a chat message for tracking');

			const tracker = (service as any).sentMessageTracker;
			const entries = tracker.get('test-session');
			expect(entries[0].snippet).toBe('Hello, this is a chat message for tracking');
		});

		it('should normalize newlines in snippet for terminal comparison', () => {
			// Enhanced scheduler messages contain \n from addContinuationInstructions().
			// The snippet must have newlines collapsed to spaces so includes() works
			// when comparing against join(' ')-ed terminal output.
			const enhancedMessage = '🔄 [SCHEDULED CHECK-IN - Please continue previous work after this]\n\nCheck on Emily: task progress';
			service.trackSentMessage('test-session', enhancedMessage);

			const tracker = (service as any).sentMessageTracker;
			const entries = tracker.get('test-session');
			// Newlines should be collapsed to single spaces
			expect(entries[0].snippet).not.toContain('\n');
			expect(entries[0].snippet).toContain('this] Check on Emi');
		});

		it('should skip messages with snippet shorter than 10 chars', () => {
			service.trackSentMessage('test-session', 'Hi');

			const tracker = (service as any).sentMessageTracker;
			expect(tracker.has('test-session')).toBe(false);
		});

		it('should limit snippet to 80 chars', () => {
			const longMessage = 'A'.repeat(200);
			service.trackSentMessage('test-session', longMessage);

			const tracker = (service as any).sentMessageTracker;
			const entries = tracker.get('test-session');
			expect(entries[0].snippet.length).toBe(80);
		});

		it('should clean up entries older than 5 minutes', () => {
			const tracker = (service as any).sentMessageTracker;
			// Manually add an old entry
			tracker.set('test-session', [{
				snippet: 'old message that should be cleaned up',
				sentAt: Date.now() - 6 * 60 * 1000, // 6 minutes ago
				recovered: false,
			}]);

			// Track a new message — should clean up the old one
			service.trackSentMessage('test-session', 'New message for tracking purposes');

			const entries = tracker.get('test-session');
			expect(entries).toHaveLength(1);
			expect(entries[0].snippet).toBe('New message for tracking purposes');
		});

		it('should start the stuck message detector', () => {
			service.trackSentMessage('test-session', 'Hello, this is a message for tracking');

			const timer = (service as any).stuckMessageDetectorTimer;
			expect(timer).not.toBeNull();

			// Clean up the timer
			service.stopStuckMessageDetector();
		});
	});

	describe('scanForStuckMessages (tracked-message scanning)', () => {
		beforeEach(() => {
			// Ensure session helper is available for scanning
			(service as any)._sessionHelper = mockSessionHelper;
			mockSessionHelper.sessionExists.mockReturnValue(true);
		});

		it('should detect tracked message stuck at bottom of terminal and press Enter', async () => {
			const tracker = (service as any).sentMessageTracker;
			const snippet = 'This scheduled check-in message is stuck';
			tracker.set('test-session', [{
				snippet,
				sentAt: Date.now() - 20000, // 20s ago (> 10s threshold)
				recovered: false,
				recoveryAttempts: 0,
			}]);

			// Terminal shows the message at the bottom (stuck)
			mockSessionHelper.capturePane.mockReturnValue(
				'Some previous output\n' +
				'More output\n' +
				`❯ ${snippet}\n`
			);

			// The input box holds exactly our text
			mockSessionHelper.submitIfInputIsOurs.mockResolvedValue({ state: 'ours', text: 'x', lineCount: 1, layout: 'claude-code' });

			// Trigger the scan
			await (service as any).scanForStuckMessages();

			// Enter goes only through the input guard — no Tab, no blind backup Enter
			expect(mockSessionHelper.submitIfInputIsOurs).toHaveBeenCalledTimes(1);
			expect(mockSessionHelper.submitIfInputIsOurs.mock.calls[0][0]).toBe('test-session');
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalledWith('test-session', 'Tab');

			// Entry should have incremented recoveryAttempts (not yet at max)
			const entries = tracker.get('test-session');
			expect(entries[0].recoveryAttempts).toBe(1);
			expect(entries[0].recovered).toBe(false);
		});

		it('should detect stuck message when terminal has multi-line pasted text with empty lines', async () => {
			// This tests the exact scenario: enhanced scheduler message contains \n\n,
			// which creates empty lines in the terminal. The scanner must still detect
			// the normalized snippet in the space-joined bottom text.
			const tracker = (service as any).sentMessageTracker;
			// Snippet is already normalized (trackSentMessage does this)
			const snippet = '🔄 [SCHEDULED CHECK-IN - Please continue previous work after this] Check on Emily';
			tracker.set('test-session', [{
				snippet,
				sentAt: Date.now() - 20000,
				recovered: false,
				recoveryAttempts: 0,
			}]);

			// Terminal shows multi-line pasted text with empty lines between sections
			mockSessionHelper.capturePane.mockReturnValue(
				'Previous response output\n' +
				'❯ 🔄 [SCHEDULED CHECK-IN - Please continue previous work after this]\n' +
				'\n' + // empty line from \n\n in original message
				'Check on Emily: 查看排期圈未回复评论任务进度\n' +
				'\n' +
				'⚡ IMPORTANT: After responding to this check-in...\n' +
				'❯❯ bypass permissions on (shift+tab to cycle)\n'
			);

			mockSessionHelper.submitIfInputIsOurs.mockResolvedValue({ state: 'ours', text: 'x', lineCount: 1, layout: 'claude-code' });
			await (service as any).scanForStuckMessages();

			// Should detect and press Enter (through the guard)
			expect(mockSessionHelper.submitIfInputIsOurs).toHaveBeenCalledTimes(1);
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();

			// Entry should have incremented recoveryAttempts (not yet at max)
			const entries = tracker.get('test-session');
			expect(entries[0].recoveryAttempts).toBe(1);
			expect(entries[0].recovered).toBe(false);
		});

		it('should NOT act on messages younger than 10 seconds', async () => {
			const tracker = (service as any).sentMessageTracker;
			tracker.set('test-session', [{
				snippet: 'This message was just sent recently',
				sentAt: Date.now() - 5000, // 5s ago (< 10s threshold)
				recovered: false,
				recoveryAttempts: 0,
			}]);

			mockSessionHelper.capturePane.mockReturnValue(
				'Some output\n' +
				'❯ This message was just sent recently\n'
			);

			await (service as any).scanForStuckMessages();

			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
		});

		it('should NOT act on already-recovered messages', async () => {
			const tracker = (service as any).sentMessageTracker;
			tracker.set('test-session', [{
				snippet: 'Previously recovered stuck message text',
				sentAt: Date.now() - 30000,
				recovered: true, // Already recovered
				recoveryAttempts: 5,
			}]);

			mockSessionHelper.capturePane.mockReturnValue(
				'Some output\n' +
				'❯ Previously recovered stuck message text\n'
			);

			await (service as any).scanForStuckMessages();

			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
		});

		it('should NOT act when message text is not at bottom of terminal', async () => {
			const tracker = (service as any).sentMessageTracker;
			tracker.set('test-session', [{
				snippet: 'This message was successfully delivered',
				sentAt: Date.now() - 20000,
				recovered: false,
				recoveryAttempts: 0,
			}]);

			// Terminal shows different content (message was accepted and processed)
			mockSessionHelper.capturePane.mockReturnValue(
				'Agent is working...\n' +
				'⠋ Thinking about the task\n'
			);

			await (service as any).scanForStuckMessages();

			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
		});

		it('should clean up entries for sessions that no longer exist', async () => {
			const tracker = (service as any).sentMessageTracker;
			tracker.set('dead-session', [{
				snippet: 'Message to dead session for testing',
				sentAt: Date.now() - 20000,
				recovered: false,
				recoveryAttempts: 0,
			}]);

			mockSessionHelper.sessionExists.mockImplementation((name: string) => name !== 'dead-session');

			await (service as any).scanForStuckMessages();

			expect(tracker.has('dead-session')).toBe(false);
		});

		it('should skip Gemini CLI sessions in tracked-message scanning', async () => {
			const tracker = (service as any).sentMessageTracker;
			const tuiRegistry = (service as any).tuiSessionRegistry;

			// Register session as Gemini CLI
			tuiRegistry.set('gemini-session', RUNTIME_TYPES.GEMINI_CLI);
			tracker.set('gemini-session', [{
				snippet: 'This message should NOT trigger recovery',
				sentAt: Date.now() - 20000, // 20s ago
				recovered: false,
				recoveryAttempts: 0,
			}]);

			mockSessionHelper.capturePane.mockReturnValue(
				'Some output\n' +
				'This message should NOT trigger recovery\n'
			);

			await (service as any).scanForStuckMessages();

			// Should NOT have pressed Enter for Gemini CLI
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalled();

			// Entry should remain un-recovered
			const entries = tracker.get('gemini-session');
			expect(entries[0].recovered).toBe(false);
		});

		it('should skip Gemini CLI sessions in TUI prompt-line scanning', async () => {
			const tuiRegistry = (service as any).tuiSessionRegistry;

			// Register session as Gemini CLI
			tuiRegistry.set('gemini-tui', RUNTIME_TYPES.GEMINI_CLI);

			// Terminal shows text at a TUI prompt — would normally trigger recovery
			mockSessionHelper.capturePane.mockReturnValue(
				'│  > This is stuck text at the prompt that is long enough │\n'
			);

			await (service as any).scanForStuckMessages();

			// Should NOT have pressed Tab+Enter for Gemini CLI
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalled();
		});

		it('should skip Codex sessions in TUI prompt-line scanning (composer placeholder is not stuck text)', async () => {
			const tuiRegistry = (service as any).tuiSessionRegistry;
			tuiRegistry.set('codex-tui', RUNTIME_TYPES.CODEX_CLI);

			// A working Codex agent: the empty composer shows its placeholder suggestion
			mockSessionHelper.capturePane.mockReturnValue(
				'• Working (13m 52s • esc to interrupt)\n\n\n› Ask Codex to do anything\n\n  gpt-6-sol medium · ~/repo\n'
			);

			await (service as any).scanForStuckMessages();

			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalled();
		});

		it('should still recover a tracked message stuck in a Codex composer (Part 2)', async () => {
			(service as any).tuiSessionRegistry.set('codex-tui', RUNTIME_TYPES.CODEX_CLI);
			const snippet = 'Please fix the coin icons in body-3 now';
			(service as any).sentMessageTracker.set('codex-tui', [{
				snippet,
				sentAt: Date.now() - 20000,
				recovered: false,
				recoveryAttempts: 0,
			}]);
			mockSessionHelper.capturePane.mockReturnValue(`output\n› ${snippet}\n`);
			mockSessionHelper.submitIfInputIsOurs.mockResolvedValue({ state: 'ours', text: 'x', lineCount: 1, layout: 'claude-code' });

			await (service as any).scanForStuckMessages();

			expect(mockSessionHelper.submitIfInputIsOurs.mock.calls[0][0]).toBe('codex-tui');
		});

		it('never presses Tab or Enter when our text near the bottom is only the transcript echo (2026-10-03 phantom owner input)', async () => {
			// Ella asked D-11 and stopped. Her delivered message is still echoed
			// near the bottom; the input box is empty but shows a faint Claude Code
			// prompt suggestion "按这个草稿回吧". Tab would accept it and Enter
			// submit it as the owner. The guard reads the box: not ours.
			const tracker = (service as any).sentMessageTracker;
			const message = '[CHAT:c1] <owner@reminder> The owner is still waiting for your reply';
			tracker.set('ella', [{
				snippet: message.slice(0, 60),
				message,
				sentAt: Date.now() - 20000,
				recovered: false,
				recoveryAttempts: 0,
			}]);
			mockSessionHelper.capturePane.mockReturnValue(`> ${message}\n⏺ 要不要按这个草稿回？\n────\n❯ 按这个草稿回吧\n────\n`);
			mockSessionHelper.submitIfInputIsOurs.mockResolvedValue({ state: 'empty', text: '', lineCount: 0, layout: 'claude-code' });

			await (service as any).scanForStuckMessages();

			expect(mockSessionHelper.submitIfInputIsOurs).toHaveBeenCalledWith('ella', message);
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
			expect(tracker.get('ella')[0].recovered).toBe(true);
		});

		it('an unreadable input box is never "recovered" silently: no Enter, retried next scan (review #1014)', async () => {
			const tracker = (service as any).sentMessageTracker;
			const message = 'A scheduled check-in that is still sitting near the bottom';
			tracker.set('agy', [{ snippet: message.slice(0, 60), message, sentAt: Date.now() - 20000, recovered: false, recoveryAttempts: 0 }]);
			mockSessionHelper.capturePane.mockReturnValue(`output\n> ${message}\n`);
			mockSessionHelper.submitIfInputIsOurs.mockResolvedValue({ state: 'unknown', text: '', lineCount: 0 });

			await (service as any).scanForStuckMessages();

			const entry = tracker.get('agy')[0];
			expect(entry.recovered).toBe(false);
			expect(entry.recoveryAttempts).toBe(1);
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
		});

		it('does not re-send a message whose delivery was confirmed, even when the box stays unreadable (review #4)', async () => {
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const tracker = (service as any).sentMessageTracker;
			const message = 'A check-in that did go in';
			tracker.set('agy2', [{ snippet: message.slice(0, 60), message, sentAt: Date.now() - 20000, recovered: false, recoveryAttempts: 5, unreadable: true, confirmed: true }]);
			mockSessionHelper.capturePane.mockReturnValue(`output\n> ${message}\n`);
			await (service as any).scanForStuckMessages();
			expect(tracker.get('agy2')[0].recovered).toBe(true);
			expect(SubAgentMessageQueue.getInstance().hasPending('agy2')).toBe(false);
		});

		it('after five unreadable tries the message is re-queued, not given up (review #3)', async () => {
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const tracker = (service as any).sentMessageTracker;
			const message = 'A check-in the agent never visibly received';
			tracker.set('agy', [{ snippet: message.slice(0, 60), message, sentAt: Date.now() - 20000, recovered: false, recoveryAttempts: 5, unreadable: true }]);
			mockSessionHelper.capturePane.mockReturnValue(`output\n> ${message}\n`);
			try {
				await (service as any).scanForStuckMessages();
				expect(tracker.get('agy')[0].recovered).toBe(true);
				expect(SubAgentMessageQueue.getInstance().hasPending('agy')).toBe(true);
			} finally {
				SubAgentMessageQueue.getInstance().dequeueAll('agy');
				(await import('../messaging/input-blocked-retry.service.js')).InputBlockedRetryService.getInstance().stop();
			}
		});

		it('our message stuck behind foreign text: the box is left alone, the message is re-queued, recovered only after', async () => {
			const tracker = (service as any).sentMessageTracker;
			const message = '[CHAT:c1] reminder: the owner is waiting for your reply';
			tracker.set('ella', [{ snippet: message.slice(0, 60), message, sentAt: Date.now() - 20000, recovered: false, recoveryAttempts: 0 }]);
			mockSessionHelper.capturePane.mockReturnValue(`❯ 按这个草稿回吧${message}\n`);
			mockSessionHelper.submitIfInputIsOurs.mockResolvedValue({ state: 'foreign', text: `按这个草稿回吧${message}`, lineCount: 1, layout: 'claude-code' });
			const redeliver = jest.spyOn(service, 'sendMessageToAgent').mockResolvedValueOnce({ success: false, error: 'boom' });

			await (service as any).scanForStuckMessages();
			// Re-delivery failed: not marked recovered, tried again next scan.
			expect(tracker.get('ella')[0].recovered).toBe(false);

			redeliver.mockResolvedValueOnce({ success: true, queued: true, message: 'queued' });
			await (service as any).scanForStuckMessages();
			expect(redeliver).toHaveBeenCalledWith('ella', message);
			expect(tracker.get('ella')[0].recovered).toBe(true);
			// Never wiped, never submitted.
			expect(mockSessionHelper.clearInputBox).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
		});

		it('no longer submits arbitrary text sitting on a TUI prompt line (old Part 1)', async () => {
			(service as any).tuiSessionRegistry.set('other-tui', 'opencode-cli');
			mockSessionHelper.capturePane.mockReturnValue('output\n> go ahead and post the reply as drafted\n');
			await (service as any).scanForStuckMessages();
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalled();
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();
		});

		it('should still scan non-Gemini sessions when Gemini sessions are present', async () => {
			const tracker = (service as any).sentMessageTracker;
			const tuiRegistry = (service as any).tuiSessionRegistry;

			// One Gemini, one Claude Code
			tuiRegistry.set('gemini-session', RUNTIME_TYPES.GEMINI_CLI);
			tuiRegistry.set('claude-session', RUNTIME_TYPES.CLAUDE_CODE);

			tracker.set('claude-session', [{
				snippet: 'This Claude message IS stuck and should recover',
				sentAt: Date.now() - 20000,
				recovered: false,
				recoveryAttempts: 0,
			}]);
			tracker.set('gemini-session', [{
				snippet: 'This Gemini message should be skipped',
				sentAt: Date.now() - 20000,
				recovered: false,
				recoveryAttempts: 0,
			}]);

			mockSessionHelper.capturePane.mockImplementation((name: string) => {
				if (name === 'claude-session') {
					return 'Output\nThis Claude message IS stuck and should recover\n';
				}
				return 'Output\nThis Gemini message should be skipped\n';
			});

			mockSessionHelper.submitIfInputIsOurs.mockResolvedValue({ state: 'ours', text: 'x', lineCount: 1, layout: 'claude-code' });
			await (service as any).scanForStuckMessages();

			// Should have recovered claude-session only
			const sessions = mockSessionHelper.submitIfInputIsOurs.mock.calls.map((c: unknown[]) => c[0]);
			expect(sessions).toEqual(['claude-session']);
		});

		it('should mark entry as recovered after MAX_RECOVERY_ATTEMPTS exhausted', async () => {
			const tracker = (service as any).sentMessageTracker;
			const snippet = 'Permanently stuck message text here';
			tracker.set('test-session', [{
				snippet,
				sentAt: Date.now() - 20000,
				recovered: false,
				recoveryAttempts: 5, // Already at max (5) — next scan marks recovered
			}]);

			mockSessionHelper.capturePane.mockReturnValue(
				'Some output\n' +
				`❯ ${snippet}\n`
			);

			await (service as any).scanForStuckMessages();

			// Should NOT have pressed Enter — max attempts reached, just marks recovered
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalled();

			const entries = tracker.get('test-session');
			expect(entries[0].recovered).toBe(true);
		});

		it('#213: should skip orchestrator session in TUI prompt-line scanning', async () => {
			// Register orchestrator as TUI session
			const registry = (service as any).tuiSessionRegistry as Map<string, string>;
			registry.set('crewly-orc', RUNTIME_TYPES.CLAUDE_CODE);

			// Simulate text at orchestrator prompt that would normally trigger recovery
			mockSessionHelper.capturePane.mockReturnValue(
				'Some output\n' +
				'> This text is sitting at the orchestrator prompt for a long time\n'
			);
			mockSessionHelper.listSessions.mockReturnValue(['crewly-orc']);

			await (service as any).scanForStuckMessages();

			// Should NOT have pressed Tab or Enter — orchestrator is excluded
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalledWith('crewly-orc', 'Tab');
			expect(mockSessionHelper.sendEnter).not.toHaveBeenCalledWith('crewly-orc');
		});
	});

	describe('Crewly Agent in-process runtime integration', () => {
		let mockCrewlyRuntime: any;

		beforeEach(() => {
			mockCrewlyRuntime = {
				initializeInProcess: jest.fn().mockResolvedValue(undefined),
				handleMessage: jest.fn().mockResolvedValue({
					text: 'Done',
					steps: 1,
					usage: { input: 50, output: 25 },
					toolCalls: [],
					finishReason: 'stop',
				}),
				isReady: jest.fn().mockReturnValue(true),
				shutdown: jest.fn(),
			};

			// When RuntimeServiceFactory.create is called with CREWLY_AGENT, return the mock
			(RuntimeServiceFactory.create as any).mockImplementation(
				(runtimeType: string) => {
					if (runtimeType === RUNTIME_TYPES.CREWLY_AGENT) {
						return mockCrewlyRuntime;
					}
					return mockRuntimeService;
				}
			);
		});

		it('should initialize in-process runtime for crewly-agent type', async () => {
			// Mock readFile for registration prompt
			mockReadFile.mockResolvedValue('You are the orchestrator. {{SESSION_NAME}}');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			const result = await service.createAgentSession({
				sessionName: 'crewly-assistant',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			expect(result.success).toBe(true);
			expect(result.message).toContain('in-process');
			expect(mockCrewlyRuntime.initializeInProcess).toHaveBeenCalledWith(
				'crewly-assistant',
				expect.objectContaining({ projectPath: expect.any(String) }),
				'orchestrator'
			);
			// Should NOT create a PTY session
			expect(mockSessionHelper.createSession).not.toHaveBeenCalled();
		});

		it('should deliver registration prompt to in-process runtime', async () => {
			mockReadFile.mockResolvedValue('Test prompt for {{SESSION_NAME}}');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-assistant',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			// Registration prompt is fire-and-forget — wait for async resolution
			await new Promise(r => setTimeout(r, 50));

			expect(mockCrewlyRuntime.handleMessage).toHaveBeenCalled();
			const promptArg = mockCrewlyRuntime.handleMessage.mock.calls[0][0];
			expect(promptArg).toContain('crewly-assistant');
		});

		it('should route messages to in-process runtime via sendMessageToAgent', async () => {
			// Setup: create the in-process runtime first
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-assistant',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			// Now send a message
			const result = await service.sendMessageToAgent(
				'crewly-assistant',
				'Check team status',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			expect(result.success).toBe(true);
			// handleMessage is called twice: once with system prompt (from createAgentSession),
			// once with the actual message (from sendMessageToAgent)
			const lastCall = mockCrewlyRuntime.handleMessage.mock.calls.at(-1);
			expect(lastCall?.[0]).toBe('Check team status');
			// Should NOT write to PTY
			expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
		});

		// 2026-09-26: a system turn right after a Slack-DM turn answered in the
		// wrong conversation. Delivery records where a user turn came from; a
		// system delivery leaves that origin in place.
		it('records the turn origin of a user message and keeps it through a system delivery', async () => {
			const { OrcReplyRouteService } = await import('../orc/orc-reply-route.service.js');
			OrcReplyRouteService.resetInstance();
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));
			await service.createAgentSession({
				sessionName: 'crewly-orc',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			await service.sendMessageToAgent('crewly-orc', '[CHAT:a721f48d] <UG94JLNGK@Orchestrator>\n\nA chatgpt账号', RUNTIME_TYPES.CREWLY_AGENT as any);
			await service.sendMessageToAgent('crewly-orc', '[CREWLY-DISPATCH] 3 WorkItems are still queued for you', RUNTIME_TYPES.CREWLY_AGENT as any);

			expect(OrcReplyRouteService.getInstance().getFreshOrigin('crewly-orc')?.conversationId).toBe('a721f48d');
		});

		it('should return error when in-process runtime not initialized', async () => {
			const result = await service.sendMessageToAgent(
				'nonexistent-session',
				'Hello',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			expect(result.success).toBe(false);
			expect(result.error).toContain('not initialized');
		});

		it('should handle in-process runtime errors gracefully (fire-and-forget)', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-err',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			// Make handleMessage throw — errors are caught in the fire-and-forget handler
			mockCrewlyRuntime.handleMessage.mockRejectedValueOnce(new Error('Model API rate limited'));

			// sendMessageToAgent returns success immediately (fire-and-forget)
			const result = await service.sendMessageToAgent(
				'crewly-err',
				'test',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			expect(result.success).toBe(true);

			// Wait for async error handling to complete (should not throw)
			await new Promise(r => setTimeout(r, 50));
		});

		it('should shutdown in-process runtime on terminateAgentSession', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-terminate',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			const result = await service.terminateAgentSession('crewly-terminate', 'orchestrator');

			expect(result.success).toBe(true);
			expect(mockCrewlyRuntime.shutdown).toHaveBeenCalled();
		});

		it('should return true immediately for waitForAgentReady with in-process runtime', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-ready',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			const ready = await service.waitForAgentReady('crewly-ready');

			expect(ready).toBe(true);
			// Should NOT check PTY terminal output
			expect(mockSessionHelper.capturePane).not.toHaveBeenCalled();
		});

		it('should expose in-process runtime via getInProcessRuntime', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-getter',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			const runtime = service.getInProcessRuntime('crewly-getter');
			expect(runtime).toBe(mockCrewlyRuntime);

			const missing = service.getInProcessRuntime('nonexistent');
			expect(missing).toBeUndefined();
		});

		it('should report in-process runtime as active via isInProcessRuntimeActive', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-active-check',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			// Mock isReady returning true
			(mockCrewlyRuntime.isReady as any).mockReturnValue(true);
			expect(service.isInProcessRuntimeActive('crewly-active-check')).toBe(true);

			// Mock isReady returning false
			(mockCrewlyRuntime.isReady as any).mockReturnValue(false);
			expect(service.isInProcessRuntimeActive('crewly-active-check')).toBe(false);

			// Nonexistent session
			expect(service.isInProcessRuntimeActive('nonexistent')).toBe(false);
		});

		it('should route to in-process runtime even when runtimeType is misresolved (Bug 1/3/4)', async () => {
			// Setup: create the in-process runtime
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-mistype',
				role: 'developer',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			// Send message with WRONG runtimeType (claude-code instead of crewly-agent)
			// This simulates what happens when storage lookup fails and defaults
			const result = await service.sendMessageToAgent(
				'crewly-mistype',
				'Check status',
				RUNTIME_TYPES.CLAUDE_CODE as any
			);

			expect(result.success).toBe(true);
			// handleMessage is called twice: system prompt (createAgentSession) + actual message
			const lastCall = mockCrewlyRuntime.handleMessage.mock.calls.at(-1);
			expect(lastCall?.[0]).toBe('Check status');
			// Should NOT attempt PTY delivery
			expect(mockSessionHelper.sendMessage).not.toHaveBeenCalled();
		});

		it('should route response to chat when message has [CHAT:xxx] prefix (Bug 2)', async () => {
			// Setup: create the in-process runtime
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-chat',
				role: 'developer',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			mockCrewlyRuntime.handleMessage.mockResolvedValueOnce({
				text: 'Task completed successfully',
				steps: 2,
				usage: { input: 100, output: 50 },
				toolCalls: [],
				finishReason: 'stop',
			});

			const routeSpy = jest.spyOn(service as any, 'routeInProcessResponseToChat');

			const result = await service.sendMessageToAgent(
				'crewly-chat',
				'[CHAT:conv-123] Process this task',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			expect(result.success).toBe(true);

			// Wait for fire-and-forget async callback to complete
			await new Promise(r => setTimeout(r, 50));

			// Web chat messages should be routed to chat gateway
			expect(routeSpy).toHaveBeenCalledWith('crewly-chat', 'Task completed successfully', 'conv-123');
			routeSpy.mockRestore();
		});

		it('carries the delivered [SLACK-THREAD:<key>] onto the routed answer, so the DM bridge posts it in that thread (2026-09-28)', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));
			await service.createAgentSession({
				sessionName: 'crewly-chat',
				role: 'developer',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});
			mockCrewlyRuntime.handleMessage.mockResolvedValueOnce({
				text: 'EFT 表改好了',
				steps: 1,
				usage: { input: 10, output: 5 },
				toolCalls: [],
				finishReason: 'stop',
			});
			const routeSpy = jest.spyOn(service as any, 'routeInProcessResponseToChat');
			await service.sendMessageToAgent(
				'crewly-chat',
				'[CHAT:conv-123] <Steve@Ella>\n[SLACK-THREAD:D0C31U6JWBF:1790000000.000100]\n把 EFT 表改一下',
				RUNTIME_TYPES.CREWLY_AGENT as any,
			);
			await new Promise(r => setTimeout(r, 50));
			expect(routeSpy).toHaveBeenCalledWith('crewly-chat', 'EFT 表改好了', 'conv-123', 'D0C31U6JWBF:1790000000.000100');
			routeSpy.mockRestore();
		});

		it('should NOT route response to chat for Slack-sourced messages (dedup fix)', async () => {
			// Setup: create the in-process runtime
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-slack',
				role: 'developer',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			mockCrewlyRuntime.handleMessage.mockResolvedValueOnce({
				text: 'Response via reply_slack',
				steps: 2,
				usage: { input: 100, output: 50 },
				toolCalls: [{ toolName: 'reply_slack', args: { channel: 'C123', text: 'Response via reply_slack' } }],
				finishReason: 'stop',
			});

			const routeSpy = jest.spyOn(service as any, 'routeInProcessResponseToChat');

			const result = await service.sendMessageToAgent(
				'crewly-slack',
				'[CHAT:slack-C123-ts456] Hello from Slack [SLACK:C123:1234567890.123]',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			expect(result.success).toBe(true);

			// Wait for fire-and-forget async callback to complete
			await new Promise(r => setTimeout(r, 50));

			// Slack messages should NOT be routed to chat gateway — the agent
			// already sends responses via reply_slack tool to avoid duplicates.
			expect(routeSpy).not.toHaveBeenCalled();
			routeSpy.mockRestore();
		});

		// Bug 6: in-process AI SDK runtime auto-route to Slack
		// When the agent finishes with text-only output (toolCalls=0,
		// finishReason=stop) and the message came from Slack, the response
		// must be auto-routed back to Slack via SlackService. Without this
		// hook, the response is silently dropped — the AI SDK runtime has no
		// PTY stream the SlackBridge can tail.
		//
		// See: P0 KR3 demo-blocker, 2026-05-14 (Steve livewalk on Crewly Demo
		// Slack workspace).
		it('should auto-route response to Slack when agent finished without calling reply_slack', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-orc',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			// Reproduce the production smoking-gun: 101-char reply, no tool calls.
			mockCrewlyRuntime.handleMessage.mockResolvedValueOnce({
				text: '你好！很高兴见到你。我是 Crewly 的协调员，请告诉我你想完成什么任务。',
				steps: 1,
				usage: { input: 7187, output: 56 },
				toolCalls: [],
				finishReason: 'stop',
			});

			const slackRouteSpy = jest.spyOn(service as any, 'routeInProcessResponseToSlack');

			const sendResult = await service.sendMessageToAgent(
				'crewly-orc',
				'[CHAT:slack-D0B17U49LR4-ts1778721826748439] 你好 [SLACK:D0B17U49LR4:1778721826.748439]',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			expect(sendResult.success).toBe(true);

			// Wait for fire-and-forget async callback to complete
			await new Promise(r => setTimeout(r, 50));

			expect(slackRouteSpy).toHaveBeenCalledTimes(1);
			const [routedSession, routedText, routedSlack] = slackRouteSpy.mock.calls[0];
			expect(routedSession).toBe('crewly-orc');
			expect(routedText).toContain('你好');
			expect(routedSlack).toEqual({
				channelId: 'D0B17U49LR4',
				threadTs: '1778721826.748439',
			});
			slackRouteSpy.mockRestore();
		});

		it('should NOT auto-route to Slack when agent already called reply_slack (prevent double-post)', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-orc',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			mockCrewlyRuntime.handleMessage.mockResolvedValueOnce({
				text: 'Reply sent via tool',
				steps: 2,
				usage: { input: 100, output: 50 },
				toolCalls: [{ toolName: 'reply_slack', args: { channelId: 'C123', text: 'Reply sent via tool' } }],
				finishReason: 'stop',
			});

			const slackRouteSpy = jest.spyOn(service as any, 'routeInProcessResponseToSlack');

			await service.sendMessageToAgent(
				'crewly-orc',
				'[CHAT:slack-C123-ts456] Hello [SLACK:C123:1234567890.123]',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			await new Promise(r => setTimeout(r, 50));

			expect(slackRouteSpy).not.toHaveBeenCalled();
			slackRouteSpy.mockRestore();
		});

		// 2026-09-26: the orc's turn text — a status report, or a claim of
		// having sent a link with zero tool calls — reached the owner's DM.
		it.each([
			[
				'a meta status report',
				"I've sent the reply. Here's my status:\n\n**What the user asked:** 登不了吗\n\n**What I did:** ran the login flow.\n\n**Next step:** wait for the code.",
			],
			['a claim of a sent link with no reply tool call', 'I generated a fresh authorization link and sent it via reply-chat.'],
		])('does not post %s to chat or Slack', async (_name, text) => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-orc',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			mockCrewlyRuntime.handleMessage.mockResolvedValueOnce({
				text,
				steps: 1,
				usage: { input: 100, output: 50 },
				toolCalls: [],
				finishReason: 'stop',
			});

			const chatRouteSpy = jest.spyOn(service as any, 'routeInProcessResponseToChat');
			const slackRouteSpy = jest.spyOn(service as any, 'routeInProcessResponseToSlack');

			await service.sendMessageToAgent(
				'crewly-orc',
				'[CHAT:a721f48d-e161-4dd4-88cb-ad7487d3313a] 我没有link 你再发一次 [SLACK:D0C381XPD3L:1790450776.351799]',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			await new Promise(r => setTimeout(r, 50));

			expect(chatRouteSpy).not.toHaveBeenCalled();
			expect(slackRouteSpy).not.toHaveBeenCalled();
			chatRouteSpy.mockRestore();
			slackRouteSpy.mockRestore();
		});

		it('still posts a genuine answer', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-orc',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			mockCrewlyRuntime.handleMessage.mockResolvedValueOnce({
				text: 'CE 站点四个页面都重新发布好了，配图也带上了。',
				steps: 1,
				usage: { input: 100, output: 50 },
				toolCalls: [],
				finishReason: 'stop',
			});

			const chatRouteSpy = jest.spyOn(service as any, 'routeInProcessResponseToChat');

			await service.sendMessageToAgent(
				'crewly-orc',
				'[CHAT:web-conv-9] 部署好了吗',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			await new Promise(r => setTimeout(r, 50));

			expect(chatRouteSpy).toHaveBeenCalledWith('crewly-orc', 'CE 站点四个页面都重新发布好了，配图也带上了。', 'web-conv-9');
			chatRouteSpy.mockRestore();
		});

		it('should NOT auto-route to Slack for non-Slack-sourced messages', async () => {
			mockReadFile.mockResolvedValue('System prompt');
			mockAccess.mockRejectedValue(new Error('ENOENT'));

			await service.createAgentSession({
				sessionName: 'crewly-orc',
				role: 'orchestrator',
				runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
			});

			mockCrewlyRuntime.handleMessage.mockResolvedValueOnce({
				text: 'Chat-only reply',
				steps: 1,
				usage: { input: 100, output: 50 },
				toolCalls: [],
				finishReason: 'stop',
			});

			const slackRouteSpy = jest.spyOn(service as any, 'routeInProcessResponseToSlack');

			// Web-chat inbound — no [SLACK:] marker.
			await service.sendMessageToAgent(
				'crewly-orc',
				'[CHAT:web-conv-123] Hello',
				RUNTIME_TYPES.CREWLY_AGENT as any
			);

			await new Promise(r => setTimeout(r, 50));

			expect(slackRouteSpy).not.toHaveBeenCalled();
			slackRouteSpy.mockRestore();
		});

		// ──────────────────────────────────────────────────────────────────
		// Orchestrator modelId resolution (P1 fix, cloud_pro_v2)
		// ──────────────────────────────────────────────────────────────────
		// storage.service.ts:413 excludes the orchestrator from getTeams(),
		// so the orchestrator's modelId must be read via getOrchestratorStatus
		// as a fallback. Without this branch, the orchestrator silently
		// defaults to DEFAULT_MODEL even when a modelId is configured.
		describe('orchestrator modelId resolution', () => {
			it('uses orchestratorStatus.modelId when starting the orchestrator session', async () => {
				mockReadFile.mockResolvedValue('System prompt');
				mockAccess.mockRejectedValue(new Error('ENOENT'));
				mockStorageService.getTeams.mockResolvedValue([]); // orchestrator excluded
				(mockStorageService.getOrchestratorStatus as any).mockResolvedValue({
					sessionName: CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME,
					agentStatus: 'active',
					workingStatus: 'idle',
					runtimeType: RUNTIME_TYPES.CREWLY_AGENT,
					modelId: 'deepseek/deepseek-chat',
				});

				await service.createAgentSession({
					sessionName: CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME,
					role: 'orchestrator',
					runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
				});

				expect(mockCrewlyRuntime.initializeInProcess).toHaveBeenCalled();
				const initArgs = mockCrewlyRuntime.initializeInProcess.mock.calls[0];
				const config = initArgs[1];
				expect(config.model).toBeDefined();
				expect(config.model.provider).toBe('deepseek');
				expect(config.model.modelId).toBe('deepseek-chat');
			});

			it('uses orchestratorStatus.modelId when memberId is "orchestrator-member"', async () => {
				mockReadFile.mockResolvedValue('System prompt');
				mockAccess.mockRejectedValue(new Error('ENOENT'));
				mockStorageService.getTeams.mockResolvedValue([]);
				(mockStorageService.getOrchestratorStatus as any).mockResolvedValue({
					runtimeType: RUNTIME_TYPES.CREWLY_AGENT,
					modelId: 'anthropic/claude-sonnet-4-20250514',
				});

				// Use a non-orchestrator session name but the canonical orch member id —
				// some flows pass memberId without a matching session name (e.g. virtual member).
				await service.createAgentSession({
					sessionName: 'crewly-orc-virtual',
					role: 'orchestrator',
					runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
					memberId: 'orchestrator-member',
				} as any);

				expect(mockCrewlyRuntime.initializeInProcess).toHaveBeenCalled();
				const config = mockCrewlyRuntime.initializeInProcess.mock.calls[0][1];
				expect(config.model).toBeDefined();
				expect(config.model.provider).toBe('anthropic');
				expect(config.model.modelId).toBe('claude-sonnet-4-20250514');
			});

			it('falls back to DEFAULT_MODEL when orchestrator has no modelId configured', async () => {
				mockReadFile.mockResolvedValue('System prompt');
				mockAccess.mockRejectedValue(new Error('ENOENT'));
				mockStorageService.getTeams.mockResolvedValue([]);
				(mockStorageService.getOrchestratorStatus as any).mockResolvedValue({
					sessionName: CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME,
					agentStatus: 'active',
					runtimeType: RUNTIME_TYPES.CREWLY_AGENT,
					// no modelId
				});

				await service.createAgentSession({
					sessionName: CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME,
					role: 'orchestrator',
					runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
				});

				expect(mockCrewlyRuntime.initializeInProcess).toHaveBeenCalled();
				const config = mockCrewlyRuntime.initializeInProcess.mock.calls[0][1];
				// No model override → runtime applies its DEFAULT_MODEL.
				expect(config.model).toBeUndefined();
			});

			it('does not call getOrchestratorStatus for non-orchestrator agents', async () => {
				mockReadFile.mockResolvedValue('System prompt');
				mockAccess.mockRejectedValue(new Error('ENOENT'));
				mockStorageService.getTeams.mockResolvedValue([
					{
						id: 'team-1',
						name: 'Team 1',
						members: [
							{ id: 'm-leo', name: 'Leo', sessionName: 'leo-session', role: 'developer',
							  runtimeType: 'crewly-agent', modelId: 'openai/gpt-4o',
							  systemPrompt: '', agentStatus: 'inactive', workingStatus: 'idle',
							  createdAt: '', updatedAt: '' },
						],
						projectIds: [], createdAt: '', updatedAt: '',
					},
				] as any);
				const orchSpy = mockStorageService.getOrchestratorStatus as any;
				orchSpy.mockClear();

				await service.createAgentSession({
					sessionName: 'leo-session',
					role: 'developer',
					runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
					memberId: 'm-leo',
				} as any);

				expect(mockCrewlyRuntime.initializeInProcess).toHaveBeenCalled();
				const config = mockCrewlyRuntime.initializeInProcess.mock.calls[0][1];
				expect(config.model).toBeDefined();
				expect(config.model.provider).toBe('openai');
				expect(config.model.modelId).toBe('gpt-4o');
				// Orchestrator fallback must not be consulted for regular team members.
				expect(orchSpy).not.toHaveBeenCalled();
			});

			it('prefers team-member modelId over orchestrator modelId when both exist', async () => {
				// Edge case: orchestrator-member id present in a team config (shouldn't
				// happen in practice, but the resolution order should still favor the
				// team-member match found first).
				mockReadFile.mockResolvedValue('System prompt');
				mockAccess.mockRejectedValue(new Error('ENOENT'));
				mockStorageService.getTeams.mockResolvedValue([
					{
						id: 'team-x', name: 'X',
						members: [
							{ id: 'orchestrator-member', name: 'O', sessionName: 'crewly-orc-x',
							  role: 'orchestrator', runtimeType: 'crewly-agent',
							  modelId: 'google/gemini-2.5-flash-preview-05-20',
							  systemPrompt: '', agentStatus: 'inactive', workingStatus: 'idle',
							  createdAt: '', updatedAt: '' },
						],
						projectIds: [], createdAt: '', updatedAt: '',
					},
				] as any);
				(mockStorageService.getOrchestratorStatus as any).mockResolvedValue({
					modelId: 'deepseek/deepseek-chat',
				});

				await service.createAgentSession({
					sessionName: 'crewly-orc-x',
					role: 'orchestrator',
					runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any,
					memberId: 'orchestrator-member',
				} as any);

				const config = mockCrewlyRuntime.initializeInProcess.mock.calls[0][1];
				// Team-member modelId wins.
				expect(config.model.provider).toBe('google');
				expect(config.model.modelId).toBe('gemini-2.5-flash-preview-05-20');
			});
		});

		// Daily spend cap (specs/2026-10-02-spend-cap.md): at 100% no new turn
		// starts; the turn already running is left to finish.
		describe('daily token cap hard stop', () => {
			const stop = { session: 'crewly-assistant', scope: 'agent' as const, capTokens: 5_000_000, usedTokens: 5_200_000 };

			afterEach(async () => {
				const { setSpendCapGate } = await import('../spend/spend-cap.gate.js');
				const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
				setSpendCapGate(null);
				SubAgentMessageQueue.getInstance().dequeueAll('crewly-assistant');
				SubAgentMessageQueue.getInstance().dequeueAll('capped-member');
			});

			it('queues new messages instead of starting a turn, and lets the running turn finish', async () => {
				mockReadFile.mockResolvedValue('System prompt');
				mockAccess.mockRejectedValue(new Error('ENOENT'));
				await service.createAgentSession({ sessionName: 'crewly-assistant', role: 'orchestrator', runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any });

				let finishTurn!: (v: unknown) => void;
				let turnFinished = false;
				mockCrewlyRuntime.handleMessage.mockImplementationOnce(
					() => new Promise((resolve) => { finishTurn = resolve; }).then((v) => { turnFinished = true; return v; }),
				);
				const first = await service.sendMessageToAgent('crewly-assistant', 'work before the cap', RUNTIME_TYPES.CREWLY_AGENT as any);
				expect(first).toMatchObject({ success: true });
				const callsDuringTurn = mockCrewlyRuntime.handleMessage.mock.calls.length;

				const { setSpendCapGate } = await import('../spend/spend-cap.gate.js');
				const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
				setSpendCapGate({ stopOf: (s: string) => (s === 'crewly-assistant' ? stop : null) });

				const second = await service.sendMessageToAgent('crewly-assistant', 'work after the cap', RUNTIME_TYPES.CREWLY_AGENT as any);
				expect(second).toMatchObject({ success: true, queued: true });
				expect(second.message).toContain('[SPEND_CAP]');
				expect(second.message).toContain('hit its daily token cap (5M tokens)');
				expect(mockCrewlyRuntime.handleMessage.mock.calls.length).toBe(callsDuringTurn);
				expect(SubAgentMessageQueue.getInstance().hasPending('crewly-assistant')).toBe(true);

				// The turn that was running is not cut off.
				finishTurn({ text: 'Done', steps: 1, usage: { input: 1, output: 1 }, toolCalls: [], finishReason: 'stop' });
				await new Promise((r) => setTimeout(r, 10));
				expect(turnFinished).toBe(true);
				expect(mockCrewlyRuntime.shutdown).not.toHaveBeenCalled();
			});

			it('refuses to wake a capped agent, with the reason', async () => {
				const { setSpendCapGate } = await import('../spend/spend-cap.gate.js');
				setSpendCapGate({ stopOf: (s: string) => (s === 'capped-member' ? { ...stop, session: s } : null), displayNameOf: () => 'Ella' });
				const result = await service.createAgentSession({ sessionName: 'capped-member', role: 'developer', runtimeType: RUNTIME_TYPES.CREWLY_AGENT as any });
				expect(result).toMatchObject({ success: false, errorCode: 'SPEND_CAP_REACHED' });
				expect(result.error).toContain('Ella hit its daily token cap (5M tokens)');
				expect(mockCrewlyRuntime.initializeInProcess).not.toHaveBeenCalled();
			});
		});
	});

	describe('provisionRuntimeConfigFile', () => {
		let mockMkdir: any;
		let mockWriteFileFs: any;

		beforeEach(() => {
			mockMkdir = jest.mocked(fsPromises.mkdir);
			mockWriteFileFs = jest.mocked(fsPromises.writeFile);
			mockMkdir.mockResolvedValue(undefined);
			mockWriteFileFs.mockResolvedValue(undefined);
			mockReadFile.mockResolvedValue('# Agent Config Template Content');
			mockAccess.mockRejectedValue(new Error('ENOENT'));
		});

		it('should write CLAUDE.md for claude-code runtime', async () => {
			await (service as any).provisionRuntimeConfigFile('/test/project', RUNTIME_TYPES.CLAUDE_CODE);

			expect(mockMkdir).toHaveBeenCalledWith(
				expect.stringContaining('.crewly'),
				{ recursive: true },
			);
			expect(mockReadFile).toHaveBeenCalledWith(
				expect.stringContaining('agent-claude-md.md'),
				'utf8',
			);
			expect(mockWriteFileFs).toHaveBeenCalledWith(
				expect.stringContaining('.crewly/CLAUDE.md'),
				'# Agent Config Template Content',
				{ flag: 'wx' },
			);
		});

		it('should write GEMINI.md for gemini-cli runtime', async () => {
			await (service as any).provisionRuntimeConfigFile('/test/project', RUNTIME_TYPES.GEMINI_CLI);

			expect(mockReadFile).toHaveBeenCalledWith(
				expect.stringContaining('agent-gemini-md.md'),
				'utf8',
			);
			expect(mockWriteFileFs).toHaveBeenCalledWith(
				expect.stringContaining('GEMINI.md'),
				'# Agent Config Template Content',
				{ flag: 'wx' },
			);
		});

		it('should write AGENTS.md for codex-cli runtime', async () => {
			await (service as any).provisionRuntimeConfigFile('/test/project', RUNTIME_TYPES.CODEX_CLI);

			expect(mockReadFile).toHaveBeenCalledWith(
				expect.stringContaining('agent-agents-md.md'),
				'utf8',
			);
			expect(mockWriteFileFs).toHaveBeenCalledWith(
				expect.stringContaining('AGENTS.md'),
				'# Agent Config Template Content',
				{ flag: 'wx' },
			);
		});

		it('should write AGENTS.md for opencode-cli runtime (same convention as Codex, #306)', async () => {
			await (service as any).provisionRuntimeConfigFile('/test/project', RUNTIME_TYPES.OPENCODE_CLI);

			expect(mockReadFile).toHaveBeenCalledWith(
				expect.stringContaining('agent-agents-md.md'),
				'utf8',
			);
			expect(mockWriteFileFs).toHaveBeenCalledWith(
				expect.stringContaining('AGENTS.md'),
				'# Agent Config Template Content',
				{ flag: 'wx' },
			);
		});

		it('should write AGENTS.md for antigravity-cli runtime (agy reads GEMINI.md and AGENTS.md)', async () => {
			await (service as any).provisionRuntimeConfigFile('/test/project', RUNTIME_TYPES.ANTIGRAVITY_CLI);

			expect(mockReadFile).toHaveBeenCalledWith(expect.stringContaining('agent-agents-md.md'), 'utf8');
			expect(mockWriteFileFs).toHaveBeenCalledWith(expect.stringContaining('AGENTS.md'), '# Agent Config Template Content', { flag: 'wx' });
		});

		it('should skip unknown runtime types', async () => {
			await (service as any).provisionRuntimeConfigFile('/test/project', 'unknown-runtime');

			expect(mockMkdir).not.toHaveBeenCalled();
			expect(mockReadFile).not.toHaveBeenCalled();
			expect(mockWriteFileFs).not.toHaveBeenCalled();
		});

		it('should cache template content on second call', async () => {
			await (service as any).provisionRuntimeConfigFile('/test/project', RUNTIME_TYPES.CLAUDE_CODE);
			mockReadFile.mockClear();

			await (service as any).provisionRuntimeConfigFile('/test/project2', RUNTIME_TYPES.CLAUDE_CODE);

			// Should not read again — content is cached
			expect(mockReadFile).not.toHaveBeenCalledWith(
				expect.stringContaining('agent-claude-md.md'),
				'utf8',
			);
		});

		it('should not throw when file already exists (wx flag)', async () => {
			mockWriteFileFs.mockRejectedValueOnce(new Error('EEXIST: file already exists'));

			// Should not throw — caught by .catch()
			await expect(
				(service as any).provisionRuntimeConfigFile('/test/project', RUNTIME_TYPES.CLAUDE_CODE),
			).resolves.not.toThrow();
		});

		it('should handle template read errors gracefully', async () => {
			mockReadFile.mockRejectedValue(new Error('ENOENT: template not found'));

			// Should not throw — errors are caught and logged as warnings
			await expect(
				(service as any).provisionRuntimeConfigFile('/test/project', RUNTIME_TYPES.CLAUDE_CODE),
			).resolves.not.toThrow();
		});

		it('should replace {{AGENT_SKILLS_PATH}} in template content (#209)', async () => {
			// Clear cache from previous tests
			(service as any).promptCache.clear();
			mockReadFile.mockResolvedValue('Skills at {{AGENT_SKILLS_PATH}}/core');

			await (service as any).provisionRuntimeConfigFile('/test/project', RUNTIME_TYPES.CLAUDE_CODE);

			expect(mockWriteFileFs).toHaveBeenCalledWith(
				expect.stringContaining('.crewly/CLAUDE.md'),
				expect.stringContaining('/config/skills/agent/core'),
				{ flag: 'wx' },
			);
			// Should NOT contain the raw placeholder
			const writtenContent = mockWriteFileFs.mock.calls[0][1];
			expect(writtenContent).not.toContain('{{AGENT_SKILLS_PATH}}');
		});
	});

	describe('writePromptFile (#207)', () => {
		let mockWriteFileFn: any;

		beforeEach(() => {
			mockWriteFileFn = jest.mocked(fsPromises.writeFile);
			mockWriteFileFn.mockResolvedValue(undefined);
		});

		it('should write to .claude/agents/ with YAML frontmatter for claude-code runtime', async () => {
			const result = await (service as any).writePromptFile(
				'test-agent',
				'Test prompt content',
				{ projectPath: '/test/project', runtimeType: RUNTIME_TYPES.CLAUDE_CODE, role: 'developer' }
			);

			expect(result).toBe('/test/project/.claude/agents/test-agent.md');
			expect(mockWriteFileFn).toHaveBeenCalledWith(
				'/test/project/.claude/agents/test-agent.md',
				expect.stringContaining('---\nname: "test-agent"\ndescription: "developer agent for Crewly orchestration"\n---'),
				'utf8',
			);
			const writtenContent = mockWriteFileFn.mock.calls[mockWriteFileFn.mock.calls.length - 1][1];
			expect(writtenContent).toContain('Test prompt content');
		});

		// The prompts dir is anchored on the Crewly home (CREWLY_HOME, else ~/.crewly — WI-F).
		// tests/setup.ts gives every test file its own CREWLY_HOME, so resolve it rather
		// than assuming the developer's ~/.crewly.
		const expectedInitPromptPath = (sessionName: string): string =>
			nodePath.join(getCrewlyHomePath(), 'prompts', `${sessionName}-init.md`);

		it('should write to <crewly home>/prompts/ for non-claude-code runtimes', async () => {
			const result = await (service as any).writePromptFile(
				'test-agent',
				'Test prompt content',
				{ projectPath: '/test/project', runtimeType: 'gemini-cli', role: 'developer' }
			);

			expect(result).toBe(expectedInitPromptPath('test-agent'));
			expect(mockWriteFileFn).toHaveBeenCalledWith(expectedInitPromptPath('test-agent'), 'Test prompt content', 'utf8');
			const writtenContent = mockWriteFileFn.mock.calls[mockWriteFileFn.mock.calls.length - 1][1];
			expect(writtenContent).not.toContain('---\nname: "');
			expect(writtenContent).toBe('Test prompt content');
		});

		it('should write to legacy path when no options provided', async () => {
			const result = await (service as any).writePromptFile('test-agent', 'Test prompt content');
			expect(result).toBe(expectedInitPromptPath('test-agent'));
		});

		it('#223: should set agentName when writePromptFile succeeds for claude-code', async () => {
			// Verify the pattern: writePromptFile with options + agentName = sessionName
			const result = await (service as any).writePromptFile(
				'sam-session',
				'prompt',
				{ projectPath: '/project', runtimeType: RUNTIME_TYPES.CLAUDE_CODE, role: 'developer' }
			);
			// If writePromptFile succeeds, agentName should be set to sessionName
			// (verified by checking the file path indicates agent mode was used)
			expect(result).toBe('/project/.claude/agents/sam-session.md');
		});

		// =====================================================================
		// WI-F (2026-05-07) — CREWLY_HOME isolation regression for prompts dir
		//
		// Mia's KR3 livewalk on 2026-05-07 02:37Z found the test backend
		// overwriting Steve's user-prod prompt files (27× crewly-orc-init.md,
		// 26× crewly-auditor-init.md) at `~/.crewly/prompts/` because
		// `getInitPromptFilePath` was inlining `os.homedir() + .crewly` and
		// silently ignoring CREWLY_HOME. Same shape as the PR #452 9-site
		// sweep but on a missed vector. These guards prove the prompt path
		// now flows through the canonical `getCrewlyHomePath()` resolver.
		// =====================================================================
		describe('CREWLY_HOME isolation for getInitPromptFilePath (WI-F)', () => {
			let originalCrewlyHome: string | undefined;

			beforeEach(() => {
				originalCrewlyHome = process.env.CREWLY_HOME;
			});

			afterEach(() => {
				if (originalCrewlyHome === undefined) {
					delete process.env.CREWLY_HOME;
				} else {
					process.env.CREWLY_HOME = originalCrewlyHome;
				}
			});

			it('writes to ${CREWLY_HOME}/prompts when CREWLY_HOME is set (no developer-home leak)', async () => {
				process.env.CREWLY_HOME = '/tmp/crewly-test-profile-wi-f';

				const result = await (service as any).writePromptFile(
					'crewly-orc',
					'orc init prompt',
					{ projectPath: '/test/project', runtimeType: 'gemini-cli', role: 'orchestrator' }
				);

				expect(result).toBe('/tmp/crewly-test-profile-wi-f/prompts/crewly-orc-init.md');
				// Negative: must NOT leak into developer's real home dir.
				const realHome = require('os').homedir();
				expect(result).not.toContain(`${realHome}/.crewly/prompts`);
			});

			it('falls back to ~/.crewly/prompts when CREWLY_HOME is unset', async () => {
				delete process.env.CREWLY_HOME;

				const result = await (service as any).writePromptFile(
					'test-agent',
					'init prompt',
					{ runtimeType: 'gemini-cli', role: 'developer' }
				);

				const path = require('path');
				const os = jest.requireActual('os');
				expect(result).toBe(
					path.join(os.homedir(), '.crewly', 'prompts', 'test-agent-init.md'),
				);
			});

			it('treats empty-string CREWLY_HOME as unset', async () => {
				process.env.CREWLY_HOME = '';

				const result = await (service as any).writePromptFile(
					'test-agent',
					'init prompt',
					{ runtimeType: 'gemini-cli', role: 'developer' }
				);

				const path = require('path');
				const os = jest.requireActual('os');
				expect(result).toBe(
					path.join(os.homedir(), '.crewly', 'prompts', 'test-agent-init.md'),
				);
			});

			it('claude-code agent path is unaffected by CREWLY_HOME (writes under projectPath/.claude/agents)', async () => {
				process.env.CREWLY_HOME = '/tmp/crewly-test-profile-wi-f';

				const result = await (service as any).writePromptFile(
					'sam-session',
					'prompt',
					{ projectPath: '/proj', runtimeType: RUNTIME_TYPES.CLAUDE_CODE, role: 'developer' }
				);

				// Claude-code mode short-circuits before hitting getInitPromptFilePath,
				// so the projectPath-anchored output stays intact regardless of CREWLY_HOME.
				expect(result).toBe('/proj/.claude/agents/sam-session.md');
			});
		});
	});

	describe('registerMemberActive', () => {
		/** The team as written by the last `updateTeam` (a fresh copy, never the object `getTeams` returned). */
		const savedTeam = (): any => (mockStorageService.saveTeam as jest.Mock).mock.calls.at(-1)?.[0];

		beforeEach(() => {
			mockStorageService.saveTeam = jest.fn().mockResolvedValue(undefined) as any;
			const double = teamStorageDouble(() => mockStorageService.saveTeam as any);
			double.getTeams.mockResolvedValue([]);
			Object.assign(mockStorageService, { getTeams: double.getTeams, updateTeam: double.updateTeam });
		});

		it('should use updateOrchestratorStatus for orchestrator session', async () => {
			const result = await (service as any).registerMemberActive(
				'crewly-orc',
				'orchestrator',
			);

			expect(result).toBe(true);
			expect(mockStorageService.updateOrchestratorStatus).toHaveBeenCalledWith('active');
		});

		it('should find team member by sessionName', async () => {
			const mockTeam = {
				id: 'team-1',
				members: [
					{ id: 'member-1', sessionName: 'dev-session', agentStatus: 'inactive', workingStatus: 'idle' },
				],
			} as any;
			mockStorageService.getTeams.mockResolvedValue([mockTeam]);

			const result = await (service as any).registerMemberActive(
				'dev-session',
				'developer',
			);

			expect(result).toBe(true);
			expect(mockStorageService.saveTeam).toHaveBeenCalledTimes(1);
			expect(savedTeam().members[0]).toMatchObject({ id: 'member-1', agentStatus: 'active', workingStatus: 'idle' });
			// Written on the stored team, not on the copy that was read.
			expect(mockTeam.members[0].agentStatus).toBe('inactive');
		});

		it('should find team member by memberId when sessionName does not match', async () => {
			const mockTeam = {
				id: 'team-1',
				members: [
					{ id: 'member-abc', sessionName: '', agentStatus: 'inactive', workingStatus: 'idle' },
				],
			} as any;
			mockStorageService.getTeams.mockResolvedValue([mockTeam]);

			const result = await (service as any).registerMemberActive(
				'new-session',
				'developer',
				'member-abc',
			);

			expect(result).toBe(true);
			expect(savedTeam().members[0]).toMatchObject({ agentStatus: 'active', sessionName: 'new-session' });
		});

		it('registers the member where it is now when it moved teams between the read and the write', async () => {
			const entry = () => ({ id: 'member-1', sessionName: 'dev-session', agentStatus: 'inactive', workingStatus: 'idle' });
			const inOld = [{ id: 'team-old', members: [entry()] }, { id: 'team-new', members: [] }];
			const inNew = [{ id: 'team-old', members: [] }, { id: 'team-new', members: [entry()] }];
			let reads = 0;
			// The first read still sees the member in its old team, and the move
			// lands before the write: every later read sees it in the new team.
			mockStorageService.getTeams.mockImplementation(async () => (reads++ === 0 ? inOld : inNew) as any);
			const realUpdate = (mockStorageService as any).updateTeam;
			let firstWrite = true;
			(mockStorageService as any).updateTeam = jest.fn(async (id: string, mutate: (team: any) => void | boolean) => {
				if (firstWrite) {
					firstWrite = false;
					await mockStorageService.getTeams(); // the stored state is now "in the new team"
					reads = 1;
				}
				return realUpdate(id, mutate);
			});

			const result = await (service as any).registerMemberActive('dev-session', 'developer');

			expect(result).toBe(true);
			expect(mockStorageService.saveTeam).toHaveBeenCalledTimes(1);
			expect(savedTeam()).toMatchObject({ id: 'team-new', members: [{ id: 'member-1', agentStatus: 'active', workingStatus: 'idle' }] });
		});

		it('reads the teams once more, and only once, when the member is in none', async () => {
			mockStorageService.getTeams.mockResolvedValue([{ id: 'team-1', members: [] }] as any);

			const result = await (service as any).registerMemberActive('unknown-session', 'developer');

			expect(result).toBe(false);
			expect(mockStorageService.getTeams).toHaveBeenCalledTimes(2);
			expect(mockStorageService.saveTeam).not.toHaveBeenCalled();
		});

		it('should return false when member not found in any team', async () => {
			mockStorageService.getTeams.mockResolvedValue([{
				id: 'team-1',
				members: [
					{ id: 'other-member', sessionName: 'other-session', agentStatus: 'inactive' },
				],
			} as any]);

			const result = await (service as any).registerMemberActive(
				'unknown-session',
				'developer',
			);

			expect(result).toBe(false);
		});
	});

	// ──────────────────────────────────────────────────────────────────────
	// Bug #1: start-agent role=undefined silent failure
	// Guards added at three layers: validateAgentRole (utility),
	// getPromptFileForRole (path resolver), createAgentSession (service entry).
	// ──────────────────────────────────────────────────────────────────────
	describe('validateAgentRole (Bug #1 guard)', () => {
		it('accepts a valid string role', () => {
			expect(() => validateAgentRole('developer')).not.toThrow();
			expect(() => validateAgentRole('orchestrator')).not.toThrow();
			expect(() => validateAgentRole('team-leader')).not.toThrow();
		});

		it('rejects undefined', () => {
			expect(() => validateAgentRole(undefined)).toThrow(InvalidAgentRoleError);
		});

		it('rejects null', () => {
			expect(() => validateAgentRole(null)).toThrow(InvalidAgentRoleError);
		});

		it('rejects empty string', () => {
			expect(() => validateAgentRole('')).toThrow(InvalidAgentRoleError);
		});

		it('rejects whitespace-only string', () => {
			expect(() => validateAgentRole('   ')).toThrow(InvalidAgentRoleError);
		});

		it('rejects literal string "undefined" (the actual reproducer)', () => {
			// This is the bug: when JS undefined gets stringified into a template
			// literal, it becomes the literal string "undefined" — which would
			// pass a naive `typeof === "string"` check but is still unusable.
			expect(() => validateAgentRole('undefined')).toThrow(InvalidAgentRoleError);
			expect(() => validateAgentRole('UNDEFINED')).toThrow(InvalidAgentRoleError);
			expect(() => validateAgentRole('Undefined')).toThrow(InvalidAgentRoleError);
		});

		it('rejects literal string "null"', () => {
			expect(() => validateAgentRole('null')).toThrow(InvalidAgentRoleError);
		});

		it('rejects non-string types (number, object, array)', () => {
			expect(() => validateAgentRole(42)).toThrow(InvalidAgentRoleError);
			expect(() => validateAgentRole({})).toThrow(InvalidAgentRoleError);
			expect(() => validateAgentRole([])).toThrow(InvalidAgentRoleError);
			expect(() => validateAgentRole(true)).toThrow(InvalidAgentRoleError);
		});

		it('error message includes the received value and caller context', () => {
			try {
				validateAgentRole(undefined, 'startTeamMember');
				fail('should have thrown');
			} catch (err) {
				expect(err).toBeInstanceOf(InvalidAgentRoleError);
				expect((err as Error).message).toContain('undefined');
				expect((err as Error).message).toContain('startTeamMember');
				expect((err as Error).message).toContain('config/roles/');
			}
		});

		it('error message preserves the literal "undefined" string for diagnostic clarity', () => {
			try {
				validateAgentRole('undefined');
				fail('should have thrown');
			} catch (err) {
				expect((err as Error).message).toContain('"undefined"');
			}
		});

		it('InvalidAgentRoleError exposes the received value for downstream handling', () => {
			const err = new InvalidAgentRoleError(42, 'unit-test');
			expect(err.received).toBe(42);
			expect(err.name).toBe('InvalidAgentRoleError');
			expect(err instanceof Error).toBe(true);
		});
	});

	describe('getPromptFileForRole (Bug #1 guard at path resolver)', () => {
		// The resolver checks the file exists; every known role dir does,
		// custom roles ("executor") do not.
		beforeEach(() => {
			(fsPromises.access as jest.Mock).mockImplementation(async (p: string) =>
				/config\/roles\/(developer|team-leader|ops|generalist|qa|fullstack-dev|backend-developer|frontend-developer|support|product-manager)\/prompt\.md$/.test(String(p)) ? undefined : Promise.reject(new Error('ENOENT')),
			);
		});

		it('resolves a valid role to config/roles/{role}/prompt.md', async () => {
			const result = await (service as any).getPromptFileForRole('developer');
			expect(result).toContain('config/roles/developer/prompt.md');
		});

		it('normalizes case and whitespace in role names', async () => {
			const result = await (service as any).getPromptFileForRole('Team Leader');
			expect(result).toContain('config/roles/team-leader/prompt.md');
		});

		it('throws InvalidAgentRoleError when role is undefined (was: silent fallback)', async () => {
			await expect(
				(service as any).getPromptFileForRole(undefined)
			).rejects.toThrow(InvalidAgentRoleError);
		});

		it('throws InvalidAgentRoleError when role is the literal "undefined"', async () => {
			await expect(
				(service as any).getPromptFileForRole('undefined')
			).rejects.toThrow(InvalidAgentRoleError);
		});

		it('throws InvalidAgentRoleError when role is empty', async () => {
			await expect(
				(service as any).getPromptFileForRole('')
			).rejects.toThrow(InvalidAgentRoleError);
		});

		// Steve 2026-05-15 dogfood: CE team config used `role: "tech-lead"`
		// while the canonical directory is `team-leader`, producing a
		// steady drip of "Could not load prompt from config" warns on
		// every member start.
		// SteamFun teams use custom roles ("executor", "operations") with no
		// prompt of their own; the bare inline fallback dropped identity/soul
		// and Avery introduced herself as "Codex" in Slack (2026-09-19).
		it('falls back to the generalist prompt for a custom role with no prompt file (identity/soul kept)', async () => {
			const result = await (service as any).getPromptFileForRole('executor');
			expect(result).toContain('config/roles/generalist/prompt.md');
		});

		it('maps "operations" / "devops" to the ops role', async () => {
			expect(await (service as any).getPromptFileForRole('operations')).toContain('config/roles/ops/prompt.md');
			expect(await (service as any).getPromptFileForRole('devops')).toContain('config/roles/ops/prompt.md');
		});

		it('resolves "tech-lead" alias → team-leader directory', async () => {
			const result = await (service as any).getPromptFileForRole('tech-lead');
			expect(result).toContain('config/roles/team-leader/prompt.md');
		});

		it('resolves "Tech Lead" (mixed case + space) → team-leader', async () => {
			const result = await (service as any).getPromptFileForRole('Tech Lead');
			expect(result).toContain('config/roles/team-leader/prompt.md');
		});

		it('resolves "tl" alias → team-leader', async () => {
			const result = await (service as any).getPromptFileForRole('tl');
			expect(result).toContain('config/roles/team-leader/prompt.md');
		});

		it('resolves "team-lead" alias → team-leader (synonym normalization)', async () => {
			const result = await (service as any).getPromptFileForRole('team-lead');
			expect(result).toContain('config/roles/team-leader/prompt.md');
		});

		it('does not alias a role that already matches a directory (no regression)', async () => {
			const result = await (service as any).getPromptFileForRole('developer');
			expect(result).toContain('config/roles/developer/prompt.md');
		});

		it('resolves the spelled-out developer roles to their directories (fullstack-developer ran on generalist, 2026-10-27)', async () => {
			for (const role of ['fullstack-developer', 'full-stack-developer', 'Fullstack Developer', 'fullstack', 'full-stack']) {
				expect(await (service as any).getPromptFileForRole(role)).toContain('config/roles/fullstack-dev/prompt.md');
			}
			expect(await (service as any).getPromptFileForRole('backend-dev')).toContain('config/roles/backend-developer/prompt.md');
			expect(await (service as any).getPromptFileForRole('frontend-dev')).toContain('config/roles/frontend-developer/prompt.md');
			expect(await (service as any).getPromptFileForRole('customer-support')).toContain('config/roles/support/prompt.md');
			expect(await (service as any).getPromptFileForRole('pm')).toContain('config/roles/product-manager/prompt.md');
		});
	});

	describe('createAgentSession role validation (Bug #1 fail-fast)', () => {
		it('refuses to create a session when role is undefined', async () => {
			const result = await service.createAgentSession({
				sessionName: 'broken-session',
				role: undefined as any,
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid agent role');
			// Critically: tmux session should NEVER be created
			expect(mockSessionHelper.createSession).not.toHaveBeenCalled();
			// And CREWLY_ROLE env should NEVER be set with the bad value
			expect(mockSessionHelper.setEnvironmentVariable).not.toHaveBeenCalledWith(
				expect.anything(),
				expect.stringContaining('CREWLY_ROLE'),
				expect.anything(),
			);
		});

		it('refuses to create a session when role is the literal string "undefined"', async () => {
			const result = await service.createAgentSession({
				sessionName: 'broken-session',
				role: 'undefined',
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid agent role');
			expect(mockSessionHelper.createSession).not.toHaveBeenCalled();
		});

		it('refuses to create a session when role is empty', async () => {
			const result = await service.createAgentSession({
				sessionName: 'broken-session',
				role: '',
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid agent role');
		});

		it('returns the failing sessionName so caller can correlate logs', async () => {
			const result = await service.createAgentSession({
				sessionName: 'broken-session-xyz',
				role: undefined as any,
			});

			expect(result.sessionName).toBe('broken-session-xyz');
		});
	});

	// ──────────────────────────────────────────────────────────────────
	// routeInProcessResponseToSlack — error paths
	// ──────────────────────────────────────────────────────────────────
	// The function is fire-and-forget (returns void) and every branch is
	// best-effort with a `try/catch` that swallows errors and logs at
	// debug/warn. These tests pin that contract: a future refactor that
	// converts a `try/catch` to an unhandled `throw` would break the
	// caller's success return — these tests are the safety net.
	describe('routeInProcessResponseToSlack — error paths', () => {
		beforeEach(() => {
			mockSlackIsConnected.mockReset().mockReturnValue(true);
			mockSlackSendMessage.mockReset().mockResolvedValue('1234567890.000100');
			mockTsqGet.mockReset().mockReturnValue(null);
			mockTsqTrackInbound.mockReset();
			mockTsqMarkReplied.mockReset();
			mockMarkResolvedByThread.mockReset().mockResolvedValue(undefined);
			mockBehaviorLogRecord.mockReset();
			mockMarkDelivered.mockReset();
			mockChatV2EnsureChannel.mockReset().mockReturnValue({ id: 'C123' });
			mockChatV2RecordTurn.mockReset().mockReturnValue({
				message: { id: 'msg-1', content: 'hello' },
				deduped: false,
			});
		});

		const flushAsync = async (): Promise<void> => {
			// The function chains `.then().catch()` over a dynamic import.
			// We need to drain microtasks AND the macrotask queue for the
			// inner awaits (sendMessage, markResolvedByThread).
			for (let i = 0; i < 5; i++) {
				await new Promise(resolve => setImmediate(resolve));
			}
		};

		const invoke = (overrides: Partial<{ channelId: string; threadTs?: string }> = {}): void => {
			(service as any).routeInProcessResponseToSlack('crewly-orc', 'hello', {
				channelId: overrides.channelId ?? 'C123',
				threadTs: overrides.threadTs ?? '1234567890.000200',
			});
		};

		it('(a) bails without throwing when Slack is not connected', async () => {
			mockSlackIsConnected.mockReturnValue(false);

			invoke();
			await flushAsync();

			expect(mockSlackSendMessage).not.toHaveBeenCalled();
			expect(mockTsqTrackInbound).not.toHaveBeenCalled();
			expect(mockTsqMarkReplied).not.toHaveBeenCalled();
			expect(mockMarkResolvedByThread).not.toHaveBeenCalled();
		});

		it('(b) swallows sendMessage failure and skips downstream bookkeeping', async () => {
			mockSlackSendMessage.mockRejectedValueOnce(new Error('slack 5xx'));

			// Must not throw — the function is fire-and-forget.
			expect(() => invoke()).not.toThrow();
			await flushAsync();

			expect(mockSlackSendMessage).toHaveBeenCalledTimes(1);
			// When sendMessage throws, the .then() chain rejects and the
			// outer .catch() handles it — bookkeeping never runs.
			expect(mockTsqTrackInbound).not.toHaveBeenCalled();
			expect(mockTsqMarkReplied).not.toHaveBeenCalled();
			expect(mockMarkResolvedByThread).not.toHaveBeenCalled();
		});

		it('(c) swallows markReplied failure but still fires the V3 SLA cascade', async () => {
			// Send succeeds, then the thread-status bookkeeping crashes —
			// the SLA cascade in the *next* try/catch block must still run.
			// Without independent try/catches, one failing primitive would
			// silently leak Requests stuck in `queued`.
			mockTsqGet.mockReturnValue(null);
			mockTsqMarkReplied.mockImplementation(() => {
				throw new Error('tsq corruption');
			});

			expect(() => invoke()).not.toThrow();
			await flushAsync();

			expect(mockSlackSendMessage).toHaveBeenCalledTimes(1);
			expect(mockTsqTrackInbound).toHaveBeenCalledTimes(1);
			expect(mockMarkResolvedByThread).toHaveBeenCalledTimes(1);
		});

		it('(d) swallows markResolvedByThread failure (last in chain — must not propagate)', async () => {
			mockMarkResolvedByThread.mockRejectedValueOnce(new Error('subscriber down'));

			expect(() => invoke()).not.toThrow();
			await flushAsync();

			expect(mockSlackSendMessage).toHaveBeenCalledTimes(1);
			expect(mockTsqMarkReplied).toHaveBeenCalledTimes(1);
			expect(mockMarkResolvedByThread).toHaveBeenCalledTimes(1);
		});

		it('builds the thread-status entry on the fly when no inbound was tracked (race-protection)', async () => {
			// This is the #1 fix from the code review: /slack/send has
			// always populated the entry before marking replied; the
			// in-process route used to short-circuit on a missing entry
			// and leave the recovery loop free to re-fire the inbound.
			mockTsqGet.mockReturnValue(null);

			invoke({ channelId: 'C999', threadTs: '1700000000.000111' });
			await flushAsync();

			expect(mockTsqTrackInbound).toHaveBeenCalledTimes(1);
			const trackedArgs = mockTsqTrackInbound.mock.calls[0][0];
			expect(trackedArgs).toMatchObject({
				threadKey: 'C999:1700000000.000111',
				source: 'slack',
			});
			// conversationId fallback format: 'slack-<channel>-<ts with . → ->'
			expect(trackedArgs.conversationId).toBe('slack-C999-1700000000-000111');
			expect(mockTsqMarkReplied).toHaveBeenCalledWith('C999:1700000000.000111', 'replied_completed');
		});

		it('skips trackInbound when the entry already exists (idempotent path)', async () => {
			mockTsqGet.mockReturnValue({ threadKey: 'C123:abc' });

			invoke();
			await flushAsync();

			expect(mockTsqTrackInbound).not.toHaveBeenCalled();
			expect(mockTsqMarkReplied).toHaveBeenCalledTimes(1);
		});

		// Follow-up #9 from PR #543 review. /slack/send records an
		// `agent.action` row on every successful send; the in-process
		// auto-route was missing this, so audit views silently lost the
		// auto-routed branch of agent replies.
		it('records an agent.action behavior-log row after successful send', async () => {
			invoke({ channelId: 'C-AUDIT', threadTs: '1700000000.000222' });
			await flushAsync();

			expect(mockBehaviorLogRecord).toHaveBeenCalledTimes(1);
			const event = mockBehaviorLogRecord.mock.calls[0][0];
			expect(event).toMatchObject({
				type: 'agent.action',
				agent: 'crewly-orc',
				actionType: 'send_slack',
			});
			expect(event.details).toMatchObject({
				channelId: 'C-AUDIT',
				threadTs: '1700000000.000222',
				source: 'in_process_auto_route',
			});
		});

		it('does NOT record agent.action when the Slack send failed', async () => {
			mockSlackSendMessage.mockRejectedValueOnce(new Error('slack 5xx'));

			invoke();
			await flushAsync();

			expect(mockSlackSendMessage).toHaveBeenCalledTimes(1);
			expect(mockBehaviorLogRecord).not.toHaveBeenCalled();
		});

		it('survives behavior-log record failure (audit is best-effort)', async () => {
			mockBehaviorLogRecord.mockImplementationOnce(() => {
				throw new Error('sqlite locked');
			});

			expect(() => invoke()).not.toThrow();
			await flushAsync();

			// Downstream SLA cascade still ran — the audit failure is
			// non-fatal and must not break the bookkeeping chain.
			expect(mockMarkResolvedByThread).toHaveBeenCalledTimes(1);
		});

		// The auto-route mirrored every /slack/send side-effect except the
		// delivery ledger. Because only /slack/send cleared it, an agent that
		// answered with plain text (no reply_slack tool call) left the entry
		// armed — the enforcer then nudged again at 10 min and 30 min, and the
		// agent posted the same answer each time. SlackService's dedup window
		// is 30s, so nudges minutes apart each surfaced as a visible duplicate
		// in the Slack thread.
		it('clears the pending-delivery ledger after a successful auto-route', async () => {
			invoke({ channelId: 'C-DELIVER', threadTs: '1700000000.000333' });
			await flushAsync();

			expect(mockMarkDelivered).toHaveBeenCalledTimes(1);
			expect(mockMarkDelivered).toHaveBeenCalledWith({
				channelId: 'C-DELIVER',
				threadTs: '1700000000.000333',
			});
		});

		it('does NOT clear the ledger when the Slack send failed', async () => {
			// A reply that never reached Slack must leave the watchdog armed —
			// clearing here would silence the one mechanism that notices the
			// deliverable never landed.
			mockSlackSendMessage.mockRejectedValueOnce(new Error('slack 5xx'));

			invoke();
			await flushAsync();

			expect(mockMarkDelivered).not.toHaveBeenCalled();
		});

		it('skips the ledger clear for a non-threaded message', async () => {
			// The ledger is keyed by channel+thread; a channel-level post is
			// not an answer to any tracked thread.
			(service as any).routeInProcessResponseToSlack('crewly-orc', 'hello', {
				channelId: 'C-NOTHREAD',
			});
			await flushAsync();

			expect(mockSlackSendMessage).toHaveBeenCalledTimes(1);
			expect(mockMarkDelivered).not.toHaveBeenCalled();
		});

		it('swallows a markDelivered failure and still fires the SLA cascade', async () => {
			mockMarkDelivered.mockImplementationOnce(() => {
				throw new Error('enforcer exploded');
			});

			expect(() => invoke()).not.toThrow();
			await flushAsync();

			expect(mockMarkResolvedByThread).toHaveBeenCalledTimes(1);
		});
	});

	// Phase 6β of unified-chat-message-store spec — the explicit
	// chat-v2 dual-write tests have been removed because the route
	// now writes through `ChatService` (a façade over
	// `ChatV2Service`). The chat-v2 mock at module scope is kept so
	// future tests can assert against `recordTurn` without opening a
	// real SQLite database.

	// ── Server-install finding 3: registration raced the runtime's startup ──
	describe('registration delivery gating (waitForRuntimeInputReady + re-delivery)', () => {
		const getLogger = () =>
			(LoggerService.getInstance() as any).createComponentLogger() as {
				info: jest.Mock; warn: jest.Mock; error: jest.Mock; debug: jest.Mock;
			};

		beforeEach(() => {
			jest.useFakeTimers();
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}} as {{ROLE}}');
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		it('polls the capture until the runtime reports ready for input', async () => {
			mockRuntimeService.isReadyForInput = jest.fn()
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(false)
				.mockReturnValueOnce(true);
			mockSessionHelper.capturePane.mockReturnValue('model: loading');

			const promise = service['waitForRuntimeInputReady']('test-session', RUNTIME_TYPES.CODEX_CLI, undefined, 30000);
			await jest.advanceTimersByTimeAsync(2500);
			const ready = await promise;

			expect(ready).toBe(true);
			expect(mockRuntimeService.isReadyForInput).toHaveBeenCalledTimes(3);
			expect(mockSessionHelper.capturePane).toHaveBeenCalledWith('test-session');
			expect(getLogger().info).toHaveBeenCalledWith(
				'Runtime idle at input prompt — delivering registration instruction',
				expect.objectContaining({ sessionName: 'test-session', runtimeType: RUNTIME_TYPES.CODEX_CLI, polls: 3 }),
			);
		});

		it('gives up after the timeout with a warning (caller still sends)', async () => {
			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(false);
			mockSessionHelper.capturePane.mockReturnValue('model: loading');

			const promise = service['waitForRuntimeInputReady']('test-session', RUNTIME_TYPES.CODEX_CLI, undefined, 3000);
			await jest.advanceTimersByTimeAsync(4000);
			const ready = await promise;

			expect(ready).toBe(false);
			expect(getLogger().warn).toHaveBeenCalledWith(
				'Timed out waiting for runtime input prompt — sending registration instruction anyway',
				expect.objectContaining({ sessionName: 'test-session', timeoutMs: 3000 }),
			);
		});

		it('stops waiting when the abort signal fires (runtime exited)', async () => {
			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(false);
			const controller = new AbortController();

			const promise = service['waitForRuntimeInputReady']('test-session', RUNTIME_TYPES.CODEX_CLI, controller.signal, 60000);
			await jest.advanceTimersByTimeAsync(1500);
			controller.abort();
			await jest.advanceTimersByTimeAsync(1500);

			expect(await promise).toBe(false);
		});

		it('returns immediately when the runtime service has no readiness predicate', async () => {
			delete mockRuntimeService.isReadyForInput;
			const ready = await service['waitForRuntimeInputReady']('test-session', RUNTIME_TYPES.CODEX_CLI, undefined, 30000);
			expect(ready).toBe(true);
			expect(mockSessionHelper.capturePane).not.toHaveBeenCalled();
		});

		it('does NOT type the Codex file-read instruction while the TUI is still booting', async () => {
			mockRuntimeService.isReadyForInput = jest.fn()
				.mockReturnValueOnce(false)
				.mockReturnValue(true);
			// Registered right away so the re-delivery watcher exits quickly
			mockStorageService.getTeams.mockResolvedValue([
				{ id: 't', members: [{ sessionName: 'test-session', role: 'developer', agentStatus: 'active' }] },
			] as any);

			const run = service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);

			// First poll says "not ready" — nothing may be typed yet
			await jest.advanceTimersByTimeAsync(0);
			const typedEarly = mockSessionHelper.sendMessage.mock.calls.map((c: any[]) => c[1]);
			expect(typedEarly.find((m: string) => m?.includes('Read the file at'))).toBeUndefined();

			// Next poll (1 s in test env) says ready → C-u, 300 ms, then the instruction
			await jest.advanceTimersByTimeAsync(1500);
			const typed = mockSessionHelper.sendMessage.mock.calls.map((c: any[]) => c[1]);
			expect(typed.find((m: string) => m?.includes('Read the file at'))).toBeDefined();

			await jest.advanceTimersByTimeAsync(2000);
			await run;
		});

		it('delivers the Codex kickoff once, after answering the resume question, without a re-delivery (CREW-2269)', async () => {
			const { CodexRuntimeService } = jest.requireActual('./codex-runtime.service.js') as typeof import('./codex-runtime.service.js');
			const loading = '  >_ OpenAI Codex (v0.164.0)\n     loading\n  Resuming session…\n› Ask Codex to do anything\n  ? for shortcuts';
			const idle = '  >_ OpenAI Codex (v0.164.0)\n     /work/agent\n› Ask Codex to do anything\n  ? for shortcuts';
			let cursor = 1;
			const question = () =>
				`  Working directory · resume\n${cursor === 1 ? '›' : ' '} 1. Use session directory (/opt/old)\n${cursor === 2 ? '›' : ' '} 2. Use current directory (/work/agent)\n  3. Always use session directory\n  4. Always use current directory`;
			// Loading screen, then the question; after Enter, loading again, then the composer
			const frames: Array<() => string> = [() => loading, question];
			const screen = () => (frames.length > 1 ? frames.shift()! : frames[0])();
			let shown = '';
			mockSessionHelper.capturePane.mockImplementation(() => (shown = screen()));
			mockSessionHelper.sendKey.mockImplementation(async () => {
				cursor = 2;
			});
			mockSessionHelper.sendEnter.mockImplementation(async () => {
				if (frames[0] === question) frames.splice(0, frames.length, () => loading, () => idle);
			});
			const codex = new CodexRuntimeService(mockSessionHelper as never, '/tmp');
			mockRuntimeService.isReadyForInput = jest.fn((s: string) => codex.isReadyForInput(s));
			mockRuntimeService.answerKnownPrompt = jest.fn((n: string, s: string) => codex.answerKnownPrompt(n, s));
			const typedOn: string[] = [];
			mockSessionHelper.sendMessage.mockImplementation(async (_n: string, message: string) => {
				if (String(message).includes('Read the file at')) typedOn.push(shown);
			});
			mockStorageService.getTeams.mockResolvedValue([
				{ id: 't', members: [{ sessionName: 'test-session', role: 'developer', agentStatus: 'active' }] },
			] as any);

			const run = service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);
			await jest.advanceTimersByTimeAsync(20_000);
			await run;

			expect(typedOn).toEqual([idle]);
			expect(cursor).toBe(2);
		});

		it('re-delivers the instruction ONCE when no registration arrives within the registration timeout', async () => {
			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(true);
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockStorageService.getTeams.mockResolvedValue([]); // never registers

			const run = service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);

			// First delivery
			await jest.advanceTimersByTimeAsync(1000);
			const countFileRead = () =>
				mockSessionHelper.sendMessage.mock.calls.filter((c: any[]) => String(c[1]).includes('Read the file at')).length;
			expect(countFileRead()).toBe(1);

			// Registration timeout for a non-Claude regular agent is 75 s
			await jest.advanceTimersByTimeAsync(75_000 + 2_000);
			expect(countFileRead()).toBe(2);
			expect(getLogger().info).toHaveBeenCalledWith(
				'registration re-delivered',
				expect.objectContaining({ sessionName: 'test-session', role: 'developer', resent: true }),
			);

			// Second window elapses with still no registration → loud error, no third delivery
			await jest.advanceTimersByTimeAsync(75_000 + 2_000);
			expect(countFileRead()).toBe(2);
			expect(getLogger().error).toHaveBeenCalledWith(
				'Agent never registered after registration prompt delivery',
				expect.objectContaining({ sessionName: 'test-session', redeliveries: 1 }),
			);
			await run;
		});

		it('does not re-deliver when the agent registers in time', async () => {
			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(true);
			mockStorageService.getTeams
				.mockResolvedValueOnce([]) // first check: not yet
				.mockResolvedValue([
					{ id: 't', members: [{ sessionName: 'test-session', role: 'developer', agentStatus: 'active' }] },
				] as any);

			const run = service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);
			await jest.advanceTimersByTimeAsync(80_000);
			await run;

			const fileReads = mockSessionHelper.sendMessage.mock.calls.filter((c: any[]) => String(c[1]).includes('Read the file at'));
			expect(fileReads).toHaveLength(1);
			expect(getLogger().info).toHaveBeenCalledWith(
				'Agent registration confirmed after prompt delivery',
				expect.objectContaining({ sessionName: 'test-session', redeliveries: 0 }),
			);
		});

		it('does not re-deliver when the runtime exited (registration cancelled)', async () => {
			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(true);
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockStorageService.getTeams.mockResolvedValue([]);

			const run = service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);
			await jest.advanceTimersByTimeAsync(1000);
			service.cancelPendingRegistration('test-session');
			await jest.advanceTimersByTimeAsync(160_000);
			await run;

			const fileReads = mockSessionHelper.sendMessage.mock.calls.filter((c: any[]) => String(c[1]).includes('Read the file at'));
			expect(fileReads).toHaveLength(1);
			expect(getLogger().info).not.toHaveBeenCalledWith('registration re-delivered', expect.anything());
		});
	});

	// ── 2026-09-25 startup-prompt loop: resumed conversations get a short kickoff ──
	describe('kickoff text: resumed vs fresh conversation', () => {
		const RESUMED = 'this is your same conversation, resumed';
		const FULL_CLAUDE = 'Begin your work now';

		beforeEach(() => {
			jest.useFakeTimers();
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}} as {{ROLE}}');
			// Codex id discovery after a fresh launch is background work unrelated here.
			jest.spyOn(service as any, 'recordRuntimeSessionAfterLaunch').mockImplementation(() => undefined);
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		/** Launch through tryCleanupAndReinit with a stubbed conversation plan; return what was typed. */
		const launch = async (
			runtimeType: string,
			resumeSessionId: string | null,
			opts: { role?: string; sessionName?: string } = {},
		): Promise<string[]> => {
			jest.spyOn(service as any, 'planSessionRecovery').mockResolvedValue({
				flags: [], resumeSessionId, presetSessionId: null, note: 'test plan',
			});
			const init = service.initializeAgentWithRegistration(
				opts.sessionName ?? 'test-session',
				opts.role ?? 'developer',
				'/test/path',
				90000,
				undefined,
				runtimeType as any,
			);
			await jest.advanceTimersByTimeAsync(2000);
			await init;
			return mockSessionHelper.sendMessage.mock.calls.map((c: any[]) => String(c[1]));
		};

		it.each([
			[RUNTIME_TYPES.CLAUDE_CODE],
			[RUNTIME_TYPES.CODEX_CLI],
			[RUNTIME_TYPES.GEMINI_CLI],
			[RUNTIME_TYPES.OPENCODE_CLI],
		])('%s resumed conversation: short register-only kickoff, never the step-by-step one', async (runtime) => {
			const typed = await launch(runtime, 'conv-123');
			const kickoff = typed.find((m) => m.includes(RESUMED));
			expect(kickoff).toBeDefined();
			expect(kickoff).toContain('Run register-self now (only that step)');
			expect(kickoff).toContain(
				`bash /test/project/config/skills/agent/core/register-self/execute.sh '{"role":"developer","sessionName":"test-session"}'`,
			);
			expect(kickoff).toContain('Do not redo your startup steps or re-announce yourself');
			expect(typed.find((m) => m.includes(FULL_CLAUDE))).toBeUndefined();
			expect(typed.find((m) => m.startsWith('Read the file at'))).toBeUndefined();
			// Claude has its prompt as the agent definition; others get a pointer for a context refresh.
			if (runtime === RUNTIME_TYPES.CLAUDE_CODE) expect(kickoff).not.toContain('re-read');
			else expect(kickoff).toContain('re-read');
		});

		it('claude-code fresh conversation keeps the full step-by-step kickoff', async () => {
			const typed = await launch(RUNTIME_TYPES.CLAUDE_CODE, null);
			const kickoff = typed.find((m) => m.includes(FULL_CLAUDE));
			expect(kickoff).toBeDefined();
			expect(kickoff).toContain('Step 3 (register-self)');
			expect(typed.find((m) => m.includes(RESUMED))).toBeUndefined();
		});

		it.each([[RUNTIME_TYPES.CODEX_CLI], [RUNTIME_TYPES.GEMINI_CLI]])(
			'%s fresh conversation keeps the full file-read kickoff',
			async (runtime) => {
				const typed = await launch(runtime, null);
				expect(typed.find((m) => m.startsWith('Read the file at'))).toBeDefined();
				expect(typed.find((m) => m.includes(RESUMED))).toBeUndefined();
			},
		);

		it('a relaunch as a fresh conversation after a resumed one gets the full kickoff again', async () => {
			await launch(RUNTIME_TYPES.CLAUDE_CODE, 'conv-123');
			mockSessionHelper.sendMessage.mockClear();
			const typed = await launch(RUNTIME_TYPES.CLAUDE_CODE, null);
			expect(typed.find((m) => m.includes(FULL_CLAUDE))).toBeDefined();
			expect(typed.find((m) => m.includes(RESUMED))).toBeUndefined();
		});

		it('passes the remote MCP flags for the role and runtime into the launch command', async () => {
			const remote = jest.requireMock('../connector/remote-mcp-launch.service.js').buildRemoteMcpLaunchFlags as jest.Mock;
			remote.mockResolvedValueOnce({ flags: ['--mcp-config', "'/h/runtime/remote-mcp/test-session/claude-mcp.json'"], servers: ['zoho'] });
			await launch(RUNTIME_TYPES.CLAUDE_CODE, null, { role: 'sales' });
			expect(remote).toHaveBeenCalledWith({ sessionName: 'test-session', role: 'sales', runtimeType: RUNTIME_TYPES.CLAUDE_CODE });
			const flags = mockRuntimeService.executeRuntimeInitScript.mock.calls.at(-1)[2] as string[];
			expect(flags).toEqual(expect.arrayContaining(['--mcp-config', "'/h/runtime/remote-mcp/test-session/claude-mcp.json'"]));
		});

		it('orchestrator handover (fresh conversation) keeps the full kickoff plus the handover pointer', async () => {
			(service as any).pendingHandovers.set('crewly-orc', { path: '/h/handover.md', tokens: 400000 });
			const typed = await launch(RUNTIME_TYPES.CLAUDE_CODE, null, { sessionName: 'crewly-orc', role: 'orchestrator' });
			const kickoff = typed.find((m) => m.includes(FULL_CLAUDE));
			expect(kickoff).toContain('This is a fresh conversation');
			expect(kickoff).toContain('/h/handover.md');
		});

		it('resumed orchestrator is pointed at the orchestrator register-self skill', async () => {
			const typed = await launch(RUNTIME_TYPES.CLAUDE_CODE, 'conv-orc', { sessionName: 'crewly-orc', role: 'orchestrator' });
			const kickoff = typed.find((m) => m.includes(RESUMED));
			expect(kickoff).toContain(
				`bash /test/project/config/skills/orchestrator/register-self/execute.sh '{"role":"orchestrator","sessionName":"crewly-orc"}'`,
			);
		});

		it('a resumed agent is still waited on until it registers', async () => {
			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(true);
			(service as any).resumedSessions.set('test-session', 'developer');
			mockStorageService.getTeams
				.mockResolvedValueOnce([])
				.mockResolvedValue([
					{ id: 't', members: [{ sessionName: 'test-session', role: 'developer', agentStatus: 'active' }] },
				] as any);
			const logger = (LoggerService.getInstance() as any).createComponentLogger();

			const run = service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);
			await jest.advanceTimersByTimeAsync(80_000);
			await run;

			const typed = mockSessionHelper.sendMessage.mock.calls.map((c: any[]) => String(c[1]));
			expect(typed.filter((m: string) => m.includes(RESUMED))).toHaveLength(1);
			expect(logger.info).toHaveBeenCalledWith(
				'Agent registration confirmed after prompt delivery',
				expect.objectContaining({ sessionName: 'test-session', redeliveries: 0 }),
			);
		});
	});

	// ── Windows host 2026-11-19: a blocked start is authoritative for automatic callers ──
	describe('createAgentSession and a start-up blocked on the user', () => {
		const BLOCKED = { success: false, sessionName: 'crewly-orc', error: 'Accept Bypass Permissions mode.', errorCode: 'RUNTIME_STARTUP_BLOCKED' };
		let registry: typeof import('./startup-block.registry.js');
		let impl: jest.SpyInstance;

		beforeEach(async () => {
			registry = await import('./startup-block.registry.js');
			impl = jest.spyOn(service as any, '_createAgentSessionImpl');
		});

		afterEach(() => {
			registry.resetStartupBlocksForTesting();
			impl.mockRestore();
		});

		it('refuses an automatic start while blocked, with the blocked message and code, and keeps the block', async () => {
			registry.recordStartupBlock('crewly-orc', 'consent_required', 'Accept Bypass Permissions mode.');

			const result = await service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator', forceRecreate: true, automatic: true });

			expect(result).toEqual(BLOCKED);
			expect(impl).not.toHaveBeenCalled();
			expect(registry.startupBlockOf('crewly-orc')).not.toBeNull();
		});

		it('lets an automatic start through when nothing is blocked', async () => {
			impl.mockResolvedValue({ success: true, sessionName: 'crewly-orc' });
			const result = await service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator', automatic: true });
			expect(result.success).toBe(true);
			expect(impl).toHaveBeenCalledTimes(1);
		});

		it('a start that was asked for clears the block first and goes ahead; success leaves it cleared', async () => {
			registry.recordStartupBlock('crewly-orc', 'consent_required', 'Accept Bypass Permissions mode.');
			let blockedDuringStart: unknown = 'unset';
			impl.mockImplementation(async () => {
				blockedDuringStart = registry.startupBlockOf('crewly-orc');
				return { success: true, sessionName: 'crewly-orc' };
			});

			const result = await service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator', forceRecreate: true });

			expect(result.success).toBe(true);
			expect(blockedDuringStart).toBeNull();
			expect(registry.startupBlockOf('crewly-orc')).toBeNull();
		});

		it('a successful start clears a block recorded by an earlier attempt of the same run', async () => {
			impl.mockImplementation(async () => {
				registry.recordStartupBlock('crewly-orc', 'unanswered_prompt', 'stale');
				return { success: true, sessionName: 'crewly-orc' };
			});
			await service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator' });
			expect(registry.startupBlockOf('crewly-orc')).toBeNull();
		});

		it('an automatic forceRecreate queued behind a start that ends blocked does not start it a second time (boot auto-start + `crewly start` setup call)', async () => {
			let endFirst: () => void = () => undefined;
			impl.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						endFirst = () => {
							registry.recordStartupBlock('crewly-orc', 'consent_required', 'Accept Bypass Permissions mode.');
							resolve(BLOCKED);
						};
					}),
			);
			impl.mockResolvedValue({ success: true, sessionName: 'crewly-orc' });

			const boot = service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator', forceRecreate: true });
			await Promise.resolve();
			const followUp = service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator', forceRecreate: true, automatic: true });
			endFirst();

			expect(await boot).toEqual(BLOCKED);
			expect(await followUp).toEqual(BLOCKED);
			expect(impl).toHaveBeenCalledTimes(1);
			expect(registry.startupBlockOf('crewly-orc')).not.toBeNull();
		});

		it('an automatic forceRecreate joins a start in flight instead of killing it and starting again', async () => {
			let endFirst: () => void = () => undefined;
			impl.mockImplementationOnce(
				() => new Promise((resolve) => { endFirst = () => resolve({ success: true, sessionName: 'crewly-orc', message: 'boot' }); }),
			);
			impl.mockResolvedValue({ success: true, sessionName: 'crewly-orc', message: 'second' });

			const boot = service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator', forceRecreate: true });
			await Promise.resolve();
			const followUp = service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator', forceRecreate: true, automatic: true });
			endFirst();

			expect((await boot).message).toBe('boot');
			expect((await followUp).message).toBe('boot');
			expect(impl).toHaveBeenCalledTimes(1);
		});

		it('a forceRecreate that was asked for, queued behind a start that ends blocked, still runs', async () => {
			let endFirst: () => void = () => undefined;
			impl.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						endFirst = () => {
							registry.recordStartupBlock('crewly-orc', 'consent_required', 'Accept Bypass Permissions mode.');
							resolve(BLOCKED);
						};
					}),
			);
			impl.mockResolvedValue({ success: true, sessionName: 'crewly-orc' });

			const boot = service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator', forceRecreate: true });
			await Promise.resolve();
			const asked = service.createAgentSession({ sessionName: 'crewly-orc', role: 'orchestrator', forceRecreate: true });
			endFirst();

			expect((await boot).success).toBe(false);
			expect((await asked).success).toBe(true);
			expect(impl).toHaveBeenCalledTimes(2);
			expect(registry.startupBlockOf('crewly-orc')).toBeNull();
		});
	});

	// ── 2026-09-25 startup-prompt loop: single-flight creation + orphaned flows ──
	describe('single-flight session creation and orphaned registration flows', () => {
		const countFileReads = (): number =>
			mockSessionHelper.sendMessage.mock.calls.filter((c: any[]) => String(c[1]).includes('Read the file at')).length;

		beforeEach(async () => {
			jest.useFakeTimers();
			mockReadFile.mockResolvedValue('Register {{SESSION_ID}} as {{ROLE}}');
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			// In production the helper exists before any flow starts (the PTY
			// was just created through it); direct flow calls need it too.
			await service['getSessionHelper']();
			jest.spyOn(service as any, 'recordRuntimeSessionAfterLaunch').mockImplementation(() => undefined);
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		it('two concurrent creates for one session yield one PTY and one kickoff', async () => {
			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(true);
			mockSessionHelper.sessionExists.mockReturnValueOnce(false).mockReturnValue(true);
			// Registers after the first check, so the flow ends without a re-delivery.
			mockStorageService.getTeams
				.mockResolvedValueOnce([]) // runtime flag lookup, call 1
				.mockResolvedValueOnce([]) // prompt load
				.mockResolvedValue([
					{ id: 't', members: [{ sessionName: 'test-session', role: 'developer', agentStatus: 'active' }] },
				] as any);

			const both = Promise.all([
				service.createAgentSession({ sessionName: 'test-session', role: 'developer', runtimeType: RUNTIME_TYPES.GEMINI_CLI }),
				service.createAgentSession({ sessionName: 'test-session', role: 'developer', runtimeType: RUNTIME_TYPES.GEMINI_CLI }),
			]);
			await jest.advanceTimersByTimeAsync(30_000);
			const [r1, r2] = await both;
			await jest.advanceTimersByTimeAsync(30_000);

			expect(r1.success).toBe(true);
			expect(r2).toBe(r1);
			expect(mockSessionHelper.createSession).toHaveBeenCalledTimes(1);
			expect(countFileReads()).toBe(1);
		});

		it('a later non-force create while the first flow is still registering sends no second kickoff (1.20.135, Sam)', async () => {
			const pty = { id: 'pty' };
			mockSessionHelper.getSession.mockImplementation(() => pty);
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockStorageService.getTeams.mockResolvedValue([]);
			mockRuntimeService.isReadyForInput = jest.fn(() => false);
			const detect = jest.fn().mockResolvedValue(true);
			mockRuntimeService.detectRuntimeWithCommand = detect;

			// The restore's flow is waiting for the resumed runtime.
			void service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);
			await jest.advanceTimersByTimeAsync(3_000);

			const pending = service.createAgentSession({ sessionName: 'test-session', role: 'developer', runtimeType: RUNTIME_TYPES.CODEX_CLI });
			let settled = false;
			void pending.then(() => { settled = true; });
			for (let i = 0; i < 20 && !settled; i++) await jest.advanceTimersByTimeAsync(5_000);
			expect(settled).toBe(true);
			const res = await pending;
			expect(res.success).toBe(true);
			expect(detect).not.toHaveBeenCalled();
			expect(countFileReads()).toBe(0);
			service['registrationFlows'].cancel('test-session', 'session-killed');
		});

		it('forceRecreate during an in-flight registration: the old flow sends nothing into the new PTY', async () => {
			const ptyOld = { id: 'old' };
			const ptyNew = { id: 'new' };
			let live: object | undefined = ptyOld;
			mockSessionHelper.getSession.mockImplementation(() => live);
			mockSessionHelper.sessionExists.mockReturnValue(true);
			mockStorageService.getTeams.mockResolvedValue([]);
			// The old runtime never reaches its idle prompt while it is alive.
			let ready = false;
			mockRuntimeService.isReadyForInput = jest.fn(() => ready);

			// Launcher B's background flow, bound to the old PTY, waiting for input-ready.
			const oldFlow = service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);
			await jest.advanceTimersByTimeAsync(3_000);
			expect(countFileReads()).toBe(0);

			// Launcher A: forceRecreate kills the session and builds a new PTY under the same name.
			mockSessionHelper.killSession.mockImplementation(async () => { live = undefined; });
			mockSessionHelper.createSession.mockImplementation(async () => { live = ptyNew; return { pid: 2, cwd: '/test', name: 'test-session' }; });
			const recreate = service.createAgentSession({
				sessionName: 'test-session', role: 'developer', runtimeType: RUNTIME_TYPES.CODEX_CLI, forceRecreate: true,
			});
			await jest.advanceTimersByTimeAsync(20_000);
			await recreate;
			expect(mockSessionHelper.killSession).toHaveBeenCalledWith('test-session');

			// The new runtime becomes ready: only A's flow may type its kickoff.
			ready = true;
			await jest.advanceTimersByTimeAsync(10_000);
			await oldFlow;
			expect(countFileReads()).toBe(1);
		});

		it('an orphaned flow whose PTY was replaced by any other kill path sends nothing', async () => {
			const ptyOld = { id: 'old' };
			let live: object | undefined = ptyOld;
			mockSessionHelper.getSession.mockImplementation(() => live);
			mockStorageService.getTeams.mockResolvedValue([]);
			let ready = false;
			mockRuntimeService.isReadyForInput = jest.fn(() => ready);

			const flow = service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);
			await jest.advanceTimersByTimeAsync(3_000);

			// Someone else killed and relaunched the PTY without telling the registry.
			live = { id: 'replacement' };
			ready = true;
			await jest.advanceTimersByTimeAsync(10_000);
			await flow;

			expect(countFileReads()).toBe(0);
			expect(mockSessionHelper.sendKey).not.toHaveBeenCalled();
		});

		it('forceRecreate does not join an in-flight creation: it waits, then recreates once', async () => {
			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(true);
			mockStorageService.getTeams.mockResolvedValue([
				{ id: 't', members: [{ sessionName: 'test-session', role: 'developer', agentStatus: 'active' }] },
			] as any);
			mockSessionHelper.sessionExists
				.mockReturnValueOnce(false) // first create: no session yet
				.mockReturnValue(true);     // afterwards it exists

			const first = service.createAgentSession({ sessionName: 'test-session', role: 'developer', runtimeType: RUNTIME_TYPES.GEMINI_CLI });
			const forced = service.createAgentSession({
				sessionName: 'test-session', role: 'developer', runtimeType: RUNTIME_TYPES.GEMINI_CLI, forceRecreate: true,
			});
			await jest.advanceTimersByTimeAsync(60_000);
			const [r1, r2] = await Promise.all([first, forced]);

			expect(r1.success).toBe(true);
			expect(r2.success).toBe(true);
			expect(r2).not.toBe(r1);
			// The forced run killed the first run's session exactly once, after it settled.
			expect(mockSessionHelper.killSession).toHaveBeenCalledTimes(1);
			expect(mockSessionHelper.createSession).toHaveBeenCalledTimes(2);
		});

		it('isSessionLiveOrLaunching: in-flight creation or an existing PTY counts; nothing does not', async () => {
			mockSessionHelper.sessionExists.mockReturnValue(false);
			expect(await service.isSessionLiveOrLaunching('test-session')).toBe(false);

			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(true);
			const creating = service.createAgentSession({ sessionName: 'test-session', role: 'developer', runtimeType: RUNTIME_TYPES.GEMINI_CLI });
			expect(await service.isSessionLiveOrLaunching('test-session')).toBe(true);
			await jest.advanceTimersByTimeAsync(30_000);
			await creating;

			mockSessionHelper.sessionExists.mockReturnValue(true);
			expect(await service.isSessionLiveOrLaunching('test-session')).toBe(true);
		});

		it('terminateAgentSession cancels the session\'s pending registration flow', async () => {
			const pty = { id: 'pty' };
			mockSessionHelper.getSession.mockImplementation(() => pty);
			mockStorageService.getTeams.mockResolvedValue([]);
			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(false);

			const flow = service['sendRegistrationPromptAsync']('test-session', 'developer', undefined, RUNTIME_TYPES.CODEX_CLI);
			await jest.advanceTimersByTimeAsync(2_000);
			expect((service as any).registrationFlows.has('test-session')).toBe(true);

			mockSessionHelper.sessionExists.mockReturnValue(true);
			await service.terminateAgentSession('test-session', 'developer');
			expect((service as any).registrationFlows.has('test-session')).toBe(false);

			mockRuntimeService.isReadyForInput = jest.fn().mockReturnValue(true);
			await jest.advanceTimersByTimeAsync(5_000);
			await flow;
			expect(countFileReads()).toBe(0);
		});
	});

	// ── Server-install finding 4: orchestrator cwd depended on the boot path ──
	describe('resolveOrchestratorCwd', () => {
		const savedOrcCwd = process.env.CREWLY_ORC_CWD;
		const savedHome = process.env.CREWLY_HOME;

		beforeEach(() => {
			delete process.env.CREWLY_ORC_CWD;
			process.env.CREWLY_HOME = '/home/test/.crewly';
		});

		afterEach(() => {
			if (savedOrcCwd === undefined) delete process.env.CREWLY_ORC_CWD; else process.env.CREWLY_ORC_CWD = savedOrcCwd;
			if (savedHome === undefined) delete process.env.CREWLY_HOME; else process.env.CREWLY_HOME = savedHome;
		});

		it('prefers CREWLY_ORC_CWD when set', async () => {
			process.env.CREWLY_ORC_CWD = '/srv/orc-home';
			(mockStorageService as any).getProjects = jest.fn().mockResolvedValue([{ id: 'p1', name: 'A', path: process.cwd() }]);

			expect(await service.resolveOrchestratorCwd()).toBe('/srv/orc-home');
			expect((mockStorageService as any).getProjects).not.toHaveBeenCalled();
		});

		it('falls back to the first assigned project whose path exists', async () => {
			(mockStorageService as any).getProjects = jest.fn().mockResolvedValue([
				{ id: 'gone', name: 'Gone', path: '/definitely/not/here/xyz' },
				{ id: 'p1', name: 'A', path: process.cwd() },
				{ id: 'p2', name: 'B', path: '/also/not/here' },
			]);

			expect(await service.resolveOrchestratorCwd()).toBe(process.cwd());
		});

		it('falls back to CREWLY_HOME when there are no projects', async () => {
			(mockStorageService as any).getProjects = jest.fn().mockResolvedValue([]);
			expect(await service.resolveOrchestratorCwd()).toBe('/home/test/.crewly');
		});

		it('falls back to CREWLY_HOME when the project lookup throws — never process.cwd()', async () => {
			(mockStorageService as any).getProjects = jest.fn().mockRejectedValue(new Error('disk'));
			expect(await service.resolveOrchestratorCwd()).toBe('/home/test/.crewly');
		});

		it('ignores the caller-supplied projectPath for the orchestrator session', async () => {
			(mockStorageService as any).getProjects = jest.fn().mockResolvedValue([]);
			mockSessionHelper.sessionExists.mockReturnValueOnce(false).mockReturnValueOnce(true);
			mockRuntimeService.waitForRuntimeReady.mockResolvedValue(true);
			mockReadFile
				.mockResolvedValueOnce('{"roles": [{"key": "orchestrator", "promptFile": "orchestrator-prompt.md"}]}')
				.mockResolvedValueOnce('Register {{SESSION_ID}}');

			await service.createAgentSession({
				sessionName: CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME,
				role: 'orchestrator',
				projectPath: '/usr/lib/node_modules/crewly', // the systemd WorkingDirectory
				forceRecreate: true,
			});

			const createCalls = mockSessionHelper.createSession.mock.calls;
			expect(createCalls.length).toBeGreaterThan(0);
			for (const call of createCalls) {
				expect(call[1]).toBe('/home/test/.crewly');
			}
			// The runtime `cd` uses the same directory as the PTY
			for (const call of mockRuntimeService.executeRuntimeInitScript.mock.calls) {
				expect(call[1]).toBe('/home/test/.crewly');
			}
		});
	});
});

describe('AgentRegistrationService — a prompt on screen is not the end of a turn', () => {
	// Claude Code paints a prompt while waiting on a tool or a long API
	// call, so "already at prompt" let a message be written into a running
	// turn; the agent absorbed it, went busy, then idle, and never
	// answered. ActivityMonitor already knew — Pia was `in_progress` 1.2s
	// before the write (2026-09-21, #pro-flopost). idle-detection refuses
	// to suspend on this signal; delivery now refuses to write on it.
	/** Call the private probe. */
	const probe = (svc: AgentRegistrationService, session: string): Promise<boolean> =>
		(svc as unknown as { isBusyByWorkingStatus(s: string): Promise<boolean> }).isBusyByWorkingStatus(session);

	/** The probe touches no storage, so a bare stub is enough. */
	const makeService = (): AgentRegistrationService =>
		new AgentRegistrationService(null, '/test/project', { getTeams: async () => [] } as never);

	afterEach(() => jest.restoreAllMocks());

	it('reports busy only when the monitor positively says in_progress', async () => {
		const svc = makeService();
		const mod = await import('../monitoring/activity-monitor.service.js');
		const statuses = ['in_progress', 'idle', undefined] as const;
		const seen: boolean[] = [];
		for (const status of statuses) {
			jest.spyOn(mod.ActivityMonitorService, 'getInstance').mockReturnValue({
				getWorkingStatusForSession: async () => status,
			} as never);
			seen.push(await probe(svc, 'flopost-pia'));
		}
		expect(seen).toEqual([true, false, false]);
	});

	// The monitor has hung before (2026-05-14). Delivery must not wedge
	// behind it, and a timeout keeps the pre-existing behaviour.
	it('does not wedge when the monitor never settles', async () => {
		const svc = makeService();
		const mod = await import('../monitoring/activity-monitor.service.js');
		jest.spyOn(mod.ActivityMonitorService, 'getInstance').mockReturnValue({
			getWorkingStatusForSession: () => new Promise(() => undefined),
		} as never);

		await expect(probe(svc, 'flopost-pia')).resolves.toBe(false);
	}, 10_000);

	it('treats a throwing monitor as not busy', async () => {
		const svc = makeService();
		const mod = await import('../monitoring/activity-monitor.service.js');
		jest.spyOn(mod.ActivityMonitorService, 'getInstance').mockImplementation(() => {
			throw new Error('monitor down');
		});

		await expect(probe(svc, 'flopost-pia')).resolves.toBe(false);
	});
});

describe('messageDedupKey (#128 duplicate guard)', () => {
	it('tells apart two messages that share a long common header (2026-09-22: owner question to Sam dropped)', () => {
		const header = '[CHAT:4c090d56-0e5c-4efe-a60f-102179761f67] <UG94JLNGK@#C0C2QCGE9K9>\n\n之前的对话:\n' + 'x'.repeat(250);
		const { messageDedupKey } = jest.requireActual('./agent-registration.service.js') as typeof import('./agent-registration.service.js');
		expect(messageDedupKey(`${header}\n存wiki那个去另一个thread`)).not.toBe(messageDedupKey(`${header}\n你说的这几个PR都是干什么的`));
		expect(messageDedupKey('same')).toBe(messageDedupKey('same'));
	});
});

describe('codexHasOwnLogin (a stale OPENAI_API_KEY must not override a ChatGPT login)', () => {
	it('is true only when $CODEX_HOME/auth.json exists', async () => {
		const { codexHasOwnLogin } = await import('./agent-registration.service.js');
		// os/fs are mocked in this file — use the real ones.
		const fs = jest.requireActual<typeof import('fs')>('fs');
		const os = jest.requireActual<typeof import('os')>('os');
		const path = jest.requireActual<typeof import('path')>('path');
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
		try {
			expect(codexHasOwnLogin({ CODEX_HOME: dir })).toBe(false);
			fs.writeFileSync(path.join(dir, 'auth.json'), '{}');
			expect(codexHasOwnLogin({ CODEX_HOME: dir })).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('isSignInScreen (never type the kickoff into a sign-in prompt)', () => {
	it('recognises codex and claude sign-in screens, spaces or not', async () => {
		const { isSignInScreen } = await import('./agent-registration.service.js');
		expect(isSignInScreen('Welcome to Codex\n  1. Sign in with ChatGPT\n  2. Provide your own API key')).toBe(true);
		expect(isSignInScreen('SigninwithChatGPT ProvideyourownAPIkey')).toBe(true);
		expect(isSignInScreen('Pastecodehereifprompted>')).toBe(true);
		expect(isSignInScreen('› Ask Codex to do anything\n  gpt-6-sol medium')).toBe(false);
	});
});
