#!/usr/bin/env node
/**
 * Awesome Decks — Zero-dependency visual & DOM verification runner.
 * Serves a deck directory locally, launches headless Chrome via CDP,
 * captures every slide at desktop (1591x918) and phone (390x844),
 * and checks for console errors, page errors, 16:9 stage ratio, and overflow.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg'
};

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH env var.');
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const full = path.resolve(rootDir, rel);
      if (!full.startsWith(path.resolve(rootDir))) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (rel === 'favicon.ico' && !fs.existsSync(full)) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(full).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function launchChrome(chromePath, userDataDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(chromePath, [
      '--headless=new',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-extensions',
      '--mute-audio',
      `--user-data-dir=${userDataDir}`,
      'about:blank'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Timed out waiting for Chrome DevTools URL. stderr: ${stderr}`));
    }, 15000);

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ proc, wsUrl: match[1] });
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(e));
      this.ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { res, rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        } else if (msg.method && this.listeners.has(msg.method)) {
          for (const fn of this.listeners.get(msg.method)) fn(msg.params);
        }
      });
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}, sessionId = undefined) {
    return new Promise((res, rej) => {
      const id = this.nextId++;
      this.pending.set(id, { res, rej });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const deckDir = process.argv[2];
  const outDir = process.argv[3] || path.join(deckDir, 'shots');
  if (!deckDir || !fs.existsSync(path.join(deckDir, 'index.html'))) {
    console.error(JSON.stringify({ valid: false, error: 'deckDir with index.html is required' }));
    process.exit(1);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const chromePath = findChrome();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awesome-decks-chrome-'));
  const { server, port } = await startStaticServer(deckDir);
  const { proc, wsUrl } = await launchChrome(chromePath, userDataDir);

  const consoleErrors = [];
  const pageErrors = [];
  const overflowIssues = [];
  const shots = [];
  let slideCount = 0;
  let interactiveChecks = { keyboardNav: false, presenterToggle: false, sourcesDrawer: false };

  try {
    // Get page target via HTTP endpoint derived from browser wsUrl
    const debugPort = new URL(wsUrl).port;
    const targetsRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = await targetsRes.json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    if (!pageTarget || !pageTarget.webSocketDebuggerUrl) {
      throw new Error('No page target available in headless Chrome');
    }

    const cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');

    cdp.on('Runtime.exceptionThrown', (params) => {
      const desc = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'Uncaught exception';
      pageErrors.push(desc);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!text.includes('favicon.ico')) consoleErrors.push(text);
      }
    });

    const evalJS = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.text || 'Evaluation failed');
      }
      return r.result ? r.result.value : undefined;
    };

    const viewports = [
      { name: 'desktop', width: 1591, height: 918, mobile: false },
      { name: 'phone', width: 390, height: 844, mobile: true }
    ];

    const url = `http://127.0.0.1:${port}/index.html`;

    for (const vp of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.mobile
      });
      await cdp.send('Page.navigate', { url });
      await sleep(700);

      slideCount = await evalJS(`document.querySelectorAll('.slide').length`);

      for (let i = 0; i < slideCount; i++) {
        await evalJS(`(function(){
          if (window.__deck && typeof window.__deck.goTo === 'function') {
            window.__deck.goTo(${i}, 'all');
          } else {
            var slides = document.querySelectorAll('.slide');
            slides.forEach(function(s, idx){ s.classList.toggle('active', idx === ${i}); });
          }
        })()`);
        await sleep(320);

        const metrics = await evalJS(`(function(){
          var stage = document.querySelector('.deck-stage');
          var slide = document.querySelector('.slide.active');
          if (!stage || !slide) return { missing: true };
          var sr = stage.getBoundingClientRect();
          var ratio = sr.height > 0 ? sr.width / sr.height : 0;
          var slideOverflowX = slide.scrollWidth - slide.clientWidth;
          var slideOverflowY = slide.scrollHeight - slide.clientHeight;
          var clipped = [];
          var els = slide.querySelectorAll('[data-check-bounds], .card, .panel, h1, h2, h3, p, table');
          var sRect = slide.getBoundingClientRect();
          for (var j = 0; j < els.length; j++) {
            var el = els[j];
            var cs = getComputedStyle(el);
            if (cs.visibility === 'hidden' || cs.opacity === '0' || cs.display === 'none') continue;
            var r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.right > sRect.right + 2 || r.bottom > sRect.bottom + 2 || r.left < sRect.left - 2 || r.top < sRect.top - 2) {
              clipped.push({ tag: el.tagName, text: (el.textContent || '').trim().slice(0, 40) });
            }
          }
          return {
            ratio: Number(ratio.toFixed(4)),
            ratioOk: Math.abs(ratio - (16 / 9)) < 0.02,
            slideOverflowX: slideOverflowX,
            slideOverflowY: slideOverflowY,
            clipped: clipped
          };
        })()`);

        if (metrics.missing || !metrics.ratioOk || metrics.slideOverflowX > 2 || metrics.slideOverflowY > 2 || (metrics.clipped && metrics.clipped.length > 0)) {
          overflowIssues.push({ viewport: vp.name, slide: i + 1, ...metrics });
        }

        const shotName = `${vp.name}-slide-${String(i + 1).padStart(2, '0')}.png`;
        const shotPath = path.join(outDir, shotName);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(shotPath, Buffer.from(data, 'base64'));
        shots.push(shotPath);
      }

      // Functional check on desktop: keyboard ArrowRight / ArrowLeft + Presenter mode toggle ('p')
      if (vp.name === 'desktop' && slideCount > 1) {
        await evalJS(`window.__deck && window.__deck.goTo(0, 'all')`);
        await sleep(150);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
        await sleep(200);
        const afterNext = await evalJS(`window.__deck ? window.__deck.getState().slide : -1`);
        interactiveChecks.keyboardNav = (afterNext === 1);

        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80 });
        await sleep(200);
        const presOn = await evalJS(`document.querySelector('.live-pill.presenting') !== null`);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80 });
        await sleep(150);
        const presOff = await evalJS(`document.querySelector('.live-pill.presenting') === null`);
        interactiveChecks.presenterToggle = (presOn && presOff);

        // Sources drawer check ('s' toggles open with non-empty text, Escape closes)
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 's', code: 'KeyS', windowsVirtualKeyCode: 83 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 's', code: 'KeyS', windowsVirtualKeyCode: 83 });
        await sleep(150);
        const srcOpen = await evalJS(`(function(){ var d = document.getElementById('srcDrawer'); var t = document.getElementById('srcText'); return !!(d && d.classList.contains('open') && t && t.textContent.trim().length > 0); })()`);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await sleep(150);
        const srcClosed = await evalJS(`(function(){ var d = document.getElementById('srcDrawer'); return !!(d && !d.classList.contains('open')); })()`);
        interactiveChecks.sourcesDrawer = (srcOpen && srcClosed);
      }
    }

    cdp.close();
  } finally {
    try { proc.kill('SIGTERM'); } catch {}
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }

  const checksOk = slideCount <= 1 || (interactiveChecks.keyboardNav && interactiveChecks.presenterToggle && interactiveChecks.sourcesDrawer);
  const valid = consoleErrors.length === 0 && pageErrors.length === 0 && overflowIssues.length === 0 && slideCount > 0 && checksOk;
  console.log(JSON.stringify({
    valid,
    slideCount,
    shotsDir: path.resolve(outDir),
    shotCount: shots.length,
    interactiveChecks,
    consoleErrors,
    pageErrors,
    overflowIssues
  }, null, 2));
  process.exit(valid ? 0 : 1);
}

main().catch((err) => {
  console.error(JSON.stringify({ valid: false, error: err.message }));
  process.exit(1);
});
