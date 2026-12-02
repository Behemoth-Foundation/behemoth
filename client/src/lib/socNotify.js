/**
 * =============================================================================
 * lib/socNotify.js — SOC alerts on the desktop (badge + toasts)
 * =============================================================================
 *   useSocNotify()   (Desktop) starts polling GET /api/soc/notifications every
 *                    15 s as BACKGROUND requests (they never keep a session
 *                    awake) and returns { openHigh, toasts, dismiss }:
 *                      openHigh  new (unacknowledged) high / critical alerts
 *                                → the badge on the Security icon + taskbar
 *                      toasts    high / critical alerts raised since the
 *                                console was opened, and "Show a console
 *                                notification" steps of automations
 *                                (kind: 'workflow') — newest first, max 3,
 *                                each gone after 15 s
 *   focusAlert(t)    a toast was clicked → requestFocus() its incident
 *   requestFocus(f)  ask the Security window to show something:
 *                    { tab: 'Incidents', incidentId } / { tab: 'Alerts' }
 *   useFocusRequest(handler)  (Security window) receives those requests
 *
 * Polling pauses while the browser tab is hidden. When the SOC is switched
 * off (503 SOC_OFF) it stops asking.
 * =============================================================================
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from './api.js';

const EVERY_MS = 15_000;
const TOAST_MS = 15_000;

let state = { openHigh: 0, toasts: [] };
const listeners = new Set();
const emit = (patch) => {
  state = { ...state, ...patch };
  for (const l of listeners) l();
};
const subscribe = (l) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

function dismiss(id) {
  emit({ toasts: state.toasts.filter((t) => t._id !== id) });
}

export function useSocNotify() {
  useEffect(() => {
    let since = Date.now();
    const seen = new Set();
    let off = false;
    let busy = false;
    const poll = async () => {
      if (off || busy || document.hidden) return;
      busy = true;
      try {
        const r = await api.get(`/soc/notifications?since=${since}`, { background: true });
        since = r.now - 1000; // a little overlap; `seen` drops repeats
        const fresh = r.fresh.filter((a) => !seen.has(a._id));
        fresh.forEach((a) => seen.add(a._id));
        const toasts = [...fresh, ...state.toasts].slice(0, 3);
        emit({ openHigh: r.openHigh, toasts });
        for (const a of fresh) setTimeout(() => dismiss(a._id), TOAST_MS);
      } catch (err) {
        if (err.code === 'SOC_OFF') off = true;
      } finally {
        busy = false;
      }
    };
    poll();
    const t = setInterval(poll, EVERY_MS);
    return () => clearInterval(t);
  }, []);
  const snap = useSyncExternalStore(subscribe, () => state);
  return { ...snap, dismiss };
}

// -----------------------------------------------------------------------------
// "Show me this" requests → the Security window
// -----------------------------------------------------------------------------
let pending = null;
const focusListeners = new Set();

export function requestFocus(f) {
  pending = f;
  for (const l of focusListeners) l(f);
}

/**
 * Show a toast's alert: its incident when it has one, else the Alerts tab.
 * A toast can be older than its incident (the poll may read the alert in the
 * moment before the SOC files it into an incident), so ask again first.
 */
export async function focusAlert(t) {
  // An automation's notification: its incident, else the Automations tab.
  if (t.kind === 'workflow') {
    requestFocus(t.incidentId ? { incidentId: t.incidentId } : { tab: 'Automations' });
    return;
  }
  let incidentId = t.incidentId;
  if (!incidentId) {
    try {
      incidentId = (await api.get(`/soc/alerts/${t._id}`)).incidentId;
    } catch {
      /* fall back to the Alerts tab */
    }
  }
  requestFocus(incidentId ? { incidentId } : { tab: 'Alerts' });
}

export function useFocusRequest(handler) {
  const [h] = useState(() => ({ current: handler }));
  h.current = handler;
  useEffect(() => {
    // A request made before the window existed (it was just opened).
    if (pending) {
      h.current(pending);
      pending = null;
    }
    const l = (f) => {
      h.current(f);
      pending = null;
    };
    focusListeners.add(l);
    return () => focusListeners.delete(l);
  }, [h]);
}
