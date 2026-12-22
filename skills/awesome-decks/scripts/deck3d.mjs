#!/usr/bin/env node
/**
 * Awesome Decks 3D: scaffold, build, render fallback stills, verify. Needs Node 22+ and Chrome; no npm packages.
 *   node deck3d.mjs scaffold <deckDir> [--example] [--force]
 *   node deck3d.mjs check    <deckDir>                 story checks only
 *   node deck3d.mjs build    <deckDir> <outDir>        check + bundle (keeps existing stills)
 *   node deck3d.mjs stills   <outDir>                  render one image per step, wide and portrait
 *   node deck3d.mjs verify   <outDir> <shotsDir>       drive the real app in headless Chrome
 *                            --quick skips the play-through (layout and fallbacks only), for fix rounds
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKILL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  LIB = path.join(SKILL, 'resources', '3d');
const [, , cmd, ...rest] = process.argv,
  flags = rest.filter((a) => a.startsWith('--')),
  args = rest.filter((a) => !a.startsWith('--')).map((a) => path.resolve(a));
const die = (m) => {
    console.error(`ERROR ${m}`);
    process.exit(1);
  },
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  read = (f) => fs.readFileSync(f, 'utf8');
const strip = (s) =>
    String(s || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&[a-z]+;/g, ' '),
  words = (s) => {
    const t = strip(s),
      cjk = (t.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).length;
    return (
      Math.round(cjk / 1.8) +
      (t.replace(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g, ' ').match(/[\p{L}\p{N}$%][\p{L}\p{N}$%.,'’/-]*/gu) || []).length
    );
  };

/** Load story.js outside the browser. Story functions that need THREE run later, so nothing is stubbed. */
function loadStory(dir) {
  const f = path.join(dir, 'story.js');
  if (!fs.existsSync(f)) die(`${f} not found`);
  const box = { window: {}, console };
  box.window.window = box.window;
  try {
    vm.runInNewContext(read(f), box, { filename: f });
  } catch (e) {
    die(`story.js: ${e.message}`);
  }
  if (!box.window.STORY) die('story.js must set window.STORY');
  return box.window.STORY;
}

/**
 * Check a story without a browser: references resolve, counts add up, numbers have a source, text is short enough.
 * @param {object} S - window.STORY from story.js
 * @returns {{err: string[], warn: string[]}} errors block the build; warnings are for the author to judge
 */
function check(S) {
  const err = [],
    warn = [],
    ids = new Map(),
    ch = new Set(),
    views = ['hero', 'front', 'left', 'right', 'high', 'tall', 'wide', 'low', 'close', 'under', 'center', 'aerial'];
  if (!S.title) err.push('title is missing');
  if (!S.beats?.length) err.push('beats is empty');
  const roads = Object.entries(S.stations || {}).filter(([, s]) => s.road);
  if (roads.length > 1) err.push('only one road station is supported');
  roads.forEach(([k, s]) => {
    ids.set(s.road.id, k);
  });
  for (const [k, s] of Object.entries(S.stations || {}))
    for (const o of s.objects || []) {
      if (!o.id) err.push(`station ${k}: an object has no id`);
      if (ids.has(o.id)) err.push(`object id "${o.id}" is used twice`);
      ids.set(o.id, k);
      if (o.type === 'blocks')
        o.formations.forEach((f, n) => {
          if (!f.parts) return;
          const known = f.parts.reduce((a, p) => a + (p.n || 0), 0),
            open = f.parts.filter((p) => p.n === undefined).length;
          if (known > o.n || (!open && known !== o.n)) err.push(`"${o.id}" formation ${n}: parts add up to ${known}, n is ${o.n}`);
        });
      if (o.type === 'crowd' && o.lit > o.n) err.push(`"${o.id}": lit is larger than n`);
      if (o.type === 'tubes')
        [].concat(Array.isArray(o.series[0]) ? o.series : [o.series]).forEach((r) => {
          if (r.length !== o.labels.length) err.push(`"${o.id}": ${r.length} values for ${o.labels.length} labels`);
        });
    }
  const used = new Set();
  (S.beats || []).forEach((b, i) => {
    const t = `step ${i + 1}`;
    if (!S.stations[b.at]) err.push(`${t}: station "${b.at}" does not exist`);
    if (!b.h) err.push(`${t}: headline h is missing`);
    if (b.view && !views.includes(b.view)) err.push(`${t}: unknown view "${b.view}"`);
    if (!b.notes) warn.push(`${t}: no speaker notes`);
    used.add(b.at);
    for (const k of Object.keys(b.set || {})) {
      ch.add(k);
      const id = k.split('.')[0];
      if (!ids.has(id)) err.push(`${t}: set "${k}" matches no object`);
      else if (ids.get(id) !== b.at) warn.push(`${t}: changes "${id}" on station ${ids.get(id)} while the audience is at ${b.at}`);
    }
    const text = [
        b.h,
        b.p,
        b.f,
        b.big && (typeof b.big === 'string' ? b.big : [b.big.pre, b.big.text || b.big.n, b.big.unit].join(' ')),
        ...(b.list || []).map((x) => `${x.t || x[0]} ${x.d || x[1] || ''}`),
      ].join(' '),
      n = words(text),
      max = b.layout === 'wide' ? 95 : 48;
    if (n > max) err.push(`${t}: ${n} words on screen, limit ${max}. Move detail to notes or src`);
    if (/\d/.test(strip([b.p, b.big?.n, b.big?.text, b.f].join(' '))) && !b.cover && !b.src)
      err.push(`${t}: shows a number without a source (src)`);
  });
  for (const [id, k] of ids)
    if (
      ![...ch].some((c) => c.split('.')[0] === id) &&
      !['screen', 'custom'].includes(S.stations[k].objects?.find((o) => o.id === id)?.type)
    )
      warn.push(`"${id}" is never used by a beat`);
  for (const k of Object.keys(S.stations)) if (!used.has(k)) warn.push(`station ${k} is never visited`);
  const st = (S.beats || []).map((b) => b.at);
  let run = 1;
  for (let i = 1; i < st.length; i++) {
    run = st[i] === st[i - 1] ? run + 1 : 1;
    if (run === 5 && !S.stations[st[i]].road) warn.push(`5 steps in a row stay at ${st[i]}; let the camera travel`);
  }
  return { err, warn };
}
/** Print the result of check() and exit with code 1 when there are errors. */
function report({ err, warn }) {
  warn.forEach((m) => console.log(`warn  ${m}`));
  err.forEach((m) => console.error(`ERROR ${m}`));
  if (err.length) process.exit(1);
}

/**
 * Copy the engine and a starter (or the example) story into dir. Refuses to overwrite story.js, index.html or engine/ without --force.
 * @param {string} dir - new deck folder
 */
function scaffold(dir) {
  // index.html may be somebody's 2D deck, so any of our three targets blocks the scaffold
  const taken = ['story.js', 'index.html', 'engine'].filter((f) => fs.existsSync(path.join(dir, f)));
  if (taken.length && !flags.includes('--force'))
    die(`${dir} already has ${taken.join(', ')}. Use another folder, or pass force to overwrite`);
  fs.mkdirSync(path.join(dir, 'engine'), { recursive: true });
  const ex = flags.includes('--example');
  fs.copyFileSync(ex ? path.join(SKILL, 'examples', 'reef', 'story.js') : path.join(LIB, 'story.template.js'), path.join(dir, 'story.js'));
  for (const f of ['kit.js', 'objects.js', 'engine.js']) fs.copyFileSync(path.join(LIB, f), path.join(dir, 'engine', f));
  for (const f of ['three.min.js', 'THREE-LICENSE.txt']) fs.copyFileSync(path.join(LIB, 'vendor', f), path.join(dir, 'engine', f));
  fs.writeFileSync(path.join(dir, 'index.html'), read(path.join(LIB, 'index.html')).replace('{{TITLE}}', '3D presentation'));
  console.log(JSON.stringify({ success: true, created: dir, edit: path.join(dir, 'story.js'), preview: path.join(dir, 'index.html') }));
}
/** True when dir is a folder that build() made earlier, so it is safe to replace its files. */
function isBuiltDeck(dir) {
  const page = path.join(dir, 'index.html');
  return fs.existsSync(path.join(dir, 'deck.js')) && fs.existsSync(page) && /id="gl"[\s\S]*<script src="deck\.js">/.test(read(page));
}

/**
 * Find assets the page would load from another host. A URL that is only cited (plain text or an <a> link) is fine.
 * Static scan of the usual ways to load; verify() catches the rest by watching real network requests.
 * @param {string} code - page and story source
 * @param {object} S - window.STORY
 * @returns {string[]} offending URLs
 */
function externalAssets(code, S) {
  const url = String.raw`((?:https?:)?\/\/[^\s"'\`)>\\]+)`,
    quote = String.raw`\\?["'\`]?\s*`,
    loads = [
      String.raw`<(?!a\b|area\b)[a-z][^<>]*?\s(?:src|srcset|href|xlink:href|poster|data)\s*=\s*${quote}${url}`,
      String.raw`(?:url\(|@import)\s*${quote}${url}`,
      String.raw`(?:\b(?:fetch|import|importScripts|load|loadAsync|Worker|WebSocket|EventSource)\(|\.(?:src|href)\s*=)\s*["'\`]${url}`,
    ],
    found = loads.flatMap((re) => [...code.matchAll(new RegExp(re, 'gi'))].map((m) => m[1])),
    logo = S.brand?.logo;
  if (/^\s*(https?:)?\/\//i.test(logo || '')) found.push(logo);
  return [...new Set(found)];
}

/**
 * Check the story and bundle everything into out as classic scripts, because ES modules do not load from file://.
 * @param {string} dir - deck folder with story.js
 * @param {string} out - delivery folder: new, empty, or an earlier build (its stills are kept)
 */
function build(dir, out) {
  if (!dir || !out) die('usage: build <deckDir> <outDir>');
  if (dir === out) die('outDir must differ from deckDir');
  const S = loadStory(dir);
  report(check(S));
  const ext = externalAssets(read(path.join(dir, 'index.html')) + read(path.join(dir, 'story.js')), S);
  if (ext.length) die(`external assets are not allowed, put the files in assets/: ${ext.join(', ')}`);
  const occupied = fs.existsSync(out) && fs.readdirSync(out).some((f) => f !== '.DS_Store');
  if (occupied && !isBuiltDeck(out) && !flags.includes('--force'))
    die(`${out} is not empty and is not a built 3D deck. Use another folder, or pass force to write into it`);
  fs.mkdirSync(out, { recursive: true });
  const js = ['engine/three.min.js', 'engine/kit.js', 'engine/objects.js', 'story.js', 'engine/engine.js']
    .map((f) => `/* ${path.basename(f)} */\n${read(path.join(dir, f))}`)
    .join('\n;\n');
  fs.writeFileSync(path.join(out, 'deck.js'), js);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]),
    html = read(path.join(dir, 'index.html'))
      .replace(/<!-- scripts -->[\s\S]*<!-- \/scripts -->/, '<script src="deck.js"></script>')
      .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${esc(S.title)}</title>`)
      .replace(/<html lang="[^"]*"/, `<html lang="${esc(S.lang || 'en')}"`);
  fs.writeFileSync(path.join(out, 'index.html'), html);
  fs.copyFileSync(path.join(dir, 'engine', 'THREE-LICENSE.txt'), path.join(out, 'THREE-LICENSE.txt'));
  if (fs.existsSync(path.join(dir, 'assets'))) fs.cpSync(path.join(dir, 'assets'), path.join(out, 'assets'), { recursive: true });
  console.log(
    JSON.stringify({
      success: true,
      out,
      steps: S.beats.length,
      bytes: fs.statSync(path.join(out, 'deck.js')).size,
      stills: fs.existsSync(path.join(out, 'stills')) ? 'kept: re-run stills if the scene changed' : 'missing: run stills next',
    }),
  );
}

/* ---------- Minimal Chrome DevTools client ---------- */
/** Start headless Chrome in a temporary profile and return a minimal DevTools client ({ page, close }). */
async function chrome() {
  const bin = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((c) => c && fs.existsSync(c));
  if (!bin) die('Chrome not found. Set CHROME_PATH');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deck3d-'));
  const gl = process.env.DECK3D_GL || (process.platform === 'darwin' ? 'metal' : 'default'),
    p = spawn(
      bin,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        '--mute-audio',
        '--ignore-gpu-blocklist',
        '--enable-unsafe-swiftshader',
        ...(gl === 'default' ? [] : [`--use-angle=${gl}`]),
        `--user-data-dir=${tmp}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
  const url = await new Promise((ok, no) => {
      let b = '';
      p.stderr.on('data', (d) => {
        b += d;
        const m = b.match(/listening on (ws:\S+)/);
        if (m) ok(m[1]);
      });
      setTimeout(() => no(new Error('Chrome did not start')), 20000);
    }),
    ws = new WebSocket(url);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const wait = new Map(),
    subs = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const w = wait.get(m.id);
      wait.delete(m.id);
      m.error ? w[1](new Error(m.error.message)) : w[0](m.result);
    } else subs.forEach((f) => f(m));
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((a, b) => {
      wait.set(++id, [a, b]);
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  return {
    close: async () => {
      const gone = new Promise((r) => p.once('exit', r));
      send('Browser.close').catch(() => {});
      await Promise.race([gone, sleep(5000)]);
      if (p.exitCode === null) p.kill('SIGKILL');
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (e) {
        console.log(`info  temp folder left behind: ${tmp} (${e.code})`);
      }
    },
    async page(w, h, { dpr = 1, mobile = false } = {}) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' }),
        { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }),
        S = (m, p) => send(m, p, sessionId),
        errors = [],
        requests = [];
      subs.push((m) => {
        if (m.sessionId !== sessionId) return;
        if (m.method === 'Runtime.exceptionThrown')
          errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
        if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type))
          errors.push(m.params.args.map((a) => a.value || a.description).join(' '));
        if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
      });
      for (const d of ['Page', 'Runtime', 'Network']) await S(`${d}.enable`);
      const P = {
        errors,
        requests,
        S,
        size: (W, H, d = dpr, mo = mobile) =>
          S('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: d, mobile: mo }),
        async open(u) {
          await S('Page.navigate', { url: 'about:blank' });
          await S('Page.navigate', { url: u });
          for (let n = 0; n < 150; n++) {
            await sleep(100);
            if (await P.ev('!!window.__deck3d && document.body.classList.contains("ready")').catch(() => 0)) return sleep(300);
          }
          throw new Error(`Page did not start: ${errors.join(' | ')}`);
        },
        async ev(x) {
          const r = await S('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
          return r.result.value;
        },
        async shot(f, o = { format: 'png' }) {
          const r = await S('Page.captureScreenshot', o);
          fs.writeFileSync(f, Buffer.from(r.data, 'base64'));
          return r.data.length;
        },
        async key(k, code = k) {
          const vk = { ArrowRight: 39, ArrowLeft: 37, Home: 36, End: 35, ' ': 32, Escape: 27 }[k] || k.toUpperCase().charCodeAt(0);
          await S('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk });
          await S('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
        },
        async click(x, y) {
          for (const type of ['mousePressed', 'mouseReleased'])
            await S('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
        },
      };
      await P.size(w, h);
      return P;
    },
  };
}
const url = (d, q = '') => pathToFileURL(path.join(d, 'index.html')).href + q,
  pad = (n) => String(n).padStart(2, '0');

/**
 * Render the fallback image of every step, wide (w01) and portrait (p01). Text stays out: the page draws it on top.
 * @param {string} out - built deck folder
 */
async function stills(out) {
  if (!isBuiltDeck(out)) die(`${out} is not a built 3D deck. Run build first`);
  const c = await chrome(),
    dir = path.join(out, 'stills');
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  try {
    for (const [pre, w, h, d] of [
      ['w', 1600, 900, 1],
      ['p', 390, 844, 2],
    ]) {
      const p = await c.page(w, h, { dpr: d });
      await p.open(url(out, '?fixed'));
      if (!(await p.ev('__deck3d.gl'))) throw new Error(`No WebGL in this Chrome: ${p.errors.join(' | ')}`);
      await p.ev(
        `(()=>{const s=document.createElement('style');s.textContent='#cap,#bar,#ui{visibility:hidden!important}';document.head.append(s)})()`,
      );
      n = await p.ev('__deck3d.count');
      for (let i = 0; i < n; i++) {
        await p.ev(`__deck3d.go(${i},{cut:1});__deck3d.settle()`);
        await sleep(1100);
        await p.shot(path.join(dir, `${pre}${pad(i + 1)}.jpg`), { format: 'jpeg', quality: 80 });
      }
    }
  } finally {
    await c.close();
  }
  // Drop stills of steps that no longer exist; never touch files with other names
  for (const f of fs.readdirSync(dir)) {
    const m = /^[wp](\d{2,})\.jpg$/.exec(f);
    if (m && Number(m[1]) > n) fs.unlinkSync(path.join(dir, f));
  }
  console.log(JSON.stringify({ success: true, stills: n * 2, dir }));
}

/** Runs in the page: everything a person would call "broken layout". */
const AUDIT = `(()=>{const o=[],R=e=>e.getBoundingClientRect(),W=innerWidth,H=innerHeight,cap=document.querySelector('#cap'),hit=(a,b,p=0)=>a.left<b.right-p&&a.right>b.left+p&&a.top<b.bottom-p&&a.bottom>b.top+p,tx=e=>{const r=document.createRange();r.selectNodeContents(e);return r.getBoundingClientRect()};
for(const e of document.querySelectorAll('#bar button,#ui.on button,#ui.on label,#cap .ln')){const r=e.classList.contains('ln')?tx(e):R(e);if(r.width&&(r.left<-1||r.right>W+1||r.top<-1||r.bottom>H+1))o.push('off screen: '+(e.id||e.textContent.trim().slice(0,24)))}
const bar=R(document.querySelector('#prog')),lines=[...cap.querySelectorAll('.ln')].map(tx),u=document.querySelector('#ui.on');for(const r of lines){if(hit(r,bar,1))o.push('caption covers the progress bar');if(u&&hit(r,R(u),1))o.push('caption covers the controls')}
if(+cap.dataset.fs<.8)o.push('too much text: shrunk to '+cap.dataset.fs);
const L=[...document.querySelectorAll('.lb.in')].filter(e=>e.style.visibility!=='hidden').map(e=>[e.textContent.trim().slice(0,18),R(e)]);L.forEach(([t,r],n)=>{if(r.left<-1||r.right>W+1||r.top<-1||r.bottom>H+1)o.push('label off screen: '+t);if(lines.some(q=>hit(r,q,3)))o.push('label over caption: '+t);if(u&&hit(r,R(u),2))o.push('label under controls: '+t);if(hit(r,bar,2))o.push('label over progress bar: '+t);for(const [s,q] of L.slice(n+1))if(hit(r,q,4))o.push('labels overlap: '+t+' / '+s)});return [...new Set(o)]})()`;

/**
 * Drive the built deck like a presenter and exit with code 1 on any failure.
 * @param {string} out - built deck folder
 * @param {string} shots - folder for screenshots to review by eye
 */
async function verify(out, shots) {
  if (!out || !shots) die('usage: verify <outDir> <shotsDir>');
  fs.mkdirSync(shots, { recursive: true });
  let bad = 0;
  const ok = (n, c, x = '') => {
      if (!c) bad++;
      console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? `  ${x}` : ''}`);
    },
    c = await chrome();
  try {
    const p = await c.page(1600, 900);
    await p.open(url(out));
    const N = await p.ev('__deck3d.count'),
      I = () => p.ev('__deck3d.i'),
      ST = () => p.ev('__deck3d.state()');
    ok(
      'WebGL world starts',
      await p.ev('__deck3d.gl'),
      await p.ev(
        `(()=>{try{const g=document.querySelector('#gl').getContext('webgl2'),e=g.getExtension('WEBGL_debug_renderer_info');return g.getParameter(e.UNMASKED_RENDERER_WEBGL)}catch(e){return 'none'}})()`,
      ),
    );
    if (!(await p.ev('__deck3d.gl'))) throw new Error(p.errors.join(' | '));
    console.log('info ', 'block counts', JSON.stringify((await p.ev('__deck3d.info()')).counts));
    // 1. Real-time play-through: speed, a frame in the middle of every flight, state at every step
    await p.ev(`window.ft=[];(l=>{const f=t=>{ft.push(t-l);l=t;requestAnimationFrame(f)};requestAnimationFrame(f)})(performance.now())`);
    const st = [],
      idle = async () => {
        for (let n = 0; n < 120 && (await p.ev('__deck3d.busy')); n++) await sleep(100);
        await sleep(1500);
      };
    await idle();
    st.push(await ST());
    if (!flags.includes('--quick')) {
      for (let i = 1; i < N; i++) {
        await p.key('ArrowRight');
        await sleep(1150);
        await p.shot(path.join(shots, `mid-${pad(i)}-${pad(i + 1)}.png`));
        await idle();
        st.push(await ST());
      }
      ok('steps forward to the end', (await I()) === N - 1, `${N} steps`);
      const ft = (await p.ev('ft')).slice(10).sort((a, b) => a - b),
        pc = (x) => ft[Math.floor(ft.length * x)];
      console.log(
        'info ',
        `frame time median ${pc(0.5).toFixed(1)} ms, p95 ${pc(0.95).toFixed(1)} ms (on this machine, screenshots included)`,
      );
      let same = 0;
      const diff = [];
      for (let i = N - 2; i >= 0; i--) {
        await p.key('ArrowLeft');
        await idle();
        if ((await ST()) === st[i]) same++;
        else diff.push(i + 1);
      }
      ok('stepping back restores every step exactly', same === N - 1, diff.length ? `different: ${diff}` : '');
      const jump = Math.min(9, N - 1);
      for (let n = 0; n < jump; n++) await p.key('ArrowRight');
      for (let n = 0; n < 3; n++) await p.key('ArrowLeft');
      await idle();
      ok('rapid keys land correctly', (await I()) === jump - 3 && (await ST()) === st[jump - 3]);
      await p.key('End');
      ok('End', (await I()) === N - 1);
      await p.key('Home');
      ok('Home', (await I()) === 0);
      await p.key(' ', 'Space');
      ok('Space', (await I()) === 1);
      await p.click(1000, 300);
      ok('click right half', (await I()) === 2);
      await p.click(60, 300);
      ok('click left edge', (await I()) === 1);
      await p.key('s');
      ok('sources panel', await p.ev(`getComputedStyle(document.querySelector('#src')).display!=='none'`));
      await p.key('n');
      ok('notes panel', await p.ev(`getComputedStyle(document.querySelector('#note')).display!=='none'`));
      await p.key('Escape');
    }
    // 2. Layout of every step at every size
    for (const [n, w, h, d] of [
      ['desk', 1600, 900, 1],
      ['laptop', 1280, 720, 1],
      ['tablet', 1024, 768, 1],
      ['phone', 390, 844, 2],
      ['small', 360, 640, 2],
      ['land', 844, 390, 2],
    ]) {
      await p.size(w, h, d, w < 900);
      await p.open(url(out, '?fixed'));
      await p.ev(
        `(()=>{const s=document.createElement('style');s.textContent='.ln{transition:none!important}';document.head.append(s)})()`,
      );
      const f = [];
      for (let i = 0; i < N; i++) {
        await p.ev(`__deck3d.go(${i},{cut:1});__deck3d.settle()`);
        await sleep(n === 'desk' || n === 'phone' ? 1000 : 250);
        const a = await p.ev(AUDIT);
        if (a.length) f.push(`${i + 1}: ${a.join(', ')}`);
        if (n === 'desk' || n === 'phone') await p.shot(path.join(shots, `${n}-${pad(i + 1)}.png`));
      }
      ok(`layout ${w}x${h}`, !f.length, f.join(' | '));
    }
    // 3. Fallbacks, touch, network
    await p.size(1600, 900, 1, false);
    await p.open(url(out, '#2'));
    ok('link to a step', (await I()) === 1);
    await p.ev(`document.querySelector('#gl').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()`);
    await sleep(900);
    const img = `document.body.classList.contains('nogl')&&document.querySelector('#still').naturalWidth>0`;
    ok('context loss switches to stills', await p.ev(img));
    await p.open(url(out, '?nogl'));
    await p.key('ArrowRight');
    await sleep(800);
    ok('no-WebGL mode steps through stills', (await p.ev(img)) && (await I()) === 1);
    let miss = 0;
    for (let i = 1; i <= N; i++) for (const a of 'wp') if (!fs.existsSync(path.join(out, 'stills', `${a}${pad(i)}.jpg`))) miss++;
    ok('a still exists for every step', !miss, miss ? `${miss} missing` : '');
    await p.shot(path.join(shots, 'fallback.png'));
    const m = await c.page(390, 844, { dpr: 2, mobile: true });
    await m.S('Emulation.setTouchEmulationEnabled', { enabled: true });
    await m.open(url(out));
    const swipe = async (a, b) => {
      await m.S('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a, y: 300 }] });
      await m.S('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: b, y: 304 }] });
      await m.S('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(500);
    };
    await swipe(320, 80);
    ok('swipe forward', (await m.ev('__deck3d.i')) === 1);
    await swipe(80, 320);
    ok('swipe back', (await m.ev('__deck3d.i')) === 0);
    const errs = [...p.errors, ...m.errors].filter((e) => !/context lost/i.test(e)),
      ext = [...p.requests, ...m.requests].filter((u) => !/^(file|data|blob|about):/.test(u));
    ok('no errors or warnings', !errs.length, [...new Set(errs)].slice(0, 5).join(' | '));
    ok('no network requests', !ext.length, ext.slice(0, 3).join(' '));
  } catch (e) {
    ok('run completed', false, e.message);
  } finally {
    await c.close();
  }
  console.log(
    bad ? `${bad} FAILED` : flags.includes('--quick') ? 'QUICK PASS (run without --quick before delivery)' : 'ALL PASS',
    '- now look at the images in',
    shots,
  );
  process.exit(bad ? 1 : 0);
}

const run = {
  scaffold: () => scaffold(args[0] || die('usage: scaffold <deckDir>')),
  check: () => {
    report(check(loadStory(args[0])));
    console.log('story ok');
  },
  build: () => build(...args),
  stills: () => stills(args[0] || die('usage: stills <outDir>')),
  verify: () => verify(...args),
}[cmd];
if (!run) die('use: scaffold | check | build | stills | verify');
await run();
