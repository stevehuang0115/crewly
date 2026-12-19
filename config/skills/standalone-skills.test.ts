/**
 * Standalone check for the five general skills (owner decision D-480): each runs from a copy
 * of its folder alone, with a clean HOME, no CREWLY_* variables and no Crewly server, and
 * names what is missing instead of failing in a Crewly-only place.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const AGENT = path.join(__dirname, 'agent');
const SKILLS: Record<string, string> = {
  'pdf-tools': 'pdf-tools',
  'transcribe-audio': 'transcribe-audio',
  'seo-ops': 'marketplace/seo-ops',
  'gemini-video': 'marketplace/gemini-video',
  'nano-banana-image': 'marketplace/nano-banana-image',
};

/** Copies only one skill folder into an empty directory and returns the copy. */
function isolate(name: string): { dir: string; home: string; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-'));
  const dir = path.join(root, name);
  fs.cpSync(path.join(AGENT, SKILLS[name]), dir, { recursive: true });
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  return { dir, home, root };
}

/** Runs a script with a minimal environment (no CREWLY_*, no keys). */
function run(script: string, args: string[], home: string, extra: Record<string, string> = {}, input?: string) {
  return spawnSync('bash', [script, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: home, ...extra },
    input,
    encoding: 'utf8',
    cwd: home,
  });
}

describe('standalone general skills', () => {
  const names = Object.keys(SKILLS);

  it('checks all five skills (never zero)', () => {
    expect(names).toHaveLength(5);
  });

  it.each(names)('%s is a skill folder with name and description and no Crewly dependency', (name) => {
    const { dir } = isolate(name);
    const md = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^name:\s*\S+/m);
    expect(md).toMatch(/^description:\s*\S+/m);
    const scripts = fs.readdirSync(dir).filter((f) => f.endsWith('.sh') && !f.endsWith('.test.sh'));
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) {
      const text = fs.readFileSync(path.join(dir, s), 'utf8');
      expect(text).not.toMatch(/_common\/lib\.sh/);
    }
  });

  it('gemini-video names the missing key', () => {
    const { dir, home } = isolate('gemini-video');
    const r = run(path.join(dir, 'execute.sh'), ['{"url":"https://youtu.be/x","prompt":"hi"}'], home);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('GEMINI_API_KEY');
  });

  it('nano-banana-image names the missing key', () => {
    const { dir, home } = isolate('nano-banana-image');
    const r = run(path.join(dir, 'generate.sh'), ['a cat'], home);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('GEMINI_API_KEY');
  });

  it('nano-banana-image --out writes the decoded image from a stubbed API', () => {
    const { dir, home, root } = isolate('nano-banana-image');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const reply = JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: Buffer.from('PNGDATA').toString('base64') } }] } }] });
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\ncat <<'EOF2'\n${reply}\nEOF2\n`, { mode: 0o755 });
    const out = path.join(home, 'x.png');
    const r = run(path.join(dir, 'generate.sh'), ['a "quoted" cat', '--out', out], home, {
      GEMINI_API_KEY: 'test-key',
      PATH: `${bin}:${process.env.PATH}`,
    });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(out, 'utf8')).toBe('PNGDATA');
  });

  it.each(names)('%s has a valid Agent Skill name (folder name form) and description length', (name) => {
    const { dir } = isolate(name);
    const md = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    const fm = md.split(/^---\s*$/m)[1] ?? '';
    const nm = fm.match(/^name:\s*["']?([^"'\n]+?)["']?\s*$/m)?.[1] ?? '';
    expect(nm).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(nm).toBe(name);
    const desc = (fm.match(/^description:\s*(.*)$/m)?.[1] ?? '').replace(/^["']|["']$/g, '');
    expect(desc.length).toBeGreaterThanOrEqual(1);
    expect(desc.length).toBeLessThanOrEqual(1024);
  });

  it.each(['gemini-video', 'nano-banana-image'])('%s uses current Gemini model ids only', (name) => {
    const { dir } = isolate(name);
    const text = fs.readdirSync(dir).filter((f) => f.endsWith('.sh') || f === 'SKILL.md')
      .map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    expect(text).not.toMatch(/gemini-2\.|gemini-3-pro-image-preview/);
  });

  it('nano-banana-image says plainly when --out folder is missing, before any API call', () => {
    const { dir, home, root } = isolate('nano-banana-image');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(root, 'curl.log');
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\necho called >> "${log}"\n`, { mode: 0o755 });
    const r = run(path.join(dir, 'generate.sh'), ['a cat', '--out', path.join(home, 'nope', 'x.png')], home, {
      GEMINI_API_KEY: 'test-key',
      PATH: `${bin}:${process.env.PATH}`,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--out folder does not exist');
    expect(fs.existsSync(log)).toBe(false);
  });

  it('transcribe-audio without ffmpeg returns needsSetup with a plain hint and no install-skill', () => {
    const { dir, home, root } = isolate('transcribe-audio');
    const bin = path.join(root, 'usrbin');
    fs.mkdirSync(bin);
    for (const t of ['bash', 'sh', 'jq', 'dirname', 'basename', 'cat', 'mktemp', 'rm', 'tr', 'sed', 'grep', 'date', 'uname', 'head', 'tail', 'mkdir', 'wc', 'awk']) {
      const found = ['/usr/bin', '/bin'].map((d) => path.join(d, t)).find((f) => fs.existsSync(f));
      if (found) fs.symlinkSync(found, path.join(bin, t));
    }
    fs.writeFileSync(path.join(home, 'a.m4a'), 'x');
    const r = spawnSync('/bin/bash', [path.join(dir, 'execute.sh'), `{"audioFile":"${path.join(home, 'a.m4a')}"}`], {
      env: { PATH: bin, HOME: home }, encoding: 'utf8', cwd: home,
    });
    const out = JSON.parse(r.stdout.trim().split('\n').pop() as string);
    expect(out.success).toBe(false);
    expect(out.needsSetup).toBe(true);
    expect(out.missing).toContain('ffmpeg');
    expect(out.hint).toContain('brew install ffmpeg');
    expect(r.stdout + r.stderr).not.toContain('install-skill');
  });

  describe('transcribe-audio OpenAI key lookup', () => {
    /** Stubs ffmpeg (writes the output file) and curl (logs args; settings URL gives a key). */
    function setup() {
      const { dir, home, root } = isolate('transcribe-audio');
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin);
      const log = path.join(root, 'curl.log');
      fs.writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\nfor a; do last="$a"; done\nprintf RIFF > "$last"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
echo "ARGS: $*" >> "${log}"
case "$*" in
  *api/settings/api-key*) echo '{"data":{"key":"sk-from-settings"}}'; exit 0;;
esac
out=""; prev=""
for a; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; done
[ -n "$out" ] && echo '{"error":{"message":"stub"}}' > "$out"
printf 401
`, { mode: 0o755 });
      fs.writeFileSync(path.join(home, 'a.m4a'), 'x');
      return { dir, home, bin, log };
    }
    const args = (home: string) => [`{"audioFile":"${path.join(home, 'a.m4a')}","engine":"openai"}`];

    it('without CREWLY_* makes no settings call and names OPENAI_API_KEY', () => {
      const { dir, home, bin, log } = setup();
      const r = run(path.join(dir, 'execute.sh'), args(home), home, { PATH: `${bin}:/usr/bin:/bin` });
      const text = r.stdout + r.stderr;
      expect(text).toContain('OPENAI_API_KEY');
      const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
      expect(calls).not.toContain('api/settings/api-key');
      expect(calls).not.toContain('Authorization');
    });

    it('with CREWLY_API_URL asks Crewly settings and sends the key it got', () => {
      const { dir, home, bin, log } = setup();
      run(path.join(dir, 'execute.sh'), args(home), home, { PATH: `${bin}:/usr/bin:/bin`, CREWLY_API_URL: 'http://127.0.0.1:9' });
      const calls = fs.readFileSync(log, 'utf8');
      expect(calls).toContain('http://127.0.0.1:9/api/settings/api-key/openai');
      expect(calls).toContain('Bearer sk-from-settings');
    });

    it('an OPENAI_API_KEY in the environment wins and skips the settings call', () => {
      const { dir, home, bin, log } = setup();
      run(path.join(dir, 'execute.sh'), args(home), home, { PATH: `${bin}:/usr/bin:/bin`, CREWLY_API_URL: 'http://127.0.0.1:9', OPENAI_API_KEY: 'sk-env' });
      const calls = fs.readFileSync(log, 'utf8');
      expect(calls).toContain('Bearer sk-env');
      expect(calls).not.toContain('api/settings/api-key');
    });
  });

  describe('pdf-tools setup hint', () => {
    const md = (home: string) => {
      fs.writeFileSync(path.join(home, 'a.md'), '# Hi');
      return `{"action":"render","input":"${path.join(home, 'a.md')}","output":"${path.join(home, 'o.pdf')}"}`;
    };
    const bad = { PATH: '/usr/bin:/bin', PDF_TOOLS_PYTHON: '/nonexistent/python' };

    it('standalone: needsSetup with missing list and a pip hint, no install-skill', () => {
      const { dir, home } = isolate('pdf-tools');
      const r = run(path.join(dir, 'execute.sh'), [md(home)], home, bad);
      const out = JSON.parse(r.stdout.trim().split('\n').pop() as string);
      expect(out.success).toBe(false);
      expect(out.needsSetup).toBe(true);
      expect(out.missing.length).toBeGreaterThan(0);
      expect(out.hint).toContain('pip install pypdf markdown');
      expect(out.hint).not.toContain('install-skill');
    });

    it('inside Crewly: the hint points at install-skill', () => {
      const { dir, home } = isolate('pdf-tools');
      const r = run(path.join(dir, 'execute.sh'), [md(home)], home, { ...bad, CREWLY_SESSION_NAME: 's' });
      const out = JSON.parse(r.stdout.trim().split('\n').pop() as string);
      expect(out.needsSetup).toBe(true);
      expect(out.hint).toContain('install-skill');
    });
  });

  it('seo-ops prints help from the isolated folder', () => {
    const { dir, home } = isolate('seo-ops');
    const r = run(path.join(dir, 'execute.sh'), ['--help'], home);
    expect(r.status).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(0);
  });
});
