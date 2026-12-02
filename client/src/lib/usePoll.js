/**
 * =============================================================================
 * lib/usePoll.js — Fetch an API path now, then again every few seconds
 * =============================================================================
 *   const { data, error, refresh } = usePoll('/system/overview', 5000);
 *
 * - The first request counts as activity (someone opened the window); the
 *   repeats are "background" requests, so a console left open on a screen
 *   still signs out after the idle timeout (lib/api.js, server
 *   middleware/auth.js).
 * - No requests while the browser tab is hidden (one catch-up when it's
 *   shown again), and never two at once.
 * - `paused` stops the timer (e.g. the Processes window's Pause button).
 * - refresh() fetches right away (after an action, say).
 * =============================================================================
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';

export default function usePoll(path, everyMs, { paused = false } = {}) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const alive = useRef(true);

  const load = useCallback(
    async (background) => {
      if (busy.current || !path) return; // no path (yet) → nothing to load
      busy.current = true;
      try {
        const d = await api.get(path, { background });
        if (alive.current) {
          setData(d);
          setError('');
        }
      } catch (err) {
        if (alive.current) setError(err.message);
      } finally {
        busy.current = false;
      }
    },
    [path],
  );

  useEffect(() => {
    alive.current = true;
    load(false);
    return () => {
      alive.current = false;
    };
  }, [load]);

  useEffect(() => {
    if (paused) return undefined;
    const t = setInterval(() => {
      if (!document.hidden) load(true);
    }, everyMs);
    const onVisible = () => !document.hidden && load(true);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load, everyMs, paused]);

  return { data, error, refresh: () => load(true) };
}
