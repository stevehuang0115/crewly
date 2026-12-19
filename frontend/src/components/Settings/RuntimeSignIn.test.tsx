import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { runtimeFallbackService, type LoginProgress } from '../../services/runtime-fallback.service';
import { RuntimeSignIn } from './RuntimeSignIn';

vi.mock('../../services/runtime-fallback.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/runtime-fallback.service')>()),
  runtimeFallbackService: { loginStatus: vi.fn(), submitLoginCode: vi.fn(), cancelLogin: vi.fn() },
}));

const svc = vi.mocked(runtimeFallbackService);
const view = (patch: Partial<LoginProgress>): LoginProgress => ({ state: 'awaiting_user', url: null, userCode: null, needsInput: false, message: null, screen: null, ...patch });

describe('RuntimeSignIn', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a device sign-in: the link and the code, which copies', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    svc.loginStatus.mockResolvedValue(view({ url: 'https://auth.openai.com/codex/device', userCode: '9W84-BR69M' }));
    render(<RuntimeSignIn runtime="codex-cli" account="work" label="Codex · work" onSignedIn={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByTestId('sign-in-code')).toHaveTextContent('9W84-BR69M');
    expect(screen.getByTestId('sign-in-link')).toHaveAttribute('target', '_blank');
    expect(screen.queryByTestId('sign-in-input')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('sign-in-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('9W84-BR69M'));
  });

  it('tells the page once when it signs in, and stops asking', async () => {
    const onSignedIn = vi.fn();
    svc.loginStatus.mockResolvedValue(view({ state: 'succeeded' }));
    render(<RuntimeSignIn runtime="codex-cli" account="work" label="Codex · work" onSignedIn={onSignedIn} onClose={vi.fn()} pollMs={20} />);
    expect(await screen.findByTestId('sign-in-done')).toHaveTextContent('Signed in.');
    await new Promise((r) => setTimeout(r, 80));
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(svc.loginStatus).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sign-in-close')).toBeInTheDocument();
  });

  it('says when the link expired, and shows a rejected code', async () => {
    svc.loginStatus.mockResolvedValueOnce(view({ url: 'https://claude.ai/x', needsInput: true, message: 'That code was not accepted.' }));
    const { unmount } = render(<RuntimeSignIn runtime="claude-code" account="b" label="Claude Code · b" onSignedIn={vi.fn()} onClose={vi.fn()} pollMs={60_000} />);
    expect(await screen.findByTestId('sign-in-message')).toHaveTextContent('That code was not accepted.');
    unmount();
    svc.loginStatus.mockResolvedValue(view({ state: 'timed_out' }));
    render(<RuntimeSignIn runtime="claude-code" account="b" label="Claude Code · b" onSignedIn={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByTestId('sign-in-failed')).toHaveTextContent('expired');
  });
});
