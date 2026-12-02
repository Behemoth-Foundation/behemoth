/**
 * =============================================================================
 * apps/soc/Events.jsx — SOC → Events (everything the collector kept)
 * =============================================================================
 * Filters: source, minimum severity, address, event type (prefix, e.g.
 * "ssh.auth" or "app.auth.login"), free text (message / URL / user).
 * Newest first, 200 at a time ("Load older"). Click a row for its fields.
 * Server: GET /api/soc/events
 * =============================================================================
 */

import { Fragment, useCallback, useEffect, useState } from 'react';
import { GlassTextField } from 'glassparency';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import Icon from '../../components/Icon.jsx';
import SitePicker from '../../components/SitePicker.jsx';
import { Sev, IpLink, Targets, whenSec, SOURCE_NAMES } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';

export default function Events({ filters = {} }) {
  const [source, setSource] = useState(filters.source || '');
  const [severity, setSeverity] = useState('');
  const [ip, setIp] = useState(filters.ip || '');
  const [type, setType] = useState(filters.type || '');
  const [q, setQ] = useState(filters.q || '');
  const [site, setSite] = useState(''); // '' = all
  const [list, setList] = useState(null);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const query = useCallback(
    (before) => new URLSearchParams(Object.entries({ source, severity, site, ip: ip.trim(), type: type.trim(), q: q.trim(), before, limit: '200' }).filter(([, v]) => v)).toString(),
    [source, severity, site, ip, type, q],
  );

  const load = useCallback(
    async (append = false) => {
      setBusy(true);
      setError('');
      try {
        const before = append && list?.length ? list[list.length - 1]._id : undefined;
        const r = await api.get(`/soc/events?${query(before)}`);
        setList((old) => (append ? [...(old || []), ...r.events] : r.events));
        setMore(r.more);
      } catch (err) {
        setError(err.message);
      } finally {
        setBusy(false);
      }
    },
    [query, list],
  );

  // Reload when a filter changes (typing waits a moment).
  useEffect(() => {
    const t = setTimeout(() => load(false), 350);
    return () => clearTimeout(t);
  }, [source, severity, ip, type, q]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <div className={s.row}>
        <GlassSelect className={s.select} value={source} onChange={(e) => setSource(e.target.value)} aria-label="Source">
          <option value="">All sources</option>
          {Object.entries(SOURCE_NAMES).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </GlassSelect>
        <SitePicker className={s.select} self="All sites" value={site} onChange={setSite} />
        <GlassSelect className={s.select} value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Minimum severity">
          <option value="">Any severity</option>
          <option value="low">Low and up</option>
          <option value="medium">Medium and up</option>
          <option value="high">High and up</option>
        </GlassSelect>
        <GlassTextField className={`glass-field ${s.field}`} clearable placeholder="Address" value={ip} onChange={(e) => setIp(e.target.value)} aria-label="Address" />
        <GlassTextField className={`glass-field ${s.field}`} clearable placeholder="Type (e.g. ssh.auth)" value={type} onChange={(e) => setType(e.target.value)} aria-label="Event type" />
        <GlassTextField className={`glass-field ${s.field}`} icon={<Icon name="search" />} clearable type="search" placeholder="Text, URL, user…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search events" />
        <GlassButton variant="icon" onClick={() => load(false)} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
      </div>
      {error && <p className="error-text">{error}</p>}
      {!list ? (
        <p>Loading…</p>
      ) : list.length === 0 ? (
        <p className={s.empty}>No events match.</p>
      ) : (
        <div className={s.scrollX}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>When</th>
                <th>Source</th>
                <th>Target</th>
                <th>Severity</th>
                <th>Address</th>
                <th>User</th>
                <th>What happened</th>
              </tr>
            </thead>
            <tbody>
              {list.map((e) => (
                <Fragment key={e._id}>
                  <tr className={`${s.clickRow} ${open === e._id ? s.selected : ''}`} onClick={() => setOpen(open === e._id ? null : e._id)}>
                    <td className={styles.muted} style={{ whiteSpace: 'nowrap' }}>
                      {whenSec(e.t)}
                    </td>
                    <td>{SOURCE_NAMES[e.source] || e.source}</td>
                    <td>
                      <Targets apps={[e.app]} />
                    </td>
                    <td>
                      <Sev s={e.severity} />
                    </td>
                    <td>
                      <IpLink ip={e.srcip} />
                    </td>
                    <td>{e.user || <span className={styles.muted}>—</span>}</td>
                    <td>
                      <span className={styles.mono}>{e.type}</span>
                      <div className={styles.muted}>{e.message}</div>
                    </td>
                  </tr>
                  {open === e._id && (
                    <tr>
                      <td colSpan={6}>
                        <pre className={s.pre}>{JSON.stringify({ ...e.fields, ...(e.raw ? { raw: e.raw } : {}) }, null, 2)}</pre>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {more && (
        <div className={s.row}>
          <GlassButton variant="small" disabled={busy} onClick={() => load(true)}>
            {busy ? 'Loading…' : 'Load older'}
          </GlassButton>
        </div>
      )}
    </>
  );
}
