/**
 * =============================================================================
 * desktop/Window.jsx — One draggable, resizable glass window
 * =============================================================================
 * - Drag by the title bar (pointer events, so mouse, pen and touch all work).
 * - Resize from the left / right / bottom edges and both bottom corners.
 * - Frame: a Liquid Glass layer behind the title bar and round the body
 *   (group windowFrame in glass.config.js — clear glass, small blur). It is a
 *   SIBLING of the title bar / body, not their parent, so the glass controls
 *   inside keep their own glass. Chromium only (live glass); elsewhere the
 *   same element keeps its frosted CSS look (Window.module.css .frame) — the
 *   WebGL fallback would draw it behind the wallpaper, i.e. not at all.
 * - Traffic-light buttons: close, minimize (to the taskbar), maximize —
 *   Glassparency glass circles (groups trafficRed / trafficYellow /
 *   trafficGreen in glass.config.js) for the colour + squish, with the macOS
 *   Tahoe look on top in CSS: a pale rim (brightest top and bottom) and the
 *   ✕ / − / full-screen glyphs, which show on ALL three while the pointer is
 *   over any of them (TrafficGlyph below).
 *   Double-clicking the title bar also maximizes / restores.
 * - Clicking anywhere in the window brings it to the front.
 * - On a phone-sized screen (`compact`) every window fills the desktop and
 *   can't be dragged — just like an app on a phone.
 *
 * While dragging, the position is written straight to the element (no React
 * re-render per mouse move) and saved to the window manager on release.
 *
 * Animations (Web Animations API on `transform`, composed with the window's
 * own translate so they work wherever it is; skipped with "reduce motion"):
 *   open      grows out of its desktop icon (or a soft zoom-in)
 *   close     shrinks and fades, THEN the window is removed
 *   minimize  flies into its taskbar button (from the yellow light OR the
 *             taskbar — it watches win.min), restore flies back out
 *   maximize  morphs from the old size/place to the new one (FLIP) and back
 * The exits (close, minimize) HOLD their last frame (fill: forwards) until the
 * window is really removed / hidden — with fill: none the window popped back
 * to full size for one frame in between (the "glitch when exiting").
 *
 * Glass inside a window: Glassparency's CSS ("live") glass measures each
 * control's on-screen box to size its refraction filter. Measured mid-
 * animation (scaled) or while minimized (display: none → 1 × 1) it keeps the
 * wrong size until something re-measures it — so after open / restore /
 * maximize finish we ask it to re-measure everything in the window
 * (remeasureGlass). The corner radius itself is pinned to the control's own
 * CSS radius in styles/global.css, so it can't go square in between.
 * =============================================================================
 */

import { useLayoutEffect, useRef } from 'react';
import { GLASS_LIVE_SUPPORTED, Glass, getGlassProps, requestGlassRender, setGlassProps } from 'glassparency';
import { MIN_W, MIN_H } from './useWindows.js';
import { AppIcon } from './apps.jsx';
import styles from './Window.module.css';

const EDGES = ['e', 'w', 's', 'se', 'sw'];

/**
 * The glyph on a traffic light (12 × 12 box, drawn in the light's dark ink —
 * Window.module.css .glyph). Shapes traced from macOS Tahoe's own buttons:
 *   close  ✕   minimize  −   maximize  two corner triangles (full screen)
 */
function TrafficGlyph({ kind }) {
  return (
    <svg className={styles.glyph} viewBox="0 0 12 12" aria-hidden="true">
      {kind === 'close' && <path d="M3.6 3.6l4.8 4.8M8.4 3.6L3.6 8.4" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />}
      {kind === 'min' && <path d="M2.9 6h6.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />}
      {kind === 'max' && <path d="M3.2 3.2h4.5L3.2 7.7zM8.8 8.8H4.3L8.8 4.3z" fill="currentColor" />}
    </svg>
  );
}

// The frame: live Liquid Glass where the browser can (Chromium), otherwise a
// plain div with the same class (frosted CSS look).
const FrameLayer = GLASS_LIVE_SUPPORTED
  ? () => <Glass group="windowFrame" className={styles.frame} aria-hidden="true" />
  : () => <div className={styles.frame} aria-hidden="true" />;

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const SPRING = 'cubic-bezier(0.2, 0.9, 0.25, 1.12)'; // a little overshoot, like macOS
const EASE_IN = 'cubic-bezier(0.4, 0, 1, 1)';

/**
 * Run one animation on el; resolves with the Animation when done (null at
 * once with reduce motion). Pass fill: 'forwards' to hold the last frame —
 * the caller then cancels it (or removes the element).
 */
function play(el, keyframes, options) {
  if (!el || reduceMotion() || !el.animate) return Promise.resolve(null);
  const a = el.animate(keyframes, { fill: 'none', ...options });
  return a.finished
    .catch(() => {})
    .then(() => {
      requestGlassRender();
      return a;
    });
}

/**
 * Make Glassparency re-measure every glass control in the window (its CSS
 * "live" glass sizes the refraction filter from the on-screen box, which was
 * wrong while the window was scaled or hidden). Re-setting a control's own
 * props is the library's public way to queue that; nothing about the look
 * changes. Only call it once the window is visible and not animating.
 */
function remeasureGlass(root) {
  root?.querySelectorAll('[data-glass-id]').forEach((g) => {
    const props = getGlassProps(g);
    if (props) setGlassProps(g, props);
  });
}

/** The transform from a rect to a point (scale s, centred). */
const centre = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });

export default function Window({ win, app, active, compact, onFocus, onClose, onMinimize, onToggleMax, onBounds, children }) {
  const ref = useRef(null);
  const full = compact || win.max;
  const base = () => (full ? '' : `translate(${win.x}px, ${win.y}px)`);
  const firstRect = useRef(null); // FLIP: the rect just before maximize / restore
  const prevMin = useRef(win.min);
  const prevMax = useRef(win.max);

  // ---- Open: grow out of the desktop icon --------------------------------------
  useLayoutEffect(() => {
    const el = ref.current;
    if (win.min) return;
    const icon = document.querySelector(`[data-app-icon="${app.id}"]`)?.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const b = base();
    if (icon && icon.width) {
      const d = centre(icon);
      const c = centre(r);
      const sc = Math.max(0.08, icon.width / r.width);
      play(el, [{ transform: `${b} translate(${d.x - c.x}px, ${d.y - c.y}px) scale(${sc})`, opacity: 0.2 }, { transform: b || 'none', opacity: 1 }], { duration: 340, easing: SPRING }).then(() => remeasureGlass(el));
    } else {
      play(el, [{ transform: `${b} scale(0.94)`, opacity: 0 }, { transform: b || 'none', opacity: 1 }], { duration: 220, easing: SPRING }).then(() => remeasureGlass(el));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- Minimize ↔ taskbar, maximize ↔ restore --------------------------------------
  useLayoutEffect(() => {
    const el = ref.current;
    const taskbarBtn = () => document.querySelector(`[data-taskbar-win="${win.id}"]`)?.getBoundingClientRect();
    if (win.min !== prevMin.current) {
      prevMin.current = win.min;
      const btn = taskbarBtn();
      if (win.min) {
        // React has already hidden it: show it for the flight, then hide again.
        el.hidden = false;
        const r = el.getBoundingClientRect();
        const b = base();
        const to = btn ? centre(btn) : { x: r.left + r.width / 2, y: window.innerHeight };
        const c = centre(r);
        // fill: forwards — stay shrunk in the taskbar until hidden, then drop
        // the held frame in the same task (no paint in between, no flash).
        play(el, [{ transform: b || 'none', opacity: 1 }, { transform: `${b} translate(${to.x - c.x}px, ${to.y - c.y}px) scale(0.12)`, opacity: 0 }], { duration: 300, easing: EASE_IN, fill: 'forwards' }).then((a) => {
          if (prevMin.current) el.hidden = true;
          a?.cancel();
        });
      } else if (btn) {
        const r = el.getBoundingClientRect();
        const b = base();
        const from = centre(btn);
        const c = centre(r);
        play(el, [{ transform: `${b} translate(${from.x - c.x}px, ${from.y - c.y}px) scale(0.12)`, opacity: 0 }, { transform: b || 'none', opacity: 1 }], { duration: 340, easing: SPRING }).then(() => remeasureGlass(el));
      } else {
        remeasureGlass(el); // restored with no taskbar button to fly from
      }
    }
    if (win.max !== prevMax.current) {
      prevMax.current = win.max;
      const first = firstRect.current;
      firstRect.current = null;
      if (first) {
        // FLIP: start at the old box, end at the new one (scaled from top-left).
        const last = el.getBoundingClientRect();
        const b = base();
        const sx = first.width / last.width;
        const sy = first.height / last.height;
        const prevOrigin = el.style.transformOrigin;
        el.style.transformOrigin = '0 0';
        play(el, [{ transform: `${b} translate(${first.left - last.left}px, ${first.top - last.top}px) scale(${sx}, ${sy})` }, { transform: b || 'none' }], { duration: 280, easing: SPRING }).then(() => {
          el.style.transformOrigin = prevOrigin;
          remeasureGlass(el);
        });
      }
    }
  });

  /**
   * Close: shrink + fade first, then really close. fill: forwards keeps it
   * invisible until React removes it (no one-frame flash back to full size).
   */
  const close = () => {
    const b = base();
    play(ref.current, [{ transform: b || 'none', opacity: 1 }, { transform: `${b} scale(0.9)`, opacity: 0 }], { duration: 170, easing: EASE_IN, fill: 'forwards' }).then(() => onClose());
  };

  /** Maximize / restore: remember where it was for the FLIP morph. */
  const toggleMax = () => {
    firstRect.current = ref.current.getBoundingClientRect();
    onToggleMax();
  };

  /**
   * Start a drag (edge = null) or a resize (edge = 'e' | 'w' | 's' | 'se' | 'sw').
   * Tracks the pointer on the window element itself (pointer capture), so a
   * fast mouse can't "escape" the title bar.
   */
  const startGesture = (e, edge) => {
    if (full || e.button !== 0) return;
    if (!edge && e.target.closest('button')) return; // traffic lights
    e.preventDefault();
    onFocus();
    const el = ref.current;
    const start = { px: e.clientX, py: e.clientY, x: win.x, y: win.y, w: win.w, h: win.h };
    let next = { x: win.x, y: win.y, w: win.w, h: win.h };
    el.setPointerCapture(e.pointerId);
    el.dataset.moving = 'true';

    const move = (ev) => {
      const dx = ev.clientX - start.px;
      const dy = ev.clientY - start.py;
      if (!edge) {
        next = { ...next, x: start.x + dx, y: Math.max(0, start.y + dy) };
      } else {
        if (edge.includes('e')) next.w = Math.max(MIN_W, start.w + dx);
        if (edge.includes('s')) next.h = Math.max(MIN_H, start.h + dy);
        if (edge.includes('w')) {
          const w = Math.max(MIN_W, start.w - dx);
          next.x = start.x + (start.w - w);
          next.w = w;
        }
      }
      el.style.transform = `translate(${next.x}px, ${next.y}px)`;
      el.style.width = `${next.w}px`;
      el.style.height = `${next.h}px`;
      // The window was moved outside React — tell Glassparency to redraw the
      // glass controls inside it now, so they don't trail behind.
      requestGlassRender();
    };
    const end = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      delete el.dataset.moving;
      onBounds(next);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  };

  const style = full
    ? { zIndex: win.z }
    : { zIndex: win.z, transform: `translate(${win.x}px, ${win.y}px)`, width: win.w, height: win.h };

  return (
    <section
      ref={ref}
      className={`${styles.window} ${active ? styles.active : ''} ${full ? styles.full : ''} ${win.max && !compact ? styles.maxed : ''}`}
      style={style}
      hidden={win.min}
      onPointerDownCapture={onFocus}
      aria-label={app.name}
      role="dialog"
    >
      <FrameLayer />
      <header className={styles.titlebar} onPointerDown={(e) => startGesture(e, null)} onDoubleClick={() => !compact && toggleMax()}>
        <div className={styles.lights}>
          <Glass as="button" type="button" group="trafficRed" className={`${styles.light} ${styles.close}`} onClick={close} aria-label={`Close ${app.name}`}>
            <TrafficGlyph kind="close" />
          </Glass>
          <Glass as="button" type="button" group="trafficYellow" className={`${styles.light} ${styles.min}`} onClick={onMinimize} aria-label={`Minimize ${app.name}`}>
            <TrafficGlyph kind="min" />
          </Glass>
          {!compact && (
            <Glass as="button" type="button" group="trafficGreen" className={`${styles.light} ${styles.max}`} onClick={toggleMax} aria-label={win.max ? 'Restore size' : 'Maximize'}>
              <TrafficGlyph kind="max" />
            </Glass>
          )}
        </div>
        <div className={styles.title}>
          <AppIcon id={app.id} className={styles.titleIcon} glyphSize={12} />
          {app.name}
        </div>
        <div className={styles.lightsSpacer} />
      </header>
      <div className={styles.body}>{children}</div>
      {!full && EDGES.map((edge) => <div key={edge} className={`${styles.edge} ${styles[`edge_${edge}`]}`} onPointerDown={(e) => startGesture(e, edge)} />)}
    </section>
  );
}
