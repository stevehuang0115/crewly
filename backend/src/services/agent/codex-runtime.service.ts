import { stripAnsiCodes } from '../../utils/terminal-string-ops.js';
import { RuntimeAgentService, type KnownRuntimePrompt } from './runtime-agent.service.abstract.js';
import { SessionCommandHelper } from '../session/index.js';
import { RUNTIME_TYPES, RUNTIME_INPUT_READY_PATTERNS, type RuntimeType } from '../../constants.js';

/**
 * OpenAI Codex CLI specific runtime service implementation.
 * Handles Codex CLI initialization, detection, and interaction patterns.
 */
/**
 * Codex start-up dialogs answered automatically.
 *
 * `codex resume` asks which folder to work in when the conversation's last
 * folder is not the one it was started from. Crewly starts Codex in the
 * agent's own folder (where its AGENTS.md is), so the answer is "Use current
 * directory"; the "session directory" can be wherever the last command ran,
 * such as an install folder (CREW-2269). The "Always" options are never
 * chosen: they change the user's Codex settings.
 */
export const CODEX_KNOWN_PROMPTS: readonly KnownRuntimePrompt[] = [
	{
		id: 'codex.resume_working_directory',
		match: [/Workingdirectory·resume/i, /1\.Usesessiondirectory/i],
		keys: ['Down', 'Enter'],
		highlight: {
			options: /^(?:1\.Usesessiondirectory|2\.Usecurrentdirectory|3\.Alwaysusesession|4\.Alwaysusecurrent)/i,
			wanted: /^2\.Usecurrentdirectory/i,
			from: /^1\./,
		},
	},
	/**
	 * First TUI start after `codex login` (0.158): "Welcome to Codex … Signed
	 * in with your ChatGPT account … Before you start: … Press enter to
	 * continue". Only one answer exists.
	 */
	{
		id: 'codex.first_run_notice',
		match: [/Beforeyoustart/i, /Pressentertocontinue/i],
		keys: ['Enter'],
	},
	/**
	 * First start in a folder codex has not seen (0.158): "Trust this folder?
	 * … › 1. Trust and continue  2. Back to Agent Command Center". The agent
	 * already runs with `-s danger-full-access` in its own project folder, and
	 * the other choice leaves the TUI with nobody to drive it. Only answered
	 * while option 1 is the highlighted one.
	 */
	{
		id: 'codex.trust_folder',
		match: [/Trustthisfolder\?/i, /›1\.Trustandcontinue/i],
		keys: ['Enter'],
	},
	/**
	 * "Update available! … › 1. Update now (runs `npm install …`) 2. Skip
	 * 3. Skip until next version" (0.160 drops the "!": "Update available ·
	 * 0.160.0 → 0.160.1"). The pre-selected answer would run an
	 * install in the middle of an agent start, so pick "Skip" (Down, Enter);
	 * upgrades stay the owner's call. Enter only once "Skip" is highlighted.
	 */
	{
		id: 'codex.update_available',
		match: [/Updateavailable/i, /1\.Updatenow/i, /Skipuntilnextversion/i],
		keys: ['Down', 'Enter'],
		highlight: {
			options: /^(?:1\.Updatenow|2\.Skip|3\.Skipuntilnextversion)/i,
			wanted: /^2\.Skip(?!until)/i,
			past: /^3\./,
		},
	},
	/**
	 * Model migration notice ("Codex just got an upgrade. Introducing
	 * gpt-6-sol … Try new model / Use existing model"). Keep the model the
	 * owner configured (Down, Enter) rather than silently switching models
	 * — and cost — for them. Enter only once "Use existing model" is
	 * highlighted.
	 */
	{
		id: 'codex.model_migration',
		match: [/Codexjustgotanupgrade/i, /Trynewmodel/i, /Useexistingmodel/i],
		keys: ['Down', 'Enter'],
		highlight: {
			options: /^(?:[12]\.)?(?:Trynewmodel|Useexistingmodel)/i,
			wanted: /^(?:2\.)?Useexistingmodel/i,
		},
	},
];

export class CodexRuntimeService extends RuntimeAgentService {
	constructor(sessionHelper: SessionCommandHelper, projectRoot: string) {
		super(sessionHelper, projectRoot);
	}

	protected getRuntimeType(): RuntimeType {
		return RUNTIME_TYPES.CODEX_CLI;
	}

	/**
	 * Codex CLI runtime detection.
	 *
	 * NOTE: Do not use active key probes (Ctrl+C, '/', etc.) here. Codex can
	 * interpret those as shell input/cancel and drop back to zsh, which causes
	 * false negatives and unintended exits during health checks.
	 */
	protected async detectRuntimeSpecific(sessionName: string): Promise<boolean> {
		const output = this.sessionHelper.capturePane(sessionName, 120);
		const readyPatterns = this.getRuntimeReadyPatterns();
		const hasReadySignal = readyPatterns.some((pattern) => output.includes(pattern));

		this.logger.debug('Codex detection completed', {
			sessionName,
			hasReadySignal,
		});

		return hasReadySignal;
	}

	/**
	 * Start-up dialogs with one right answer for an unattended agent: the
	 * `codex resume` working-directory picker, the first-run notice after
	 * sign-in, folder trust, update-available and model-migration notices
	 * (see {@link CODEX_KNOWN_PROMPTS}).
	 *
	 * @returns Codex's known start-up prompts
	 */
	protected getKnownPrompts(): readonly KnownRuntimePrompt[] {
		return CODEX_KNOWN_PROMPTS;
	}

	/**
	 * Codex CLI specific ready patterns
	 */
	protected getRuntimeReadyPatterns(): string[] {
		return [
			'Codex CLI',
			'codex>',
			'Ready for commands',
			'OpenAI Codex',
			'model:',
			'token:',
			'Connected to OpenAI',
			'Welcome to Codex',
			'Initialized successfully',
		];
	}

	/**
	 * Codex paints its `›` prompt glyph before the model finishes loading
	 * (`model: loading` in the header) and also on its sign-in screen, so a
	 * bare prompt-line check is not enough — those markers veto readiness.
	 *
	 * @returns Codex-specific "not ready" markers
	 */
	protected getNotReadyMarkers(): readonly string[] {
		return RUNTIME_INPUT_READY_PATTERNS.CODEX.NOT_READY_MARKERS;
	}

	/**
	 * `codex resume` first draws its header and input line with "Resuming
	 * session…" and only then the working-directory question. Text typed in
	 * between landed in the question and the kickoff waited for the 75 s
	 * re-delivery (CREW-2269; seen on codex 0.164.0 and 0.179.0).
	 *
	 * @param screen - Captured terminal screen
	 * @returns False while the session is loading, else the base answer
	 */
	isReadyForInput(screen: string): boolean {
		const tail = stripAnsiCodes(screen ?? '')
			.split('\n')
			.filter((line) => line.trim().length > 0)
			.slice(-RUNTIME_INPUT_READY_PATTERNS.TAIL_LINES);
		if (tail.some((line) => RUNTIME_INPUT_READY_PATTERNS.CODEX.LOADING_LINE.test(line))) return false;
		return super.isReadyForInput(screen);
	}

	/**
	 * Codex CLI specific exit patterns for runtime exit detection
	 */
	protected getRuntimeExitPatterns(): RegExp[] {
		return [
			/codex.*exited/i,
			/Session\s+ended/i,
			/Conversation interrupted/i,
		];
	}

	/**
	 * Codex CLI specific error patterns
	 */
	protected getRuntimeErrorPatterns(): string[] {
		const commonErrors = ['Permission denied', 'No such file or directory'];
		return [
			...commonErrors,
			'command not found: codex',
			'OpenAI API error',
			'Authentication failed',
			'Invalid API key',
			'Rate limit exceeded',
			'Token limit exceeded',
		];
	}

	/**
	 * Check if Codex CLI is installed and configured
	 */
	async checkCodexInstallation(): Promise<{
		isInstalled: boolean;
		version?: string;
		message: string;
	}> {
		try {
			// This would check if Codex CLI is available
			// Could run: codex --version or similar
			return {
				isInstalled: true,
				message: 'OpenAI Codex CLI is available',
			};
		} catch (error) {
			return {
				isInstalled: false,
				message: 'OpenAI Codex CLI not found or not configured',
			};
		}
	}

	/**
	 * Initialize Codex in an existing session
	 */
	async initializeCodexInSession(sessionName: string): Promise<{
		success: boolean;
		message: string;
	}> {
		try {
			await this.executeRuntimeInitScript(sessionName);
			return {
				success: true,
				message: 'OpenAI Codex CLI initialized successfully',
			};
		} catch (error) {
			return {
				success: false,
				message:
					error instanceof Error
						? error.message
						: 'Failed to initialize OpenAI Codex CLI',
			};
		}
	}
}
