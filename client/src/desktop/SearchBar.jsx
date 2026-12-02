/**
 * =============================================================================
 * desktop/SearchBar.jsx — Search the whole console (top middle of the desktop)
 * =============================================================================
 * Opens with ⌘K (Mac) / Ctrl+K (Windows, Linux), "/" when you're not typing
 * somewhere, or the magnifying glass in the taskbar. A Glassparency text
 * field at the top middle; results drop down under it, grouped:
 *   Apps · Files · Processes · Security events · Incidents · Services · Logs
 * Apps: the apps switched on here, matched by name in the browser (instant,
 * from the first letter — no request) and listed first; Enter opens one.
 * Arrow keys move, Enter opens, Esc closes. Opening a result brings up its
 * app AT that thing (lib/openRequest.js / lib/socNotify.js requestFocus):
 * the file's folder, the process filtered, the event search, the incident,
 * the log with the text searched.
 *
 * Two requests per search (GET /api/search, routes/search.js): everything
 * except files first (quick), then files (a disk walk, up to ~2.5 s), so
 * the fast groups never wait for the disk. Typing waits 300 ms before
 * asking; an older answer that arrives late is ignored.
 * =============================================================================
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { GlassTextField } from 'glassparency';
import { api } from '../lib/api.js';
import Icon from '../components/Icon.jsx';
import styles from './SearchBar.module.css';

/** Display order + names of the groups. */
const GROUPS = [
  ['apps', 'Apps', 'grid'],
  ['files', 'Files', 'file'],
  ['processes', 'Processes', 'grid'],
  ['events', 'Security events', 'shield'],
  ['incidents', 'Incidents', 'warning'],
  ['services', 'Services', 'settings'],
  ['logs', 'Logs', 'fileText'],
];
const QUICK = 'processes,events,incidents,services,logs';

/** Apps whose name matches: starts-with first, then contains. */
function matchApps(apps, text) {
  const t = text.toLowerCase();
  const hit = (a) => a.name.toLowerCase();
  const starts = apps.filter((a) => hit(a).startsWith(t) || hit(a).split(/\s+/).some((w) => w.startsWith(t)));
  const contains = apps.filter((a) => !starts.includes(a) && hit(a).includes(t));
  const found = [...starts, ...contains].slice(0, 6).map((a) => ({ title: a.name, sub: 'Open the app', open: { app: a.id, appOnly: true } }));
  // Custom apps' pages (bhm.json "routes", Phase 19): "Weather → Forecast",
  // and a typed link bhm://<app id>/<path> opens that page directly.
  const routes = [];
  const link = /^bhm:\/\/([a-z0-9.-]+)(\/[a-z0-9/_-]*)$/.exec(t);
  for (const a of apps.filter((x) => x.custom?.routes?.length)) {
    for (const r of a.custom.routes) {
      const exact = link && link[1] === a.custom.id && link[2] === r.path;
      if (exact || `${a.name} ${r.title} ${r.description || ''}`.toLowerCase().includes(t)) routes.push({ title: `${a.name} → ${r.title}`, sub: r.description || `bhm://${a.custom.id}${r.path}`, open: { app: a.id, route: r.path } });
    }
  }
  return [...found, ...routes.slice(0, 6)];
}

export default function SearchBar({ open, onClose, onOpen, apps = [] }) {
  const [q, setQ] = useState('');
  const [groups, setGroups] = useState({}); // id → { items, more, error, note }
  const [loading, setLoading] = useState({ quick: false, files: false });
  const [error, setError] = useState('');
  const [sel, setSel] = useState(0);
  const inputRef = useRef(null);
  const seq = useRef(0); // ignore answers to older searches
  const listRef = useRef(null);

  // Start empty every time: cleared when it CLOSES (so the field mounts with
  // '' — the glass field keeps the value it mounted with, so clearing after
  // it opened left the old text in it), and focused when it opens.
  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }
    setQ('');
    setGroups({});
    setError('');
    setSel(0);
  }, [open]);

  // Debounced search: quick groups, then files.
  useEffect(() => {
    if (!open) return undefined;
    const text = q.trim();
    const n = ++seq.current;
    if (text.length < 2) {
      setGroups({});
      setLoading({ quick: false, files: false });
      return undefined;
    }
    const t = setTimeout(() => {
      setError('');
      setLoading({ quick: true, files: true });
      const ask = (which) =>
        api
          .get(`/search?q=${encodeURIComponent(text)}&groups=${which}`)
          .then((r) => n === seq.current && setGroups((g) => ({ ...g, ...r.groups })))
          .catch((e) => n === seq.current && !e.cancelled && setError(e.message))
          .finally(() => n === seq.current && setLoading((l) => ({ ...l, [which === 'files' ? 'files' : 'quick']: false })));
      ask(QUICK);
      ask('files');
    }, 300);
    return () => clearTimeout(t);
  }, [q, open]);

  // Apps: matched here, at once (no request, from the first letter).
  const appHits = useMemo(() => (q.trim() ? matchApps(apps, q.trim()) : []), [q, apps]);
  const all = useMemo(() => ({ ...groups, apps: { items: appHits } }), [groups, appHits]);
  // Flat list of results (for the arrow keys).
  const flat = useMemo(() => GROUPS.flatMap(([id]) => (all[id]?.items || []).map((item) => ({ group: id, item }))), [all]);
  useEffect(() => setSel(0), [all]);

  // Keep the highlighted row in view.
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  if (!open) return null;

  const choose = (item) => {
    onOpen(item.open);
    onClose();
  };

  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSel((i) => Math.min(flat.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSel((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && flat[sel]) {
      e.preventDefault();
      choose(flat[sel].item);
    }
  };

  const text = q.trim();
  const busy = loading.quick || loading.files;
  let idx = -1;

  return (
    <div className={styles.overlay} onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={styles.box} role="dialog" aria-modal="true" aria-label="Search Behemoth">
        <GlassTextField
          ref={inputRef}
          className={`glass-field ${styles.field}`}
          icon={<Icon name="search" />}
          clearable
          type="search"
          placeholder="Search apps, files, processes, security events, incidents, services, logs…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKey}
          aria-label="Search"
          aria-controls="console-search-results"
          aria-activedescendant={flat[sel] ? `search-row-${sel}` : undefined}
          autoComplete="off"
          spellCheck={false}
          // Focused the moment it appears: people press ⌘K and type straight
          // away — waiting a frame lost the first letters.
          autoFocus
        />

        {text.length >= 1 && (appHits.length > 0 || text.length >= 2) && (
          <div className={styles.results} id="console-search-results" role="listbox" ref={listRef}>
            {error && <p className={`error-text ${styles.pad}`}>{error}</p>}
            {GROUPS.map(([id, label, icon]) => {
              const g = all[id];
              const pending = id === 'apps' ? false : id === 'files' ? loading.files : loading.quick;
              if (!g && !pending) return null;
              if (g && !g.items.length && !g.error) return null; // nothing there — keep the list short
              return (
                <section key={id} className={styles.group}>
                  <h4 className={styles.groupTitle}>
                    <Icon name={icon} size={13} /> {label}
                    {pending && !g && <span className={styles.muted}> · searching…</span>}
                    {g?.note && <span className={styles.muted}> · {g.note}</span>}
                  </h4>
                  {g?.error && <p className={`${styles.muted} ${styles.pad}`}>Couldn't search {label.toLowerCase()}: {g.error}</p>}
                  {g?.items.map((item) => {
                    idx += 1;
                    const i = idx;
                    return (
                      <button
                        key={`${id}-${i}`}
                        id={`search-row-${i}`}
                        data-idx={i}
                        type="button"
                        role="option"
                        aria-selected={i === sel}
                        className={`${styles.row} ${i === sel ? styles.rowSel : ''}`}
                        onPointerMove={() => setSel(i)}
                        onClick={() => choose(item)}
                      >
                        {item.severity && <span className={`${styles.sev} ${styles[`sev_${item.severity}`] || ''}`} aria-label={item.severity} />}
                        <span className={styles.rowText}>
                          <span className={styles.rowTitle}>{item.title}</span>
                          {item.sub && <span className={styles.rowSub}>{item.sub}</span>}
                        </span>
                      </button>
                    );
                  })}
                  {g?.more && <p className={`${styles.muted} ${styles.pad}`}>More in the app — open one to see the rest.</p>}
                </section>
              );
            })}
            {!busy && !error && flat.length === 0 && text.length >= 2 && <p className={`${styles.muted} ${styles.pad}`}>Nothing found for “{text}”.</p>}
          </div>
        )}
        <p className={styles.hint}>
          <kbd>↑</kbd> <kbd>↓</kbd> move · <kbd>Enter</kbd> open · <kbd>Esc</kbd> close
        </p>
      </div>
    </div>
  );
}
