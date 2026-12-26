/*
 * Checks of the plugin kit (config/plugin-kit/crewly-kit.js) in a real page
 * model. Run by plugin-kit.test.ts in its own process: jsdom does not load
 * inside the backend's test transform.
 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SRC = readFileSync(path.resolve(__dirname, '../../../../config/plugin-kit/crewly-kit.js'), 'utf8');
function page() {
  const dom = new JSDOM('<!DOCTYPE html><body><div id="app"></div></body>', { runScripts: 'outside-only' });
  dom.window.eval(SRC);
  return { kit: dom.window.CrewlyKit, root: dom.window.document.getElementById('app') };
}

(async () => {
  // Numbers, cards with choices, rows; a section with nothing in it is left out.
  {
    const { kit, root } = page();
    const picked = [];
    kit.draw(root, {
      stats: [{ label: 'Waiting', value: 1, tone: 'wait', onPick: () => picked.push('stat') }],
      sections: [
        { title: 'Waiting', tone: 'wait', cards: [{ title: 'Cut v6', note: 'Ship or redo?', chips: ['FLOP-1'], actions: [{ label: 'Watch', main: true, href: 'https://example.com/v' }, { label: 'Ship', onPick: () => picked.push('ship') }] }] },
        { title: 'Doing', rows: [{ title: 'Ep 22', step: 'Editing', progress: 0.8 }] },
        { title: 'Nothing', rows: [] },
      ],
      empty: { title: 'No work yet' },
    });
    assert.equal(root.querySelectorAll('.ck-head').length, 2);
    assert.equal(root.querySelector('.ck-card').getAttribute('data-tone'), 'wait');
    assert.equal(root.querySelector('.ck-bar > i').style.width, '80%');
    assert.equal(root.querySelector('.ck-empty'), null);
    root.querySelector('.ck-stat').click();
    root.querySelector('button.ck-btn').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(picked, ['stat', 'ship']);

    kit.draw(root, { sections: [{ title: 'Waiting', cards: [] }], empty: { title: 'No work yet', note: 'The team fills this.' } });
    assert.equal(root.querySelector('.ck-empty').textContent, 'No work yetThe team fills this.');
  }
  // Text is text; only web and mail links are followed.
  {
    const { kit, root } = page();
    kit.draw(root, { sections: [{ cards: [{ title: '<img src=x onerror=alert(1)>', actions: [{ label: 'Bad', href: 'javascript:alert(1)' }, { label: 'Good', href: 'https://example.com' }] }] }] });
    assert.equal(root.querySelector('img'), null);
    assert.equal(root.querySelector('h3').textContent, '<img src=x onerror=alert(1)>');
    assert.deepEqual([...root.querySelectorAll('a')].map((a) => a.getAttribute('href')), ['https://example.com']);
  }
  // One thing open beside the list; a redraw keeps the half-written answer; another thing gets its own draft.
  {
    const { kit, root } = page();
    const sent = [];
    const view = (id, draft) => ({
      tabs: [{ label: 'Needs you', count: 1, picked: true }],
      sections: [{ rows: [{ title: 'Refund', unread: true, picked: true, onPick: () => undefined }], table: { columns: [{ key: 'who', label: 'Who' }], rows: [{ cells: { who: { label: 'Lin', tone: 'wait' } } }] } }],
      detail: { title: 'Refund', fields: [{ label: 'Stage', value: 'New' }], messages: [{ from: 'Lin', text: 'Cup arrived cracked' }], reply: { id, draft, actions: [{ label: 'Send', main: true, onSend: (t) => { sent.push(t); } }] } },
    });
    kit.draw(root, view('t1', 'Dear Lin, refunded.'));
    assert.ok(root.querySelector('.ck-split'));
    assert.equal(root.querySelector('.ck-tab').getAttribute('aria-selected'), 'true');
    assert.equal(root.querySelector('.ck-table .ck-chip').textContent, 'Lin');
    assert.equal(root.querySelector('textarea').value, 'Dear Lin, refunded.');

    root.querySelector('textarea').value = 'My own words';
    kit.draw(root, view('t1', 'A newer draft from the team'));
    assert.equal(root.querySelector('textarea').value, 'My own words');

    root.querySelector('.ck-reply .ck-btn').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(sent, ['My own words']);

    kit.draw(root, view('t2', 'Draft for another thread'));
    assert.equal(root.querySelector('textarea').value, 'Draft for another thread');
  }
  process.stdout.write('kit ok\n');
})().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  process.exit(1);
});
