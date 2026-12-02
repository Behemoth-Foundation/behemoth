/**
 * =============================================================================
 * desktop/Desktop.jsx — Behemoth desktop (icons, windows, taskbar)
 * =============================================================================
 * Like the UGOS / macOS desktop:
 *   - app icons down the left side (a grid on phones); one click opens the app,
 *     drag one to move it — it snaps to the grid and the spot is saved
 *     (desktop/iconLayout.js)
 *   - each app opens in its own window (desktop/Window.jsx)
 *   - the taskbar along the bottom: the Behemoth logo, a button per open window
 *     (click = focus / minimize), the 2FA "unlocked" indicator, the clock and
 *     the account menu (sign out)
 * Search (desktop/SearchBar.jsx): ⌘K / Ctrl+K, "/" or the taskbar's
 * magnifying glass; a result opens its app at that thing.
 * SOC alerts (lib/socNotify.js): a red badge on the Security icon / taskbar
 * button with the number of new high / critical alerts, and a toast for
 * each new one (desktop/SocToasts.jsx).
 * Phone-sized screens (< 760 px wide) get "compact" mode: windows fill the
 * screen, one at a time on top.
 * =============================================================================
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { appsFor, APP_BY_ID, AppIcon } from './apps.jsx';
import { useWindows } from './useWindows.js';
import Window from './Window.jsx';
import Taskbar from './Taskbar.jsx';
import SocToasts from './SocToasts.jsx';
import SearchBar from './SearchBar.jsx';
import { useSocNotify, focusAlert, requestFocus } from '../lib/socNotify.js';
import { requestOpen } from '../lib/openRequest.js';
import { gridSize, placeIcons, cellToPx, pxToCell } from './iconLayout.js';
import { useApp } from '../App.jsx';
import { api } from '../lib/api.js';
import styles from './Desktop.module.css';

const COMPACT_QUERY = '(max-width: 759px)';
const DRAG_START_PX = 5; // a press that moves less than this is a click, not a drag

function useCompact() {
  const [compact, setCompact] = useState(() => window.matchMedia(COMPACT_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(COMPACT_QUERY);
    const on = () => setCompact(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return compact;
}

export default function Desktop({ user, caps, onSignOut }) {
  // The apps this server offers (host-only ones hidden in a container).
  const APPS = useMemo(() => appsFor(caps), [caps]);
  const areaRef = useRef(null);
  const compact = useCompact();
  const getArea = useCallback(() => {
    const el = areaRef.current;
    return el ? { w: el.clientWidth, h: el.clientHeight } : { w: window.innerWidth, h: window.innerHeight - 58 };
  }, []);
  const wm = useWindows(getArea);
  // An app switched off in the App Store (or not offered here) → close its open windows.
  useEffect(() => {
    for (const w of wm.wins) if (!APPS.some((a) => a.id === w.app)) wm.close(w.id);
  }, [APPS]); // eslint-disable-line react-hooks/exhaustive-deps
  const soc = useSocNotify();
  const badges = { security: soc.openHigh };

  // ── Search: ⌘K / Ctrl+K anywhere, "/" when not typing in a field ─────────
  const [searchOpen, setSearchOpen] = useState(false);
  useEffect(() => {
    const onKey = (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault(); // the browser's own ⌘K / Ctrl+K (address bar search)
        setSearchOpen((o) => !o);
      } else if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  /** A search result: open its app, then point it at the thing. */
  const openResult = useCallback(
    (o) => {
      wm.open(o.app);
      if (o.appOnly) return; // an app itself (search's Apps group)
      if (o.app === 'security') requestFocus(o.incidentId ? { incidentId: o.incidentId } : { tab: o.tab, filters: o.filters });
      else if (o.app !== 'services') requestOpen(o.app, o);
    },
    [wm],
  );

  // A custom app asked to open one of Behemoth's apps (CustomApp.jsx — "openApp").
  useEffect(() => {
    const onOpenApp = (e) => {
      if (e.detail?.app && APPS.some((a) => a.id === e.detail.app)) wm.open(e.detail.app);
    };
    window.addEventListener('behemoth:open-app', onOpenApp);
    return () => window.removeEventListener('behemoth:open-app', onOpenApp);
  }, [APPS, wm]);

  // ── Desktop icons: where each one sits, and dragging them ────────────────
  const { prefs, setPrefs } = useApp();
  const [areaSize, setAreaSize] = useState(null); // { w, h } of the desktop area
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => setAreaSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const grid = areaSize ? gridSize(areaSize.w, areaSize.h) : null;
  const cells = useMemo(() => (grid ? placeIcons(APPS, prefs?.icons, grid.cols, grid.rows) : null), [grid?.cols, grid?.rows, prefs?.icons, APPS]); // eslint-disable-line react-hooks/exhaustive-deps
  const [drag, setDrag] = useState(null); // { id, left, top } while an icon is being dragged
  const press = useRef(null); // the current press: { id, x, y, left, top, moved }
  const swallowClick = useRef(false); // the click that ends a drag mustn't open the app
  const canDrag = !compact && cells;

  const onIconDown = (e, id) => {
    swallowClick.current = false;
    if (!canDrag || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    press.current = { id, x: e.clientX, y: e.clientY, ...cellToPx(cells[id]), moved: false };
  };
  const onIconMove = (e) => {
    const p = press.current;
    if (!p) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    if (!p.moved && Math.hypot(dx, dy) < DRAG_START_PX) return;
    p.moved = true;
    // Keep it on the desktop while it's dragged.
    const left = Math.min(Math.max(p.left + dx, 0), areaSize.w - 96);
    const top = Math.min(Math.max(p.top + dy, 0), areaSize.h - 114);
    setDrag({ id: p.id, left, top });
  };
  const onIconUp = () => {
    const p = press.current;
    press.current = null;
    if (!p?.moved) return;
    swallowClick.current = true;
    setDrag(null);
    if (!drag || drag.id !== p.id) return;
    const to = pxToCell(drag.left, drag.top, grid.cols, grid.rows);
    const from = cells[p.id];
    if (to[0] === from[0] && to[1] === from[1]) return;
    // Drop into the cell; whoever was there swaps into the old one.
    const next = { ...cells, [p.id]: to };
    const other = Object.keys(cells).find((k) => k !== p.id && cells[k][0] === to[0] && cells[k][1] === to[1]);
    if (other) next[other] = from;
    saveIcons(next);
  };
  const onIconCancel = () => {
    press.current = null;
    setDrag(null);
  };
  /** Show the new layout right away, then keep what the server saved (or go back). */
  const saveIcons = async (icons) => {
    const before = prefs;
    setPrefs({ ...prefs, icons });
    try {
      setPrefs(await api.put('/settings/prefs', { icons }));
    } catch {
      setPrefs(before);
    }
  };

  const visible = wm.wins.filter((w) => !w.min);
  const activeId = visible.length ? visible.reduce((a, b) => (b.z > a.z ? b : a)).id : null;

  return (
    <div className={styles.desktop}>
      <div ref={areaRef} className={styles.area}>
        <nav className={`${styles.icons} ${canDrag ? styles.free : ''}`} aria-label="Apps">
          {APPS.map((app) => {
            const dragging = drag?.id === app.id;
            // Free layout: each icon absolutely placed in its cell (or under the pointer).
            const place = canDrag ? (dragging ? { left: drag.left, top: drag.top } : cellToPx(cells[app.id])) : undefined;
            return (
              <button
                key={app.id}
                type="button"
                className={`${styles.icon} ${dragging ? styles.dragging : ''}`}
                style={place}
                onClick={() => {
                  if (swallowClick.current) {
                    swallowClick.current = false;
                    return;
                  }
                  wm.open(app.id);
                }}
                onPointerDown={(e) => onIconDown(e, app.id)}
                onPointerMove={onIconMove}
                onPointerUp={onIconUp}
                onPointerCancel={onIconCancel}
                data-app-icon={app.id}
              >
                <AppIcon id={app.id} className={styles.tile} glyphSize={28}>
                  {badges[app.id] > 0 && (
                    <span className={styles.badge} aria-label={`${badges[app.id]} new high or critical alert${badges[app.id] === 1 ? '' : 's'}`}>
                      {badges[app.id] > 99 ? '99+' : badges[app.id]}
                    </span>
                  )}
                </AppIcon>
                {/* One word per line ("Environment" over "Manager"), like the UGOS desktop. */}
                <span className={styles.label}>
                  {app.name.split(' ').map((word) => (
                    <span key={word}>{word}</span>
                  ))}
                </span>
              </button>
            );
          })}
        </nav>

        {wm.wins.map((win) => {
          const app = APP_BY_ID[win.app];
          return (
            <Window
              key={win.id}
              win={win}
              app={app}
              active={win.id === activeId}
              compact={compact}
              onFocus={() => wm.focus(win.id)}
              onClose={() => wm.close(win.id)}
              onMinimize={() => wm.minimize(win.id)}
              onToggleMax={() => wm.toggleMax(win.id)}
              onBounds={(b) => wm.setBounds(win.id, b)}
            >
              {/* Lazy apps (apps.jsx): a note while the app's code downloads. */}
              <Suspense fallback={<p className={styles.loadingApp}>Loading {app.name}…</p>}>{app.render()}</Suspense>
            </Window>
          );
        })}
      </div>

      <SocToasts
        toasts={soc.toasts}
        onDismiss={soc.dismiss}
        onOpen={(t) => {
          soc.dismiss(t._id);
          wm.open('security');
          focusAlert(t);
        }}
      />

      <SearchBar open={searchOpen} onClose={() => setSearchOpen(false)} onOpen={openResult} apps={APPS} />

      <Taskbar
        onSearch={() => setSearchOpen(true)}
        user={user}
        badges={badges}
        wins={wm.wins}
        activeId={activeId}
        onWindowClick={(id) => (id === activeId ? wm.minimize(id) : wm.focus(id))}
        onSignOut={onSignOut}
      />
    </div>
  );
}
