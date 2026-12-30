/*
 * The page around a plugin's screen, on this computer's own Crewly.
 *
 * It frames the plugin's files in a sandbox with no origin and answers the
 * screen's `crewly.*` calls (sdk.js) over a MessagePort, the way the Crewly
 * Apps host's page does. The screen never talks to the network itself: every
 * read and write goes from here to this computer's backend, under this page's
 * own address (which carries the key of this one screen).
 *
 * With the IDE around it, it passes on what the IDE looks like (light or
 * dark, its colours) and tells the IDE how tall the screen is.
 */
(function () {
  'use strict';

  var frame = document.getElementById('screen');
  var base = location.pathname.replace(/[^/]*$/, '');
  var appId = base.split('/').slice(-3)[0] || null;
  var hosted = window.parent !== window;
  var port = null;
  var doc = null;
  var host = null;
  var subs = {};
  var seq = null;
  var polling = false;
  var MAX_HEIGHT = 100000;
  var POLL_MS = 3000;
  var POLL_MAX_MS = 30000;
  var UNAVAILABLE = { code: 'not_available', message: 'This is not available on this computer yet. Open the plugin on crewlyai.com to use it.' };

  function enc(v) {
    if (typeof v !== 'string' || !v) throw { code: 'validation', message: 'A collection and a document id are text.' };
    return encodeURIComponent(v);
  }

  /** One call to this computer's backend; rejects with `{ code, message }`. */
  function api(method, path, body) {
    return fetch(base + path, {
      method: method,
      headers: body === undefined ? { 'X-Crewly-Screen': '1' } : { 'X-Crewly-Screen': '1', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    }).then(
      function (res) {
        return res.json().then(
          function (json) {
            if (res.ok && json && json.success) return json.data;
            throw { code: (json && json.code) || 'error', message: (json && json.error) || 'Request failed (' + res.status + ')' };
          },
          function () {
            throw { code: 'error', message: 'Request failed (' + res.status + ')' };
          },
        );
      },
      function () {
        throw { code: 'network', message: 'This computer did not answer.' };
      },
    );
  }

  function query(o) {
    var parts = [];
    Object.keys(o).forEach(function (k) {
      if (o[k] !== undefined && o[k] !== null) parts.push(k + '=' + encodeURIComponent(String(o[k])));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }

  /** Follow the app's change feed while the screen has a subscription. */
  function poll(delay) {
    if (polling) return;
    polling = true;
    var loop = function (wait) {
      setTimeout(function () {
        if (Object.keys(subs).length === 0) {
          polling = false;
          return;
        }
        api('GET', 'changes' + query({ since: seq })).then(
          function (page) {
            var first = seq === null;
            if (typeof page.seq === 'number') seq = page.seq;
            if (!first && port) {
              (page.changes || []).forEach(function (change) {
                Object.keys(subs).forEach(function (id) {
                  var want = subs[id];
                  if (want && (want.collection === null || want.collection === change.collection)) port.postMessage({ sub: Number(id), change: change });
                });
              });
            }
            loop(POLL_MS);
          },
          function () {
            loop(Math.min(POLL_MAX_MS, Math.max(POLL_MS, wait * 2)));
          },
        );
      }, wait);
    };
    loop(delay || 0);
  }

  var handlers = {
    'db.list': function (p) {
      return api('GET', 'data/' + enc(p.collection) + query({ limit: p.limit, after: p.after }));
    },
    'db.get': function (p) {
      return api('GET', 'data/' + enc(p.collection) + '/' + enc(p.id));
    },
    'db.set': function (p) {
      return api('PUT', 'data/' + enc(p.collection) + '/' + enc(p.id), { data: p.data });
    },
    'db.add': function (p) {
      return api('POST', 'data/' + enc(p.collection), { data: p.data });
    },
    'db.update': function (p) {
      return api('PATCH', 'data/' + enc(p.collection) + '/' + enc(p.id), { data: p.data, ifRev: p.ifRev });
    },
    'db.delete': function (p) {
      return api('DELETE', 'data/' + enc(p.collection) + '/' + enc(p.id));
    },
    'db.subscribe': function (p) {
      if (typeof p.sub !== 'number') throw { code: 'validation', message: 'Bad subscription' };
      if (p.collection !== null) enc(p.collection);
      subs[p.sub] = { collection: p.collection === null ? null : String(p.collection) };
      poll(0);
      return Promise.resolve({ subscribed: true });
    },
    'db.unsubscribe': function (p) {
      delete subs[p.sub];
      return Promise.resolve({ unsubscribed: true });
    },
    me: function () {
      return Promise.resolve({ email: null, role: 'owner', appId: appId });
    },
    'shell.setChrome': function (p) {
      if (p.mode !== 'hidden' && p.mode !== 'visible') throw { code: 'validation', message: "setChrome takes 'hidden' or 'visible'" };
      return Promise.resolve({ chrome: 'visible', applied: false });
    },
    'shell.setHeight': function (p) {
      var h = p.height;
      if (h !== null && !(typeof h === 'number' && isFinite(h) && h >= 0)) throw { code: 'validation', message: 'setHeight takes a number of pixels, or null' };
      if (!hosted) return Promise.resolve({ applied: false });
      window.parent.postMessage({ type: 'crewly:height', height: h === null ? null : Math.min(MAX_HEIGHT, Math.ceil(h)) }, location.origin);
      return Promise.resolve({ applied: true });
    },
    'shell.openExternal': function (p) {
      var url = null;
      try {
        var u = new URL(String(p.url));
        if (u.protocol === 'http:' || u.protocol === 'https:') url = u.href;
      } catch (e) {
        url = null;
      }
      if (!url) throw { code: 'validation', message: 'openExternal takes an absolute http:// or https:// URL' };
      window.open(url, "_blank", "noopener,noreferrer");
      return Promise.resolve({ opened: true, url: url });
    },
  };
  ['files.upload', 'files.url', 'notify', 'ask', 'decide'].forEach(function (name) {
    handlers[name] = function () {
      return Promise.reject(UNAVAILABLE);
    };
  });

  function onCall(ev) {
    var m = ev.data || {};
    var from = ev.target;
    if (typeof m.id !== 'number' || typeof m.method !== 'string') return;
    var answer = function (ok, value) {
      try {
        from.postMessage(ok ? { id: m.id, ok: true, result: value } : { id: m.id, ok: false, error: { code: (value && value.code) || 'error', message: (value && value.message) || 'Request failed' } });
      } catch (e) {
        /* the screen is gone */
      }
    };
    var handler = Object.prototype.hasOwnProperty.call(handlers, m.method) ? handlers[m.method] : null;
    if (!handler) return answer(false, { code: 'unknown_method', message: 'Unknown method' });
    var out;
    try {
      out = handler(m.params || {});
    } catch (e) {
      return answer(false, e);
    }
    out.then(
      function (v) {
        answer(true, v);
      },
      function (e) {
        answer(false, e);
      },
    );
  }

  /** What the IDE says it looks like, cleaned: a known theme and plain colour values only. */
  function cleanHost(data) {
    if (!data || typeof data !== 'object' || data.type !== 'crewly:host') return null;
    if (data.theme !== 'light' && data.theme !== 'dark') return null;
    var tokens = {};
    var given = data.tokens && typeof data.tokens === 'object' ? data.tokens : {};
    Object.keys(given)
      .slice(0, 40)
      .forEach(function (k) {
        var v = given[k];
        if (/^[A-Za-z0-9]{1,32}$/.test(k) && typeof v === 'string' && v.length <= 48 && /^(#[0-9a-f]{3,8}|rgba?\([0-9 .,%\/]+\))$/i.test(v)) tokens[k] = v;
      });
    return { theme: data.theme, tokens: tokens };
  }

  window.addEventListener('message', function (ev) {
    var m = ev.data || {};
    if (ev.source === frame.contentWindow) {
      // The screen (or a page it moved to) says hello: hand it a port of its own.
      if (m.crewly !== 'hello' || typeof m.doc !== 'string' || m.doc === doc) return;
      if (port) port.close();
      doc = m.doc;
      subs = {};
      var channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = onCall;
      // The sandbox has no origin to name.
      frame.contentWindow.postMessage({ crewly: 'init', v: 1, doc: m.doc, appId: appId }, '*', [channel.port2]);
      if (host) port.postMessage({ host: host });
      else if (hosted) window.parent.postMessage({ type: 'crewly:host-ready' }, location.origin);
      return;
    }
    // Only the IDE page of this same Crewly may say what it looks like.
    if (hosted && ev.source === window.parent && ev.origin === location.origin) {
      var look = cleanHost(m);
      if (!look) return;
      host = look;
      document.documentElement.style.colorScheme = look.theme;
      if (port) port.postMessage({ host: host });
    }
  });

  if (hosted) window.parent.postMessage({ type: 'crewly:host-ready' }, location.origin);
})();
