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
    var node = el('div', 'ck-row');
    var grow = el('div', 'ck-grow');
    grow.appendChild(el('h3', '', r.title));
    if (r.note) grow.appendChild(el('p', 'ck-note', r.note));
    node.appendChild(grow);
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
    if (r.actions && r.actions.length) node.appendChild(actions(r.actions));
    return node;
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
    var shown = 0;
    (view.sections || []).forEach(function (s) {
      var cards = s.cards || [];
      var rows = s.rows || [];
      if (cards.length + rows.length === 0) return;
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
      page.appendChild(sec);
    });
    if (shown === 0 && view.empty) page.appendChild(empty(view.empty));
    root.replaceChildren(page);
  }

  window.CrewlyKit = { draw: draw, el: el };
})();
