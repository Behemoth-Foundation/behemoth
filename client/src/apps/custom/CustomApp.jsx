/**
 * =============================================================================
 * apps/custom/CustomApp.jsx — A custom app's window + its BRIDGE (.bhm, Phase 19)
 * =============================================================================
 * The app's page in an iframe that is SANDBOXED twice:
 *   - the iframe: sandbox="allow-scripts" (no allow-same-origin → an opaque
 *     origin; no forms, popups, top navigation or downloads)
 *   - the server: the same sandbox in the file's Content-Security-Policy,
 *     plus connect-src 'none' (no network) — server/src/bhm/index.js
 * So it can't read Behemoth's cookies, call the API, or touch this page.
 *
 * THE BRIDGE: the app (bhm-sdk.js) posts { bhm: 1, id, method, params } to
 * this page. Only messages from THIS iframe's window are answered. Here:
 *   hello       → the app is up: { app, theme? } (theme only with "theme")
 *   theme.get   (theme)      the current light / dark
 *   openApp     (openApp)    open one of Behemoth's apps (not another custom app's)
 *   anything else → POST /api/bhm/:id/call — the SERVER checks the permission
 *               (bhm/bridge.js), so nothing here is trusted to enforce it.
 * Answers go back as { bhm: 1, re: id, ok, result | error, code }. Theme
 * changes are pushed as { bhm: 1, event: 'theme', data } (theme).
 *
 * ROUTES (bhm.json "routes"): Search can open the app AT one of its pages
 * (lib/openRequest.js — requestOpen('bhm:<id>', { route })). The app gets
 * { event: 'route', data: { path } } once it has said hello (bhm.on('route')).
 *
 * START-UP: the window shows "Starting…" (in your theme — never a blank
 * white box) until the app says hello. No hello in 8 s → a notice that it
 * hasn't connected (a broken app, an app without the SDK, or a browser /
 * extension blocking it), with Reload and "Show it anyway".
 * =============================================================================
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { APP_BY_ID } from '../../desktop/apps.jsx';
import { useOpenRequest } from '../../lib/openRequest.js';
import s from './CustomApp.module.css';

const START_TIMEOUT_MS = 8000;
const themeNow = () => ({ mode: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light' });

export default function CustomApp({ app }) {
  const ref = useRef(null);
  const [state, setState] = useState('starting'); // starting | ready | silent | shown
  const [reloads, setReloads] = useState(0);
  const has = useCallback((p) => (app.permissions || []).includes(p), [app.permissions]);
  // A route asked for before the app was up waits here until its hello.
  const routeRef = useRef(null);
  const readyRef = useRef(false);

  // Post to THIS app's page (an opaque origin can't be named — the window object is the target).
  const send = useCallback((msg) => ref.current?.contentWindow?.postMessage({ bhm: 1, ...msg }, '*'), []);

  useEffect(() => {
    const onMessage = async (e) => {
      if (!ref.current || e.source !== ref.current.contentWindow) return; // only our own app
      const d = e.data;
      if (!d || d.bhm !== 1 || !Number.isInteger(d.id) || typeof d.method !== 'string') return;
      const reply = (ok, body) => send({ re: d.id, ok, ...body });
      try {
        if (d.method === 'hello') {
          setState('ready');
          readyRef.current = true;
          if (routeRef.current) setTimeout(() => send({ event: 'route', data: { path: routeRef.current } }), 0);
          return reply(true, { result: { app: { id: app.id, name: app.name, version: app.version, permissions: app.permissions }, ...(has('theme') ? { theme: themeNow() } : {}) } });
        }
        if (d.method === 'theme.get') {
          if (!has('theme')) return reply(false, { error: `${app.name} wasn't given "theme" when it was installed.`, code: 'NOT_PERMITTED' });
          return reply(true, { result: themeNow() });
        }
        if (d.method === 'openApp') {
          const id = String(d.params?.id || '');
          if (!has('openApp')) return reply(false, { error: `${app.name} wasn't given "openApp" when it was installed.`, code: 'NOT_PERMITTED' });
          // Behemoth's own apps only — never another custom app (it couldn't reach it anyway).
          if (!APP_BY_ID[id] || id.startsWith('bhm:')) return reply(false, { error: `No Behemoth app "${id.slice(0, 40)}".`, code: 'UNKNOWN' });
          window.dispatchEvent(new CustomEvent('behemoth:open-app', { detail: { app: id } }));
          return reply(true, { result: { ok: true } });
        }
        const r = await api.post(`/bhm/${encodeURIComponent(app.id)}/call`, { method: d.method, params: d.params && typeof d.params === 'object' ? d.params : {} });
        return reply(true, { result: r.result });
      } catch (err) {
        return reply(false, { error: err.message || 'Refused', code: err.code || 'REFUSED' });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [app, has, send]);

  // Search (or a link) opened us AT a page of the app.
  useOpenRequest(`bhm:${app.id}`, (req) => {
    if (!req?.route || !(app.routes || []).some((r) => r.path === req.route)) return;
    routeRef.current = req.route;
    if (readyRef.current) send({ event: 'route', data: { path: req.route } });
  });

  // Theme changes → the app (with "theme").
  useEffect(() => {
    if (!has('theme')) return undefined;
    const mo = new MutationObserver(() => send({ event: 'theme', data: themeNow() }));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, [has, send]);

  // No hello in time → say so (instead of a silent blank box).
  useEffect(() => {
    if (state !== 'starting') return undefined;
    const t = setTimeout(() => setState((x) => (x === 'starting' ? 'silent' : x)), START_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [state, reloads]);

  const reload = () => {
    readyRef.current = false;
    setState('starting');
    setReloads((n) => n + 1);
  };

  return (
    <div className={s.wrap}>
      <iframe
        key={reloads}
        ref={ref}
        className={`${s.frame} ${state === 'starting' || state === 'silent' ? s.hidden : ''}`}
        title={app.name}
        src={app.entryUrl}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
      />
      {state === 'starting' && <p className={s.cover}>Starting {app.name}…</p>}
      {state === 'silent' && (
        <div className={s.cover}>
          <div className={s.notice}>
            <strong>{app.name} hasn&apos;t connected to Behemoth.</strong>
            <span>
              It didn&apos;t start, it doesn&apos;t use Behemoth&apos;s SDK (/bhm/sdk.js), or this browser or an extension is blocking it. It runs sandboxed, so it can&apos;t reach anything
              either way.
            </span>
            <div className={s.buttons}>
              <button type="button" className={s.btn} onClick={reload}>
                Reload it
              </button>
              <button type="button" className={s.btn} onClick={() => setState('shown')}>
                Show it anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
