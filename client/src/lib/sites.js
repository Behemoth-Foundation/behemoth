/**
 * =============================================================================
 * lib/sites.js — The list of sites, shared by every app (useSites)
 * =============================================================================
 * GET /api/sites once, kept in memory and shared: the Sites app, the site
 * picker (components/SitePicker.jsx) and — in later versions — Logs, Env
 * Manager, Deploy, SOC, Uptime, Database and Changes all read the same list.
 * After a change, call refreshSites() and every open window updates.
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import { api } from './api.js';

let state = { sites: null, error: '', loading: false };
const listeners = new Set();
const emit = () => listeners.forEach((fn) => fn(state));

/** Load (or re-load) the list. Resolves with the sites. */
export async function refreshSites() {
  state = { ...state, loading: true };
  emit();
  try {
    const r = await api.get('/sites', { background: true });
    state = { sites: r.sites, error: '', loading: false };
  } catch (err) {
    state = { ...state, error: err.message, loading: false };
  }
  emit();
  return state.sites;
}

/** { sites, error, loading, refresh } — loads on first use. */
export function useSites() {
  const [s, setS] = useState(state);
  useEffect(() => {
    listeners.add(setS);
    if (!state.sites && !state.loading) refreshSites();
    return () => listeners.delete(setS);
  }, []);
  return { ...s, refresh: refreshSites };
}
