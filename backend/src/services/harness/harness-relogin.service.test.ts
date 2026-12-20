/**
 * Tests for the harness re-login coordinator (agent-free re-login from the
 * owner's phone).
 */

import { EventEmitter } from 'events';
import { HARNESS_CONSTANTS } from '../../constants.js';
import {
	HarnessReloginService,
	OwnerLoginInputError,
	describeWaitingAgents,
	formatFailureDm,
	formatInstallFailedDm,
	formatInstallStartedDm,
	formatInstallSucceededDm,
	formatLinkDm,
	formatNoBrokerLoginDm,
	formatNotInstalledDm,
	formatOwnerSuccessDm,
	formatRejectedDm,
	formatScreenDm,
	formatSignedOutDm,
	formatSuccessDm,
	formatWhichHarnessDm,
	getHarnessReloginService,
	isLoginKeyword,
	isRetryKeyword,
	looksLikeAuthCode,
	setHarnessReloginServiceForTesting,
	unwrapReply,
	type ConfiguredAgent,
	type HarnessReloginDeps,
	type ReloginAgentResumer,
	type ReloginInstaller,
	type ReloginReplyTarget,
} from './harness-relogin.service.js';
import { getHarnessService, setHarnessServiceForTesting } from './harness.service.js';
import type { HarnessId, LoginSession, LoginSessionState, LoginState } from './harness.types.js';
import { LOGIN_BROKER_EVENTS, LoginBrokerError } from './login-broker.service.js';
import { MemoryReloginStateStore } from './relogin-state.store.js';

jest.mock('../core/logger.service.js', () => ({
	LoggerService: {
		getInstance: () => ({
			createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
		}),
	},
}));

const CLAUDE_URL =
	'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code&scope=user%3Ainference&code_challenge=abc&state=xyz';
const CODEX_URL = 'https://auth.openai.com/codex/device';
/** A Claude authorization code as shown on platform.claude.com after approving. */
const AUTH_CODE = 'Kq3xZ8vN2mP7rT4wY1bC6dF9gH0jL5nQ#9f8e7d6c5b4a';
/** A long-lived token the broker captures — must never reach a DM or a log. */
const TOKEN = 'sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const MACHINE = 'iriss-air.lan';
/** The owner's DM with this machine's own orc bot, where notices land. */
const ORC_DM: ReloginReplyTarget = { channelId: 'DORCAIR', agentSession: 'crewly-orc' };
/** The thread in the orc's own-bot DM the owner asked in (incident 2026-09-26). */
const ORC_THREAD: ReloginReplyTarget = { channelId: 'D0C381XPD3L', threadTs: '1790450776.351799', agentSession: 'crewly-orc' };
/** The owner's DM with Ella's own bot. */
const ELLA_DM: ReloginReplyTarget = { channelId: 'DELLA', threadTs: '1.0', agentSession: 'ella-1' };
const HOUR = 60 * 60 * 1000;
const CJK = /[一-鿿]/;

/** Minimal broker that behaves like LoginBrokerService's public surface. */
class FakeBroker extends EventEmitter {
	sessions = new Map<string, LoginSession>();
	inputs: Array<{ id: string; text: string }> = [];
	startCalls: Array<{ harnessId: string; method: string; account?: string }> = [];
	startError: Error | null = null;
	private counter = 0;

	start(harnessId: string, method: string, options: { account?: string } = {}): LoginSession {
		this.startCalls.push({ harnessId, method, ...(options.account ? { account: options.account } : {}) });
		if (this.startError) throw this.startError;
		for (const s of this.sessions.values()) {
			if (s.harnessId === harnessId && s.account === options.account && !['succeeded', 'failed', 'timed_out', 'cancelled'].includes(s.state)) return { ...s };
		}
		const id = `s${++this.counter}`;
		const now = new Date().toISOString();
		const session: LoginSession = {
			id,
			harnessId: harnessId as HarnessId,
			...(options.account ? { account: options.account } : {}),
			method: method as LoginSession['method'],
			state: 'starting',
			url: null,
			userCode: null,
			needsInput: false,
			message: null,
			screen: '',
			startedAt: now,
			updatedAt: now,
		};
		this.sessions.set(id, session);
		return { ...session };
	}

	get(id: string): LoginSession {
		const s = this.sessions.get(id);
		if (!s) throw new LoginBrokerError('not_found', 'nope');
		return { ...s };
	}

	input(id: string, text: string): LoginSession {
		const s = this.get(id);
		if (['succeeded', 'failed', 'timed_out', 'cancelled'].includes(s.state)) throw new LoginBrokerError('not_active', 'done');
		this.inputs.push({ id, text });
		return this.patch(id, { state: 'verifying', needsInput: false, message: null });
	}

	cancel(id: string): LoginSession {
		return this.finish(id, 'cancelled', 'Login cancelled.');
	}

	/** Change a session and emit `update`. */
	patch(id: string, patch: Partial<LoginSession>): LoginSession {
		const next = { ...this.get(id), ...patch };
		this.sessions.set(id, next);
		this.emit(LOGIN_BROKER_EVENTS.UPDATE, { ...next });
		return { ...next };
	}

	/** Move a session to a terminal state and emit `update` + `finished`. */
	finish(id: string, state: LoginSessionState, message: string): LoginSession {
		const s = this.patch(id, { state, message, needsInput: false });
		this.emit(LOGIN_BROKER_EVENTS.FINISHED, { ...s });
		return s;
	}
}

/** Options of {@link setup}. */
type SetupOptions = Partial<HarnessReloginDeps> & {
	/** Live sessions per harness */
	sessionsByHarness?: Record<string, string[]>;
	/** Configured agents (running or not) */
	agents?: ConfiguredAgent[];
};

/** The Air: every agent and the orc run Claude Code. */
const AIR_AGENTS: ConfiguredAgent[] = [
	{ sessionName: 'crewly-orc', harnessId: 'claude-code', displayName: 'Crewly Orc' },
	{ sessionName: 'ella-1', harnessId: 'claude-code', displayName: 'Ella' },
	{ sessionName: 'qa-1', harnessId: 'codex-cli', displayName: 'Quinn' },
];

/** Harness of fakes around one coordinator. */
function setup(overrides: SetupOptions = {}) {
	const broker = new FakeBroker();
	const sent: Array<{ text: string; target: ReloginReplyTarget | null | undefined }> = [];
	const dms: string[] = [];
	const sessionsByHarness = overrides.sessionsByHarness ?? { 'claude-code': ['crewly-orc', 'ella-1'], 'codex-cli': ['qa-1'] };
	const resumer: ReloginAgentResumer & { resume: jest.Mock } = {
		listSessions: (harnessId) => sessionsByHarness[harnessId] ?? [],
		resume: jest.fn(async (names: readonly string[]) => ({ resumed: [...names], failed: [] })),
	};
	const credentials = { read: jest.fn(() => ({})), getClaudeCredentialKind: jest.fn(() => null) };
	const apiKeys = { submit: jest.fn(async () => undefined) };
	// The Air: the stored credential is still there (status says logged in),
	// the live probe finds it expired.
	// Codex is fine unless a test says otherwise.
	const login: { status: LoginState; probe: LoginState; codexStatus: LoginState; codexProbe: LoginState } = {
		status: 'logged_in',
		probe: 'logged_out',
		codexStatus: 'logged_in',
		codexProbe: 'logged_in',
	};
	const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
	const state = overrides.state ?? new MemoryReloginStateStore();
	const onLoginRestored = jest.fn(async (_harnessId: HarnessId, _resumed: readonly string[]) => 3);
	const verifyLogin = jest.fn(async (harnessId: HarnessId) => (harnessId === 'codex-cli' ? login.codexProbe : login.probe));
	const service = new HarnessReloginService({
		broker: broker as unknown as HarnessReloginDeps['broker'],
		credentials: credentials as unknown as HarnessReloginDeps['credentials'],
		apiKeys,
		checkLoginState: jest.fn(async (harnessId: HarnessId) => (harnessId === 'codex-cli' ? login.codexStatus : login.status)),
		verifyLogin,
		getOrcHarness: jest.fn(async () => 'claude-code'),
		listAgents: async () => overrides.agents ?? AIR_AGENTS,
		machineName: () => MACHINE,
		state,
		onLoginRestored,
		notifier: {
			sendToOwner: jest.fn(async (text: string, target?: ReloginReplyTarget | null) => {
				sent.push({ text, target });
				dms.push(text);
				return target ?? ORC_DM;
			}),
			isAvailable: () => true,
		},
		resumer,
		logger,
		...overrides,
	});
	return { service, broker, sent, dms, resumer, credentials, apiKeys, logger, state, login, onLoginRestored, verifyLogin };
}

/** Let queued promise callbacks run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 40; i++) await Promise.resolve();
}

/** Everything the coordinator logged, as one string. */
function allLogs(logger: { info: jest.Mock; warn: jest.Mock; error: jest.Mock; debug: jest.Mock }): string {
	return JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls, logger.debug.mock.calls]);
}

/**
 * Detect + confirm a Claude expiry and load the configured agents.
 *
 * @param ctx - Coordinator fakes
 */
async function signOutClaude(ctx: ReturnType<typeof setup>): Promise<void> {
	await ctx.service.checkHarnesses();
	await flush();
}

beforeEach(() => {
	jest.useFakeTimers();
});

afterEach(() => {
	jest.useRealTimers();
});

describe('pure helpers', () => {
	it('recognises the retry keywords', () => {
		expect(isRetryKeyword('relogin')).toBe(true);
		expect(isRetryKeyword('  ReLogin ')).toBe(true);
		expect(isRetryKeyword('重新登录')).toBe(true);
		expect(isRetryKeyword('please relogin')).toBe(false);
	});

	it('recognises bare login keywords in English and Chinese', () => {
		for (const t of ['login', 'Login!', 'log in', 'sign in', '`login`', 'relogin', '重新登录', '登录', '重新登陆。']) expect(isLoginKeyword(t)).toBe(true);
		for (const t of ['login to gmail', 'can you log in', 'logins', '', 'hello']) expect(isLoginKeyword(t)).toBe(false);
	});

	it('unwraps backticks and judges codes by shape', () => {
		expect(unwrapReply(` \`${AUTH_CODE}\` `)).toBe(AUTH_CODE);
		expect(looksLikeAuthCode(AUTH_CODE)).toBe(true);
		expect(looksLikeAuthCode('hello there orc, what are you doing')).toBe(false);
		expect(looksLikeAuthCode('short')).toBe(false);
		expect(looksLikeAuthCode('x'.repeat(HARNESS_CONSTANTS.RELOGIN.CODE_MAX_LENGTH + 1))).toBe(false);
	});

	it('lists waiting agents with a cap', () => {
		expect(describeWaitingAgents([])).toBe('');
		expect(describeWaitingAgents(['Ella'])).toBe('Ella');
		const many = Array.from({ length: 10 }, (_, i) => `a${i}`);
		expect(describeWaitingAgents(many)).toBe('a0, a1, a2, a3, a4, a5, a6, a7 and 2 more');
	});
});

describe('DM content (English; the harness writes it)', () => {
	const base: LoginSession = {
		id: 's1',
		harnessId: 'codex-cli',
		method: 'device',
		state: 'awaiting_user',
		url: CODEX_URL,
		userCode: 'WH2P-EO69V',
		needsInput: false,
		message: null,
		screen: '',
		startedAt: '',
		updatedAt: '',
	};

	it('signed-out notice names the runtime, the machine, how many agents, and the one-word reply', () => {
		expect(formatSignedOutDm('claude-code', MACHINE, ['Crewly Orc', 'Ella'])).toBe(
			"*Claude Code on iriss-air.lan is signed out*, so 2 agents can't work (Crewly Orc, Ella).\nReply `login` here to sign in from your phone (or `relogin claude`).",
		);
		expect(formatSignedOutDm('codex-cli', MACHINE, [], 'reminder')).toBe(
			'Reminder: Codex on iriss-air.lan is still signed out.\nReply `login` here to sign in from your phone (or `relogin codex`).',
		);
		expect(formatSignedOutDm('claude-code', MACHINE, ['Ella'], 'link_expired')).toMatch(/link for Claude Code on iriss-air.lan expired.*1 agent still waiting.*Reply `login`/);
	});

	it('Codex: link and code on their own lines', () => {
		const text = formatLinkDm(base, [], { machine: MACHINE });
		const lines = text.split('\n');
		expect(lines[0]).toBe('*Sign in to Codex on iriss-air.lan*');
		expect(lines).toContain(CODEX_URL);
		expect(lines).toContain('WH2P-EO69V');
		expect(text).toMatch(/Crewly continues by itself/);
	});

	it('Claude: carries the link and asks for the code as a reply', () => {
		const text = formatLinkDm({ ...base, harnessId: 'claude-code', method: 'subscription', userCode: null, url: CLAUDE_URL }, [], { machine: MACHINE });
		expect(text.split('\n')[0]).toBe('*Sign in to Claude Code on iriss-air.lan*');
		expect(text.split('\n')).toContain(CLAUDE_URL);
		expect(text).toMatch(/Reply here with the code the page shows/);
		const switching = formatLinkDm({ ...base, harnessId: 'claude-code', method: 'subscription', userCode: null, url: CLAUDE_URL }, [], { switchAccount: true });
		expect(switching.split('\n')[0]).toBe('*Switch the Claude Code account*');
		expect(switching).toMatch(/switch to it on that page/);
	});

	it('unrecognised screen: includes the redacted screen and says how to type into it', () => {
		const text = formatScreenDm({ ...base, url: null, userCode: null, screen: `Choose an option\n${TOKEN}\n\`\`\`` });
		expect(text).toMatch(/doesn't recognise its screen/);
		expect(text).toMatch(/Choose an option/);
		expect(text).toMatch(/`input <text>`/);
		expect(text).not.toContain(TOKEN);
		expect(text.match(/```/g)).toHaveLength(2);
	});

	it('success, failure and rejection DMs never carry a secret', () => {
		expect(formatSuccessDm('claude-code', { resumed: ['a', 'b'], failed: [] }, 3, MACHINE)).toBe(
			'Done: Claude Code on iriss-air.lan is signed in again. 2 agents resumed; 3 waiting messages re-delivered.',
		);
		expect(formatSuccessDm('codex-cli', { resumed: ['a'], failed: ['b'] })).toBe('Done: Codex is signed in again. 1 agent resumed. Could not restart: b.');
		const failure = formatFailureDm('claude-code', `Login failed ${TOKEN}`);
		expect(failure).toMatch(/^Signing in to Claude Code didn't finish: Login failed \[redacted\]\. Reply `login` to try again\.$/);
		expect(failure).not.toContain(TOKEN);
		const rejected = formatRejectedDm({ ...base, method: 'subscription', message: 'Invalid code. Please make sure the full code was copied' });
		expect(rejected).toMatch(/^That code didn't work \(Invalid code/);
		expect(formatOwnerSuccessDm('claude-code', { resumed: ['a', 'b'], failed: [] }, 1)).toBe('Done: Claude Code is signed in. 2 agents restarted on the new login; 1 waiting message re-delivered.');
		expect(formatOwnerSuccessDm('codex-cli', { resumed: [], failed: [] })).toBe('Done: Codex is signed in.');
	});

	it('no Chinese in anything the harness writes to the owner', () => {
		const texts = [
			formatSignedOutDm('claude-code', MACHINE, ['Ella']),
			formatSignedOutDm('claude-code', MACHINE, ['Ella'], 'reminder'),
			formatSignedOutDm('claude-code', MACHINE, ['Ella'], 'link_expired'),
			formatLinkDm(base),
			formatLinkDm({ ...base, method: 'subscription', url: CLAUDE_URL }, [], { switchAccount: true }),
			formatScreenDm({ ...base, screen: 'x' }),
			formatRejectedDm(base),
			formatSuccessDm('claude-code', { resumed: ['a'], failed: ['b'] }, 2),
			formatOwnerSuccessDm('claude-code', { resumed: ['a'], failed: ['b'] }, 2),
			formatFailureDm('codex-cli', 'x'),
			formatWhichHarnessDm(null),
			formatWhichHarnessDm('cursor'),
			formatNoBrokerLoginDm('antigravity-cli'),
			formatNoBrokerLoginDm('gemini-cli'),
		];
		for (const text of texts) expect(text).not.toMatch(CJK);
	});
});

describe('detection with no agent able to run (the Air, 2026-09-30)', () => {
	it('a stored-but-expired Claude login is confirmed by the live probe and the owner gets ONE notice, no link yet', async () => {
		const ctx = setup();
		expect(ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'crewly-orc', source: 'screen' })).toBe(true);
		ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'ella-1', source: 'screen' });
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.verifyLogin).toHaveBeenCalledWith('claude-code');
		expect(ctx.broker.startCalls).toHaveLength(0);
		expect(ctx.sent).toHaveLength(1);
		expect(ctx.sent[0].text).toBe(
			"*Claude Code on iriss-air.lan is signed out*, so 2 agents can't work (Crewly Orc, Ella).\nReply `login` here to sign in from your phone (or `relogin claude`).",
		);
		// Default destination: this machine's own DM (the notifier decides — orc bot first).
		expect(ctx.sent[0].target).toBeNull();
		expect(ctx.service.isSignedOut('claude-code')).toBe(true);
		expect(ctx.service.signedOutHarnessOf('ella-1')).toBe('claude-code');
		expect(ctx.service.signedOutHarnessOf('qa-1')).toBeNull();
	});

	it('zero agents running: the periodic check probes every harness in use and notices the expiry', async () => {
		const ctx = setup({ sessionsByHarness: {} });
		await signOutClaude(ctx);
		expect(ctx.sent).toHaveLength(1);
		expect(ctx.sent[0].text).toMatch(/Claude Code on iriss-air.lan is signed out/);
		// Codex (qa-1) is in use too and was probed, but it is fine.
		expect(ctx.verifyLogin).toHaveBeenCalledWith('codex-cli');
	});

	it('the probe is not run again within PROBE_INTERVAL_MS while the harness is fine', async () => {
		const ctx = setup({ sessionsByHarness: {} });
		ctx.login.probe = 'logged_in';
		await ctx.service.checkHarnesses();
		await ctx.service.checkHarnesses();
		expect(ctx.verifyLogin.mock.calls.filter(([h]) => h === 'claude-code')).toHaveLength(1);
		jest.advanceTimersByTime(HARNESS_CONSTANTS.RELOGIN.PROBE_INTERVAL_MS);
		await ctx.service.checkHarnesses();
		expect(ctx.verifyLogin.mock.calls.filter(([h]) => h === 'claude-code')).toHaveLength(2);
		expect(ctx.sent).toHaveLength(0);
	});

	it('a status that says logged_out (no credential at all) needs no probe', async () => {
		const ctx = setup({ sessionsByHarness: {}, verifyLogin: undefined });
		ctx.login.status = 'logged_out';
		await signOutClaude(ctx);
		expect(ctx.sent.map((m) => m.text).join('\n')).toMatch(/Claude Code on iriss-air.lan is signed out/);
	});

	it('does not report a harness that was never logged in and nobody uses', async () => {
		const ctx = setup({ sessionsByHarness: {}, agents: [], getOrcHarness: async () => null });
		ctx.login.status = 'logged_out';
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.sent).toHaveLength(0);
	});

	it("an agent's 401 does not alert while the probe says the login works (2026-09-26, Nova)", async () => {
		const ctx = setup();
		ctx.login.probe = 'logged_in';
		expect(ctx.service.reportExpiry({ harnessId: 'codex-cli', sessionName: 'ce-nova', source: 'output' })).toBe(true);
		await flush();
		expect(ctx.sent).toHaveLength(0);
		expect(ctx.broker.startCalls).toHaveLength(0);
		// Quiet for a while instead of re-checking every line of output.
		ctx.service.reportExpiry({ harnessId: 'codex-cli', sessionName: 'ce-nova', source: 'output' });
		await flush();
		expect(ctx.verifyLogin).toHaveBeenCalledTimes(1);
	});

	it('an unknown probe (network down) with a stored credential is not proof: no alert', async () => {
		const ctx = setup();
		ctx.login.probe = 'unknown';
		ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'ella-1', source: 'output' });
		await flush();
		expect(ctx.sent).toHaveLength(0);
	});

	it('returns false for a harness Crewly cannot log in', () => {
		const ctx = setup();
		expect(ctx.service.reportExpiry({ harnessId: 'gemini-cli', sessionName: 'g', source: 'output' })).toBe(false);
	});
});

describe('backoff', () => {
	it('one notice, then re-reminders at 3 h, 6 h, 12 h … (re-verified each time)', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		expect(ctx.sent).toHaveLength(1);

		// Reports and periodic checks within the backoff: silent.
		for (let i = 0; i < 5; i++) {
			jest.advanceTimersByTime(30 * 60 * 1000);
			ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'ella-1', source: 'screen' });
			await ctx.service.checkHarnesses();
			await flush();
		}
		expect(ctx.sent).toHaveLength(1);

		jest.advanceTimersByTime(30 * 60 * 1000); // 3 h after the notice
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.sent).toHaveLength(2);
		expect(ctx.sent[1].text).toMatch(/^Reminder: Claude Code on iriss-air.lan is still signed out/);

		jest.advanceTimersByTime(3 * HOUR);
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.sent).toHaveLength(2);
		jest.advanceTimersByTime(3 * HOUR); // 6 h after the reminder
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.sent).toHaveLength(3);
		expect(ctx.state.get('claude-code').noticeCount).toBe(3);
	});

	it('a notice that cannot be delivered (no Slack) is retried at 10, 20, 40, 60 min, not on every pass', async () => {
		const tries: string[] = [];
		let reachable = false;
		const ctx = setup({
			notifier: {
				sendToOwner: async (text: string) => {
					tries.push(text);
					return reachable ? ORC_DM : false;
				},
				isAvailable: () => true,
			},
		});
		await signOutClaude(ctx);
		expect(tries).toHaveLength(1);
		const probesAfterFirst = ctx.verifyLogin.mock.calls.length;

		// Passes every 30 s for 9 minutes: no new try, and no new sign-in probe.
		for (let i = 0; i < 18; i++) {
			jest.advanceTimersByTime(30 * 1000);
			await ctx.service.checkHarnesses();
			await flush();
		}
		expect(tries).toHaveLength(1);
		expect(ctx.verifyLogin.mock.calls.length).toBe(probesAfterFirst);

		const passFor = async (minutes: number): Promise<void> => {
			for (let i = 0; i < minutes; i++) {
				jest.advanceTimersByTime(60 * 1000);
				await ctx.service.checkHarnesses();
				await flush();
			}
		};
		await passFor(1); // 10 min after the first try
		expect(tries).toHaveLength(2);
		await passFor(19);
		expect(tries).toHaveLength(2);
		await passFor(1); // 20 min after the second
		expect(tries).toHaveLength(3);
		await passFor(40);
		expect(tries).toHaveLength(4);
		await passFor(59);
		expect(tries).toHaveLength(4);
		await passFor(1); // capped at 60 min
		expect(tries).toHaveLength(5);
		expect(ctx.state.get('claude-code').noticeCount).toBeUndefined();

		// Slack is connected: the next try lands, and from there the normal 3 h backoff applies.
		reachable = true;
		await passFor(60);
		expect(tries).toHaveLength(6);
		expect(tries[5]).not.toMatch(/^Reminder/);
		expect(ctx.state.get('claude-code').noticeCount).toBe(1);
		await passFor(120);
		expect(tries).toHaveLength(6);
	});

	it('survives a backend restart: no second notice inside the backoff, a reminder after it', async () => {
		const state = new MemoryReloginStateStore();
		const first = setup({ state });
		await signOutClaude(first);
		expect(first.sent).toHaveLength(1);
		first.service.stop();

		const second = setup({ state });
		await signOutClaude(second);
		expect(second.sent).toHaveLength(0);
		jest.advanceTimersByTime(3 * HOUR);
		await second.service.checkHarnesses();
		await flush();
		expect(second.sent).toHaveLength(1);
		expect(second.sent[0].text).toMatch(/^Reminder:/);
	});

	it('a reminder finds the harness signed in again (done on the machine) and resumes the waiting agents instead', async () => {
		const ctx = setup();
		ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'ella-1', source: 'screen' });
		await flush();
		ctx.login.probe = 'logged_in';
		jest.advanceTimersByTime(3 * HOUR);
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.broker.startCalls).toHaveLength(0);
		expect(ctx.resumer.resume).toHaveBeenCalledWith(['ella-1', 'crewly-orc']);
		expect(ctx.sent[ctx.sent.length - 1].text).toMatch(/^Done: Claude Code on iriss-air.lan is signed in again\. 2 agents resumed; 3 waiting messages re-delivered\.$/);
		expect(ctx.service.isSignedOut('claude-code')).toBe(false);
	});
});

describe('owner replies `login` → link → code → agents back (Claude)', () => {
	it('starts the broker with no agent involved, relays the link to the DM the owner wrote in, types the code, confirms, resumes and re-delivers', async () => {
		const ctx = setup({ sessionsByHarness: { 'claude-code': [] } });
		await signOutClaude(ctx);
		ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'ella-1', source: 'screen' });

		expect(ctx.service.handleOwnerReply('login', ORC_DM)).toBe(true);
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'claude-code', method: 'subscription' }]);
		expect(ctx.service.getPending('claude-code')).toEqual({ harnessId: 'claude-code', sessionId: 's1', startedAt: expect.any(String) });

		ctx.broker.patch('s1', { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		const link = ctx.sent[ctx.sent.length - 1];
		expect(link.target).toEqual(ORC_DM);
		expect(link.text.split('\n')[0]).toBe('*Sign in to Claude Code on iriss-air.lan*');
		expect(link.text.split('\n')).toContain(CLAUDE_URL);

		// A code-shaped message in another DM is not the code.
		expect(ctx.service.handleOwnerReply(AUTH_CODE, ELLA_DM, 'agent')).toBe(false);
		expect(ctx.broker.inputs).toHaveLength(0);
		// The code, in the DM the link went to.
		expect(ctx.service.handleOwnerReply(`\`${AUTH_CODE}\``, ORC_DM)).toBe(true);
		expect(ctx.broker.inputs).toEqual([{ id: 's1', text: AUTH_CODE }]);

		ctx.login.probe = 'logged_in';
		ctx.broker.finish('s1', 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.verifyLogin).toHaveBeenLastCalledWith('claude-code');
		expect(ctx.resumer.resume).toHaveBeenCalledWith(['ella-1']);
		expect(ctx.onLoginRestored).toHaveBeenCalledWith('claude-code', ['ella-1']);
		expect(ctx.sent[ctx.sent.length - 1]).toEqual({
			text: 'Done: Claude Code on iriss-air.lan is signed in again. 1 agent resumed; 3 waiting messages re-delivered.',
			target: ORC_DM,
		});
		expect(ctx.service.isSignedOut('claude-code')).toBe(false);
		expect(ctx.service.getPending('claude-code')).toBeNull();
		// The code never reaches a log.
		expect(allLogs(ctx.logger)).not.toContain(AUTH_CODE);
	});

	it('accepts the Chinese aliases as the reply', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		expect(ctx.service.handleOwnerReply('重新登录', ORC_DM)).toBe(true);
		expect(ctx.broker.startCalls).toHaveLength(1);
	});

	it('`login` in an agent\'s own DM (the watchdog note) signs in that agent\'s harness', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		expect(ctx.service.handleOwnerReply('login', ELLA_DM, 'agent')).toBe(true);
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'claude-code', method: 'subscription' }]);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		expect(ctx.sent[ctx.sent.length - 1].target).toEqual(ELLA_DM);
	});

	it('in an agent\'s DM only login replies are taken; everything else is that agent\'s mail', async () => {
		const ctx = setup();
		expect(ctx.service.handleOwnerReply('login', ELLA_DM, 'agent')).toBe(false);
		expect(ctx.service.handleOwnerReply('hello Ella', ELLA_DM, 'agent')).toBe(false);
		expect(ctx.service.handleOwnerReply('登录 cursor', ELLA_DM, 'agent')).toBe(false);
		expect(ctx.service.handleOwnerReply('relogin codex', ELLA_DM, 'agent')).toBe(true);
	});

	it('`login` in an agent DM also works when only the monitor flagged the agent (not yet confirmed)', async () => {
		const ctx = setup({ sessionNeedsLogin: (s) => s === 'ella-1' });
		await ctx.service.checkHarnesses().catch(() => undefined);
		ctx.login.probe = 'unknown';
		await flush();
		expect(ctx.service.handleOwnerReply('login', ELLA_DM, 'agent')).toBe(true);
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'claude-code', method: 'subscription' }]);
	});

	it('a wrong code is reported once; the next code is taken', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		const before = ctx.sent.length;
		ctx.service.handleOwnerReply(AUTH_CODE, ORC_DM);
		ctx.broker.patch('s1', { state: 'awaiting_user', needsInput: true, message: 'Invalid code. Please make sure the full code was copied' });
		ctx.broker.patch('s1', { state: 'awaiting_user', needsInput: true, message: 'Invalid code. Please make sure the full code was copied' });
		await flush();
		expect(ctx.sent).toHaveLength(before + 1);
		expect(ctx.sent[before].text).toMatch(/^That code didn't work \(Invalid code/);
		expect(ctx.service.handleOwnerReply(`${AUTH_CODE}X`, ORC_DM)).toBe(true);
		expect(ctx.broker.inputs).toHaveLength(2);
	});

	it('an expired link puts the flow back to "signed out"; `login` gets a fresh link', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		ctx.broker.finish('s1', 'timed_out', 'The login was not completed in time.');
		await flush();
		expect(ctx.sent[ctx.sent.length - 1].text).toMatch(/^The sign-in link for Claude Code on iriss-air.lan expired before it was used.*Reply `login`/);
		expect(ctx.service.getPending('claude-code')).toBeNull();
		// A late code for the dead session is not typed anywhere — it goes on as chat.
		expect(ctx.service.handleOwnerReply(AUTH_CODE, ORC_DM)).toBe(false);
		expect(ctx.service.handleOwnerReply('login', ORC_DM)).toBe(true);
		expect(ctx.broker.startCalls).toHaveLength(2);
	});

	it('a failed sign-in DMs the reason once (redacted) with the retry hint', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.broker.finish('s1', 'failed', `OAuth error ${TOKEN}`);
		await flush();
		const last = ctx.sent[ctx.sent.length - 1].text;
		expect(last).toBe("Signing in to Claude Code didn't finish: OAuth error [redacted]. Reply `login` to try again.");
	});

	it('the sign-in finished but the probe still fails: says so, stays signed out', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.broker.finish('s1', 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.resumer.resume).not.toHaveBeenCalled();
		expect(ctx.sent[ctx.sent.length - 1].text).toMatch(/didn't finish: the sign-in finished, but it still does not work/);
		expect(ctx.service.isSignedOut('claude-code')).toBe(true);
	});

	it('`login` during a running sign-in cancels it quietly and sends a fresh link', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		const before = ctx.sent.length;
		ctx.service.handleOwnerReply('relogin', ORC_DM);
		await flush();
		expect(ctx.broker.sessions.get('s1')?.state).toBe('cancelled');
		expect(ctx.broker.startCalls).toHaveLength(2);
		expect(ctx.sent).toHaveLength(before); // no failure DM for the cancelled one
	});

	it('DMs a failure when the login cannot even start, and hints install when not_installed', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		ctx.broker.startError = new LoginBrokerError('spawn_failed', 'posix_spawnp failed');
		ctx.service.handleOwnerReply('login', ORC_DM);
		await flush();
		expect(ctx.sent[ctx.sent.length - 1].text).toMatch(/Crewly could not start the sign-in \(posix_spawnp failed\)/);

		ctx.broker.startError = new LoginBrokerError('not_installed', 'claude is not installed');
		ctx.service.handleOwnerReply('login', ORC_DM);
		await flush();
		expect(ctx.sent[ctx.sent.length - 1].text).toBe(formatNotInstalledDm('claude-code', MACHINE));
	});

	it('an unrecognised screen: DMs the screen after a while and types an `input …` reply into it', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.broker.patch('s1', { state: 'awaiting_user', screen: 'Select: 1) A 2) B' });
		jest.advanceTimersByTime(HARNESS_CONSTANTS.RELOGIN.UNRECOGNISED_SCREEN_MS + 1);
		await flush();
		expect(ctx.sent[ctx.sent.length - 1].text).toMatch(/Select: 1\) A 2\) B/);
		expect(ctx.service.handleOwnerReply('hello orc', ORC_DM)).toBe(false);
		expect(ctx.service.handleOwnerReply('input 1', ORC_DM)).toBe(true);
		expect(ctx.broker.inputs).toEqual([{ id: 's1', text: '1' }]);
	});

	it('passes normal messages through while a code is awaited', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		expect(ctx.service.handleOwnerReply('what is the weather like', ORC_DM)).toBe(false);
	});
});

describe('Codex variant', () => {
	const CODEX_ONLY: ConfiguredAgent[] = [
		{ sessionName: 'crewly-orc', harnessId: 'codex-cli', displayName: 'Crewly Orc' },
		{ sessionName: 'nova-1', harnessId: 'codex-cli', displayName: 'Nova' },
	];

	it('signed out → notice; `login` → device link + code; success needs no code reply; agents resume', async () => {
		const ctx = setup({ agents: CODEX_ONLY, getOrcHarness: async () => 'codex-cli', sessionsByHarness: { 'codex-cli': ['nova-1'] } });
		ctx.login.codexStatus = 'logged_out';
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.sent[0].text).toMatch(/^\*Codex on iriss-air.lan is signed out\*, so 2 agents can't work \(Crewly Orc, Nova\)/);
		// `codex login` revokes credentials when it starts: never started without the owner.
		expect(ctx.broker.startCalls).toHaveLength(0);

		ctx.service.handleOwnerReply('login', ORC_DM);
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'codex-cli', method: 'device' }]);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CODEX_URL });
		await flush();
		expect(ctx.sent).toHaveLength(1); // waits for the code too
		ctx.broker.patch('s1', { userCode: 'WH2P-EO69V' });
		await flush();
		expect(ctx.sent[1].text.split('\n')).toEqual(expect.arrayContaining([CODEX_URL, 'WH2P-EO69V']));
		// A code-shaped reply is never typed into a device login.
		expect(ctx.service.handleOwnerReply(AUTH_CODE, ORC_DM)).toBe(false);

		ctx.login.codexStatus = 'logged_in';
		ctx.broker.finish('s1', 'succeeded', 'Successfully logged in');
		await flush();
		expect(ctx.resumer.resume).toHaveBeenCalledWith(['nova-1']);
		expect(ctx.onLoginRestored).toHaveBeenCalledWith('codex-cli', ['nova-1']);
		expect(ctx.sent[2].text).toBe('Done: Codex on iriss-air.lan is signed in again. 1 agent resumed; 3 waiting messages re-delivered.');
	});

	it('an expired device code becomes a reminder to reply `login` (no new code while nobody is there)', async () => {
		const ctx = setup({ agents: CODEX_ONLY, getOrcHarness: async () => 'codex-cli' });
		ctx.login.codexStatus = 'logged_out';
		await ctx.service.checkHarnesses();
		await flush();
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CODEX_URL, userCode: 'WH2P-EO69V' });
		ctx.broker.finish('s1', 'timed_out', 'Device code expired.');
		await flush();
		expect(ctx.sent[ctx.sent.length - 1].text).toMatch(/^The sign-in link for Codex/);
		jest.advanceTimersByTime(4 * HOUR);
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.broker.startCalls).toHaveLength(1);
	});
});

describe('stored API keys', () => {
	it('Claude: a stored Anthropic key resumes the agents silently', async () => {
		const ctx = setup();
		ctx.credentials.getClaudeCredentialKind.mockReturnValue('api_key' as never);
		ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'ella-1', source: 'output' });
		await flush();
		expect(ctx.broker.startCalls).toHaveLength(0);
		expect(ctx.resumer.resume).toHaveBeenCalledWith(['ella-1', 'crewly-orc']);
		expect(ctx.sent).toHaveLength(0);
	});

	it('Codex: a stored OpenAI key is re-applied, then the agents resume', async () => {
		const ctx = setup();
		ctx.credentials.read.mockReturnValue({ codex: { openaiApiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz' } } as never);
		ctx.login.codexProbe = 'logged_out';
		ctx.service.reportExpiry({ harnessId: 'codex-cli', sessionName: 'qa-1', source: 'output' });
		await flush();
		expect(ctx.apiKeys.submit).toHaveBeenCalledWith('codex-cli', 'sk-proj-abcdefghijklmnopqrstuvwxyz');
		expect(ctx.resumer.resume).toHaveBeenCalledWith(['qa-1']);
	});

	it('a rejected key falls back to telling the owner', async () => {
		const ctx = setup();
		ctx.credentials.read.mockReturnValue({ codex: { openaiApiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz' } } as never);
		ctx.apiKeys.submit.mockRejectedValueOnce(new Error('invalid key'));
		ctx.login.codexProbe = 'logged_out';
		ctx.service.reportExpiry({ harnessId: 'codex-cli', sessionName: 'qa-1', source: 'output' });
		await flush();
		expect(ctx.sent[0].text).toMatch(/Codex on iriss-air.lan is signed out/);
	});

	it('a key that did not help (expired again soon after) falls back to telling the owner', async () => {
		const ctx = setup();
		ctx.credentials.getClaudeCredentialKind.mockReturnValue('api_key' as never);
		ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'ella-1', source: 'output' });
		await flush();
		jest.advanceTimersByTime(HARNESS_CONSTANTS.RELOGIN.POST_SUCCESS_QUIET_MS + 1);
		ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'ella-1', source: 'output' });
		await flush();
		expect(ctx.sent).toHaveLength(1);
	});
});

describe('after a login', () => {
	it('ignores reports right after it (resumed transcripts repeat the old error)', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.login.probe = 'logged_in';
		ctx.broker.finish('s1', 'succeeded', 'Logged in.');
		await flush();
		const before = ctx.sent.length;
		ctx.login.probe = 'logged_out';
		ctx.service.reportExpiry({ harnessId: 'claude-code', sessionName: 'ella-1', source: 'screen' });
		await flush();
		expect(ctx.sent).toHaveLength(before);
	});

	it('a dashboard sign-in while signed out completes the flow (resume, re-deliver, DM)', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		// The dashboard chip starts its own broker session and the owner pastes the code there.
		const web = ctx.broker.start('claude-code', 'subscription');
		ctx.login.probe = 'logged_in';
		ctx.broker.finish(web.id, 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.resumer.resume).toHaveBeenCalled();
		expect(ctx.onLoginRestored).toHaveBeenCalled();
		expect(ctx.sent[ctx.sent.length - 1].text).toMatch(/^Done: Claude Code on iriss-air.lan is signed in again/);
	});

	it('a dashboard sign-in with no flow restarts only the agents parked at a sign-in screen', async () => {
		const ctx = setup({ sessionNeedsLogin: (s) => s === 'ella-1' });
		const web = ctx.broker.start('claude-code', 'subscription');
		ctx.broker.finish(web.id, 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.resumer.resume).toHaveBeenCalledWith(['ella-1']);
		expect(ctx.onLoginRestored).toHaveBeenCalledWith('claude-code', ['ella-1']);
		expect(ctx.sent).toHaveLength(0); // the owner did it on the dashboard and sees it there
	});

	it('reports agents that could not be restarted', async () => {
		const ctx = setup();
		ctx.resumer.resume.mockResolvedValueOnce({ resumed: ['crewly-orc'], failed: ['ella-1'] });
		await signOutClaude(ctx);
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.login.probe = 'logged_in';
		ctx.broker.finish('s1', 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.sent[ctx.sent.length - 1].text).toMatch(/1 agent resumed; 3 waiting messages re-delivered\. Could not restart: ella-1\.$/);
	});
});

describe('owner-requested login (relogin <harness>)', () => {
	it('「重新登录 claude」 starts a forced login even while signed in, answers in the thread, routes the code, reports success once', async () => {
		const ctx = setup();
		ctx.login.probe = 'logged_in';
		expect(ctx.service.handleOwnerReply('重新登录 claude', ORC_THREAD)).toBe(true);
		await flush();
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'claude-code', method: 'subscription' }]);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		expect(ctx.sent).toHaveLength(1);
		expect(ctx.sent[0].target).toEqual(ORC_THREAD);
		expect(ctx.sent[0].text.split('\n')[0]).toBe('*Sign in to Claude Code on iriss-air.lan*');
		expect(ctx.service.handleOwnerReply(AUTH_CODE, ORC_THREAD)).toBe(true);
		expect(ctx.broker.inputs).toEqual([{ id: 's1', text: AUTH_CODE }]);
		ctx.broker.finish('s1', 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.resumer.resume).toHaveBeenCalledWith(['crewly-orc', 'ella-1']);
		expect(ctx.sent[1]).toEqual({
			text: 'Done: Claude Code is signed in. 2 agents restarted on the new login; 3 waiting messages re-delivered.',
			target: ORC_THREAD,
		});
	});

	it('「换个账号登录 claude」 uses the account-switch wording', async () => {
		const ctx = setup();
		ctx.service.handleOwnerReply('换个账号登录 claude', ORC_THREAD);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		expect(ctx.sent[0].text).toMatch(/^\*Switch the Claude Code account on iriss-air.lan\*/);
	});

	it('skips the silent API key: the owner asked for a link', async () => {
		const ctx = setup();
		ctx.credentials.getClaudeCredentialKind.mockReturnValue('api_key' as never);
		ctx.credentials.read.mockReturnValue({ codex: { openaiApiKey: 'sk-test' } });
		ctx.service.handleOwnerReply('relogin codex', ORC_THREAD);
		ctx.service.handleOwnerReply('relogin claude', ORC_THREAD);
		await flush();
		expect(ctx.apiKeys.submit).not.toHaveBeenCalled();
		expect(ctx.broker.startCalls.map((c) => c.harnessId)).toEqual(['codex-cli', 'claude-code']);
	});

	it('restarts a running flow with a fresh link, keeping the stuck agents', async () => {
		const ctx = setup({ agents: [], sessionsByHarness: {} });
		ctx.login.codexStatus = 'logged_out';
		ctx.service.reportExpiry({ harnessId: 'codex-cli', sessionName: 'qa-1', source: 'output' });
		await flush();
		ctx.service.handleOwnerReply('login', ORC_DM);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CODEX_URL, userCode: 'WH2P-EO69V' });
		await flush();
		const result = ctx.service.startOwnerLogin('codex-cli', { replyTarget: ORC_THREAD, requestedBy: 'orchestrator' });
		expect(result).toEqual({ status: 'restarted', harnessId: 'codex-cli', dmAvailable: true });
		expect(ctx.broker.sessions.get('s1')?.state).toBe('cancelled');
		ctx.broker.patch('s2', { state: 'awaiting_user', url: CODEX_URL, userCode: 'AB12-CD34' });
		await flush();
		expect(ctx.sent[ctx.sent.length - 1].target).toEqual(ORC_THREAD);
		ctx.login.codexStatus = 'logged_in';
		ctx.broker.finish('s2', 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.resumer.resume).toHaveBeenCalledWith(['qa-1']);
	});

	it('asks which harness for an unknown one, and explains harnesses without a link login', async () => {
		const ctx = setup();
		expect(ctx.service.handleOwnerReply('登录 cursor', ORC_THREAD)).toBe(true);
		expect(ctx.service.handleOwnerReply('relogin gemini', ORC_THREAD)).toBe(true);
		expect(ctx.service.handleOwnerReply('login', ORC_THREAD)).toBe(true); // no flow: which one?
		await flush();
		expect(ctx.broker.startCalls).toHaveLength(0);
		expect(ctx.sent.map((m) => m.target)).toEqual([ORC_THREAD, ORC_THREAD, ORC_THREAD]);
		expect(ctx.sent[0].text).toMatch(/doesn't run "cursor"/);
		expect(ctx.sent[1].text).toMatch(/enterprise-only/);
		expect(ctx.sent[2].text).toMatch(/^Which one should I sign in\?/);
		expect(ctx.service.startOwnerLogin('gemini-cli', { requestedBy: 'orchestrator' })).toEqual({
			status: 'no_broker_login',
			harnessId: 'gemini-cli',
			message: formatNoBrokerLoginDm('gemini-cli'),
		});
	});

	it('starts Google OAuth broker login for antigravity and relays the pasted auth code', async () => {
		const ctx = setup();
		expect(ctx.service.handleOwnerReply('登录 agy', ORC_THREAD)).toBe(true);
		await flush();
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'antigravity-cli', method: 'oauth' }]);
		const sessionId = [...ctx.broker.sessions.keys()][0];
		ctx.broker.patch(sessionId, {
			state: 'awaiting_user',
			url: 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=abc',
			needsInput: true,
		});
		await flush();
		expect(ctx.sent[ctx.sent.length - 1].text).toContain('https://accounts.google.com/o/oauth2/auth?client_id=test&state=abc');
		expect(ctx.service.handleOwnerReply('4/0AQSTgQ-auth-code-123456', ORC_THREAD)).toBe(true);
		expect(ctx.broker.inputs).toEqual([{ id: sessionId, text: '4/0AQSTgQ-auth-code-123456' }]);
	});

	describe('a `login` written in the DM every machine shares', () => {
		/** The shared master-bot DM: no agent's own bot, so no agentSession. */
		const SHARED_THREAD: ReloginReplyTarget = { channelId: 'DMASTER', threadTs: '1790450776.351799' };

		/**
		 * A sibling relay whose other machines answer `took`.
		 *
		 * @param took - Whether another machine takes the request
		 * @returns The relay
		 */
		function siblings(took: boolean) {
			return { hasSiblings: () => true, ask: jest.fn(async () => took), passCode: jest.fn(async () => 1) };
		}

		it('is passed to the machine that is signed out instead of asking "which one"', async () => {
			const ctx = setup();
			const relay = siblings(true);
			ctx.service.setSiblings(relay);

			expect(ctx.service.handleOwnerReply('login', SHARED_THREAD)).toBe(true);
			await flush();

			expect(relay.ask).toHaveBeenCalledWith(null, SHARED_THREAD);
			expect(ctx.sent).toHaveLength(0);
			expect(ctx.broker.startCalls).toHaveLength(0);
		});

		it('still asks "which one" when no other machine is signed out', async () => {
			const ctx = setup();
			ctx.service.setSiblings(siblings(false));

			ctx.service.handleOwnerReply('login', SHARED_THREAD);
			await flush();

			expect(ctx.sent).toHaveLength(1);
			expect(ctx.sent[0].text).toMatch(/^Which one should I sign in\?/);
		});

		it('offers a named harness that is fine here to the others first, and signs in here when none takes it', async () => {
			const taken = setup();
			const relay = siblings(true);
			taken.service.setSiblings(relay);
			taken.service.handleOwnerReply('relogin codex', SHARED_THREAD);
			await flush();
			expect(relay.ask).toHaveBeenCalledWith('codex-cli', SHARED_THREAD);
			expect(taken.broker.startCalls).toHaveLength(0);

			const local = setup();
			local.service.setSiblings(siblings(false));
			local.service.handleOwnerReply('relogin codex', SHARED_THREAD);
			await flush();
			expect(local.broker.startCalls).toHaveLength(1);
		});

		it('does not ask the others from a machine\'s own orc DM, for an account switch, or with no relay', async () => {
			const ctx = setup();
			const relay = siblings(true);
			ctx.service.setSiblings(relay);
			ctx.service.handleOwnerReply('login', ORC_THREAD);
			ctx.service.handleOwnerReply('switch claude account', SHARED_THREAD);
			await flush();
			expect(relay.ask).not.toHaveBeenCalled();

			const alone = setup();
			alone.service.handleOwnerReply('login', SHARED_THREAD);
			await flush();
			expect(alone.sent[0].text).toMatch(/^Which one should I sign in\?/);
		});

		it('passes a login code written in that thread to the machine that took the request, and nothing else', async () => {
			const ctx = setup();
			const relay = siblings(true);
			ctx.service.setSiblings(relay);
			const code = 'ab12cd34ef56gh78ij90kl12mn34op56#st4te';

			// Before any machine took a request from the thread, a code is not ours to pass on.
			ctx.service.handleOwnerReply(code, SHARED_THREAD);
			expect(relay.passCode).not.toHaveBeenCalled();

			ctx.service.handleOwnerReply('login', SHARED_THREAD);
			await flush();
			expect(ctx.service.handleOwnerReply(code, SHARED_THREAD)).toBe(true);
			expect(relay.passCode).toHaveBeenCalledWith(code, SHARED_THREAD);

			expect(ctx.service.handleOwnerReply('thanks, that worked', SHARED_THREAD)).toBe(false);
			expect(ctx.service.handleOwnerReply(code, { channelId: 'DMASTER', threadTs: '9.9' })).toBe(false);
			expect(relay.passCode).toHaveBeenCalledTimes(1);
			expect(allLogs(ctx.logger)).not.toContain(code);
		});

		it('also tells the others when this machine had a sign-in of its own waiting', async () => {
			const ctx = setup({ agents: [], sessionsByHarness: {} });
			const relay = siblings(false);
			ctx.service.setSiblings(relay);
			ctx.login.codexStatus = 'logged_out';
			ctx.service.reportExpiry({ harnessId: 'codex-cli', sessionName: 'qa-1', source: 'output' });
			await flush();

			expect(ctx.service.handleOwnerReply('login', SHARED_THREAD)).toBe(true);
			await flush();

			expect(relay.ask).toHaveBeenCalledWith(null, SHARED_THREAD);
			expect(ctx.broker.startCalls.length).toBeGreaterThan(0);
		});
	});

	describe('handleSiblingLogin (a `login` passed on by another machine)', () => {
		const SHARED_THREAD: ReloginReplyTarget = { channelId: 'DMASTER', threadTs: '1790450776.351799' };

		it('takes a passed-on code only into a running sign-in, never a keyword', () => {
			const ctx = setup();
			expect(ctx.service.handleSiblingCode('ab12cd34ef56gh78ij90kl12mn34op56#st4te', SHARED_THREAD)).toBe(false);
			expect(ctx.service.handleSiblingCode('login', SHARED_THREAD)).toBe(false);
		});

		it('does nothing on a machine with nothing signed out', () => {
			const ctx = setup();
			expect(ctx.service.handleSiblingLogin('login', SHARED_THREAD)).toBe(false);
			expect(ctx.service.handleSiblingLogin('login codex', SHARED_THREAD)).toBe(false);
			expect(ctx.broker.startCalls).toHaveLength(0);
		});

		it('starts nothing for words that are not a login request', async () => {
			const ctx = setup({ agents: [], sessionsByHarness: {} });
			ctx.login.codexStatus = 'logged_out';
			ctx.service.reportExpiry({ harnessId: 'codex-cli', sessionName: 'qa-1', source: 'output' });
			await flush();
			const before = ctx.broker.startCalls.length;
			expect(ctx.service.handleSiblingLogin('thanks, looks good', SHARED_THREAD)).toBe(false);
			expect(ctx.broker.startCalls.length).toBe(before);
		});

		it('starts the sign-in for what is signed out here and answers in the owner\'s thread', async () => {
			const ctx = setup({ agents: [], sessionsByHarness: {} });
			ctx.login.codexStatus = 'logged_out';
			ctx.service.reportExpiry({ harnessId: 'codex-cli', sessionName: 'qa-1', source: 'output' });
			await flush();
			const before = ctx.broker.startCalls.length;

			expect(ctx.service.handleSiblingLogin('login claude', SHARED_THREAD)).toBe(false);
			expect(ctx.service.handleSiblingLogin('login', SHARED_THREAD)).toBe(true);
			await flush();
			expect(ctx.broker.startCalls.length).toBe(before + 1);

			const session = [...ctx.broker.sessions.keys()].pop() as string;
			ctx.broker.patch(session, { state: 'awaiting_user', url: CODEX_URL, userCode: 'WH2P-EO69V' });
			await flush();
			expect(ctx.sent[ctx.sent.length - 1].target).toEqual(SHARED_THREAD);
		});
	});

	it('leaves ordinary messages about logins to the orc', () => {
		const ctx = setup();
		expect(ctx.service.handleOwnerReply('claude 登录了吗', ORC_THREAD)).toBe(false);
		expect(ctx.service.handleOwnerReply('不 我要重新登陆一个账号', ORC_THREAD)).toBe(false);
		expect(ctx.broker.startCalls).toHaveLength(0);
	});

	it('a failed account switch (harness still fine) does not turn into "signed out" reminders', async () => {
		const ctx = setup();
		ctx.login.probe = 'logged_in';
		ctx.service.handleOwnerReply('换个账号登录 claude', ORC_THREAD);
		ctx.broker.finish('s1', 'timed_out', 'Login timed out.');
		await flush();
		const before = ctx.sent.length;
		jest.advanceTimersByTime(30 * HOUR);
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.sent).toHaveLength(before);
		expect(ctx.service.isSignedOut('claude-code')).toBe(false);
	});

	it('reports dmAvailable=false when there is no way to reach the owner', () => {
		const ctx = setup({ notifier: null });
		expect(ctx.service.startOwnerLogin('claude-code', { requestedBy: 'orchestrator' })).toEqual({
			status: 'started',
			harnessId: 'claude-code',
			dmAvailable: false,
		});
	});
});

describe('no notifier / no resumer', () => {
	it('still runs and logs that no DM path exists; a notice not delivered is retried later', async () => {
		const ctx = setup({ notifier: null, resumer: null });
		await signOutClaude(ctx);
		expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/no Slack DM path/), expect.anything());
		expect(ctx.state.get('claude-code').lastNoticeAt).toBeUndefined();
		ctx.service.setNotifier({ sendToOwner: async () => false });
		await ctx.service.checkHarnesses();
		await flush();
		expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/not delivered/), expect.anything());
	});
});

describe('backend singleton', () => {
	afterEach(() => {
		setHarnessReloginServiceForTesting(null);
		setHarnessServiceForTesting(null);
	});

	it('is bound to the harness service and feeds reloginPending into its overview', () => {
		const service = getHarnessReloginService();
		expect(getHarnessReloginService()).toBe(service);
		const spy = jest.spyOn(service, 'getPending').mockReturnValue({ harnessId: 'codex-cli', sessionId: 'x', startedAt: 't' });
		expect(getHarnessService().getReloginPending('codex-cli')).toEqual({ harnessId: 'codex-cli', sessionId: 'x', startedAt: 't' });
		spy.mockRestore();
	});
});

describe("HarnessReloginService — another of the owner's Claude Code accounts (#942)", () => {
	it('`login claude b` runs a login for account b, apart from the default login, and keeps the default flow alone', async () => {
		const ctx = setup({ listClaudeAccounts: () => ['b'] });
		const onAccountLogin = jest.fn(async () => undefined);
		ctx.service.setAccountLoginHandler(onAccountLogin);
		expect(ctx.service.handleOwnerReply('login claude b', ORC_THREAD)).toBe(true);
		await flush();
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'claude-code', method: 'subscription', account: 'b' }]);
		const id = [...ctx.broker.sessions.keys()][0];

		ctx.broker.patch(id, { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		expect(ctx.dms[0]).toContain('*Sign in to Claude Code account `b` on iriss-air.lan*');
		expect(ctx.dms[0]).toContain(CLAUDE_URL);

		// The code goes into account b's login.
		expect(ctx.service.handleOwnerReply(AUTH_CODE, ORC_THREAD)).toBe(true);
		expect(ctx.broker.inputs).toEqual([{ id, text: AUTH_CODE }]);

		ctx.broker.finish(id, 'succeeded', 'Logged in.');
		await flush();
		// No agent is restarted, no default-login probe; the fallback learns about it.
		expect(ctx.resumer.resume).not.toHaveBeenCalled();
		expect(ctx.verifyLogin).not.toHaveBeenCalled();
		expect(onAccountLogin).toHaveBeenCalledWith('b', 'claude-code');
		expect(ctx.dms[ctx.dms.length - 1]).toMatch(/^Done: Claude Code account `b` is signed in on iriss-air\.lan\./);
		expect(ctx.dms[ctx.dms.length - 1]).toContain('moving to it now');
		expect(ctx.dms[ctx.dms.length - 1]).not.toContain('Settings');
		expect(ctx.state.get('claude-code').seenLoggedInAt).toBeUndefined();
	});

	it('`login claude please` is not an account (no such account)', async () => {
		const ctx = setup({ listClaudeAccounts: () => ['b'] });
		expect(ctx.service.handleOwnerReply('login claude please', ORC_THREAD)).toBe(false);
		expect(ctx.broker.startCalls).toEqual([]);
		// A new account is named explicitly.
		expect(ctx.service.handleOwnerReply('login claude@work', ORC_THREAD)).toBe(true);
		await flush();
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'claude-code', method: 'subscription', account: 'work' }]);
	});

	it('startOwnerLogin with an account reports it; other harnesses have no accounts', () => {
		const ctx = setup();
		expect(ctx.service.startOwnerLogin('claude-code', { requestedBy: 'dashboard', account: 'work' })).toEqual({
			status: 'started',
			harnessId: 'claude-code',
			account: 'work',
			dmAvailable: true,
		});
		// The default login runs in its own flow alongside.
		ctx.service.startOwnerLogin('claude-code', { requestedBy: 'orchestrator' });
		expect(ctx.broker.startCalls).toEqual([
			{ harnessId: 'claude-code', method: 'subscription', account: 'work' },
			{ harnessId: 'claude-code', method: 'subscription' },
		]);
		expect(ctx.service.startOwnerLogin('gemini-cli' as never, { requestedBy: 'dashboard', account: 'work' })).toMatchObject({ status: 'no_broker_login' });
		// Codex and Antigravity have accounts too.
		expect(ctx.service.startOwnerLogin('codex-cli', { requestedBy: 'dashboard', account: 'work' })).toMatchObject({ status: 'started', account: 'work' });
	});

	it("an expired account link asks again by the account's name, without reminders", async () => {
		const ctx = setup();
		ctx.service.startOwnerLogin('claude-code', { requestedBy: 'dashboard', account: 'work' });
		const id = [...ctx.broker.sessions.keys()][0];
		ctx.broker.finish(id, 'timed_out', 'The login was not completed in time.');
		await flush();
		expect(ctx.dms[ctx.dms.length - 1]).toBe(
			'The sign-in link for Claude Code account `work` on iriss-air.lan expired before it was used. Reply `login claude work` for a fresh one.',
		);
	});

	it('an account signed in from the dashboard (no flow) still tells the fallback', async () => {
		const ctx = setup();
		const onAccountLogin = jest.fn();
		ctx.service.setAccountLoginHandler(onAccountLogin);
		const session = ctx.broker.start('claude-code', 'subscription', { account: 'b' });
		ctx.broker.finish(session.id, 'succeeded', 'Logged in.');
		await flush();
		expect(onAccountLogin).toHaveBeenCalledWith('b', 'claude-code');
		expect(ctx.resumer.resume).not.toHaveBeenCalled();
	});
});

describe('HarnessReloginService — sign-ins started on the dashboard', () => {
	it('shows the link and code on the page and sends nothing to Slack', async () => {
		const ctx = setup();
		const onAccountLogin = jest.fn();
		ctx.service.setAccountLoginHandler(onAccountLogin);
		const before = ctx.dms.length;
		ctx.service.startOwnerLogin('codex-cli', { requestedBy: 'dashboard', account: 'work', quiet: true });
		const id = [...ctx.broker.sessions.keys()][0];
		expect(ctx.service.ownerLoginStatus('codex-cli', 'work')).toMatchObject({ state: 'starting', url: null });
		ctx.broker.patch(id, { state: 'awaiting_user', url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' });
		await flush();
		expect(ctx.service.ownerLoginStatus('codex-cli', 'work')).toEqual({
			state: 'awaiting_user',
			url: 'https://auth.openai.com/codex/device',
			userCode: 'ABCD-1234',
			needsInput: false,
			message: null,
			screen: null,
		});
		ctx.broker.finish(id, 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.dms.length).toBe(before);
		expect(onAccountLogin).toHaveBeenCalledWith('work', 'codex-cli');
		expect(ctx.service.ownerLoginStatus('codex-cli', 'work')).toMatchObject({ state: 'succeeded' });
	});

	it('types a pasted code in, and reports a sign-in that ended', async () => {
		const ctx = setup();
		ctx.service.startOwnerLogin('claude-code', { requestedBy: 'dashboard', account: 'b', quiet: true });
		const id = [...ctx.broker.sessions.keys()][0];
		ctx.broker.patch(id, { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		expect(ctx.service.submitOwnerLoginCode('claude-code', 'b', ` ${AUTH_CODE} `).state).toBe('verifying');
		expect(ctx.broker.inputs).toEqual([{ id, text: AUTH_CODE }]);
		ctx.broker.finish(id, 'failed', 'Invalid code.');
		await flush();
		expect(ctx.service.ownerLoginStatus('claude-code', 'b')).toMatchObject({ state: 'failed', message: 'Invalid code.' });
		expect(() => ctx.service.submitOwnerLoginCode('claude-code', 'b', AUTH_CODE)).toThrow(OwnerLoginInputError);
		expect(ctx.dms.filter((d) => d.includes('Invalid code'))).toEqual([]);
	});

	it('the main sign-in of a working runtime: shown on the page, no DM, agents mid-turn are not restarted', async () => {
		const ctx = setup();
		const before = ctx.dms.length;
		ctx.service.startOwnerLogin('codex-cli', { requestedBy: 'dashboard', quiet: true });
		const id = [...ctx.broker.sessions.keys()][0];
		ctx.broker.patch(id, { state: 'awaiting_user', url: 'https://auth.openai.com/codex/device', userCode: 'WXYZ-9876' });
		await flush();
		expect(ctx.service.ownerLoginStatus('codex-cli', null)).toMatchObject({ state: 'awaiting_user', userCode: 'WXYZ-9876' });
		ctx.broker.finish(id, 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.service.ownerLoginStatus('codex-cli', null)).toMatchObject({ state: 'succeeded' });
		expect(ctx.resumer.resume).not.toHaveBeenCalled();
		expect(ctx.dms.length).toBe(before);
	});

	it('the main sign-in of a signed-out runtime restarts every agent waiting on it, still without a DM', async () => {
		const ctx = setup();
		await signOutClaude(ctx);
		const before = ctx.dms.length;
		ctx.service.startOwnerLogin('claude-code', { requestedBy: 'dashboard', quiet: true });
		const id = [...ctx.broker.sessions.keys()].pop() as string;
		ctx.broker.patch(id, { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		expect(ctx.service.submitOwnerLoginCode('claude-code', null, AUTH_CODE).state).toBe('verifying');
		ctx.login.probe = 'logged_in';
		ctx.broker.finish(id, 'succeeded', 'Logged in.');
		await flush();
		expect(ctx.service.ownerLoginStatus('claude-code', null)).toMatchObject({ state: 'succeeded' });
		expect(ctx.resumer.resume).toHaveBeenCalledWith(expect.arrayContaining(['crewly-orc', 'ella-1']));
		expect(ctx.dms.length).toBe(before);
	});

	it('cancels a sign-in; a sign-in Slack started still goes to Slack', async () => {
		const ctx = setup();
		ctx.service.startOwnerLogin('antigravity-cli', { requestedBy: 'dashboard', account: 'work', quiet: true });
		const id = [...ctx.broker.sessions.keys()][0];
		expect(ctx.service.cancelOwnerLogin('antigravity-cli', 'work').state).toBe('cancelled');
		expect(ctx.broker.get(id).state).toBe('cancelled');
		expect(ctx.service.ownerLoginStatus('codex-cli', 'other').state).toBe('none');
		const before = ctx.dms.length;
		ctx.service.startOwnerLogin('codex-cli', { requestedBy: 'orchestrator', account: 'work' });
		const slackId = [...ctx.broker.sessions.keys()].pop() as string;
		ctx.broker.patch(slackId, { state: 'awaiting_user', url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' });
		await flush();
		expect(ctx.dms.length).toBe(before + 1);
	});
});

describe('HarnessReloginService — the runtime fallback learns about sign-ins (failback)', () => {
	/** Sign the default Claude login out, reply `login`, send the code, succeed. */
	async function relogDefault(ctx: ReturnType<typeof setup>): Promise<void> {
		await signOutClaude(ctx);
		expect(ctx.service.handleOwnerReply('login', ORC_DM)).toBe(true);
		ctx.broker.patch('s1', { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		ctx.service.handleOwnerReply(AUTH_CODE, ORC_DM);
		ctx.login.probe = 'logged_in';
		ctx.broker.finish('s1', 'succeeded', 'Logged in.');
		await flush();
	}

	it('tells the fallback when the default login is signed in again', async () => {
		const ctx = setup();
		const onHarnessLogin = jest.fn(async () => undefined);
		ctx.service.setHarnessLoginHandler(onHarnessLogin);
		await relogDefault(ctx);
		expect(onHarnessLogin).toHaveBeenCalledWith('claude-code');
	});

	it('an account sign-in does not report a default-login sign-in', async () => {
		const ctx = setup({ listClaudeAccounts: () => ['b'] });
		const onHarnessLogin = jest.fn();
		ctx.service.setHarnessLoginHandler(onHarnessLogin);
		ctx.service.handleOwnerReply('login claude b', ORC_THREAD);
		await flush();
		const id = [...ctx.broker.sessions.keys()][0];
		ctx.broker.patch(id, { state: 'awaiting_user', url: CLAUDE_URL, needsInput: true });
		await flush();
		ctx.service.handleOwnerReply(AUTH_CODE, ORC_THREAD);
		ctx.broker.finish(id, 'succeeded', 'Logged in.');
		await flush();
		expect(onHarnessLogin).not.toHaveBeenCalled();
	});

	it('a failing handler does not break the success DM', async () => {
		const ctx = setup({ onHarnessLogin: () => Promise.reject(new Error('boom')) });
		await relogDefault(ctx);
		expect(ctx.dms[ctx.dms.length - 1]).toMatch(/^Done: Claude Code on iriss-air\.lan is signed in again/);
	});
});

describe('HarnessReloginService — `login` signs in the account the agent actually runs on', () => {
	it('an agent the fallback moved to account b gets account b signed in, not the default login', async () => {
		const ctx = setup({ sessionNeedsLogin: (s) => s === 'ella-1', accountOfSession: (s) => (s === 'ella-1' ? 'b' : null) });
		ctx.login.probe = 'logged_in';
		await ctx.service.checkHarnesses();
		expect(ctx.service.handleOwnerReply('login', ELLA_DM, 'agent')).toBe(true);
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'claude-code', method: 'subscription', account: 'b' }]);
	});

	it("works in the orc's own DM too, while the orc sits at a sign-in screen on account b", async () => {
		const ctx = setup({ sessionNeedsLogin: (s) => s === 'crewly-orc', accountOfSession: (s) => (s === 'crewly-orc' ? 'b' : null) });
		ctx.login.probe = 'logged_in';
		await ctx.service.checkHarnesses();
		expect(ctx.service.handleOwnerReply('login', ORC_DM)).toBe(true);
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'claude-code', method: 'subscription', account: 'b' }]);
	});
});

describe('HarnessReloginService — Slack DM harness install & not_installed auto-continue', () => {
	function makeInstaller(result: { state: 'succeeded' | 'failed'; log?: string } = { state: 'succeeded', log: 'Installed.\n' }) {
		let jobSeq = 0;
		const startInstall = jest.fn((harnessId: HarnessId) => ({
			jobId: `job-${++jobSeq}`,
			harnessId,
			state: 'running' as const,
			log: '',
			usedUserPrefix: false,
		}));
		const waitForJob = jest.fn(async (jobId: string) => ({
			jobId,
			harnessId: 'antigravity-cli' as HarnessId,
			state: result.state,
			log: result.log ?? '',
			usedUserPrefix: false,
		}));
		const installer: ReloginInstaller = {
			startInstall: startInstall as unknown as ReloginInstaller['startInstall'],
			waitForJob: waitForJob as unknown as ReloginInstaller['waitForJob'],
		};
		return { installer, startInstall, waitForJob };
	}

	it('relogin <harness> hitting not_installed hints `install <harness>`, then replying `install agy` installs and auto-continues login', async () => {
		const { installer, startInstall } = makeInstaller({ state: 'succeeded', log: 'Installed.\n' });
		const ctx = setup({ installer });
		const origStart = ctx.broker.start.bind(ctx.broker);
		let installed = false;
		ctx.broker.start = (harnessId, method, options) => {
			if (!installed && harnessId === 'antigravity-cli') {
				throw new LoginBrokerError('not_installed', 'Antigravity CLI is not installed (`agy` not found)');
			}
			return origStart(harnessId, method, options);
		};

		// 1. Owner asks to relogin antigravity while agy is missing
		expect(ctx.service.handleOwnerReply('relogin antigravity', ORC_THREAD)).toBe(true);
		await flush();
		expect(ctx.sent[0].target).toEqual(ORC_THREAD);
		expect(ctx.sent[0].text).toBe(formatNotInstalledDm('antigravity-cli', MACHINE));
		expect(ctx.sent[0].text).toContain('`install antigravity`');

		// 2. Owner replies `install agy` in the same thread -> installs and auto-starts login
		installed = true;
		expect(ctx.service.handleOwnerReply('install agy', ORC_THREAD)).toBe(true);
		await flush();
		expect(startInstall).toHaveBeenCalledWith('antigravity-cli');
		expect(ctx.sent[1].text).toBe(formatInstallStartedDm('antigravity-cli', MACHINE, false));
		expect(ctx.sent[2].text).toBe(formatInstallSucceededDm('antigravity-cli', { machine: MACHINE, continuingLogin: true }));
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'antigravity-cli', method: 'oauth' }]);
	});

	it('standalone `install claude` and `install codex` report start and completion without auto-starting login', async () => {
		const { installer, startInstall } = makeInstaller({ state: 'succeeded', log: 'Installed.\n' });
		const ctx = setup({ installer });
		expect(ctx.service.handleOwnerReply('install claude', ORC_THREAD)).toBe(true);
		await flush();
		expect(startInstall).toHaveBeenCalledWith('claude-code');
		expect(ctx.sent[0].text).toBe(formatInstallStartedDm('claude-code', MACHINE, false));
		expect(ctx.sent[1].text).toBe(formatInstallSucceededDm('claude-code', { machine: MACHINE, continuingLogin: false }));
		expect(ctx.sent[1].text).toContain('`relogin claude`');
		expect(ctx.broker.startCalls).toHaveLength(0);

		expect(ctx.service.handleOwnerReply('install codex', ORC_THREAD)).toBe(true);
		await flush();
		expect(startInstall).toHaveBeenCalledWith('codex-cli');
		expect(ctx.broker.startCalls).toHaveLength(0);
	});

	it('reports redacted install failure and keeps pending login so a retry still auto-continues', async () => {
		let shouldSucceed = false;
		const installer: ReloginInstaller = {
			startInstall: jest.fn((harnessId: HarnessId) => ({
				jobId: shouldSucceed ? 'job-2' : 'job-1',
				harnessId,
				state: 'running' as const,
				log: '',
				usedUserPrefix: false,
			})),
			waitForJob: jest.fn(async (jobId: string) => ({
				jobId,
				harnessId: 'antigravity-cli' as HarnessId,
				state: shouldSucceed ? ('succeeded' as const) : ('failed' as const),
				log: shouldSucceed ? 'Installed.\n' : 'Download failed: HTTP 502 AIzaSy1234567890123456789012345678901234\nInstall failed.\n',
				usedUserPrefix: false,
			})),
		};
		const ctx = setup({ installer });
		const origStart = ctx.broker.start.bind(ctx.broker);
		ctx.broker.start = (harnessId, method, options) => {
			if (!shouldSucceed) throw new LoginBrokerError('not_installed', 'Antigravity CLI is not installed (`agy` not found)');
			return origStart(harnessId, method, options);
		};

		ctx.service.handleOwnerReply('relogin agy', ORC_THREAD);
		await flush();
		expect(ctx.sent[0].text).toContain('`install antigravity`');

		// First install attempt fails
		ctx.service.handleOwnerReply('install antigravity', ORC_THREAD);
		await flush();
		const failDm = ctx.sent[ctx.sent.length - 1].text;
		expect(failDm).toContain('Installing Antigravity CLI on iriss-air.lan failed');
		expect(failDm).toContain('HTTP 502');
		expect(failDm).not.toContain('AIzaSy1234567890');
		expect(failDm).toContain('`install antigravity`');
		expect(ctx.broker.startCalls).toHaveLength(0);
		expect(formatInstallFailedDm('antigravity-cli', 'HTTP 502', MACHINE)).toContain('`install antigravity`');

		// Retry succeeds -> auto-continues login
		shouldSucceed = true;
		ctx.service.handleOwnerReply('install agy', ORC_THREAD);
		await flush();
		expect(ctx.broker.startCalls).toEqual([{ harnessId: 'antigravity-cli', method: 'oauth' }]);
	});

	it('coalesces concurrent `install agy` messages while an install is already running', async () => {
		let finishJob!: (job: { jobId: string; harnessId: HarnessId; state: 'succeeded'; log: string; usedUserPrefix: boolean }) => void;
		const startInstall = jest.fn((harnessId: HarnessId) => ({
			jobId: 'job-1',
			harnessId,
			state: 'running' as const,
			log: '',
			usedUserPrefix: false,
		}));
		const installer: ReloginInstaller = {
			startInstall,
			waitForJob: jest.fn(
				() =>
					new Promise((resolve) => {
						finishJob = resolve;
					}),
			),
		};
		const ctx = setup({ installer });

		expect(ctx.service.handleOwnerReply('install agy', ORC_THREAD)).toBe(true);
		await flush();
		expect(ctx.service.handleOwnerReply('install antigravity', ORC_THREAD)).toBe(true);
		await flush();

		expect(startInstall).toHaveBeenCalledTimes(1);
		expect(ctx.sent[0].text).toBe(formatInstallStartedDm('antigravity-cli', MACHINE, false));
		expect(ctx.sent[1].text).toBe(formatInstallStartedDm('antigravity-cli', MACHINE, true));

		finishJob({ jobId: 'job-1', harnessId: 'antigravity-cli', state: 'succeeded', log: 'Installed.\n', usedUserPrefix: false });
		await flush();
		expect(ctx.sent[2].text).toBe(formatInstallSucceededDm('antigravity-cli', { machine: MACHINE, continuingLogin: false }));
	});
});

describe('multi-machine thread routing and interactive Slack machine picker', () => {
	const MACHINES = [
		{ instanceId: 'dev-air', name: 'iriss-air.lan', isLocal: true, online: true },
		{ instanceId: 'dev-win', name: 'DESKTOP-RIG1SOO', isLocal: false, online: true },
	];

	function makeMultiMachineCtx() {
		const startInstall = jest.fn((harnessId: HarnessId) => ({
			jobId: 'local-job',
			harnessId,
			state: 'running' as const,
			log: '',
			usedUserPrefix: false,
		}));
		const installer: ReloginInstaller = {
			startInstall,
			waitForJob: jest.fn().mockResolvedValue({
				jobId: 'local-job',
				harnessId: 'antigravity-cli',
				state: 'succeeded',
				log: 'ok',
				usedUserPrefix: false,
			}),
		};
		const ctx = setup({ installer });
		const postedBlocks: Array<{ text: string; blocks: unknown[]; target?: ReloginReplyTarget | null }> = [];
		const updatedMessages: Array<{ channelId: string; messageTs: string; text: string }> = [];
		let threadRootText: string | null = null;

		const notifierWithExtras = {
			sendToOwner: async (text: string, target?: ReloginReplyTarget | null) => {
				ctx.sent.push({ text, target });
				return target ?? { channelId: 'DMASTER' };
			},
			sendBlocksToOwner: jest.fn(async (text: string, blocks: unknown[], target?: ReloginReplyTarget | null) => {
				postedBlocks.push({ text, blocks, target });
				return { channelId: target?.channelId ?? 'D1', messageTs: '999.1' };
			}),
			updateOwnerMessage: jest.fn(async (channelId: string, messageTs: string, text: string) => {
				updatedMessages.push({ channelId, messageTs, text });
			}),
			readThreadRootText: jest.fn(async () => threadRootText),
		};
		ctx.service.setNotifier(notifierWithExtras);

		const relay = {
			hasSiblings: () => true,
			listMachines: jest.fn(async () => MACHINES),
			ask: jest.fn(async () => false),
			askOn: jest.fn(async () => true),
			installOn: jest.fn(async () => true),
			passCode: jest.fn(async () => 1),
		};
		ctx.service.setSiblings(relay);

		return {
			...ctx,
			startInstall,
			relay,
			postedBlocks,
			updatedMessages,
			setThreadRootText: (t: string | null) => {
				threadRootText = t;
			},
		};
	}

	it('auto-routes `install antigravity` in DESKTOP-RIG1SOO thread to DESKTOP-RIG1SOO instead of running locally', async () => {
		const ctx = makeMultiMachineCtx();
		ctx.setThreadRootText('*Crewly auto-upgraded to 1.47.12 (machine: DESKTOP-RIG1SOO)*\nMachine: DESKTOP-RIG1SOO');
		const threadTarget: ReloginReplyTarget = { channelId: 'DMASTER', threadTs: '1700.1', messageTs: '1700.2' };

		expect(ctx.service.handleOwnerReply('install antigravity', threadTarget)).toBe(true);
		await flush();

		expect(ctx.startInstall).not.toHaveBeenCalled();
		expect(ctx.relay.installOn).toHaveBeenCalledWith('dev-win', 'antigravity-cli', threadTarget);
	});

	it('routes explicit `relogin antigravity on DESKTOP-RIG1SOO` directly and passes subsequent OAuth code to dev-win', async () => {
		const ctx = makeMultiMachineCtx();
		const target: ReloginReplyTarget = { channelId: 'DMASTER', threadTs: '1800.1', messageTs: '1800.1' };

		expect(ctx.service.handleOwnerReply('relogin antigravity on DESKTOP-RIG1SOO', target)).toBe(true);
		await flush();

		expect(ctx.broker.startCalls).toHaveLength(0);
		expect(ctx.relay.askOn).toHaveBeenCalledWith('dev-win', 'antigravity-cli', target);

		const code = '4/0AeaYSHAbCdEfGhIjKlMnOpQrStUvWxYz123456';
		expect(ctx.service.handleOwnerReply(code, { channelId: 'DMASTER', threadTs: '1800.1', messageTs: '1800.2' })).toBe(true);
		expect(ctx.relay.passCode).toHaveBeenCalledWith(code, { channelId: 'DMASTER', threadTs: '1800.1', messageTs: '1800.2' }, 'dev-win');
	});

	it('shows interactive Slack machine picker for top-level `install antigravity` and forwards when DESKTOP-RIG1SOO is clicked', async () => {
		const ctx = makeMultiMachineCtx();
		const topLevel: ReloginReplyTarget = { channelId: 'DMASTER', threadTs: '1900.1', messageTs: '1900.1' };

		expect(ctx.service.handleOwnerReply('install antigravity', topLevel)).toBe(true);
		await flush();

		expect(ctx.startInstall).not.toHaveBeenCalled();
		expect(ctx.relay.installOn).not.toHaveBeenCalled();
		expect(ctx.postedBlocks).toHaveLength(1);

		const actionsBlock = (ctx.postedBlocks[0].blocks as Array<{ type: string; elements?: Array<{ value?: string }> }>).find(
			(b) => b.type === 'actions',
		);
		const winVal = JSON.parse(actionsBlock!.elements![1].value!) as { r: string; m: string };
		expect(winVal.m).toBe('dev-win');

		const handled = await ctx.service.handleMachinePickerChoice({
			userId: 'U-OWNER',
			channelId: 'DMASTER',
			messageTs: '999.1',
			threadTs: '1900.1',
			requestId: winVal.r,
			instanceId: 'dev-win',
			cancelled: false,
		});
		expect(handled).toBe(true);
		expect(ctx.updatedMessages[0].text).toContain('DESKTOP-RIG1SOO');
		expect(ctx.relay.installOn).toHaveBeenCalledWith('dev-win', 'antigravity-cli', topLevel);
	});
});
