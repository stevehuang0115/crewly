import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { computerControlService, type ComputerControlStatus } from '../../services/computer-control.service';
import { ComputerControlTab, COMPUTER_CONTROL_TESTED_KEY } from './ComputerControlTab';

vi.mock('../../services/computer-control.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/computer-control.service')>()),
  computerControlService: { status: vi.fn(), openSettings: vi.fn(), runTest: vi.fn() },
}));

const svc = vi.mocked(computerControlService);
const state = (patch: Partial<ComputerControlStatus> = {}): ComputerControlStatus => ({
  supported: true,
  platform: 'darwin',
  accessibility: false,
  screenRecording: false,
  grantTo: { name: 'Terminal', source: 'ancestor' },
  blocked: [],
  ...patch,
});

describe('ComputerControlTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Its own storage: what the test runner provides differs between Node versions.
    const kept = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => kept.get(k) ?? null,
        setItem: (k: string, v: string) => void kept.set(k, v),
        removeItem: (k: string) => void kept.delete(k),
        clear: () => kept.clear(),
      },
    });
    svc.openSettings.mockResolvedValue({ opened: true, requested: true });
  });

  it('starts with both switches off and the first step next', async () => {
    svc.status.mockResolvedValue(state());
    render(<ComputerControlTab />);
    expect(await screen.findByTestId('computer-control-summary')).toHaveTextContent('0 of 3 steps done');
    expect(screen.getByTestId('computer-control-summary')).toHaveTextContent('Next: turn on Accessibility.');
    expect(screen.getByTestId('badge-accessibility')).toHaveTextContent('Off');
    expect(screen.getByTestId('badge-screen-recording')).toHaveTextContent('Off');
    expect(screen.queryByTestId('run-test')).not.toBeInTheDocument();
  });

  it('opens System Settings, names the real app, and turns On by itself', async () => {
    svc.status.mockResolvedValueOnce(state({ grantTo: { name: 'iTerm', source: 'ancestor' } }));
    svc.status.mockResolvedValueOnce(state({ grantTo: { name: 'iTerm', source: 'ancestor' } }));
    svc.status.mockResolvedValue(state({ accessibility: true, grantTo: { name: 'iTerm', source: 'ancestor' } }));
    render(<ComputerControlTab pollMs={20} />);
    fireEvent.click(await screen.findByTestId('open-accessibility'));
    expect(svc.openSettings).toHaveBeenCalledWith('accessibility');
    expect(await screen.findByTestId('waiting-accessibility')).toHaveTextContent('Turn on iTerm in the list');
    expect(screen.getByTestId('badge-accessibility')).toHaveTextContent('Waiting for you');
    expect(screen.getByTestId('settings-row-picture')).toHaveTextContent('iTerm');
    await waitFor(() => expect(screen.getByTestId('badge-accessibility')).toHaveTextContent('On'));
    expect(screen.getByTestId('computer-control-summary')).toHaveTextContent('1 of 3 steps done');
    expect(screen.queryByTestId('waiting-accessibility')).not.toBeInTheDocument();
  });

  it('stops asking once nothing is waiting', async () => {
    svc.status.mockResolvedValue(state({ accessibility: true, screenRecording: true }));
    render(<ComputerControlTab pollMs={20} />);
    await screen.findByTestId('run-test');
    await new Promise((r) => setTimeout(r, 100));
    expect(svc.status).toHaveBeenCalledTimes(1);
  });

  it('does not guess the app when the backend could not tell', async () => {
    svc.status.mockResolvedValue(state({ grantTo: { name: null, source: 'unknown' } }));
    render(<ComputerControlTab pollMs={60_000} />);
    fireEvent.click(await screen.findByTestId('open-screen-recording'));
    expect(await screen.findByTestId('waiting-screen-recording')).toHaveTextContent('Turn on the app you started Crewly from in the list');
    expect(screen.getByTestId('step-screen-recording')).toHaveTextContent('Crewly could not tell which one it was');
  });

  it('says so when System Settings did not open', async () => {
    svc.status.mockResolvedValue(state());
    svc.openSettings.mockResolvedValue({ opened: false, requested: false });
    render(<ComputerControlTab pollMs={60_000} />);
    fireEvent.click(await screen.findByTestId('open-accessibility'));
    expect(await screen.findByRole('alert')).toHaveTextContent('System Settings did not open');
  });

  it('runs the test, shows each line, and is ready when all pass', async () => {
    svc.status.mockResolvedValue(state({ accessibility: true, screenRecording: true }));
    svc.runTest.mockResolvedValue({
      ok: true,
      checks: [
        { id: 'screenshot', ok: true, detail: 'Took a screenshot (1512 × 982)' },
        { id: 'read-window', ok: true, detail: 'Read 42 controls in Finder' },
        { id: 'pointer', ok: true, detail: 'Moved the pointer and put it back' },
      ],
    });
    render(<ComputerControlTab />);
    expect(await screen.findByTestId('computer-control-summary')).toHaveTextContent('2 of 3 steps done');
    fireEvent.click(screen.getByTestId('run-test'));
    expect(await screen.findByTestId('check-read-window')).toHaveTextContent('OK');
    expect(screen.getByTestId('check-read-window')).toHaveTextContent('Read 42 controls in Finder');
    expect(screen.getByTestId('computer-control-summary')).toHaveTextContent('Ready. Agents can use this Mac.');
    expect(window.localStorage.getItem(COMPUTER_CONTROL_TESTED_KEY)).toBe('1');
    expect(screen.queryByTestId('test-help')).not.toBeInTheDocument();
  });

  it('a failed screenshot says to reopen the app, with its real name', async () => {
    svc.status.mockResolvedValue(state({ accessibility: true, screenRecording: true }));
    svc.runTest.mockResolvedValue({
      ok: false,
      checks: [
        { id: 'screenshot', ok: false, detail: 'The screenshot came back blank.' },
        { id: 'read-window', ok: true, detail: 'Read 42 controls in Finder' },
        { id: 'pointer', ok: true, detail: 'Moved the pointer and put it back' },
      ],
    });
    render(<ComputerControlTab />);
    fireEvent.click(await screen.findByTestId('run-test'));
    expect(await screen.findByTestId('check-screenshot')).toHaveTextContent('Failed');
    expect(screen.getByTestId('test-help')).toHaveTextContent('quit Terminal and open it again, then start Crewly again');
    expect(screen.getByTestId('computer-control-summary')).toHaveTextContent('2 of 3 steps done');
    expect(screen.queryByRole('button', { name: /restart/i })).not.toBeInTheDocument();
  });

  it('remembers a passed test, and forgets it when a switch goes off', async () => {
    window.localStorage.setItem(COMPUTER_CONTROL_TESTED_KEY, '1');
    svc.status.mockResolvedValue(state({ accessibility: true, screenRecording: true }));
    const { unmount } = render(<ComputerControlTab />);
    expect(await screen.findByTestId('computer-control-summary')).toHaveTextContent('Ready.');
    unmount();
    svc.status.mockResolvedValue(state({ accessibility: true, screenRecording: false }));
    render(<ComputerControlTab />);
    expect(await screen.findByTestId('computer-control-summary')).toHaveTextContent('1 of 3 steps done');
    expect(window.localStorage.getItem(COMPUTER_CONTROL_TESTED_KEY)).toBeNull();
  });

  it('lists agents waiting on a switch', async () => {
    svc.status.mockResolvedValue(
      state({ accessibility: true, blocked: [{ agentSession: 'lyra-1', agentName: 'Lyra', permission: 'screen-recording', task: 'Move the invoices', since: 1 }] }),
    );
    render(<ComputerControlTab />);
    const row = await screen.findByTestId('blocked-lyra-1');
    expect(row).toHaveTextContent("Lyra can't see the screen");
    expect(row).toHaveTextContent('Screen Recording is off for Terminal. Task: "Move the invoices".');
  });

  it('says macOS only on another computer, with no steps', async () => {
    svc.status.mockResolvedValue(state({ supported: false, platform: 'win32' }));
    render(<ComputerControlTab />);
    expect(await screen.findByTestId('computer-control-unsupported')).toHaveTextContent('Computer control is macOS only for now.');
    expect(screen.queryByTestId('step-accessibility')).not.toBeInTheDocument();
  });

  it('shows the server\'s sentence when the setup cannot be read', async () => {
    svc.status.mockRejectedValue(new Error('Only the owner can set up computer control.'));
    render(<ComputerControlTab />);
    expect(await screen.findByText('Only the owner can set up computer control.')).toBeInTheDocument();
  });
});
