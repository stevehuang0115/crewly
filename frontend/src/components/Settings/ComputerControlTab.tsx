/**
 * Settings › Computer control
 *
 * Sets up the two macOS switches agents need to use this Mac's mouse,
 * keyboard and screen. Each step opens System Settings on the right page,
 * shows which app to switch on, and turns to "On" by itself. A short test
 * then checks that it works; it clicks nothing.
 *
 * macOS gives the switches to the app that started Crewly (Terminal, iTerm),
 * so that is the name shown, read from the backend.
 *
 * @module components/Settings/ComputerControlTab
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { Alert, Badge, Button } from '@crewly/ui';
import {
  computerControlService,
  type ComputerControlStatus,
  type ComputerControlTest,
  type DesktopPermission,
} from '../../services/computer-control.service';

/** How often the page re-reads the switches while it waits for one. */
export const COMPUTER_CONTROL_POLL_MS = 2000;

/** Remembers that the test passed, so a reload does not ask for it again. */
export const COMPUTER_CONTROL_TESTED_KEY = 'crewly.computerControl.tested';

/** The two switch steps. */
const SWITCHES: ReadonlyArray<{ permission: DesktopPermission; title: string; pane: string; why: string }> = [
  { permission: 'accessibility', title: 'Accessibility', pane: 'Accessibility', why: 'Lets agents click, type and read the buttons in a window.' },
  { permission: 'screen-recording', title: 'Screen Recording', pane: 'Screen & System Audio Recording', why: 'Lets agents see the screen.' },
];

/** Props for {@link ComputerControlTab}. */
export interface ComputerControlTabProps {
  /** Poll interval (tests) */
  pollMs?: number;
}

/** Number or tick of a step. */
const StepMark: React.FC<{ n: number; done: boolean; active: boolean }> = ({ n, done, active }) => (
  <span
    aria-hidden
    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
      done ? 'bg-success/15 text-success' : active ? 'bg-primary text-white' : 'bg-surface-2 text-text-2'
    }`}
  >
    {done ? <Check className="h-4 w-4" /> : n}
  </span>
);

/** The row to find in System Settings, drawn. */
const SettingsRow: React.FC<{ pane: string; app: string }> = ({ pane, app }) => (
  <div className="flex max-w-md flex-col gap-2 rounded-lg border border-border bg-bg p-3" aria-hidden data-testid="settings-row-picture">
    <span className="text-xs text-text-3">System Settings › Privacy &amp; Security › {pane}</span>
    <span className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-text-3">
      <span className="h-5 w-5 rounded bg-surface-2" />
      <span className="flex-1">Other app</span>
      <span className="h-5 w-9 rounded-full bg-surface-2" />
    </span>
    <span className="flex items-center gap-2.5 rounded-md border border-primary bg-surface-2 px-2.5 py-2">
      <span className="h-5 w-5 rounded border border-border bg-bg" />
      <span className="flex-1 font-semibold text-text">{app}</span>
      <span className="relative h-5 w-9 rounded-full bg-success">
        <span className="absolute right-0.5 top-0.5 h-4 w-4 rounded-full bg-white" />
      </span>
    </span>
  </div>
);

/**
 * The Computer control tab.
 *
 * @param props - Poll interval (tests)
 * @returns The setup page
 */
export const ComputerControlTab: React.FC<ComputerControlTabProps> = ({ pollMs = COMPUTER_CONTROL_POLL_MS }) => {
  const [status, setStatus] = useState<ComputerControlStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waitingFor, setWaitingFor] = useState<ReadonlySet<DesktopPermission>>(new Set());
  const [opening, setOpening] = useState<DesktopPermission | null>(null);
  const [openNote, setOpenNote] = useState<string | null>(null);
  const [test, setTest] = useState<ComputerControlTest | null>(null);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(COMPUTER_CONTROL_TESTED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const alive = useRef(true);

  const rememberTested = useCallback((value: boolean) => {
    setTested(value);
    try {
      if (value) window.localStorage.setItem(COMPUTER_CONTROL_TESTED_KEY, '1');
      else window.localStorage.removeItem(COMPUTER_CONTROL_TESTED_KEY);
    } catch {
      // Private mode: the test is simply offered again after a reload.
    }
  }, []);

  const read = useCallback(async (): Promise<void> => {
    try {
      const next = await computerControlService.status();
      if (!alive.current) return;
      setStatus(next);
      setError(null);
      setWaitingFor((prev) => {
        const still = new Set([...prev].filter((p) => !(p === 'accessibility' ? next.accessibility : next.screenRecording)));
        return still.size === prev.size ? prev : still;
      });
      // A switch that went off again means the last test no longer says anything.
      if (!next.accessibility || !next.screenRecording) rememberTested(false);
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [rememberTested]);

  useEffect(() => {
    alive.current = true;
    void read();
    return () => {
      alive.current = false;
    };
  }, [read]);

  // While a step waits for the owner in System Settings, keep looking.
  const waiting = waitingFor.size > 0;
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = window.setInterval(() => void read(), pollMs);
    return () => window.clearInterval(timer);
  }, [waiting, pollMs, read]);

  // Coming back from System Settings: look right away.
  useEffect(() => {
    const onFocus = (): void => void read();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [read]);

  const open = async (permission: DesktopPermission): Promise<void> => {
    setOpening(permission);
    setOpenNote(null);
    setWaitingFor((prev) => new Set(prev).add(permission));
    try {
      const result = await computerControlService.openSettings(permission);
      if (!result.opened) setOpenNote('System Settings did not open. Open it yourself: Privacy & Security, then the page named below.');
    } catch (err) {
      setOpenNote(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(null);
    }
  };

  const runTest = async (): Promise<void> => {
    setTesting(true);
    setTest(null);
    try {
      const result = await computerControlService.runTest();
      setTest(result);
      rememberTested(result.ok);
    } catch (err) {
      setTest({ ok: false, checks: [{ id: 'screenshot', ok: false, detail: err instanceof Error ? err.message : String(err) }] });
      rememberTested(false);
    } finally {
      setTesting(false);
    }
  };

  if (!status) {
    return (
      <div className="max-w-5xl" data-testid="computer-control">
        {error ? (
          <Alert variant="error">{error}</Alert>
        ) : (
          <p className="flex items-center gap-2 text-sm text-text-2" role="status">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            Checking this computer…
          </p>
        )}
      </div>
    );
  }

  if (!status.supported) {
    return (
      <div className="max-w-3xl space-y-3" data-testid="computer-control">
        <h2 className="text-lg font-semibold text-text">Computer control</h2>
        <Alert variant="info" data-testid="computer-control-unsupported">
          Computer control is macOS only for now. On this computer agents can still use the browser tools.
        </Alert>
      </div>
    );
  }

  const appKnown = status.grantTo.name !== null;
  const app = status.grantTo.name ?? 'the app you started Crewly from';
  const on = (p: DesktopPermission): boolean => (p === 'accessibility' ? status.accessibility : status.screenRecording);
  const bothOn = status.accessibility && status.screenRecording;
  const testPassed = bothOn && (test ? test.ok : tested);
  const doneCount = Number(status.accessibility) + Number(status.screenRecording) + Number(testPassed);
  const ready = doneCount === 3;
  const next = !status.accessibility ? 'Next: turn on Accessibility.' : !status.screenRecording ? 'Next: turn on Screen Recording.' : 'Next: run the test.';
  const sawNoScreen = test?.checks.some((c) => !c.ok && c.id === 'screenshot') ?? false;

  return (
    <div className="max-w-5xl space-y-6" data-testid="computer-control">
      <header className="space-y-1">
        <h2 className="text-lg font-semibold text-text">Computer control</h2>
        <p className="max-w-2xl text-sm text-text-2">
          Let agents use the mouse, keyboard and screen of this Mac. macOS needs you to turn on two switches. Crewly opens the right page for each one
          and checks it for you.
        </p>
      </header>

      {error && <Alert variant="error">{error}</Alert>}

      <div
        role="status"
        className={`flex flex-wrap items-center gap-3 rounded-lg border p-4 ${ready ? 'border-success/40 bg-success/5' : 'border-border bg-surface'}`}
        data-testid="computer-control-summary"
      >
        <div className="min-w-0 flex-1 basis-64">
          <p className="text-[15px] font-semibold text-text">{ready ? 'Ready. Agents can use this Mac.' : `${doneCount} of 3 steps done`}</p>
          <p className="text-[13px] text-text-2">
            {ready ? 'Ask an agent to do something on screen, for example "Move the invoices on the desktop into Finance".' : next}
          </p>
        </div>
        <div className="flex gap-1.5" aria-hidden>
          {[0, 1, 2].map((i) => (
            <span key={i} className={`h-1.5 w-9 rounded-full ${i < doneCount ? 'bg-success' : 'bg-surface-2'}`} />
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-start gap-6">
        <section aria-label="Setup steps" className="flex min-w-0 flex-[999_1_480px] flex-col gap-3">
          {SWITCHES.map((s, i) => {
            const isOn = on(s.permission);
            const isWaiting = !isOn && waitingFor.has(s.permission);
            return (
              <div
                key={s.permission}
                className={`flex flex-col gap-3 rounded-lg border bg-surface p-4 ${isOn ? 'border-success/40' : isWaiting ? 'border-primary' : 'border-border'}`}
                data-testid={`step-${s.permission}`}
              >
                <div className="flex items-start gap-3">
                  <StepMark n={i + 1} done={isOn} active={isWaiting} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-semibold text-text">{s.title}</h3>
                      <Badge variant={isOn ? 'success' : isWaiting ? 'warning' : 'default'} data-testid={`badge-${s.permission}`}>
                        {isOn ? 'On' : isWaiting ? 'Waiting for you' : 'Off'}
                      </Badge>
                    </div>
                    <p className="text-[13px] text-text-2">{s.why}</p>
                  </div>
                </div>

                {!isOn && !isWaiting && (
                  <div className="flex flex-wrap items-center gap-3 pl-10">
                    <Button type="button" onClick={() => void open(s.permission)} disabled={opening !== null} data-testid={`open-${s.permission}`}>
                      Open {s.pane} settings
                    </Button>
                    <span className="text-[13px] text-text-3">Opens System Settings on the right page.</span>
                  </div>
                )}

                {isWaiting && (
                  <div className="flex flex-col gap-2.5 pl-10">
                    <p className="text-sm text-text" data-testid={`waiting-${s.permission}`}>
                      System Settings is open. Turn on <strong>{app}</strong> in the list. This card updates by itself.
                    </p>
                    <SettingsRow pane={s.pane} app={appKnown ? app : 'Terminal, iTerm…'} />
                    {openNote && (
                      <p className="text-[13px] text-warning" role="alert">
                        {openNote}
                      </p>
                    )}
                    <p className="text-[13px] text-text-3">
                      {appKnown
                        ? `Why ${app}? Crewly was started from ${app}, and macOS gives the switch to the app that started it.`
                        : 'macOS gives the switch to the app that started Crewly, for example Terminal or iTerm. Crewly could not tell which one it was this time.'}{' '}
                      Not in the list? Use the + button under it and pick the app.
                    </p>
                    <div>
                      <Button type="button" variant="secondary" size="sm" onClick={() => void open(s.permission)} disabled={opening !== null} data-testid={`reopen-${s.permission}`}>
                        Open it again
                      </Button>
                    </div>
                  </div>
                )}

                {isOn && <p className="pl-10 text-[13px] text-text-2">On for {app}.</p>}
              </div>
            );
          })}

          <div
            className={`flex flex-col gap-3 rounded-lg border bg-surface p-4 ${testPassed ? 'border-success/40' : bothOn ? 'border-primary' : 'border-border'}`}
            data-testid="step-test"
          >
            <div className="flex items-start gap-3">
              <StepMark n={3} done={testPassed} active={bothOn && !testPassed} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-semibold text-text">Test it</h3>
                  <Badge variant={testPassed ? 'success' : bothOn ? 'primary' : 'default'} data-testid="badge-test">
                    {testPassed ? 'Works' : bothOn ? 'Ready' : 'Later'}
                  </Badge>
                </div>
                <p className="text-[13px] text-text-2">A short check. It only looks at the screen and moves the pointer; it clicks nothing.</p>
              </div>
            </div>
            {!bothOn && <p className="pl-10 text-[13px] text-text-3">Finish steps 1 and 2 first.</p>}
            {bothOn && (
              <div className="pl-10">
                <Button type="button" variant={testPassed ? 'secondary' : 'primary'} onClick={() => void runTest()} disabled={testing} data-testid="run-test">
                  {testing ? 'Testing…' : testPassed ? 'Run the test again' : 'Run the test'}
                </Button>
              </div>
            )}
            {test && (
              <ul className="flex flex-col gap-1.5 pl-10 text-sm" data-testid="test-results">
                {test.checks.map((c) => (
                  <li key={c.id} className="flex gap-2.5" data-testid={`check-${c.id}`}>
                    <span className={`shrink-0 font-bold ${c.ok ? 'text-success' : 'text-danger'}`}>{c.ok ? 'OK' : 'Failed'}</span>
                    <span className="text-text">{c.detail}</span>
                  </li>
                ))}
              </ul>
            )}
            {test && !test.ok && (
              <p className="pl-10 text-[13px] text-warning" role="alert" data-testid="test-help">
                {sawNoScreen
                  ? `If the Screen Recording switch is on and this still fails: quit ${app} and open it again, then start Crewly again and run the test. macOS applies that switch to an app only after it reopens. Agents stop while Crewly is closed, so do it when they are idle.`
                  : 'Fix what failed above, then run the test again.'}
              </p>
            )}
          </div>
        </section>

        <aside className="flex min-w-0 flex-[1_1_280px] flex-col gap-3">
          <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-surface p-4">
            <h3 className="text-[15px] font-semibold text-text">You stay in charge</h3>
            <ul className="flex list-disc flex-col gap-1.5 pl-4 text-[13px] text-text-2">
              <li>A bar shows on screen while an agent has control, with Pause and Stop.</li>
              <li>Move your mouse or press a key and it pauses.</li>
              <li>
                <span className="font-semibold text-text">⌃ ⌥ ⌘ .</span> stops everything, from any app.
              </li>
              <li>It asks you before it sends, deletes or pays.</li>
              <li>It never types into password fields.</li>
            </ul>
          </div>

          <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-surface p-4" data-testid="blocked-agents">
            <h3 className="text-[15px] font-semibold text-text">When an agent gets blocked</h3>
            {status.blocked.length === 0 ? (
              <p className="text-[13px] text-text-2">
                If a switch is off when an agent needs it, you get a message in Slack with a link to this page, and the agent shows here. After you turn the
                switch on, the agent retries by itself.
              </p>
            ) : (
              <>
                <ul className="flex flex-col gap-2">
                  {status.blocked.map((b) => (
                    <li key={`${b.agentSession}|${b.permission}`} className="rounded-md border border-border bg-bg p-2.5 text-[13px]" data-testid={`blocked-${b.agentSession}`}>
                      <p className="text-text">
                        <strong>{b.agentName}</strong> {b.permission === 'accessibility' ? "can't click or type" : "can't see the screen"}
                      </p>
                      <p className="text-text-2">
                        {b.permission === 'accessibility' ? 'Accessibility' : 'Screen Recording'} is off for {app}.{b.task ? ` Task: "${b.task}".` : ''}
                      </p>
                    </li>
                  ))}
                </ul>
                <p className="text-[13px] text-text-2">They retry by themselves once the switch is on.</p>
              </>
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-4">
            <h3 className="text-[15px] font-semibold text-text">Good to know</h3>
            <ul className="flex list-disc flex-col gap-1.5 pl-4 text-[13px] text-text-2">
              <li>The screen must be unlocked. Agents can&apos;t work on a locked Mac.</li>
              <li>While an agent has control you can&apos;t use the Mac at the same time. A spare Mac works best.</li>
              <li>You can turn both switches off again in System Settings at any time.</li>
              <li>If you start Crewly from a different app later, that app needs the switches too.</li>
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
};

export default ComputerControlTab;
