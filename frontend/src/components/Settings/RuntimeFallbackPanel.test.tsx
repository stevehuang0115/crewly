/**
 * Tests for Settings › Runtimes › Fallback pieces, rendered together on one
 * shared draft the way the Runtimes tab uses them.
 *
 * @module components/Settings/RuntimeFallbackPanel.test
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FallbackOrderSection, OrcFollowsToggle, PerAgentOrderSection, RuntimeSmokeTest, formatResetTime, testableRuntimes } from './RuntimeFallbackPanel';
import { RuntimeLoginsSection, resolveChainWithSources } from './RuntimeLogins';
import { useRuntimeFallback } from '../../hooks/useRuntimeFallback';
import { runtimeFallbackService, type RuntimeFallbackState } from '../../services/runtime-fallback.service';
import { apiService } from '../../services/api.service';

vi.mock('../../services/runtime-fallback.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/runtime-fallback.service')>()),
  runtimeFallbackService: {
    getState: vi.fn(),
    updateSettings: vi.fn(),
    startSmokeTest: vi.fn(),
    getSmokeTest: vi.fn(),
    addClaudeAccount: vi.fn(),
    setClaudeAccountApiKey: vi.fn(),
    signInClaudeAccount: vi.fn(),
    removeClaudeAccount: vi.fn(),
    setAntigravityApiKey: vi.fn(),
    removeAntigravityApiKey: vi.fn(),
    addRuntimeAccount: vi.fn(),
    signInRuntimeAccount: vi.fn(),
    removeRuntimeAccount: vi.fn(),
    loginStatus: vi.fn(),
    submitLoginCode: vi.fn(),
    cancelLogin: vi.fn(),
    startMainSignIn: vi.fn(),
  },
}));

vi.mock('../../services/api.service', () => ({
  apiService: { getTeams: vi.fn() },
}));

const svc = vi.mocked(runtimeFallbackService);
const api = vi.mocked(apiService);

function makeState(overrides: Partial<RuntimeFallbackState> = {}): RuntimeFallbackState {
  return {
    settings: {
      enabled: true,
      chain: ['claude-code', 'crewly-agent', 'antigravity-cli'],
      memberChains: {},
      orcFollows: true,
      runtimeChains: {},
      continueWithDefault: true,
      sameRuntimeFirst: true,
      crewlyAgentModel: 'deepseek/deepseek-chat',
      probeIntervalMinutes: 15,
    },
    runtimes: [
      { runtime: 'claude-code', label: 'Claude Code', selectable: true, exhausted: false },
      { runtime: 'codex-cli', label: 'Codex', selectable: false, reason: 'Not signed in', exhausted: false },
      { runtime: 'antigravity-cli', label: 'Antigravity', selectable: true, exhausted: false },
      { runtime: 'gemini-cli', label: 'Gemini CLI', selectable: false, reason: 'Retired (enterprise only)', exhausted: false },
      { runtime: 'opencode-cli', label: 'OpenCode', selectable: false, reason: "Crewly can't check its sign-in", exhausted: false },
      { runtime: 'crewly-agent', label: 'DeepSeek', selectable: true, exhausted: false },
    ],
    exhausted: [],
    overrides: [],
    ...overrides,
  };
}

/** The fallback pieces on one draft, plus the load error with Retry. */
const RuntimeFallbackPanel: React.FC<{ smokePollMs?: number }> = ({ smokePollMs }) => {
  const fb = useRuntimeFallback(smokePollMs);
  if (!fb.state) return fb.error ? <button type="button" onClick={() => void fb.load()}>{fb.error} Retry</button> : null;
  return (
    <>
      <FallbackOrderSection fb={fb} />
      <PerAgentOrderSection fb={fb} />
      <OrcFollowsToggle fb={fb} />
      <RuntimeLoginsSection fb={fb} />
      <RuntimeSmokeTest fb={fb} />
    </>
  );
};

describe('RuntimeFallbackPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getTeams.mockResolvedValue([
      { id: 't1', name: 'Core', members: [{ id: 'm1', name: 'Ella' }] },
    ] as never);
  });

  it('shows the order with each runtime status and offers only signed-in runtimes to add', async () => {
    svc.getState.mockResolvedValue(makeState({ settings: { ...makeState().settings, chain: ['claude-code', 'crewly-agent'] } }));
    render(<RuntimeFallbackPanel />);
    const chain = await screen.findByTestId('fallback-global-chain');
    expect(within(chain).getByText('Claude Code')).toBeInTheDocument();
    expect(within(chain).getByText('DeepSeek')).toBeInTheDocument();

    const add = screen.getByTestId('fallback-global-add') as HTMLSelectElement;
    const options = Array.from(add.options).map((o) => [o.textContent, o.disabled]);
    expect(options).toContainEqual(['Antigravity', false]);
    expect(options).toContainEqual(['Codex — Not signed in', true]);
    expect(options).toContainEqual(['Gemini CLI — Retired (enterprise only)', true]);
  });

  it('reorders, then saves the new order', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.updateSettings.mockImplementation(async (patch) => makeState({ settings: { ...makeState().settings, ...patch } }));
    render(<RuntimeFallbackPanel />);
    await screen.findByTestId('fallback-global-chain');
    expect(screen.getByTestId('runtime-fallback-save')).toBeDisabled();

    fireEvent.click(screen.getByLabelText('Move Antigravity up'));
    fireEvent.click(screen.getByTestId('runtime-fallback-save'));
    await waitFor(() =>
      expect(svc.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ chain: ['claude-code', 'antigravity-cli', 'crewly-agent'] })),
    );
  });

  it('turns the orchestrator rule off', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.updateSettings.mockImplementation(async (patch) => makeState({ settings: { ...makeState().settings, ...patch } }));
    render(<RuntimeFallbackPanel />);
    await screen.findByTestId('runtime-fallback-panel');
    fireEvent.click(screen.getByLabelText('The orchestrator switches too'));
    fireEvent.click(screen.getByTestId('runtime-fallback-save'));
    await waitFor(() => expect(svc.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ orcFollows: false })));
  });

  it('reorders a runtime\'s own logins and turns off continuing with the default order', async () => {
    const API = { runtime: 'antigravity-cli@api', label: 'Antigravity CLI (Gemini API key)', selectable: true, exhausted: false };
    svc.getState.mockResolvedValue(
      makeState({ settings: { ...makeState().settings, chain: ['claude-code', 'antigravity-cli', 'antigravity-cli@api'] }, runtimes: [...makeState().runtimes, API], antigravityApiKey: true }),
    );
    svc.updateSettings.mockImplementation(async (patch) => makeState({ settings: { ...makeState().settings, ...patch } }));
    render(<RuntimeFallbackPanel />);
    const list = await screen.findByTestId('runtime-order-antigravity-cli');
    expect(within(list).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual([
      'runtime-order-antigravity-cli-item-antigravity-cli',
      'runtime-order-antigravity-cli-item-antigravity-cli@api',
    ]);
    fireEvent.click(within(list).getByLabelText('Move Antigravity · Gemini API key up'));
    fireEvent.click(screen.getByTestId('runtime-orders-continue'));
    fireEvent.click(screen.getByTestId('runtime-fallback-save'));
    await waitFor(() =>
      expect(svc.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ runtimeChains: { 'antigravity-cli': ['antigravity-cli@api', 'antigravity-cli'] }, continueWithDefault: false }),
      ),
    );
  });

  it('keeps a login that is out of usage in the orders, dimmed, and skips it in the preview', async () => {
    api.getTeams.mockResolvedValue([{ id: 't1', name: 'Core', members: [{ id: 'm1', name: 'Lyra', runtimeType: 'antigravity-cli' }] }] as never);
    const API = { runtime: 'antigravity-cli@api', label: 'Antigravity CLI (Gemini API key)', selectable: true, exhausted: false };
    svc.getState.mockResolvedValue(
      makeState({
        settings: { ...makeState().settings, chain: ['claude-code', 'antigravity-cli', 'antigravity-cli@api', 'crewly-agent'] },
        runtimes: [...makeState().runtimes, API],
        antigravityApiKey: true,
        exhausted: [{ runtime: 'claude-code', since: '2026-10-01T12:00:00Z', ruleId: 'claude.hit_your_limit', switched: [], switchedTo: [], notified: true }],
      }),
    );
    render(<RuntimeFallbackPanel />);
    const item = await screen.findByTestId('fallback-global-item-claude-code');
    expect(item).toHaveTextContent('Skipped: out of usage');
    const step = await screen.findByTestId('fallback-preview-step-claude-code');
    expect(step).toHaveTextContent('skipped now: out of usage');
    expect(screen.getByTestId('fallback-preview-step-antigravity-cli@api')).toHaveTextContent('runtime order');
    expect(screen.getByTestId('fallback-preview-step-crewly-agent')).toHaveTextContent('default order');
  });

  it('resolves an agent\'s order like the backend: own order, then runtime order, then default', () => {
    const s = { ...makeState().settings, chain: ['claude-code', 'antigravity-cli', 'antigravity-cli@api'], runtimeChains: { 'antigravity-cli': ['antigravity-cli@api', 'antigravity-cli'] } };
    expect(resolveChainWithSources(s, { primary: 'antigravity-cli' })).toEqual([
      { runtime: 'antigravity-cli@api', source: 'runtime' },
      { runtime: 'antigravity-cli', source: 'runtime' },
      { runtime: 'claude-code', source: 'default' },
    ]);
    expect(resolveChainWithSources({ ...s, memberChains: { m1: ['crewly-agent'] } }, { memberId: 'm1', primary: 'antigravity-cli' })).toEqual([{ runtime: 'crewly-agent', source: 'agent' }]);
  });

  it('gives an agent its own order', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.updateSettings.mockImplementation(async (patch) => makeState({ settings: { ...makeState().settings, ...patch } }));
    render(<RuntimeFallbackPanel />);
    await screen.findByTestId('runtime-fallback-panel');
    await waitFor(() => expect(screen.getByRole('option', { name: 'Ella (Core)' })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Agent for its own order'), { target: { value: 'm1' } });
    fireEvent.click(screen.getByText('Give it its own order'));
    expect(screen.getByTestId('fallback-member-m1')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('runtime-fallback-save'));
    await waitFor(() =>
      expect(svc.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ memberChains: { m1: ['claude-code', 'crewly-agent', 'antigravity-cli'] } }),
      ),
    );
  });

  it('shows an exhausted runtime and the agents on a fallback', async () => {
    svc.getState.mockResolvedValue(
      makeState({
        exhausted: [{ runtime: 'claude-code', since: '2026-10-01T12:00:00Z', ruleId: 'claude.hit_your_limit', switched: ['dev-1'], switchedTo: ['crewly-agent'], notified: true }],
        overrides: [
          {
            sessionName: 'dev-1',
            runtime: 'crewly-agent',
            primary: 'claude-code',
            reason: 'usage_limit',
            since: '2026-10-01T12:00:00Z',
            badge: 'on DeepSeek (Claude limit)',
            runtimeLabel: 'DeepSeek',
            primaryLabel: 'Claude Code',
          },
        ],
      }),
    );
    render(<RuntimeFallbackPanel />);
    expect(await screen.findByTestId('runtime-fallback-exhausted')).toHaveTextContent('Claude Code is out of usage. 1 agent on DeepSeek until then.');
    expect(screen.getByTestId('runtime-fallback-overrides')).toHaveTextContent('dev-1 — on DeepSeek (Claude limit)');
  });

  it('runs a smoke test and shows the failing step and the screen', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.startSmokeTest.mockResolvedValue({ jobId: 'j1', runtime: 'antigravity-cli', state: 'running', startedAt: 'now' });
    svc.getSmokeTest.mockResolvedValue({
      jobId: 'j1',
      runtime: 'antigravity-cli',
      state: 'done',
      startedAt: 'now',
      result: {
        runtime: 'antigravity-cli',
        passed: false,
        failedStep: 'agent_ready',
        error: 'Antigravity needs its terms accepted once',
        steps: [],
        screen: 'Terms of Service & Data Use',
        durationMs: 9000,
      },
    });
    render(<RuntimeFallbackPanel smokePollMs={5} />);
    const select = (await screen.findByLabelText('Runtime to test')) as HTMLSelectElement;
    // Runtimes that cannot run are not offered for a test.
    expect(Array.from(select.options).map((o) => o.value)).not.toContain('codex-cli');
    fireEvent.change(select, { target: { value: 'antigravity-cli' } });
    fireEvent.click(screen.getByTestId('runtime-test-button'));
    const result = await screen.findByTestId('runtime-test-result-antigravity-cli');
    expect(result).toHaveTextContent('Failed at “agent ready”: Antigravity needs its terms accepted once');
    expect(result).toHaveTextContent('Terms of Service & Data Use');
    expect(svc.startSmokeTest).toHaveBeenCalledWith('antigravity-cli');
  });

  it('shows a load error with a retry', async () => {
    svc.getState.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(makeState());
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByText(/boom/));
    expect(await screen.findByTestId('runtime-fallback-panel')).toBeInTheDocument();
  });

  it('lets the owner re-add and test a runtime whose Terms were not accepted (that asks again)', async () => {
    svc.getState.mockResolvedValue(
      makeState({
        settings: { ...makeState().settings, chain: ['claude-code'] },
        runtimes: [
          { runtime: 'claude-code', label: 'Claude Code', selectable: true, exhausted: false },
          { runtime: 'antigravity-cli', label: 'Antigravity', selectable: false, termsBlocked: true, reason: "Terms not accepted: You chose Don't agree", exhausted: false },
        ],
      }),
    );
    render(<RuntimeFallbackPanel />);
    const option = await screen.findByRole('option', { name: /Antigravity — terms not accepted/ });
    expect(option).not.toBeDisabled();
    const select = screen.getByLabelText('Runtime to test') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toContain('antigravity-cli');
  });
});

describe('formatResetTime', () => {
  it('shows only the time for today and the date otherwise', () => {
    const now = new Date();
    now.setHours(15, 0, 0, 0);
    expect(formatResetTime(now.toISOString())).toBe('3:00 PM');
    expect(formatResetTime('2020-10-06T09:00:00')).toMatch(/^Oct 6, 9:00 AM$/);
  });

  it('does not offer an account in the runtime test (test Claude Code itself)', () => {
    const B = { runtime: 'claude-code@b', label: 'Claude Code (b)', selectable: true, exhausted: false };
    expect(testableRuntimes([B, { runtime: 'claude-code', label: 'Claude Code', selectable: true, exhausted: false }]).map((r) => r.runtime)).toEqual(['claude-code']);
  });
});

describe('Logins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getTeams.mockResolvedValue([] as never);
  });

  const B = { runtime: 'claude-code@b', label: 'Claude Code (b)', selectable: true, exhausted: false };
  const withB = (extra: Partial<RuntimeFallbackState> = {}) =>
    makeState({ runtimes: [...makeState().runtimes, B], claudeAccounts: [{ name: 'b', target: 'claude-code@b', signedIn: true }], ...extra });
  const AGY_B = { runtime: 'antigravity-cli', name: 'b', target: 'antigravity-cli@b', signedIn: false, kind: 'subscription' as const };
  const DS2 = { runtime: 'crewly-agent', name: 'ds2', target: 'crewly-agent@ds2', signedIn: true, kind: 'api_key' as const, model: 'deepseek/deepseek-chat' };

  it('shows one card per runtime with each login, its kind and status', async () => {
    svc.getState.mockResolvedValue(withB({ antigravityApiKey: true }));
    render(<RuntimeFallbackPanel />);
    const claude = await screen.findByTestId('login-card-claude-code');
    expect(within(claude).getByTestId('login-claude-code')).toHaveTextContent('Main sign-in');
    expect(within(claude).getByTestId('login-claude-code@b')).toHaveTextContent(/bAvailable\s*Subscription/);
    expect(within(screen.getByTestId('login-card-antigravity-cli')).getByTestId('login-antigravity-cli@api')).toHaveTextContent('API key');
    expect(screen.getByTestId('login-card-codex-cli')).toHaveTextContent('Not set up');
  });

  it('offers Subscription and API key, and says why one is not offered', async () => {
    svc.getState.mockResolvedValue(makeState());
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByTestId('add-login-crewly-agent'));
    expect(screen.getByTestId('add-login-crewly-agent-subscription')).toBeDisabled();
    expect(screen.getByTestId('add-login-crewly-agent-subscription')).toHaveTextContent('Crewly Agent runs on API keys only');
    expect(screen.getByTestId('add-login-crewly-agent-api_key')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('add-login-opencode-cli'));
    expect(screen.getByTestId('add-login-opencode-cli-api_key')).toBeDisabled();
  });

  it('adds a Claude account by sign-in and shows the sign-in on the page', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.addClaudeAccount.mockResolvedValue({ ...withB(), login: { account: 'b', target: 'claude-code@b', status: 'started', inPage: true, next: 'Open the link below and sign in with that account.' } });
    svc.loginStatus.mockResolvedValue({ state: 'awaiting_user', url: 'https://claude.ai/oauth/x', userCode: null, needsInput: true, message: null, screen: null });
    svc.submitLoginCode.mockResolvedValue({ state: 'verifying', url: 'https://claude.ai/oauth/x', userCode: null, needsInput: false, message: null, screen: null });
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByTestId('add-login-claude-code'));
    fireEvent.click(screen.getByTestId('add-login-claude-code-subscription'));
    // Neutral ownership note; no claim about what a provider's terms say.
    expect(screen.getByTestId('add-login-form-claude-code-subscription')).toHaveTextContent('Add only accounts that you own.');
    expect(screen.getByTestId('add-login-form-claude-code-subscription')).not.toHaveTextContent(/terms/i);
    const input = screen.getByTestId('add-login-name-claude-code');
    const button = screen.getByTestId('add-login-submit-claude-code');
    fireEvent.change(input, { target: { value: 'Bad Name' } });
    expect(button).toBeDisabled();
    fireEvent.change(input, { target: { value: ' B ' } });
    fireEvent.click(button);
    await waitFor(() => expect(svc.addClaudeAccount).toHaveBeenCalledWith('b'));
    expect(await screen.findByTestId('login-claude-code@b')).toBeInTheDocument();
    const panel = await screen.findByTestId('sign-in-claude-code@b');
    expect(await within(panel).findByTestId('sign-in-link')).toHaveAttribute('href', 'https://claude.ai/oauth/x');
    expect(svc.loginStatus).toHaveBeenCalledWith('claude-code', 'b');
    fireEvent.change(within(panel).getByTestId('sign-in-input'), { target: { value: ' code#123 ' } });
    fireEvent.click(within(panel).getByTestId('sign-in-submit'));
    await waitFor(() => expect(svc.submitLoginCode).toHaveBeenCalledWith('claude-code', 'b', 'code#123'));
    expect(await within(panel).findByText('Checking the sign-in…')).toBeInTheDocument();
  });

  it('adds a Claude account on an API key: no sign-in button', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.setClaudeAccountApiKey.mockResolvedValue(withB({ claudeAccounts: [{ name: 'b', target: 'claude-code@b', signedIn: true, kind: 'api_key' }] }));
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByTestId('add-login-claude-code'));
    fireEvent.click(screen.getByTestId('add-login-claude-code-api_key'));
    fireEvent.change(screen.getByTestId('add-login-name-claude-code'), { target: { value: 'b' } });
    expect(screen.getByTestId('add-login-submit-claude-code')).toBeDisabled();
    fireEvent.change(screen.getByTestId('add-login-key-claude-code'), { target: { value: ' sk-ant-test ' } });
    fireEvent.click(screen.getByTestId('add-login-submit-claude-code'));
    await waitFor(() => expect(svc.setClaudeAccountApiKey).toHaveBeenCalledWith('b', 'sk-ant-test'));
    expect(svc.addClaudeAccount).not.toHaveBeenCalled();
    const row = await screen.findByTestId('login-claude-code@b');
    expect(row).toHaveTextContent('API key');
    expect(within(row).queryByLabelText('Sign in Claude Code · b again')).not.toBeInTheDocument();
  });

  it('signs a Claude account in again and removes it', async () => {
    svc.getState.mockResolvedValue(withB({ claudeAccounts: [{ name: 'b', target: 'claude-code@b', signedIn: false }] }));
    svc.signInClaudeAccount.mockResolvedValue({ ...withB(), login: { account: 'b', target: 'claude-code@b', status: 'started', inPage: true, next: 'Open the link below.' } });
    svc.loginStatus.mockResolvedValue({ state: 'starting', url: null, userCode: null, needsInput: false, message: null, screen: null });
    svc.cancelLogin.mockResolvedValue({ state: 'cancelled', url: null, userCode: null, needsInput: false, message: null, screen: null });
    svc.removeClaudeAccount.mockResolvedValue(makeState({ claudeAccounts: [] }));
    render(<RuntimeFallbackPanel />);
    expect(await screen.findByTestId('login-claude-code@b')).toHaveTextContent('Not signed in');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in Claude Code · b again' }));
    const panel = await screen.findByTestId('sign-in-claude-code@b');
    expect(await within(panel).findByText('Starting the sign-in…')).toBeInTheDocument();
    fireEvent.click(within(panel).getByTestId('sign-in-cancel'));
    await waitFor(() => expect(svc.cancelLogin).toHaveBeenCalledWith('claude-code', 'b'));
    await waitFor(() => expect(screen.queryByTestId('sign-in-claude-code@b')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Remove Claude Code · b' }));
    await waitFor(() => expect(screen.queryByTestId('login-claude-code@b')).not.toBeInTheDocument());
    expect(svc.removeClaudeAccount).toHaveBeenCalledWith('b');
  });

  it('signs a runtime\'s main login in on the page', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.startMainSignIn.mockResolvedValue({ status: 'started', progress: { state: 'starting', url: null, userCode: null, needsInput: false, message: null, screen: null } });
    svc.loginStatus.mockResolvedValue({ state: 'awaiting_user', url: 'https://accounts.google.com/o/oauth2/x', userCode: null, needsInput: false, message: null, screen: null });
    svc.cancelLogin.mockResolvedValue({ state: 'cancelled', url: null, userCode: null, needsInput: false, message: null, screen: null });
    render(<RuntimeFallbackPanel />);
    expect(await screen.findByTestId('login-antigravity-cli')).toHaveTextContent('Main sign-in');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in Antigravity · Main sign-in again' }));
    await waitFor(() => expect(svc.startMainSignIn).toHaveBeenCalledWith('antigravity-cli'));
    const panel = await screen.findByTestId('sign-in-antigravity-cli@_main');
    expect(panel).toHaveTextContent('Antigravity · Main sign-in');
    expect(await within(panel).findByTestId('sign-in-link')).toHaveAttribute('href', 'https://accounts.google.com/o/oauth2/x');
    expect(svc.loginStatus).toHaveBeenCalledWith('antigravity-cli', '_main');
    fireEvent.click(within(panel).getByTestId('sign-in-cancel'));
    await waitFor(() => expect(svc.cancelLogin).toHaveBeenCalledWith('antigravity-cli', '_main'));
  });

  it('keeps the panel closed when the main sign-in could not start', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.startMainSignIn.mockRejectedValue(new Error('Antigravity CLI is not installed'));
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in Claude Code · Main sign-in again' }));
    await waitFor(() => expect(svc.startMainSignIn).toHaveBeenCalledWith('claude-code'));
    expect(await screen.findByText('Antigravity CLI is not installed')).toBeInTheDocument();
    expect(screen.queryByTestId('sign-in-claude-code@_main')).not.toBeInTheDocument();
  });

  it('shows why a main login without a page sign-in cannot sign in here', async () => {
    const state = makeState();
    state.settings = { ...state.settings, chain: [...state.settings.chain, 'opencode-cli'] };
    svc.getState.mockResolvedValue(state);
    render(<RuntimeFallbackPanel />);
    const button = await screen.findByRole('button', { name: 'Sign in OpenCode · Main sign-in again' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'OpenCode signs in on this computer, not from this page yet');
  });

  it('saves and removes the Gemini API key of Antigravity', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.setAntigravityApiKey.mockResolvedValue(makeState({ antigravityApiKey: true }));
    svc.removeAntigravityApiKey.mockResolvedValue(makeState({ antigravityApiKey: false }));
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByTestId('add-login-antigravity-cli'));
    fireEvent.click(screen.getByTestId('add-login-antigravity-cli-api_key'));
    expect(screen.queryByTestId('add-login-name-antigravity-cli')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('add-login-key-antigravity-cli'), { target: { value: ' AIza-test ' } });
    fireEvent.click(screen.getByTestId('add-login-submit-antigravity-cli'));
    await waitFor(() => expect(svc.setAntigravityApiKey).toHaveBeenCalledWith('AIza-test'));
    expect(await screen.findByTestId('login-antigravity-cli@api')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Antigravity · Gemini API key' }));
    await waitFor(() => expect(screen.queryByTestId('login-antigravity-cli@api')).not.toBeInTheDocument());
  });

  it('adds an Antigravity sign-in, then signs it in again and removes it', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.addRuntimeAccount.mockResolvedValue({
      ...makeState({ runtimeAccounts: [AGY_B] }),
      login: { account: 'b', target: 'antigravity-cli@b', status: 'started', inPage: true, next: 'Open the link below and sign in with that account.' },
    });
    svc.loginStatus.mockResolvedValue({ state: 'awaiting_user', url: 'https://accounts.google.com/o/x', userCode: null, needsInput: false, message: null, screen: null });
    svc.signInRuntimeAccount.mockResolvedValue({
      ...makeState({ runtimeAccounts: [AGY_B] }),
      login: { account: 'b', target: 'antigravity-cli@b', status: 'started', dmAvailable: true, next: 'Link sent.' },
    });
    svc.removeRuntimeAccount.mockResolvedValue(makeState({ runtimeAccounts: [] }));
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByTestId('add-login-antigravity-cli'));
    fireEvent.click(screen.getByTestId('add-login-antigravity-cli-subscription'));
    fireEvent.change(screen.getByTestId('add-login-name-antigravity-cli'), { target: { value: 'api' } });
    expect(screen.getByTestId('add-login-submit-antigravity-cli')).toBeDisabled();
    fireEvent.change(screen.getByTestId('add-login-name-antigravity-cli'), { target: { value: 'B' } });
    fireEvent.click(screen.getByTestId('add-login-submit-antigravity-cli'));
    await waitFor(() => expect(svc.addRuntimeAccount).toHaveBeenCalledWith({ runtime: 'antigravity-cli', name: 'b' }));
    expect(await screen.findByTestId('login-antigravity-cli@b')).toHaveTextContent('Not signed in');
    const panel = await screen.findByTestId('sign-in-antigravity-cli@b');
    expect(await within(panel).findByText('Waiting for you to finish on that page…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in Antigravity · b again' }));
    await waitFor(() => expect(svc.signInRuntimeAccount).toHaveBeenCalledWith('antigravity-cli', 'b'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Antigravity · b' }));
    await waitFor(() => expect(screen.queryByTestId('login-antigravity-cli@b')).not.toBeInTheDocument());
    expect(svc.removeRuntimeAccount).toHaveBeenCalledWith('antigravity-cli', 'b');
  });

  it('adds a Crewly Agent profile only with a model and a key, and never shows the key back', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.addRuntimeAccount.mockResolvedValue(makeState({ runtimeAccounts: [DS2] }));
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByTestId('add-login-crewly-agent'));
    fireEvent.click(screen.getByTestId('add-login-crewly-agent-api_key'));
    fireEvent.change(screen.getByTestId('add-login-name-crewly-agent'), { target: { value: 'ds2' } });
    expect(screen.getByTestId('add-login-submit-crewly-agent')).toBeDisabled();
    fireEvent.change(screen.getByTestId('add-login-model-crewly-agent'), { target: { value: 'deepseek/deepseek-chat' } });
    fireEvent.change(screen.getByTestId('add-login-key-crewly-agent'), { target: { value: 'sk-secret' } });
    fireEvent.click(screen.getByTestId('add-login-submit-crewly-agent'));
    await waitFor(() =>
      expect(svc.addRuntimeAccount).toHaveBeenCalledWith({ runtime: 'crewly-agent', name: 'ds2', apiKey: 'sk-secret', model: 'deepseek/deepseek-chat' }),
    );
    const row = await screen.findByTestId('login-crewly-agent@ds2');
    expect(row).toHaveTextContent('deepseek/deepseek-chat');
    expect(row).toHaveTextContent('API key');
    expect(document.body).not.toHaveTextContent('sk-secret');
  });
});
