/**
 * =============================================================================
 * bhm-sdk.js — The bridge for Behemoth custom apps (.bhm, Phase 19)
 * =============================================================================
 * Served by Behemoth at /bhm/sdk.js — always the version that matches the
 * Behemoth the app runs in. In your index.html:
 *
 *   <link rel="stylesheet" href="/bhm/ui.css">       (optional: the UI kit)
 *   <script src="/bhm/sdk.js"></script>
 *
 * Your app runs SANDBOXED: no cookies, no Behemoth API, no network. This is
 * its only way to Behemoth: every call goes to the desktop (postMessage),
 * which forwards it as the signed-in person — and Behemoth checks it against
 * the permissions in your bhm.json that the admin approved at install.
 *
 *   await bhm.ready                  → { app: { id, name, version, permissions }, theme }
 *   await bhm.sites.list()           (sites:read)
 *   await bhm.uptime.list()          (uptime:read)
 *   await bhm.logs.tail('shop', { lines: 50 })        (logs:read:shop)
 *   await bhm.notify.send({ title, message, severity: 'info'|'low'|'medium'|'high' })  (notify:send)
 *   await bhm.storage.get(key) / .set(key, value) / .delete(key) / .list()   (storage)
 *   await bhm.openApp('uptime')      a Behemoth app's window (openApp)
 *   bhm.theme.get(), bhm.on('theme', fn)               (theme: follows light / dark)
 *   bhm.on('route', fn)              Behemoth opened one of your bhm.json routes
 *                                    (a route that came before you listened is
 *                                    handed to you when you do)
 * A refused call rejects with an Error whose .code says why (NOT_PERMITTED,
 * RATE_LIMITED, …).
 * =============================================================================
 */
(function () {
  'use strict';
  if (window.bhm) return;
  var pending = {};
  var next = 0;
  var listeners = {};
  var host = window.parent;
  // The last route Behemoth sent: it can arrive before the app's code has
  // started listening (the SDK says hello as soon as it loads) — a listener
  // added later still gets it.
  var lastRoute = null;

  function emit(name, data) {
    (listeners[name] || []).slice().forEach(function (fn) {
      try {
        fn(data);
      } catch (e) {
        setTimeout(function () {
          throw e;
        });
      }
    });
  }

  /** Theme → <html data-theme> (behemoth-ui.css follows it). */
  function applyTheme(t) {
    if (t && (t.mode === 'dark' || t.mode === 'light')) {
      document.documentElement.dataset.theme = t.mode;
      document.documentElement.style.colorScheme = t.mode;
    }
  }

  window.addEventListener('message', function (e) {
    // Only the desktop that framed us talks to us.
    if (e.source !== host) return;
    var d = e.data;
    if (!d || d.bhm !== 1) return;
    if (d.re && pending[d.re]) {
      var p = pending[d.re];
      delete pending[d.re];
      if (d.ok) p.resolve(d.result);
      else p.reject(Object.assign(new Error(d.error || 'Refused'), { code: d.code || 'REFUSED' }));
    }
    if (d.event) {
      if (d.event === 'theme') applyTheme(d.data);
      if (d.event === 'route') lastRoute = d.data;
      emit(d.event, d.data);
    }
  });

  function call(method, params) {
    return new Promise(function (resolve, reject) {
      var id = ++next;
      pending[id] = { resolve: resolve, reject: reject };
      host.postMessage({ bhm: 1, id: id, method: String(method), params: params || {} }, '*');
      setTimeout(function () {
        if (pending[id]) {
          delete pending[id];
          reject(Object.assign(new Error("Behemoth didn't answer."), { code: 'TIMEOUT' }));
        }
      }, 30000);
    });
  }

  // Say hello as soon as we load: the desktop shows the app once it hears this.
  var ready = call('hello', { sdk: 1 }).then(function (r) {
    applyTheme(r && r.theme);
    return r;
  });

  window.bhm = {
    version: 1,
    ready: ready,
    call: call,
    on: function (name, fn) {
      (listeners[name] = listeners[name] || []).push(fn);
      if (name === 'route' && lastRoute) {
        var r = lastRoute;
        setTimeout(function () {
          fn(r);
        });
      }
      return function () {
        listeners[name] = (listeners[name] || []).filter(function (f) {
          return f !== fn;
        });
      };
    },
    app: { info: function () { return call('app.info'); } },
    sites: { list: function () { return call('sites.list'); } },
    uptime: { list: function () { return call('uptime.list'); } },
    logs: {
      tail: function (site, o) {
        return call('logs.tail', { site: site, lines: (o && o.lines) || 50 });
      },
    },
    notify: { send: function (o) { return call('notify.send', o || {}); } },
    storage: {
      get: function (key) { return call('storage.get', { key: key }).then(function (r) { return r.value; }); },
      set: function (key, value) { return call('storage.set', { key: key, value: value }); },
      delete: function (key) { return call('storage.delete', { key: key }); },
      list: function () { return call('storage.list').then(function (r) { return r.keys; }); },
    },
    openApp: function (id) { return call('openApp', { id: id }); },
    theme: { get: function () { return call('theme.get'); } },
  };
})();
