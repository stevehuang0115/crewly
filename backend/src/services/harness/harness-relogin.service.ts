/**
 * Harness re-login coordinator — re-login from the owner's phone, with no
 * agent involved.
 *
 * The instance backend (never an agent: every agent may be stuck on the very
 * login that expired) notices that a harness's login is gone, tells the owner
 * once, runs the harness's login itself when the owner replies, relays the
 * link and the code, and brings the agents back with the messages that
 * waited for them.
 *
 * Flow per harness (at most one at a time):
 *
 * 1. **Detect.** {@link HarnessReloginService.reportExpiry} — an agent's
 *    output or screen matched an expiry rule (login-expiry-rules.ts, via the
 *    OAuth re-login monitor), or the periodic check
 *    ({@link HarnessReloginService.checkHarnesses}) found a harness in use
 *    signed out. The periodic check covers every harness the orchestrator or
 *    a team member is configured on, so it works with zero agents running.
 * 2. **Confirm.** The harness's status command, then — because Claude Code's
 *    stored credential survives an expiry — a live probe
 *    (harness-login-probe.ts). Only a confirmed `logged_out` goes on;
 *    `unknown` never does (`codex login` revokes a working login).
 * 3. **Tell the owner once.** A stored API key is used silently if Crewly has
 *    one. Otherwise one DM — "Claude Code on <machine> is signed out, so N
 *    agents can't work. Reply `login` …" — then re-reminders with backoff
 *    (3 h, doubling, 24 h cap), persisted so restarts do not re-send it. No
 *    login is started yet: a link sent while the owner is away expires unused.
 * 4. **The owner replies `login`** (or 「重新登录」, `relogin claude`, …) in
 *    the DM. The Slack bridge offers owner DMs to
 *    {@link HarnessReloginService.handleOwnerReply} before anything else, so
 *    this works with no agent awake. The login broker runs the harness's
 *    login in its own PTY (`claude auth login` / `codex login --device-auth`)
 *    and the link (and Codex's one-time code) is sent back.
 * 5. **The code.** For Claude the owner replies with the code from the page;
 *    it is typed into the waiting login. A rejected code is reported once; an
 *    expired link puts the flow back to "signed out" ("reply `login` for a
 *    new link").
 * 6. **Success** is confirmed with the probe, then the stuck agents are
 *    restarted (conversation resumed) and the owner messages that waited are
 *    re-delivered ({@link HarnessReloginDeps.onLoginRestored}). One DM says so.
 *
 * Owner-requested logins ({@link HarnessReloginService.startOwnerLogin}:
 * 「重新登录 claude」 / "relogin codex" / the orchestrator's `harness-login`
 * skill) start the broker at once, even while logged in (account switch).
 *
 * `login claude <name>` signs in one of the owner's OTHER Claude Code
 * accounts (issue #942, claude-accounts.ts): the same link-and-code flow,
 * run with that account's config dir; the token is kept for that account
 * only, no agent is restarted, and the runtime fallback is told the account
 * is usable ({@link HarnessReloginService.setAccountLoginHandler}).
 *
 * Secrets: Claude's code is passed to the broker and never stored, logged
 * or echoed; DMs are built from {@link LoginSession} snapshots, which never
 * contain a token, and the screen text is redacted again.
 *
 * @module services/harness/harness-relogin.service
 */

import { brand, brandText } from '../../../../config/brand.js';
import type { ReloginSiblingRelay } from './relogin-reply.relay.js';
import type { SlackBlock } from '../../types/slack.types.js';
import {
	buildMachinePickerBlocks,
	extractExplicitMachineTarget,
	extractMachineFromThreadText,
	matchMachineChoice,
	type MachineChoice,
	type ParsedMachinePickerInteraction,
} from './machine-routing.utils.js';
import * as os from 'os';
import { HARNESS_CONSTANTS, RELOGIN_RELAY_CONSTANTS } from '../../constants.js';
import { listClaudeAccounts } from './claude-accounts.js';
import { effectiveClaudeAccount } from '../runtime-fallback/effective-runtime.js';
import { LoggerService } from '../core/logger.service.js';
import type { HarnessApiKeyService } from './harness-api-key.service.js';
import { getHarnessCredentialsStore, type HarnessCredentialsStore } from './harness-credentials.store.js';
import type { HarnessInstallService } from './harness-install.service.js';
import { createHarnessLoginProbe } from './harness-login-probe.js';
import { getBrokerLoginMethod, getHarnessDefinition } from './harness-registry.js';
import { getHarnessService } from './harness.service.js';
import {
	SILENT_HARNESS_LOGGER,
	isHarnessId,
	isTerminalLoginState,
	type HarnessId,
	type HarnessLogger,
	type LoginSession,
	type LoginState,
	type ReloginPending,
} from './harness.types.js';
import { LOGIN_BROKER_EVENTS, LoginBrokerError, type LoginBrokerService } from './login-broker.service.js';
import { redactSecrets } from './login-rules.js';
import {
	parseOwnerInstallRequest,
	parseOwnerLoginRequest,
	type OwnerInstallRequest,
	type OwnerLoginRequest,
} from './owner-login-request.js';
import { MemoryReloginStateStore, createDefaultReloginStateStore, type ReloginStateStore } from './relogin-state.store.js';

export { parseOwnerInstallRequest, type OwnerInstallRequest };

/** Where an expiry report came from. */
export type ExpirySource = 'output' | 'screen' | 'status';

/** An expired-login report. */
export interface ExpiryReport {
	harnessId: HarnessId;
	/** Agent session whose output matched, or null when unknown (status check) */
	sessionName: string | null;
	/**
	 * `output`: a live PTY chunk; `screen`: the periodic screen sweep (may show
	 * old scrollback); `status`: the harness's own status command or probe
	 */
	source: ExpirySource;
}

/**
 * A Slack conversation (and thread) to answer in. `agentSession` is set when
 * that conversation is a DM with an agent's own bot (the orc's "Crewly Orc"
 * app), whose token must be used to post there.
 */
export interface ReloginReplyTarget {
	channelId: string;
	threadTs?: string;
	agentSession?: string;
	/** The owner's message this target came from (what another machine reads) */
	messageTs?: string;
}

/**
 * Result of a DM: false when nothing was delivered; true, or the
 * conversation it landed in (so a code reply can be matched to it).
 */
export type ReloginDelivery = boolean | ReloginReplyTarget;

/** Sends a Slack DM to the owner. */
export interface ReloginOwnerNotifier {
	/**
	 * Send a DM to the owner.
	 *
	 * @param text - Slack mrkdwn text (never contains a secret)
	 * @param target - Conversation to answer in; absent = this machine's own DM with the owner
	 * @returns Where it was delivered (or true), false when it was not
	 */
	sendToOwner(text: string, target?: ReloginReplyTarget | null): Promise<ReloginDelivery>;
	/**
	 * Like {@link sendToOwner}, also reporting the posted message (so a reply
	 * in its thread can be recognised). Optional.
	 *
	 * @param text - Slack mrkdwn text (never contains a secret)
	 * @param target - Conversation to answer in
	 * @returns The delivery, and the message's Slack timestamp when known
	 */
	sendToOwnerTracked?(text: string, target?: ReloginReplyTarget | null): Promise<{ delivery: ReloginDelivery; messageTs: string | null }>;
	/**
	 * Whether a DM can be sent right now (Slack connected).
	 *
	 * @returns True when {@link sendToOwner} can deliver
	 */
	isAvailable?(): boolean;
	/** Post a Slack Block Kit message (e.g. machine picker buttons/dropdown). Optional. */
	sendBlocksToOwner?(text: string, blocks: SlackBlock[], target?: ReloginReplyTarget | null): Promise<{ channelId: string; messageTs: string } | null>;
	/** Replace a previously posted Block Kit message with plain status text. Optional. */
	updateOwnerMessage?(channelId: string, messageTs: string, text: string): Promise<void>;
	/** Read the root message text of a Slack thread to identify its originating machine. Optional. */
	readThreadRootText?(channelId: string, threadTs: string): Promise<string | null>;
}

/** What started a flow. */
export type ReloginTrigger = 'expiry' | 'owner';

/** Where an owner reply was written: the orc's / master DM, or another agent's bot DM. */
export type OwnerReplyScope = 'orc' | 'agent';

/** Options of an owner-requested login. */
export interface OwnerLoginOptions {
	/** The owner wants a different account (only changes the wording) */
	switchAccount?: boolean;
	/** Conversation to answer in (null = this machine's DM with the owner) */
	replyTarget?: ReloginReplyTarget | null;
	/** Who relayed the request, for logs */
	requestedBy: 'owner_dm' | 'orchestrator' | 'dashboard';
	/** One of the owner's other Claude Code accounts to sign in (issue #942); absent = the default login */
	account?: string;
	/**
	 * Started from the dashboard, where the owner is looking: the link and code
	 * are shown there ({@link HarnessReloginService.ownerLoginStatus}), so
	 * nothing about this sign-in is sent to Slack.
	 */
	quiet?: boolean;
}

/** What the dashboard shows of a sign-in it started (the link, the code, how it is going). */
export interface OwnerLoginView {
	/** `none`: no sign-in for this login is running or has just ended */
	state: LoginSession['state'] | 'none';
	/** The page to open, once the sign-in shows it */
	url: string | null;
	/** The code to enter on that page (device sign-in), or null */
	userCode: string | null;
	/** The sign-in waits for a code pasted back (Claude-style) */
	needsInput: boolean;
	/** What the sign-in said last (a rejected code, why it failed) */
	message: string | null;
	/** The sign-in's screen (secrets redacted) while it shows no link yet; null otherwise */
	screen: string | null;
}

/** Why a code could not be typed into a dashboard sign-in. */
export class OwnerLoginInputError extends Error {
	/**
	 * @param code - `no_login`: nothing to type into; `not_active`: it already finished
	 * @param message - Human-readable reason
	 */
	constructor(
		readonly code: 'no_login' | 'not_active',
		message: string,
	) {
		super(message);
		this.name = 'OwnerLoginInputError';
	}
}

/** An owner-requested login that was started. */
export interface OwnerLoginStarted {
	/** `restarted`: a flow for the harness was running and was started over */
	status: 'started' | 'restarted';
	harnessId: HarnessId;
	/** The other Claude Code account being signed in, when it is one */
	account?: string;
	/** Whether the owner can be DM'd right now (false = Slack is down) */
	dmAvailable: boolean;
}

/** An owner-requested login for a harness without a link login. */
export interface OwnerLoginUnsupported {
	/** The harness has no link login (Antigravity: API key; Gemini: enterprise only) */
	status: 'no_broker_login';
	harnessId: HarnessId;
	/** What to tell the owner */
	message: string;
}

/** Result of {@link HarnessReloginService.startOwnerLogin}. */
export type OwnerLoginResult = OwnerLoginStarted | OwnerLoginUnsupported;

/** Restarts agents after a login succeeded. */
export interface ReloginAgentResumer {
	/**
	 * Live agent sessions that run on a harness.
	 *
	 * @param harnessId - Harness (= runtime type)
	 * @returns Session names
	 */
	listSessions(harnessId: HarnessId): string[];
	/**
	 * Restart sessions so they pick up the new login, resuming their conversation.
	 *
	 * @param sessionNames - Sessions to restart
	 * @returns Which ones came back and which did not
	 */
	resume(sessionNames: readonly string[]): Promise<{ resumed: string[]; failed: string[] }>;
}

/** An agent configured on this machine (running or not). */
export interface ConfiguredAgent {
	sessionName: string;
	/** Runtime type (= harness id for the harnesses Crewly can log in) */
	harnessId: string;
	/** Name the owner knows ("Ella") */
	displayName?: string;
}

/** The slice of the login broker the coordinator uses. */
export type ReloginBroker = Pick<LoginBrokerService, 'start' | 'get' | 'input' | 'cancel' | 'on'>;

/** The slice of the harness installer the coordinator uses. */
export type ReloginInstaller = Pick<HarnessInstallService, 'startInstall' | 'waitForJob'>;

/** Injectable dependencies. */
export interface HarnessReloginDeps {
	broker: ReloginBroker;
	/** Safe harness installer for Slack DM `install <harness>` commands */
	installer?: ReloginInstaller | null;
	credentials: Pick<HarnessCredentialsStore, 'read' | 'getClaudeCredentialKind'>;
	apiKeys: Pick<HarnessApiKeyService, 'submit'>;
	/** The harness's login state from its own status command (cheap; a stored Claude credential reads as logged in) */
	checkLoginState: (harnessId: HarnessId) => Promise<LoginState>;
	/**
	 * Live sign-in probe (harness-login-probe.ts): `logged_out` / `logged_in`
	 * when it could tell, `unknown` otherwise. Absent = status only.
	 */
	verifyLogin?: (harnessId: HarnessId) => Promise<LoginState>;
	/** The orchestrator's harness (null before setup recorded one) */
	getOrcHarness: () => Promise<string | null>;
	/** Every agent configured on this machine, running or not (orc included) */
	listAgents?: () => Promise<ConfiguredAgent[]>;
	/** Whether a live agent session is sitting at a sign-in screen (OAuth monitor flag) */
	sessionNeedsLogin?: (sessionName: string) => boolean;
	/**
	 * After a login came back and the agents were restarted: re-deliver what
	 * waited for them (owner-message watchdog). Returns how many messages.
	 */
	onLoginRestored?: (harnessId: HarnessId, resumed: readonly string[]) => Promise<number> | number;
	/** After one of the owner's other accounts (Claude Code, Antigravity, Codex) was signed in (the runtime fallback) */
	onAccountLogin?: (account: string, harnessId: HarnessId) => Promise<void> | void;
	/** After a harness's default login was signed in again (the runtime fallback re-checks its usage mark) */
	onHarnessLogin?: (harnessId: HarnessId) => Promise<void> | void;
	/**
	 * The owner's other Claude Code account an agent session runs on right now
	 * (the runtime fallback moved it there), or null for the default login.
	 * Default: the runtime fallback's {@link effectiveClaudeAccount}.
	 */
	accountOfSession?: (sessionName: string) => string | null;
	/** The owner's existing other Claude Code accounts (default: claude-accounts.ts) */
	listClaudeAccounts?: () => string[];
	/** This machine's name, for the owner ("iriss-air.lan") */
	machineName?: () => string;
	/** Persisted notice / backoff state */
	state?: ReloginStateStore;
	notifier?: ReloginOwnerNotifier | null;
	resumer?: ReloginAgentResumer | null;
	now?: () => number;
	logger?: HarnessLogger;
}

/** One re-login flow (at most one per harness, and one per other Claude Code account). */
interface ReloginFlow {
	harnessId: HarnessId;
	/** One of the owner's other Claude Code accounts (issue #942); null = the harness's default login */
	account: string | null;
	/**
	 * `signed_out`: confirmed signed out (or a login ended without success),
	 * waiting for the owner's `login`; `running`: a broker session is live
	 */
	phase: 'signed_out' | 'running';
	sessionId: string | null;
	startedAt: number;
	/** Sessions whose output matched */
	stuck: Set<string>;
	/** What the owner has been sent for the current session */
	dm: 'none' | 'link' | 'screen';
	lastDmAt: number | null;
	/** The owner's reply has been typed into the current session */
	replied: boolean;
	/** Last rejection message DM'd, so a redraw does not repeat it */
	lastRejection: string | null;
	screenTimer: NodeJS.Timeout | null;
	/** The coordinator cancelled the session itself (restart) — do not report it */
	cancelledByUs: boolean;
	/** `owner`: the owner asked (forced); `expiry`: detected */
	trigger: ReloginTrigger;
	/** Owner asked for a different account (wording only) */
	switchAccount: boolean;
	/** Where DMs go (null = this machine's DM with the owner) */
	replyTarget: ReloginReplyTarget | null;
	/** Channel the link / screen was delivered in: a code is only taken from there */
	linkChannelId: string | null;
	/** How the last broker session ended (null while running / never ran) */
	lastOutcome: LoginSession['state'] | null;
	/** Re-remind the owner with backoff while signed out (expiry flows) */
	remind: boolean;
	/** On success restart every live session of the harness (false: only the stuck ones) */
	restartAll: boolean;
	/** Started from the dashboard: nothing is sent to Slack; the page shows it */
	quiet: boolean;
}

/** Options a flow is started with. */
interface FlowOptions {
	trigger: ReloginTrigger;
	switchAccount: boolean;
	replyTarget: ReloginReplyTarget | null;
	/** One of the owner's other Claude Code accounts; absent/null = the default login */
	account?: string | null;
	/** Started from the dashboard: nothing is sent to Slack */
	quiet?: boolean;
	/** On success restart every live session of the harness (default true; false: only the stuck ones) */
	restartAll?: boolean;
}

/**
 * Key of a flow in the coordinator's map: the harness id, or
 * `harness@account` for one of the owner's other Claude Code accounts.
 *
 * @param harnessId - Harness
 * @param account - Account, or null/undefined for the default login
 * @returns Key
 */
function flowKey(harnessId: HarnessId, account?: string | null): string {
	return account ? `${harnessId}${HARNESS_CONSTANTS.CLAUDE.ACCOUNTS.TARGET_SEPARATOR}${account}` : harnessId;
}

/** A detected expiry: not forced, standard wording, this machine's DM. */
const EXPIRY_FLOW: FlowOptions = { trigger: 'expiry', switchAccount: false, replyTarget: null };

/** Harnesses the coordinator can log in (they have a broker method). */
function hasBrokerLogin(harnessId: string): harnessId is HarnessId {
	return isHarnessId(harnessId) && getBrokerLoginMethod(harnessId) !== undefined;
}

/**
 * Display name of a harness.
 *
 * @param harnessId - Harness id
 * @returns e.g. "Claude Code"
 */
function displayName(harnessId: HarnessId): string {
	return getHarnessDefinition(harnessId)?.displayName ?? harnessId;
}

/**
 * The word the owner types after `relogin` for a harness.
 *
 * @param harnessId - Harness id
 * @returns e.g. "claude"
 */
export function harnessCommandWord(harnessId: HarnessId): string {
	if (harnessId === HARNESS_CONSTANTS.IDS.CLAUDE_CODE) return 'claude';
	if (harnessId === HARNESS_CONSTANTS.IDS.CODEX_CLI) return 'codex';
	if (harnessId === HARNESS_CONSTANTS.IDS.ANTIGRAVITY_CLI) return 'antigravity';
	return 'gemini';
}

/**
 * Normalise a short reply for keyword matching: trim, lower-case, drop
 * surrounding quotes / backticks and trailing punctuation.
 *
 * @param text - Owner reply
 * @returns Normalised text
 */
function normaliseKeyword(text: string): string {
	return text
		.trim()
		.replace(/^[`'"「“]+|[`'"」”]+$/g, '')
		.replace(/[\s.!?。！？~～]+$/u, '')
		.trim()
		.toLowerCase()
		.replace(/\s+/g, ' ');
}

/**
 * Whether a reply asks to start the login over.
 *
 * @param text - Owner reply
 * @returns True for `relogin`, `re-login` or `重新登录`
 */
export function isRetryKeyword(text: string): boolean {
	const normalized = normaliseKeyword(text);
	return HARNESS_CONSTANTS.RELOGIN.RETRY_KEYWORDS.some((keyword) => keyword.toLowerCase() === normalized);
}

/**
 * Whether a bare reply asks to sign in (`login`, `sign in`, 「登录」, the retry keywords).
 *
 * @param text - Owner reply
 * @returns True when the whole reply is a login keyword
 *
 * @example
 * ```ts
 * isLoginKeyword('Login!'); // true
 * isLoginKeyword('login to gmail'); // false
 * ```
 */
export function isLoginKeyword(text: string): boolean {
	if (typeof text !== 'string') return false;
	const normalized = normaliseKeyword(text);
	return [...HARNESS_CONSTANTS.RELOGIN.LOGIN_KEYWORDS, ...HARNESS_CONSTANTS.RELOGIN.RETRY_KEYWORDS].some(
		(keyword) => keyword.toLowerCase() === normalized,
	);
}

/**
 * Strip formatting Slack clients add around a pasted value (backticks).
 *
 * @param text - Owner reply
 * @returns The bare value, trimmed
 */
export function unwrapReply(text: string): string {
	return text.trim().replace(/^`+|`+$/g, '').trim();
}

/**
 * Key of a Slack thread, for remembering which thread another machine is
 * signing in from.
 *
 * @param target - Conversation
 * @returns `<channel>:<thread ts>`
 */
function threadKey(target: ReloginReplyTarget): string {
	return `${target.channelId}:${target.threadTs ?? ''}`;
}

/**
 * Whether a reply plausibly is Claude's authorization code: one token with
 * no whitespace and a plausible length.
 *
 * @param text - Unwrapped owner reply
 * @returns True when it can be typed into `claude auth login`
 */
export function looksLikeAuthCode(text: string): boolean {
	const { CODE_MIN_LENGTH, CODE_MAX_LENGTH } = HARNESS_CONSTANTS.RELOGIN;
	return text.length >= CODE_MIN_LENGTH && text.length <= CODE_MAX_LENGTH && !/\s/.test(text);
}

/**
 * "Ella, Rex and 3 more" — capped list of agent names.
 *
 * @param agents - Agent names
 * @returns List text ('' when empty)
 */
export function describeWaitingAgents(agents: readonly string[]): string {
	if (agents.length === 0) return '';
	const max = HARNESS_CONSTANTS.RELOGIN.DM_MAX_LISTED_AGENTS;
	const listed = agents.slice(0, max).join(', ');
	return agents.length > max ? `${listed} and ${agents.length - max} more` : listed;
}

/**
 * "1 agent" / "3 agents".
 *
 * @param n - Count
 * @returns Phrase
 */
function agentCount(n: number): string {
	return `${n} agent${n === 1 ? '' : 's'}`;
}

/**
 * Keep text safe for a DM: redact secrets, drop code fences, cap length (tail).
 *
 * @param text - Screen or message text
 * @param max - Maximum length
 * @returns Safe text
 */
function safeForDm(text: string, max: number): string {
	const redacted = redactSecrets(text).replace(/```/g, "'''").trim();
	return redacted.length > max ? redacted.slice(redacted.length - max) : redacted;
}

/** Retry hint appended to failure DMs. */
const RETRY_HINT = 'Reply `login` to try again.';

/**
 * Prefix an owner reply needs before it is typed into an unrecognised login
 * screen. Without it, any one-line DM to the orc during the login would have
 * been swallowed by the terminal.
 */
export const SCREEN_REPLY_PREFIXES = ['输入', 'input'] as const;

/**
 * The text after a screen-reply prefix ("input 1" → "1"), or null.
 *
 * @param reply - Owner reply (already unwrapped)
 * @returns Text to type, or null when the reply has no prefix
 */
export function stripScreenReplyPrefix(reply: string): string | null {
	for (const prefix of SCREEN_REPLY_PREFIXES) {
		const re = new RegExp(`^${prefix}[\\s:：]+`, 'i');
		if (re.test(reply)) return reply.replace(re, '');
	}
	return null;
}

/** How a link DM introduces the login. */
export interface LoginDmWording {
	/** The owner asked for this login (not an expiry) — kept for callers; the header is the same */
	ownerRequested?: boolean;
	/** The owner asked for a different account */
	switchAccount?: boolean;
	/** This machine's name */
	machine?: string;
	/** One of the owner's other Claude Code accounts this login is for */
	account?: string | null;
}

/**
 * First line of a link DM.
 *
 * @param harnessId - Harness
 * @param wording - Account switch / machine
 * @returns Slack mrkdwn line
 */
function loginDmHeader(harnessId: HarnessId, wording: LoginDmWording): string {
	const name = wording.account ? `${displayName(harnessId)} account \`${wording.account}\`` : displayName(harnessId);
	const where = wording.machine ? ` on ${wording.machine}` : '';
	return wording.switchAccount ? `*Switch the ${name} account${where}*` : `*Sign in to ${name}${where}*`;
}

/**
 * The first "signed out" DM, a re-reminder, or the note after a link expired unused.
 *
 * @param harnessId - Harness
 * @param machine - This machine's name
 * @param agents - Names of the agents that run on it
 * @param kind - `notice` (first), `reminder`, or `link_expired`
 * @returns Slack mrkdwn text
 *
 * @example
 * ```ts
 * formatSignedOutDm('claude-code', 'iriss-air.lan', ['Ella', 'Rex'], 'notice');
 * // "*Claude Code on iriss-air.lan is signed out*, so 2 agents can't work (Ella, Rex).\nReply `login` …"
 * ```
 */
export function formatSignedOutDm(
	harnessId: HarnessId,
	machine: string,
	agents: readonly string[],
	kind: 'notice' | 'reminder' | 'link_expired' = 'notice',
): string {
	const name = displayName(harnessId);
	const reply = `Reply \`login\` here to sign in from your phone (or \`relogin ${harnessCommandWord(harnessId)}\`).`;
	const listed = describeWaitingAgents(agents);
	const who = agents.length > 0 ? `, so ${agentCount(agents.length)} can't work (${listed})` : '';
	if (kind === 'link_expired') {
		return `The sign-in link for ${name} on ${machine} expired before it was used${agents.length > 0 ? `; ${agentCount(agents.length)} still waiting` : ''}. Reply \`login\` when you're ready and I'll send a fresh one (it works for 15 minutes).`;
	}
	if (kind === 'reminder') return `Reminder: ${name} on ${machine} is still signed out${who}.\n${reply}`;
	return `*${name} on ${machine} is signed out*${who}.\n${reply}`;
}

/**
 * DM with the sign-in link (and Codex's one-time code on its own line).
 *
 * @param session - Broker session (never contains a secret)
 * @param _waiting - Agents waiting on the login (unused; kept for callers)
 * @param wording - Account switch / machine
 * @returns Slack mrkdwn text
 */
export function formatLinkDm(session: LoginSession, _waiting: readonly string[] = [], wording: LoginDmWording = {}): string {
	const lines = [loginDmHeader(session.harnessId, wording), ''];
	if (session.method === 'device') {
		lines.push('1. Open this link on your phone:', session.url ?? '', '', '2. Enter this code:', session.userCode ?? '', '');
		if (wording.switchAccount) lines.push('To use a different account, switch to it on that page first.');
		lines.push(brandText('Finish signing in on your phone; Crewly continues by itself.'));
	} else {
		lines.push('1. Open this link on your phone and approve:', session.url ?? '', '');
		if (wording.switchAccount) lines.push('   To use a different account, switch to it on that page before approving.', '');
		lines.push('2. Reply here with the code the page shows (just the code).', '');
		lines.push(brandText('The link works for 15 minutes. Crewly enters the code and the agents carry on.'));
	}
	return lines.join('\n');
}

/**
 * DM for a login screen the broker did not recognise.
 *
 * @param session - Broker session
 * @param _waiting - Agents waiting on the login (unused; kept for callers)
 * @param wording - Account switch / machine
 * @returns Slack mrkdwn text
 */
export function formatScreenDm(session: LoginSession, _waiting: readonly string[] = [], wording: LoginDmWording = {}): string {
	const screen = safeForDm(session.screen, HARNESS_CONSTANTS.RELOGIN.DM_SCREEN_MAX_CHARS) || '(empty screen)';
	return [
		loginDmHeader(session.harnessId, wording),
		'',
		brandText("Crewly started the sign-in but doesn't recognise its screen. It shows:"),
		'```',
		screen,
		'```',
		'To type into it, reply `input <text>` (for example `input 1`). Other messages go to the Orc as usual.',
	].join('\n');
}

/**
 * DM after the harness rejected the owner's reply (e.g. a wrong code).
 *
 * @param session - Broker session (awaiting input again)
 * @returns Slack mrkdwn text
 */
export function formatRejectedDm(session: LoginSession): string {
	const reason = safeForDm(session.message ?? '', HARNESS_CONSTANTS.RELOGIN.DM_MESSAGE_MAX_CHARS);
	const what = session.method === 'subscription' || session.method === 'oauth' ? 'code' : 'input';
	return `That ${what} didn't work${reason ? ` (${reason})` : ''}. Reply with it again, or reply \`login\` for a fresh link.`;
}

/**
 * "; 2 waiting messages re-delivered".
 *
 * @param redelivered - Count
 * @returns Clause ('' for none)
 */
function redeliveredClause(redelivered: number): string {
	if (redelivered <= 0) return '';
	return `; ${redelivered} waiting message${redelivered === 1 ? '' : 's'} re-delivered`;
}

/**
 * DM after a login came back and the agents were restarted.
 *
 * @param harnessId - Harness
 * @param result - Resume result
 * @param redelivered - Owner messages re-delivered to them
 * @param machine - This machine's name
 * @returns Slack mrkdwn text
 */
export function formatSuccessDm(
	harnessId: HarnessId,
	result: { resumed: string[]; failed: string[] },
	redelivered: number = 0,
	machine?: string,
): string {
	const where = machine ? ` on ${machine}` : '';
	let text = `Done: ${displayName(harnessId)}${where} is signed in again. ${agentCount(result.resumed.length)} resumed${redeliveredClause(redelivered)}.`;
	if (result.failed.length > 0) text += ` Could not restart: ${result.failed.join(', ')}.`;
	return text;
}

/**
 * One-line DM after an owner-requested login succeeded.
 *
 * @param harnessId - Harness
 * @param result - Which agents were restarted onto the new login
 * @param redelivered - Owner messages re-delivered to them
 * @returns Slack mrkdwn text
 */
export function formatOwnerSuccessDm(harnessId: HarnessId, result: { resumed: string[]; failed: string[] }, redelivered: number = 0): string {
	let text = `Done: ${displayName(harnessId)} is signed in.`;
	if (result.resumed.length > 0) text += ` ${agentCount(result.resumed.length)} restarted on the new login${redeliveredClause(redelivered)}.`;
	if (result.failed.length > 0) text += ` Could not restart: ${result.failed.join(', ')}.`;
	return text;
}

/**
 * DM after one of the owner's other Claude Code accounts was signed in.
 *
 * @param account - Account name
 * @param machine - This machine's name
 * @returns Slack mrkdwn text
 */
export function formatAccountSuccessDm(account: string, machine: string, harnessId: HarnessId = HARNESS_CONSTANTS.IDS.CLAUDE_CODE as HarnessId): string {
	return (
		`Done: ${displayName(harnessId)} account \`${account}\` is signed in on ${machine}. ` +
		`It is in the fallback order now, and agents waiting on an exhausted runtime are moving to it now.`
	);
}

/**
 * DM after the link for one of the owner's other Claude Code accounts expired unused.
 *
 * @param account - Account name
 * @param machine - This machine's name
 * @returns Slack mrkdwn text
 */
export function formatAccountLinkExpiredDm(account: string, machine: string, harnessId: HarnessId = HARNESS_CONSTANTS.IDS.CLAUDE_CODE as HarnessId): string {
	const again = harnessId === HARNESS_CONSTANTS.IDS.CLAUDE_CODE ? `Reply \`login claude ${account}\` for a fresh one.` : 'Sign it in again from Settings → Runtimes → More accounts.';
	return `The sign-in link for ${displayName(harnessId)} account \`${account}\` on ${machine} expired before it was used. ${again}`;
}

/** Harnesses that can have more than one account (Claude Code: claude-accounts.ts; the others: runtime-accounts.ts). */
const ACCOUNT_HARNESSES: readonly string[] = [HARNESS_CONSTANTS.IDS.CLAUDE_CODE, HARNESS_CONSTANTS.IDS.ANTIGRAVITY_CLI, HARNESS_CONSTANTS.IDS.CODEX_CLI];

/** Harness names the owner can type, for the "which one?" reply. */
const WHICH_HARNESS_HINT = 'Reply `relogin claude`, `relogin codex`, or `relogin antigravity` (to switch accounts: `switch claude account`).';

/**
 * Reply to a login request that named no harness Crewly can log in.
 *
 * @param name - What the owner wrote, or null when they named none
 * @returns Slack mrkdwn text
 */
export function formatWhichHarnessDm(name: string | null): string {
	return name ? brand`Crewly doesn't run "${name}". Which one should I sign in? ${WHICH_HARNESS_HINT}` : `Which one should I sign in? ${WHICH_HARNESS_HINT}`;
}

/**
 * Reply for a harness that has no link login.
 *
 * @param harnessId - Harness without a broker login method
 * @returns Slack mrkdwn text
 */
export function formatNoBrokerLoginDm(harnessId: HarnessId): string {
	const name = displayName(harnessId);
	if (harnessId === HARNESS_CONSTANTS.IDS.GEMINI_CLI) {
		return brand`${name} is enterprise-only; Crewly can't sign it in. ${WHICH_HARNESS_HINT}`;
	}
	return brand`${name} has no sign-in link Crewly can use. ${WHICH_HARNESS_HINT}`;
}

/** DM after the login failed (sent once per failure).
 *
 * @param harnessId - Harness
 * @param reason - Broker message (redacted here)
 * @returns Slack mrkdwn text
 */
export function formatFailureDm(harnessId: HarnessId, reason: string | null): string {
	const detail = safeForDm(reason ?? '', HARNESS_CONSTANTS.RELOGIN.DM_MESSAGE_MAX_CHARS);
	const clause = detail ? `: ${detail.replace(/[.!?。！？]+$/u, '')}.` : '.';
	return `Signing in to ${displayName(harnessId)} didn't finish${clause} ${RETRY_HINT}`;
}

/**
 * DM when `relogin <harness>` fails because the harness CLI is not installed.
 *
 * @param harnessId - Harness
 * @param machine - This machine's name
 * @returns Slack mrkdwn text
 */
export function formatNotInstalledDm(harnessId: HarnessId, machine?: string): string {
	const name = displayName(harnessId);
	const word = harnessCommandWord(harnessId);
	const where = machine ? ` on ${machine}` : '';
	return `${name} is not installed${where}. Reply \`install ${word}\` here and I'll install it and continue signing you in.`;
}

/**
 * DM when a Slack-triggered harness install starts (or is already running).
 *
 * @param harnessId - Harness
 * @param machine - This machine's name
 * @param alreadyRunning - True when an install job for this harness is already in progress
 * @returns Slack mrkdwn text
 */
export function formatInstallStartedDm(harnessId: HarnessId, machine?: string, alreadyRunning: boolean = false): string {
	const name = displayName(harnessId);
	const where = machine ? ` on ${machine}` : '';
	return alreadyRunning
		? `${name} is already installing${where}… I'll reply here when it finishes.`
		: `Installing ${name}${where}… I'll reply here when it finishes.`;
}

/**
 * DM when a Slack-triggered harness install succeeds.
 *
 * @param harnessId - Harness
 * @param options - Machine name and whether login is continuing automatically
 * @returns Slack mrkdwn text
 */
export function formatInstallSucceededDm(
	harnessId: HarnessId,
	options: { machine?: string; continuingLogin?: boolean } = {},
): string {
	const name = displayName(harnessId);
	const word = harnessCommandWord(harnessId);
	const where = options.machine ? ` on ${options.machine}` : '';
	if (options.continuingLogin) {
		return `Done: ${name} is installed${where}. Starting sign-in now…`;
	}
	return hasBrokerLogin(harnessId)
		? `Done: ${name} is installed${where}. Reply \`relogin ${word}\` to sign in.`
		: `Done: ${name} is installed${where}.`;
}

/**
 * DM when a Slack-triggered harness install fails.
 *
 * @param harnessId - Harness
 * @param reason - Error or log tail (redacted here)
 * @param machine - This machine's name
 * @returns Slack mrkdwn text
 */
export function formatInstallFailedDm(harnessId: HarnessId, reason: string | null, machine?: string): string {
	const name = displayName(harnessId);
	const word = harnessCommandWord(harnessId);
	const where = machine ? ` on ${machine}` : '';
	const detail = safeForDm(reason ?? '', HARNESS_CONSTANTS.RELOGIN.DM_MESSAGE_MAX_CHARS);
	const clause = detail ? `: ${detail.replace(/[.!?。！？]+$/u, '')}.` : '.';
	return `Installing ${name}${where} failed${clause} Reply \`install ${word}\` to try again.`;
}

/** A login waiting for the owner to install the missing harness CLI. */
interface PendingInstallLogin {
	harnessId: HarnessId;
	account: string | null;
	switchAccount: boolean;
	replyTarget: ReloginReplyTarget | null;
	recordedAt: number;
}

/**
 * Re-reminder text for a login whose last link expired unused.
 *
 * @param harnessId - Harness
 * @param waiting - Agents waiting on the login
 * @param machine - This machine's name
 * @returns DM text
 */
export function formatReminderDm(harnessId: HarnessId, waiting: readonly string[], machine: string = os.hostname()): string {
	return formatSignedOutDm(harnessId, machine, waiting, 'link_expired');
}

/** Pending interactive machine picker awaiting the owner's button/dropdown click or text reply. */
interface PendingMachinePicker {
	id: string;
	kind: 'install' | 'login';
	harnessId?: HarnessId;
	loginRequest?: OwnerLoginRequest;
	commandLabel: string;
	target: ReloginReplyTarget | null;
	machines: MachineChoice[];
	pickerMessage?: { channelId: string; messageTs: string };
	expiresAt: number;
}

/** How long a machine picker stays valid before expiring (10 minutes). */
const MACHINE_PICKER_TTL_MS = 10 * 60 * 1000;

/** Tracked thread routed to a sibling machine, for passing OAuth codes along. */
interface SiblingThreadRoute {
	until: number;
	targetInstanceId?: string;
}

/** Coordinates re-login flows, one per harness. */
export class HarnessReloginService {
	private readonly broker: ReloginBroker;
	private readonly installer: ReloginInstaller | null;
	private readonly credentials: HarnessReloginDeps['credentials'];
	private readonly apiKeys: HarnessReloginDeps['apiKeys'];
	private readonly checkLoginState: HarnessReloginDeps['checkLoginState'];
	private readonly verifyLogin: HarnessReloginDeps['verifyLogin'] | null;
	private readonly getOrcHarness: HarnessReloginDeps['getOrcHarness'];
	private listAgents: HarnessReloginDeps['listAgents'] | null;
	private sessionNeedsLogin: HarnessReloginDeps['sessionNeedsLogin'] | null;
	private onLoginRestored: HarnessReloginDeps['onLoginRestored'] | null;
	private onAccountLogin: HarnessReloginDeps['onAccountLogin'] | null;
	private onHarnessLogin: HarnessReloginDeps['onHarnessLogin'] | null;
	private readonly accountOfSession: (sessionName: string) => string | null;
	private readonly listClaudeAccounts: () => string[];
	private readonly machineName: () => string;
	private readonly state: ReloginStateStore;
	private notifier: ReloginOwnerNotifier | null;
	/** The account's other machines, for a `login` this machine has no use for. */
	private siblings: ReloginSiblingRelay | null = null;
	/** Threads another machine took a login/install request from → expiry + optional target instance id. */
	private readonly siblingThreads = new Map<string, SiblingThreadRoute>();
	/** Open interactive machine pickers keyed by picker request id. */
	private readonly pendingMachinePickers = new Map<string, PendingMachinePicker>();
	private pickerSeq = 0;
	private resumer: ReloginAgentResumer | null;
	private readonly now: () => number;
	private readonly logger: HarnessLogger;
	/** Flows by {@link flowKey} (harness, or harness@account) */
	private readonly flows = new Map<string, ReloginFlow>();
	/** How each login's last sign-in ended, for the dashboard (by flow key) */
	private readonly outcomes = new Map<string, { state: LoginSession['state']; message: string | null }>();
	/** Harnesses currently being installed via Slack DM `install <harness>` */
	private readonly activeInstalls = new Set<HarnessId>();
	/** Pending login requests blocked on `not_installed`, keyed by harnessId */
	private readonly pendingInstallLogins = new Map<HarnessId, PendingInstallLogin>();
	/** Harnesses whose expiry is being confirmed → sessions reported meanwhile */
	private readonly confirming = new Map<HarnessId, Set<string>>();
	/** Harnesses whose re-reminder is being prepared */
	private readonly reminding = new Set<HarnessId>();
	/**
	 * Notices that did not reach the owner: when the last try was and how many
	 * failed in a row. Without it a machine with no Slack would probe the
	 * harness and try the same DM on every pass, forever.
	 */
	private readonly undelivered = new Map<HarnessId, { at: number; count: number }>();
	/** Expiry reports are ignored until then (resumed transcripts repeat old errors) */
	private readonly quietUntil = new Map<HarnessId, number>();
	/** Last silent API-key recovery per harness */
	private readonly silentKeyAt = new Map<HarnessId, number>();
	/** Sessions restarted after a login: screen-sweep reports are ignored until live output reports again */
	private readonly mutedScreens = new Set<string>();
	/** Last probe result per harness */
	private readonly probeCache = new Map<HarnessId, { at: number; state: LoginState }>();
	/** Probes in flight per harness */
	private readonly probeInFlight = new Map<HarnessId, Promise<LoginState>>();
	/** Agents configured on this machine, from the last {@link listAgents} */
	private agents: ConfiguredAgent[] = [];
	private statusTimer: NodeJS.Timeout | null = null;
	private firstCheckTimer: NodeJS.Timeout | null = null;
	private statusCheckInFlight = false;

	/**
	 * @param deps - Dependencies
	 */
	constructor(deps: HarnessReloginDeps) {
		this.broker = deps.broker;
		this.installer = deps.installer ?? null;
		this.credentials = deps.credentials;
		this.apiKeys = deps.apiKeys;
		this.checkLoginState = deps.checkLoginState;
		this.verifyLogin = deps.verifyLogin ?? null;
		this.getOrcHarness = deps.getOrcHarness;
		this.listAgents = deps.listAgents ?? null;
		this.sessionNeedsLogin = deps.sessionNeedsLogin ?? null;
		this.onLoginRestored = deps.onLoginRestored ?? null;
		this.onAccountLogin = deps.onAccountLogin ?? null;
		this.onHarnessLogin = deps.onHarnessLogin ?? null;
		this.accountOfSession = deps.accountOfSession ?? ((sessionName) => effectiveClaudeAccount(sessionName));
		this.listClaudeAccounts = deps.listClaudeAccounts ?? (() => listClaudeAccounts());
		this.machineName = deps.machineName ?? (() => os.hostname());
		this.state = deps.state ?? new MemoryReloginStateStore();
		this.notifier = deps.notifier ?? null;
		this.resumer = deps.resumer ?? null;
		this.now = deps.now ?? Date.now;
		this.logger = deps.logger ?? SILENT_HARNESS_LOGGER;
		this.broker.on(LOGIN_BROKER_EVENTS.UPDATE, (session: LoginSession) => this.handleUpdate(session));
		this.broker.on(LOGIN_BROKER_EVENTS.FINISHED, (session: LoginSession) => this.handleFinished(session));
	}

	/**
	 * Set how the owner is DM'd (the Slack adapter; wired after Slack is up).
	 *
	 * @param notifier - Notifier, or null
	 */
	setNotifier(notifier: ReloginOwnerNotifier | null): void {
		this.notifier = notifier;
		// A new path to the owner: try the notices that did not get through now.
		this.undelivered.clear();
	}

	/**
	 * Set how agents are restarted after a login.
	 *
	 * @param resumer - Resumer, or null
	 */
	setResumer(resumer: ReloginAgentResumer | null): void {
		this.resumer = resumer;
	}

	/**
	 * Set what re-delivers the owner messages that waited for a login.
	 *
	 * @param handler - Handler, or null
	 */
	setLoginRestoredHandler(handler: HarnessReloginDeps['onLoginRestored'] | null): void {
		this.onLoginRestored = handler ?? null;
	}

	/**
	 * Set what learns that one of the owner's other Claude Code accounts was signed in.
	 *
	 * @param handler - Handler (the runtime fallback), or null
	 */
	setAccountLoginHandler(handler: HarnessReloginDeps['onAccountLogin'] | null): void {
		this.onAccountLogin = handler ?? null;
	}

	/**
	 * Set what learns that a harness's default login was signed in again.
	 *
	 * @param handler - Handler (the runtime fallback), or null
	 */
	setHarnessLoginHandler(handler: HarnessReloginDeps['onHarnessLogin'] | null): void {
		this.onHarnessLogin = handler ?? null;
	}

	/**
	 * Set how the configured agents (running or not) are listed.
	 *
	 * @param lister - Lister, or null
	 */
	setAgentLister(lister: HarnessReloginDeps['listAgents'] | null): void {
		this.listAgents = lister ?? null;
	}

	/**
	 * Set the per-session sign-in flag lookup (OAuth monitor).
	 *
	 * @param lookup - Lookup, or null
	 */
	setSessionNeedsLogin(lookup: HarnessReloginDeps['sessionNeedsLogin'] | null): void {
		this.sessionNeedsLogin = lookup ?? null;
	}

	/**
	 * Report an expired harness login.
	 *
	 * @param report - Which harness, which session, from where
	 * @returns True when the coordinator owns the harness's re-login (the
	 *   caller must not start its own `/login` or notice); false for a
	 *   harness Crewly cannot log in (no broker method)
	 */
	reportExpiry(report: ExpiryReport): boolean {
		const { harnessId, sessionName, source } = report;
		if (!hasBrokerLogin(harnessId)) return false;

		// Right after a login, resumed agents replay their old transcript
		// (including the old error): ignore every report for a while.
		if (this.now() < (this.quietUntil.get(harnessId) ?? 0)) return true;
		if (sessionName) {
			// A resumed session's screen can keep showing the old error: only
			// new live output counts for it again.
			if (source === 'screen' && this.mutedScreens.has(sessionName)) return true;
			if (source === 'output') this.mutedScreens.delete(sessionName);
		}

		const existing = this.flows.get(harnessId);
		if (existing && (existing.phase === 'running' || existing.remind)) {
			if (sessionName) existing.stuck.add(sessionName);
			if (existing.phase === 'signed_out') void this.maybeRemind(existing);
			return true;
		}

		const confirming = this.confirming.get(harnessId);
		if (confirming) {
			if (sessionName) confirming.add(sessionName);
			return true;
		}

		// An owner flow that failed (e.g. an account switch) was not a confirmed
		// expiry; this report is — confirm it like any other.
		const stuck = new Set<string>(existing ? existing.stuck : []);
		if (sessionName) stuck.add(sessionName);
		this.confirming.set(harnessId, stuck);
		this.logger.warn('Harness login looks expired — confirming before telling the owner', { harnessId, sessionName, source });
		void this.confirmExpiry(harnessId);
		return true;
	}

	/**
	 * Offer an owner's Slack DM to the re-login coordinator.
	 *
	 * Consumed, in this order: a login keyword (`login`, 「重新登录」…) while a
	 * harness is signed out or signing in; a login code or screen reply for a
	 * running flow (only in the conversation the link went to); and finally an
	 * owner login request (「重新登录 claude」, "relogin codex" — see
	 * {@link parseOwnerLoginRequest}), which starts a forced login answered in
	 * `target`.
	 *
	 * In another agent's bot DM (`scope: 'agent'`) only a request that names a
	 * harness, or a reply to a flow, is taken — the rest is that agent's mail.
	 *
	 * @param text - Reply text (never logged)
	 * @param target - Conversation the owner wrote in (answers go there)
	 * @param scope - `orc` (orc / master DM) or `agent` (another agent's bot DM)
	 * @returns True when consumed; the caller must then NOT pass it on as a chat message
	 */
	handleOwnerReply(text: string, target: ReloginReplyTarget | null = null, scope: OwnerReplyScope = 'orc'): boolean {
		if (typeof text !== 'string') return false;
		if (scope === 'orc' && target && this.tryConsumePendingMachinePickerText(text, target)) {
			return true;
		}
		if (this.flows.size > 0 && this.consumeFlowReply(text, target)) {
			// Another machine may be signed out too, and it never hears this DM.
			if (scope === 'orc' && target?.channelId && !target.agentSession && isLoginKeyword(text)) void this.askSiblings(null, target);
			return true;
		}
		// A login code in a thread another machine is signing in from: that
		// machine never hears this DM, so the code is passed to it.
		const siblingRoute = scope === 'orc' && target ? this.getSiblingThreadRoute(target) : null;
		if (siblingRoute && target && looksLikeAuthCode(unwrapReply(text))) {
			const sendCode = siblingRoute.targetInstanceId
				? this.siblings?.passCode(text, target, siblingRoute.targetInstanceId)
				: this.siblings?.passCode(text, target);
			void sendCode?.catch((error: unknown) => {
				this.logger.warn('Could not pass the login code to the other machine', { error: error instanceof Error ? error.message : String(error) });
			});
			return true;
		}

		// `login` in an agent's own bot DM (the orc's too) while that agent sits
		// at a sign-in screen: sign in the login it actually runs on (the
		// watchdog's note asks for exactly this). An agent the runtime fallback
		// moved to another Claude Code account needs THAT account signed in, not
		// the default login.
		if (isLoginKeyword(text) && target?.agentSession) {
			const session = target.agentSession;
			const harnessId = this.harnessOfSession(session);
			const account = harnessId === HARNESS_CONSTANTS.IDS.CLAUDE_CODE ? this.safeAccountOf(session) : null;
			const waitsForLogin = this.sessionNeedsLogin?.(session) === true;
			if (harnessId && hasBrokerLogin(harnessId) && (waitsForLogin || (!account && this.isSignedOut(harnessId)))) {
				this.startOwnerLogin(harnessId, { replyTarget: target, requestedBy: 'owner_dm', ...(account ? { account } : {}) });
				return true;
			}
		}

		const { machine: explicitMachine, cleanedText } = extractExplicitMachineTarget(text);

		const installRequest = parseOwnerInstallRequest(cleanedText);
		if (installRequest) {
			void this.routeOwnerInstallRequest(installRequest.harnessId, target, scope, explicitMachine);
			return true;
		}

		const request = parseOwnerLoginRequest(cleanedText, { knownClaudeAccounts: this.knownClaudeAccounts() });
		if (!request) return false;
		if (scope === 'agent' && request.kind !== 'harness') return false;
		void this.routeOwnerLoginRequest(request, target, scope, explicitMachine);
		return true;
	}

	/**
	 * Give the machines of this account a way to pass a `login` reply on.
	 *
	 * @param siblings - Sibling relay, or null for this machine only
	 */
	setSiblings(siblings: ReloginSiblingRelay | null): void {
		this.siblings = siblings;
	}

	/**
	 * Determine which machine a Slack DM command is meant for:
	 * 1. Explicit `on <machine>` / `在 <machine>` in the owner's text.
	 * 2. Machine named in the Slack thread's root message (`Machine: DESKTOP-RIG1SOO`).
	 * 3. Ambiguous multi-machine command → return `'pick'` with the online machine list.
	 */
	private async resolveTargetMachine(
		explicitMachine: string | null,
		target: ReloginReplyTarget | null,
		scope: OwnerReplyScope,
		allowPicker: boolean,
	): Promise<
		| { kind: 'local' }
		| { kind: 'remote'; machine: MachineChoice }
		| { kind: 'not_found'; query: string; machines: MachineChoice[] }
		| { kind: 'pick'; machines: MachineChoice[] }
	> {
		const canRoute = scope === 'orc' && Boolean(target?.channelId) && !target?.agentSession && Boolean(this.siblings?.hasSiblings());
		if (!canRoute) return { kind: 'local' };

		let hint = explicitMachine;
		if (!hint && target?.channelId && target.threadTs && target.threadTs !== target.messageTs) {
			try {
				const rootText = await this.notifier?.readThreadRootText?.(target.channelId, target.threadTs);
				hint = extractMachineFromThreadText(rootText);
			} catch {
				// Non-fatal — fall through without a thread hint
			}
		}

		let machines: MachineChoice[] = [];
		try {
			machines = (await this.siblings?.listMachines?.()) ?? [];
		} catch {
			machines = [];
		}

		if (hint) {
			const matched = matchMachineChoice(hint, machines);
			if (matched) {
				return matched.isLocal ? { kind: 'local' } : { kind: 'remote', machine: matched };
			}
			// Fallback check against local hostname when listMachines was unavailable
			if (matchMachineChoice(hint, [{ instanceId: 'local', name: this.machineName(), isLocal: true, online: true }])) {
				return { kind: 'local' };
			}
			return { kind: 'not_found', query: hint, machines };
		}

		if (allowPicker && machines.length >= 2 && typeof this.notifier?.sendBlocksToOwner === 'function') {
			return { kind: 'pick', machines };
		}

		return { kind: 'local' };
	}

	/**
	 * Route an `install <harness>` DM command to the right machine (thread root
	 * machine, explicit machine, interactive picker, or local).
	 */
	private async routeOwnerInstallRequest(
		harnessId: HarnessId,
		target: ReloginReplyTarget | null,
		scope: OwnerReplyScope,
		explicitMachine: string | null,
	): Promise<void> {
		const canRoute = scope === 'orc' && Boolean(target?.channelId) && !target?.agentSession && Boolean(this.siblings?.hasSiblings());
		if (canRoute) {
			const commandLabel = `install ${harnessCommandWord(harnessId)}`;
			const resolved = await this.resolveTargetMachine(explicitMachine, target, scope, true);
			if (resolved.kind === 'remote') {
				await this.dispatchInstallToRemote(resolved.machine, harnessId, target);
				return;
			}
			if (resolved.kind === 'not_found') {
				await this.notifyMachineNotFound(resolved.query, resolved.machines, target, harnessId);
				return;
			}
			if (resolved.kind === 'pick') {
				await this.postMachinePicker({
					kind: 'install',
					harnessId,
					commandLabel,
					target,
					machines: resolved.machines,
				});
				return;
			}
		}
		await this.handleOwnerInstallRequest(harnessId, target);
	}

	/**
	 * Act on a login request, on the machine it is meant for.
	 *
	 * Resolution order when multiple machines share this account:
	 * 1. Explicit machine (`relogin antigravity on DESKTOP-RIG1SOO`) or thread
	 *    root machine (`Machine: DESKTOP-RIG1SOO`) → routed directly there.
	 * 2. Top-level DM naming a harness when multiple machines are online and no
	 *    local flow is active → interactive Slack machine picker (buttons/dropdown).
	 * 3. Legacy broadcast fallback for bare `login` when nothing is signed out here.
	 */
	private async routeOwnerLoginRequest(
		request: OwnerLoginRequest,
		target: ReloginReplyTarget | null,
		scope: OwnerReplyScope,
		explicitMachine: string | null = null,
	): Promise<void> {
		const mine = scope === 'orc' && Boolean(target?.channelId) && !target?.agentSession;
		const hasLocalFlow =
			request.kind === 'harness' &&
			[...this.flows.values()].some((flow) => flow.harnessId === request.harnessId);
		const allowPicker =
			request.kind === 'harness' &&
			!request.switchAccount &&
			!request.account &&
			!hasLocalFlow;

		if (mine && this.siblings?.hasSiblings()) {
			const resolved = await this.resolveTargetMachine(explicitMachine, target, scope, allowPicker);
			if (resolved.kind === 'remote') {
				const harnessId = request.kind === 'harness' ? request.harnessId : null;
				await this.dispatchLoginToRemote(resolved.machine, harnessId, target);
				return;
			}
			if (resolved.kind === 'not_found') {
				await this.notifyMachineNotFound(resolved.query, resolved.machines, target, request.kind === 'harness' ? request.harnessId : undefined);
				return;
			}
			if (resolved.kind === 'pick') {
				const commandLabel = request.kind === 'harness' ? `relogin ${harnessCommandWord(request.harnessId)}` : 'login';
				await this.postMachinePicker({
					kind: 'login',
					harnessId: request.kind === 'harness' ? request.harnessId : undefined,
					loginRequest: request,
					commandLabel,
					target,
					machines: resolved.machines,
				});
				return;
			}
		}

		const bare = request.kind === 'unknown' && !request.name && !request.switchAccount;
		const namedButFineHere =
			request.kind === 'harness' &&
			!request.switchAccount &&
			!request.account &&
			!this.isSignedOut(request.harnessId) &&
			!hasLocalFlow;
		if (mine && !explicitMachine && (bare || namedButFineHere)) {
			const took = await this.askSiblings(request.kind === 'harness' ? request.harnessId : null, target);
			if (took) {
				this.rememberSiblingThread(target);
				return;
			}
		}
		await this.handleOwnerLoginRequest(request, target);
	}

	private rememberSiblingThread(target: ReloginReplyTarget | null, targetInstanceId?: string): void {
		if (!target?.threadTs) return;
		this.siblingThreads.set(threadKey(target), {
			until: this.now() + RELOGIN_RELAY_CONSTANTS.CODE_FORWARD_WINDOW_MS,
			...(targetInstanceId ? { targetInstanceId } : {}),
		});
	}

	private async dispatchInstallToRemote(
		machine: MachineChoice,
		harnessId: HarnessId,
		target: ReloginReplyTarget | null,
	): Promise<void> {
		const took = (await this.siblings?.installOn?.(machine.instanceId, harnessId, target)) ?? false;
		if (took) {
			this.rememberSiblingThread(target, machine.instanceId);
			return;
		}
		await this.notify(
			`Couldn't reach ${machine.name} to install ${displayName(harnessId)} (it may be offline or not connected to Cloud).`,
			target,
			harnessId,
		);
	}

	private async dispatchLoginToRemote(
		machine: MachineChoice,
		harnessId: HarnessId | null,
		target: ReloginReplyTarget | null,
	): Promise<void> {
		const took = (await this.siblings?.askOn?.(machine.instanceId, harnessId, target)) ?? false;
		if (took) {
			this.rememberSiblingThread(target, machine.instanceId);
			return;
		}
		const label = harnessId ? displayName(harnessId) : 'harness';
		await this.notify(
			`Couldn't reach ${machine.name} to sign in to ${label} (it may be offline or not connected to Cloud).`,
			target,
			harnessId ?? undefined,
		);
	}

	private async notifyMachineNotFound(
		query: string,
		machines: readonly MachineChoice[],
		target: ReloginReplyTarget | null,
		harnessId?: HarnessId,
	): Promise<void> {
		const list = machines.length > 0 ? ` Online machines: ${machines.map((m) => `\`${m.name}\``).join(', ')}.` : '';
		await this.notify(`Couldn't find an online machine named \`${query}\`.${list}`, target, harnessId);
	}

	private async postMachinePicker(input: {
		kind: 'install' | 'login';
		harnessId?: HarnessId;
		loginRequest?: OwnerLoginRequest;
		commandLabel: string;
		target: ReloginReplyTarget | null;
		machines: MachineChoice[];
	}): Promise<void> {
		this.pruneExpiredPickers();
		const id = `mp-${++this.pickerSeq}-${this.now().toString(36)}`;
		const blocks = buildMachinePickerBlocks({
			requestId: id,
			commandLabel: input.commandLabel,
			machines: input.machines,
		});
		const fallbackText = `Which machine should run \`${input.commandLabel}\`? Reply with one of: ${input.machines.map((m) => m.name).join(', ')}`;
		const posted = await this.notifier?.sendBlocksToOwner?.(fallbackText, blocks, input.target);
		const pending: PendingMachinePicker = {
			id,
			kind: input.kind,
			...(input.harnessId ? { harnessId: input.harnessId } : {}),
			...(input.loginRequest ? { loginRequest: input.loginRequest } : {}),
			commandLabel: input.commandLabel,
			target: input.target,
			machines: input.machines,
			...(posted ? { pickerMessage: posted } : {}),
			expiresAt: this.now() + MACHINE_PICKER_TTL_MS,
		};
		this.pendingMachinePickers.set(id, pending);
	}

	/**
	 * Handle a Slack Block Kit button click or dropdown selection from the
	 * machine picker.
	 *
	 * @param interaction - Parsed machine picker interaction
	 */
	async handleMachinePickerChoice(interaction: ParsedMachinePickerInteraction): Promise<boolean> {
		this.pruneExpiredPickers();
		const pending = this.pendingMachinePickers.get(interaction.requestId);
		if (!pending) return false;
		this.pendingMachinePickers.delete(interaction.requestId);

		if (interaction.cancelled) {
			await this.notifier?.updateOwnerMessage?.(interaction.channelId, interaction.messageTs, `Cancelled \`${pending.commandLabel}\`.`);
			return true;
		}

		const chosen = pending.machines.find((m) => m.instanceId === interaction.instanceId);
		if (!chosen) return false;

		await this.notifier?.updateOwnerMessage?.(
			interaction.channelId,
			interaction.messageTs,
			`Routing \`${pending.commandLabel}\` → ${chosen.name}…`,
		);
		await this.executeMachinePickerSelection(pending, chosen);
		return true;
	}

	/** Text-reply fallback for an open machine picker in the same thread. */
	private tryConsumePendingMachinePickerText(text: string, target: ReloginReplyTarget): boolean {
		this.pruneExpiredPickers();
		const key = threadKey(target);
		for (const [id, pending] of this.pendingMachinePickers) {
			if (!pending.target || threadKey(pending.target) !== key) continue;
			const trimmed = text.trim().toLowerCase();
			if (trimmed === 'cancel' || trimmed === '取消') {
				this.pendingMachinePickers.delete(id);
				if (pending.pickerMessage) {
					void this.notifier?.updateOwnerMessage?.(
						pending.pickerMessage.channelId,
						pending.pickerMessage.messageTs,
						`Cancelled \`${pending.commandLabel}\`.`,
					);
				}
				return true;
			}
			const chosen = matchMachineChoice(text, pending.machines);
			if (!chosen) continue;
			this.pendingMachinePickers.delete(id);
			if (pending.pickerMessage) {
				void this.notifier?.updateOwnerMessage?.(
					pending.pickerMessage.channelId,
					pending.pickerMessage.messageTs,
					`Routing \`${pending.commandLabel}\` → ${chosen.name}…`,
				);
			}
			void this.executeMachinePickerSelection(pending, chosen);
			return true;
		}
		return false;
	}

	private async executeMachinePickerSelection(pending: PendingMachinePicker, chosen: MachineChoice): Promise<void> {
		if (chosen.isLocal) {
			if (pending.kind === 'install' && pending.harnessId) {
				await this.handleOwnerInstallRequest(pending.harnessId, pending.target);
			} else if (pending.loginRequest) {
				await this.handleOwnerLoginRequest(pending.loginRequest, pending.target);
			}
			return;
		}
		if (pending.kind === 'install' && pending.harnessId) {
			await this.dispatchInstallToRemote(chosen, pending.harnessId, pending.target);
		} else {
			await this.dispatchLoginToRemote(chosen, pending.harnessId ?? null, pending.target);
		}
	}

	private pruneExpiredPickers(): void {
		const now = this.now();
		for (const [id, pending] of this.pendingMachinePickers) {
			if (pending.expiresAt <= now) this.pendingMachinePickers.delete(id);
		}
	}

	/**
	 * Offer a login request to the account's other machines.
	 *
	 * @param harnessId - Harness the owner named, or null for whatever is signed out
	 * @param target - Conversation the owner wrote in
	 * @returns True when another machine took it; false on none, a timeout or an error
	 */
	private async askSiblings(harnessId: HarnessId | null, target: ReloginReplyTarget | null): Promise<boolean> {
		try {
			if (!this.siblings || !this.siblings.hasSiblings()) return false;
			const took = await this.siblings.ask(harnessId, target);
			this.logger.info('Offered the owner\'s login request to the other machines', { harnessId, took });
			return took;
		} catch (error) {
			this.logger.warn('Could not offer the login request to the other machines', { error: error instanceof Error ? error.message : String(error) });
			return false;
		}
	}

	/**
	 * Active sibling route for a thread, or null when expired/absent.
	 */
	private getSiblingThreadRoute(target: ReloginReplyTarget): SiblingThreadRoute | null {
		if (!target.threadTs || target.agentSession) return null;
		const key = threadKey(target);
		const entry = this.siblingThreads.get(key);
		if (!entry) return null;
		if (entry.until > this.now()) return entry;
		this.siblingThreads.delete(key);
		return null;
	}

	/**
	 * A login code the owner wrote reached another machine of this account
	 * and was passed here. Typed into this machine's running sign-in when it
	 * belongs to one; never logged.
	 *
	 * @param text - What the owner wrote
	 * @param target - The thread it was written in
	 * @returns True when a sign-in here took it
	 */
	handleSiblingCode(text: string, target: ReloginReplyTarget): boolean {
		if (typeof text !== 'string' || isLoginKeyword(text) || this.flows.size === 0) return false;
		return this.consumeFlowReply(text, target);
	}

	/**
	 * Whether a sign-in is open here (so a reply from another machine matters).
	 *
	 * @returns True while any sign-in flow exists
	 */
	hasOpenSignIn(): boolean {
		return this.flows.size > 0;
	}

	/** Tell the owner a reply passed from another machine could not be checked. */
	noteUncheckedReply(): void {
		void this.notifier?.sendToOwner('I could not check your sign-in reply on another computer, so nothing changed there. Reply again in a moment.', null);
	}

	/**
	 * The owner asked for a login where another machine heard it: start the
	 * matching sign-in here over.
	 *
	 * @param text - The owner's words, as read from Slack
	 * @param target - Where the owner wrote them
	 * @returns True when a sign-in was started
	 */
	handleSiblingLogin(text: string, target: ReloginReplyTarget): boolean {
		// Same rule the hearing machine used to decide to pass it on.
		const request = isLoginKeyword(text) ? null : parseOwnerLoginRequest(text, { knownClaudeAccounts: this.knownClaudeAccounts() });
		if (!isLoginKeyword(text)) {
			const bare = request?.kind === 'unknown' && !request.name && !request.switchAccount;
			const named = request?.kind === 'harness' && !request.switchAccount && !request.account;
			if (!bare && !named) return false;
		}
		const harnessId = request?.kind === 'harness' ? request.harnessId : null;
		const started = new Set<HarnessId>();
		for (const flow of [...this.flows.values()]) {
			if (harnessId && flow.harnessId !== harnessId) continue;
			this.replaceAndStart(flow.harnessId, flow, {
				trigger: flow.trigger,
				switchAccount: flow.switchAccount,
				replyTarget: target ?? flow.replyTarget,
				account: flow.account,
			});
			started.add(flow.harnessId);
		}
		const candidates = harnessId ? [harnessId] : (Object.values(HARNESS_CONSTANTS.IDS) as HarnessId[]);
		for (const candidate of candidates) {
			if (started.has(candidate) || !hasBrokerLogin(candidate) || !this.isSignedOut(candidate)) continue;
			this.startOwnerLogin(candidate, { replyTarget: target, requestedBy: 'owner_dm' });
			started.add(candidate);
		}
		if (started.size > 0) this.logger.info('Sign-in started on a login reply passed on by another machine', { harnessIds: [...started] });
		return started.size > 0;
	}

	/**
	 * Handle a directed harness install forwarded from the primary machine over
	 * the Cloud relay (after Slack pointer ownership verification).
	 *
	 * @param harnessId - Harness to install on this machine
	 * @param target - Slack conversation/thread to report progress in
	 * @returns True when the install was accepted
	 */
	handleSiblingInstall(harnessId: HarnessId, target: ReloginReplyTarget): boolean {
		void this.handleOwnerInstallRequest(harnessId, target);
		return true;
	}

	/**
	 * Handle a directed login request explicitly targeting this machine from
	 * the primary machine (via thread attribution, `on <machine>`, or the
	 * interactive Slack machine picker). Runs even when this machine has no
	 * prior sign-out notice open.
	 *
	 * @param text - Owner's message read from Slack
	 * @param target - Slack conversation/thread to answer in
	 * @param explicitHarnessId - Optional harness id carried on the wire
	 * @returns True when a login request was accepted
	 */
	handleDirectedSiblingLogin(text: string, target: ReloginReplyTarget, explicitHarnessId?: HarnessId): boolean {
		const { cleanedText } = extractExplicitMachineTarget(text);
		const parsed = parseOwnerLoginRequest(cleanedText, { knownClaudeAccounts: this.knownClaudeAccounts() });
		if (explicitHarnessId) {
			void this.handleOwnerLoginRequest(
				{
					kind: 'harness',
					harnessId: explicitHarnessId,
					switchAccount: parsed?.switchAccount ?? false,
					...(parsed?.kind === 'harness' && parsed.account ? { account: parsed.account } : {}),
				},
				target,
			);
			return true;
		}
		if (parsed && parsed.kind === 'harness') {
			void this.handleOwnerLoginRequest(parsed, target);
			return true;
		}
		if (this.handleSiblingLogin(cleanedText, target)) {
			return true;
		}
		void this.handleOwnerLoginRequest(parsed ?? { kind: 'unknown', name: null, switchAccount: false }, target);
		return true;
	}

	/**
	 * The other Claude Code account a session runs on, never throwing.
	 *
	 * @param sessionName - Agent session
	 * @returns Account name, or null for the default login
	 */
	private safeAccountOf(sessionName: string): string | null {
		try {
			return this.accountOfSession(sessionName);
		} catch {
			return null;
		}
	}

	/**
	 * The owner's existing other Claude Code accounts (for "login claude work").
	 *
	 * @returns Names; empty when they cannot be read
	 */
	private knownClaudeAccounts(): string[] {
		try {
			return this.listClaudeAccounts();
		} catch {
			return [];
		}
	}

	/**
	 * Start a login the owner asked for, through the broker: forced (runs
	 * even when the harness is still logged in — the owner may be switching
	 * accounts), no silent API key, answered in `replyTarget`. A flow already
	 * running for the harness is started over with a fresh link.
	 *
	 * @param harnessId - Harness to log in
	 * @param options - Account switch, reply target, who relayed the request
	 * @returns What happened (never throws)
	 */
	startOwnerLogin(harnessId: HarnessId, options: OwnerLoginOptions): OwnerLoginResult {
		if (!hasBrokerLogin(harnessId)) {
			return { status: 'no_broker_login', harnessId, message: formatNoBrokerLoginDm(harnessId) };
		}
		const account = options.account ?? null;
		if (account && !ACCOUNT_HARNESSES.includes(harnessId)) {
			return { status: 'no_broker_login', harnessId, message: brand`Only Claude Code, Codex and Antigravity can have more than one account in Crewly. ${WHICH_HARNESS_HINT}` };
		}
		const existing = this.flows.get(flowKey(harnessId, account));
		const restarted = Boolean(existing && existing.phase === 'running');
		this.logger.info('Owner-requested login started', {
			harnessId,
			...(account ? { account } : {}),
			requestedBy: options.requestedBy,
			switchAccount: options.switchAccount === true,
			restarted,
			answersInThread: Boolean(options.replyTarget),
		});
		// The main sign-in, started on the dashboard while the harness still
		// works (the owner is switching accounts, or checking): agents in the
		// middle of a turn are not restarted on success, only stuck ones. When
		// the harness is signed out, every agent on it is waiting, so all restart.
		const dashboardMain = options.requestedBy === 'dashboard' && !account;
		this.replaceAndStart(harnessId, existing ?? null, {
			trigger: 'owner',
			switchAccount: options.switchAccount === true,
			replyTarget: options.replyTarget ?? existing?.replyTarget ?? null,
			account,
			quiet: options.quiet === true,
			...(dashboardMain ? { restartAll: this.isSignedOut(harnessId) } : {}),
		});
		const dmAvailable = this.notifier ? (this.notifier.isAvailable?.() ?? true) : false;
		return { status: restarted ? 'restarted' : 'started', harnessId, ...(account ? { account } : {}), dmAvailable };
	}

	/**
	 * What the dashboard shows of a sign-in: the live session's link and code,
	 * or how the last one ended.
	 *
	 * @param harnessId - Harness
	 * @param account - Account, or absent for the default login
	 * @returns The view (`state: 'none'` when there is nothing to show)
	 */
	ownerLoginStatus(harnessId: HarnessId, account?: string | null): OwnerLoginView {
		const key = flowKey(harnessId, account ?? null);
		const flow = this.flows.get(key);
		if (flow && flow.phase === 'running' && flow.sessionId) {
			const session = this.readSession(flow.sessionId);
			if (session) {
				return {
					state: session.state,
					url: session.url,
					userCode: session.userCode,
					needsInput: session.needsInput,
					message: session.message,
					screen: session.url ? null : session.screen || null,
				};
			}
		}
		const ended = this.outcomes.get(key);
		if (ended) return { state: ended.state, url: null, userCode: null, needsInput: false, message: ended.message, screen: null };
		return { state: 'none', url: null, userCode: null, needsInput: false, message: null, screen: null };
	}

	/**
	 * Type the code the owner pasted on the dashboard into the sign-in.
	 *
	 * @param harnessId - Harness
	 * @param account - Account, or absent for the default login
	 * @param code - What the owner pasted
	 * @returns The view after typing it
	 * @throws {OwnerLoginInputError} When no sign-in is running for that login
	 */
	submitOwnerLoginCode(harnessId: HarnessId, account: string | null | undefined, code: string): OwnerLoginView {
		const flow = this.flows.get(flowKey(harnessId, account ?? null));
		if (!flow || flow.phase !== 'running' || !flow.sessionId) {
			throw new OwnerLoginInputError('no_login', 'No sign-in is running for this login. Start it again.');
		}
		try {
			this.broker.input(flow.sessionId, unwrapReply(code));
		} catch {
			throw new OwnerLoginInputError('not_active', 'This sign-in has already finished. Start it again.');
		}
		flow.replied = true;
		flow.lastRejection = null;
		this.logger.info('Dashboard code typed into the login', { harnessId, sessionId: flow.sessionId });
		return this.ownerLoginStatus(harnessId, account);
	}

	/**
	 * Stop a sign-in the owner started (the dashboard's Cancel).
	 *
	 * @param harnessId - Harness
	 * @param account - Account, or absent for the default login
	 * @returns The view afterwards
	 */
	cancelOwnerLogin(harnessId: HarnessId, account?: string | null): OwnerLoginView {
		const key = flowKey(harnessId, account ?? null);
		const flow = this.flows.get(key);
		if (flow) {
			this.clearScreenTimer(flow);
			this.cancelOwnSession(flow);
			this.flows.delete(key);
			this.outcomes.set(key, { state: 'cancelled', message: null });
		}
		return this.ownerLoginStatus(harnessId, account);
	}

	/**
	 * Harnesses confirmed signed out on this machine (persisted).
	 *
	 * @param harnessId - Harness
	 * @returns True while the owner has not signed it in again
	 */
	isSignedOut(harnessId: HarnessId): boolean {
		return this.state.get(harnessId).signedOutSince !== undefined;
	}

	/**
	 * The signed-out harness an agent is waiting on, if any — for the
	 * owner-message watchdog, which must not wake an agent onto a dead login.
	 *
	 * @param sessionName - Agent session
	 * @returns The harness, or null when its harness is not signed out
	 */
	signedOutHarnessOf(sessionName: string): HarnessId | null {
		const harnessId = this.harnessOfSession(sessionName);
		return harnessId && this.isSignedOut(harnessId) ? harnessId : null;
	}

	/**
	 * Run a harness install requested by the owner in Slack DM (`install agy`,
	 * `install claude`, `install codex`…). Uses {@link HarnessInstallService}
	 * safely (concurrent requests for the same harness coalesce) and, if a
	 * `relogin <harness>` failed with `not_installed` in the same thread,
	 * automatically continues into the login flow on success.
	 *
	 * @param harnessId - Harness to install
	 * @param target - Conversation to report progress and outcome in
	 */
	private async handleOwnerInstallRequest(harnessId: HarnessId, target: ReloginReplyTarget | null): Promise<void> {
		if (!this.installer) {
			await this.notify(`Installing ${displayName(harnessId)} is not available from Slack right now.`, target, harnessId);
			return;
		}
		if (this.activeInstalls.has(harnessId)) {
			await this.notify(formatInstallStartedDm(harnessId, this.machineName(), true), target, harnessId);
			return;
		}
		this.activeInstalls.add(harnessId);
		this.logger.info('Owner-requested harness install started', { harnessId, answersInThread: Boolean(target) });
		try {
			const job = this.installer.startInstall(harnessId);
			await this.notify(formatInstallStartedDm(harnessId, this.machineName(), false), target, harnessId);
			const finished = await this.installer.waitForJob(job.jobId);
			if (finished.state === 'succeeded') {
				const pending = this.consumePendingInstallLogin(harnessId, target);
				const continuingLogin = Boolean(pending && hasBrokerLogin(harnessId));
				await this.notify(
					formatInstallSucceededDm(harnessId, { machine: this.machineName(), continuingLogin }),
					target,
					harnessId,
				);
				if (continuingLogin && pending) {
					this.startOwnerLogin(harnessId, {
						switchAccount: pending.switchAccount,
						replyTarget: target ?? pending.replyTarget,
						requestedBy: 'owner_dm',
						...(pending.account ? { account: pending.account } : {}),
					});
				}
				return;
			}
			const tail = this.extractInstallFailureTail(finished.log);
			this.logger.warn('Owner-requested harness install failed', { harnessId, jobId: job.jobId });
			await this.notify(formatInstallFailedDm(harnessId, tail, this.machineName()), target, harnessId);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this.logger.warn('Owner-requested harness install errored', { harnessId, error: reason });
			await this.notify(formatInstallFailedDm(harnessId, reason, this.machineName()), target, harnessId);
		} finally {
			this.activeInstalls.delete(harnessId);
		}
	}

	/**
	 * Consume a pending login that was blocked on `not_installed` when the
	 * owner replies `install <harness>` in the same thread (or DM).
	 *
	 * @param harnessId - Harness just installed
	 * @param target - Conversation where `install` was sent
	 * @returns The pending login to continue, or null
	 */
	private consumePendingInstallLogin(harnessId: HarnessId, target: ReloginReplyTarget | null): PendingInstallLogin | null {
		const pending = this.pendingInstallLogins.get(harnessId);
		if (!pending) return null;
		const sameConversation =
			!pending.replyTarget ||
			!target ||
			(pending.replyTarget.channelId === target.channelId &&
				(pending.replyTarget.threadTs ?? '') === (target.threadTs ?? ''));
		if (!sameConversation) return null;
		this.pendingInstallLogins.delete(harnessId);
		return pending;
	}

	/**
	 * Last meaningful non-empty line(s) from an install job log for failure DMs.
	 *
	 * @param log - Raw install log
	 * @returns Concise error detail, or null
	 */
	private extractInstallFailureTail(log: string): string | null {
		const lines = log
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0 && line.toLowerCase() !== 'install failed.');
		if (lines.length === 0) return null;
		return lines.slice(-2).join(' — ');
	}

	/**
	 * Act on a parsed owner login request from the DM.
	 *
	 * @param request - Parsed request
	 * @param target - Conversation to answer in
	 */
	private async handleOwnerLoginRequest(request: OwnerLoginRequest, target: ReloginReplyTarget | null): Promise<void> {
		if (request.kind === 'unknown') {
			await this.notify(formatWhichHarnessDm(request.name), target);
			return;
		}
		const result = this.startOwnerLogin(request.harnessId, {
			switchAccount: request.switchAccount,
			replyTarget: target,
			requestedBy: 'owner_dm',
			...(request.account ? { account: request.account } : {}),
		});
		if (result.status === 'no_broker_login') await this.notify(result.message, target);
	}

	/**
	 * Offer a DM to the flows: a login keyword, a login code, or a reply to
	 * an unrecognised screen.
	 *
	 * @param text - Reply text (never logged)
	 * @param target - Conversation it was written in
	 * @returns True when consumed
	 */
	private consumeFlowReply(text: string, target: ReloginReplyTarget | null): boolean {
		if (isLoginKeyword(text)) {
			const flows = [...this.flows.values()];
			for (const flow of flows) {
				this.replaceAndStart(flow.harnessId, flow, {
					trigger: flow.trigger,
					switchAccount: flow.switchAccount,
					replyTarget: target ?? flow.replyTarget,
					account: flow.account,
				});
			}
			this.logger.info('Sign-in started on the owner\'s reply', { harnessIds: flows.map((flow) => flow.harnessId) });
			return true;
		}

		const reply = unwrapReply(text);
		for (const flow of this.flows.values()) {
			if (flow.phase !== 'running' || !flow.sessionId) continue;
			// The code belongs in the conversation the link went to.
			if (flow.linkChannelId && target && target.channelId !== flow.linkChannelId) continue;
			const session = this.readSession(flow.sessionId);
			if (!session || isTerminalLoginState(session.state)) continue;

			const takesCode =
				flow.dm === 'link' &&
				(session.method === 'subscription' || session.method === 'oauth') &&
				session.state === 'awaiting_user' &&
				session.needsInput &&
				looksLikeAuthCode(reply);
			const screenText = flow.dm === 'screen' ? stripScreenReplyPrefix(reply) : null;
			const takesScreenReply =
				screenText !== null &&
				screenText.length > 0 &&
				screenText.length <= HARNESS_CONSTANTS.RELOGIN.SCREEN_REPLY_MAX_LENGTH &&
				!/[\r\n]/.test(screenText);
			if (!takesCode && !takesScreenReply) continue;

			try {
				this.broker.input(flow.sessionId, takesCode ? reply : (screenText as string));
				flow.replied = true;
				flow.lastRejection = null;
				this.logger.info('Owner reply typed into the login', { harnessId: flow.harnessId, sessionId: flow.sessionId });
			} catch (error) {
				// The session ended between the check and the input. The reply
				// looked like a code: still keep it out of the chat.
				this.logger.warn('Could not type the owner reply into the login', {
					harnessId: flow.harnessId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return true;
		}
		return false;
	}

	/**
	 * The pending re-login for a harness (shown by `GET /api/harness`).
	 *
	 * @param harnessId - Harness id
	 * @returns The pending re-login, or null when none is running
	 */
	getPending(harnessId: HarnessId): ReloginPending | null {
		const flow = this.flows.get(harnessId);
		if (!flow || flow.phase !== 'running' || !flow.sessionId) return null;
		return { harnessId, sessionId: flow.sessionId, startedAt: new Date(flow.startedAt).toISOString() };
	}

	/**
	 * Check every harness in use on this machine — the orchestrator's and every
	 * configured agent's, running or not — and report the ones that are signed
	 * out. A harness the status command calls logged in is probed for real now
	 * and then ({@link HARNESS_CONSTANTS.RELOGIN.PROBE_INTERVAL_MS}), because a
	 * stored Claude credential survives its expiry. Signed-out harnesses get
	 * their (backed-off) re-reminder here.
	 *
	 * @returns Resolves when the check is done; never rejects
	 */
	async checkHarnesses(): Promise<void> {
		if (this.statusCheckInFlight) return;
		this.statusCheckInFlight = true;
		try {
			const orc = await this.getOrcHarness().catch(() => null);
			const agents = await this.refreshAgents();
			const configured = new Map<HarnessId, number>();
			for (const agent of agents) {
				if (hasBrokerLogin(agent.harnessId)) configured.set(agent.harnessId, (configured.get(agent.harnessId) ?? 0) + 1);
			}
			const harnesses = new Set<HarnessId>(configured.keys());
			if (orc && hasBrokerLogin(orc)) harnesses.add(orc);

			for (const harnessId of harnesses) {
				const flow = this.flows.get(harnessId);
				if (flow?.phase === 'running' || this.confirming.has(harnessId)) continue;
				if (flow?.phase === 'signed_out' && flow.remind) {
					await this.maybeRemind(flow);
					continue;
				}
				await this.checkOne(harnessId, (configured.get(harnessId) ?? 0) > 0 || harnessId === orc);
			}
		} catch (error) {
			this.logger.warn('Harness status check failed', { error: error instanceof Error ? error.message : String(error) });
		} finally {
			this.statusCheckInFlight = false;
		}
	}

	/**
	 * Compatibility name of {@link checkHarnesses}.
	 *
	 * @returns Resolves when the check is done
	 */
	async checkOrcHarness(): Promise<void> {
		await this.checkHarnesses();
	}

	/**
	 * One harness of the periodic check.
	 *
	 * @param harnessId - Harness
	 * @param inUse - The orchestrator or a configured agent runs on it
	 */
	private async checkOne(harnessId: HarnessId, inUse: boolean): Promise<void> {
		const passive = await this.checkLoginState(harnessId).catch((): LoginState => 'unknown');
		if (passive === 'logged_out') {
			const running = this.resumer?.listSessions(harnessId) ?? [];
			// A machine that was never logged in is onboarding's job, not a re-login.
			if (this.state.get(harnessId).seenLoggedInAt === undefined && running.length === 0 && !inUse) return;
			this.reportExpiry({ harnessId, sessionName: null, source: 'status' });
			return;
		}
		if (passive === 'logged_in') this.markSeenLoggedIn(harnessId);
		if (!this.verifyLogin || !inUse) return;
		const last = this.probeCache.get(harnessId);
		if (last && this.now() - last.at < HARNESS_CONSTANTS.RELOGIN.PROBE_INTERVAL_MS) return;
		const probed = await this.probe(harnessId, true);
		if (probed === 'logged_out') this.reportExpiry({ harnessId, sessionName: null, source: 'status' });
	}

	/**
	 * Start the periodic check (first run shortly after boot, so a machine
	 * that comes up signed out says so without waiting a full interval).
	 *
	 * @param intervalMs - Cadence (defaults to STATUS_CHECK_INTERVAL_MS)
	 * @param firstDelayMs - Delay of the first check (default 60 s)
	 */
	start(intervalMs: number = HARNESS_CONSTANTS.RELOGIN.STATUS_CHECK_INTERVAL_MS, firstDelayMs: number = 60_000): void {
		if (this.statusTimer) return;
		this.statusTimer = setInterval(() => void this.checkHarnesses(), intervalMs);
		this.statusTimer.unref?.();
		this.firstCheckTimer = setTimeout(() => void this.checkHarnesses(), firstDelayMs);
		this.firstCheckTimer.unref?.();
	}

	/** Stop the periodic check and forget every flow's timers. */
	stop(): void {
		if (this.statusTimer) clearInterval(this.statusTimer);
		if (this.firstCheckTimer) clearTimeout(this.firstCheckTimer);
		this.statusTimer = null;
		this.firstCheckTimer = null;
		for (const flow of this.flows.values()) this.clearScreenTimer(flow);
	}

	/**
	 * Confirm a suspected expiry, then tell the owner (or use a stored key).
	 *
	 * @param harnessId - Harness
	 */
	private async confirmExpiry(harnessId: HarnessId): Promise<void> {
		try {
			const state = await this.currentState(harnessId);
			const stuck = this.confirming.get(harnessId) ?? new Set<string>();
			if (state !== 'logged_out') {
				// An agent's "401" is not proof the login expired — a bad API key
				// or text typed into the sign-in screen gives one too, and
				// `codex login` revokes a working login when it starts (2026-09-26,
				// Nova). `unknown` (probe failed) is not proof either.
				this.quietUntil.set(harnessId, this.now() + HARNESS_CONSTANTS.RELOGIN.NOT_EXPIRED_QUIET_MS);
				this.logger.warn(
					state === 'logged_in'
						? 'Re-login skipped: the harness is still signed in (the error was not an expired login)'
						: 'Re-login skipped: the harness could not be confirmed as signed out',
					{ harnessId, state, stuck: [...stuck] },
				);
				return;
			}
			this.markSignedOut(harnessId);
			// Names for the notice ("so 2 agents can't work (Crewly Orc, Ella)").
			await this.refreshAgents();
			const current = this.flows.get(harnessId);
			if (current && (current.phase === 'running' || current.remind)) {
				for (const name of stuck) current.stuck.add(name);
				return;
			}
			const flow = this.newFlow(harnessId, stuck, EXPIRY_FLOW, 'signed_out');
			flow.remind = true;
			if (current) {
				flow.replyTarget = current.replyTarget;
				flow.lastOutcome = current.lastOutcome;
			}
			this.flows.set(harnessId, flow);
			if (await this.tryStoredApiKey(flow)) return;
			if (this.flows.get(harnessId) !== flow) return;
			this.logger.warn('Harness is signed out — telling the owner', { harnessId, stuck: [...flow.stuck] });
			await this.sendSignedOutNotice(flow, 'notice');
		} catch (error) {
			this.logger.warn('Confirming a harness expiry failed', { harnessId, error: error instanceof Error ? error.message : String(error) });
		} finally {
			this.confirming.delete(harnessId);
		}
	}

	/**
	 * Login state: the status command, then the live probe when the status
	 * command cannot see an expiry (it says logged in / unknown).
	 *
	 * @param harnessId - Harness
	 * @param fresh - Ignore a cached probe result
	 * @returns The best-known state
	 */
	private async currentState(harnessId: HarnessId, fresh: boolean = false): Promise<LoginState> {
		const passive = await this.checkLoginState(harnessId).catch((): LoginState => 'unknown');
		if (passive === 'logged_out') return 'logged_out';
		const probed = await this.probe(harnessId, fresh);
		return probed === 'unknown' ? passive : probed;
	}

	/**
	 * Run (or reuse) the live probe.
	 *
	 * @param harnessId - Harness
	 * @param fresh - Ignore a cached result
	 * @returns Probe result (`unknown` when there is no probe)
	 */
	private async probe(harnessId: HarnessId, fresh: boolean): Promise<LoginState> {
		if (!this.verifyLogin) return 'unknown';
		const cached = this.probeCache.get(harnessId);
		if (!fresh && cached && this.now() - cached.at < HARNESS_CONSTANTS.RELOGIN.PROBE_CACHE_MS) return cached.state;
		const inFlight = this.probeInFlight.get(harnessId);
		if (inFlight) return inFlight;
		const verify = this.verifyLogin;
		const run = (async (): Promise<LoginState> => {
			try {
				const state = await verify(harnessId).catch((): LoginState => 'unknown');
				this.probeCache.set(harnessId, { at: this.now(), state });
				if (state === 'logged_in') this.markSeenLoggedIn(harnessId);
				this.logger.info('Harness sign-in probe', { harnessId, state });
				return state;
			} finally {
				this.probeInFlight.delete(harnessId);
			}
		})();
		this.probeInFlight.set(harnessId, run);
		return run;
	}

	/**
	 * Re-remind the owner of a signed-out harness once its backoff elapsed. If
	 * the harness is signed in again by then (the owner did it on the
	 * machine or in Setup), the flow finishes and the agents resume instead.
	 *
	 * @param flow - A signed-out flow
	 */
	private async maybeRemind(flow: ReloginFlow): Promise<void> {
		const { harnessId } = flow;
		if (!flow.remind || this.reminding.has(harnessId) || !this.noticeDue(harnessId)) return;
		this.reminding.add(harnessId);
		try {
			const state = await this.currentState(harnessId);
			if (this.flows.get(harnessId) !== flow || flow.phase !== 'signed_out') return;
			if (state === 'logged_in') {
				this.logger.info('Re-login: the harness is signed in again; resuming the waiting agents', { harnessId });
				await this.succeed(flow, true);
				return;
			}
			if (state !== 'logged_out') return;
			this.logger.info('Re-login: reminding the owner', { harnessId, lastOutcome: flow.lastOutcome });
			await this.sendSignedOutNotice(flow, flow.lastOutcome === 'timed_out' ? 'link_expired' : 'reminder');
		} finally {
			this.reminding.delete(harnessId);
		}
	}

	/**
	 * Whether the backoff allows another "signed out" DM for a harness.
	 *
	 * @param harnessId - Harness
	 * @returns True when no notice was sent yet, or the backoff elapsed
	 */
	private noticeDue(harnessId: HarnessId): boolean {
		const failed = this.undelivered.get(harnessId);
		if (failed) {
			const { UNDELIVERED_RETRY_BASE_MS, UNDELIVERED_RETRY_MAX_MS } = HARNESS_CONSTANTS.RELOGIN;
			const wait = Math.min(UNDELIVERED_RETRY_BASE_MS * 2 ** (failed.count - 1), UNDELIVERED_RETRY_MAX_MS);
			if (this.now() - failed.at < wait) return false;
		}
		const record = this.state.get(harnessId);
		if (record.lastNoticeAt === undefined) return true;
		const count = Math.max(1, record.noticeCount ?? 1);
		const { REMIND_BACKOFF_BASE_MS, REMIND_BACKOFF_MAX_MS } = HARNESS_CONSTANTS.RELOGIN;
		const gap = Math.min(REMIND_BACKOFF_BASE_MS * 2 ** (count - 1), REMIND_BACKOFF_MAX_MS);
		return this.now() - record.lastNoticeAt >= gap;
	}

	/**
	 * Send the "signed out" DM (first notice or re-reminder), within the backoff.
	 *
	 * @param flow - The flow
	 * @param kind - Which text
	 */
	private async sendSignedOutNotice(flow: ReloginFlow, kind: 'notice' | 'reminder' | 'link_expired'): Promise<void> {
		const { harnessId } = flow;
		if (!this.noticeDue(harnessId)) {
			this.logger.debug('Re-login: owner already told; next reminder after the backoff', { harnessId });
			return;
		}
		const record = this.state.get(harnessId);
		// A restart forgets the flow but not the notice: the next one is a reminder.
		// The first notice that actually reaches the owner is not a "reminder",
		// however many undelivered tries came before it.
		const wording = kind === 'notice' && record.lastNoticeAt ? 'reminder' : kind === 'reminder' && !record.lastNoticeAt ? 'notice' : kind;
		const text = formatSignedOutDm(harnessId, this.machineName(), this.agentNamesOn(flow), wording);
		const delivered = await this.dm(flow, text);
		if (!delivered) {
			this.undelivered.set(harnessId, { at: this.now(), count: (this.undelivered.get(harnessId)?.count ?? 0) + 1 });
			return;
		}
		this.undelivered.delete(harnessId);
		this.state.update(harnessId, { lastNoticeAt: this.now(), noticeCount: (record.noticeCount ?? 0) + 1 });
	}

	/**
	 * Replace a harness's flow with a new one and start its broker session.
	 *
	 * @param harnessId - Harness
	 * @param previous - The flow it replaces (its stuck agents are kept), or null
	 * @param options - Trigger, wording and reply target
	 */
	private replaceAndStart(harnessId: HarnessId, previous: ReloginFlow | null, options: FlowOptions): void {
		const key = flowKey(harnessId, options.account);
		if (previous) {
			this.clearScreenTimer(previous);
			this.cancelOwnSession(previous);
			if (this.flows.get(this.keyOf(previous)) === previous) this.flows.delete(this.keyOf(previous));
		}
		// The owner asked: a quiet period after the last login must not swallow it.
		if (!options.account) this.quietUntil.delete(harnessId);
		const flow = this.newFlow(harnessId, new Set(previous?.stuck ?? []), options, 'running');
		flow.remind = previous?.remind ?? false;
		this.outcomes.delete(key);
		this.flows.set(key, flow);
		this.startBrokerSession(flow);
	}

	/**
	 * A new flow record.
	 *
	 * @param harnessId - Harness
	 * @param stuck - Sessions known to be stuck
	 * @param options - Trigger, wording and reply target
	 * @param phase - Initial phase
	 * @returns The flow (not registered)
	 */
	private newFlow(harnessId: HarnessId, stuck: Set<string>, options: FlowOptions, phase: ReloginFlow['phase']): ReloginFlow {
		return {
			harnessId,
			account: options.account ?? null,
			phase,
			sessionId: null,
			startedAt: this.now(),
			stuck,
			dm: 'none',
			lastDmAt: null,
			replied: false,
			lastRejection: null,
			screenTimer: null,
			cancelledByUs: false,
			trigger: options.trigger,
			switchAccount: options.switchAccount,
			replyTarget: options.replyTarget,
			linkChannelId: null,
			lastOutcome: null,
			remind: false,
			restartAll: options.restartAll ?? true,
			quiet: options.quiet === true,
		};
	}

	/**
	 * Start (or adopt) the harness's broker login session for a flow.
	 *
	 * @param flow - The flow
	 */
	private startBrokerSession(flow: ReloginFlow): void {
		const method = getBrokerLoginMethod(flow.harnessId);
		if (!method) return;
		let session: LoginSession;
		try {
			session = flow.account ? this.broker.start(flow.harnessId, method.id, { account: flow.account }) : this.broker.start(flow.harnessId, method.id);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			const isNotInstalled =
				(error instanceof LoginBrokerError && error.code === 'not_installed') ||
				(typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'not_installed');
			if (isNotInstalled) {
				this.logger.warn('Re-login: harness is not installed', { harnessId: flow.harnessId, error: reason });
				flow.phase = 'signed_out';
				this.pendingInstallLogins.set(flow.harnessId, {
					harnessId: flow.harnessId,
					account: flow.account,
					switchAccount: flow.switchAccount,
					replyTarget: flow.replyTarget,
					recordedAt: this.now(),
				});
				void this.dm(flow, formatNotInstalledDm(flow.harnessId, this.machineName()));
				return;
			}
			this.logger.warn('Re-login: could not start the login', { harnessId: flow.harnessId, error: reason });
			flow.phase = 'signed_out';
			void this.dm(flow, formatFailureDm(flow.harnessId, brand`Crewly could not start the sign-in (${reason})`));
			return;
		}
		flow.sessionId = session.id;
		flow.startedAt = Date.parse(session.startedAt) || this.now();
		flow.screenTimer = setTimeout(() => void this.sendScreenIfUnrecognised(flow), HARNESS_CONSTANTS.RELOGIN.UNRECOGNISED_SCREEN_MS);
		flow.screenTimer.unref?.();
		this.logger.info('Re-login broker session started', { harnessId: flow.harnessId, sessionId: session.id, method: method.id, trigger: flow.trigger });
		// The broker may hand back a session that already shows its link.
		if (isTerminalLoginState(session.state)) this.handleFinished(session);
		else this.handleUpdate(session);
	}

	/**
	 * Use an API key Crewly holds for the harness, without asking the owner.
	 * Not repeated within SILENT_KEY_RETRY_WINDOW_MS: a key that did not
	 * help falls back to the phone login.
	 *
	 * @param flow - The flow
	 * @returns True when the key was used and the agents were resumed
	 */
	private async tryStoredApiKey(flow: ReloginFlow): Promise<boolean> {
		const { harnessId } = flow;
		const last = this.silentKeyAt.get(harnessId);
		if (last !== undefined && this.now() - last < HARNESS_CONSTANTS.RELOGIN.SILENT_KEY_RETRY_WINDOW_MS) return false;
		try {
			if (harnessId === HARNESS_CONSTANTS.IDS.CLAUDE_CODE) {
				// Agents get ANTHROPIC_API_KEY from the store when they are recreated.
				if (this.credentials.getClaudeCredentialKind() !== 'api_key') return false;
			} else if (harnessId === HARNESS_CONSTANTS.IDS.CODEX_CLI) {
				const key = this.credentials.read().codex?.openaiApiKey;
				if (!key) return false;
				await this.apiKeys.submit(harnessId, key);
			} else {
				return false;
			}
		} catch (error) {
			this.logger.warn('Re-login: the stored API key did not work, asking the owner instead', {
				harnessId,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
		this.silentKeyAt.set(harnessId, this.now());
		this.logger.info('Re-login: using the stored API key', { harnessId });
		await this.succeed(flow, false);
		return true;
	}

	/**
	 * Broker update: send the link once it is complete, report a rejected reply.
	 *
	 * @param session - Session snapshot
	 */
	private handleUpdate(session: LoginSession): void {
		const flow = this.flows.get(flowKey(session.harnessId, session.account));
		if (!flow || flow.phase !== 'running' || flow.sessionId !== session.id || isTerminalLoginState(session.state)) return;

		const linkReady = session.method === 'device' ? Boolean(session.url && session.userCode) : Boolean(session.url);
		if (flow.dm !== 'link' && linkReady) {
			flow.dm = 'link';
			this.clearScreenTimer(flow);
			void this.dm(flow, formatLinkDm(session, [], this.wordingOf(flow))).then((delivered) => {
				if (typeof delivered === 'object' && delivered) flow.linkChannelId = delivered.channelId;
				else if (delivered && flow.replyTarget) flow.linkChannelId = flow.replyTarget.channelId;
			});
			return;
		}

		if (flow.replied && session.state === 'awaiting_user' && session.message && session.message !== flow.lastRejection) {
			flow.lastRejection = session.message;
			flow.replied = false;
			void this.dm(flow, formatRejectedDm(session));
		}
	}

	/**
	 * Broker session finished.
	 *
	 * @param session - Final snapshot
	 */
	private handleFinished(session: LoginSession): void {
		const flow = this.flows.get(flowKey(session.harnessId, session.account));
		if (!flow && session.account) {
			// One of the owner's other accounts signed in from the dashboard.
			if (session.state === 'succeeded') void this.tellAccountLogin(session.account, session.harnessId);
			return;
		}
		if (!flow) {
			// Signed in from the dashboard / Setup with no flow here: the agents
			// parked on a sign-in screen still hold the dead login.
			if (session.state === 'succeeded') void this.adoptOutsideLogin(session.harnessId);
			return;
		}
		if (flow.sessionId !== session.id) {
			// The owner logged in another way (web / phone app) while a flow waited.
			if (session.state === 'succeeded') {
				this.clearScreenTimer(flow);
				this.cancelOwnSession(flow);
				void this.succeed(flow, true);
			}
			return;
		}
		if (flow.phase !== 'running' || flow.cancelledByUs) return;
		this.clearScreenTimer(flow);
		flow.lastOutcome = session.state;
		if (session.state !== 'succeeded') this.outcomes.set(this.keyOf(flow), { state: session.state, message: session.message });

		if (session.state === 'succeeded') {
			void this.confirmAndSucceed(flow);
			return;
		}
		flow.phase = 'signed_out';
		flow.sessionId = null;
		flow.dm = 'none';
		// Re-reminders are about the default login; another account's link is asked for again by name.
		flow.remind = !flow.account && (flow.remind || this.isSignedOut(flow.harnessId));
		if (session.state === 'cancelled') {
			// Cancelled on the web or by a shutdown: the owner knows; stay quiet.
			this.logger.info('Re-login cancelled', { harnessId: flow.harnessId, sessionId: session.id });
			return;
		}
		this.logger.warn('Re-login did not finish', { harnessId: flow.harnessId, sessionId: session.id, state: session.state });
		const text =
			session.state === 'timed_out'
				? flow.account
					? formatAccountLinkExpiredDm(flow.account, this.machineName(), flow.harnessId)
					: formatSignedOutDm(flow.harnessId, this.machineName(), this.agentNamesOn(flow), 'link_expired')
				: formatFailureDm(flow.harnessId, session.message);
		void this.dm(flow, text);
	}

	/**
	 * A login finished outside any flow (dashboard chip, Setup, CLI): restart
	 * only the sessions that sit at a sign-in screen and re-deliver what
	 * waited for them. Working agents of the harness are left alone.
	 *
	 * @param harnessId - Harness that was signed in
	 */
	private async adoptOutsideLogin(harnessId: HarnessId): Promise<void> {
		if (!hasBrokerLogin(harnessId)) return;
		let live: string[] = [];
		try {
			live = this.resumer?.listSessions(harnessId) ?? [];
		} catch {
			live = [];
		}
		const waiting = live.filter((name) => this.sessionNeedsLogin?.(name) === true);
		const wasSignedOut = this.isSignedOut(harnessId);
		if (waiting.length === 0 && !wasSignedOut) {
			this.markSeenLoggedIn(harnessId);
			return;
		}
		const flow = this.newFlow(harnessId, new Set(waiting), { trigger: 'expiry', switchAccount: false, replyTarget: null }, 'running');
		flow.restartAll = false;
		this.logger.info('Signed in outside Slack; resuming the agents that waited', { harnessId, waiting });
		await this.succeed(flow, wasSignedOut);
	}

	/**
	 * The broker reported success: confirm it with the probe, then finish.
	 *
	 * @param flow - The flow
	 */
	private async confirmAndSucceed(flow: ReloginFlow): Promise<void> {
		if (flow.account) {
			// The token was just captured for that account; the runtime fallback probes it.
			await this.succeedAccount(flow, flow.account);
			return;
		}
		const state = await this.probe(flow.harnessId, true);
		if (this.flows.get(this.keyOf(flow)) !== flow) return;
		if (state === 'logged_out') {
			this.logger.warn('Re-login: the sign-in finished but the harness still cannot reach its API', { harnessId: flow.harnessId });
			flow.phase = 'signed_out';
			flow.sessionId = null;
			flow.dm = 'none';
			flow.remind = true;
			this.markSignedOut(flow.harnessId);
			await this.dm(flow, formatFailureDm(flow.harnessId, 'the sign-in finished, but it still does not work'));
			return;
		}
		await this.succeed(flow, true);
	}

	/**
	 * The login is back: restart the stuck agents, re-deliver what waited,
	 * and tell the owner.
	 *
	 * @param flow - The flow
	 * @param notify - DM the owner (false for the silent API-key path)
	 */
	private async succeed(flow: ReloginFlow, notify: boolean): Promise<void> {
		const { harnessId } = flow;
		if (flow.account) {
			await this.succeedAccount(flow, flow.account);
			return;
		}
		if (this.flows.get(this.keyOf(flow)) === flow) this.flows.delete(this.keyOf(flow));
		this.outcomes.set(this.keyOf(flow), { state: 'succeeded', message: null });
		this.quietUntil.set(harnessId, this.now() + HARNESS_CONSTANTS.RELOGIN.POST_SUCCESS_QUIET_MS);
		this.probeCache.set(harnessId, { at: this.now(), state: 'logged_in' });
		this.undelivered.delete(harnessId);
		this.state.update(harnessId, { signedOutSince: undefined, lastNoticeAt: undefined, noticeCount: undefined, seenLoggedInAt: this.now() });

		const sessions = this.sessionsToRestart(flow);
		let result: { resumed: string[]; failed: string[] } = { resumed: [], failed: [] };
		if (this.resumer && sessions.length > 0) {
			try {
				result = await this.resumer.resume(sessions);
			} catch (error) {
				this.logger.warn('Re-login: resuming agents failed', { error: error instanceof Error ? error.message : String(error) });
				result = { resumed: [], failed: [...sessions] };
			}
		}
		for (const name of result.resumed) this.mutedScreens.add(name);

		let redelivered = 0;
		if (this.onLoginRestored) {
			try {
				redelivered = (await this.onLoginRestored(harnessId, result.resumed)) || 0;
			} catch (error) {
				this.logger.warn('Re-login: re-delivering waiting messages failed', { error: error instanceof Error ? error.message : String(error) });
			}
		}
		this.logger.info('Re-login finished', { harnessId, resumed: result.resumed.length, failed: result.failed.length, redelivered });
		if (this.onHarnessLogin) {
			try {
				await this.onHarnessLogin(harnessId);
			} catch (error) {
				this.logger.warn('Harness sign-in handler failed', { harnessId, error: error instanceof Error ? error.message : String(error) });
			}
		}
		if (notify) {
			const text =
				flow.trigger === 'owner'
					? formatOwnerSuccessDm(harnessId, result, redelivered)
					: formatSuccessDm(harnessId, result, redelivered, this.machineName());
			await this.dm(flow, text);
		}
	}

	/**
	 * One of the owner's other Claude Code accounts is signed in: no agent is
	 * restarted (none runs on it until the fallback moves one there); the
	 * runtime fallback is told, and the owner gets one line.
	 *
	 * @param flow - The account's flow
	 * @param account - Account name
	 */
	private async succeedAccount(flow: ReloginFlow, account: string): Promise<void> {
		if (this.flows.get(this.keyOf(flow)) === flow) this.flows.delete(this.keyOf(flow));
		this.outcomes.set(this.keyOf(flow), { state: 'succeeded', message: null });
		this.logger.info('Account signed in', { harnessId: flow.harnessId, account });
		await this.tellAccountLogin(account, flow.harnessId);
		await this.dm(flow, formatAccountSuccessDm(account, this.machineName(), flow.harnessId));
	}

	/**
	 * Tell the runtime fallback that an account was signed in.
	 *
	 * @param account - Account name
	 */
	private async tellAccountLogin(account: string, harnessId: HarnessId = HARNESS_CONSTANTS.IDS.CLAUDE_CODE as HarnessId): Promise<void> {
		if (!this.onAccountLogin) return;
		try {
			await this.onAccountLogin(account, harnessId);
		} catch (error) {
			this.logger.warn('Account sign-in handler failed', { account, error: error instanceof Error ? error.message : String(error) });
		}
	}

	/**
	 * A flow's key in the map.
	 *
	 * @param flow - The flow
	 * @returns {@link flowKey} of its harness and account
	 */
	private keyOf(flow: ReloginFlow): string {
		return flowKey(flow.harnessId, flow.account);
	}

	/**
	 * Sessions to restart after a login: the ones whose output matched plus
	 * every live session of the harness (they all hold the dead login).
	 *
	 * @param flow - The flow
	 * @returns Session names
	 */
	private sessionsToRestart(flow: ReloginFlow): string[] {
		let live: string[] = [];
		try {
			live = this.resumer?.listSessions(flow.harnessId) ?? [];
		} catch {
			live = [];
		}
		if (!flow.restartAll) return [...flow.stuck];
		return [...new Set([...flow.stuck, ...live])];
	}

	/**
	 * Names of the agents that run on a flow's harness, for the owner: every
	 * configured agent on it, else the stuck / live ones.
	 *
	 * @param flow - The flow
	 * @returns Display names
	 */
	private agentNamesOn(flow: ReloginFlow): string[] {
		const configured = this.agents.filter((agent) => agent.harnessId === flow.harnessId);
		if (configured.length > 0) return configured.map((agent) => agent.displayName || agent.sessionName);
		const byName = new Map(this.agents.map((agent) => [agent.sessionName, agent.displayName || agent.sessionName]));
		return this.sessionsToRestart(flow).map((name) => byName.get(name) ?? name);
	}

	/**
	 * Re-read the configured agents.
	 *
	 * @returns The agents (the last known list when the read fails)
	 */
	private async refreshAgents(): Promise<ConfiguredAgent[]> {
		if (!this.listAgents) return this.agents;
		try {
			this.agents = await this.listAgents();
		} catch (error) {
			this.logger.debug('Listing configured agents failed', { error: error instanceof Error ? error.message : String(error) });
		}
		return this.agents;
	}

	/**
	 * Harness an agent session runs on.
	 *
	 * @param sessionName - Agent session
	 * @returns Harness id, or null when unknown
	 */
	private harnessOfSession(sessionName: string): HarnessId | null {
		const configured = this.agents.find((agent) => agent.sessionName === sessionName);
		if (configured && isHarnessId(configured.harnessId)) return configured.harnessId;
		for (const flow of this.flows.values()) if (flow.stuck.has(sessionName)) return flow.harnessId;
		return null;
	}

	/**
	 * Record that a harness is signed out (first time only keeps the date).
	 *
	 * @param harnessId - Harness
	 */
	private markSignedOut(harnessId: HarnessId): void {
		if (this.state.get(harnessId).signedOutSince === undefined) this.state.update(harnessId, { signedOutSince: this.now() });
	}

	/**
	 * Remember that a harness was seen signed in (written at most hourly).
	 *
	 * @param harnessId - Harness
	 */
	private markSeenLoggedIn(harnessId: HarnessId): void {
		const record = this.state.get(harnessId);
		if (record.signedOutSince !== undefined) return;
		if (record.seenLoggedInAt !== undefined && this.now() - record.seenLoggedInAt < HARNESS_CONSTANTS.RELOGIN.PROBE_INTERVAL_MS) return;
		this.state.update(harnessId, { seenLoggedInAt: this.now() });
	}

	/**
	 * DM wording for a flow.
	 *
	 * @param flow - The flow
	 * @returns Account-switch flag and machine name
	 */
	private wordingOf(flow: ReloginFlow): LoginDmWording {
		return { ownerRequested: flow.trigger === 'owner', switchAccount: flow.switchAccount, machine: this.machineName(), account: flow.account };
	}

	/**
	 * Cancel the flow's live broker session, marking it as cancelled by the
	 * coordinator so no failure DM is sent for it.
	 *
	 * @param flow - The flow
	 */
	private cancelOwnSession(flow: ReloginFlow): void {
		if (flow.phase !== 'running' || !flow.sessionId) return;
		flow.cancelledByUs = true;
		try {
			this.broker.cancel(flow.sessionId);
		} catch {
			// Already gone.
		}
	}

	/**
	 * After UNRECOGNISED_SCREEN_MS without a link: send the screen as-is.
	 *
	 * @param flow - The flow
	 */
	private async sendScreenIfUnrecognised(flow: ReloginFlow): Promise<void> {
		flow.screenTimer = null;
		if (this.flows.get(this.keyOf(flow)) !== flow || flow.phase !== 'running' || flow.dm !== 'none' || !flow.sessionId) return;
		const session = this.readSession(flow.sessionId);
		if (!session || isTerminalLoginState(session.state)) return;
		flow.dm = 'screen';
		this.logger.warn('Re-login: login screen not recognised, sending it to the owner', { harnessId: flow.harnessId, sessionId: session.id });
		const delivered = await this.dm(flow, formatScreenDm(session, [], this.wordingOf(flow)));
		if (typeof delivered === 'object' && delivered) flow.linkChannelId = delivered.channelId;
	}

	/**
	 * DM the owner in the flow's conversation, and remember where it landed
	 * so later DMs (the link, the result) follow it.
	 *
	 * @param flow - The flow
	 * @param text - DM text
	 * @returns The delivery
	 */
	private async dm(flow: ReloginFlow, text: string): Promise<ReloginDelivery> {
		flow.lastDmAt = this.now();
		// Started from the dashboard: the owner is on that page, which shows it.
		if (flow.quiet) return false;
		const delivered = await this.notify(text, flow.replyTarget, flow.harnessId);
		if (typeof delivered === 'object' && delivered && !flow.replyTarget) flow.replyTarget = delivered;
		return delivered;
	}

	/**
	 * Send a message to the owner (logs when no notifier is wired; never logs the text).
	 *
	 * @param text - DM text
	 * @param target - Conversation to answer in (null = this machine's DM)
	 * @param harnessId - Harness, for logs
	 * @returns The delivery (false when not delivered)
	 */
	private async notify(text: string, target: ReloginReplyTarget | null, harnessId?: HarnessId): Promise<ReloginDelivery> {
		if (!this.notifier) {
			this.logger.warn('Re-login: no Slack DM path to the owner; finish the login from Setup', { harnessId });
			return false;
		}
		try {
			const delivered = await this.notifier.sendToOwner(text, target);
			if (!delivered) this.logger.warn('Re-login: the owner DM was not delivered', { harnessId });
			return delivered;
		} catch (error) {
			this.logger.warn('Re-login: sending the owner DM failed', {
				harnessId,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	/**
	 * Read a broker session.
	 *
	 * @param sessionId - Session id
	 * @returns The session, or null when the broker forgot it
	 */
	private readSession(sessionId: string): LoginSession | null {
		try {
			return this.broker.get(sessionId);
		} catch {
			return null;
		}
	}

	/**
	 * Clear a flow's unrecognised-screen timer.
	 *
	 * @param flow - The flow
	 */
	private clearScreenTimer(flow: ReloginFlow): void {
		if (flow.screenTimer) clearTimeout(flow.screenTimer);
		flow.screenTimer = null;
	}
}

/** Backend singleton. */
let instance: HarnessReloginService | null = null;

/**
 * The backend's re-login coordinator, bound to the backend harness service
 * (its broker, credentials, API keys and status), the live sign-in probe and
 * the persisted notice state. Registers itself as the `reloginPending`
 * source of `GET /api/harness`.
 *
 * @returns The singleton
 */
export function getHarnessReloginService(): HarnessReloginService {
	if (!instance) {
		const harness = getHarnessService();
		const service = new HarnessReloginService({
			broker: harness.broker,
			installer: harness.install,
			credentials: getHarnessCredentialsStore(),
			apiKeys: harness.apiKeys,
			checkLoginState: async (harnessId) => {
				const def = getHarnessDefinition(harnessId);
				if (!def) return 'unknown';
				const installed = await harness.status.getInstalledInfo(def);
				if (!installed.installed) return 'unknown';
				return (await harness.status.getLoginInfo(def, installed.path)).loginState;
			},
			verifyLogin: createHarnessLoginProbe(),
			getOrcHarness: () => harness.orc.get(),
			state: createDefaultReloginStateStore(),
			logger: LoggerService.getInstance().createComponentLogger('HarnessRelogin'),
		});
		harness.setReloginPendingProvider((harnessId) => service.getPending(harnessId));
		instance = service;
	}
	return instance;
}

/**
 * Replace or clear the singleton (tests).
 *
 * @param service - Service, or null
 */
export function setHarnessReloginServiceForTesting(service: HarnessReloginService | null): void {
	instance?.stop();
	instance = service;
}
