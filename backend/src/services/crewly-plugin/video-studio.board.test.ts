// @ts-nocheck -- DOM types are deliberately not loaded: a `lib="dom"` reference here leaks into the shared ts-jest
// program and breaks fetch/Buffer typings of unrelated backend suites (CI shard 1). The page runs in jsdom.
/**
 * Behaviour tests for the clip board page (ui/index.html), run in jsdom with a mock `window.crewly`.
 * They cover live updates, failed sends, mixed films, redo state, error text and the documented data contract.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Minimal shape of the jsdom API this test uses (the package ships no types here). */
interface JSDOM { window: Window & typeof globalThis }
type JSDOMCtor = new (html: string, opts: Record<string, unknown>) => JSDOM;
// The workspace's frontend jsdom (26) is used: the root jsdom (27) needs ESM-only
// dependencies that jest's CommonJS transform cannot load.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const JSDOM = (require('../../../../frontend/node_modules/jsdom') as { JSDOM: JSDOMCtor }).JSDOM;

const PAGE = fs.readFileSync(path.join(__dirname, '../../../../config/plugins/video-studio/ui/index.html'), 'utf8');
const SKILL = fs.readFileSync(
  path.join(__dirname, '../../../../config/skills/agent/marketplace/flow-generate-video/SKILL.md'),
  'utf8'
);

interface Doc { id: string; data: Record<string, unknown>; updatedAt?: number }
interface Mock {
  clips: Doc[]; films: Doc[]; fail: { list: boolean; update: boolean; notify: boolean };
  updates: Array<{ id: string; patch: Record<string, unknown> }>; notified: string[];
  subs: Array<() => void>; files: string[]; opened: string[];
}

const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };

async function boot(seed: Partial<Mock> = {}, storage?: string): Promise<{ dom: JSDOM; m: Mock; doc: Document }> {
  const m: Mock = {
    clips: [], films: [], fail: { list: false, update: false, notify: false },
    updates: [], notified: [], subs: [], files: [], opened: [], ...seed,
  };
  const dom = new JSDOM(PAGE, {
    runScripts: 'dangerously', url: 'https://app.test/',
    beforeParse(w: Window & typeof globalThis) {
      if (storage) w.localStorage.setItem('video-studio-clip-board', storage);
      (w as unknown as { crewly: unknown }).crewly = {
        ready: Promise.resolve(),
        db: {
          list: async (name: string) => {
            if (m.fail.list) throw new Error('offline');
            return { docs: (name === 'clips' ? m.clips : m.films).map((d) => ({ ...d })) };
          },
          update: async (_c: string, id: string, patch: Record<string, unknown>) => {
            if (m.fail.update) throw new Error('write failed');
            m.updates.push({ id, patch });
            const d = m.clips.find((x) => x.id === id);
            if (d) d.data = { ...d.data, ...patch };
          },
          subscribe: (_n: string, cb: () => void) => { m.subs.push(cb); },
        },
        files: { url: async (id: string) => { m.files.push(id); return 'https://files.test/' + id; } },
        shell: { openExternal: async (u: string) => { m.opened.push(u); } },
        notify: async (t: string) => { if (m.fail.notify) throw new Error('agent unreachable'); m.notified.push(t); },
      };
    },
  });
  await flush();
  return { dom, m, doc: dom.window.document };
}

const clip = (id: string, index: number, extra: Record<string, unknown> = {}): Doc =>
  ({ id, data: { filmId: 'f1', index, title: 'Clip ' + index + ' title', seconds: 8, credits: 10, verdict: 'passed', ...extra } });
const film = (id: string, name: string, updatedAt: number): Doc =>
  ({ id, updatedAt, data: { name, creditBudget: 100, creditsUsed: 30 } });
const text = (d: Document, sel: string): string => (d.querySelector(sel) as HTMLElement).textContent || '';
const click = (e: Element | null): void => { (e as HTMLElement).dispatchEvent(new (e!.ownerDocument.defaultView as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent('click', { bubbles: true })); };
const button = (d: Document, label: RegExp): HTMLButtonElement =>
  Array.from(d.querySelectorAll('button')).find((b) => label.test(b.textContent || '')) as HTMLButtonElement;
const type = (ta: HTMLTextAreaElement, v: string): void => {
  ta.value = v; ta.dispatchEvent(new (ta.ownerDocument.defaultView as unknown as { Event: typeof Event }).Event('input', { bubbles: true }));
};

describe('clip board page', () => {
  it('keeps the typed comment and focus when a live update re-renders the card', async () => {
    const { m, doc } = await boot({ clips: [clip('a', 1), clip('b', 2)], films: [film('f1', 'Harbor', 1)] });
    click(button(doc, /Comment/));
    await flush();
    const ta = doc.querySelector('textarea') as HTMLTextAreaElement;
    ta.focus(); type(ta, 'make the sky warmer');
    m.clips[1].data = { ...m.clips[1].data, note: 'changed by the agent' };
    m.subs.forEach((cb) => cb());
    await flush();
    const after = doc.querySelector('textarea') as HTMLTextAreaElement;
    expect(after.value).toBe('make the sky warmer');
    expect(doc.activeElement).toBe(after);
    expect(doc.body.textContent).toContain('changed by the agent');
  });

  it('keeps the box and text when the agent cannot be told, and does not save the comment twice on retry', async () => {
    const { m, doc } = await boot({ clips: [clip('a', 1)], films: [film('f1', 'Harbor', 1)] });
    click(button(doc, /Comment/)); await flush();
    type(doc.querySelector('textarea') as HTMLTextAreaElement, 'darker please');
    m.fail.notify = true;
    click(button(doc, /Send comment/)); await flush();
    const ta = doc.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta).not.toBeNull();
    expect(ta.value).toBe('darker please');
    expect(text(doc, '.sent')).toContain('Could not send the comment: agent unreachable. Your text is kept.');
    m.fail.notify = false;
    click(button(doc, /Send comment/)); await flush();
    expect(m.updates.filter((u) => 'lastComment' in u.patch)).toHaveLength(1);
    expect(m.notified).toHaveLength(1);
    expect(m.notified[0]).toContain('darker please');
    expect(doc.querySelector('textarea')).toBeNull();
  });

  it('keeps the text when saving the comment itself fails', async () => {
    const { m, doc } = await boot({ clips: [clip('a', 1)], films: [film('f1', 'Harbor', 1)] });
    click(button(doc, /Comment/)); await flush();
    type(doc.querySelector('textarea') as HTMLTextAreaElement, 'keep me');
    m.fail.update = true;
    click(button(doc, /Send comment/)); await flush();
    expect((doc.querySelector('textarea') as HTMLTextAreaElement).value).toBe('keep me');
    expect(m.notified).toHaveLength(0);
  });

  it('shows only the newest film\'s clips, with that film\'s name and credits', async () => {
    const { doc } = await boot({
      clips: [clip('old1', 1, { filmId: 'f0', credits: 50 }), clip('n1', 1), clip('n2', 2)],
      films: [film('f0', 'Old film', 1), film('f1', 'New film', 2)],
    });
    expect(doc.querySelectorAll('article.card')).toHaveLength(2);
    expect(text(doc, '#sub')).toContain('New film');
    expect(text(doc, '#sub')).not.toContain('Old film');
    expect(text(doc, '#creditsText')).toContain('Credits used: 30 of 100');
    expect(doc.querySelector('[data-crewly-id="clip-old1"]')).toBeNull();
  });

  it('does not use the handler doc as a film', async () => {
    const { doc } = await boot({
      clips: [clip('a', 1)],
      films: [film('f1', 'Harbor', 1), { id: 'handler', updatedAt: 9, data: { handledBy: 'Sam (team leader)', nobodyHandles: false } }],
    });
    expect(text(doc, '#sub')).toContain('Harbor');
    expect(text(doc, '#handler')).toContain('Sam (team leader)');
  });

  it('shows a saved redo request from the doc, disables Redo, and survives a reload', async () => {
    const seed = { clips: [clip('a', 1, { verdict: 'redo', redoRequested: true, notifiedAt: 5 })], films: [film('f1', 'Harbor', 1)] };
    const { doc } = await boot(seed);
    expect(text(doc, '.tag')).toContain('Redo requested');
    expect(text(doc, '.tag')).not.toContain('Needs a redo');
    const redo = button(doc, /Redo requested/);
    expect(redo.disabled).toBe(true);
    expect(text(doc, '.sent')).toContain('Redo requested.');
  });

  it('writes redoRequested and notifies once when Redo is clicked, then locks the button', async () => {
    const { m, doc } = await boot({ clips: [clip('a', 1, { verdict: 'redo' })], films: [film('f1', 'Harbor', 1)] });
    click(button(doc, /Redo this clip/)); await flush();
    expect(m.updates[0].patch.redoRequested).toBe(true);
    expect(m.notified).toHaveLength(1);
    expect(button(doc, /Redo requested/).disabled).toBe(true);
  });

  it('lets a redo be sent again when the agent was not told, without writing the flag twice', async () => {
    const { m, doc } = await boot({ clips: [clip('a', 1, { verdict: 'redo' })], films: [film('f1', 'Harbor', 1)] });
    m.fail.notify = true;
    click(button(doc, /Redo this clip/)); await flush();
    expect(text(doc, '.sent')).toContain('Could not send the redo request: agent unreachable');
    m.fail.notify = false;
    click(button(doc, /Send again/)); await flush();
    expect(m.updates.filter((u) => 'redoRequested' in u.patch)).toHaveLength(1);
    expect(m.notified).toHaveLength(1);
    expect(m.updates.some((u) => typeof u.patch.notifiedAt === 'number')).toBe(true);
  });

  it('still offers Send again after a reload when the agent was never told', async () => {
    const { doc } = await boot({ clips: [clip('a', 1, { verdict: 'redo', redoRequested: true })], films: [film('f1', 'Harbor', 1)] });
    const again = button(doc, /Send again/);
    expect(again.disabled).toBe(false);
    expect(text(doc, '.sent')).toContain('has not been told yet');
  });

  it('orders films by an ISO updatedAt string', async () => {
    const f = (id: string, name: string, at: string): Doc => ({ id, updatedAt: at as unknown as number, data: { name } });
    const { doc } = await boot({ clips: [clip('a', 1, { filmId: 'new' })], films: [f('old', 'Old film', '2026-12-01T10:00:00Z'), f('new', 'New film', '2026-12-19T10:00:00Z')] });
    expect(text(doc, '#sub')).toContain('New film');
  });

  it('says a comment is saved, not sent, when nobody handles changes', async () => {
    const { doc } = await boot({ clips: [clip('a', 1)], films: [film('f1', 'Harbor', 1), { id: 'handler', data: { nobodyHandles: true } }] });
    click(button(doc, /Comment/)); await flush();
    type(doc.querySelector('textarea') as HTMLTextAreaElement, 'warmer sky');
    click(button(doc, /Send comment/)); await flush();
    expect(text(doc, '.sent')).toContain('Comment saved');
    expect(text(doc, '.sent')).not.toContain('Comment sent');
  });

  it('shows the saved comment bubble, the sent line and Comment again, and keeps them after a reload', async () => {
    const handler = { id: 'handler', data: { handledBy: 'Sam (team leader)' } };
    const { m, doc } = await boot({ clips: [clip('a', 1)], films: [film('f1', 'Harbor', 1), handler] });
    click(button(doc, /Comment/)); await flush();
    type(doc.querySelector('textarea') as HTMLTextAreaElement, 'Keep two wings only.');
    click(button(doc, /Send comment/)); await flush();
    expect(text(doc, '.bubble')).toContain('You \u00b7 just now');
    expect(text(doc, '.bubble')).toContain('Keep two wings only.');
    expect(text(doc, '.sent')).toContain('Sent. Sam (team leader) will handle it.');
    expect(button(doc, /Comment again/)).not.toBeNull();
    // A new page over the same saved docs still shows it.
    const again = await boot({ clips: m.clips, films: [film('f1', 'Harbor', 1), handler] });
    expect(text(again.doc, '.bubble')).toContain('Keep two wings only.');
    expect(text(again.doc, '.sent')).toContain('Sent. Sam (team leader) will handle it.');
  });

  it('says a saved comment was not sent when the agent was never told', async () => {
    const { doc } = await boot({ clips: [clip('a', 1, { lastComment: 'warmer', lastCommentAt: Date.now() })], films: [film('f1', 'Harbor', 1)] });
    expect(text(doc, '.bubble')).toContain('warmer');
    expect(text(doc, '.sent')).toContain('has not been told yet');
  });

  it('shows who handles changes in the empty state and in the error state', async () => {
    const handler = { id: 'handler', data: { handledBy: 'Sam (team leader)' } };
    const empty = await boot({ clips: [], films: [handler] });
    expect(text(empty.doc, '#handler')).toContain('Changes you ask for here are handled by Sam (team leader)');
    expect(empty.doc.getElementById('empty')?.hidden).toBe(false);
    const cache = JSON.stringify({ clips: [clip('a', 1)], films: [film('f1', 'Harbor', 1), handler] });
    const err = await boot({ fail: { list: true, update: false, notify: false } }, cache);
    expect(text(err.doc, '#handler')).toContain('handled by Sam (team leader)');
    expect(text(err.doc, '#errorText')).toContain('Showing the clips we saved last time. Nothing was lost.');
    expect((button(err.doc, /Comment/) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps a playing video element across a live update', async () => {
    const { m, doc } = await boot({ clips: [clip('a', 1, { fileId: 'file-a' })], films: [film('f1', 'Harbor', 1)] });
    click(doc.querySelector('button.play')); await flush();
    const vid = doc.querySelector('video');
    expect(vid).not.toBeNull();
    m.clips[0].data = { ...m.clips[0].data, note: 'new note' };
    m.subs.forEach((cb) => cb()); await flush();
    expect(doc.querySelector('video')).toBe(vid);
    expect(doc.body.textContent).toContain('new note');
  });

  it('shows an error and the play button again when a video fails to load', async () => {
    const { dom, doc } = await boot({ clips: [clip('a', 1, { fileId: 'file-a' })], films: [film('f1', 'Harbor', 1)] });
    click(doc.querySelector('button.play')); await flush();
    const vid = doc.querySelector('video') as HTMLVideoElement;
    vid.dispatchEvent(new (dom.window as unknown as { Event: typeof Event }).Event('error'));
    await flush();
    expect(doc.querySelector('video')).toBeNull();
    expect(doc.querySelector('button.play')).not.toBeNull();
    expect(text(doc, '.sent')).toContain('Could not play this clip');
  });

  it('says "saved last time" only when cached clips are shown', async () => {
    const none = await boot({ fail: { list: true, update: false, notify: false } });
    expect(text(none.doc, '#error')).toContain("Couldn't reach Crewly");
    expect(text(none.doc, '#errorText')).not.toContain('saved last time');
    expect(text(none.doc, '#errorText')).toContain('No clips are saved on this device yet');

    const cache = JSON.stringify({ clips: [clip('a', 1)], films: [film('f1', 'Harbor', 1)] });
    const some = await boot({ fail: { list: true, update: false, notify: false } }, cache);
    expect(text(some.doc, '#errorText')).toContain('Showing the clips we saved last time');
    expect(some.doc.querySelectorAll('article.card')).toHaveLength(1);
  });

  it('shows the nobody banner on an empty board and a Choose button that explains where to go', async () => {
    const { doc } = await boot({ films: [{ id: 'handler', data: { nobodyHandles: true } }] });
    expect(doc.getElementById('nobody')!.hidden).toBe(false);
    expect(text(doc, '#nobodyTitle')).toContain('Nobody is handling changes here');
    click(button(doc, /Choose who handles changes/)); await flush();
    expect(doc.getElementById('chooseHelp')!.hidden).toBe(false);
  });

  it('shows the redo banner and the redrawing note', async () => {
    const { doc } = await boot({ clips: [clip('a', 3, { verdict: 'redrawing', draw: 1, maxDraws: 2 })], films: [film('f1', 'Harbor', 1)] });
    expect(text(doc, '#redoBanner')).toContain('Redoing 1 clip');
    expect(text(doc, '#redoBanner')).toContain('You have 2 redraws per clip');
    expect(doc.body.textContent).toContain('This can take a few minutes');
    expect(doc.body.textContent).not.toContain('more credits');
    expect(text(doc, '#redoBanner')).not.toContain("didn't pass review");
  });

  it('plays a clip through its file id, and opens a link only for https', async () => {
    const { m, doc } = await boot({ clips: [clip('a', 1, { fileId: 'file-9' }), clip('b', 2, { videoUrl: 'javascript:alert(1)' })], films: [film('f1', 'Harbor', 1)] });
    const plays = doc.querySelectorAll('button.play') as NodeListOf<HTMLButtonElement>;
    expect(plays[1].disabled).toBe(true);
    click(plays[0]); await flush();
    expect(m.files).toEqual(['file-9']);
    expect((doc.querySelector('video') as HTMLVideoElement).src).toBe('https://files.test/file-9');
    expect(m.opened).toEqual([]);
  });

  it('never renders agent text as markup', async () => {
    const { doc } = await boot({ clips: [clip('a', 1, { title: '<img src=x onerror=alert(1)>' })], films: [film('f1', 'Harbor', 1)] });
    expect(doc.querySelector('img')).toBeNull();
    expect(doc.body.textContent).toContain('<img src=x');
  });

  it('uses no syntax newer than ES2019 in the page script', () => {
    expect(PAGE).not.toMatch(/\?\.|\?\?|replaceAll\(|\.at\(|structuredClone/);
  });
});

describe('data contract in the skill', () => {
  const section = SKILL.slice(SKILL.indexOf('### Clip board data'));
  const used = [
    'filmId', 'index', 'title', 'seconds', 'credits', 'verdict', 'note', 'draw', 'maxDraws',
    'redoRequested', 'fileId', 'videoUrl', 'name', 'creditBudget', 'creditsUsed',
    'handledBy', 'nobodyHandles', 'nobodyReason',
  ];
  it('documents every field the page reads', () => {
    for (const f of used) {
      expect(section).toContain('`' + f + '`');
      expect(PAGE).toMatch(new RegExp('\\b' + f + '\\b'));
    }
  });
  it('documents every verdict value the page understands', () => {
    for (const v of ['passed', 'redrawing', 'redo', 'failed']) {
      expect(section).toContain('`' + v + '`');
      expect(PAGE).toContain("'" + v + "'");
    }
  });
  it('tells the agent what to do after a redo request', () => {
    expect(section).toContain('clear `redoRequested`');
    expect(section).toContain('`redrawing`');
  });
});
