/**
 * Runtime Fallback Service
 *
 * API client for the runtime fallback (`/api/system/runtime-fallback`) and
 * the runtime smoke test (`/api/system/runtime-smoke-test`). Uses the shared
 * axios instance, so the API-token interceptors apply.
 *
 * specs/2026-10-01-runtime-fallback.md
 *
 * @module services/runtime-fallback.service
 */

import axios, { isAxiosError } from 'axios';
import type { ApiResponse } from '../types';

/** Endpoints. */
export const RUNTIME_FALLBACK_API = {
  STATE: '/api/system/runtime-fallback',
  SETTINGS: '/api/system/runtime-fallback/settings',
  SMOKE: '/api/system/runtime-smoke-test',
  smokeJob: (jobId: string) => `/api/system/runtime-smoke-test/${encodeURIComponent(jobId)}`,
  CLAUDE_ACCOUNTS: '/api/system/runtime-fallback/claude-accounts',
  claudeAccount: (name: string) => `/api/system/runtime-fallback/claude-accounts/${encodeURIComponent(name)}`,
  claudeAccountApiKey: (name: string) => `/api/system/runtime-fallback/claude-accounts/${encodeURIComponent(name)}/api-key`,
  claudeAccountLogin: (name: string) => `/api/system/runtime-fallback/claude-accounts/${encodeURIComponent(name)}/login`,
  ANTIGRAVITY_API_KEY: '/api/system/runtime-fallback/antigravity-api-key',
  RUNTIME_ACCOUNTS: '/api/system/runtime-fallback/runtime-accounts',
  runtimeAccount: (runtime: string, name: string) =>
    `/api/system/runtime-fallback/runtime-accounts/${encodeURIComponent(runtime)}/${encodeURIComponent(name)}`,
  runtimeAccountLogin: (runtime: string, name: string) =>
    `/api/system/runtime-fallback/runtime-accounts/${encodeURIComponent(runtime)}/${encodeURIComponent(name)}/login`,
  login: (runtime: string, name: string) => `/api/system/runtime-fallback/logins/${encodeURIComponent(runtime)}/${encodeURIComponent(name)}`,
  loginCode: (runtime: string, name: string) => `/api/system/runtime-fallback/logins/${encodeURIComponent(runtime)}/${encodeURIComponent(name)}/code`,
  TERMS: '/api/system/runtime-terms',
  termsRequest: (runtime: string) => `/api/system/runtime-terms/${encodeURIComponent(runtime)}/request`,
  termsProbe: (runtime: string) => `/api/system/runtime-terms/${encodeURIComponent(runtime)}/probe`,
  termsAnswer: (runtime: string) => `/api/system/runtime-terms/${encodeURIComponent(runtime)}/answer`,
} as const;

/** Owner-editable settings. */
export interface RuntimeFallbackSettings {
  enabled: boolean;
  chain: string[];
  memberChains: Record<string, string[]>;
  orcFollows: boolean;
  /** Per-runtime orders, keyed by runtime id: that runtime's logins, tried first by its agents */
  runtimeChains: Record<string, string[]>;
  /** After its runtime's order, an agent goes on with the default order */
  continueWithDefault: boolean;
  /** A runtime with no order of its own takes one from the default order */
  sameRuntimeFirst: boolean;
  crewlyAgentModel: string;
  probeIntervalMinutes: number;
}

/** One runtime as a fallback target. */
export interface RuntimeAvailability {
  runtime: string;
  label: string;
  selectable: boolean;
  reason?: string;
  /** Not selectable because its Terms are not accepted (adding it asks again) */
  termsBlocked?: boolean;
  /** Out of usage on this machine right now */
  exhausted: boolean;
}

/** The owner's three answers to a runtime's Terms. */
export type TermsChoice = 'agree_no_data' | 'agree_share_data' | 'decline';

/** A runtime's Terms consent on this machine (specs/2026-10-01-runtime-terms-consent.md). */
export interface RuntimeTermsView {
  runtime: string;
  label: string;
  /** `none` = its Terms screen was never seen here */
  status: 'none' | 'pending' | 'accepting' | 'accepted' | 'declined' | 'failed';
  updatedAt?: string;
  decisionId?: string;
  dataSharing?: boolean;
  reason?: string;
  detectedBy?: string;
  blockedReason: string | null;
  info: { summary: string; dataItem: string; links: Array<{ label: string; url: string }> };
  choices: Array<{ choice: TermsChoice; label: string }>;
}

/** Result of a probe. */
export interface TermsProbeResult {
  outcome: 'terms' | 'ready' | 'blocked' | 'unknown';
  screen: string;
}

/** A runtime out of usage. */
export interface ExhaustedRuntime {
  runtime: string;
  since: string;
  until?: string;
  ruleId: string;
  /** `login`: one of the owner's other Claude Code accounts is signed out (#942); missing = a usage limit */
  kind?: 'usage_limit' | 'billing' | 'login';
  switched: string[];
  switchedTo: string[];
  notified: boolean;
  noFallback?: boolean;
}

/** An agent running on a fallback. */
export interface RuntimeOverrideView {
  sessionName: string;
  runtime: string;
  primary: string;
  reason: 'usage_limit' | 'priority';
  since: string;
  until?: string;
  revertPending?: boolean;
  badge: string;
  runtimeLabel: string;
  primaryLabel: string;
}

/** One of the owner's other Claude Code accounts (issue #942). */
export interface ClaudeAccount {
  name: string;
  /** Fallback order entry (`claude-code@<name>`) */
  target: string;
  signedIn: boolean;
  /** `api_key`: runs on an Anthropic API key (absent on an older backend = subscription) */
  kind?: 'subscription' | 'api_key';
}

/** One of the owner's other Antigravity / Codex accounts, or a Crewly Agent profile. */
export interface RuntimeAccount {
  /** `antigravity-cli`, `codex-cli` or `crewly-agent` */
  runtime: string;
  name: string;
  /** Fallback order entry (`<runtime>@<name>`) */
  target: string;
  signedIn: boolean;
  /** `api_key`: billed per use */
  kind: 'subscription' | 'api_key' | 'local';
  /** provider/model of a Crewly Agent profile */
  model?: string;
}

/** What adding a runtime account sends (keys are sent once and never returned). */
export interface AddRuntimeAccountInput {
  runtime: string;
  name: string;
  /** A Codex account's OpenAI key (instead of a ChatGPT sign-in), or a profile's key */
  apiKey?: string;
  /** A Crewly Agent profile's provider/model */
  model?: string;
}

/** `GET /api/system/runtime-fallback`. */
export interface RuntimeFallbackState {
  settings: RuntimeFallbackSettings;
  runtimes: RuntimeAvailability[];
  exhausted: ExhaustedRuntime[];
  overrides: RuntimeOverrideView[];
  /** The owner's other Claude Code accounts (absent on an older backend) */
  claudeAccounts?: ClaudeAccount[];
  /** Whether the Gemini API key Antigravity CLI falls back to is saved (absent on an older backend) */
  antigravityApiKey?: boolean;
  /** Antigravity / Codex accounts and Crewly Agent profiles (absent on an older backend) */
  runtimeAccounts?: RuntimeAccount[];
}

/** An account sign-in that was started. */
export interface ClaudeAccountLogin {
  account: string;
  target: string;
  status: string;
  /** The link reached the owner's Slack DM (older backends; newer ones show it on the page) */
  dmAvailable?: boolean;
  /** The page shows the sign-in itself ({@link runtimeFallbackService.loginStatus}) */
  inPage?: boolean;
  /** What the owner does next */
  next: string;
}

/**
 * Name of a runtime's main (default) sign-in in the `/logins/:runtime/:name`
 * routes; never an account name (those start with a letter or digit).
 */
export const MAIN_LOGIN_NAME = '_main';

/** Runtimes whose main sign-in can be started on this page. */
export const MAIN_SIGN_IN_RUNTIMES: readonly string[] = ['claude-code', 'codex-cli', 'antigravity-cli'];

/** Answer to starting a main sign-in. */
export interface MainSignInStart {
  /** `started`, or `restarted` when one was already running */
  status: string;
  /** Its progress right away */
  progress: LoginProgress;
}

/** How a sign-in started on this page is going. */
export interface LoginProgress {
  /** `none`: nothing is running for this login, or it has just ended */
  state: 'none' | 'starting' | 'awaiting_user' | 'verifying' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  /** The page to open */
  url: string | null;
  /** The code to enter on that page, or null */
  userCode: string | null;
  /** The sign-in waits for a code pasted back here */
  needsInput: boolean;
  /** What it said last (a rejected code, why it failed) */
  message: string | null;
  /** Its screen while it shows no link yet */
  screen: string | null;
}

/** State after adding / signing in an account. */
export type RuntimeFallbackStateWithLogin = RuntimeFallbackState & { login: ClaudeAccountLogin };

/** Smoke test step. */
export type SmokeStep = 'create_team' | 'start_member' | 'agent_ready' | 'send_task' | 'bash' | 'reply' | 'cleanup';

/** Smoke test result. */
export interface SmokeTestResult {
  runtime: string;
  passed: boolean;
  failedStep?: SmokeStep;
  error?: string;
  steps: Array<{ step: SmokeStep; ok: boolean; ms: number; detail?: string }>;
  screen?: string;
  durationMs: number;
}

/** Smoke test job. */
export interface SmokeTestJob {
  jobId: string;
  runtime: string;
  state: 'running' | 'done';
  startedAt: string;
  result?: SmokeTestResult;
}

/**
 * Run a request and unwrap `{ success, data }`, surfacing the server's error.
 *
 * @param request - Request thunk
 * @param fallback - Message when the server gave none
 * @returns The payload
 */
async function call<T>(request: () => Promise<{ data: ApiResponse<T> }>, fallback: string): Promise<T> {
  try {
    const { data: body } = await request();
    if (!body?.success || body.data === undefined || body.data === null) throw new Error(body?.error || fallback);
    return body.data;
  } catch (err) {
    if (isAxiosError(err)) {
      const body = err.response?.data as ApiResponse<unknown> | undefined;
      throw new Error(body?.error || err.message || fallback);
    }
    throw err instanceof Error ? err : new Error(fallback);
  }
}

/** Client. */
export const runtimeFallbackService = {
  /**
   * Settings, availability, exhausted runtimes and overrides.
   *
   * @returns State
   */
  getState(): Promise<RuntimeFallbackState> {
    return call(() => axios.get<ApiResponse<RuntimeFallbackState>>(RUNTIME_FALLBACK_API.STATE), 'Failed to load runtime fallback');
  },

  /**
   * Save a partial settings update.
   *
   * @param patch - Fields to change
   * @returns The new state
   */
  updateSettings(patch: Partial<RuntimeFallbackSettings>): Promise<RuntimeFallbackState> {
    return call(() => axios.put<ApiResponse<RuntimeFallbackState>>(RUNTIME_FALLBACK_API.SETTINGS, patch), 'Failed to save fallback settings');
  },

  /**
   * Start a smoke test for a runtime.
   *
   * @param runtime - Runtime id
   * @returns The job
   */
  startSmokeTest(runtime: string): Promise<SmokeTestJob> {
    return call(() => axios.post<ApiResponse<SmokeTestJob>>(RUNTIME_FALLBACK_API.SMOKE, { runtime }), 'Failed to start the test');
  },

  /**
   * Read a smoke test job.
   *
   * @param jobId - Job id
   * @returns The job
   */
  getSmokeTest(jobId: string): Promise<SmokeTestJob> {
    return call(() => axios.get<ApiResponse<SmokeTestJob>>(RUNTIME_FALLBACK_API.smokeJob(jobId)), 'Failed to read the test');
  },

  /**
   * Add one of the owner's other Claude Code accounts; its sign-in link goes to the owner's Slack DM.
   *
   * @param name - Account name
   * @returns The new state and the sign-in
   */
  addClaudeAccount(name: string): Promise<RuntimeFallbackStateWithLogin> {
    return call(() => axios.post<ApiResponse<RuntimeFallbackStateWithLogin>>(RUNTIME_FALLBACK_API.CLAUDE_ACCOUNTS, { name }), 'Failed to add the account');
  },

  /**
   * Send a fresh sign-in link for an account.
   *
   * @param name - Account name
   * @returns The new state and the sign-in
   */
  signInClaudeAccount(name: string): Promise<RuntimeFallbackStateWithLogin> {
    return call(() => axios.post<ApiResponse<RuntimeFallbackStateWithLogin>>(RUNTIME_FALLBACK_API.claudeAccountLogin(name), {}), 'Failed to start the sign-in');
  },

  /**
   * How the sign-in of an account started on this page is going.
   *
   * @param runtime - `claude-code`, `codex-cli` or `antigravity-cli`
   * @param name - Account name
   * @returns Its progress
   */
  loginStatus(runtime: string, name: string): Promise<LoginProgress> {
    return call(() => axios.get<ApiResponse<LoginProgress>>(RUNTIME_FALLBACK_API.login(runtime, name)), 'Failed to read the sign-in');
  },

  /**
   * Start a runtime's main (default) sign-in on this page. Nothing about it
   * goes to Slack; follow it with {@link runtimeFallbackService.loginStatus}
   * and {@link MAIN_LOGIN_NAME}.
   *
   * @param runtime - `claude-code`, `codex-cli` or `antigravity-cli`
   * @returns How it started
   */
  startMainSignIn(runtime: string): Promise<MainSignInStart> {
    return call(() => axios.post<ApiResponse<MainSignInStart>>(RUNTIME_FALLBACK_API.login(runtime, MAIN_LOGIN_NAME), {}), 'Failed to start the sign-in');
  },

  /**
   * Type the code the sign-in page showed into the sign-in.
   *
   * @param runtime - Runtime
   * @param name - Account name
   * @param code - The code (never stored)
   * @returns Its progress
   */
  submitLoginCode(runtime: string, name: string, code: string): Promise<LoginProgress> {
    return call(() => axios.post<ApiResponse<LoginProgress>>(RUNTIME_FALLBACK_API.loginCode(runtime, name), { code }), 'Failed to send the code');
  },

  /**
   * Stop a sign-in started on this page.
   *
   * @param runtime - Runtime
   * @param name - Account name
   * @returns Its progress
   */
  cancelLogin(runtime: string, name: string): Promise<LoginProgress> {
    return call(() => axios.delete<ApiResponse<LoginProgress>>(RUNTIME_FALLBACK_API.login(runtime, name)), 'Failed to cancel the sign-in');
  },

  /**
   * Add an account that runs on an Anthropic API key (pay per use), or replace its key.
   *
   * @param name - Account name
   * @param apiKey - Anthropic API key (sent once, never returned)
   * @returns The new state
   */
  setClaudeAccountApiKey(name: string, apiKey: string): Promise<RuntimeFallbackState> {
    return call(() => axios.post<ApiResponse<RuntimeFallbackState>>(RUNTIME_FALLBACK_API.claudeAccountApiKey(name), { apiKey }), 'Failed to save the API key');
  },

  /**
   * Save the Gemini API key Antigravity CLI falls back to when its Google
   * login runs out of quota (pay per use), or replace it. The backend puts
   * "Antigravity CLI (Gemini API key)" right after Antigravity CLI in the order.
   *
   * @param apiKey - Gemini API key (sent once, never returned)
   * @returns The new state
   */
  setAntigravityApiKey(apiKey: string): Promise<RuntimeFallbackState> {
    return call(() => axios.put<ApiResponse<RuntimeFallbackState>>(RUNTIME_FALLBACK_API.ANTIGRAVITY_API_KEY, { apiKey }), 'Failed to save the API key');
  },

  /**
   * Forget the Gemini API key Antigravity CLI falls back to (and its place in every order).
   *
   * @returns The new state
   */
  removeAntigravityApiKey(): Promise<RuntimeFallbackState> {
    return call(() => axios.delete<ApiResponse<RuntimeFallbackState>>(RUNTIME_FALLBACK_API.ANTIGRAVITY_API_KEY), 'Failed to remove the API key');
  },

  /**
   * Add an Antigravity / Codex account or a Crewly Agent profile. Without a
   * key an account's sign-in link goes to the owner's Slack DM (`login` is
   * then set); with one (Codex, a profile) it is usable at once.
   *
   * @param input - Runtime, name, and the key / model when there is one
   * @returns The new state (with `login` when a sign-in started)
   */
  addRuntimeAccount(input: AddRuntimeAccountInput): Promise<RuntimeFallbackState & { login?: ClaudeAccountLogin }> {
    return call(
      () => axios.post<ApiResponse<RuntimeFallbackState & { login?: ClaudeAccountLogin }>>(RUNTIME_FALLBACK_API.RUNTIME_ACCOUNTS, input),
      'Failed to add the account',
    );
  },

  /**
   * Send a fresh sign-in link for an Antigravity / Codex account.
   *
   * @param runtime - Runtime id
   * @param name - Account name
   * @returns The new state and the sign-in
   */
  signInRuntimeAccount(runtime: string, name: string): Promise<RuntimeFallbackStateWithLogin> {
    return call(() => axios.post<ApiResponse<RuntimeFallbackStateWithLogin>>(RUNTIME_FALLBACK_API.runtimeAccountLogin(runtime, name), {}), 'Failed to start the sign-in');
  },

  /**
   * Remove an Antigravity / Codex account or a Crewly Agent profile (and its place in every order).
   *
   * @param runtime - Runtime id
   * @param name - Account name
   * @returns The new state
   */
  removeRuntimeAccount(runtime: string, name: string): Promise<RuntimeFallbackState> {
    return call(() => axios.delete<ApiResponse<RuntimeFallbackState>>(RUNTIME_FALLBACK_API.runtimeAccount(runtime, name)), 'Failed to remove the account');
  },

  /**
   * Remove an account (its login, its folder, and its place in every order).
   *
   * @param name - Account name
   * @returns The new state
   */
  removeClaudeAccount(name: string): Promise<RuntimeFallbackState> {
    return call(() => axios.delete<ApiResponse<RuntimeFallbackState>>(RUNTIME_FALLBACK_API.claudeAccount(name)), 'Failed to remove the account');
  },

  /**
   * Terms consent state of every runtime that has a Terms flow.
   *
   * @returns Views
   */
  getTerms(): Promise<RuntimeTermsView[]> {
    return call(() => axios.get<ApiResponse<RuntimeTermsView[]>>(RUNTIME_FALLBACK_API.TERMS), 'Failed to load the Terms state');
  },

  /**
   * "Accept terms…": post the Slack card (or get the open one).
   *
   * @param runtime - Runtime id
   * @returns The runtime's record
   */
  requestTerms(runtime: string): Promise<RuntimeTermsView> {
    return call(() => axios.post<ApiResponse<RuntimeTermsView>>(RUNTIME_FALLBACK_API.termsRequest(runtime), {}), 'Failed to ask about the Terms');
  },

  /**
   * Launch the runtime once and read its first screen (nothing is pressed).
   *
   * @param runtime - Runtime id
   * @returns What was on screen
   */
  probeTerms(runtime: string): Promise<TermsProbeResult> {
    return call(() => axios.post<ApiResponse<TermsProbeResult>>(RUNTIME_FALLBACK_API.termsProbe(runtime), {}), 'Failed to check the runtime');
  },

  /**
   * Answer the Terms question inline.
   *
   * @param runtime - Runtime id
   * @param choice - The owner's choice
   * @returns The runtime's record
   */
  answerTerms(runtime: string, choice: TermsChoice): Promise<RuntimeTermsView> {
    return call(() => axios.post<ApiResponse<RuntimeTermsView>>(RUNTIME_FALLBACK_API.termsAnswer(runtime), { choice }), 'Failed to send your answer');
  },
};
