/*
 * window.crewly for a plugin's screen shown by the Crewly on this computer.
 *
 * Runs inside the screen's sandbox (no origin, no network). Same surface and
 * same wire as the script the Crewly Apps host gives a screen: the page around
 * the screen hands over a MessagePort after our "hello", and every call is a
 * message on it. A screen written for one runs under the other unchanged.
 *
 *   await crewly.ready
 *   const { docs } = await crewly.db.list('items')
 *   crewly.db.subscribe('items', (change) => …)
 */
(function () {
  'use strict';
  if (window.crewly) return;

  var port = null;
  var nextId = 1;
  var pending = {};
  var queue = [];
  var subs = {};
  var nextSub = 1;
  var host = null;
  var hostFns = [];
  var info = { appId: null, v: 1 };
  var readyResolve;
  var ready = new Promise(function (resolve) {
    readyResolve = resolve;
  });
  var docId = (function () {
    var a = new Uint32Array(2);
    crypto.getRandomValues(a);
    return a[0].toString(36) + a[1].toString(36);
  })();

  /** Run a callback of the screen; its error is the screen's own, reported, never ours. */
  function run(fn, arg) {
    try {
      fn(arg);
    } catch (e) {
      setTimeout(function () {
        throw e;
      });
    }
  }

  function onPortMessage(ev) {
    var m = ev.data || {};
    if (m.host && typeof m.host === 'object') {
      host = m.host;
      hostFns.slice().forEach(function (fn) {
        run(fn, host);
      });
      return;
    }
    if (typeof m.sub === 'number') {
      if (subs[m.sub]) run(subs[m.sub], m.change);
      return;
    }
    var p = pending[m.id];
    if (!p) return;
    delete pending[m.id];
    if (m.ok) {
      p.resolve(m.result);
    } else {
      var err = new Error((m.error && m.error.message) || 'Crewly request failed');
      err.code = (m.error && m.error.code) || 'error';
      p.reject(err);
    }
  }

  function call(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending[id] = { resolve: resolve, reject: reject };
      var msg = { id: id, method: method, params: params || {} };
      if (port) port.postMessage(msg);
      else queue.push(msg);
    });
  }

  window.addEventListener('message', function (ev) {
    // Only the page around the screen may hand over a port, and only once.
    if (ev.source !== window.parent || port) return;
    var m = ev.data || {};
    if (m.crewly !== 'init' || m.doc !== docId || !ev.ports || !ev.ports[0]) return;
    port = ev.ports[0];
    port.onmessage = onPortMessage;
    info.appId = m.appId || null;
    queue.forEach(function (msg) {
      port.postMessage(msg);
    });
    queue = [];
    readyResolve(info);
  });

  function hello() {
    if (!port) window.parent.postMessage({ crewly: 'hello', v: 1, doc: docId }, '*');
  }
  hello();
  var helloTimer = setInterval(function () {
    if (port) clearInterval(helloTimer);
    else hello();
  }, 500);

  var db = {
    list: function (collection, opts) {
      return call('db.list', { collection: collection, limit: opts && opts.limit, after: opts && opts.after });
    },
    get: function (collection, id) {
      return call('db.get', { collection: collection, id: id });
    },
    set: function (collection, id, data) {
      return call('db.set', { collection: collection, id: id, data: data });
    },
    add: function (collection, data) {
      return call('db.add', { collection: collection, data: data });
    },
    update: function (collection, id, patch, opts) {
      return call('db.update', { collection: collection, id: id, data: patch, ifRev: opts && opts.ifRev });
    },
    delete: function (collection, id) {
      return call('db.delete', { collection: collection, id: id });
    },
    subscribe: function (collection, fn) {
      if (typeof fn !== 'function') throw new Error('subscribe needs a callback');
      var sub = nextSub++;
      subs[sub] = fn;
      call('db.subscribe', { sub: sub, collection: collection || null }).catch(function () {
        delete subs[sub];
      });
      return function () {
        if (!subs[sub]) return;
        delete subs[sub];
        call('db.unsubscribe', { sub: sub }).catch(function () {});
      };
    },
  };

  var files = {
    upload: function (data, opts) {
      return call('files.upload', { name: (opts && opts.name) || 'file', type: (opts && opts.type) || 'application/octet-stream' });
    },
    url: function (fileId) {
      return call('files.url', { fileId: fileId }).then(function (r) {
        return r.url;
      });
    },
  };

  window.crewly = Object.freeze({
    version: 1,
    ready: ready,
    db: Object.freeze(db),
    files: Object.freeze(files),
    me: function () {
      return call('me', {});
    },
    notify: function (text) {
      return call('notify', { text: text });
    },
    ask: function (agent, text) {
      return call('ask', { agent: agent, text: text });
    },
    decide: function (request) {
      return call('decide', request || {});
    },
    shell: Object.freeze({
      setChrome: function (mode) {
        return call('shell.setChrome', { mode: mode });
      },
      openExternal: function (url) {
        return call('shell.openExternal', { url: url });
      },
      onHost: function (fn) {
        if (typeof fn !== 'function') return function () {};
        hostFns.push(fn);
        if (host) fn(host);
        return function () {
          var i = hostFns.indexOf(fn);
          if (i !== -1) hostFns.splice(i, 1);
        };
      },
      setHeight: function (px) {
        return call('shell.setHeight', { height: px });
      },
    }),
  });
})();
