/**
 * KeySyncCard: the "Key sync" block at the top of Settings -> API keys
 * (CREW-1394, specs/2026-12-02-settings-key-sync-ui.md).
 *
 * Shows the state of key sync on this machine and lets the owner turn it on,
 * approve a new machine by typing the fingerprint shown on THAT machine's
 * screen, reject, remove a machine and turn it off. It never renders a key
 * value, and never renders a waiting machine's fingerprint (the page holds it
 * only to compare what the owner typed).
 *
 * @module components/Settings/KeySyncCard
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from '@crewly/ui/Alert';
import { Button } from '@crewly/ui/Button';
import { keysyncService, KeysyncApiError, type KeysyncMachine, type KeysyncStatus } from '../../services/keysync.service';
import { fingerprintMatches, plainError } from './keysync-text';

/** How often the card refreshes while the tab is open. */
const STATUS_POLL_MS = 10_000;

/** Display names for the provider rotate checklist. */
const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
  deepseek: 'DeepSeek',
};

export interface KeySyncCardProps {
  /** Providers that currently have a saved key (for the rotate checklist on remove). */
  providersWithKeys: string[];
}

/** Short "2 min ago" text. */
function ago(iso: string | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

/**
 * The card.
 *
 * @param props - See {@link KeySyncCardProps}
 * @returns The Key sync block
 */
export const KeySyncCard: React.FC<KeySyncCardProps> = ({ providersWithKeys }) => {
  const [status, setStatus] = useState<KeysyncStatus | null>(null);
  const [notSignedIn, setNotSignedIn] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [mismatch, setMismatch] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await keysyncService.status());
      setNotSignedIn(false);
      setLoadError(null);
    } catch (err) {
      if (err instanceof KeysyncApiError && err.status === 409) setNotSignedIn(true);
      else setLoadError('Could not read key sync status.');
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), STATUS_POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  /** Run an action, refresh, and move focus back to the heading. */
  const act = async (job: () => Promise<KeysyncStatus>, done?: string): Promise<boolean> => {
    setBusy(true);
    setMismatch(null);
    try {
      setStatus(await job());
      if (done) setNotice(done);
      heading.current?.focus();
      return true;
    } catch (err) {
      if (err instanceof KeysyncApiError && err.status === 409) setNotSignedIn(true);
      else setLoadError(plainError(err instanceof Error ? err.message : ''));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (notSignedIn) {
    return (
      <section className="rounded-lg border border-border-soft p-4" data-testid="keysync-card" aria-labelledby="keysync-heading">
        <h3 id="keysync-heading" ref={heading} tabIndex={-1} className="text-[15px] font-semibold text-text">Key sync</h3>
        <p className="mt-1 text-[13px] text-text-2" data-testid="keysync-signin">Sign in to Crewly Cloud first.</p>
        <a className="mt-2 inline-block text-[13px] text-primary underline" href="/settings?tab=cloud" data-testid="keysync-signin-link">Sign in</a>
      </section>
    );
  }

  if (!status) {
    return (
      <section className="rounded-lg border border-border-soft p-4" data-testid="keysync-card" aria-labelledby="keysync-heading">
        <h3 id="keysync-heading" ref={heading} tabIndex={-1} className="text-[15px] font-semibold text-text">Key sync</h3>
        <p className="mt-1 text-[13px] text-text-3" role={loadError ? 'alert' : undefined} data-testid="keysync-loading">{loadError ?? 'Loading…'}</p>
      </section>
    );
  }

  const byId = new Map(status.machines.map((m) => [m.machineId, m]));
  const orphaned = new Set(status.approvedByRemoved);
  const pending = status.machines.filter((m) => m.state === 'pending' && !orphaned.has(m.machineId));
  const badge = { off: 'Off', waiting: 'Waiting', active: 'On', 'circle-changed': 'Stopped', revoked: 'Removed' }[status.state];
  const checklist = providersWithKeys.filter((p) => PROVIDER_LABELS[p]);

  const approve = async (m: KeysyncMachine): Promise<void> => {
    const value = typed[m.machineId] ?? '';
    if (!fingerprintMatches(value, m.fingerprint)) {
      setMismatch(m.machineId);
      return;
    }
    if (await act(() => keysyncService.approve(m.machineId, value), `${m.deviceName} approved. Your keys are on their way to it.`)) {
      setTyped((t) => ({ ...t, [m.machineId]: '' }));
    }
  };

  const pendingBox = (m: KeysyncMachine): React.ReactNode => (
    <form
      key={m.machineId}
      className="mt-3 rounded-md border border-warning/40 bg-warning-soft p-3"
      data-testid={`keysync-pending-${m.machineId}`}
      onSubmit={(e) => { e.preventDefault(); void approve(m); }}
    >
      <p className="text-[13px] font-semibold text-text">A machine wants to join</p>
      <p className="text-[13px] text-text-2">{m.deviceName}{m.lastSeenAt ? ` · first seen ${ago(m.lastSeenAt)}` : ''}</p>
      <label htmlFor={`keysync-fp-${m.machineId}`} className="mt-2 block text-[13px] text-text">
        Type the fingerprint shown on the new machine&apos;s screen ({m.deviceName})
      </label>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <input
          id={`keysync-fp-${m.machineId}`}
          data-testid="keysync-approve-input"
          className="rounded border border-border bg-surface px-2 py-1 font-mono text-[13px]"
          autoComplete="off"
          spellCheck={false}
          placeholder="____-____-____-____"
          value={typed[m.machineId] ?? ''}
          aria-invalid={mismatch === m.machineId}
          aria-describedby={mismatch === m.machineId ? `keysync-mismatch-${m.machineId}` : undefined}
          onChange={(e) => { setTyped((t) => ({ ...t, [m.machineId]: e.target.value })); setMismatch(null); }}
        />
        <Button type="submit" size="sm" data-testid="keysync-approve" disabled={busy || !fingerprintMatches(typed[m.machineId] ?? '', m.fingerprint)}>Approve</Button>
        <Button type="button" size="sm" variant="secondary" data-testid="keysync-reject" disabled={busy} onClick={() => void act(() => keysyncService.reject(m.machineId), `${m.deviceName} rejected. It cannot ask again for 24 hours.`)}>Reject</Button>
      </div>
      {mismatch === m.machineId && (
        <p id={`keysync-mismatch-${m.machineId}`} role="alert" className="mt-2 text-[13px] text-danger" data-testid="keysync-mismatch">
          That does not match. Do not approve. Reject this machine if you did not just turn on key sync on it.
        </p>
      )}
    </form>
  );

  return (
    <section className="rounded-lg border border-border-soft p-4" data-testid="keysync-card" aria-labelledby="keysync-heading">
      <div className="flex items-start justify-between gap-3">
        <h3 id="keysync-heading" ref={heading} tabIndex={-1} className="text-[15px] font-semibold text-text">Key sync</h3>
        <span className="rounded bg-surface-2 px-2 py-0.5 text-[12px] text-text-2" data-testid="keysync-state">{badge}</span>
      </div>

      <div aria-live="polite" className="sr-only" data-testid="keysync-live">{notice ?? ''}</div>
      {notice && <p className="mt-2 text-[13px] text-text-2" data-testid="keysync-notice">{notice}</p>}

      {status.state === 'off' && (
        <div className="mt-2 space-y-2 text-[13px] text-text-2">
          <p>Use the same provider keys (Anthropic, OpenAI, Gemini, DeepSeek) on all your machines. Keys are encrypted on this machine before they leave it. Crewly Cloud only carries encrypted data and cannot read your keys. Each new machine needs your approval.</p>
          <p>What travels: the keys in this tab. What does not: anything else in Settings, your chats, your files.</p>
          <Button size="sm" data-testid="keysync-turn-on" disabled={busy} onClick={() => void act(() => keysyncService.enable())}>Turn on key sync on this machine</Button>
        </div>
      )}

      {status.state === 'waiting' && status.circleHint === 'started-elsewhere' && (
        <div className="mt-2 text-[13px] text-text-2" data-testid="keysync-started-elsewhere">
          <p>Another machine already started key sync. Finish it there, or reset key sync for this account.</p>
          <p className="mt-1 text-text-3">To reset: run <code className="font-mono">crewly keysync leave</code> on every machine, then turn it on again.</p>
          <Button className="mt-2" size="sm" variant="secondary" data-testid="keysync-leave" disabled={busy} onClick={() => void act(() => keysyncService.leave())}>Cancel and turn off</Button>
        </div>
      )}

      {status.state === 'waiting' && status.circleHint !== 'started-elsewhere' && (
        <div className="mt-2 text-[13px] text-text-2" data-testid="keysync-waiting">
          <p>Waiting for approval from one of your other machines. Check that this fingerprint is the one shown on that machine:</p>
          <p className="my-2 font-mono text-[15px] text-text" data-testid="keysync-fingerprint">{status.fingerprint}</p>
          <p>On the other machine open Settings → API keys and approve this machine.</p>
          <Button className="mt-2" size="sm" variant="secondary" data-testid="keysync-leave" disabled={busy} onClick={() => void act(() => keysyncService.leave())}>Cancel and turn off</Button>
        </div>
      )}

      {status.state === 'circle-changed' && (
        <div className="mt-2 text-[13px]" data-testid="keysync-circle-changed">
          <Alert variant="error">
            This account&apos;s key sync group changed in a way this machine does not trust. Sync is stopped and nothing was sent or applied. If you did not expect this, turn off key sync on every machine and check Cloud sign-in.
          </Alert>
          <Button className="mt-2" size="sm" variant="secondary" data-testid="keysync-leave" disabled={busy} onClick={() => void act(() => keysyncService.leave())}>Turn off</Button>
        </div>
      )}

      {status.state === 'revoked' && (
        <div className="mt-2 text-[13px] text-text-2" data-testid="keysync-revoked">
          <p>This machine was removed from key sync. Your local keys were not touched. Turn on again to ask to join.</p>
          <Button className="mt-2" size="sm" data-testid="keysync-turn-on" disabled={busy} onClick={() => void act(() => keysyncService.leave().then(() => keysyncService.enable()))}>Turn on again</Button>
        </div>
      )}

      {status.state === 'active' && (
        <div className="mt-2 space-y-2 text-[13px] text-text-2">
          <p>This machine: <span className="font-mono text-text" data-testid="keysync-fingerprint">{status.fingerprint}</span> · Last sync: {ago(status.lastSyncAt)}</p>
          {status.lastUpdatedFrom && <p data-testid="keysync-updated-from">Last change from {status.lastUpdatedFrom.deviceName} {ago(status.lastUpdatedFrom.at)}</p>}
          {status.updatesMissing && (
            <p role="status" className="text-warning" data-testid="keysync-missing">Some updates did not arrive. This machine asked your other machines for a fresh copy; it usually fixes itself within a minute.</p>
          )}
          {status.replacedCount > 0 && (
            <p data-testid="keysync-replaced">{status.replacedCount} key(s) on this machine were replaced by your account&apos;s keys when it joined. The old values are kept for 7 days. To get them back run: <code className="font-mono">crewly keysync restore-replaced</code></p>
          )}

          {pending.map((m) => pendingBox(m))}
          {status.approvedByRemoved.map((id) => byId.get(id)).filter((m): m is KeysyncMachine => !!m).map((m) => (
            <div key={m.machineId} data-testid={`keysync-orphan-${m.machineId}`} className="mt-2 rounded-md border border-warning/40 bg-warning-soft p-3 text-[13px]">
              <p className="text-text">{m.deviceName} was approved by a machine that was removed, so this machine does not trust it yet.</p>
              <p className="text-text-2">If you recognise it: remove it here, then turn key sync on again on {m.deviceName} and approve it with its fingerprint. If you do not, remove it.</p>
              <Button className="mt-2" size="sm" variant="danger" disabled={busy} data-testid={`keysync-remove-${m.machineId}`} onClick={() => setRemoving(m.machineId)}>Remove {m.deviceName}</Button>
            </div>
          ))}

          <div>
            <p className="font-semibold text-text">Machines</p>
            <ul className="mt-1 space-y-1">
              {status.machines.filter((m) => m.state !== 'pending').map((m) => (
                <li key={m.machineId} className="flex flex-wrap items-center justify-between gap-2" data-testid={`keysync-machine-${m.machineId}`}>
                  <span>
                    <span className="text-text">{m.deviceName}</span>{' '}
                    {m.state === 'this-machine' ? `this machine${m.isGenesis ? ' · first' : ''}` : m.state === 'trusted' ? `trusted · seen ${ago(m.lastSeenAt)}` : 'removed'}
                  </span>
                  {m.state === 'trusted' && !m.isGenesis && (
                    <Button size="xs" variant="danger-ghost" disabled={busy} data-testid={`keysync-remove-${m.machineId}`} onClick={() => setRemoving(m.machineId)}>Remove</Button>
                  )}
                </li>
              ))}
            </ul>
          </div>

          {removing && byId.get(removing) && (
            <div role="dialog" aria-modal="false" aria-labelledby="keysync-remove-title" className="rounded-md border border-danger/40 p-3" data-testid="keysync-revoke-checklist">
              <p id="keysync-remove-title" className="font-semibold text-text">Remove {byId.get(removing)!.deviceName}?</p>
              <p>It will receive no new keys and cannot read future changes. It still holds the keys it already received. Remove it only after you also:</p>
              <ul className="mt-1 space-y-1">
                {(checklist.length > 0 ? checklist : Object.keys(PROVIDER_LABELS)).map((p) => (
                  <li key={p}><label><input type="checkbox" /> Rotate the {PROVIDER_LABELS[p]} key at the provider</label></li>
                ))}
              </ul>
              <div className="mt-2 flex gap-2">
                <Button size="sm" variant="secondary" onClick={() => setRemoving(null)}>Cancel</Button>
                <Button size="sm" variant="danger" disabled={busy} data-testid="keysync-remove-confirm" onClick={() => { const m = byId.get(removing)!; void act(() => keysyncService.revoke(m.machineId), `${m.deviceName} removed. Rotate the keys listed above; the new values will sync to your other machines.`).then(() => setRemoving(null)); }}>Remove {byId.get(removing)!.deviceName}</Button>
              </div>
            </div>
          )}

          <div className="flex gap-2">
            <Button size="sm" variant="secondary" disabled={busy} data-testid="keysync-sync" onClick={() => void act(() => keysyncService.sync())}>Sync now</Button>
            <Button size="sm" variant="secondary" disabled={busy} data-testid="keysync-leave" onClick={() => setConfirmOff(true)}>Turn off on this machine</Button>
          </div>
          {confirmOff && (
            <div role="dialog" aria-modal="false" aria-labelledby="keysync-off-title" className="rounded-md border border-border p-3" data-testid="keysync-off-confirm">
              <p id="keysync-off-title" className="font-semibold text-text">Stop syncing on this machine?</p>
              <p>Your local keys stay as they are. Other machines keep syncing without this one.</p>
              <div className="mt-2 flex gap-2">
                <Button size="sm" variant="secondary" onClick={() => setConfirmOff(false)}>Cancel</Button>
                <Button size="sm" variant="danger" disabled={busy} data-testid="keysync-off-yes" onClick={() => void act(() => keysyncService.leave()).then(() => setConfirmOff(false))}>Turn off</Button>
              </div>
            </div>
          )}
        </div>
      )}

      {status.lastError && status.state !== 'off' && (
        <p className="mt-2 text-[12px] text-text-3" data-testid="keysync-error">{plainError(status.lastError)}</p>
      )}
      {loadError && status && <p role="alert" className="mt-2 text-[12px] text-danger" data-testid="keysync-action-error">{loadError}</p>}
    </section>
  );
};
