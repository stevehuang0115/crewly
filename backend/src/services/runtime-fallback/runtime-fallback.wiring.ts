/**
 * Runtime fallback — the real dependencies, bound to the running backend.
 *
 * Kept apart from the coordinator so the coordinator stays testable with
 * fakes; heavy services are imported lazily so importing this module from
 * index.ts adds no import cycles.
 *
 * @module services/runtime-fallback/runtime-fallback.wiring
 */

import { brand, brandText } from '../../../../config/brand.js';
import * as fs from 'fs';
import * as path from 'path';
import { ORC_CONVERSATION_CONSTANTS, ORCHESTRATOR_SESSION_NAME, RUNTIME_ACCOUNTS_CONSTANTS, RUNTIME_FALLBACK_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';
import { COMPATIBLE_BASE_URL_ENV_VARS, type ApiKeyProvider } from '../../types/settings.types.js';
import { withHandoverPointers } from '../agent/handover-pointers.js';
import { buildHandoverSummary, chainedHandoverBlock, claudeTranscriptPath, latestHandoverFile } from '../agent/runtime-session-recovery.js';
import { claudeAccountConfigDir, describeClaudeAccounts, listClaudeAccounts, parseRuntimeTarget } from '../harness/claude-accounts.js';
import { refreshClaudeNativeLogins } from '../harness/claude-native-login.js';
import { crewlyAgentProfileModel, describeRuntimeAccounts, forgetAntigravityAccountLogin, refreshAntigravityAccountLogins } from '../harness/runtime-accounts.js';
import { setRuntimeFallbackHooks } from './effective-runtime.js';
import { setUsageLoginResolver } from '../monitoring/token-usage.service.js';
import { computeRuntimeAvailability } from './runtime-availability.js';
import { FileRuntimeFallbackStore } from './runtime-fallback.store.js';
import {
	RuntimeFallbackService,
	setRuntimeFallbackService,
	type FallbackAgentInfo,
	type FallbackLogger,
	type FallbackOwnerNotifier,
	type HandoverRequest,
} from './runtime-fallback.service.js';
import { runtimeLabel } from './runtime-fallback.types.js';
import { loginsOverBudget } from '../limits/limits.wiring.js';

/**
 * Whether the fallback Gemini API key for Antigravity CLI is stored.
 *
 * @returns True when one is stored (false when the store cannot be read)
 */
async function hasAntigravityFallbackKey(): Promise<boolean> {
	try {
		const { getHarnessCredentialsStore } = await import('../harness/harness-credentials.store.js');
		return getHarnessCredentialsStore().getAntigravityFallbackApiKey() !== null;
	} catch {
		return false;
	}
}
import { createRuntimeUsageProbe, type CrewlyAgentProbeTarget } from './runtime-usage-probe.js';
import { clearPlannedRelaunch, markPlannedRelaunch } from '../agent/planned-relaunch.registry.js';
import { isAgentBusy, startMemberSession, stopForRelaunch } from '../agent/member-relaunch.js';

/** Reason recorded for the fallback's relaunches. */
const PLANNED_RELAUNCH_REASON = 'runtime_fallback';

/** Provider of an in-process Crewly Agent run without a model id (CREWLY_AGENT_DEFAULTS.DEFAULT_MODEL). */
const DEFAULT_CREWLY_AGENT_PROVIDER = 'google';

/**
 * Providers (with model) the in-process Crewly Agent runtime uses: the
 * orchestrator's model when it runs on it, and each member configured on it.
 *
 * @param storage - Teams / orchestrator status
 * @returns Unique provider → model (first model seen) pairs
 */
export async function crewlyAgentModelsInUse(storage: StorageLike): Promise<Array<{ provider: string; model?: string }>> {
	const modelIds: Array<string | undefined> = [];
	const orc = await storage.getOrchestratorStatus().catch(() => null);
	if (orc?.runtimeType === RUNTIME_TYPES.CREWLY_AGENT) modelIds.push(orc.modelId);
	for (const team of await storage.getTeams().catch(() => [])) {
		for (const member of team.members) {
			if (member.runtimeType === RUNTIME_TYPES.CREWLY_AGENT) modelIds.push(member.modelId);
		}
	}
	const byProvider = new Map<string, string | undefined>();
	for (const id of modelIds) {
		const slash = id ? id.indexOf('/') : -1;
		const provider = id && slash > 0 ? id.slice(0, slash) : DEFAULT_CREWLY_AGENT_PROVIDER;
		const model = id && slash > 0 ? id.slice(slash + 1) : undefined;
		if (!byProvider.has(provider) || (!byProvider.get(provider) && model)) byProvider.set(provider, model);
	}
	return [...byProvider].map(([provider, model]) => ({ provider, ...(model ? { model } : {}) }));
}

/** Team / member facts the wiring reads. */
interface StorageLike {
	getTeams(): Promise<Array<{ id: string; name: string; projectIds: string[]; members: Array<{ id: string; name: string; role: string; sessionName: string; runtimeType?: string; modelId?: string }> }>>;
	getProjects(): Promise<Array<{ id: string; path: string }>>;
	getOrchestratorStatus(): Promise<{ runtimeType?: string; modelId?: string } | null>;
}

/** The registration-service calls the wiring makes. */
interface RegistrationLike {
	isInProcessRuntimeActive(sessionName: string): boolean;
	stopSessionForRelaunch(sessionName: string): Promise<boolean>;
	createAgentSession(config: { sessionName: string; role: string; projectPath?: string; memberId?: string; teamId?: string }): Promise<{ success: boolean; error?: string }>;
	sendMessageToAgent(sessionName: string, message: string): Promise<{ success: boolean; queued?: boolean }>;
}

/** What index.ts provides. */
export interface RuntimeFallbackWiringContext {
	crewlyHome: string;
	storage: StorageLike;
	registration: () => RegistrationLike | null;
	/** Whether a PTY session exists */
	sessionExists: (sessionName: string) => boolean;
	notifier: () => FallbackOwnerNotifier | null;
	machineName: () => string;
	logger: FallbackLogger;
}

/** Crewly Agent model provider → settings API key provider. */
const KEY_PROVIDER: Readonly<Record<string, ApiKeyProvider>> = {
	deepseek: 'deepseek',
	google: 'gemini',
	anthropic: 'anthropic',
	openai: 'openai',
	qwen: 'qwen',
	kimi: 'kimi',
	glm: 'glm',
	minimax: 'minimax',
	openrouter: 'openrouter',
};

/**
 * Write a handover file for a runtime change.
 *
 * @param crewlyHome - CREWLY_HOME
 * @param req - What changes
 * @param cwd - The agent's working directory (Claude transcripts are keyed on it)
 * @param now - Clock
 * @returns The file path
 */
export function writeRuntimeHandover(crewlyHome: string, req: HandoverRequest, cwd: string | undefined, now: Date = new Date()): string {
	const dir = path.join(crewlyHome, ORC_CONVERSATION_CONSTANTS.HANDOVER_DIR);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${req.sessionName}-runtime-${req.direction}-${now.toISOString().replace(/[:.]/g, '-')}.md`);
	let summary = '';
	const from = parseRuntimeTarget(req.from);
	if (from.runtime === RUNTIME_TYPES.CLAUDE_CODE && req.conversationId && cwd) {
		// Another Claude Code account keeps its transcripts in its own config dir.
		const claudeHome = from.account ? claudeAccountConfigDir(from.account) : undefined;
		summary = buildHandoverSummary(claudeTranscriptPath({ sessionId: req.conversationId, cwd, ...(claudeHome ? { claudeHome } : {}) }));
	}
	// The source conversation cannot be read (Antigravity, or no id): carry the
	// session's previous handover forward instead of dropping what it held.
	const carried = summary ? '' : chainedHandoverBlock(latestHandoverFile(dir, req.sessionName, file));
	const why =
		req.direction === 'switch'
			? brand`You were running on ${runtimeLabel(req.from)}. It ran out of usage, so Crewly moved you to ${runtimeLabel(req.to)} until it resets.`
			: req.direction === 'upgrade'
				? brand`You were running on ${runtimeLabel(req.from)}. ${runtimeLabel(req.to)} has usage again and comes first in your fallback order, so Crewly moved you there.`
				: brand`You ran on ${runtimeLabel(req.from)} while ${runtimeLabel(req.to)} was out of usage. ${runtimeLabel(req.to)} is back, so Crewly moved you back.`;
	fs.writeFileSync(
		file,
		[
			'# Handover: runtime change',
			'',
			why,
			brandText('Everything Crewly tracks — tasks, teams, OKRs, wiki — is still there; this file keeps only the end of what was said before.'),
			...(req.workItem ? ['', `You were on WorkItem ${req.workItem.id} ("${req.workItem.title}"). Continue it.`] : []),
			'',
			withHandoverPointers(
				summary ||
					[`_The ${runtimeLabel(req.from)} conversation is not readable here; check your WorkItems and wiki for where you were._`, ...(carried ? ['', carried] : [])].join('\n'),
				{ sessionName: req.sessionName, crewlyHome },
			),
			'',
		].join('\n'),
		'utf-8',
	);
	return file;
}

/**
 * Build the probe targets for the providers the Crewly Agent runtime uses.
 *
 * A provider without a saved key is skipped. The base URL is the one the agent
 * runs with: Settings first, then the vendor's env var (as the runtime reads it).
 *
 * @param input.models - Provider and model per agent in use
 * @param input.savedBaseUrls - `general.compatibleBaseUrls` from Settings
 * @param input.getApiKey - Reads the saved key for a settings key provider
 * @param input.env - Process environment
 * @returns One target per provider with a key
 */
export async function buildCrewlyAgentTargets(input: {
	models: Array<{ provider: string; model?: string }>;
	savedBaseUrls: Record<string, string | undefined>;
	getApiKey: (keyProvider: ApiKeyProvider) => Promise<string | undefined>;
	env: NodeJS.ProcessEnv;
}): Promise<CrewlyAgentProbeTarget[]> {
	const targets: CrewlyAgentProbeTarget[] = [];
	for (const { provider, model } of input.models) {
		const keyProvider = KEY_PROVIDER[provider];
		if (!keyProvider) continue;
		const apiKey = await input.getApiKey(keyProvider);
		if (!apiKey || !apiKey.trim()) continue;
		const envVar = (COMPATIBLE_BASE_URL_ENV_VARS as Record<string, string | undefined>)[provider];
		const baseUrl = (input.savedBaseUrls[provider] ?? '').trim() || (envVar ? (input.env[envVar] ?? '').trim() : '');
		targets.push({ provider, apiKey: apiKey.trim(), ...(model ? { model } : {}), ...(baseUrl ? { baseUrl } : {}) });
	}
	return targets;
}

/**
 * Build the backend's runtime-fallback service, register its hooks and the
 * instance, and start its tick.
 *
 * @param ctx - Backend context
 * @returns The running service
 */
export function startBackendRuntimeFallback(ctx: RuntimeFallbackWiringContext): RuntimeFallbackService {
	const probe = createRuntimeUsageProbe({
		crewlyAgentTargets: async (): Promise<CrewlyAgentProbeTarget[]> => {
			const { getSettingsService } = await import('../settings/settings.service.js');
			const settings = getSettingsService();
			return buildCrewlyAgentTargets({
				models: await crewlyAgentModelsInUse(ctx.storage),
				savedBaseUrls: (await settings.getSettings().catch(() => null))?.general?.compatibleBaseUrls ?? {},
				getApiKey: (keyProvider) => settings.getApiKey(keyProvider, { runtime: RUNTIME_TYPES.CREWLY_AGENT }).catch(() => undefined),
				env: process.env,
			});
		},
		crewlyAgentProfileTarget: async (name: string): Promise<CrewlyAgentProbeTarget | null> => {
			const { getHarnessCredentialsStore } = await import('../harness/harness-credentials.store.js');
			const profile = getHarnessCredentialsStore().getCrewlyAgentProfile(name);
			if (!profile) return null;
			const { getSettingsService } = await import('../settings/settings.service.js');
			const [provider, ...rest] = profile.model.split('/');
			const savedBaseUrls = (await getSettingsService().getSettings().catch(() => null))?.general?.compatibleBaseUrls ?? {};
			const envVar = (COMPATIBLE_BASE_URL_ENV_VARS as Record<string, string | undefined>)[provider ?? ''];
			const baseUrl = ((savedBaseUrls as Record<string, string | undefined>)[provider ?? ''] ?? '').trim() || (envVar ? (process.env[envVar] ?? '').trim() : '');
			return { provider: provider ?? '', apiKey: profile.apiKey, model: rest.join('/'), ...(baseUrl ? { baseUrl } : {}) };
		},
	});

	const findMember = async (sessionName: string) => {
		for (const team of await ctx.storage.getTeams()) {
			const member = team.members.find((m) => m.sessionName === sessionName);
			if (member) return { team, member };
		}
		return null;
	};

	const persistence = async () => {
		const { getSessionStatePersistence } = await import('../session/session-state-persistence.js');
		return getSessionStatePersistence();
	};
	let persistenceSync: Awaited<ReturnType<typeof persistence>> | null = null;
	void persistence()
		.then((p) => {
			persistenceSync = p;
		})
		.catch(() => undefined);

	const getAgent = async (sessionName: string): Promise<FallbackAgentInfo | null> => {
		if (sessionName === ORCHESTRATOR_SESSION_NAME) {
			const status = await ctx.storage.getOrchestratorStatus().catch(() => null);
			return { sessionName, name: 'Orc', primary: status?.runtimeType ?? RUNTIME_TYPES.CLAUDE_CODE, isOrchestrator: true };
		}
		const found = await findMember(sessionName);
		if (!found) return null;
		return {
			sessionName,
			name: found.member.name,
			primary: found.member.runtimeType ?? RUNTIME_TYPES.CLAUDE_CODE,
			memberId: found.member.id,
			teamId: found.team.id,
			isOrchestrator: false,
		};
	};

	const relaunchSession = async (agent: FallbackAgentInfo, reg: RegistrationLike): Promise<boolean> => {
		await stopForRelaunch(reg, agent.sessionName);
		if (agent.isOrchestrator) {
			const { OrchestratorRestartService } = await import('../orchestrator/orchestrator-restart.service.js');
			return OrchestratorRestartService.getInstance().attemptRestart({ planned: true, reason: PLANNED_RELAUNCH_REASON });
		}
		return startMemberSession(
			{
				storage: ctx.storage,
				cwdOf: async (s) => (await persistence().catch(() => null))?.getSessionMetadata(s)?.cwd,
				logger: ctx.logger,
			},
			reg,
			agent.sessionName,
		);
	};

	const service = new RuntimeFallbackService({
		store: new FileRuntimeFallbackStore(path.join(ctx.crewlyHome, RUNTIME_FALLBACK_CONSTANTS.STATE_FILE)),
		getAgent,
		crewlyAgentProfileModel: (name) => crewlyAgentProfileModel(name),
		listSessions: async () => {
			const names: string[] = [ORCHESTRATOR_SESSION_NAME];
			for (const team of await ctx.storage.getTeams()) {
				for (const m of team.members) if (m.sessionName) names.push(m.sessionName);
			}
			return names;
		},
		countAgentsOnRuntime: async (runtime) => {
			let n = 0;
			const orc = await ctx.storage.getOrchestratorStatus().catch(() => null);
			if ((orc?.runtimeType ?? RUNTIME_TYPES.CLAUDE_CODE) === runtime) n += 1;
			for (const team of await ctx.storage.getTeams()) {
				n += team.members.filter((m) => (m.runtimeType ?? RUNTIME_TYPES.CLAUDE_CODE) === runtime).length;
			}
			return n;
		},
		isLive: (sessionName) => {
			try {
				if (ctx.registration()?.isInProcessRuntimeActive(sessionName)) return true;
				return ctx.sessionExists(sessionName);
			} catch {
				return false;
			}
		},
		isBusy: (sessionName) => isAgentBusy(sessionName, RUNTIME_FALLBACK_CONSTANTS.IDLE_QUIET_MS),
		getAvailability: async (settings) => {
			const { getHarnessService } = await import('../harness/harness.service.js');
			const { getSettingsService } = await import('../settings/settings.service.js');
			const harnesses = await getHarnessService().status.listStatuses();
			const provider = settings.crewlyAgentModel.split('/')[0] ?? '';
			const keyProvider = KEY_PROVIDER[provider];
			const key = keyProvider ? await getSettingsService().getApiKey(keyProvider, { runtime: RUNTIME_TYPES.CREWLY_AGENT }).catch(() => undefined) : undefined;
			const { getRuntimeTermsConsentService } = await import('../runtime-terms/runtime-terms-consent.service.js');
			const terms = getRuntimeTermsConsentService();
			// Claude Code's own record of which account dirs are signed in (a keychain login leaves no file).
			await refreshClaudeNativeLogins(listClaudeAccounts().map((name) => ({ account: name, configDir: claudeAccountConfigDir(name) })));
			// agy's own answer for each Antigravity account (its login may live where Crewly does not look).
			const { buildHarnessPath, resolveExecutable, runCommand } = await import('../harness/harness-exec.utils.js');
			const agyPath = harnesses.some((h) => h.id === RUNTIME_TYPES.ANTIGRAVITY_CLI && h.installed)
				? resolveExecutable('agy', buildHarnessPath(process.env.PATH))
				: null;
			if (agyPath) {
				await refreshAntigravityAccountLogins(
					async (env) => (await runCommand(agyPath, ['login', '--status'], { env, timeoutMs: RUNTIME_ACCOUNTS_CONSTANTS.ANTIGRAVITY.LOGIN_STATUS_TIMEOUT_MS })).code,
				);
			}
			return computeRuntimeAvailability({
				...(terms ? { termsBlocked: (runtime: string) => terms.blockedReason(runtime) } : {}),
				harnesses,
				crewlyAgentModel: settings.crewlyAgentModel,
				hasProviderKey: (p) => p === provider && Boolean(key && key.trim()),
				claudeAccounts: describeClaudeAccounts(),
				antigravityApiKey: await hasAntigravityFallbackKey(),
				runtimeAccounts: describeRuntimeAccounts(),
			});
		},
		probe,
		overBudget: () => loginsOverBudget(),
		probeMissesBilling: async (runtime) => {
			const { runtime: base, account } = parseRuntimeTarget(runtime);
			if (base !== RUNTIME_TYPES.CLAUDE_CODE || !account) return false;
			// Over stream-json the agents run in print mode, like the probe: it sees what they see.
			const { isClaudeStreamTransportEnabled } = await import('../agent/claude-stream-runtime.service.js');
			if (isClaudeStreamTransportEnabled()) return false;
			const { getHarnessCredentialsStore } = await import('../harness/harness-credentials.store.js');
			return getHarnessCredentialsStore().listClaudeApiKeyAccounts().includes(account);
		},
		writeHandover: async (req) => {
			const cwd = (await persistence().catch(() => null))?.getSessionMetadata(req.sessionName)?.cwd;
			return writeRuntimeHandover(ctx.crewlyHome, req, cwd);
		},
		getActiveWorkItem: async (sessionName) => {
			const { TaskPoolService } = await import('../task-pool/task-pool.service.js');
			const active = (await TaskPoolService.getInstance().getAllItems()).filter(
				(wi) => wi.target === sessionName && (wi.status === 'running' || wi.status === 'accepted' || wi.status === 'proposed'),
			);
			const rank: Record<string, number> = { running: 0, accepted: 1, proposed: 2 };
			active.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
			const wi = active[0];
			return wi ? { id: wi.id, title: wi.title } : null;
		},
		conversation: {
			get: (s) => persistenceSync?.getSessionId(s),
			set: (s, id) => persistenceSync?.updateSessionId(s, id),
			clear: (s) => persistenceSync?.clearSessionId(s),
		},
		relaunch: async (agent) => {
			const reg = ctx.registration();
			if (!reg) return false;
			// A runtime switch is not a crash or a hang: the restart, heartbeat and
			// hung monitors leave the session alone through the relaunch and its
			// start-up, and the owner gets only the fallback's own message.
			markPlannedRelaunch(agent.sessionName, PLANNED_RELAUNCH_REASON);
			const ok = await relaunchSession(agent, reg).catch(() => false);
			if (ok) markPlannedRelaunch(agent.sessionName, PLANNED_RELAUNCH_REASON);
			else clearPlannedRelaunch(agent.sessionName);
			return ok;
		},
		redeliver: async (sessionName) => {
			const { getOwnerMessageWatchdog } = await import('../messaging/owner-message-watchdog.service.js');
			await getOwnerMessageWatchdog()?.resumeAfterLogin({ sessions: [sessionName] });
		},
		flushQueued: async (sessionName) => {
			const reg = ctx.registration();
			if (!reg) return;
			const { SubAgentMessageQueue } = await import('../messaging/sub-agent-message-queue.service.js');
			const queue = SubAgentMessageQueue.getInstance();
			if (!queue.hasPending(sessionName)) return;
			await queue.flush(sessionName, (data) => reg.sendMessageToAgent(sessionName, data));
		},
		machineName: ctx.machineName,
		notifier: ctx.notifier,
		timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		logger: ctx.logger,
	});

	setRuntimeFallbackService(service);
	setRuntimeFallbackHooks(service);
	// One of the owner's other Claude Code accounts signed in on the phone: it
	// is usable again (issue #942).
	// The owner signed a default login in again (often a different account, or
	// usage bought): a stale out-of-usage mark on it must not outlive that.
	void import('../harness/harness-relogin.service.js')
		.then(({ getHarnessReloginService }) => {
			const relogin = getHarnessReloginService();
			relogin.setAccountLoginHandler((account, harnessId) => {
				if (harnessId === RUNTIME_TYPES.ANTIGRAVITY_CLI) forgetAntigravityAccountLogin(account);
				return service.onAccountLogin(account, harnessId);
			});
			relogin.setHarnessLoginHandler((harnessId) => service.onRuntimeLogin(harnessId));
		})
		.catch((err) => ctx.logger.warn('Could not wire Claude Code account sign-ins', { error: err instanceof Error ? err.message : String(err) }));
	// Usage recorded while a session runs on another login carries that login (Limits view).
	setUsageLoginResolver((sessionName) => service.targetFor(sessionName));
	service.start();
	return service;
}
