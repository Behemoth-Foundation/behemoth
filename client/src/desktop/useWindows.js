/**
 * =============================================================================
 * desktop/useWindows.js — The window manager (which windows are open, where)
 * =============================================================================
 * Each window: { id, app, x, y, w, h, z, min, max }
 *   id   = the app id (one window per app; opening it again just focuses it)
 *   z    = stacking order (the focused window gets the highest)
 *   min  = minimized to the taskbar     max = filling the desktop
 *
 * Positions are remembered per browser (localStorage "behemoth.windows"), so the
 * desktop looks the same after a reload. Storage can be blocked (private
 * windows) — every read/write is wrapped, and the desktop works without it.
 * =============================================================================
 */

import { useEffect, useReducer } from 'react';
import { APP_BY_ID } from './apps.jsx';

const STORAGE_KEY = 'behemoth.windows';
export const MIN_W = 360;
export const MIN_H = 240;

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    // Drop windows for apps that no longer exist.
    return Array.isArray(saved) ? saved.filter((w) => APP_BY_ID[w.app]) : [];
  } catch {
    return [];
  }
}

const topZ = (wins) => wins.reduce((m, w) => Math.max(m, w.z), 0);

/** Keep a window reachable: its title bar always stays on screen. */
function clamp(w, area) {
  const width = Math.min(Math.max(w.w, MIN_W), area.w);
  const height = Math.min(Math.max(w.h, MIN_H), area.h);
  const x = Math.min(Math.max(w.x, -width + 120), area.w - 120);
  const y = Math.min(Math.max(w.y, 0), area.h - 44);
  return { ...w, x, y, w: width, h: height };
}

function reducer(wins, action) {
  switch (action.type) {
    case 'open': {
      const existing = wins.find((w) => w.id === action.app);
      const z = topZ(wins) + 1;
      if (existing) return wins.map((w) => (w.id === action.app ? { ...w, min: false, z } : w));
      const [dw, dh] = APP_BY_ID[action.app].size;
      // Cascade new windows so they don't open exactly on top of each other.
      const n = wins.filter((w) => !w.min).length;
      const area = action.area;
      const w = Math.min(dw, area.w - 40);
      const h = Math.min(dh, area.h - 40);
      const x = Math.max(16, (area.w - w) / 2 + n * 28 - 40);
      const y = Math.max(16, (area.h - h) / 2 + n * 28 - 40);
      return [...wins, clamp({ id: action.app, app: action.app, x, y, w, h, z, min: false, max: false }, area)];
    }
    case 'close':
      return wins.filter((w) => w.id !== action.id);
    case 'focus': {
      const target = wins.find((w) => w.id === action.id);
      if (!target || (target.z === topZ(wins) && !target.min)) return wins;
      const z = topZ(wins) + 1;
      return wins.map((w) => (w.id === action.id ? { ...w, z, min: false } : w));
    }
    case 'minimize':
      return wins.map((w) => (w.id === action.id ? { ...w, min: true } : w));
    case 'toggleMax':
      return wins.map((w) => (w.id === action.id ? { ...w, max: !w.max } : w));
    case 'bounds':
      // Drag / resize: new x / y / w / h (clamped to the desktop).
      return wins.map((w) => (w.id === action.id ? clamp({ ...w, ...action.bounds }, action.area) : w));
    case 'reclamp':
      // Browser window resized: pull windows back into view.
      return wins.map((w) => clamp(w, action.area));
    default:
      return wins;
  }
}

/** The windows + actions. `getArea()` returns the desktop's { w, h }. */
export function useWindows(getArea) {
  const [wins, dispatch] = useReducer(reducer, undefined, load);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(wins));
    } catch {
      /* storage blocked — positions just aren't remembered */
    }
  }, [wins]);

  useEffect(() => {
    const onResize = () => dispatch({ type: 'reclamp', area: getArea() });
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [getArea]);

  return {
    wins,
    open: (app) => dispatch({ type: 'open', app, area: getArea() }),
    close: (id) => dispatch({ type: 'close', id }),
    focus: (id) => dispatch({ type: 'focus', id }),
    minimize: (id) => dispatch({ type: 'minimize', id }),
    toggleMax: (id) => dispatch({ type: 'toggleMax', id }),
    setBounds: (id, bounds) => dispatch({ type: 'bounds', id, bounds, area: getArea() }),
  };
}
