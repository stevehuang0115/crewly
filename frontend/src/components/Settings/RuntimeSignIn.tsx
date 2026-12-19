/**
 * The sign-in of an account, right on the Runtimes page: the link to open,
 * the code to enter there, a box for a code to paste back (Claude's sign-in
 * asks for one), and how it is going. Started from this page, the sign-in
 * is not sent to Slack.
 *
 * @module components/Settings/RuntimeSignIn
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, Loader2 } from 'lucide-react';
import { Button } from '@crewly/ui';
import { runtimeFallbackService, type LoginProgress } from '../../services/runtime-fallback.service';

/** How often the page asks how the sign-in is going. */
export const SIGN_IN_POLL_MS = 2000;

/** States after which the sign-in will not change again. */
const ENDED: ReadonlyArray<LoginProgress['state']> = ['succeeded', 'failed', 'timed_out', 'cancelled'];

/** Props for {@link RuntimeSignIn}. */
export interface RuntimeSignInProps {
  /** `claude-code`, `codex-cli` or `antigravity-cli` */
  runtime: string;
  /** Account being signed in */
  account: string;
  /** The account's name as the owner reads it ("Codex · work") */
  label: string;
  /** Called once the sign-in succeeded (reload the logins) */
  onSignedIn: () => void;
  /** Close the panel */
  onClose: () => void;
  /** Poll interval (tests) */
  pollMs?: number;
}

/**
 * The sign-in panel of one account.
 *
 * @param props - Account, and what to do when it ends
 * @returns The panel
 */
export const RuntimeSignIn: React.FC<RuntimeSignInProps> = ({ runtime, account, label, onSignedIn, onClose, pollMs = SIGN_IN_POLL_MS }) => {
  const [progress, setProgress] = useState<LoginProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState(false);
  const told = useRef(false);

  const take = useCallback(
    (next: LoginProgress) => {
      setProgress(next);
      if (next.state === 'succeeded' && !told.current) {
        told.current = true;
        onSignedIn();
      }
    },
    [onSignedIn],
  );

  const ended = progress !== null && ENDED.includes(progress.state);
  useEffect(() => {
    if (ended) return undefined;
    let stop = false;
    const read = async (): Promise<void> => {
      try {
        const next = await runtimeFallbackService.loginStatus(runtime, account);
        if (!stop) {
          take(next);
          setError(null);
        }
      } catch (err) {
        if (!stop) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void read();
    const timer = window.setInterval(() => void read(), pollMs);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [runtime, account, pollMs, ended, take]);

  const sendCode = async (): Promise<void> => {
    const typed = code.trim();
    if (!typed) return;
    setSending(true);
    try {
      take(await runtimeFallbackService.submitLoginCode(runtime, account, typed));
      setCode('');
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const cancel = async (): Promise<void> => {
    try {
      await runtimeFallbackService.cancelLogin(runtime, account);
    } catch {
      // Closing is what the owner asked for; a failed cancel times out by itself.
    }
    onClose();
  };

  const copyCode = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // The browser refused the clipboard; the code is on screen.
    }
  };

  const state = progress?.state ?? 'starting';
  const waiting = state === 'starting' || state === 'none' || (state === 'awaiting_user' && !progress?.url);

  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-primary/40 bg-bg p-3"
      aria-label={`Sign in ${label}`}
      data-testid={`sign-in-${runtime}@${account}`}
    >
      <div className="flex items-center gap-2">
        <h4 className="min-w-0 flex-1 truncate text-sm font-semibold text-text">Sign in {label}</h4>
        {!ended && (
          <Button type="button" size="sm" variant="ghost" onClick={() => void cancel()} data-testid="sign-in-cancel">
            Cancel
          </Button>
        )}
        {ended && (
          <Button type="button" size="sm" variant="ghost" onClick={onClose} data-testid="sign-in-close">
            Close
          </Button>
        )}
      </div>

      {waiting && !ended && (
        <p className="flex items-center gap-2 text-[13px] text-text-2" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          Starting the sign-in…
        </p>
      )}
      {waiting && !ended && progress?.screen && (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px] text-text-2" data-testid="sign-in-screen">
          {progress.screen}
        </pre>
      )}

      {!ended && progress?.url && (
        <ol className="flex flex-col gap-3 text-[13px] text-text-2">
          <li className="flex flex-col gap-1">
            <span>1. Open this page and sign in with that account:</span>
            <a
              href={progress.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 self-start break-all font-medium text-primary hover:underline"
              data-testid="sign-in-link"
            >
              {progress.url}
              <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
            </a>
          </li>
          {progress.userCode && (
            <li className="flex flex-col gap-1">
              <span>2. Enter this code there:</span>
              <span className="flex items-center gap-2">
                <code className="rounded bg-surface-2 px-2.5 py-1 font-mono text-lg font-semibold tracking-wider text-text" data-testid="sign-in-code">
                  {progress.userCode}
                </code>
                <button
                  type="button"
                  onClick={() => void copyCode(progress.userCode as string)}
                  className="rounded p-1.5 text-text-2 hover:bg-surface-2 hover:text-text"
                  aria-label={copied ? 'Copied' : 'Copy the code'}
                  data-testid="sign-in-copy"
                >
                  {copied ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
                </button>
              </span>
            </li>
          )}
          {progress.needsInput && (
            <li className="flex flex-col gap-1">
              <label htmlFor={`sign-in-code-${runtime}-${account}`}>2. Paste the code the page shows:</label>
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void sendCode();
                }}
              >
                <input
                  id={`sign-in-code-${runtime}-${account}`}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  className="min-w-0 flex-1 rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-sm text-text focus:border-primary focus:outline-none"
                  data-testid="sign-in-input"
                />
                <Button type="submit" size="sm" disabled={!code.trim() || sending} data-testid="sign-in-submit">
                  Send
                </Button>
              </form>
            </li>
          )}
          {!progress.needsInput && state === 'awaiting_user' && (
            <li className="flex items-center gap-2" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              Waiting for you to finish on that page…
            </li>
          )}
        </ol>
      )}

      {state === 'verifying' && (
        <p className="flex items-center gap-2 text-[13px] text-text-2" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          Checking the sign-in…
        </p>
      )}
      {progress?.message && state === 'awaiting_user' && (
        <p className="text-[13px] text-warning" role="alert" data-testid="sign-in-message">
          {progress.message}
        </p>
      )}
      {state === 'succeeded' && (
        <p className="flex items-center gap-2 text-[13px] text-success" role="status" data-testid="sign-in-done">
          <Check className="h-4 w-4" aria-hidden />
          Signed in. Agents can use {label} now.
        </p>
      )}
      {(state === 'failed' || state === 'timed_out') && (
        <p className="text-[13px] text-danger" role="alert" data-testid="sign-in-failed">
          {state === 'timed_out' ? 'The sign-in expired before it was finished. Sign in again for a new link.' : progress?.message || 'The sign-in did not finish.'}
        </p>
      )}
      {state === 'cancelled' && <p className="text-[13px] text-text-2" role="status">The sign-in was cancelled.</p>}
      {error && (
        <p className="text-[13px] text-danger" role="alert">
          {error}
        </p>
      )}
    </section>
  );
};
