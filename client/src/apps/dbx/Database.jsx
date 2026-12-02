/**
 * =============================================================================
 * apps/dbx/Database.jsx — The Database app (read-only explorer, admins only)
 * =============================================================================
 * Top:   database name, size, documents, MongoDB version, connections, the
 *        profiler setting, and whether the app uses its own read-only user.
 * Left:  every collection — documents, data size, index size (search box);
 *        "Slow queries" at the top.
 * Right: the picked collection:
 *   Documents  filter / sort / fields as JSON (Extended JSON is fine:
 *              {"_id":{"$oid":"…"}}, {"createdAt":{"$gte":{"$date":"2026-10-01"}}}),
 *              25 per page, click one to see all of it. "Explain" shows how
 *              MongoDB runs the filter — which index, how many documents it
 *              had to read for how many it returned (a full collection scan
 *              on a big collection = add an index).
 *   Indexes    keys, unique / TTL / partial, size, how often used since the
 *              server started (0 = maybe not needed).
 * Secrets (passwords, tokens, 2FA…) arrive already masked from the server;
 * session collections show only their ids. Nothing here can change data.
 * Which database: a site picker at the top — Behemoth's own, or any site
 * with a database saved in the Sites app (its own URI, used server-side
 * only). Changing it starts the explorer fresh for that database.
 * Server: /api/dbx…?site=<id> (routes/dbx.js → src/dbx/).
 * =============================================================================
 */

import { useEffect, useMemo, useState } from 'react';
import { GlassTabBar, GlassTextField } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import SitePicker from '../../components/SitePicker.jsx';
import { useApp } from '../../App.jsx';
import { bytes, duration } from '../../lib/format.js';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import { when, whenSec } from '../soc/common.jsx';
import sec from '../soc/Security.module.css';
import s from '../soc/soc.module.css';
import d from './Database.module.css';

const num = (n) => (n == null ? '—' : Number(n).toLocaleString());
const keysText = (k) =>
  Object.entries(k || {})
    .map(([f, v]) => `${f}${v === 1 ? '' : v === -1 ? ' ↓' : ` (${v})`}`)
    .join(', ');

/** One-line preview of a document: its first few fields. */
function preview(doc) {
  return Object.entries(doc)
    .filter(([k]) => k !== '_id')
    .slice(0, 4)
    .map(([k, v]) => {
      let t = typeof v === 'object' && v !== null ? (v.$oid || v.$date || (Array.isArray(v) ? `[${v.length}]` : '{…}')) : String(v);
      if (t.length > 40) t = `${t.slice(0, 40)}…`;
      return `${k}: ${t}`;
    })
    .join(' · ');
}

/** "site=<id>" for a site's database ('' = Behemoth's own). */
const siteQs = (site) => (site ? `site=${encodeURIComponent(site)}` : '');

function Documents({ name, site }) {
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState('');
  const [fields, setFields] = useState('');
  const [skip, setSkip] = useState(0);
  const [data, setData] = useState(null);
  const [plan, setPlan] = useState(null);
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const LIMIT = 25;

  const run = async (from = 0) => {
    setBusy(true);
    setError('');
    setPlan(null);
    try {
      const qs = new URLSearchParams({ filter, sort, projection: fields, skip: String(from), limit: String(LIMIT), ...(site ? { site } : {}) });
      setData(await api.get(`/dbx/c/${encodeURIComponent(name)}?${qs}`));
      setSkip(from);
      setOpen(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const explain = async () => {
    setBusy(true);
    setError('');
    try {
      setPlan(await api.get(`/dbx/c/${encodeURIComponent(name)}/explain?${new URLSearchParams({ filter, sort, ...(site ? { site } : {}) })}`));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  // New collection → newest 25, no filter.
  useEffect(() => {
    setFilter('');
    setSort('');
    setFields('');
    setData(null);
    setPlan(null);
    run(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  return (
    <div className={d.col}>
      <form
        className={d.query}
        onSubmit={(e) => {
          e.preventDefault();
          run(0);
        }}
      >
        <label className={s.label}>
          Filter
          <input className={`${s.input} ${s.mono}`} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder='{"status": "open"}' spellCheck={false} />
        </label>
        <label className={s.label}>
          Sort
          <input className={`${s.input} ${s.mono}`} value={sort} onChange={(e) => setSort(e.target.value)} placeholder='{"createdAt": -1}' spellCheck={false} />
        </label>
        <label className={s.label}>
          Fields
          <input className={`${s.input} ${s.mono}`} value={fields} onChange={(e) => setFields(e.target.value)} placeholder='{"name": 1, "email": 1}' spellCheck={false} />
        </label>
        <div className={s.row}>
          <GlassButton variant="primary" type="submit" disabled={busy}>
            {busy ? 'Running…' : 'Run'}
          </GlassButton>
          <GlassButton variant="ghost" onClick={explain} disabled={busy} title="How MongoDB runs this filter (index used, documents read)">
            Explain
          </GlassButton>
        </div>
      </form>
      {error && <p className={s.warnBox}>{error}</p>}
      {plan && (
        <p className={plan.collectionScan ? s.warnBox : sec.meta}>
          {plan.collectionScan ? 'Full collection scan (no index used)' : `Index: ${plan.indexes.join(', ') || '—'}`} · read {num(plan.keysExamined)} index keys + {num(plan.docsExamined)} documents → returned {num(plan.returned)} · {plan.ms} ms · plan {plan.stages.join(' ← ')}
        </p>
      )}
      {data && (
        <>
          <div className={s.row}>
            <span className={`${sec.muted} ${s.small}`}>
              {data.total == null ? '' : `${num(data.total)}${data.capped ? '+' : ''} match · `}showing {data.docs.length ? `${skip + 1}–${skip + data.docs.length}` : 'none'}
            </span>
            <span className={s.spacer} />
            <GlassButton variant="ghost" disabled={busy || skip === 0} onClick={() => run(Math.max(0, skip - LIMIT))}>
              ← Newer
            </GlassButton>
            <GlassButton variant="ghost" disabled={busy || data.docs.length < LIMIT} onClick={() => run(skip + LIMIT)}>
              Older →
            </GlassButton>
          </div>
          {data.docs.length === 0 ? (
            <p className={s.empty}>No documents match.</p>
          ) : (
            <ul className={d.docs}>
              {data.docs.map((doc, i) => {
                const id = doc._id?.$oid || JSON.stringify(doc._id);
                return (
                  <li key={`${id}-${i}`} className={d.doc}>
                    <button type="button" className={d.docHead} onClick={() => setOpen(open === i ? null : i)} aria-expanded={open === i}>
                      <span className={sec.mono}>{id}</span>
                      <span className={d.docPreview}>{preview(doc)}</span>
                    </button>
                    {open === i && <pre className={d.json}>{JSON.stringify(doc, null, 2)}</pre>}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function Indexes({ name, site }) {
  const { data, error } = usePoll(`/dbx/c/${encodeURIComponent(name)}/indexes?${siteQs(site)}`, 120_000);
  if (error) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;
  return (
    <div className={d.col}>
      {data.usageError && <p className={s.warnBox}>{data.usageError}</p>}
      <div className={s.scrollX}>
        <table className={sec.table}>
          <thead>
            <tr>
              <th>Name</th>
              <th>Keys</th>
              <th>Options</th>
              <th className={sec.num}>Size</th>
              <th className={sec.num}>Used</th>
            </tr>
          </thead>
          <tbody>
            {data.indexes.map((i) => (
              <tr key={i.name}>
                <td className={sec.mono}>{i.name}</td>
                <td className={sec.mono}>{keysText(i.keys)}</td>
                <td className={sec.muted}>{[i.unique && 'unique', i.sparse && 'sparse', i.ttlSeconds != null && (i.ttlSeconds === 0 ? 'TTL (expires at the date in the field)' : `TTL ${duration(i.ttlSeconds)}`), i.partial && `partial ${JSON.stringify(i.partial)}`].filter(Boolean).join(' · ') || '—'}</td>
                <td className={sec.num}>{i.size == null ? '—' : bytes(i.size)}</td>
                <td className={`${sec.num} ${i.ops === 0 && i.name !== '_id_' && i.ttlSeconds == null && !i.unique ? d.unused : ''}`} title={i.since ? `since ${when(i.since)}` : ''}>
                  {i.ops == null ? '—' : `${num(i.ops)}×`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={`${sec.muted} ${s.small}`}>“Used” counts since MongoDB last started. An index used 0× for weeks may not be needed — but check before dropping it (TTL and unique indexes do their job without being “used”).</p>
    </div>
  );
}

function SlowQueries({ site }) {
  const { data, error, refresh } = usePoll(`/dbx/slow?limit=100&${siteQs(site)}`, 60_000);
  return (
    <div className={d.col}>
      <div className={s.row}>
        <strong>Slow queries</strong>
        <span className={s.spacer} />
        <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
      </div>
      {error && <p className="error-text">{error}</p>}
      {data?.error && <p className={s.warnBox}>{data.error}</p>}
      {/* The database user can't read the profiler — a setup fact, not an error. */}
      {data?.unavailable && (
        <p className={s.empty}>
          This database user isn’t allowed to read MongoDB’s slow-query log (<code>{data.database}.system.profile</code>), so there’s nothing to show here. To turn it on, give the explorer its own user (<code>DBX_MONGODB_URI</code> in the Environment Manager) with the built-in <code>read</code> role plus <code>find</code> on <code>{data.database}.system.profile</code> — on Atlas: Database Access → Custom Roles. On Atlas you can also use its own Query Profiler (cluster → Query Insights).
        </p>
      )}
      {data && !data.error && !data.unavailable && data.queries.length === 0 && (
        <p className={s.empty}>
          Nothing recorded. MongoDB only records slow operations when its profiler is on — on the database server, as a database admin: <code>db.setProfilingLevel(1, {'{'} slowms: 100 {'}'})</code> (records anything slower than 100 ms; costs very little).
        </p>
      )}
      {data?.queries?.length > 0 && (
        <div className={s.scrollX}>
          <table className={sec.table}>
            <thead>
              <tr>
                <th>When</th>
                <th>Collection</th>
                <th className={sec.num}>Time</th>
                <th>Plan</th>
                <th className={sec.num}>Read → returned</th>
                <th>Query shape</th>
              </tr>
            </thead>
            <tbody>
              {data.queries.map((q, i) => (
                <tr key={i}>
                  <td className={sec.muted} style={{ whiteSpace: 'nowrap' }}>
                    {whenSec(q.ts)}
                  </td>
                  <td>
                    {q.collection} <span className={sec.muted}>({q.op})</span>
                  </td>
                  <td className={sec.num}>{q.ms} ms</td>
                  <td className={`${sec.mono} ${q.plan === 'COLLSCAN' ? d.unused : ''}`}>{q.plan || '—'}</td>
                  <td className={sec.num}>
                    {num(q.docsExamined)} → {num(q.returned)}
                  </td>
                  <td className={`${sec.mono} ${d.shape}`}>{JSON.stringify(q.query).slice(0, 200)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Admins only (the server refuses everyone else too) — nothing is even requested for others. */
export default function Database() {
  const { user } = useApp();
  if (user?.role !== 'admin') {
    return (
      <div className={d.shell}>
        <div className={d.wrap}>
          <p className={s.empty}>The Database app is for console admins only — it shows customers' personal details.</p>
        </div>
      </div>
    );
  }
  return <Picker />;
}

/** The site picker + the explorer, started fresh (key) for each database. */
function Picker() {
  const [site, setSite] = useState('');
  return (
    <div className={d.shell}>
      <div className={d.wrap}>
        <div className={s.row}>
          <SitePicker className={s.select} value={site} onChange={setSite} self="Behemoth's own database" need="database" />
        </div>
        <Explorer key={site} site={site} />
      </div>
    </div>
  );
}

function Explorer({ site }) {
  const ov = usePoll(`/dbx?${siteQs(site)}`, 60_000);
  const cols = usePoll(`/dbx/collections?${siteQs(site)}`, 120_000);
  const [picked, setPicked] = useState('__slow');
  const [tab, setTab] = useState(0);
  const [q, setQ] = useState('');
  const list = useMemo(() => (cols.data?.collections || []).filter((c) => c.name.toLowerCase().includes(q.trim().toLowerCase())), [cols.data, q]);
  const o = ov.data;
  const current = list.find((c) => c.name === picked) || (cols.data?.collections || []).find((c) => c.name === picked);

  return (
    <>
      <div className={s.row}>
        <div>
          <strong>{o ? `Database ${o.database}${o.site ? ` — ${o.site}` : ''}` : 'Database'}</strong>
          <div className={`${sec.muted} ${s.small}`}>
            {o?.db ? `${num(o.db.collections)} collections · ${num(o.db.objects)} documents · data ${bytes(o.db.dataSize)} · on disk ${bytes(o.db.storageSize)} · indexes ${bytes(o.db.indexSize)}` : o?.dbError || '…'}
            {o?.server ? ` · MongoDB ${o.server.version} · up ${duration(o.server.uptimeSec)} · ${num(o.server.connections?.current)} connections` : ''}
            {o?.profiler && !o.profiler.error ? ` · profiler ${o.profiler.level === 0 ? 'off' : `level ${o.profiler.level} (> ${o.profiler.slowms} ms)`}` : ''}
          </div>
        </div>
        <span className={s.spacer} />
        {site ? (
          <span className={s.pill} title="The site's own database user (from its URI). The app only reads; giving the site a read-only user makes that a guarantee.">
            read-only (app)
          </span>
        ) : (
          <span className={`${s.pill} ${o?.readOnlyUser ? s.pillOk : ''}`} title={o?.readOnlyUser ? 'Using its own read-only database user (DBX_MONGODB_URI)' : 'Using Behemoth\'s normal connection — the app only reads, but a read-only user (DBX_MONGODB_URI) makes that a guarantee'}>
            {o?.readOnlyUser ? 'read-only user' : 'read-only (app)'}
          </span>
        )}
      </div>
      {(ov.error || cols.error) && <p className="error-text">{ov.error || cols.error}</p>}

      <div className={d.layout}>
        <nav className={d.side} aria-label="Collections">
          {/* In a row, like everywhere else: the glass field stretches oddly as a direct column child. */}
          <div className={s.row}>
            <GlassTextField className={`glass-field ${s.field}`} icon={<Icon name="search" />} clearable type="search" placeholder="Collections" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search collections" />
          </div>
          <button type="button" className={`${d.item} ${picked === '__slow' ? d.itemOn : ''}`} onClick={() => setPicked('__slow')}>
            <span className={d.itemName}>Slow queries</span>
            <span className={d.itemMeta}>from MongoDB's profiler</span>
          </button>
          {!cols.data && <p>Loading…</p>}
          {list.map((c) => (
            <button key={c.name} type="button" className={`${d.item} ${picked === c.name ? d.itemOn : ''}`} onClick={() => (setPicked(c.name), setTab(0))}>
              <span className={d.itemName}>
                {c.name}
                {c.sensitive && <Icon name="lock" size={12} />}
              </span>
              <span className={d.itemMeta}>
                {num(c.count)} docs{c.size != null ? ` · ${bytes(c.size)}` : ''}
                {c.indexes != null ? ` · ${c.indexes} idx` : ''}
              </span>
            </button>
          ))}
        </nav>

        <section className={d.main}>
          {picked === '__slow' ? (
            <SlowQueries site={site} />
          ) : (
            <>
              <div className={s.row}>
                <strong className={sec.mono}>{picked}</strong>
                {current && (
                  <span className={`${sec.muted} ${s.small}`}>
                    {num(current.count)} documents · avg {current.avgObjSize ? bytes(current.avgObjSize) : '—'} · indexes {current.indexSize != null ? bytes(current.indexSize) : '—'}
                    {current.sensitive ? ' · sessions: only ids are shown' : ''}
                  </span>
                )}
                <span className={s.spacer} />
                <GlassTabBar glassProps={TAB_BAR_GLASS} className={d.tabs} value={tab} onChange={setTab} role="tablist" aria-label="Collection view">
                  {['Documents', 'Indexes'].map((t, i) => (
                    <button key={t} type="button" role="tab" data-gp-item aria-selected={i === tab} className={d.tab}>
                      {t}
                    </button>
                  ))}
                </GlassTabBar>
              </div>
              {tab === 0 ? <Documents name={picked} site={site} /> : <Indexes name={picked} site={site} />}
            </>
          )}
        </section>
      </div>
    </>
  );
}
