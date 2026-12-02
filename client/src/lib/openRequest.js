/**
 * =============================================================================
 * lib/openRequest.js — "Open this app AT this thing" (used by Search)
 * =============================================================================
 *   requestOpen('files', { path: '/etc/nginx/nginx.conf', type: 'file' })
 *   useOpenRequest('files', (req) => { …go there… })     inside the app
 *
 * The desktop opens (or focuses) the window; the app gets the request either
 * right away (its window was already open) or when it mounts (it was just
 * opened — the request waits here until then). Same idea as the Security
 * window's requestFocus (lib/socNotify.js), for any app.
 *
 * What each app understands:
 *   files      { path, type }        go to the folder, filter to the name
 *   logs       { sourceId, q }       pick the log, search for the text
 *   processes  { q }                 filter the list
 * (Security uses requestFocus: { incidentId } or { tab, filters }.)
 * =============================================================================
 */

import { useEffect, useState } from 'react';

const pending = new Map(); // appId → the request not handled yet
const listeners = new Map(); // appId → Set of handlers (open windows)

export function requestOpen(appId, params) {
  pending.set(appId, params);
  const ls = listeners.get(appId);
  if (ls?.size) {
    for (const l of ls) l(params);
    pending.delete(appId);
  }
}

export function useOpenRequest(appId, handler) {
  const [h] = useState(() => ({ current: handler }));
  h.current = handler;
  useEffect(() => {
    // Made before this window existed (it was just opened).
    if (pending.has(appId)) {
      h.current(pending.get(appId));
      pending.delete(appId);
    }
    const l = (p) => h.current(p);
    if (!listeners.has(appId)) listeners.set(appId, new Set());
    listeners.get(appId).add(l);
    return () => listeners.get(appId).delete(l);
  }, [appId, h]);
}
