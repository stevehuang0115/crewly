/*
 * Crewly plugin kit: draws the common parts of a plugin screen from plain
 * data, in the Crewly IDE's look (crewly-kit.css). It only draws: reading and
 * writing app data stays in the plugin's own script, where every collection
 * is named in plain sight.
 *
 *   CrewlyKit.draw(document.getElementById('app'), {
 *     title: 'Video orders', sub: 'Updated 22:29 by the Flopost team',
 *     stats: [{ label: 'Waiting for you', value: 2, tone: 'wait' }],
 *     sections: [{ title: 'Waiting for you', tone: 'wait', cards: [{ title, note, chips: ['FLOP-212'],
 *       actions: [{ label: 'Watch', main: true, href: '…' }, { label: 'Ship it', onPick: () => … }] }] },
 *       { title: 'In progress', rows: [{ title, note, step: 'Editing', progress: 0.8, chips: ['FLOP-239'] }] }],
 *     empty: { title: 'No orders yet', note: 'The team writes them here.' },
 *   });
 *
 * More parts, for work with a list on one side and one thing open on the other
 * (mail, support tickets, a CRM):
 *   tabs:     [{ label: 'Needs you', count: 3, picked: true, onPick }]
 *   a section may hold  table: { columns: [{ key, label }], rows: [{ id, cells: { key: text | { label, tone } }, picked, onPick }] }
 *   a row may carry     picked, onPick, unread, time
 *   detail:   { title, sub, chips, onClose, fields: [{ label, value, onChange?, options? }],
 *               messages: [{ from, time, text, mine }],
 *               reply: { id, label, draft, placeholder, hint, actions: [{ label, main, onSend(text) }] } }
 * With `detail` the screen is two panes; on a phone the open thing takes the screen, with a way back.
 * What the owner has typed and where they were survives a redraw.
 *
 * Inside the Crewly IDE the kit follows the IDE by itself: light or dark, the
 * IDE's colours, the IDE's surface as the ground, and the IDE's page does the
 * scrolling (a two-pane screen keeps the pane and scrolls its own halves).
 * Nothing to call. `CrewlyKit.host()` says what the IDE handed over, or null.
 */
(function () {
  'use strict';

  /** One element with text and attributes; text is never read as HTML. */
  function el(tag, cls, text, attrs) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    Object.keys(attrs || {}).forEach(function (k) {
      if (attrs[k] !== undefined && attrs[k] !== null && attrs[k] !== false) node.setAttribute(k, attrs[k] === true ? '' : String(attrs[k]));
    });
    return node;
  }

  /** Only web and mail links are followed; anything else is shown as a plain button that does nothing. */
  function safeHref(href) {
    return typeof href === 'string' && /^(https?:|mailto:)/i.test(href) ? href : null;
  }

  function chips(list) {
    return (list || []).map(function (c) {
      return typeof c === 'string' ? el('span', 'ck-chip', c) : el('span', 'ck-chip', c.label, { 'data-tone': c.tone });
    });
  }

  function actions(list) {
    var box = el('div', 'ck-actions');
    (list || []).forEach(function (a) {
      var href = safeHref(a.href);
      var node = href ? el('a', 'ck-btn', a.label, { href: href, target: '_blank', rel: 'noopener', 'data-main': a.main }) : el('button', 'ck-btn', a.label, { type: 'button', 'data-main': a.main });
      if (!href && typeof a.onPick === 'function') {
        node.addEventListener('click', function () {
          // One press, one answer: the button rests until the plugin's own work is done.
          node.disabled = true;
          Promise.resolve()
            .then(a.onPick)
            .catch(function () {})
            .then(function () { node.disabled = false; });
        });
      }
      box.appendChild(node);
    });
    return box;
  }

  function card(c) {
    var node = el('div', 'ck-card', null, { 'data-tone': c.tone });
    node.appendChild(el('h3', '', c.title));
    if (c.note) node.appendChild(el('p', 'ck-note', c.note));
    var foot = actions(c.actions);
    chips(c.chips).forEach(function (x) { foot.appendChild(x); });
    if (foot.childNodes.length) node.appendChild(foot);
    return node;
  }

  function row(r) {
    var pick = typeof r.onPick === 'function';
    var node = el(pick ? 'button' : 'div', 'ck-row', null, { type: pick ? 'button' : undefined, 'aria-current': r.picked ? 'true' : undefined, 'data-unread': r.unread });
    if (pick) node.addEventListener('click', r.onPick);
    var grow = el(pick ? 'span' : 'div', 'ck-grow');
    grow.appendChild(el(pick ? 'strong' : 'h3', 'ck-row-title', r.title));
    if (r.note) grow.appendChild(el(pick ? 'span' : 'p', 'ck-note', r.note));
    node.appendChild(grow);
    if (r.time) node.appendChild(el('span', 'ck-time', r.time));
    if (r.step) {
      var step = el('div', 'ck-step', r.step, { 'data-tone': r.tone });
      if (typeof r.progress === 'number') {
        var bar = el('div', 'ck-bar');
        var fill = el('i');
        fill.style.width = Math.max(0, Math.min(1, r.progress)) * 100 + '%';
        bar.appendChild(fill);
        step.appendChild(bar);
      }
      node.appendChild(step);
    }
    chips(r.chips).forEach(function (x) { node.appendChild(x); });
    if (!pick && r.actions && r.actions.length) node.appendChild(actions(r.actions));
    return node;
  }

  function cell(v) {
    var td = el('td');
    if (v && typeof v === 'object') td.appendChild(el('span', 'ck-chip', v.label, { 'data-tone': v.tone }));
    else td.textContent = v === undefined || v === null ? '' : String(v);
    return td;
  }

  function table(t) {
    var wrap = el('div', 'ck-list ck-table-wrap');
    var node = el('table', 'ck-table');
    var head = el('tr');
    t.columns.forEach(function (c) { head.appendChild(el('th', '', c.label, { scope: 'col' })); });
    node.appendChild(el('thead')).appendChild(head);
    var body = node.appendChild(el('tbody'));
    (t.rows || []).forEach(function (r) {
      var pick = typeof r.onPick === 'function';
      var tr = el('tr', '', null, { 'aria-current': r.picked ? 'true' : undefined, tabindex: pick ? '0' : undefined, 'data-pick': pick });
      if (pick) {
        tr.addEventListener('click', r.onPick);
        tr.addEventListener('keydown', function (e) { if (e.key === 'Enter') r.onPick(); });
      }
      t.columns.forEach(function (c) { tr.appendChild(cell((r.cells || {})[c.key])); });
      body.appendChild(tr);
    });
    wrap.appendChild(node);
    return wrap;
  }

  function tabs(list) {
    var box = el('div', 'ck-tabs', null, { role: 'tablist' });
    list.forEach(function (t) {
      var b = el('button', 'ck-tab', t.label, { type: 'button', role: 'tab', 'aria-selected': String(Boolean(t.picked)) });
      if (t.count !== undefined && t.count !== null) b.appendChild(el('span', 'ck-count', t.count));
      if (typeof t.onPick === 'function') b.addEventListener('click', t.onPick);
      box.appendChild(b);
    });
    return box;
  }

  function field(f) {
    var id = 'ck-f-' + String(f.key || f.label).replace(/[^A-Za-z0-9_-]/g, '_');
    var box = el('div', 'ck-field');
    if (typeof f.onChange !== 'function') {
      box.appendChild(el('span', 'ck-label', f.label));
      box.appendChild(el('span', 'ck-value', f.value));
      return box;
    }
    box.appendChild(el('label', 'ck-label', f.label, { for: id }));
    var input;
    if (f.options) {
      input = el('select', 'ck-input', null, { id: id });
      f.options.forEach(function (o) {
        var opt = el('option', '', typeof o === 'string' ? o : o.label, { value: typeof o === 'string' ? o : o.value });
        input.appendChild(opt);
      });
      input.value = f.value === undefined || f.value === null ? '' : String(f.value);
    } else {
      input = el('input', 'ck-input', null, { id: id, type: 'text', 'data-ck-keep': id });
      input.value = f.value === undefined || f.value === null ? '' : String(f.value);
      input.defaultValue = input.value;
    }
    // Written when the owner is done with the field, not on every key.
    input.addEventListener('change', function () { f.onChange(input.value); });
    box.appendChild(input);
    return box;
  }

  function reply(r) {
    var id = 'ck-r-' + String(r.id || 'reply').replace(/[^A-Za-z0-9_-]/g, '_');
    var box = el('div', 'ck-reply');
    box.appendChild(el('label', 'ck-label', r.label || 'Reply', { for: id }));
    var area = el('textarea', 'ck-input', null, { id: id, rows: '5', placeholder: r.placeholder, 'data-ck-keep': id });
    area.value = r.draft || '';
    area.defaultValue = area.value;
    box.appendChild(area);
    if (r.hint) box.appendChild(el('p', 'ck-note', r.hint));
    box.appendChild(actions((r.actions || []).map(function (a) {
      return { label: a.label, main: a.main, onPick: function () { return a.onSend(area.value); } };
    })));
    return box;
  }

  function detail(d) {
    var node = el('aside', 'ck-detail');
    var head = el('div', 'ck-detail-head');
    if (typeof d.onClose === 'function') {
      var back = el('button', 'ck-btn ck-back', d.closeLabel || 'Back', { type: 'button' });
      back.addEventListener('click', d.onClose);
      head.appendChild(back);
    }
    var names = el('div', 'ck-grow');
    names.appendChild(el('h2', 'ck-title', d.title));
    if (d.sub) names.appendChild(el('div', 'ck-sub', d.sub));
    head.appendChild(names);
    chips(d.chips).forEach(function (x) { head.appendChild(x); });
    node.appendChild(head);
    if (d.fields && d.fields.length) {
      var fields = el('div', 'ck-fields');
      d.fields.forEach(function (f) { fields.appendChild(field(f)); });
      node.appendChild(fields);
    }
    if (d.messages && d.messages.length) {
      var thread = el('div', 'ck-thread');
      d.messages.forEach(function (m) {
        var msg = el('div', 'ck-msg', null, { 'data-mine': m.mine });
        var who = el('div', 'ck-msg-who', m.from);
        if (m.time) who.appendChild(el('span', 'ck-time', m.time));
        msg.appendChild(who);
        msg.appendChild(el('div', 'ck-msg-text', m.text));
        thread.appendChild(msg);
      });
      node.appendChild(thread);
    }
    if (d.note) node.appendChild(el('p', 'ck-note', d.note));
    if (d.reply) node.appendChild(reply(d.reply));
    if (d.actions && d.actions.length) node.appendChild(actions(d.actions));
    return node;
  }

  /** What the owner typed, and where they were, by field: a redraw must not lose a half-written answer. */
  function typed(root) {
    var out = {};
    Array.prototype.forEach.call(root.querySelectorAll('[data-ck-keep]'), function (n) {
      if (n.value !== n.defaultValue || n === document.activeElement) {
        out[n.getAttribute('data-ck-keep')] = { value: n.value, changed: n.value !== n.defaultValue, focus: n === document.activeElement, at: n.selectionStart };
      }
    });
    return out;
  }
  function retype(root, kept) {
    Array.prototype.forEach.call(root.querySelectorAll('[data-ck-keep]'), function (n) {
      var k = kept[n.getAttribute('data-ck-keep')];
      if (!k) return;
      if (k.changed) n.value = k.value;
      if (k.focus) {
        n.focus();
        try { n.setSelectionRange(k.at, k.at); } catch (e) { /* a field without a caret */ }
      }
    });
  }

  function empty(e) {
    var node = el('div', 'ck-empty', null, { role: 'status' });
    node.appendChild(el('b', '', e.title));
    if (e.note) node.appendChild(document.createTextNode(e.note));
    if (e.actions) node.appendChild(actions(e.actions));
    return node;
  }

  /**
   * Draw a screen into `root`, replacing what was there.
   *
   * @param {HTMLElement} root - Where the screen goes
   * @param {object} view - title, sub, stats, sections, empty (see the top of this file)
   */
  function draw(root, view) {
    var page = el('div', 'ck-page');
    if (view.title || view.sub) {
      var head = el('div');
      if (view.title) head.appendChild(el('h1', 'ck-title', view.title));
      if (view.sub) head.appendChild(el('div', 'ck-sub', view.sub));
      page.appendChild(head);
    }
    if (view.stats && view.stats.length) {
      var stats = el('div', 'ck-stats');
      view.stats.forEach(function (s) {
        var pick = typeof s.onPick === 'function';
        var node = el(pick ? 'button' : 'div', 'ck-stat', null, { 'data-tone': s.tone, type: pick ? 'button' : undefined, 'aria-pressed': pick ? String(Boolean(s.picked)) : undefined });
        node.appendChild(el('span', '', s.label));
        node.appendChild(el('b', '', s.value));
        if (pick) node.addEventListener('click', s.onPick);
        stats.appendChild(node);
      });
      page.appendChild(stats);
    }
    if (view.tabs && view.tabs.length) page.appendChild(tabs(view.tabs));
    var shown = 0;
    (view.sections || []).forEach(function (s) {
      var cards = s.cards || [];
      var rows = s.rows || [];
      var trows = s.table ? s.table.rows || [] : [];
      if (cards.length + rows.length + trows.length === 0) return;
      shown += 1;
      var sec = el('section', 'ck-section');
      if (s.title) sec.appendChild(el('h2', 'ck-head', s.title, { 'data-tone': s.tone }));
      if (cards.length) {
        var grid = el('div', 'ck-cards');
        cards.forEach(function (c) { grid.appendChild(card(Object.assign({ tone: s.tone }, c))); });
        sec.appendChild(grid);
      }
      if (rows.length) {
        var list = el('div', 'ck-list');
        rows.forEach(function (r) { list.appendChild(row(r)); });
        sec.appendChild(list);
      }
      if (trows.length) sec.appendChild(table(s.table));
      page.appendChild(sec);
    });
    if (shown === 0 && view.empty) page.appendChild(empty(view.empty));
    var kept = typed(root);
    if (view.detail) {
      var split = el('div', 'ck-split', null, { 'data-open': true });
      split.appendChild(page);
      split.appendChild(detail(view.detail));
      root.replaceChildren(split);
    } else {
      root.replaceChildren(page);
    }
    retype(root, kept);
    fills = Boolean(view.detail);
    bind();
    report();
  }

  // ---------------------------------------------------------------------
  // Inside the IDE. The Crewly page around the screen says what it looks
  // like (crewly.shell.onHost); the kit takes it over and reports how tall
  // the screen is so the IDE's page can scroll it.
  // ---------------------------------------------------------------------
  var HOST_VARS = { bg: '--ck-bg', surface: '--ck-surface', surface2: '--ck-surface-2', border: '--ck-border', text: '--ck-text', text2: '--ck-text-2', text3: '--ck-text-3', primary: '--ck-primary', onPrimary: '--ck-on-primary', link: '--ck-link', wait: '--ck-wait', done: '--ck-done', bad: '--ck-bad' };
  var hosted = null;
  var bound = false;
  var watching = false;
  var fills = false;
  var lastHeight;

  /** Take the IDE's look. Its colours go in a sheet placed first, so a plugin's own `--ck-*` still win. */
  function applyHost(info) {
    if (!info || (info.theme !== 'light' && info.theme !== 'dark')) return;
    hosted = info;
    var html = document.documentElement;
    html.setAttribute('data-ck-theme', info.theme);
    html.setAttribute('data-ck-host', '');
    var rules = [];
    Object.keys(HOST_VARS).forEach(function (k) {
      var v = info.tokens && info.tokens[k];
      if (typeof v === 'string' && /^(#[0-9a-f]{3,8}|rgba?\([0-9 .,%\/]+\))$/i.test(v)) rules.push(HOST_VARS[k] + ':' + v);
    });
    var sheet = document.getElementById('ck-host-colours');
    if (!sheet) {
      sheet = el('style', '', null, { id: 'ck-host-colours' });
      var head = document.head || html;
      head.insertBefore(sheet, head.firstChild);
    }
    sheet.textContent = ':root[data-ck-host]{' + rules.join(';') + '}';
    report();
  }

  /** Tell the IDE how tall the screen is; a two-pane screen asks for the pane instead. */
  function report() {
    // The IDE can say what it looks like while this script still runs in the head: no body yet, nothing to measure.
    if (!hosted || !document.body || !window.crewly || !window.crewly.shell || typeof window.crewly.shell.setHeight !== 'function') return;
    var h = fills ? null : Math.ceil(document.body.getBoundingClientRect().height);
    if (h === lastHeight) return;
    lastHeight = h;
    Promise.resolve(window.crewly.shell.setHeight(h)).catch(function () {});
  }

  /** Follow the screen's height once the page has a body. */
  function watch() {
    if (watching || !document.body || typeof ResizeObserver !== 'function') return;
    watching = true;
    new ResizeObserver(report).observe(document.body);
  }

  /** Start listening to the IDE once Crewly's own script is there (it may load after the kit). */
  function bind() {
    watch();
    if (bound || !window.crewly || !window.crewly.shell || typeof window.crewly.shell.onHost !== 'function') return;
    bound = true;
    window.crewly.shell.onHost(applyHost);
  }

  // Before anything that talks to the IDE: whatever happens there, a screen can still draw.
  window.CrewlyKit = { draw: draw, el: el, host: function () { return hosted; } };
  bind();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      bind();
      report();
    });
  }
})();
