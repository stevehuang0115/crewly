/**
 * Tests for KeySyncCard.
 *
 * @module components/Settings/KeySyncCard.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { KeySyncCard } from './KeySyncCard';
import { KeysyncApiError, type KeysyncStatus } from '../../services/keysync.service';

const svc = vi.hoisted(() => ({ status: vi.fn(), enable: vi.fn(), sync: vi.fn(), approve: vi.fn(), reject: vi.fn(), revoke: vi.fn(), leave: vi.fn() }));
vi.mock('../../services/keysync.service', async (orig) => ({ ...(await orig<typeof import('../../services/keysync.service')>()), keysyncService: svc }));

const NEW_FP = 'JJJJ-KKKK-LLLL-MMMM';
const base: KeysyncStatus = { state: 'active', fingerprint: 'AAAA-BBBB-CCCC-DDDD', machines: [], updatesMissing: false, replacedCount: 0, approvedByRemoved: [], circleHint: 'none' };
const me = { machineId: 'A', deviceName: 'Mac mini', state: 'this-machine' as const, fingerprint: 'AAAA-BBBB-CCCC-DDDD', isGenesis: true };
const trusted = { machineId: 'B', deviceName: 'MacBook', state: 'trusted' as const, fingerprint: 'EEEE-FFFF-GGGG-HHHH', isGenesis: false, lastSeenAt: new Date().toISOString() };
const waitingMachine = { machineId: 'C', deviceName: 'iMac', state: 'pending' as const, fingerprint: NEW_FP, isGenesis: false };

const show = async (s: KeysyncStatus, providers = ['openai']) => {
  svc.status.mockResolvedValue(s);
  render(<KeySyncCard providersWithKeys={providers} />);
  await waitFor(() => expect(screen.getByTestId('keysync-state')).toBeInTheDocument());
};

describe('KeySyncCard', () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => vi.useRealTimers());

  it('off: explains what travels and turns on', async () => {
    await show({ ...base, state: 'off' });
    expect(screen.getByTestId('keysync-state')).toHaveTextContent('Off');
    expect(screen.getByText(/cannot read your keys/)).toBeInTheDocument();
    svc.enable.mockResolvedValue({ ...base, machines: [{ ...me }] });
    fireEvent.click(screen.getByTestId('keysync-turn-on'));
    await waitFor(() => expect(svc.enable).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('keysync-state')).toHaveTextContent('On'));
  });

  it('not signed in to Cloud: only the sign-in prompt', async () => {
    svc.status.mockRejectedValue(new KeysyncApiError('Sign in', 409));
    render(<KeySyncCard providersWithKeys={[]} />);
    expect(await screen.findByTestId('keysync-signin')).toHaveTextContent('Sign in to Crewly Cloud first.');
    expect(screen.queryByTestId('keysync-turn-on')).toBeNull();
  });

  it('waiting: shows only this machine\'s own fingerprint and no machine list or approve', async () => {
    await show({ ...base, state: 'waiting', machines: [{ ...me, state: 'pending' as const }] });
    expect(screen.getByTestId('keysync-fingerprint')).toHaveTextContent('AAAA-BBBB-CCCC-DDDD');
    expect(screen.queryByTestId('keysync-approve')).toBeNull();
    expect(screen.queryByTestId('keysync-sync')).toBeNull();
  });

  it('another machine already started key sync', async () => {
    await show({ ...base, state: 'waiting', circleHint: 'started-elsewhere' });
    expect(screen.getByTestId('keysync-started-elsewhere')).toHaveTextContent('Another machine already started key sync. Finish it there, or reset key sync for this account.');
  });

  it('approve: the expected fingerprint is NOT in the page; Approve stays disabled until the typed value matches', async () => {
    await show({ ...base, machines: [me, trusted, waitingMachine] });
    expect(document.body.innerHTML).not.toContain(NEW_FP);
    expect(document.body.textContent).not.toContain('JJJJ');
    const input = screen.getByTestId('keysync-approve-input');
    const approve = screen.getByTestId('keysync-approve');
    expect(approve).toBeDisabled();
    fireEvent.change(input, { target: { value: 'JJJJ-KKKK-LLLL-MMMN' } });
    expect(approve).toBeDisabled();
    fireEvent.submit(input.closest('form')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('That does not match. Do not approve.');
    expect(svc.approve).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'jjjj kkkk llll mmmm' } });
    expect(approve).toBeEnabled();
    svc.approve.mockResolvedValue({ ...base, machines: [me, trusted, { ...waitingMachine, state: 'trusted' as const }] });
    fireEvent.submit(input.closest('form')!); // Enter in the box
    await waitFor(() => expect(svc.approve).toHaveBeenCalledWith('C', 'jjjj kkkk llll mmmm'));
    expect(await screen.findByTestId('keysync-notice')).toHaveTextContent('iMac approved.');
  });

  it('approve is reachable by keyboard and labelled: label for the input, real buttons, live region', async () => {
    await show({ ...base, machines: [me, waitingMachine] });
    expect(screen.getByLabelText(/Type the fingerprint shown on the new machine's screen/)).toBe(screen.getByTestId('keysync-approve-input'));
    expect(screen.getByTestId('keysync-approve').tagName).toBe('BUTTON');
    expect(screen.getByTestId('keysync-approve')).toHaveAttribute('type', 'submit');
    expect(screen.getByTestId('keysync-live')).toHaveAttribute('aria-live', 'polite');
  });

  it('reject asks the server and says it is blocked for 24 hours', async () => {
    await show({ ...base, machines: [me, waitingMachine] });
    svc.reject.mockResolvedValue({ ...base, machines: [me] });
    fireEvent.click(screen.getByTestId('keysync-reject'));
    await waitFor(() => expect(svc.reject).toHaveBeenCalledWith('C'));
    expect(await screen.findByTestId('keysync-notice')).toHaveTextContent('cannot ask again for 24 hours');
  });

  it('circle-changed: loud message, no Approve, Reject or pending list anywhere', async () => {
    await show({ ...base, state: 'circle-changed', machines: [me, waitingMachine] });
    expect(screen.getByTestId('keysync-circle-changed')).toHaveTextContent('Sync is stopped and nothing was sent or applied');
    expect(screen.queryByTestId('keysync-approve')).toBeNull();
    expect(screen.queryByTestId('keysync-reject')).toBeNull();
    expect(screen.queryByTestId('keysync-approve-input')).toBeNull();
    expect(screen.queryByTestId('keysync-pending-C')).toBeNull();
  });

  it('removed: says so and offers turning on again', async () => {
    await show({ ...base, state: 'revoked' });
    expect(screen.getByTestId('keysync-revoked')).toHaveTextContent('This machine was removed from key sync.');
    expect(screen.queryByTestId('keysync-approve')).toBeNull();
  });

  it('updates missing and last error are shown in plain words, never as codes', async () => {
    await show({ ...base, machines: [me], updatesMissing: true, lastError: 'send: 502 bad_gateway' });
    expect(screen.getByTestId('keysync-missing')).toHaveTextContent('Some updates did not arrive.');
    expect(screen.getByTestId('keysync-error')).toHaveTextContent('Could not reach Crewly Cloud, will retry.');
    expect(screen.getByTestId('keysync-card').textContent).not.toMatch(/502|bad_gateway/);
  });

  it('a machine approved by a removed machine: explains, offers Remove, no Approve box for it', async () => {
    await show({ ...base, machines: [me, { ...waitingMachine }], approvedByRemoved: ['C'] });
    expect(screen.getByTestId('keysync-orphan-C')).toHaveTextContent('iMac was approved by a machine that was removed');
    expect(screen.queryByTestId('keysync-approve-input')).toBeNull();
    expect(screen.getByTestId('keysync-remove-C')).toBeInTheDocument();
  });

  it('shows who changed a key last and the replaced-keys line naming the restore command', async () => {
    await show({ ...base, machines: [me], lastUpdatedFrom: { deviceName: 'MacBook', at: new Date().toISOString() }, replacedCount: 3 });
    expect(screen.getByTestId('keysync-updated-from')).toHaveTextContent('Last change from MacBook');
    expect(screen.getByTestId('keysync-replaced')).toHaveTextContent('crewly keysync restore-replaced');
  });

  it('remove lists only providers with a key, is a reminder not a gate, and calls revoke', async () => {
    await show({ ...base, machines: [me, trusted] }, ['anthropic', 'openai']);
    expect(screen.queryByTestId('keysync-remove-A')).toBeNull(); // this machine / first machine has no Remove
    fireEvent.click(screen.getByTestId('keysync-remove-B'));
    const box = screen.getByTestId('keysync-revoke-checklist');
    expect(box).toHaveTextContent('Rotate the Anthropic key at the provider');
    expect(box).toHaveTextContent('Rotate the OpenAI key at the provider');
    expect(box).not.toHaveTextContent('Gemini');
    svc.revoke.mockResolvedValue({ ...base, machines: [me] });
    fireEvent.click(screen.getByTestId('keysync-remove-confirm')); // not ticked: still allowed
    await waitFor(() => expect(svc.revoke).toHaveBeenCalledWith('B'));
    await waitFor(() => expect(screen.queryByTestId('keysync-revoke-checklist')).toBeNull());
  });

  it('turn off asks first, then leaves', async () => {
    await show({ ...base, machines: [me] });
    fireEvent.click(screen.getByTestId('keysync-leave'));
    expect(svc.leave).not.toHaveBeenCalled();
    svc.leave.mockResolvedValue({ ...base, state: 'off' });
    fireEvent.click(screen.getByTestId('keysync-off-yes'));
    await waitFor(() => expect(svc.leave).toHaveBeenCalled());
  });

  it('no key value reaches the page (negative control: a value placed in the status is not rendered by any field the card reads)', async () => {
    const SECRET = 'sk-PLACEHOLDER-NOT-A-KEY';
    await show({ ...base, machines: [{ ...me }, trusted], ...( { apiKeys: { global: { openai: SECRET } } } as object) } as KeysyncStatus);
    expect(document.body.textContent).not.toContain(SECRET);
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it('refreshes on an interval while open', async () => {
    vi.useFakeTimers();
    svc.status.mockResolvedValue({ ...base, state: 'off' });
    render(<KeySyncCard providersWithKeys={[]} />);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(svc.status.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
