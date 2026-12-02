/**
 * =============================================================================
 * apps/soc/Alerts.jsx — SOC → Alerts
 * =============================================================================
 * Filter by status (open = new + acknowledged) and minimum severity, search
 * inside the list. Tick alerts to Acknowledge / Close them, or open an
 * incident from them. Click a row for its details and the events behind it.
 * Server: GET /api/soc/alerts, GET /alerts/:id, PATCH /alerts, POST /incidents
 * Refreshes every 20 seconds.
 * =============================================================================
 */

import { Fragment, useMemo, useState } from 'react';
import { GlassTextField } from 'glassparency';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import Icon from '../../components/Icon.jsx';
import SitePicker from '../../components/SitePicker.jsx';
import { useSoc, Sev, Entity, Targets, IpLink, ago, whenSec, SOURCE_NAMES } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';

function AlertDetail({ id }) {
  const { data, error } = usePoll(`/soc/alerts/${id}`, 60_000);
  if (error) return <p className="error-text">{error}</p>;
  if (!data) return <p className={styles.muted}>Loading…</p>;
  return (
    <div className={s.panel} style={{ background: 'var(--surface)' }}>
      <p className={styles.meta}>
        Rule <strong>{data.rule}</strong> · {data.mitre} · first seen {whenSec(data.firstSeen)} · last {whenSec(data.lastSeen)} · {data.count} hit{data.count === 1 ? '' : 's'}
        {data.closeReason && ` · closed: ${data.closeReason}`}
      </p>
      {data.details && <pre className={s.pre}>{JSON.stringify(data.details, null, 2)}</pre>}
      <h4 className={s.panelTitle}>Events behind it (latest {data.events.length})</h4>
      <div className={s.scrollX}>
        <table className={styles.table}>
          <tbody>
            {data.events.map((e) => (
              <tr key={e._id}>
                <td className={styles.muted}>{whenSec(e.t)}</td>
                <td>{SOURCE_NAMES[e.source] || e.source}</td>
                <td>
                  <Targets apps={[e.app]} />
                </td>
                <td>
                  <IpLink ip={e.srcip} />
                </td>
                <td>{e.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function Alerts({ filters = {} }) {
  const soc = useSoc();
  const [status, setStatus] = useState(filters.status || 'open');
  const [severity, setSeverity] = useState('');
  const [site, setSite] = useState(''); // '' = every site (and Behemoth itself)
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState(new Set());
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(null); // the close reason being typed (null = not closing)
  const [error, setError] = useState('');
  const qs = new URLSearchParams({ status, ...(severity ? { severity } : {}), ...(filters.rule ? { rule: filters.rule } : {}), ...(filters.ip ? { ip: filters.ip } : {}), ...(site ? { site } : {}) }).toString();
  const { data, error: loadError, refresh } = usePoll(`/soc/alerts?${qs}`, 20_000);

  const list = useMemo(() => {
    const all = data?.alerts || [];
    const needle = q.trim().toLowerCase();
    return needle ? all.filter((a) => `${a.title} ${a.message} ${a.entity?.value} ${a.rule}`.toLowerCase().includes(needle)) : all;
  }, [data, q]);

  const toggle = (id) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const act = async (fn) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      setPicked(new Set());
      refresh();
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const setAll = (st, reason) =>
    act(async () => {
      await api.patch('/soc/alerts', { ids: [...picked], status: st, reason });
      setClosing(null);
    });
  const toIncident = () =>
    act(async () => {
      const inc = await api.post('/soc/incidents', { alertIds: [...picked] });
      soc.openIncident(inc._id);
    });

  return (
    <>
      <div className={s.row}>
        <GlassSelect className={s.select} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="open">Open</option>
          <option value="new">New</option>
          <option value="acknowledged">Acknowledged</option>
          <option value="closed">Closed</option>
          <option value="all">All</option>
        </GlassSelect>
        <GlassSelect className={s.select} value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Minimum severity">
          <option value="">Any severity</option>
          <option value="low">Low and up</option>
          <option value="medium">Medium and up</option>
          <option value="high">High and up</option>
          <option value="critical">Critical only</option>
        </GlassSelect>
        <SitePicker className={s.select} self="All sites" value={site} onChange={setSite} />
        <GlassTextField className={`glass-field ${s.field}`} icon={<Icon name="search" />} clearable type="search" placeholder="Search alerts" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search alerts" />
        {(filters.rule || filters.ip) && <span className={s.pill}>{filters.rule || filters.ip}</span>}
        <span className={s.spacer} />
        <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
      </div>

      {soc.canWrite && picked.size > 0 && (
        <div className={s.row}>
          <strong className={s.small}>{picked.size} selected</strong>
          <GlassButton variant="small" disabled={busy} onClick={() => setAll('acknowledged')}>
            Acknowledge
          </GlassButton>
          {closing === null ? (
            <GlassButton variant="small" disabled={busy} onClick={() => setClosing('handled')}>
              Close…
            </GlassButton>
          ) : (
            <form className={s.row} onSubmit={(e) => (e.preventDefault(), setAll('closed', closing))}>
              <input className={s.input} value={closing} onChange={(e) => setClosing(e.target.value)} placeholder="Why? (handled, false positive…)" aria-label="Close reason" autoFocus />
              <GlassButton variant="small" type="submit" disabled={busy}>
                Close {picked.size}
              </GlassButton>
              <GlassButton variant="ghost" onClick={() => setClosing(null)}>
                Cancel
              </GlassButton>
            </form>
          )}
          <GlassButton variant="small" disabled={busy} onClick={toIncident}>
            Open incident
          </GlassButton>
          <GlassButton variant="ghost" disabled={busy} onClick={() => setPicked(new Set())}>
            Clear
          </GlassButton>
        </div>
      )}
      {(error || loadError) && <p className="error-text">{error || loadError}</p>}

      {!data ? (
        <p>Loading…</p>
      ) : list.length === 0 ? (
        <p className={s.empty}>{status === 'open' ? 'No open alerts. 🎉' : 'No alerts match.'}</p>
      ) : (
        <div className={s.scrollX}>
          <table className={styles.table}>
            <thead>
              <tr>
                {soc.canWrite && (
                  <th>
                    <input type="checkbox" className={s.check} aria-label="Select all" checked={list.length > 0 && list.every((a) => picked.has(a._id))} onChange={(e) => setPicked(e.target.checked ? new Set(list.map((a) => a._id)) : new Set())} />
                  </th>
                )}
                <th>Severity</th>
                <th>Alert</th>
                <th>About</th>
                <th>Target</th>
                <th className={styles.num}>Hits</th>
                <th>Last</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {list.map((a) => (
                <Fragment key={a._id}>
                  <tr className={`${s.clickRow} ${open === a._id ? s.selected : ''}`} onClick={() => setOpen(open === a._id ? null : a._id)}>
                    {soc.canWrite && (
                      <td onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" className={s.check} checked={picked.has(a._id)} onChange={() => toggle(a._id)} aria-label={`Select ${a.title}`} />
                      </td>
                    )}
                    <td>
                      <Sev s={a.severity} />
                    </td>
                    <td>
                      <strong>{a.title}</strong>
                      <div className={styles.muted}>{a.message}</div>
                    </td>
                    <td>
                      <Entity entity={a.entity} />
                    </td>
                    <td>
                      <Targets apps={a.apps} />
                    </td>
                    <td className={styles.num}>{a.count}</td>
                    <td className={styles.muted}>{ago(a.lastSeen)}</td>
                    <td>
                      <span className={`${s.pill} ${a.status === 'new' ? s.pillBad : ''}`}>{a.status}</span>
                      {a.blocked && <span className={`${s.pill} ${s.pillBad}`}> blocked</span>}
                      {a.incidentId && (
                        <button type="button" className={`${s.link} ${s.small}`} onClick={(e) => (e.stopPropagation(), soc.openIncident(a.incidentId))}>
                          {' '}
                          incident →
                        </button>
                      )}
                    </td>
                  </tr>
                  {open === a._id && (
                    <tr>
                      <td colSpan={soc.canWrite ? 7 : 6}>
                        <AlertDetail id={a._id} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
