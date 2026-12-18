/**
 * Tests for Settings › Runtimes › Fallback pieces, rendered together on one
 * shared draft the way the Runtimes tab uses them.
 *
 * @module components/Settings/RuntimeFallbackPanel.test
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AntigravityApiKeySection,
  ClaudeAccountsSection,
  FallbackOrderSection,
  OrcFollowsToggle,
  PerAgentOrderSection,
  RuntimeAccountsSection,
  RuntimeSmokeTest,
  formatResetTime,
  testableRuntimes,
} from './RuntimeFallbackPanel';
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
      <ClaudeAccountsSection fb={fb} />
      <RuntimeAccountsSection fb={fb} />
      <AntigravityApiKeySection fb={fb} />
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

  it('turns off trying the agent\'s own runtime first', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.updateSettings.mockImplementation(async (patch) => makeState({ settings: { ...makeState().settings, ...patch } }));
    render(<RuntimeFallbackPanel />);
    await screen.findByTestId('runtime-fallback-panel');
    const toggle = screen.getByLabelText("Try the agent's own runtime's other accounts first");
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId('runtime-fallback-save'));
    await waitFor(() => expect(svc.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ sameRuntimeFirst: false })));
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

  describe('more Claude Code accounts (#942)', () => {
    const B = { runtime: 'claude-code@b', label: 'Claude Code (b)', selectable: true, exhausted: false };
    const withB = (extra: Partial<RuntimeFallbackState> = {}) =>
      makeState({ runtimes: [...makeState().runtimes, B], claudeAccounts: [{ name: 'b', target: 'claude-code@b', signedIn: true }], ...extra });

    it('lists accounts and offers a signed-in one in the order', async () => {
      svc.getState.mockResolvedValue(withB());
      render(<RuntimeFallbackPanel />);
      const row = await screen.findByTestId('claude-account-b');
      expect(within(row).getByText('Signed in')).toBeInTheDocument();
      const add = screen.getByTestId('fallback-global-add') as HTMLSelectElement;
      expect(Array.from(add.options).map((o) => o.textContent)).toContain('Claude Code (b)');
      // Neutral ownership note; no claim about what a provider's terms say.
      const section = screen.getByTestId('claude-accounts');
      expect(section).toHaveTextContent('Add only Claude Code accounts that you own.');
      expect(section).not.toHaveTextContent(/terms/i);
    });

    it('adds an account and shows where the sign-in link went', async () => {
      svc.getState.mockResolvedValue(makeState());
      const next = { ...withB(), login: { account: 'b', target: 'claude-code@b', status: 'started', dmAvailable: true, next: 'The sign-in link is in your Slack DM.' } };
      svc.addClaudeAccount.mockResolvedValue(next);
      render(<RuntimeFallbackPanel />);
      const input = await screen.findByTestId('claude-account-name');
      const button = screen.getByTestId('claude-account-add');
      fireEvent.change(input, { target: { value: 'Bad Name' } });
      expect(button).toBeDisabled();
      fireEvent.change(input, { target: { value: ' B ' } });
      fireEvent.click(button);
      await waitFor(() => expect(svc.addClaudeAccount).toHaveBeenCalledWith('b'));
      expect(await screen.findByTestId('claude-account-notice')).toHaveTextContent('The sign-in link is in your Slack DM.');
      expect(await screen.findByTestId('claude-account-b')).toBeInTheDocument();
    });

    it('adds an account that runs on an API key: no sign-in, marked as billed per use', async () => {
      svc.getState.mockResolvedValue(makeState());
      svc.addClaudeAccount.mockClear();
      svc.setClaudeAccountApiKey.mockResolvedValue(withB({ claudeAccounts: [{ name: 'b', target: 'claude-code@b', signedIn: true, kind: 'api_key' }] }));
      render(<RuntimeFallbackPanel />);
      fireEvent.change(await screen.findByTestId('claude-account-name'), { target: { value: 'b' } });
      fireEvent.click(screen.getByTestId('claude-account-use-key'));
      const button = screen.getByTestId('claude-account-add');
      expect(button).toBeDisabled();
      fireEvent.change(screen.getByTestId('claude-account-api-key'), { target: { value: ' sk-ant-test ' } });
      fireEvent.click(button);
      await waitFor(() => expect(svc.setClaudeAccountApiKey).toHaveBeenCalledWith('b', 'sk-ant-test'));
      expect(svc.addClaudeAccount).not.toHaveBeenCalled();
      const row = await screen.findByTestId('claude-account-b');
      expect(within(row).getByText('API key (billed per use)')).toBeInTheDocument();
      expect(within(row).queryByLabelText('Sign in b again')).not.toBeInTheDocument();
      expect(screen.getByTestId('claude-account-notice')).toHaveTextContent('billed per use');
    });

    it('signs an account in again and removes one', async () => {
      svc.getState.mockResolvedValue(withB({ claudeAccounts: [{ name: 'b', target: 'claude-code@b', signedIn: false }] }));
      svc.signInClaudeAccount.mockResolvedValue({ ...withB(), login: { account: 'b', target: 'claude-code@b', status: 'started', dmAvailable: false, next: 'Slack is not connected.' } });
      svc.removeClaudeAccount.mockResolvedValue(makeState({ claudeAccounts: [] }));
      render(<RuntimeFallbackPanel />);
      const row = await screen.findByTestId('claude-account-b');
      expect(within(row).getByText('Not signed in')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Sign in b again' }));
      expect(await screen.findByTestId('claude-account-notice')).toHaveTextContent('Slack is not connected.');
      fireEvent.click(screen.getByRole('button', { name: 'Remove b' }));
      await waitFor(() => expect(screen.queryByTestId('claude-account-b')).not.toBeInTheDocument());
      expect(svc.removeClaudeAccount).toHaveBeenCalledWith('b');
    });

    it('does not offer an account in the runtime test (test Claude Code itself)', () => {
      expect(testableRuntimes([B, { runtime: 'claude-code', label: 'Claude Code', selectable: true, exhausted: false }]).map((r) => r.runtime)).toEqual(['claude-code']);
    });
  });
});

describe('AntigravityApiKeySection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getTeams.mockResolvedValue([] as never);
  });

  it('saves the key, clears the field, and shows that one is saved', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.setAntigravityApiKey.mockResolvedValue(makeState({ antigravityApiKey: true }));
    render(<RuntimeFallbackPanel />);
    const input = await screen.findByTestId('antigravity-api-key-input');
    expect(screen.getByTestId('antigravity-api-key-save')).toBeDisabled();
    fireEvent.change(input, { target: { value: ' AIza-test ' } });
    fireEvent.click(screen.getByTestId('antigravity-api-key-save'));
    await waitFor(() => expect(svc.setAntigravityApiKey).toHaveBeenCalledWith('AIza-test'));
    expect(await screen.findByTestId('antigravity-api-key-saved')).toBeInTheDocument();
    expect(screen.getByTestId('antigravity-api-key-input')).toHaveValue('');
    expect(screen.getByTestId('antigravity-api-key-notice')).toHaveTextContent('billed per use');
  });

  it('removes a saved key', async () => {
    svc.getState.mockResolvedValue(makeState({ antigravityApiKey: true }));
    svc.removeAntigravityApiKey.mockResolvedValue(makeState({ antigravityApiKey: false }));
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove the Gemini API key' }));
    await waitFor(() => expect(screen.queryByTestId('antigravity-api-key-saved')).not.toBeInTheDocument());
    expect(svc.removeAntigravityApiKey).toHaveBeenCalled();
  });
});

describe('RuntimeAccountsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getTeams.mockResolvedValue([] as never);
  });

  const AGY_B = { runtime: 'antigravity-cli', name: 'b', target: 'antigravity-cli@b', signedIn: false, kind: 'subscription' as const };
  const DS2 = { runtime: 'crewly-agent', name: 'ds2', target: 'crewly-agent@ds2', signedIn: true, kind: 'api_key' as const, model: 'deepseek/deepseek-chat' };

  it('adds an Antigravity account and shows where its sign-in link went', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.addRuntimeAccount.mockResolvedValue({
      ...makeState({ runtimeAccounts: [AGY_B] }),
      login: { account: 'b', target: 'antigravity-cli@b', status: 'started', dmAvailable: true, next: 'The sign-in link is in your Slack DM.' },
    });
    render(<RuntimeFallbackPanel />);
    fireEvent.change(await screen.findByTestId('runtime-account-name'), { target: { value: 'B' } });
    fireEvent.click(screen.getByTestId('runtime-account-add'));
    await waitFor(() => expect(svc.addRuntimeAccount).toHaveBeenCalledWith({ runtime: 'antigravity-cli', name: 'b' }));
    expect(await screen.findByTestId('runtime-account-antigravity-cli-b')).toHaveTextContent('Not signed in');
    expect(screen.getByTestId('runtime-account-notice')).toHaveTextContent('Slack DM');
  });

  it('adds a Crewly Agent profile only with a model and a key, and never shows the key back', async () => {
    svc.getState.mockResolvedValue(makeState());
    svc.addRuntimeAccount.mockResolvedValue(makeState({ runtimeAccounts: [DS2] }));
    render(<RuntimeFallbackPanel />);
    fireEvent.change(await screen.findByTestId('runtime-account-runtime'), { target: { value: 'crewly-agent' } });
    fireEvent.change(screen.getByTestId('runtime-account-name'), { target: { value: 'ds2' } });
    expect(screen.getByTestId('runtime-account-add')).toBeDisabled();
    fireEvent.change(screen.getByTestId('runtime-account-model'), { target: { value: 'deepseek/deepseek-chat' } });
    fireEvent.change(screen.getByTestId('runtime-account-api-key'), { target: { value: 'sk-secret' } });
    fireEvent.click(screen.getByTestId('runtime-account-add'));
    await waitFor(() =>
      expect(svc.addRuntimeAccount).toHaveBeenCalledWith({ runtime: 'crewly-agent', name: 'ds2', apiKey: 'sk-secret', model: 'deepseek/deepseek-chat' }),
    );
    const row = await screen.findByTestId('runtime-account-crewly-agent-ds2');
    expect(row).toHaveTextContent('deepseek/deepseek-chat');
    expect(row).toHaveTextContent('API key (billed per use)');
    expect(screen.getByTestId('runtime-account-api-key')).toHaveValue('');
  });

  it('signs an account in again and removes one', async () => {
    svc.getState.mockResolvedValue(makeState({ runtimeAccounts: [AGY_B] }));
    svc.signInRuntimeAccount.mockResolvedValue({
      ...makeState({ runtimeAccounts: [AGY_B] }),
      login: { account: 'b', target: 'antigravity-cli@b', status: 'started', dmAvailable: true, next: 'Link sent.' },
    });
    svc.removeRuntimeAccount.mockResolvedValue(makeState({ runtimeAccounts: [] }));
    render(<RuntimeFallbackPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in b (Antigravity CLI) again' }));
    await waitFor(() => expect(svc.signInRuntimeAccount).toHaveBeenCalledWith('antigravity-cli', 'b'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove b (Antigravity CLI)' }));
    await waitFor(() => expect(screen.queryByTestId('runtime-account-antigravity-cli-b')).not.toBeInTheDocument());
    expect(svc.removeRuntimeAccount).toHaveBeenCalledWith('antigravity-cli', 'b');
  });
});
