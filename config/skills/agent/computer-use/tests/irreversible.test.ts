/**
 * Computer Use: the owner says yes before something irreversible
 *
 * Pressing "Send", "Delete" or "Pay" is refused until the backend says the
 * owner approved it. These run the real execute.sh with nothing real behind
 * it: `osascript`, `screencapture`, `uname` and `curl` are stubs on PATH and
 * the perception helper is a script. No mouse, keyboard, screen or network is
 * touched.
 *
 * @module config/skills/agent/computer-use/tests/irreversible.test
 */

import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const EXECUTE_SH = join(__dirname, '..', 'execute.sh');

let sandbox: string;
let crewlyHome: string;
let stubBin: string;

/** Stand-in for the compiled perception helper. */
const PERCEIVE_STUB = `#!/usr/bin/env bash
echo "$*" >> "$CREWLY_HOME/perceive.log"
case "$1" in
  resolve) printf '{"success":true,"ref":"@e2","role":"%s","name":"%s","matches":true}\\n' "\${FAKE_ROLE:-AXButton}" "\${FAKE_NAME:-Save}" ;;
  at)
    if [ -n "\${FAKE_AT:-}" ]; then echo "$FAKE_AT"; else echo '{"success":false,"reason":"nothing_there"}'; fi ;;
  key-context) echo "\${FAKE_KEY_CONTEXT:-{\\"success\\":true,\\"app\\":\\"Notes\\",\\"focusedRole\\":\\"AXTextArea\\"\\}}" ;;
  press) echo '{"success":true,"action":"press","ref":"@e2"}' ;;
  snapshot)
    printf '{"app":"Mail"}' > "$CREWLY_HOME/desktop-refs.json"
    echo '{"success":true,"action":"snapshot","app":"Mail","count":0,"truncated":false,"elements":[]}' ;;
esac
`;

/** Answers the guard probes; any other script counts as "the action". */
const OSASCRIPT_STUB = `#!/usr/bin/env bash
case "$*" in
  *CGSSessionScreenIsLocked*) echo no ;;
  *AXIsProcessTrusted*) echo "\${FAKE_AX:-yes}" ;;
  *CGPreflightScreenCaptureAccess*) echo yes ;;
  *backingScaleFactor*) echo 1 ;;
  *CGEvent*|*keystroke*|*"key code"*) echo acted >> "$CREWLY_HOME/acted.log" ;;
  *) echo "" ;;
esac
`;

/** The backend: records the request, answers with FAKE_REPLY (or fails). */
const CURL_STUB = `#!/usr/bin/env bash
echo "$*" >> "$CREWLY_HOME/curl-args.log"
cat >> "$CREWLY_HOME/curl-body.log"
echo >> "$CREWLY_HOME/curl-body.log"
[ -n "\${FAKE_NO_BACKEND:-}" ] && exit 7
echo "\${FAKE_REPLY:-}"
`;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'cu-irreversible-test-'));
  crewlyHome = join(sandbox, 'crewly-home');
  stubBin = join(sandbox, 'bin');
  mkdirSync(join(crewlyHome, 'bin'), { recursive: true });
  mkdirSync(stubBin);
  const stubs: Record<string, string> = {
    uname: '#!/usr/bin/env bash\necho Darwin\n',
    osascript: OSASCRIPT_STUB,
    screencapture: '#!/usr/bin/env bash\necho frame > "${@: -1}"\n',
    sips: '#!/usr/bin/env bash\necho "  pixelWidth: 800"\n',
    curl: CURL_STUB,
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(stubBin, name), body);
    chmodSync(join(stubBin, name), 0o755);
  }
  // Written after the .swift source, so the skill does not try to rebuild it.
  writeFileSync(join(crewlyHome, 'bin', 'desktop-perceive'), PERCEIVE_STUB);
  chmodSync(join(crewlyHome, 'bin', 'desktop-perceive'), 0o755);
  writeFileSync(join(crewlyHome, 'desktop-refs.json'), '{"app":"Mail"}');
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/**
 * Run the skill once.
 *
 * @param input - Action input
 * @param env - Extra environment (the FAKE_* switches)
 * @returns Exit code and the parsed result
 */
function run(input: Record<string, unknown>, env: Record<string, string> = {}) {
  const result = spawnSync('bash', [EXECUTE_SH, JSON.stringify({ observe: false, ...input })], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH}`,
      CREWLY_HOME: crewlyHome,
      CREWLY_SESSION_NAME: 'computer-use-test-agent',
      CREWLY_AGENT_BADGE: '',
      CREWLY_DESKTOP_OWNER_PASS: '',
      CREWLY_DESKTOP_AUDIT_SHOTS: '0',
      CREWLY_DESKTOP_NO_BANNER: '1',
      CREWLY_DESKTOP_DRY_RUN: '0',
      CREWLY_API_URL: 'http://backend.test',
      ...env,
    },
  });
  const out = result.stdout.trim();
  let parsed: any = null;
  try {
    parsed = JSON.parse(out);
  } catch {
    parsed = null;
  }
  return { code: result.status, json: parsed, out, err: result.stderr };
}

/** Whether the mouse or keyboard was driven. */
function acted(): boolean {
  return existsSync(join(crewlyHome, 'acted.log'));
}

/** Whether the perception helper was told to press. */
function pressed(): boolean {
  const log = join(crewlyHome, 'perceive.log');
  return existsSync(log) && /^press /m.test(readFileSync(log, 'utf-8'));
}

/** Bodies sent to the backend. */
function asked(): Array<Record<string, string>> {
  const log = join(crewlyHome, 'curl-body.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf-8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

const reply = (state: string, extra: Record<string, unknown> = {}) => JSON.stringify({ success: true, data: { state, message: 'm', ...extra } });
const AT_SEND = JSON.stringify({ success: true, app: 'Mail', elements: [{ role: 'AXStaticText', name: '' }, { role: 'AXButton', name: 'Send' }] });

describe('computer-use: irreversible actions wait for the owner', () => {
  describe('what is held', () => {
    it('click-ref on a button named Send is refused and the owner is asked', () => {
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('pending', { id: 'desktop:1' }) });
      expect(r.code).toBe(1);
      expect(r.json).toMatchObject({ success: false, action: 'click-ref', reason: 'confirmation_required', asked: true, matched: 'send', target: 'click "Send"', app: 'Mail', confirmationId: 'desktop:1' });
      expect(pressed()).toBe(false);
      expect(acted()).toBe(false);
      const [body] = asked();
      expect(body).toMatchObject({ action: 'click-ref', target: 'click "Send"', where: 'Mail', matched: 'send' });
      expect(body.fingerprint).toMatch(/^[0-9a-f]{32}$/);
      expect(readFileSync(join(crewlyHome, 'curl-args.log'), 'utf-8')).toContain('http://backend.test/api/desktop/confirmations/check');
    });

    it('a coordinate click is named by what is under the point', () => {
      const r = run({ action: 'click', x: 300, y: 200 }, { FAKE_AT: AT_SEND, FAKE_REPLY: reply('pending') });
      expect(r.json).toMatchObject({ reason: 'confirmation_required', target: 'click "Send"', app: 'Mail' });
      expect(acted()).toBe(false);
    });

    it('click-text on the word itself', () => {
      const r = run({ action: 'click-text', target: 'Delete' }, { FAKE_REPLY: reply('pending') });
      expect(r.json).toMatchObject({ reason: 'confirmation_required', matched: 'delete', target: 'click "Delete"' });
      expect(acted()).toBe(false);
    });

    it.each([['发送'], ['删除'], ['支付'], ['Move to Trash'], ['Pay $20.00'], ['Place Order'], ['Resend']])('a button named %s', (name) => {
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: name, FAKE_REPLY: reply('pending') });
      expect(r.json?.reason).toBe('confirmation_required');
      expect(pressed()).toBe(false);
    });

    it('Return on a dialog whose default button says Delete', () => {
      const ctx = JSON.stringify({ success: true, app: 'Finder', focusedRole: 'AXButton', defaultButton: 'Delete' });
      const r = run({ action: 'key', key: 'return' }, { FAKE_KEY_CONTEXT: ctx, FAKE_REPLY: reply('pending') });
      expect(r.json).toMatchObject({ reason: 'confirmation_required', matched: 'delete', app: 'Finder' });
      expect(acted()).toBe(false);
    });

    it.each([['return'], ['Enter'], ['cmd+return']])('%s in a messaging app (it sends)', (key) => {
      const ctx = JSON.stringify({ success: true, app: 'Slack', focusedRole: 'AXTextArea' });
      const r = run({ action: 'key', key }, { FAKE_KEY_CONTEXT: ctx, FAKE_REPLY: reply('pending') });
      expect(r.json).toMatchObject({ reason: 'confirmation_required', matched: 'send', app: 'Slack' });
      expect(acted()).toBe(false);
    });

    it('⌘⇧D in Mail', () => {
      const ctx = JSON.stringify({ success: true, app: 'Mail', focusedRole: 'AXTextArea' });
      const r = run({ action: 'key', key: 'command+shift+d' }, { FAKE_KEY_CONTEXT: ctx, FAKE_REPLY: reply('pending') });
      expect(r.json?.reason).toBe('confirmation_required');
    });

    it('typing a line break into a messaging app', () => {
      const ctx = JSON.stringify({ success: true, app: 'WeChat', focusedRole: 'AXTextArea' });
      const r = run({ action: 'type', text: 'on my way\n' }, { FAKE_KEY_CONTEXT: ctx, FAKE_REPLY: reply('pending') });
      expect(r.json).toMatchObject({ reason: 'confirmation_required', matched: 'send' });
      expect(acted()).toBe(false);
    });
  });

  describe('what is not held', () => {
    it.each([['Save'], ["Don't Send"], ['Cancel'], ['不发送'], ['Sender'], ['Postpone']])('a button named %s goes through without asking', (name) => {
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: name });
      expect(r.code).toBe(0);
      expect(r.json).toMatchObject({ success: true, action: 'click-ref' });
      expect(pressed()).toBe(true);
      expect(asked()).toEqual([]);
    });

    it('a text field whose label says Send (clicking into it sends nothing)', () => {
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send to', FAKE_ROLE: 'AXTextField' });
      expect(r.code).toBe(0);
      expect(asked()).toEqual([]);
    });

    it('a click on a point with nothing readable under it', () => {
      const r = run({ action: 'click', x: 10, y: 10 });
      expect(r.code).toBe(0);
      expect(acted()).toBe(true);
      expect(asked()).toEqual([]);
    });

    it('a right click on Send (it opens a menu)', () => {
      const r = run({ action: 'click', x: 300, y: 200, button: 'right' }, { FAKE_AT: AT_SEND });
      expect(r.code).toBe(0);
      expect(asked()).toEqual([]);
    });

    it('Return in an ordinary app with no such default button', () => {
      const r = run({ action: 'key', key: 'return' });
      expect(r.code).toBe(0);
      expect(acted()).toBe(true);
      expect(asked()).toEqual([]);
    });

    it('Return in the search field of a messaging app', () => {
      const ctx = JSON.stringify({ success: true, app: 'Slack', focusedRole: 'AXSearchField' });
      const r = run({ action: 'key', key: 'return' }, { FAKE_KEY_CONTEXT: ctx });
      expect(r.code).toBe(0);
      expect(asked()).toEqual([]);
    });

    it('typing ordinary text into a messaging app', () => {
      const ctx = JSON.stringify({ success: true, app: 'Slack', focusedRole: 'AXTextArea' });
      const r = run({ action: 'type', text: 'on my way' }, { FAKE_KEY_CONTEXT: ctx });
      expect(r.code).toBe(0);
      expect(asked()).toEqual([]);
    });
  });

  describe('who can say yes', () => {
    it('goes through when the backend says the owner approved it', () => {
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('allowed') });
      expect(r.code).toBe(0);
      expect(r.json).toMatchObject({ success: true, action: 'click-ref' });
      expect(pressed()).toBe(true);
    });

    it.each([
      ['confirmed', { confirmed: true }],
      ['approved', { approved: true }],
      ['ownerPass', { ownerPass: 'anything' }],
      ['force', { force: true }],
    ])('an agent adding "%s" to its own call approves nothing', (_name, extra) => {
      const r = run({ action: 'click-ref', ref: '@e2', ...extra }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('pending') });
      expect(r.code).toBe(1);
      expect(r.json?.reason).toBe('confirmation_required');
      expect(pressed()).toBe(false);
      // Nothing from the input reaches the backend as a pass.
      expect(asked()[0]).not.toHaveProperty('ownerPass');
    });

    it('the pass of the owner\'s own action is sent to the backend, which decides', () => {
      run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('allowed'), CREWLY_DESKTOP_OWNER_PASS: 'tok-123' });
      expect(asked()[0]).toMatchObject({ ownerPass: 'tok-123' });
    });

    it('the same button gives the same fingerprint however it is clicked', () => {
      run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('pending') });
      run({ action: 'click', x: 300, y: 200 }, { FAKE_AT: AT_SEND, FAKE_REPLY: reply('pending') });
      const [a, b] = asked();
      expect(a.fingerprint).toBe(b.fingerprint);
    });

    it('a different button gives a different fingerprint', () => {
      run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('pending') });
      run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Delete', FAKE_REPLY: reply('pending') });
      const [a, b] = asked();
      expect(a.fingerprint).not.toBe(b.fingerprint);
    });
  });

  describe('when the answer is not yes', () => {
    it('says No when the owner said No', () => {
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('rejected', { id: 'desktop:9' }) });
      expect(r.code).toBe(1);
      expect(r.json).toMatchObject({ reason: 'confirmation_denied', confirmationId: 'desktop:9' });
      expect(pressed()).toBe(false);
    });

    it('stays refused when the owner cannot be asked', () => {
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('unavailable') });
      expect(r.json).toMatchObject({ reason: 'confirmation_required', asked: false });
      expect(r.json.message).toContain('request-human');
      expect(pressed()).toBe(false);
    });

    it.each([
      ['the backend is not running', { FAKE_NO_BACKEND: '1' }],
      ['the backend answers with something else', { FAKE_REPLY: '<html>502</html>' }],
      ['the backend answers with an unknown state', { FAKE_REPLY: JSON.stringify({ success: true, data: { state: 'whatever' } }) }],
    ])('stays refused when %s', (_name, env) => {
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', ...env });
      expect(r.code).toBe(1);
      expect(r.json).toMatchObject({ reason: 'confirmation_required', asked: false });
      expect(pressed()).toBe(false);
    });

    it('a dry run reports the refusal without asking anyone', () => {
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', CREWLY_DESKTOP_DRY_RUN: '1' });
      expect(r.json).toMatchObject({ reason: 'confirmation_required', asked: false, dryRun: true });
      expect(asked()).toEqual([]);
    });

    it('does not take the desktop lock while the owner decides', () => {
      run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('pending') });
      expect(existsSync(join(crewlyHome, 'desktop.lock'))).toBe(false);
    });
  });

  describe('a missing permission is reported, not just refused', () => {
    const told = (value: boolean) => JSON.stringify({ success: true, data: { ownerTold: value } });

    it('tells the backend which switch and which task, and tells the agent to wait', () => {
      const r = run({ action: 'click', x: 10, y: 10 }, { FAKE_AX: 'no', FAKE_REPLY: told(true), CREWLY_AGENT_GOAL: 'Move the invoices' });
      expect(r.code).toBe(1);
      expect(r.json).toMatchObject({ success: false, reason: 'permission_required', permission: 'accessibility', ownerTold: true });
      expect(r.json.message).toContain('You will get a [DESKTOP] message when it is on');
      expect(r.json.howTo).toContain('Settings → Computer control');
      expect(asked()).toEqual([{ permission: 'accessibility', task: 'Move the invoices' }]);
      expect(readFileSync(join(crewlyHome, 'curl-args.log'), 'utf-8')).toContain('http://backend.test/api/desktop/permissions/blocked');
      expect(acted()).toBe(false);
    });

    it('with no backend the agent is told to tell the owner itself', () => {
      const r = run({ action: 'click', x: 10, y: 10 }, { FAKE_AX: 'no', FAKE_NO_BACKEND: '1' });
      expect(r.json).toMatchObject({ reason: 'permission_required', ownerTold: false });
      expect(r.json.message).toContain('Tell the owner');
    });

    it('a dry run reports nothing to anyone', () => {
      const r = run({ action: 'click', x: 10, y: 10 }, { FAKE_AX: 'no', CREWLY_DESKTOP_DRY_RUN: '1' });
      expect(r.json).toMatchObject({ reason: 'permission_required', ownerTold: false });
      expect(asked()).toEqual([]);
    });
  });

  describe('the other rails still come first', () => {
    it('the stop switch wins', () => {
      writeFileSync(join(crewlyHome, 'desktop.stop'), 'x');
      const r = run({ action: 'click-ref', ref: '@e2' }, { FAKE_NAME: 'Send', FAKE_REPLY: reply('allowed') });
      expect(r.json?.reason).toBe('stopped_by_user');
      expect(asked()).toEqual([]);
    });

    it('⌘Q is still refused outright, not sent for approval', () => {
      const r = run({ action: 'key', key: 'command+q' }, { FAKE_REPLY: reply('allowed') });
      expect(r.json?.reason).toBe('destructive_blocked');
      expect(asked()).toEqual([]);
    });
  });
});
