/**
 * Usage probe — does a runtime have usage right now?
 *
 * Reuses the harness-login-probe approach: for Claude Code one tiny
 * print-mode turn (`claude -p … --model haiku --no-session-persistence`) in
 * a scratch directory, with the env an agent gets. Output that matches a
 * usage-limit rule → `limited`; exit 0 → `available`; anything else
 * (network, login, timeout) → `unknown`.
 *
 * For the in-process Crewly Agent: one tiny API call (`max_tokens: 1`) to
 * each provider its agents use, with the stored key. HTTP 402 / a usage or
 * billing error → `limited`; 2xx → `available`; anything else → `unknown`.
 *
 * One of the owner's other Claude Code accounts (`claude-code@<name>`,
 * issue #942) is probed the same way, with that account's config dir and
 * token (claude-accounts.ts) instead of the default login.
 *
 * Other runtimes return `unsupported` (a probe would spend their usage or
 * needs a login Crewly cannot check cheaply); the fallback then relies on the
 * parsed reset time. `unknown` (the probe ran but could not tell) never
 * switches an agent back.
 *
 * The probe never prints or logs a secret.
 *
 * @module services/runtime-fallback/runtime-usage-probe
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HARNESS_CONSTANTS, RUNTIME_TYPES } from '../../constants.js';
import { claudeAccountEnv, parseRuntimeTarget } from '../harness/claude-accounts.js';
import { getHarnessCredentialsStore, type HarnessCredentialsStore } from '../harness/harness-credentials.store.js';
import { buildHarnessPath, resolveExecutable, runCommand } from '../harness/harness-exec.utils.js';
import type { RunCommand } from '../harness/harness.types.js';
import { detectUsageLimit, isExhaustingKind } from './usage-limit-rules.js';
import type { ProbeResult } from './runtime-fallback.service.js';
import { COMPATIBLE_DEFAULT_BASE_URLS } from '../../types/settings.types.js';

/** Model the probe asks DeepSeek for when a target names none (current default). */
const PROBE_DEEPSEEK_DEFAULT_MODEL = 'deepseek-flash';

/**
 * Retired DeepSeek ids that saved settings may still carry. Backend twin of
 * LEGACY_DEEPSEEK_MODELS in packages/crewly-agent/src/runtime/deepseek-models.ts
 * (the backend does not import that package); a test keeps the two in step.
 */
export const PROBE_LEGACY_DEEPSEEK_MODELS: Readonly<Record<string, string>> = Object.freeze({
	'deepseek-chat': 'deepseek-flash',
	'deepseek-reasoner': 'deepseek-flash',
	'deepseek-v4-flash': 'deepseek-flash',
});

/**
 * Maps a saved DeepSeek model id to the id the API accepts, the same way the
 * Crewly Agent request path does. Without it a saved retired name is probed raw,
 * DeepSeek may reject it, the probe reads 'unknown', and the runtime never
 * recovers after a top-up.
 *
 * @param model - Saved model id, with or without a `deepseek/` prefix; may be empty
 * @returns The API model id; the default when none is given
 */
export function probeDeepseekModel(model?: string): string {
	const bare = (model ?? '').trim().replace(/^deepseek\//, '');
	if (!bare) return PROBE_DEEPSEEK_DEFAULT_MODEL;
	return PROBE_LEGACY_DEEPSEEK_MODELS[bare] ?? bare;
}

/** One provider the in-process Crewly Agent uses, with its key. */
export interface CrewlyAgentProbeTarget {
	/** Provider id (`deepseek`, `openai`, `anthropic`, `google`, …) */
	provider: string;
	/** API key (never logged) */
	apiKey: string;
	/** Model id without the provider prefix, when an agent names one */
	model?: string;
	/**
	 * Base URL the user set for an OpenAI-compatible vendor (Qwen, Kimi, GLM,
	 * MiniMax, OpenRouter), if any. Used as is; without one the vendor's
	 * default is used, and a vendor with no default (Qwen) reads as `unknown`.
	 */
	baseUrl?: string;
}

/** Minimal fetch. */
export type ProbeFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

/** Injectable dependencies. */
export interface UsageProbeDeps {
	/** Providers (with keys) the Crewly Agent runtime uses; empty → `unknown` */
	crewlyAgentTargets?: () => Promise<CrewlyAgentProbeTarget[]>;
	/** A Crewly Agent profile's provider, model and key (`crewly-agent@<name>`); null → `unknown` */
	crewlyAgentProfileTarget?: (name: string) => Promise<CrewlyAgentProbeTarget | null>;
	fetch?: ProbeFetch;
	run?: RunCommand;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	resolveCommand?: (command: string) => string | null;
	credentials?: Pick<HarnessCredentialsStore, 'harnessEnvForAgents'>;
	scratchDir?: string;
	timeoutMs?: number;
	/** Env of one of the owner's other Claude Code accounts (default: claude-accounts.ts) */
	accountEnv?: (account: string) => Record<string, string>;
}

/** Env variables that would nest the probe in a Claude session or leak Crewly's token. */
const STRIPPED_ENV = ['CREWLY_API_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'] as const;

/**
 * Classify a Claude probe turn.
 *
 * @param result - Exit code and output
 * @returns `limited`, `available` or `unknown`
 *
 * @example
 * ```ts
 * classifyClaudeUsageProbe({ code: 1, stdout: "You've hit your limit · resets 3pm", stderr: '' }); // 'limited'
 * ```
 */
export function classifyClaudeUsageProbe(result: { code: number | null; stdout: string; stderr: string }): ProbeResult {
	const output = `${result.stdout}\n${result.stderr}`;
	const match = detectUsageLimit(output, RUNTIME_TYPES.CLAUDE_CODE);
	if (match && isExhaustingKind(match.kind)) return 'limited';
	// Print mode (`claude -p`) prints the billing error without the TUI marker the
	// rules need, and may exit 0 or 1. Any such text means the account cannot run.
	if (PRINT_MODE_BILLING_RE.test(output)) return 'limited';
	// Exit 0 alone is not an answer: only the expected short reply counts.
	if (result.code === 0 && PROBE_OK_REPLY_RE.test(result.stdout.trim())) return 'available';
	return 'unknown';
}

/** Print-mode billing failure text, with or without the "· Add funds" tail. */
const PRINT_MODE_BILLING_RE = /credit\s*balance\s*(?:is\s*)?too\s*low/i;

/** A probe answer that looks like the model replied (short, contains "ok"). */
const PROBE_OK_REPLY_RE = /^(?=[\s\S]{0,120}$)[\s\S]*\bok\b/i;

/**
 * Classify a provider's answer to a one-token request.
 *
 * @param status - HTTP status
 * @param body - Response body (never logged)
 * @returns `available` on 2xx, `limited` on 402 or a usage/billing error, else `unknown`
 *
 * @example
 * ```ts
 * classifyProviderProbe(402, '{"error":{"message":"Insufficient Balance"}}'); // 'limited'
 * ```
 */
export function classifyProviderProbe(status: number, body: string): ProbeResult {
	if (status >= 200 && status < 300) return 'available';
	if (status === 402) return 'limited';
	const match = detectUsageLimit(`statusCode: ${status} ${body}`, RUNTIME_TYPES.CREWLY_AGENT);
	if (match && isExhaustingKind(match.kind)) return 'limited';
	return 'unknown';
}

/** Providers served through an OpenAI-compatible endpoint with a user-settable base URL. */
const OPEN_VENDOR_PROVIDERS = ['qwen', 'kimi', 'glm', 'minimax', 'openrouter'] as const;

/** One of {@link OPEN_VENDOR_PROVIDERS}. */
type OpenVendor = (typeof OPEN_VENDOR_PROVIDERS)[number];

/**
 * Whether a provider id is one of the OpenAI-compatible open vendors.
 *
 * @param provider - Provider id
 * @returns True for qwen, kimi, glm, minimax and openrouter
 */
function isOpenVendor(provider: string): provider is OpenVendor {
	return (OPEN_VENDOR_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * How each vendor reports an account with no balance or quota left, from the
 * vendors' official error docs (read 2026-12-15; only mock responses were
 * used, no real call was made). Rate-limit codes are deliberately absent: a
 * rate limit passes by itself and must not read as "billing blocked".
 *
 * - qwen: https://www.alibabacloud.com/help/en/model-studio/error-code
 *   HTTP 429 `Throttling.AllocationQuota` / `insufficient_quota`; `Arrearage`
 *   ("Access denied, please make sure your account is in good standing"),
 *   `AllocationQuota.FreeTierOnly`, `PrepaidBillOverdue`, `PostpaidBillOverdue`.
 *   The page's balance rows were only available to us in summarised form and
 *   the HTTP status of `Arrearage` is not stated consistently (400 vs 403),
 *   so Qwen is matched on the code or message, never on the status alone.
 *   `Throttling.RateQuota` (429, "Requests rate limit exceeded") is a rate limit.
 * - kimi: https://platform.kimi.ai/docs/api/errors.md
 *   HTTP 429 with `error.type` `exceeded_current_quota_error` ("Account balance
 *   is insufficient or the account has been disabled"). No 402 is documented.
 *   `rate_limit_reached_error` (also 429) is a rate limit.
 * - glm: https://docs.z.ai/api-reference/api-code.md
 *   HTTP 429 with code `1113` ("Insufficient balance or no resource package"),
 *   `1308` (usage limit reached), `1316`/`1317` (insufficient balance for extra
 *   usage), `1318`-`1321` (monthly spend limit). `1302`/`1305` are rate/overload.
 * - minimax: https://platform.minimax.io/docs/api-reference/errorcode.md
 *   `base_resp.status_code` `1008` (insufficient balance), `2053` (insufficient
 *   credit), `2056` (usage limit exceeded), `2067` (usage limit reached, credit
 *   auto consumption off). The docs list no HTTP status for any code, so the
 *   body is read on a 2xx as well. `1002` is a rate limit.
 * - openrouter: https://openrouter.ai/docs/api-reference/errors
 *   HTTP 402 `payment_required` ("insufficient credits"). Errors during
 *   generation can arrive with HTTP 200 and an `error` object, so a 2xx body
 *   is read too. `429` is a rate limit.
 */
const OPEN_VENDOR_BILLING_CODES: Readonly<Record<OpenVendor, readonly string[]>> = {
	qwen: ['Arrearage', 'AllocationQuota.FreeTierOnly', 'PrepaidBillOverdue', 'PostpaidBillOverdue', 'Throttling.AllocationQuota', 'insufficient_quota'],
	kimi: ['exceeded_current_quota_error'],
	glm: ['1113', '1308', '1316', '1317', '1318', '1319', '1320', '1321'],
	minimax: ['1008', '2053', '2056', '2067'],
	openrouter: ['402', 'payment_required'],
};

/** Qwen message wording for an empty balance, used when the body carries no code. */
const QWEN_BILLING_MESSAGE = /good standing|exceeded your current quota|free tier of the model has been exhausted|bill.{0,10}overdue/i;

/**
 * Pull every code-like field out of a vendor's JSON error or success body.
 *
 * @param parsed - Parsed JSON body
 * @returns Codes found as strings (`error.type`, `error.code`, `code`, `base_resp.status_code`)
 */
function bodyCodes(parsed: Record<string, unknown>): string[] {
	const out: string[] = [];
	const add = (v: unknown): void => {
		if (typeof v === 'string' || typeof v === 'number') out.push(String(v));
	};
	const err = parsed.error;
	if (err && typeof err === 'object') {
		add((err as Record<string, unknown>).type);
		add((err as Record<string, unknown>).code);
	}
	add(parsed.code);
	const resp = parsed.base_resp;
	if (resp && typeof resp === 'object') add((resp as Record<string, unknown>).status_code);
	return out;
}

/**
 * Classify an open vendor's answer to a one-token request.
 *
 * `available` only for a 2xx whose JSON body has `choices` and no error;
 * `limited` for a documented billing or quota code (see
 * {@link OPEN_VENDOR_BILLING_CODES}) or HTTP 402; anything else (rate limit,
 * 5xx, bad key, unreadable body) is `unknown` and never clears a block.
 *
 * @param provider - Open vendor id
 * @param status - HTTP status
 * @param body - Response body (never logged)
 * @returns `available`, `limited` or `unknown`
 *
 * @example
 * ```ts
 * classifyOpenVendorProbe('minimax', 200, '{"base_resp":{"status_code":1008}}'); // 'limited'
 * ```
 */
export function classifyOpenVendorProbe(provider: OpenVendor, status: number, body: string): ProbeResult {
	if (status === 402) return 'limited';
	let parsed: Record<string, unknown> | null = null;
	try {
		const value: unknown = JSON.parse(body);
		if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
	} catch {
		parsed = null;
	}
	const billing = OPEN_VENDOR_BILLING_CODES[provider];
	if (parsed && bodyCodes(parsed).some((code) => billing.includes(code))) return 'limited';
	if (provider === 'qwen' && status >= 400 && QWEN_BILLING_MESSAGE.test(body)) return 'limited';
	if (status < 200 || status >= 300 || !parsed) return 'unknown';
	// A 2xx can still carry an error (OpenRouter mid-generation, MiniMax base_resp).
	if (parsed.error) return 'unknown';
	const resp = parsed.base_resp;
	if (resp && typeof resp === 'object' && Number((resp as Record<string, unknown>).status_code ?? 0) !== 0) return 'unknown';
	return Array.isArray(parsed.choices) ? 'available' : 'unknown';
}

/**
 * Resolve the chat-completions URL of an open vendor from the user's base URL
 * (or the vendor's default). A user-set URL is never replaced by a default.
 *
 * @param provider - Open vendor id
 * @param baseUrl - Base URL the user set, if any
 * @returns The URL, or null when there is no usable base URL
 */
function openVendorUrl(provider: OpenVendor, baseUrl?: string): string | null {
	const raw = (baseUrl ?? '').trim() || COMPATIBLE_DEFAULT_BASE_URLS[provider] || '';
	if (!raw) return null;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
	} catch {
		return null;
	}
	return `${raw.replace(/\/+$/, '')}/chat/completions`;
}

/** How to send a one-token request to a provider. */
interface ProviderRequest {
	/** Set for an open vendor, whose answer is classified by its own rules */
	vendor?: OpenVendor;
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

/**
 * The smallest request a provider bills (one output token).
 *
 * @param target - Provider, key, model
 * @returns The request; null for a provider without a cheap probe; `unknown`
 *   when an open vendor cannot be probed yet (no base URL, no model, no key)
 */
function providerRequest(target: CrewlyAgentProbeTarget): ProviderRequest | null | 'unknown' {
	const prompt = [{ role: 'user', content: 'ok' }];
	if (isOpenVendor(target.provider)) {
		const url = openVendorUrl(target.provider, target.baseUrl);
		const model = (target.model ?? '').trim();
		if (!url || !model || !target.apiKey?.trim()) return 'unknown';
		return {
			vendor: target.provider,
			url,
			headers: { authorization: `Bearer ${target.apiKey}` },
			body: { model, messages: prompt, max_tokens: 1 },
		};
	}
	switch (target.provider) {
		case 'deepseek':
			return {
				url: 'https://api.deepseek.com/chat/completions',
				headers: { authorization: `Bearer ${target.apiKey}` },
				body: { model: probeDeepseekModel(target.model), messages: prompt, max_tokens: 1 },
			};
		case 'openai':
			if (!target.model) return null;
			return {
				url: 'https://api.openai.com/v1/chat/completions',
				headers: { authorization: `Bearer ${target.apiKey}` },
				body: { model: target.model, messages: prompt, max_tokens: 1 },
			};
		case 'anthropic':
			if (!target.model) return null;
			return {
				url: 'https://api.anthropic.com/v1/messages',
				headers: { 'x-api-key': target.apiKey, 'anthropic-version': '2023-06-01' },
				body: { model: target.model, messages: prompt, max_tokens: 1 },
			};
		default:
			return null;
	}
}

/**
 * Probe the providers the Crewly Agent runtime uses.
 *
 * @param targets - Providers with keys
 * @param fetchFn - fetch
 * @param timeoutMs - Per-request timeout
 * @returns `limited` if any is out, `unknown` if any could not tell, `unsupported` when none can be probed, else `available`
 */
async function probeCrewlyAgent(targets: CrewlyAgentProbeTarget[], fetchFn: ProbeFetch, timeoutMs: number): Promise<ProbeResult> {
	const results: ProbeResult[] = [];
	for (const target of targets) {
		const req = providerRequest(target);
		if (!req) {
			results.push('unsupported');
			continue;
		}
		if (req === 'unknown') {
			results.push('unknown');
			continue;
		}
		try {
			const res = await fetchFn(req.url, {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...req.headers },
				body: JSON.stringify(req.body),
				signal: AbortSignal.timeout(timeoutMs),
			});
			const text = await res.text().catch(() => '');
			results.push(req.vendor ? classifyOpenVendorProbe(req.vendor, res.status, text) : classifyProviderProbe(res.status, text));
		} catch {
			results.push('unknown');
		}
	}
	if (results.length === 0) return 'unknown';
	if (results.includes('limited')) return 'limited';
	if (results.includes('unknown')) return 'unknown';
	if (results.every((r) => r === 'unsupported')) return 'unsupported';
	return 'available';
}

/**
 * Build the probe.
 *
 * @param deps - Dependencies (defaults: the real CLI and stored credentials)
 * @returns `probe(runtime)` (a runtime target: `claude-code@work` probes that account); never rejects
 */
export function createRuntimeUsageProbe(deps: UsageProbeDeps = {}): (runtime: string) => Promise<ProbeResult> {
	const run = deps.run ?? runCommand;
	const baseEnv = deps.env ?? process.env;
	const homeDir = deps.homeDir ?? os.homedir();
	const timeoutMs = deps.timeoutMs ?? HARNESS_CONSTANTS.RELOGIN.PROBE_TIMEOUT_MS;
	const resolve = deps.resolveCommand ?? ((command: string) => resolveExecutable(command, buildHarnessPath(baseEnv.PATH, homeDir)));

	const accountEnv = deps.accountEnv ?? ((account: string) => claudeAccountEnv(account));

	return async (target: string): Promise<ProbeResult> => {
		try {
			const { runtime, account } = parseRuntimeTarget(target);
			if (runtime === RUNTIME_TYPES.CREWLY_AGENT && account) {
				// A profile: probe its own provider with its own key.
				const profile = deps.crewlyAgentProfileTarget ? await deps.crewlyAgentProfileTarget(account) : null;
				const fetchFn = deps.fetch ?? (globalThis.fetch as unknown as ProbeFetch);
				return profile ? await probeCrewlyAgent([profile], fetchFn, timeoutMs) : 'unknown';
			}
			if (runtime === RUNTIME_TYPES.CREWLY_AGENT) {
				const targets = deps.crewlyAgentTargets ? await deps.crewlyAgentTargets() : [];
				const fetchFn = deps.fetch ?? (globalThis.fetch as unknown as ProbeFetch);
				return await probeCrewlyAgent(targets, fetchFn, timeoutMs);
			}
			if (runtime !== RUNTIME_TYPES.CLAUDE_CODE) return 'unsupported';
			const binary = resolve('claude');
			if (!binary) return 'unknown';
			const credentials = deps.credentials ?? getHarnessCredentialsStore();
			const env: NodeJS.ProcessEnv = {
				...baseEnv,
				...credentials.harnessEnvForAgents(baseEnv, HARNESS_CONSTANTS.IDS.CLAUDE_CODE),
				...(account ? accountEnv(account) : {}),
			};
			for (const name of STRIPPED_ENV) delete env[name];
			// An account's blanked default credentials: leave them out entirely.
			for (const name of [HARNESS_CONSTANTS.CLAUDE.OAUTH_TOKEN_ENV, HARNESS_CONSTANTS.CLAUDE.API_KEY_ENV]) if (env[name] === '') delete env[name];
			const scratch = deps.scratchDir ?? path.join(os.tmpdir(), 'crewly-usage-probe');
			fs.mkdirSync(scratch, { recursive: true });
			const result = await run(binary, HARNESS_CONSTANTS.CLAUDE.PROBE_ARGS, { env, timeoutMs, cwd: scratch });
			return classifyClaudeUsageProbe(result);
		} catch {
			return 'unknown';
		}
	};
}
