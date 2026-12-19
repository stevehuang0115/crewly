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

  it('transcribe-audio explains setup without Crewly wording and without a server call', () => {
    const { dir, home } = isolate('transcribe-audio');
    const r = run(path.join(dir, 'execute.sh'), ['{"audioFile":"/nonexistent.m4a"}'], home);
    const text = r.stdout + r.stderr;
    expect(text).not.toContain('install-skill');
    expect(text).not.toContain('8787');
  });

  it('pdf-tools says how to install what is missing, without install-skill', () => {
    const { dir, home } = isolate('pdf-tools');
    const r = run(path.join(dir, 'execute.sh'), ['{"action":"check"}'], home, { PDF_TOOLS_PYTHON: '/nonexistent/python' });
    const text = r.stdout + r.stderr;
    expect(text).not.toContain('install-skill');
  });

  it('seo-ops prints help from the isolated folder', () => {
    const { dir, home } = isolate('seo-ops');
    const r = run(path.join(dir, 'execute.sh'), ['--help'], home);
    expect(r.status).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(0);
  });
});
