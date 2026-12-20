#!/usr/bin/env python3
"""End-to-end tests for awesome-decks execute.sh and template.html engine contracts."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
EXECUTE = SKILL_DIR / "execute.sh"
TEMPLATE = SKILL_DIR / "resources" / "template.html"


def run_skill(payload: dict) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(EXECUTE), json.dumps(payload)],
        capture_output=True,
        text=True,
    )


class TestAwesomeDecks(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_1_scaffold_escapes_html_in_title_and_subtitle(self) -> None:
        out = self.root / "escaped"
        res = run_skill({
            "action": "scaffold",
            "outDir": str(out),
            "title": 'R&D <b>Plan</b> "2026"',
            "subtitle": "A <script>alert(1)</script> test",
            "theme": "editorial-warm",
        })
        self.assertEqual(res.returncode, 0, res.stderr)
        html_text = (out / "index.html").read_text(encoding="utf-8")
        self.assertNotIn("<b>Plan</b>", html_text)
        self.assertNotIn("<script>alert(1)</script>", html_text)
        self.assertIn("R&amp;D &lt;b&gt;Plan&lt;/b&gt; &quot;2026&quot;", html_text)

    def test_2_scaffold_rejects_unknown_theme_and_refuses_overwrite_without_force(self) -> None:
        out = self.root / "themes"
        bad = run_skill({"action": "scaffold", "outDir": str(out), "title": "T", "theme": "no-such-theme"})
        self.assertNotEqual(bad.returncode, 0)
        err = json.loads(bad.stderr)
        self.assertIn("Unknown theme", err["error"])
        self.assertIn("playful", err["validThemes"])

        ok1 = run_skill({"action": "scaffold", "outDir": str(out), "title": "First", "theme": "playful"})
        self.assertEqual(ok1.returncode, 0, ok1.stderr)

        refused = run_skill({"action": "scaffold", "outDir": str(out), "title": "Second", "theme": "clean-light"})
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("already exists", refused.stderr)
        self.assertIn("First", (out / "index.html").read_text(encoding="utf-8"))

        forced = run_skill({"action": "scaffold", "outDir": str(out), "title": "Second", "theme": "clean-light", "force": True})
        self.assertEqual(forced.returncode, 0, forced.stderr)
        self.assertIn("Second", (out / "index.html").read_text(encoding="utf-8"))

    def test_4_and_5_browser_data_b_zero_and_hash_beats_saved_pos_and_pdf_landscape(self) -> None:
        """Uses real headless Chrome via Node CDP to test data-b='0', #1 hash vs cfg/pos, no write-before-read, and PDF @page."""
        out = self.root / "browser-check"
        res = run_skill({"action": "scaffold", "outDir": str(out), "title": "Engine Test", "theme": "clean-light"})
        self.assertEqual(res.returncode, 0, res.stderr)

        probe_js = r"""
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const deckDir = process.argv[2];
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const html = fs.readFileSync(path.join(deckDir, 'index.html'), 'utf8');

// Inject a mock window.crewly with a slow cfg/pos read returning slide=1 (2nd slide)
const mockScript = `<script>
window.__writes = [];
window.crewly = {
  ready: Promise.resolve({ appId: 'test' }),
  db: {
    get: (col, id) => new Promise((resolve) => setTimeout(() => {
      if (col === 'cfg' && id === 'pos') resolve({ id: 'pos', data: { slide: 1, build: 0 } });
      else resolve({ id, data: null });
    }, 180)),
    set: (col, id, data) => { window.__writes.push({ col, id, data }); return Promise.resolve(); },
    subscribe: () => () => {}
  }
};
</script>`;
fs.writeFileSync(path.join(deckDir, 'mock.html'), html.replace('<head>', '<head>' + mockScript));

const server = http.createServer((req, res) => {
  const rel = (req.url || '/').split('?')[0].replace(/^\/+/, '') || 'index.html';
  const fp = path.join(deckDir, rel);
  if (!fs.existsSync(fp)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(fp));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const udir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-test-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', '--no-first-run', `--user-data-dir=${udir}`, 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
  let buf = '';
  proc.stderr.on('data', (d) => { buf += d.toString(); const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) resolve(m[1]); });
  setTimeout(() => reject(new Error('timeout')), 10000);
});
const targets = await (await fetch(`http://127.0.0.1:${new URL(wsUrl).port}/json/list`)).json();
const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 1;
const send = (method, params = {}) => new Promise((res, rej) => {
  const myId = id++;
  const onMsg = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id === myId) { ws.removeEventListener('message', onMsg); m.error ? rej(m.error) : res(m.result); }
  };
  ws.addEventListener('message', onMsg);
  ws.send(JSON.stringify({ id: myId, method, params }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await send('Page.enable');
await send('Runtime.enable');

// Test A: data-b="0" is visible immediately on slide entry (#1.0) AND #1 beats saved slide=1
await send('Page.navigate', { url: `http://127.0.0.1:${port}/mock.html#1` });
await sleep(500);
const resA = (await send('Runtime.evaluate', {
  expression: `JSON.stringify({
    slide: window.__deck.getState().slide,
    b0In: document.querySelector('#s-cover [data-b="0"]').classList.contains('in'),
    writes: window.__writes.length
  })`,
  returnByValue: true
})).result.value;

// Test B: Without hash, saved cfg/pos (slide=1) is restored AND no write happened before read completed
await send('Page.navigate', { url: `http://127.0.0.1:${port}/mock.html` });
await sleep(450);
const resB = (await send('Runtime.evaluate', {
  expression: `JSON.stringify({
    slide: window.__deck.getState().slide,
    b0InSlide2: document.querySelector('#s-beats [data-b="0"]').classList.contains('in'),
    b1InSlide2: document.querySelector('#s-beats [data-b="1"]').classList.contains('in'),
    writesBeforeRead: window.__writes.filter(w => w.data && w.data.slide === 0).length
  })`,
  returnByValue: true
})).result.value;

// Test C: Print to PDF honors @page { size: 1920px 1080px } (landscape 16:9, 2 pages for 2 slides)
const pdf = await send('Page.printToPDF', { preferCSSPageSize: true, printBackground: true });
const pdfBuf = Buffer.from(pdf.data, 'base64').toString('latin1');
const mediaBoxes = [...pdfBuf.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([0-9.]+)\s+([0-9.]+)\s*\]/g)].map(m => [Number(m[1]), Number(m[2])]);

ws.close(); proc.kill('SIGTERM'); server.close();
console.log(JSON.stringify({ A: JSON.parse(resA), B: JSON.parse(resB), pdfPages: mediaBoxes }));
try { fs.rmSync(udir, { recursive: true, force: true }); } catch {}
process.exit(0);
"""
        probe_path = self.root / "probe.mjs"
        probe_path.write_text(probe_js, encoding="utf-8")
        proc = subprocess.run(["node", str(probe_path), str(out)], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, f"probe failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        report = json.loads(proc.stdout)

        # Fix 4: data-b="0" visible at build 0; Fix 5: #1 hash wins over saved slide=1
        self.assertEqual(report["A"]["slide"], 0, f"Hash #1 lost to saved pos: {report}")
        self.assertTrue(report["A"]["b0In"], f"data-b='0' not shown on entry: {report}")

        # Fix 5: Without hash, saved slide=1 restores, b0 visible, b1 hidden, and 0 premature writes of slide 0
        self.assertEqual(report["B"]["slide"], 1)
        self.assertTrue(report["B"]["b0InSlide2"])
        self.assertFalse(report["B"]["b1InSlide2"])
        self.assertEqual(report["B"]["writesBeforeRead"], 0, f"Overwrote saved pos before read: {report}")

        # Fix 6: PDF is landscape 16:9 (1440x810 pt = 1920x1080 px), 1 slide per page (2 pages)
        pages = report["pdfPages"]
        self.assertEqual(len(pages), 2, f"Expected 2 PDF pages, got {pages}")
        for w, h in pages:
            self.assertGreater(w, h, f"PDF page is not landscape: {w}x{h}")
            self.assertAlmostEqual(w / h, 16 / 9, places=2)


if __name__ == "__main__":
    unittest.main()
