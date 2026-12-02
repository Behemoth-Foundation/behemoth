/**
 * =============================================================================
 * apps/Logs.jsx — Live logs: Behemoth, app security logs, Nginx, the journal
 * =============================================================================
 * Layout:
 *   sidebar   the log sources, grouped (GlassSidebar; a drop-down on phones).
 *             Ones that don't exist here / can't be read are greyed out.
 *   toolbar   search (filters + highlights) · level filter (All / Errors /
 *             Warnings / Info, a GlassTabBar) · Live switch · Download
 *   lines     newest at the bottom; time, level, text. JSON lines (security
 *             and audit logs) open to show every field when clicked.
 *
 * Sites:    a site picker above the list shows only one site's logs — its
 *           log files (sites on this server) and "Security events (SOC)":
 *           what the SOC received for it. For a site on another server
 *           that's the way to see its logs (its agent ships them).
 * Live: GET /api/logs/:id/follow every 2 s (background) appends new lines.
 * When you've scrolled up to read, new lines don't yank the view — a
 * "N new lines" button jumps back to the bottom. "Load older" (files) reads
 * further back. The window keeps the newest 5,000 lines.
 * =============================================================================
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOpenRequest } from '../lib/openRequest.js';
import { GlassSidebar, GlassSwitch, GlassTabBar, GlassTextField } from 'glassparency';
import { TAB_BAR_GLASS } from '../glass.config.js';
import { api } from '../lib/api.js';
import GlassButton from '../components/GlassButton.jsx';
import GlassSelect from '../components/GlassSelect.jsx';
import Icon from '../components/Icon.jsx';
import SitePicker from '../components/SitePicker.jsx';
import styles from './Logs.module.css';

const KEEP = 5000;
const FOLLOW_MS = 2000;
const LEVELS = [
  { id: 'all', label: 'All' },
  { id: 'error', label: 'Errors' },
  { id: 'warn', label: 'Warnings' },
  { id: 'info', label: 'Info' },
];

const today = new Date().toDateString();
function when(t) {
  if (!t) return '';
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return d.toDateString() === today ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

/** The text with every match of `q` wrapped in <mark>. */
function highlight(text, q) {
  if (!q) return text;
  const out = [];
  const lower = text.toLowerCase();
  let i = 0;
  for (let at = lower.indexOf(q); at !== -1; at = lower.indexOf(q, i)) {
    out.push(text.slice(i, at), <mark key={at}>{text.slice(at, at + q.length)}</mark>);
    i = at + q.length;
  }
  out.push(text.slice(i));
  return out;
}

let nextKey = 1; // stable React keys for lines as they stream in

export default function Logs() {
  const [site, setSite] = useState(''); // '' = every log
  const [sources, setSources] = useState(null);
  const [sourceId, setSourceId] = useState('');
  const [lines, setLines] = useState([]);
  const [older, setOlder] = useState({ before: 0, has: false });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState('all');
  const [live, setLive] = useState(true);
  const [openKey, setOpenKey] = useState(null);
  const [unseen, setUnseen] = useState(0);
  const cursorRef = useRef(null);
  const listRef = useRef(null);
  const atBottomRef = useRef(true);

  // Search → "show this log line": the source + the text in the search box.
  // Before the source list has loaded, it's kept for the loader below.
  const wanted = useRef(null);
  useOpenRequest('logs', (r) => {
    if (r.q !== undefined) setQuery(r.q);
    if (sources) setSourceId(r.sourceId);
    else wanted.current = r.sourceId;
  });

  // ---- Sources ---------------------------------------------------------------
  useEffect(() => {
    // `live`: a superseded load (effects run twice in development) must not
    // overwrite the source Search asked for.
    let live = true;
    api
      .get(`/logs${site ? `?site=${encodeURIComponent(site)}` : ''}`)
      .then((d) => {
        if (!live) return;
        setSources(d.sources);
        setSourceId(wanted.current || d.sources.find((s) => s.available)?.id || d.sources[0]?.id || '');
        wanted.current = null;
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [site]);

  const current = sources?.find((s) => s.id === sourceId);

  const withKeys = (list) => list.map((l) => ({ ...l, key: nextKey++ }));
  // The list is laid out bottom-up (CSS column-reverse), so the browser keeps
  // it anchored to the NEWEST line by itself: scrollTop 0 = the bottom, and
  // scrolling up makes it negative. No scroll maths when lines arrive or
  // older ones are added on top (lazily drawn lines can't throw it off).
  const scrollToBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTop = 0;
    atBottomRef.current = true;
    setUnseen(0);
  };

  // ---- Load the newest lines when the source changes ---------------------------
  useEffect(() => {
    if (!current) return;
    setLines([]);
    setOpenKey(null);
    setError('');
    cursorRef.current = null;
    if (!current.available) return;
    let alive = true;
    setLoading(true);
    api
      .get(`/logs/${current.id}/tail?lines=1000`)
      .then((d) => {
        if (!alive) return;
        setLines(withKeys(d.lines));
        cursorRef.current = d.cursor;
        setOlder({ before: d.olderBefore || 0, has: Boolean(d.hasOlder) });
        scrollToBottom();
      })
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [current]);

  // ---- Live: follow every 2 s ------------------------------------------------------
  useEffect(() => {
    if (!current?.available || !live) return undefined;
    const t = setInterval(async () => {
      if (document.hidden || !cursorRef.current) return;
      try {
        const d = await api.get(`/logs/${current.id}/follow?cursor=${encodeURIComponent(cursorRef.current)}`, { background: true });
        cursorRef.current = d.cursor;
        if (d.reset) {
          // Rotated / truncated: start over with the new file's lines.
          setLines(withKeys(d.lines));
          setOlder({ before: d.olderBefore || 0, has: Boolean(d.hasOlder) });
          scrollToBottom();
          return;
        }
        if (!d.lines.length) return;
        setLines((prev) => [...prev, ...withKeys(d.lines)].slice(-KEEP));
        // At the bottom, the bottom-up layout shows them by itself.
        if (!atBottomRef.current) setUnseen((n) => n + d.lines.length);
      } catch {
        /* a missed poll is fine — the next one catches up */
      }
    }, FOLLOW_MS);
    return () => clearInterval(t);
  }, [current, live]);

  const loadOlder = useCallback(async () => {
    if (!current || !older.has) return;
    const d = await api.get(`/logs/${current.id}/older?before=${older.before}&lines=1000`);
    // Added above; the bottom-up layout keeps the line you're reading in place.
    setLines((prev) => [...withKeys(d.lines), ...prev].slice(0, KEEP));
    setOlder({ before: d.olderBefore || 0, has: Boolean(d.hasOlder) });
  }, [current, older]);

  const onScroll = () => {
    const el = listRef.current;
    atBottomRef.current = Math.abs(el.scrollTop) < 60;
    if (atBottomRef.current) setUnseen(0);
  };

  const q = query.trim().toLowerCase();
  const shown = useMemo(() => lines.filter((l) => (level === 'all' || l.level === level) && (!q || l.text.toLowerCase().includes(q))), [lines, level, q]);
  const counts = useMemo(() => {
    const c = { error: 0, warn: 0 };
    for (const l of lines) if (c[l.level] !== undefined) c[l.level] += 1;
    return c;
  }, [lines]);

  if (!sources) return <p className={error ? `error-text ${styles.pad}` : styles.pad}>{error || 'Loading…'}</p>;

  // Sidebar rows (group headings are plain text between the glass items).
  const groups = [];
  for (const s of sources) {
    let g = groups.find((x) => x.name === s.group);
    if (!g) groups.push((g = { name: s.group, items: [] }));
    g.items.push(s);
  }

  return (
    <div className={styles.wrap}>
      <nav className={styles.sidebar} aria-label="Log sources">
        <SitePicker className={styles.sitePicker} value={site} onChange={setSite} self="Every log" />
        <GlassSelect className={styles.sourceSelect} value={sourceId} onChange={(e) => setSourceId(e.target.value)} aria-label="Log source">
          {sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.group} — {s.name}
              {s.available ? '' : ' (not available)'}
            </option>
          ))}
        </GlassSelect>
        <GlassSidebar className={styles.sourceList} value={Math.max(0, sources.findIndex((s) => s.id === sourceId))} onChange={(i) => setSourceId(sources[i].id)} aria-label="Log sources">
          {groups.flatMap((g) => [
            <span key={`h-${g.name}`} className={styles.groupName} aria-hidden="true">
              {g.name}
            </span>,
            ...g.items.map((s) => (
              <button key={s.id} type="button" data-gp-item className={`${styles.sourceBtn} ${s.id === sourceId ? styles.sourceActive : ''} ${s.available ? '' : styles.sourceOff}`} title={s.available ? s.where : s.reason}>
                {s.name}
              </button>
            )),
          ])}
        </GlassSidebar>
      </nav>

      <div className={styles.main}>
        <div className={styles.toolbar}>
          <GlassTextField
            className={`glass-field ${styles.search}`}
            icon={<Icon name="search" />}
            clearable
            type="search"
            placeholder="Search these lines…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search log lines"
          />
          <GlassTabBar glassProps={TAB_BAR_GLASS} className={styles.levels} value={LEVELS.findIndex((l) => l.id === level)} onChange={(i) => setLevel(LEVELS[i].id)} role="tablist" aria-label="Level">
            {LEVELS.map((l) => (
              <button key={l.id} type="button" role="tab" data-gp-item aria-selected={l.id === level} className={styles.levelBtn}>
                {l.label}
                {l.id === 'error' && counts.error > 0 && <span className={styles.count}>{counts.error}</span>}
                {l.id === 'warn' && counts.warn > 0 && <span className={styles.count}>{counts.warn}</span>}
              </button>
            ))}
          </GlassTabBar>
          <label className={styles.live}>
            <GlassSwitch checked={live} onChange={setLive} aria-label="Live" disabled={!current?.available} />
            Live
          </label>
          {current?.kind === 'file' && current.available && (
            <GlassButton variant="icon" title="Download the whole file" aria-label="Download the whole file" onClick={() => window.open(`/api/logs/${current.id}/download`, '_blank', 'noopener')}>
              <Icon name="download" />
            </GlassButton>
          )}
        </div>

        <div className={styles.where}>
          {current?.available ? (
            <>
              <code>{current.where}</code> · {shown.length === lines.length ? `${lines.length} lines` : `${shown.length} of ${lines.length} lines`}
              {live ? ' · live' : ' · paused'}
            </>
          ) : (
            <span className={styles.offReason}>{current?.reason}</span>
          )}
        </div>

        <div ref={listRef} className={styles.lines} onScroll={onScroll} role="log" aria-live="off">
          {/* One inner block: column-reverse anchors it to the bottom, the
              lines inside keep their normal top-to-bottom order. */}
          <div className={styles.linesInner}>
          {older.has && (
            <div className={styles.olderRow}>
              <GlassButton variant="small" onClick={loadOlder}>
                Load older lines
              </GlassButton>
            </div>
          )}
          {loading && <p className={styles.empty}>Loading…</p>}
          {error && <p className="error-text">{error}</p>}
          {!loading && current?.available && !error && shown.length === 0 && <p className={styles.empty}>{lines.length ? 'No lines match.' : 'This log is empty.'}</p>}
          {shown.map((l) => (
            <div key={l.key} className={`${styles.line} ${styles[`lv_${l.level}`] || ''} ${l.json ? styles.clickable : ''}`} onClick={() => l.json && setOpenKey((k) => (k === l.key ? null : l.key))}>
              <time className={styles.time}>{when(l.t)}</time>
              <span className={styles.badge}>{l.level}</span>
              <span className={styles.text}>{highlight(l.text, q)}</span>
              {openKey === l.key && l.json && <pre className={styles.json}>{JSON.stringify(l.json, null, 2)}</pre>}
            </div>
          ))}
          </div>
        </div>

        {unseen > 0 && (
          <GlassButton variant="primary" className={styles.newLines} onClick={scrollToBottom}>
            <Icon name="chevronDown" size={14} /> {unseen} new line{unseen === 1 ? '' : 's'}
          </GlassButton>
        )}
      </div>
    </div>
  );
}
