/**
 * Computer Use: act-and-observe tests
 *
 * An action that changes the screen returns the new state in the same result.
 * These run the real execute.sh with nothing real behind it: `osascript`,
 * `screencapture`, `sips`, `open` and `uname` are stubs on PATH, and the
 * perception helper is a script standing in for the compiled Swift binary.
 * No mouse, keyboard or screen is touched.
 *
 * @module config/skills/agent/computer-use/tests/act-and-observe.test
 */

import { spawnSync } from 'child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const EXECUTE_SH = join(__dirname, '..', 'execute.sh');
const REAL_PYTHON = spawnSync('bash', ['-c', 'command -v python3'], { encoding: 'utf-8' }).stdout.trim();

let sandbox: string;
let crewlyHome: string;
let stubBin: string;

/** Elements a normal app exposes. */
const ELEMENTS = [
  { ref: '@e1', role: 'AXWindow', path: '0', name: 'Note' },
  { ref: '@e2', role: 'AXButton', path: '0/1', name: 'Save' },
  { ref: '@e3', role: 'AXSecureTextField', path: '0/2', name: 'Password', value: 'hunter2' },
];

/** Stand-in for the compiled perception helper. */
const PERCEIVE_STUB = `#!/usr/bin/env bash
echo "$*" >> "$CREWLY_HOME/perceive.log"
cmd="$1"; shift
app=""
while [ $# -gt 0 ]; do [ "$1" = "--app" ] && app="$2"; shift; done
case "$cmd" in
  press) echo '{"success":true,"action":"press","ref":"@e2"}' ;;
  set-value) echo '{"success":true,"action":"fill-ref","ref":"@e2"}' ;;
  snapshot)
    [ -n "\${FAKE_STOP_ON_SNAPSHOT:-}" ] && touch "$CREWLY_HOME/desktop.stop"
    if [ -n "$app" ] && grep -q -- '^snapshot --max 1$' "$CREWLY_HOME/perceive.log"; then
      if [ -n "\${FAKE_SECOND_READ_FAIL:-}" ]; then
        echo '{"success":false,"reason":"no_window","message":"gone"}'; exit 1
      fi
      [ -n "\${FAKE_SECOND_READ_APP:-}" ] && app="$FAKE_SECOND_READ_APP"
    fi
    [ -z "$app" ] && [ -f "$CREWLY_HOME/cred" ] && app="1Password"
    if [ -n "\${FAKE_SNAP_FAIL:-}" ]; then
      echo '{"success":false,"reason":"no_window","message":"The app has no window."}'; exit 1
    fi
    [ -n "$app" ] || app="\${FAKE_APP:-Notes}"
    elements="\${FAKE_ELEMENTS}"
    if [ -n "\${FAKE_CHANGING:-}" ]; then
      n=$(wc -l < "$CREWLY_HOME/perceive.log" | tr -d ' ')
      elements="[{\\"ref\\":\\"@e1\\",\\"role\\":\\"AXStaticText\\",\\"path\\":\\"0\\",\\"value\\":\\"$n\\"}]"
    fi
    printf '{"app":"%s"}' "$app" > "$CREWLY_HOME/desktop-refs.json"
    printf '{"success":true,"action":"snapshot","app":"%s","count":1,"truncated":%s,"elements":%s}\\n' \\
      "$app" "\${FAKE_TRUNCATED:-false}" "$elements" ;;
esac
`;

/** Answers the guard probes; any other script counts as "the action". */
const OSASCRIPT_STUB = `#!/usr/bin/env bash
case "$*" in
  *CGSSessionScreenIsLocked*) echo "\${FAKE_LOCKED:-no}" ;;
  *AXIsProcessTrusted*|*CGPreflightScreenCaptureAccess*) echo "\${FAKE_GRANTED:-yes}" ;;
  *backingScaleFactor*) echo 1 ;;
  *CGEvent*|*keystroke*|*"key code"*|*"open location"*|*activate*)
    echo acted >> "$CREWLY_HOME/acted.log"
    if [ -n "\${FAKE_STOP_DURING:-}" ]; then touch "$CREWLY_HOME/desktop.stop"; fi
    exit "\${FAKE_ACT_EXIT:-0}" ;;
  *) echo "" ;;
esac
`;

/** Writes a new frame each call when the fake canvas is animating. */
const SCREENCAPTURE_STUB = `#!/usr/bin/env bash
out="\${@: -1}"
echo "$out" >> "$CREWLY_HOME/caps.log"
# Something happens during a settle frame ("wait") or the returned capture ("shot").
kind=wait
case "$out" in *observe-shot*) kind=shot ;; esac
[ "\${FAKE_CRED_AT:-}" = "$kind" ] && touch "$CREWLY_HOME/cred"
[ "\${FAKE_STOP_AT:-}" = "$kind" ] && touch "$CREWLY_HOME/desktop.stop"
[ "\${FAKE_PAUSE_AT:-}" = "$kind" ] && touch "$CREWLY_HOME/desktop.pause"
if [ -n "\${FAKE_ANIMATING:-}" ]; then echo "$RANDOM$RANDOM" > "$out"; else echo frame > "$out"; fi
`;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'cu-observe-test-'));
  crewlyHome = join(sandbox, 'crewly-home');
  stubBin = join(sandbox, 'bin');
  mkdirSync(join(crewlyHome, 'bin'), { recursive: true });
  mkdirSync(stubBin);
  const stubs: Record<string, string> = {
    uname: '#!/usr/bin/env bash\necho Darwin\n',
    osascript: OSASCRIPT_STUB,
    screencapture: SCREENCAPTURE_STUB,
    sips: '#!/usr/bin/env bash\necho "$*" >> "$CREWLY_HOME/sips.log"\ncase "$*" in *pixelHeight*) echo "  pixelHeight: 600" ;; *) echo "  pixelWidth: 800" ;; esac\n',
    // Only the text lookup (OCR) is faked; every other call goes to the real python3.
    python3: `#!/usr/bin/env bash
if [ "\${CU_MODE:-}" = "text" ]; then
  cat >/dev/null
  if [ -n "\${FAKE_NO_TEXT:-}" ]; then echo '{"found":false}'; else echo '{"found":true,"x":10,"y":20,"text":"Save"}'; fi
  exit 0
fi
exec "${REAL_PYTHON}" "$@"
`,
    open: '#!/usr/bin/env bash\necho acted >> "$CREWLY_HOME/acted.log"\n',
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(stubBin, name), body);
    chmodSync(join(stubBin, name), 0o755);
  }
  // Written after the .swift source, so the skill does not try to rebuild it.
  writeFileSync(join(crewlyHome, 'bin', 'desktop-perceive'), PERCEIVE_STUB);
  chmodSync(join(crewlyHome, 'bin', 'desktop-perceive'), 0o755);
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/**
 * Run the skill once.
 *
 * @param input - Action input, passed as the JSON argument
 * @param env - Extra environment (the FAKE_* switches)
 * @returns Exit code, parsed last stdout line and raw stdout
 */
function run(input: Record<string, unknown>, env: Record<string, string> = {}) {
  const result = spawnSync('bash', [EXECUTE_SH, JSON.stringify(input)], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH}`,
      CREWLY_HOME: crewlyHome,
      CREWLY_SESSION_NAME: 'computer-use-test-agent',
      // Nothing listens here: a refusal must not reach a real Crewly on this machine.
      CREWLY_API_URL: 'http://127.0.0.1:9',
      CREWLY_DESKTOP_AUDIT_SHOTS: '0',
      CREWLY_DESKTOP_NO_BANNER: '1',
      CREWLY_DESKTOP_DRY_RUN: '0',
      FAKE_ELEMENTS: JSON.stringify(ELEMENTS),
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

/**
 * Lines the helper was asked to run to read the screen. The lookups the
 * irreversible-action rail makes before an action (what is under the point,
 * what a ref is called, where a key would land) are not screen reads.
 */
function perceiveLog(): string[] {
  const log = join(crewlyHome, 'perceive.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf-8').trim().split('\n').filter((line) => line && !/^(at |resolve |key-context$)/.test(line));
}

/** Screen-changing actions that need no lookup first (click-text has its own case). */
const ACTIONS: Array<[string, Record<string, unknown>]> = [
  ['click', { action: 'click', x: 10, y: 10 }],
  ['type', { action: 'type', text: 'hi' }],
  ['key', { action: 'key', key: 'return' }],
  ['scroll', { action: 'scroll', x: 10, y: 10, dy: -3 }],
  ['drag', { action: 'drag', x1: 1, y1: 1, x2: 5, y2: 5 }],
  ['focus', { action: 'focus', app: 'Notes' }],
  ['open-url', { action: 'open-url', url: 'https://example.com' }],
  ['click-ref', { action: 'click-ref', ref: '@e2' }],
  ['fill-ref', { action: 'fill-ref', ref: '@e2', text: 'hi' }],
];

describe('one call returns the result and the new state', () => {
  it.each(ACTIONS)('%s', (_name, input) => {
    const { code, json } = run(input);
    expect(code).toBe(0);
    expect(json.observation).toMatchObject({ status: 'ok', settled: true, app: 'Notes' });
    expect(json.observation.elements.map((e: any) => e.ref)).toEqual(['@e1', '@e2', '@e3']);
    expect(json.observation.image).toBeUndefined();
  });

  it('click-text', () => {
    const { code, json } = run({ action: 'click-text', target: 'Save' });
    expect(code).toBe(0);
    expect(json).toMatchObject({ success: true, action: 'click-text', x: 10, y: 20 });
    expect(json.observation.status).toBe('ok');
  });

  it('adds nothing to a click-text that found no text', () => {
    const { json } = run({ action: 'click-text', target: 'Save' }, { FAKE_NO_TEXT: '1' });
    expect(json.success).toBe(false);
    expect(json.observation).toBeUndefined();
    expect(perceiveLog()).toEqual([]);
  });

  it('keeps the fields the action already returned', () => {
    const { json } = run({ action: 'click-ref', ref: '@e2' });
    expect(json).toMatchObject({ success: true, action: 'click-ref', ref: '@e2', method: 'AXPress' });
  });

  it('reads the app the ref came from, not whatever is in front', () => {
    writeFileSync(join(crewlyHome, 'desktop-refs.json'), '{"app":"Mail"}');
    const { json } = run({ action: 'click-ref', ref: '@e2' }, { FAKE_APP: 'Finder' });
    expect(json.observation.app).toBe('Mail');
  });

  it('never returns the value of a password field and drops element paths', () => {
    const { out, json } = run({ action: 'key', key: 'tab' });
    expect(out).not.toContain('hunter2');
    expect(json.observation.elements[0].path).toBeUndefined();
  });

  it('can be turned off, leaving the result as it was', () => {
    const { json } = run({ action: 'click', x: 1, y: 1, observe: false });
    expect(json.success).not.toBe(false);
    expect(json.observation).toBeUndefined();
    expect(perceiveLog()).toEqual([]);
  });

  it('does not touch actions that only look', () => {
    const { json } = run({ action: 'snapshot' });
    expect(json.observation).toBeUndefined();
  });
});

describe('list size and settling', () => {
  it('caps the list and says it was cut', () => {
    const { json } = run({ action: 'key', key: 'tab', observeMax: 25 }, { FAKE_TRUNCATED: 'true' });
    expect(perceiveLog()[0]).toContain('--max 25');
    expect(json.observation.truncated).toBe(true);
    expect(json.observation.note).toContain('cut at 25');
  });

  it('gives up at the bound and says the screen was still changing', () => {
    const { json } = run({ action: 'key', key: 'tab', settleMs: 300 }, { FAKE_CHANGING: '1' });
    expect(json.observation.settled).toBe(false);
    expect(json.observation.note).toContain('still changing');
    expect(json.observation.waitedMs).toBeLessThan(3000);
  });
});

describe('images', () => {
  const CANVAS = JSON.stringify([{ ref: '@e1', role: 'AXWindow', path: '0' }]);

  it('returns one when the app exposes no useful elements', () => {
    const { json } = run({ action: 'click', x: 1, y: 1 }, { FAKE_ELEMENTS: CANVAS });
    expect(json.observation.image).toMatchObject({ width: 800, height: 600 });
    expect(json.observation.settled).toBe(true);
  });

  it('reports an animating canvas as unsettled', () => {
    const { json } = run({ action: 'click', x: 1, y: 1, settleMs: 300 }, { FAKE_ELEMENTS: CANVAS, FAKE_ANIMATING: '1' });
    expect(json.observation.settled).toBe(false);
  });

  it('returns one when asked', () => {
    const { json } = run({ action: 'key', key: 'tab', image: true });
    expect(json.observation.image.path).toMatch(/\.png$/);
    expect(json.observation.elements).toHaveLength(3);
  });

  it('scales the image to the width the caller reasons in', () => {
    run({ action: 'key', key: 'tab', image: true, maxWidth: 400 });
    expect(readFileSync(join(crewlyHome, 'sips.log'), 'utf-8')).toContain('--resampleWidth 400');
  });

  it('takes no screenshot of a credential app sitting in front of the target', () => {
    writeFileSync(join(crewlyHome, 'desktop-refs.json'), '{"app":"Notes"}');
    const { json } = run({ action: 'click-ref', ref: '@e2', image: true }, { FAKE_APP: 'Keychain Access' });
    expect(json.observation).toMatchObject({ status: 'withheld', reason: 'app_not_allowed' });
    expect(json.observation.image).toBeUndefined();
    expect(json.observation.elements).toBeUndefined();
  });
});

describe('what changes while the screen is being read', () => {
  /** Screenshot files still on disk. */
  function leftovers(): string[] {
    const dir = join(sandbox, 'tmp', 'crewly-computer-use');
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.png')) : [];
  }
  function captures(): string[] {
    const log = join(crewlyHome, 'caps.log');
    return existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n') : [];
  }
  function observe(input: Record<string, unknown>, env: Record<string, string>) {
    mkdirSync(join(sandbox, 'tmp'), { recursive: true });
    const { code, json } = run(input, { TMPDIR: join(sandbox, 'tmp'), ...env });
    expect(code).toBe(0);
    expect(json.status ?? json.success).toBeTruthy();
    return json.observation;
  }
  function expectNothingReturned(o: any, status: string, reason: string) {
    expect(o).toMatchObject({ status, reason });
    expect(o.elements).toBeUndefined();
    expect(o.image).toBeUndefined();
    expect(leftovers()).toEqual([]);
  }
  const canvas = { FAKE_ELEMENTS: '[]' };
  const click = { action: 'click', x: 1, y: 1 };

  it('reports a failed second read as unreadable', () => {
    writeFileSync(join(crewlyHome, 'desktop-refs.json'), '{"app":"Notes"}');
    const o = observe({ action: 'click-ref', ref: '@e2', image: true }, { FAKE_SECOND_READ_FAIL: '1' });
    expectNothingReturned(o, 'unreadable', 'no_window');
  });

  it('checks the app the second read returns', () => {
    writeFileSync(join(crewlyHome, 'desktop-refs.json'), '{"app":"Notes"}');
    const o = observe({ action: 'click-ref', ref: '@e2', image: true }, { FAKE_SECOND_READ_APP: '1Password' });
    expectNothingReturned(o, 'withheld', 'app_not_allowed');
  });

  it.each(['wait', 'shot'])('withholds when a credential app comes to the front (%s)', (when) => {
    const o = observe(click, { ...canvas, FAKE_CRED_AT: when });
    expectNothingReturned(o, 'withheld', 'app_not_allowed');
  });

  it.each(['wait', 'shot'])('withholds when the owner stops (%s)', (when) => {
    const o = observe(click, { ...canvas, FAKE_STOP_AT: when });
    expectNothingReturned(o, 'withheld', 'stopped_by_user');
  });

  it('stops waiting and withholds when the owner pauses', () => {
    const o = observe({ ...click, settleMs: 5000 }, { ...canvas, FAKE_ANIMATING: '1', FAKE_PAUSE_AT: 'wait' });
    expectNothingReturned(o, 'withheld', 'paused');
    expect(captures()).toHaveLength(1);
  });

  it('withholds the element list when the owner stops while it is being read', () => {
    const o = observe(click, { FAKE_STOP_ON_SNAPSHOT: '1' });
    expectNothingReturned(o, 'withheld', 'stopped_by_user');
  });

  it('keeps the refs of the list it returns after checking the front app', () => {
    writeFileSync(join(crewlyHome, 'desktop-refs.json'), '{"app":"Notes"}');
    const o = observe({ action: 'click-ref', ref: '@e2' }, { FAKE_APP: 'Finder' });
    expect(o).toMatchObject({ status: 'ok', app: 'Notes' });
    expect(JSON.parse(readFileSync(join(crewlyHome, 'desktop-refs.json'), 'utf-8')).app).toBe('Notes');
  });
});

describe('the action worked but the screen could not be read', () => {
  it('stays a success and says not to repeat it', () => {
    const { code, json } = run({ action: 'click-ref', ref: '@e2' }, { FAKE_SNAP_FAIL: '1' });
    expect(code).toBe(0);
    expect(json.success).toBe(true);
    expect(json.observation).toMatchObject({ status: 'unreadable', reason: 'no_window' });
    expect(json.observation.message).toContain('The action was performed.');
    expect(json.observation.message).toContain('Do not repeat the action');
  });

  it('withholds a credential app that came to the front, and drops its refs', () => {
    const { json } = run({ action: 'click', x: 1, y: 1 }, { FAKE_APP: '1Password' });
    expect(json.observation).toMatchObject({ status: 'withheld', reason: 'app_not_allowed' });
    expect(json.observation.elements).toBeUndefined();
    expect(existsSync(join(crewlyHome, 'desktop-refs.json'))).toBe(false);
  });

  it('withholds the screen when the owner stops while the action runs', () => {
    const { json } = run({ action: 'click', x: 1, y: 1 }, { FAKE_STOP_DURING: '1' });
    expect(json.observation).toMatchObject({ status: 'withheld', reason: 'stopped_by_user' });
    expect(perceiveLog()).toEqual([]);
  });
});

describe('refusals still block and return no screen', () => {
  const cases: Array<[string, () => Record<string, string>, string]> = [
    ['stopped', () => { appendFileSync(join(crewlyHome, 'desktop.stop'), ''); return {}; }, 'stopped_by_user'],
    ['paused', () => { appendFileSync(join(crewlyHome, 'desktop.pause'), ''); return {}; }, 'paused'],
    ['screen locked', () => ({ FAKE_LOCKED: 'yes' }), 'screen_locked'],
    ['not permitted', () => ({ FAKE_GRANTED: 'no' }), 'permission_required'],
  ];

  describe.each(cases)('%s', (_label, arrange, reason) => {
    it.each(ACTIONS)('%s', (_name, input) => {
      const { code, json } = run(input, arrange());
      expect(code).not.toBe(0);
      expect(json).toMatchObject({ success: false, reason });
      expect(json.observation).toBeUndefined();
      expect(perceiveLog()).toEqual([]);
      expect(existsSync(join(crewlyHome, 'acted.log'))).toBe(false);
    });
  });

  it('leaves a failed action as it was, with no screen attached', () => {
    const { code, out } = run({ action: 'click', x: 1, y: 1 }, { FAKE_ACT_EXIT: '1' });
    expect(code).not.toBe(0);
    expect(out).not.toContain('observation');
    expect(perceiveLog()).toEqual([]);
  });
});
