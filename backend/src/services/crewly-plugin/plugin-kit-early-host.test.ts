/**
 * The kit runs in the head of a plugin's screen. Inside the IDE, Crewly's own
 * script may already know what the IDE looks like at that moment, before the
 * page has a body. The kit must still come up, or the screen stays empty.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const KIT = fs.readFileSync(path.join(__dirname, '../../../../config/plugin-kit/crewly-kit.js'), 'utf8');

/** A page that is still in its head: no body yet. */
function pageInHead(): { window: Record<string, unknown>; heights: Array<number | null>; arrive: () => void } {
  const heights: Array<number | null> = [];
  const later: Array<() => void> = [];
  const node = (): Record<string, unknown> => ({ setAttribute: () => undefined, appendChild: () => undefined, insertBefore: () => undefined, style: {}, firstChild: null, textContent: '' });
  const document: Record<string, unknown> = {
    readyState: 'loading',
    body: null,
    head: node(),
    documentElement: node(),
    getElementById: () => null,
    createElement: node,
    createTextNode: node,
    addEventListener: (_name: string, fn: () => void) => later.push(fn),
  };
  const host = { theme: 'light', tokens: { text: 'rgb(20 27 58)' } };
  const window: Record<string, unknown> = {
    document,
    crewly: {
      shell: {
        // Crewly's script calls back at once when the IDE has already spoken.
        onHost: (fn: (h: unknown) => void) => fn(host),
        setHeight: (h: number | null) => {
          heights.push(h);
          return Promise.resolve({ applied: true });
        },
      },
    },
  };
  window.window = window;
  return {
    window,
    heights,
    arrive: () => {
      document.body = { ...node(), getBoundingClientRect: () => ({ height: 420.2 }) };
      document.readyState = 'interactive';
      later.forEach((fn) => fn());
    },
  };
}

describe('plugin kit, told the IDE look before the page has a body', () => {
  it('still comes up, and reports the height once there is a body', () => {
    const page = pageInHead();
    vm.runInNewContext(KIT, { ...page.window, Promise, Math, Object, Boolean, setTimeout });
    const kit = page.window.CrewlyKit as { draw: unknown; host: () => { theme: string } | null } | undefined;

    expect(typeof kit?.draw).toBe('function');
    expect(kit?.host()?.theme).toBe('light');
    expect(page.heights).toEqual([]);

    page.arrive();
    expect(page.heights).toEqual([421]);
  });
});
