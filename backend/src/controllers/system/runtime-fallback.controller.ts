/**
 * Runtime fallback + runtime smoke test endpoints.
 *
 * - `GET  /api/system/runtime-fallback` — settings, runtime availability,
 *   exhausted runtimes and active overrides
 * - `PUT  /api/system/runtime-fallback/settings` — partial settings update
 * - `POST /api/system/runtime-smoke-test { runtime }` — start a smoke test
 *   (`?wait=1` waits for the result, ≤ 5 min)
 * - `GET  /api/system/runtime-smoke-test/:jobId` — a smoke test job
 * - `POST /api/system/runtime-fallback/claude-accounts { name }` — add one of
 *   the owner's other Claude Code accounts and send its sign-in link to the
 *   owner's Slack DM (also: `…/claude-accounts/:name/login` to sign in again)
 * - `POST /api/system/runtime-fallback/claude-accounts/:name/api-key { apiKey }` —
 *   make an account run on an Anthropic API key (pay per use)
 * - `DELETE /api/system/runtime-fallback/claude-accounts/:name` — remove it
 *   (its login, its config dir, and its entries in the fallback orders)
 * - `PUT /api/system/runtime-fallback/antigravity-api-key { apiKey }` — save
 *   the Gemini API key Antigravity CLI falls back to when its Google login
 *   runs out of quota (`antigravity-cli@api`, pay per use), and put that
 *   target in the fallback order right after Antigravity CLI
 *   (`POST` does the same: the relay carries GET and POST only)
 * - `GET /api/system/runtime-fallback/key-box` — the public key a page seals an
 *   API key with. Over the Cloud relay a key is taken sealed only: every
 *   route that takes `apiKey` takes `sealedKey` instead (sealed-key-box.ts)
 * - `DELETE /api/system/runtime-fallback/antigravity-api-key` — forget it
 *   (and take `antigravity-cli@api` out of every fallback order)
 *
 * - `POST /api/system/runtime-fallback/runtime-accounts { runtime, name, apiKey?, model? }` —
 *   add one of the owner's other Antigravity / Codex accounts (its sign-in
 *   link goes to the owner's Slack DM; a Codex account may instead sign in
 *   with an OpenAI API key) or a Crewly Agent profile (`model` + `apiKey`;
 *   a model on the owner's Ollama, `ollama/<name>`, takes no key)
 *   (also: `…/runtime-accounts/:runtime/:name/login` to sign in again)
 * - `DELETE /api/system/runtime-fallback/runtime-accounts/:runtime/:name` —
 *   remove it (its folder or profile, and its entries in the fallback orders)
 *
 * The snapshot routes also return `claudeAccounts` (issue #942),
 * `runtimeAccounts` (Antigravity / Codex accounts, Crewly Agent profiles —
 * never a key) and `antigravityApiKey` (whether that key is saved; the key
 * itself never).
 *
 * specs/2026-10-01-runtime-fallback.md
 *
 * @module controllers/system/runtime-fallback.controller
 */

import { brandText } from '../../../../config/brand.js';
import type { Request, Response, Router } from 'express';
import { RUNTIME_FALLBACK_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';
import { HarnessApiKeyError, HarnessApiKeyService } from '../../services/harness/harness-api-key.service.js';
import { getHarnessCredentialsStore } from '../../services/harness/harness-credentials.store.js';
import {
	ClaudeAccountNameError,
	describeClaudeAccounts,
	ensureClaudeAccountDir,
	removeClaudeAccount,
	setClaudeAccountApiKey,
	requireClaudeAccountName,
	runtimeTarget,
	type ClaudeAccountInfo,
} from '../../services/harness/claude-accounts.js';
import {
	getHarnessReloginService,
	OwnerLoginInputError,
	type OwnerLoginOptions,
	type OwnerLoginResult,
	type OwnerLoginView,
} from '../../services/harness/harness-relogin.service.js';
import {
	describeRuntimeAccounts,
	ensureAntigravityAccountHome,
	ensureCodexAccountHome,
	isLocalModel,
	keyProviderOfModel,
	LOCAL_MODEL_KEY,
	removeRuntimeAccount,
	requireAccountRuntime,
	requireRuntimeAccountName,
	RuntimeAccountError,
	type RuntimeAccountInfo,
} from '../../services/harness/runtime-accounts.js';
import { getSealedKeyBox, SealedKeyError } from '../../services/harness/sealed-key-box.js';
import { localModelProblem, testApiKey } from '../settings/settings.controller.js';
import type { HarnessId } from '../../services/harness/harness.types.js';
import { getApiToken } from '../../services/core/api-token.service.js';
import { ensureOwnerCaller } from './system-control.controller.js';
import { getCallerIdentity } from '../../middleware/caller-identity.middleware.js';
import { getRuntimeFallbackService, type RuntimeFallbackService } from '../../services/runtime-fallback/runtime-fallback.service.js';
import { RuntimeFallbackSettingsError, type RuntimeFallbackSettings } from '../../services/runtime-fallback/runtime-fallback.types.js';
import { LocalSmokeApi, RuntimeSmokeTestService } from '../../services/runtime-fallback/runtime-smoke-test.service.js';
import { getLocalApiBaseUrl } from '../../utils/local-api-url.utils.js';
import {
	getRuntimeTermsConsentService,
	reportRuntimeTermsScreen,
	type RuntimeTermsConsentService,
} from '../../services/runtime-terms/runtime-terms-consent.service.js';

/** A key was sent in the open over the Cloud relay. */
const SEALED_ONLY = 'From here an API key is sent encrypted only. Reload the page and try again.';

/**
 * The API key a request carries: sealed by the page for this process, or in
 * the open from the computer itself. In the open over the Cloud relay it is
 * refused, so no page can get used to sending one that way.
 *
 * @param req - Request (`body.sealedKey` or `body.apiKey`)
 * @param runtime - Runtime the key is for
 * @param name - Login the key is for; empty for a runtime's single key
 * @returns The key as sent (unchecked), or undefined when there is none
 * @throws SealedKeyError with words for the owner
 */
function keyOf(req: Request, runtime: string, name: string): unknown {
	if (req.body?.sealedKey !== undefined) return getSealedKeyBox().open(req.body.sealedKey, runtime, name);
	const caller = getCallerIdentity(req);
	if (req.body?.apiKey && caller.kind === 'relay-owner' && caller.via !== 'local-ide') throw new SealedKeyError(SEALED_ONLY);
	return req.body?.apiKey;
}

/** The owner's other Claude Code accounts (issue #942). */
export interface ClaudeAccountsDeps {
	list: () => ClaudeAccountInfo[];
	/** Create the account's config dir */
	ensure: (name: string) => void;
	remove: (name: string) => void;
	/** Check an Anthropic API key and make the account run on it (throws HarnessApiKeyError on a bad key) */
	setApiKey?: (name: string, rawKey: unknown) => Promise<void>;
	/** Start the phone sign-in for an account (the re-login coordinator) */
	startLogin: (harnessId: HarnessId, options: OwnerLoginOptions) => OwnerLoginResult;
}

/** The owner's other Antigravity / Codex accounts and Crewly Agent profiles. */
export interface RuntimeAccountsDeps {
	list: () => RuntimeAccountInfo[];
	/** Create (or refresh) an Antigravity / Codex account's folder */
	ensure: (runtime: string, name: string) => void;
	remove: (runtime: string, name: string) => void;
	/** Start the phone sign-in of an Antigravity / Codex account (the re-login coordinator) */
	startLogin: (harnessId: HarnessId, options: OwnerLoginOptions) => OwnerLoginResult;
	/** Sign a Codex account in with an OpenAI API key (throws HarnessApiKeyError on a bad key) */
	setCodexApiKey: (name: string, rawKey: unknown) => Promise<void>;
	/** Check a Crewly Agent profile's key with its provider (a local model: with Ollama) and save the profile (throws HarnessApiKeyError when it cannot run) */
	setProfile: (name: string, model: string, rawKey: unknown) => Promise<void>;
}

/** The Gemini API key Antigravity CLI falls back to (`antigravity-cli@api`). */
export interface AntigravityApiKeyDeps {
	/** Whether one is saved */
	has: () => boolean;
	/** Check the key with the Gemini API and save it (throws HarnessApiKeyError on a bad key) */
	set: (rawKey: unknown) => Promise<void>;
	/** Forget it */
	clear: () => void;
}

/** Dependencies (tests inject fakes). */
/** Sign-ins started from the dashboard: their link and code, a pasted code, Cancel. */
export interface DashboardLoginsDeps {
	/** Account null: the runtime's main (default) sign-in */
	status: (harnessId: HarnessId, account: string | null) => OwnerLoginView;
	/** Type a pasted code into the sign-in (throws OwnerLoginInputError when none runs) */
	submit: (harnessId: HarnessId, account: string | null, code: string) => OwnerLoginView;
	cancel: (harnessId: HarnessId, account: string | null) => OwnerLoginView;
	/** Start the main sign-in of a runtime from the page (quiet: nothing goes to Slack) */
	startMain?: (harnessId: HarnessId) => OwnerLoginResult;
}

/** Runtimes whose main (default) sign-in can be started from the page. */
export const MAIN_LOGIN_RUNTIMES: readonly string[] = [RUNTIME_TYPES.CLAUDE_CODE, RUNTIME_TYPES.CODEX_CLI, RUNTIME_TYPES.ANTIGRAVITY_CLI];

/** What the page says once a sign-in started: it shows the link itself. */
export const IN_PAGE_LOGIN_NEXT = 'Open the link below and sign in with that account.';

export interface RuntimeFallbackControllerDeps {
	fallback: () =>
		| (Pick<RuntimeFallbackService, 'snapshot' | 'updateSettings'> &
				Partial<Pick<RuntimeFallbackService, 'getSettings' | 'invalidateAvailability' | 'addToChains' | 'onAccountLogin'>>)
		| null;
	/** Antigravity / Codex accounts and Crewly Agent profiles (absent in tests that do not need them) */
	runtimeAccounts?: () => RuntimeAccountsDeps;
	/** Claude Code accounts (absent in tests that do not need them) */
	accounts?: () => ClaudeAccountsDeps;
	/** The fallback Gemini API key of Antigravity CLI (absent in tests that do not need it) */
	antigravityApiKey?: () => AntigravityApiKeyDeps;
	smoke: () => Pick<RuntimeSmokeTestService, 'start' | 'get'>;
	/** Dashboard sign-ins (absent in tests that do not need them) */
	logins?: () => DashboardLoginsDeps;
	/** Runtime Terms consent (absent in tests that do not need it) */
	terms?: () => Pick<RuntimeTermsConsentService, 'reportTermsScreen' | 'supports' | 'blockedReason'> | null;
}

let smokeService: RuntimeSmokeTestService | null = null;

/**
 * The backend's smoke test service (one per process, shared with the
 * runtime Terms consent flow).
 *
 * @returns The service
 */
export function getRuntimeSmokeTestService(): RuntimeSmokeTestService {
	smokeService ??= new RuntimeSmokeTestService({
		api: new LocalSmokeApi(getLocalApiBaseUrl, getApiToken),
		crewlyAgentModel: () => getRuntimeFallbackService()?.getSettings().crewlyAgentModel ?? RUNTIME_FALLBACK_CONSTANTS.DEFAULT_CREWLY_AGENT_MODEL,
		// A Terms screen asks the owner with a Slack card (specs/2026-10-01-runtime-terms-consent.md).
		onTermsScreen: (runtime, report) => reportRuntimeTermsScreen(runtime, { source: 'smoke_test', ownerInitiated: report.ownerInitiated }),
	});
	return smokeService;
}

/** Default dependencies: the backend's services. */
function defaultDeps(): RuntimeFallbackControllerDeps {
	return {
		fallback: () => getRuntimeFallbackService(),
		smoke: getRuntimeSmokeTestService,
		terms: getRuntimeTermsConsentService,
		accounts: () => ({
			list: () => describeClaudeAccounts(),
			ensure: (name) => void ensureClaudeAccountDir(name),
			remove: (name) => removeClaudeAccount(name),
			setApiKey: async (name, rawKey) => setClaudeAccountApiKey(name, await new HarnessApiKeyService().checkClaudeAccountKey(rawKey)),
			startLogin: (harnessId, options) => getHarnessReloginService().startOwnerLogin(harnessId, options),
		}),
		runtimeAccounts: () => ({
			list: () => describeRuntimeAccounts(),
			ensure: (runtime, name) => {
				if (runtime === RUNTIME_TYPES.ANTIGRAVITY_CLI) ensureAntigravityAccountHome(name);
				else if (runtime === RUNTIME_TYPES.CODEX_CLI) ensureCodexAccountHome(name);
			},
			remove: (runtime, name) => removeRuntimeAccount(runtime, name),
			startLogin: (harnessId, options) => getHarnessReloginService().startOwnerLogin(harnessId, options),
			setCodexApiKey: async (name, rawKey) => {
				await new HarnessApiKeyService().loginCodexAccountWithKey(ensureCodexAccountHome(name), rawKey);
				getHarnessCredentialsStore().setCodexApiKeyAccount(name, true);
			},
			setProfile: async (name, model, rawKey) => {
				if (isLocalModel(model)) {
					const problem = await localModelProblem(model);
					if (problem) throw new HarnessApiKeyError('invalid_key', problem);
					getHarnessCredentialsStore().setCrewlyAgentProfile(name, model, LOCAL_MODEL_KEY);
					return;
				}
				const key = typeof rawKey === 'string' ? rawKey.trim() : '';
				const provider = keyProviderOfModel(model);
				if (!provider) throw new HarnessApiKeyError('invalid_key', `${model} has no API key provider`);
				if (key.length < 8 || /\s/.test(key)) throw new HarnessApiKeyError('invalid_key', 'That does not look like an API key');
				const check = await testApiKey(provider, key);
				if (!check.valid) throw new HarnessApiKeyError('invalid_key', `The key did not work: ${check.error ?? 'rejected'}`);
				getHarnessCredentialsStore().setCrewlyAgentProfile(name, model, key);
			},
		}),
		logins: () => ({
			status: (harnessId, account) => getHarnessReloginService().ownerLoginStatus(harnessId, account),
			submit: (harnessId, account, code) => getHarnessReloginService().submitOwnerLoginCode(harnessId, account, code),
			cancel: (harnessId, account) => getHarnessReloginService().cancelOwnerLogin(harnessId, account),
			startMain: (harnessId) => getHarnessReloginService().startOwnerLogin(harnessId, { requestedBy: 'dashboard', quiet: true }),
		}),
		antigravityApiKey: () => ({
			has: () => getHarnessCredentialsStore().getAntigravityFallbackApiKey() !== null,
			set: async (rawKey) => getHarnessCredentialsStore().setAntigravityFallbackApiKey(await new HarnessApiKeyService().checkAntigravityFallbackKey(rawKey)),
			clear: () => getHarnessCredentialsStore().clearAntigravityFallbackApiKey(),
		}),
	};
}

/**
 * The snapshot plus the owner's other Claude Code accounts.
 *
 * @param fallback - The service
 * @param deps - Dependencies
 * @returns Snapshot with `claudeAccounts`
 */
async function fullSnapshot(
	fallback: Pick<RuntimeFallbackService, 'snapshot'>,
	deps: RuntimeFallbackControllerDeps,
): Promise<
	Awaited<ReturnType<RuntimeFallbackService['snapshot']>> & {
		claudeAccounts: Array<Omit<ClaudeAccountInfo, 'configDir'>>;
		runtimeAccounts: RuntimeAccountInfo[];
		antigravityApiKey: boolean;
	}
> {
	let claudeAccounts: Array<Omit<ClaudeAccountInfo, 'configDir'>> = [];
	try {
		claudeAccounts = (deps.accounts?.().list() ?? []).map(({ name, target, signedIn, kind }) => ({ name, target, signedIn, kind }));
	} catch {
		claudeAccounts = [];
	}
	let antigravityApiKey = false;
	try {
		antigravityApiKey = deps.antigravityApiKey?.().has() ?? false;
	} catch {
		antigravityApiKey = false;
	}
	let runtimeAccounts: RuntimeAccountInfo[] = [];
	try {
		runtimeAccounts = deps.runtimeAccounts?.().list() ?? [];
	} catch {
		runtimeAccounts = [];
	}
	return { ...(await fallback.snapshot()), claudeAccounts, runtimeAccounts, antigravityApiKey };
}

/**
 * A chain with `antigravity-cli@api` right after its last Antigravity CLI
 * entry (at the end when it has none).
 *
 * @param chain - Fallback order
 * @returns The same array when the target is already in it, else a new one
 */
export function withAntigravityApiTarget(chain: readonly string[]): string[] {
	const target = RUNTIME_FALLBACK_CONSTANTS.ANTIGRAVITY_API_TARGET;
	if (chain.includes(target)) return chain as string[];
	const at = chain.lastIndexOf(RUNTIME_TYPES.ANTIGRAVITY_CLI);
	const next = [...chain];
	next.splice(at < 0 ? next.length : at + 1, 0, target);
	return next;
}

/**
 * Take a target out of every fallback order.
 *
 * @param fallback - The service
 * @param target - Runtime target
 */
function removeFromChains(
	fallback: Pick<RuntimeFallbackService, 'updateSettings'> & Partial<Pick<RuntimeFallbackService, 'getSettings'>>,
	target: string,
): void {
	const settings = fallback.getSettings?.();
	if (!settings) return;
	const memberChains: Record<string, string[] | null> = {};
	for (const [memberId, chain] of Object.entries(settings.memberChains)) {
		const next = chain.filter((r) => r !== target);
		memberChains[memberId] = next.length > 0 ? next : null;
	}
	const runtimeChains: Record<string, string[] | null> = {};
	for (const [runtime, chain] of Object.entries(settings.runtimeChains ?? {})) {
		const next = chain.filter((r) => r !== target);
		runtimeChains[runtime] = next.length > 0 ? next : null;
	}
	fallback.updateSettings({
		chain: settings.chain.filter((r) => r !== target),
		memberChains,
		...(Object.keys(runtimeChains).length > 0 ? { runtimeChains } : {}),
	});
}

/**
 * A runtime the owner re-added to a fallback order after "Don't agree" (or
 * a failed setup): ask about its Terms again.
 *
 * @param deps - Dependencies
 * @param before - Settings before the update
 * @param after - Settings after it
 */
function askAgainForReAdded(deps: RuntimeFallbackControllerDeps, before: RuntimeFallbackSettings, after: RuntimeFallbackSettings): void {
	const terms = deps.terms?.();
	if (!terms) return;
	const had = new Set([...before.chain, ...Object.values(before.memberChains).flat()]);
	const now = new Set([...after.chain, ...Object.values(after.memberChains).flat()]);
	for (const runtime of now) {
		if (had.has(runtime) || !terms.supports(runtime) || !terms.blockedReason(runtime)) continue;
		void terms.reportTermsScreen(runtime, { source: 'chain', ownerInitiated: true }).catch(() => undefined);
	}
}

/**
 * Register the routes.
 *
 * @param router - The /api router
 * @param deps - Dependencies (default: the backend's)
 */
export function registerRuntimeFallbackRoutes(router: Router, deps: RuntimeFallbackControllerDeps = defaultDeps()): void {
	router.get('/system/runtime-fallback', async (_req: Request, res: Response) => {
		const fallback = deps.fallback();
		if (!fallback) {
			res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
			return;
		}
		try {
			res.json({ success: true, data: await fullSnapshot(fallback, deps) });
		} catch (err) {
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	});

	const saveSettings = async (req: Request, res: Response): Promise<void> => {
		if (!ensureOwnerCaller(req, res, `${req.method} /system/runtime-fallback/settings`)) return;
		const fallback = deps.fallback();
		if (!fallback) {
			res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
			return;
		}
		try {
			const before = fallback.getSettings?.();
			const after = fallback.updateSettings(req.body);
			if (before && after) askAgainForReAdded(deps, before, after);
			res.json({ success: true, data: await fullSnapshot(fallback, deps) });
		} catch (err) {
			if (err instanceof RuntimeFallbackSettingsError) {
				res.status(400).json({ success: false, error: err.message });
				return;
			}
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	};
	router.put('/system/runtime-fallback/settings', saveSettings);
	// The IDE's relay carries GET and POST only.
	router.post('/system/runtime-fallback/settings', saveSettings);

	/**
	 * Start the phone sign-in of an account and answer with the snapshot.
	 *
	 * @param res - Response
	 * @param name - Account name (valid)
	 * @param status - HTTP status on success
	 */
	const signInAccount = async (res: Response, name: string, status: number): Promise<void> => {
		const fallback = deps.fallback();
		const accounts = deps.accounts?.();
		if (!fallback || !accounts) {
			res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
			return;
		}
		try {
			accounts.ensure(name);
			fallback.invalidateAvailability?.();
			const login = accounts.startLogin(RUNTIME_TYPES.CLAUDE_CODE as HarnessId, { account: name, requestedBy: 'dashboard', quiet: true });
			const dmAvailable = login.status !== 'no_broker_login' && login.dmAvailable;
			res.status(status).json({
				success: true,
				data: {
					...(await fullSnapshot(fallback, deps)),
					login: {
						account: name,
						target: runtimeTarget(RUNTIME_TYPES.CLAUDE_CODE, name),
						status: login.status,
						dmAvailable,
						inPage: login.status !== 'no_broker_login',
						next: login.status === 'no_broker_login' ? login.message : IN_PAGE_LOGIN_NEXT,
					},
				},
			});
		} catch (err) {
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	};

	router.post('/system/runtime-fallback/claude-accounts', async (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'POST /system/runtime-fallback/claude-accounts')) return;
		let name: string;
		try {
			name = requireClaudeAccountName(req.body?.name);
		} catch (err) {
			res.status(400).json({ success: false, error: err instanceof ClaudeAccountNameError ? err.message : String(err) });
			return;
		}
		await signInAccount(res, name, 201);
	});

	// An account that runs on an Anthropic API key (pay per use) instead of a
	// subscription login. The key is never echoed back or logged.
	router.post('/system/runtime-fallback/claude-accounts/:name/api-key', async (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'POST /system/runtime-fallback/claude-accounts/:name/api-key')) return;
		const fallback = deps.fallback();
		const accounts = deps.accounts?.();
		if (!fallback || !accounts?.setApiKey) {
			res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
			return;
		}
		let name: string;
		try {
			name = requireClaudeAccountName(req.params.name);
		} catch (err) {
			res.status(400).json({ success: false, error: err instanceof ClaudeAccountNameError ? err.message : String(err) });
			return;
		}
		try {
			await accounts.setApiKey(name, keyOf(req, RUNTIME_TYPES.CLAUDE_CODE, name));
			fallback.invalidateAvailability?.();
			// A saved key is this account's sign-in: re-check an out-of-credit mark, off the request.
			void Promise.resolve(fallback.onAccountLogin?.(name)).catch(() => undefined);
			res.status(201).json({ success: true, data: await fullSnapshot(fallback, deps) });
		} catch (err) {
			if (err instanceof HarnessApiKeyError || err instanceof SealedKeyError) {
				res.status(400).json({ success: false, error: err.message });
				return;
			}
			res.status(500).json({ success: false, error: 'Could not save the API key.' });
		}
	});

	router.post('/system/runtime-fallback/claude-accounts/:name/login', async (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'POST /system/runtime-fallback/claude-accounts/:name/login')) return;
		let name: string;
		try {
			name = requireClaudeAccountName(req.params.name);
		} catch (err) {
			res.status(400).json({ success: false, error: err instanceof ClaudeAccountNameError ? err.message : String(err) });
			return;
		}
		if (!(deps.accounts?.().list() ?? []).some((a) => a.name === name)) {
			res.status(404).json({ success: false, error: `No Claude Code account "${name}"` });
			return;
		}
		await signInAccount(res, name, 202);
	});

	const removeClaudeAccount = async (req: Request, res: Response): Promise<void> => {
		if (!ensureOwnerCaller(req, res, 'DELETE /system/runtime-fallback/claude-accounts/:name')) return;
		const fallback = deps.fallback();
		const accounts = deps.accounts?.();
		if (!fallback || !accounts) {
			res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
			return;
		}
		let name: string;
		try {
			name = requireClaudeAccountName(req.params.name);
		} catch (err) {
			res.status(400).json({ success: false, error: err instanceof ClaudeAccountNameError ? err.message : String(err) });
			return;
		}
		try {
			const target = runtimeTarget(RUNTIME_TYPES.CLAUDE_CODE, name);
			const on = (await fallback.snapshot()).overrides.filter((o) => o.runtime === target);
			if (on.length > 0) {
				res.status(409).json({
					success: false,
					error: `${on.length} agent${on.length === 1 ? ' runs' : 's run'} on this account right now (${on.map((o) => o.sessionName).join(', ')}). Remove it once they have switched back.`,
				});
				return;
			}
			// Out of every fallback order first, so no agent is moved onto it meanwhile.
			const settings = fallback.getSettings?.();
			if (settings) {
				const memberChains: Record<string, string[] | null> = {};
				for (const [memberId, chain] of Object.entries(settings.memberChains)) {
					const next = chain.filter((r) => r !== target);
					memberChains[memberId] = next.length > 0 ? next : null;
				}
				fallback.updateSettings({ chain: settings.chain.filter((r) => r !== target), memberChains });
			}
			accounts.remove(name);
			fallback.invalidateAvailability?.();
			res.json({ success: true, data: await fullSnapshot(fallback, deps) });
		} catch (err) {
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	};
	router.delete('/system/runtime-fallback/claude-accounts/:name', removeClaudeAccount);
	// The same over the relay, which carries GET and POST only (the portal's Limits page).
	router.post('/system/runtime-fallback/claude-accounts/:name/remove', removeClaudeAccount);

	/**
	 * Validate `:runtime` / `:name` (or body fields) of a runtime-account route.
	 *
	 * @param res - Response (answered with 400 when invalid)
	 * @param rawRuntime - Runtime as given
	 * @param rawName - Name as given
	 * @returns The runtime and name, or null when answered
	 */
	const accountParams = (res: Response, rawRuntime: unknown, rawName: unknown): { runtime: string; name: string } | null => {
		try {
			return { runtime: requireAccountRuntime(rawRuntime), name: requireRuntimeAccountName(rawName) };
		} catch (err) {
			res.status(400).json({ success: false, error: err instanceof RuntimeAccountError ? err.message : String(err) });
			return null;
		}
	};

	/**
	 * Start the phone sign-in of an Antigravity / Codex account and answer with the snapshot.
	 *
	 * @param res - Response
	 * @param runtime - `antigravity-cli` or `codex-cli`
	 * @param name - Account name (valid)
	 * @param status - HTTP status on success
	 */
	const signInRuntimeAccount = async (res: Response, runtime: string, name: string, status: number): Promise<void> => {
		const fallback = deps.fallback();
		const accounts = deps.runtimeAccounts?.();
		if (!fallback || !accounts) {
			res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
			return;
		}
		try {
			accounts.ensure(runtime, name);
			fallback.invalidateAvailability?.();
			const login = accounts.startLogin(runtime as HarnessId, { account: name, requestedBy: 'dashboard', quiet: true });
			const dmAvailable = login.status !== 'no_broker_login' && login.dmAvailable;
			res.status(status).json({
				success: true,
				data: {
					...(await fullSnapshot(fallback, deps)),
					login: {
						account: name,
						target: runtimeTarget(runtime, name),
						status: login.status,
						dmAvailable,
						inPage: login.status !== 'no_broker_login',
						next: login.status === 'no_broker_login' ? login.message : IN_PAGE_LOGIN_NEXT,
					},
				},
			});
		} catch (err) {
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	};

	// Add an Antigravity / Codex account (sign-in link to Slack, or a Codex
	// API key) or a Crewly Agent profile. Keys are never echoed back or logged.
	router.post('/system/runtime-fallback/runtime-accounts', async (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'POST /system/runtime-fallback/runtime-accounts')) return;
		const params = accountParams(res, req.body?.runtime, req.body?.name);
		if (!params) return;
		const { runtime, name } = params;
		let apiKey: unknown;
		try {
			apiKey = keyOf(req, runtime, name);
		} catch (err) {
			res.status(400).json({ success: false, error: err instanceof SealedKeyError ? err.message : 'Could not read the API key.' });
			return;
		}
		const hasKey = typeof apiKey === 'string' && apiKey.trim().length > 0;
		if (runtime === RUNTIME_TYPES.CREWLY_AGENT || (runtime === RUNTIME_TYPES.CODEX_CLI && hasKey)) {
			const fallback = deps.fallback();
			const accounts = deps.runtimeAccounts?.();
			if (!fallback || !accounts) {
				res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
				return;
			}
			let model = '';
			if (runtime === RUNTIME_TYPES.CREWLY_AGENT) {
				model = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
				if (!/^[a-z0-9-]+\/[A-Za-z0-9._:/-]+$/.test(model) || !(keyProviderOfModel(model) || isLocalModel(model))) {
					res.status(400).json({ success: false, error: 'model must look like provider/model, with a provider that takes an API key, or ollama/<model>' });
					return;
				}
				if (!hasKey && !isLocalModel(model)) {
					res.status(400).json({ success: false, error: 'A profile needs its API key' });
					return;
				}
			}
			try {
				if (runtime === RUNTIME_TYPES.CREWLY_AGENT) await accounts.setProfile(name, model, apiKey);
				else await accounts.setCodexApiKey(name, apiKey);
			} catch (err) {
				if (err instanceof HarnessApiKeyError) {
					res.status(400).json({ success: false, error: err.message });
					return;
				}
				res.status(500).json({ success: false, error: 'Could not save the account.' });
				return;
			}
			try {
				// Usable at once: in the fallback order after its runtime's last entry.
				fallback.addToChains?.(runtimeTarget(runtime, name));
				fallback.invalidateAvailability?.();
				res.status(201).json({ success: true, data: await fullSnapshot(fallback, deps) });
			} catch (err) {
				res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
			}
			return;
		}
		await signInRuntimeAccount(res, runtime, name, 201);
	});

	router.post('/system/runtime-fallback/runtime-accounts/:runtime/:name/login', async (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'POST /system/runtime-fallback/runtime-accounts/:runtime/:name/login')) return;
		const params = accountParams(res, req.params.runtime, req.params.name);
		if (!params) return;
		if (params.runtime === RUNTIME_TYPES.CREWLY_AGENT) {
			res.status(400).json({ success: false, error: brandText('A Crewly Agent profile has no sign-in: save its key again instead.') });
			return;
		}
		if (!(deps.runtimeAccounts?.().list() ?? []).some((a) => a.runtime === params.runtime && a.name === params.name)) {
			res.status(404).json({ success: false, error: `No ${params.runtime} account "${params.name}"` });
			return;
		}
		await signInRuntimeAccount(res, params.runtime, params.name, 202);
	});

	const removeRuntimeAccount = async (req: Request, res: Response): Promise<void> => {
		if (!ensureOwnerCaller(req, res, 'DELETE /system/runtime-fallback/runtime-accounts/:runtime/:name')) return;
		const fallback = deps.fallback();
		const accounts = deps.runtimeAccounts?.();
		if (!fallback || !accounts) {
			res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
			return;
		}
		const params = accountParams(res, req.params.runtime, req.params.name);
		if (!params) return;
		try {
			const target = runtimeTarget(params.runtime, params.name);
			const on = (await fallback.snapshot()).overrides.filter((o) => o.runtime === target);
			if (on.length > 0) {
				res.status(409).json({
					success: false,
					error: `${on.length} agent${on.length === 1 ? ' runs' : 's run'} on this account right now (${on.map((o) => o.sessionName).join(', ')}). Remove it once they have switched back.`,
				});
				return;
			}
			// Out of every fallback order first, so no agent is moved onto it meanwhile.
			removeFromChains(fallback, target);
			accounts.remove(params.runtime, params.name);
			fallback.invalidateAvailability?.();
			res.json({ success: true, data: await fullSnapshot(fallback, deps) });
		} catch (err) {
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	};
	router.delete('/system/runtime-fallback/runtime-accounts/:runtime/:name', removeRuntimeAccount);
	// The same over the relay, which carries GET and POST only (the portal's Limits page).
	router.post('/system/runtime-fallback/runtime-accounts/:runtime/:name/remove', removeRuntimeAccount);

	/**
	 * The login a dashboard sign-in is for, from the route (`claude-code`,
	 * `codex-cli` or `antigravity-cli`, and an account name); answers 400/503
	 * itself and returns null when it cannot.
	 *
	 * @param req - Request
	 * @param res - Response
	 * @returns Harness, account and the sign-in service, or null
	 */
	const loginParams = (req: Request, res: Response): { harnessId: HarnessId; account: string | null; logins: DashboardLoginsDeps } | null => {
		const logins = deps.logins?.();
		if (!logins) {
			res.status(503).json({ success: false, error: brandText('Sign-in is not ready yet — Crewly is still starting.') });
			return null;
		}
		const runtime = String(req.params.runtime ?? '');
		const isMain = req.params.name === RUNTIME_FALLBACK_CONSTANTS.MAIN_LOGIN_NAME;
		if (isMain && MAIN_LOGIN_RUNTIMES.includes(runtime)) return { harnessId: runtime as HarnessId, account: null, logins };
		try {
			if (runtime === RUNTIME_TYPES.CLAUDE_CODE) return { harnessId: runtime as HarnessId, account: requireClaudeAccountName(req.params.name), logins };
			if (runtime === RUNTIME_TYPES.CODEX_CLI || runtime === RUNTIME_TYPES.ANTIGRAVITY_CLI) {
				return { harnessId: runtime as HarnessId, account: requireRuntimeAccountName(req.params.name), logins };
			}
		} catch (err) {
			res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
			return null;
		}
		res.status(400).json({ success: false, error: 'Only Claude Code, Codex and Antigravity accounts sign in here.' });
		return null;
	};

	// Start a runtime's main (default) sign-in from the page. Accounts start
	// through their own routes; this one is only for `_main`. Nothing about it
	// goes to Slack: the page polls GET .../logins/:runtime/_main for the link.
	router.post('/system/runtime-fallback/logins/:runtime/:name', (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'POST /system/runtime-fallback/logins')) return;
		if (req.params.name !== RUNTIME_FALLBACK_CONSTANTS.MAIN_LOGIN_NAME) {
			res.status(400).json({ success: false, error: 'Accounts sign in through their own route; this starts the main sign-in only.' });
			return;
		}
		const p = loginParams(req, res);
		if (!p) return;
		if (!p.logins.startMain) {
			res.status(503).json({ success: false, error: brandText('Sign-in is not ready yet — Crewly is still starting.') });
			return;
		}
		try {
			const login = p.logins.startMain(p.harnessId);
			if (login.status === 'no_broker_login') {
				res.status(400).json({ success: false, error: login.message });
				return;
			}
			res.json({ success: true, data: { status: login.status, progress: p.logins.status(p.harnessId, null) } });
		} catch (err) {
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	});

	// How a dashboard sign-in is going: its link, its code, or how it ended.
	router.get('/system/runtime-fallback/logins/:runtime/:name', (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'GET /system/runtime-fallback/logins')) return;
		const p = loginParams(req, res);
		if (!p) return;
		res.json({ success: true, data: p.logins.status(p.harnessId, p.account) });
	});

	// A code the owner pasted on the page (Claude's sign-in asks for one). Never logged.
	router.post('/system/runtime-fallback/logins/:runtime/:name/code', (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'POST /system/runtime-fallback/logins/code')) return;
		const p = loginParams(req, res);
		if (!p) return;
		const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
		if (!code || code.length > RUNTIME_FALLBACK_CONSTANTS.MAX_LOGIN_CODE_LENGTH || /[\r\n]/.test(code)) {
			res.status(400).json({ success: false, error: 'Paste the code the sign-in page showed.' });
			return;
		}
		try {
			res.json({ success: true, data: p.logins.submit(p.harnessId, p.account, code) });
		} catch (err) {
			if (err instanceof OwnerLoginInputError) {
				res.status(409).json({ success: false, error: err.message, code: err.code });
				return;
			}
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	});

	// Cancel a dashboard sign-in.
	const cancelLogin = (req: Request, res: Response): void => {
		if (!ensureOwnerCaller(req, res, 'DELETE /system/runtime-fallback/logins')) return;
		const p = loginParams(req, res);
		if (!p) return;
		res.json({ success: true, data: p.logins.cancel(p.harnessId, p.account) });
	};
	router.delete('/system/runtime-fallback/logins/:runtime/:name', cancelLogin);
	// The same over the relay, which carries GET and POST only (the portal's Limits page).
	router.post('/system/runtime-fallback/logins/:runtime/:name/cancel', cancelLogin);

	// The Gemini API key Antigravity CLI falls back to when its Google login
	// runs out of quota (pay per use). Never echoed back or logged.
	const saveAntigravityKey = async (req: Request, res: Response): Promise<void> => {
		if (!ensureOwnerCaller(req, res, 'PUT /system/runtime-fallback/antigravity-api-key')) return;
		const fallback = deps.fallback();
		const key = deps.antigravityApiKey?.();
		if (!fallback || !key) {
			res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
			return;
		}
		try {
			await key.set(keyOf(req, RUNTIME_TYPES.ANTIGRAVITY_CLI, ''));
		} catch (err) {
			if (err instanceof HarnessApiKeyError || err instanceof SealedKeyError) {
				res.status(400).json({ success: false, error: err.message });
				return;
			}
			res.status(500).json({ success: false, error: 'Could not save the API key.' });
			return;
		}
		try {
			// Usable at once: in the global order right after Antigravity CLI.
			const settings = fallback.getSettings?.();
			if (settings) {
				const chain = withAntigravityApiTarget(settings.chain);
				if (chain !== settings.chain) fallback.updateSettings({ chain });
			}
			fallback.invalidateAvailability?.();
			res.json({ success: true, data: await fullSnapshot(fallback, deps) });
		} catch (err) {
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	};
	router.put('/system/runtime-fallback/antigravity-api-key', saveAntigravityKey);
	// The same over the relay, which carries GET and POST only.
	router.post('/system/runtime-fallback/antigravity-api-key', saveAntigravityKey);

	// What a page seals an API key with. Public by nature; owner-only like the rest here.
	router.get('/system/runtime-fallback/key-box', (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'GET /system/runtime-fallback/key-box')) return;
		res.json({ success: true, data: getSealedKeyBox().publicBox() });
	});

	router.delete('/system/runtime-fallback/antigravity-api-key', async (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'DELETE /system/runtime-fallback/antigravity-api-key')) return;
		const fallback = deps.fallback();
		const key = deps.antigravityApiKey?.();
		if (!fallback || !key) {
			res.status(503).json({ success: false, error: brandText('Runtime fallback is not ready yet — Crewly is still starting.') });
			return;
		}
		try {
			const target = RUNTIME_FALLBACK_CONSTANTS.ANTIGRAVITY_API_TARGET;
			const on = (await fallback.snapshot()).overrides.filter((o) => o.runtime === target);
			if (on.length > 0) {
				res.status(409).json({
					success: false,
					error: `${on.length} agent${on.length === 1 ? ' runs' : 's run'} on this key right now (${on.map((o) => o.sessionName).join(', ')}). Remove it once they have switched back.`,
				});
				return;
			}
			removeFromChains(fallback, target);
			key.clear();
			fallback.invalidateAvailability?.();
			res.json({ success: true, data: await fullSnapshot(fallback, deps) });
		} catch (err) {
			res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
		}
	});

	router.post('/system/runtime-smoke-test', async (req: Request, res: Response) => {
		if (!ensureOwnerCaller(req, res, 'POST /system/runtime-smoke-test')) return;
		const runtime = typeof req.body?.runtime === 'string' ? req.body.runtime : '';
		let started: ReturnType<RuntimeSmokeTestService['start']>;
		try {
			// The owner pressed Test: a Terms screen asks again even after "Don't agree".
			started = deps.smoke().start(runtime, { ownerInitiated: true });
		} catch (err) {
			res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
			return;
		}
		const wait = req.query.wait === '1' || req.query.wait === 'true';
		if (!wait) {
			res.status(202).json({ success: true, data: started.job });
			return;
		}
		const result = await started.done;
		res.json({ success: true, data: { ...started.job, state: 'done', result } });
	});

	router.get('/system/runtime-smoke-test/:jobId', (req: Request, res: Response) => {
		const job = deps.smoke().get(req.params.jobId);
		if (!job) {
			res.status(404).json({ success: false, error: 'No such smoke test' });
			return;
		}
		res.json({ success: true, data: job });
	});
}
