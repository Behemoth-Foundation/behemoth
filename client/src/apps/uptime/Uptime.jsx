/**
 * =============================================================================
 * apps/uptime/Uptime.jsx — The Uptime app (sites, API, certificates, domains)
 * =============================================================================
 * Top:    how many monitors are up / down; admins: "Add monitor".
 * List:   each monitor — up / down / not checked yet (and since when), its
 *         address, uptime % for 24 h / 7 days / 30 days, average response
 *         time, days until the HTTPS certificate and the domain expire
 *         (amber / red when close), the last check's result.
 * Detail: (click a row) response-time chart for 24 h / 7 d / 30 d, its
 *         outages (start, end, how long, why), the latest checks; "Check
 *         now" (not viewers); admins: Edit, Pause / Resume, Delete.
 * Sites:  every site gets a default monitor by itself (its health check URL,
 *         else https://its-domain/) — marked "default". A site picker at
 *         the top shows one site's monitors; a monitor can be tied to a
 *         site in its form. Editing a default makes it yours; deleting it
 *         stops the default for that site ("Default check back" brings it
 *         back when that site is picked).
 * A monitor going DOWN raises an alert + incident in the Security app and
 * is an automation trigger (uptime.down / uptime.up / uptime.expiring).
 * Server: GET/POST /api/uptime, GET/PUT/DELETE /api/uptime/:id,
 *         POST /api/uptime/:id/check (routes/uptime.js → src/uptime/)
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import { GlassTabBar } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import StatusPages from './StatusPages.jsx';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import SitePicker from '../../components/SitePicker.jsx';
import { useSites } from '../../lib/sites.js';
import { useApp } from '../../App.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import LineChart from '../../components/chart/LineChart.jsx';
import { ago, when, whenSec } from '../soc/common.jsx';
import sec from '../soc/Security.module.css';
import s from '../soc/soc.module.css';
import u from './Uptime.module.css';

const pct = (v) => (v == null ? '—' : `${v.toFixed(v === 100 ? 0 : 2)}%`);
const pctClass = (v) => (v == null ? '' : v >= 99.9 ? u.good : v >= 99 ? u.warn : u.bad);
const daysClass = (d, warn) => (d == null ? '' : d < 7 ? u.bad : d < warn ? u.warn : '');

function Dot({ state }) {
  return <span className={`${u.dot} ${u[`dot_${state}`] || ''}`} title={state} aria-label={state} />;
}

/** Add / edit form. */
function MonitorForm({ initial, onDone, onCancel }) {
  const [f, setF] = useState(() => ({ kind: 'http', container: '', name: '', url: 'https://', method: 'GET', expect: '200-399', keyword: '', everySec: 60, timeoutMs: 10000, domain: '', enabled: true, siteId: '', ...(initial || {}) }));
  // Container monitors (Vessels): names to pick from — empty when the Docker helper isn't here.
  const [containers, setContainers] = useState(null);
  useEffect(() => {
    if (f.kind !== 'container' || containers) return;
    api
      .get('/vessels/containers')
      .then((r) => setContainers(r.containers || []))
      .catch(() => setContainers([]));
  }, [f.kind, containers]);
  const isContainer = f.kind === 'container';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onDone(initial?._id ? await api.put(`/uptime/${initial._id}`, f) : await api.post('/uptime', f));
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="mon-title">
        <h3 id="mon-title">{initial?._id ? `Edit "${initial.name}"` : 'Add a monitor'}</h3>
        <label className={s.label}>
          Name
          <input className={s.input} value={f.name} maxLength={80} onChange={set('name')} placeholder="e.g. Company website" autoFocus />
        </label>
        <label className={s.label}>
          What to watch
          <GlassSelect className={s.select} value={f.kind || 'http'} onChange={set('kind')}>
            <option value="http">A web address (HTTP / HTTPS)</option>
            <option value="container">A container (Vessels)</option>
          </GlassSelect>
        </label>
        {isContainer ? (
          <label className={s.label}>
            Container — up while it runs and Docker&apos;s health check (if its image has one) doesn&apos;t say unhealthy
            <input className={`${s.input} ${s.mono}`} value={f.container} onChange={set('container')} placeholder="e.g. shop-web" list="uptime-containers" maxLength={128} />
            <datalist id="uptime-containers">
              {(containers || []).map((c) => (
                <option key={c.id} value={c.name}>
                  {c.image} · {c.state}
                </option>
              ))}
            </datalist>
            {containers && !containers.length && <span className={s.small}>No containers to pick from (is Vessels set up on this server?) — you can still type a name.</span>}
          </label>
        ) : (
          <label className={s.label}>
            Address
            <input className={`${s.input} ${s.mono}`} value={f.url} onChange={set('url')} placeholder="https://example.com" />
          </label>
        )}
        <label className={s.label}>
          Site (optional — its alerts are filed under it)
          <SitePicker className={s.select} value={f.siteId || ''} onChange={(v) => setF({ ...f, siteId: v })} self="No site" />
        </label>
        {initial?.auto && <p className={`${s.small}`}>This is a site&apos;s default check — saving your changes makes it yours (it stops following the site&apos;s settings).</p>}
        {isContainer ? (
          <label className={s.label}>
            Every (seconds)
            <input className={s.input} type="number" min={30} max={3600} value={f.everySec} onChange={set('everySec')} style={{ width: 100 }} />
          </label>
        ) : (
          <>
        <div className={s.row}>
          <label className={s.label}>
            Method
            <GlassSelect className={s.select} value={f.method} onChange={set('method')}>
              <option value="GET">GET</option>
              <option value="HEAD">HEAD</option>
            </GlassSelect>
          </label>
          <label className={s.label}>
            Expected status
            <input className={s.input} value={f.expect} onChange={set('expect')} placeholder="200-399" style={{ width: 120 }} />
          </label>
          <label className={s.label}>
            Every (seconds)
            <input className={s.input} type="number" min={30} max={3600} value={f.everySec} onChange={set('everySec')} style={{ width: 100 }} />
          </label>
        </div>
        <label className={s.label}>
          Must contain (optional — text the page has when it really works)
          <input className={s.input} value={f.keyword} maxLength={200} onChange={set('keyword')} placeholder="e.g. Welcome" />
        </label>
        <label className={s.label}>
          Domain for the expiry check (empty = from the address, "-" = don't check)
          <input className={`${s.input} ${s.mono}`} value={f.domain} onChange={set('domain')} placeholder="from the address, e.g. example.com" />
        </label>
          </>
        )}
        <label className={s.checkLabel}>
          <input type="checkbox" className={s.check} checked={f.enabled} onChange={set('enabled')} />
          Checking (off = paused)
        </label>
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy || !f.name.trim()}>
            {busy ? 'Saving…' : 'Save'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

function Detail({ id, canWrite, isAdmin, settings, onEdit, onDelete, onChanged }) {
  const [hours, setHours] = useState(24);
  const { data, error, refresh } = usePoll(`/uptime/${id}?hours=${hours}`, 30_000);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const act = async (fn) => {
    setBusy(true);
    setErr('');
    try {
      await fn();
      refresh();
      onChanged();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (error) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;
  const m = data.monitor;
  return (
    <section className={s.panel}>
      <div className={s.row}>
        <Dot state={m.enabled ? m.state : 'paused'} />
        <h3 style={{ margin: 0, fontSize: 16 }}>{m.name}</h3>
        {m.kind === 'container' ? (
          <span className={`${s.mono} ${s.small}`}>container {m.container}</span>
        ) : (
          <a className={`${s.link} ${s.mono} ${s.small}`} href={m.url} target="_blank" rel="noopener noreferrer">
            {m.url} ↗
          </a>
        )}
        <span className={s.spacer} />
        <GlassSelect className={s.select} value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label="Range">
          <option value={24}>24 hours</option>
          <option value={168}>7 days</option>
          <option value={720}>30 days</option>
        </GlassSelect>
        {canWrite && (
          <GlassButton variant="small" disabled={busy} onClick={() => act(() => api.post(`/uptime/${id}/check`))}>
            {busy ? 'Checking…' : 'Check now'}
          </GlassButton>
        )}
        {isAdmin && (
          <>
            <GlassButton variant="ghost" onClick={() => onEdit(m)} aria-label="Edit" title="Edit">
              <Icon name="edit" />
            </GlassButton>
            <GlassButton variant="ghost" disabled={busy} onClick={() => act(() => api.put(`/uptime/${id}`, { ...m, enabled: !m.enabled }))} title={m.enabled ? 'Pause' : 'Resume'} aria-label={m.enabled ? 'Pause' : 'Resume'}>
              <Icon name={m.enabled ? 'pause' : 'play'} />
            </GlassButton>
            <GlassButton variant="ghost" onClick={() => onDelete(m)} aria-label="Delete" title="Delete">
              <Icon name="trash" />
            </GlassButton>
          </>
        )}
      </div>
      {err && <p className="error-text">{err}</p>}
      <p className={sec.meta}>
        {m.enabled ? `${m.state === 'down' ? 'Down' : m.state === 'up' ? 'Up' : 'Not checked yet'} since ${when(m.since)}` : 'Paused'} · {m.kind === 'container' ? "running + Docker's health check" : `${m.method}, expects ${m.expect}`}
        {m.keyword ? `, must contain "${m.keyword}"` : ''} · every {m.everySec} s
        {m.lastCheck?.error ? ` · last error: ${m.lastCheck.error}` : ''}
      </p>
      <p className={sec.meta} hidden={m.kind === 'container'}>
        Certificate: {m.cert ? `${m.cert.daysLeft} days left (${when(m.cert.validTo)}, ${m.cert.issuer || '?'})` : m.url.startsWith('https') ? 'not read yet' : 'plain http'} · Domain {m.domain && m.domain !== '-' ? m.domain : '—'}:{' '}
        {m.domainExpiry?.expiresAt ? `${m.domainExpiry.daysLeft} days left (${when(m.domainExpiry.expiresAt)})` : m.domainExpiry?.error || (m.domain && m.domain !== '-' ? 'not read yet' : 'not checked')}
      </p>
      <LineChart points={data.points} series={[{ key: 'ms', label: 'Response time' }]} unit="ms" withDates={hours > 24} emptyText="No checks in this range yet." />
      <div className={u.cols}>
        <div>
          <h4 className={s.panelTitle}>Outages</h4>
          {data.outages.length === 0 ? (
            <p className={s.empty}>None recorded. Down = {settings?.failThreshold || 2} failed checks in a row.</p>
          ) : (
            <table className={sec.table}>
              <tbody>
                {data.outages.map((o) => (
                  <tr key={o._id}>
                    <td className={sec.muted}>{when(o.start)}</td>
                    <td>{o.end ? `${Math.max(1, Math.round((new Date(o.end) - new Date(o.start)) / 60000))} min` : <span className={`${s.pill} ${s.pillBad}`}>ongoing</span>}</td>
                    <td className={sec.muted}>{o.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div>
          <h4 className={s.panelTitle}>Latest checks</h4>
          <table className={sec.table}>
            <tbody>
              {data.recent.map((c) => (
                <tr key={c._id}>
                  <td className={sec.muted} style={{ whiteSpace: 'nowrap' }}>
                    {whenSec(c.t)}
                  </td>
                  <td>
                    <span className={`${s.pill} ${c.ok ? s.pillOk : s.pillBad}`}>{c.ok ? 'ok' : 'failed'}</span>
                  </td>
                  <td className={sec.num}>{c.status || '—'}</td>
                  <td className={sec.num}>{c.ms} ms</td>
                  <td className={sec.muted}>{c.error || ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

/** Two tabs: Monitors (the checks) · Status pages (public, Phase 17). */
export default function Uptime() {
  const { user } = useApp();
  const [tab, setTab] = useState(0);
  const { data } = usePoll('/uptime', 60_000);
  return (
    <div className={u.tabsShell}>
      <GlassTabBar glassProps={TAB_BAR_GLASS} className={u.tabs} value={tab} onChange={setTab} role="tablist" aria-label="Uptime">
        {['Monitors', 'Status pages'].map((t, i) => (
          <button key={t} type="button" role="tab" data-gp-item aria-selected={i === tab} className={u.tab}>
            {t}
          </button>
        ))}
      </GlassTabBar>
      {tab === 0 ? <Monitors /> : <StatusPages isAdmin={user?.role === 'admin'} monitors={data?.monitors || []} />}
    </div>
  );
}

function Monitors() {
  const { user } = useApp();
  const isAdmin = user?.role === 'admin';
  const canWrite = user?.role !== 'viewer';
  const [site, setSite] = useState('');
  const { data, error, refresh } = usePoll(`/uptime${site ? `?site=${encodeURIComponent(site)}` : ''}`, 20_000);
  const { sites } = useSites();
  const siteName = (id) => sites?.find((x) => x.id === id)?.name;
  const pickedSite = site ? sites?.find((x) => x.id === site) : null;
  const noDefault = pickedSite && !(data?.monitors || []).some((m) => m.auto);
  const restore = async () => {
    try {
      await api.post(`/uptime/site-defaults/${site}`);
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    }
  };
  const [open, setOpen] = useState(null);
  const [form, setForm] = useState(null); // null | {} | monitor
  const [deleting, setDeleting] = useState(null); // monitor
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const list = data?.monitors || [];
  const down = list.filter((m) => m.enabled && m.state === 'down').length;
  const up = list.filter((m) => m.enabled && m.state === 'up').length;
  const warnC = data?.settings?.certWarnDays || 21;
  const warnD = data?.settings?.domainWarnDays || 30;

  return (
    <div className={u.shell}>
    <div className={u.wrap}>
      <div className={s.row}>
        <div>
          <strong className={down ? u.bad : ''}>{!data ? 'Loading…' : down ? `${down} DOWN` : list.length ? 'Everything is up' : 'Nothing monitored yet'}</strong>
          <div className={`${sec.muted} ${s.small}`}>
            {up} up · {down} down · {list.filter((m) => !m.enabled).length} paused — checked from the server itself (it can't see the whole server going down)
          </div>
        </div>
        <span className={s.spacer} />
        <SitePicker className={s.select} value={site} onChange={(v) => (setSite(v), setOpen(null))} self="Every site" />
        {isAdmin && noDefault && (
          <GlassButton variant="ghost" onClick={restore} title="Watch this site's health check URL / domain again by default">
            Default check back
          </GlassButton>
        )}
        <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
        {isAdmin && (
          <GlassButton variant="primary" onClick={() => setForm(site ? { siteId: site } : {})}>
            <Icon name="plus" /> Add monitor
          </GlassButton>
        )}
      </div>
      {(error || err) && !form && !deleting && <p className="error-text">{error || err}</p>}

      {list.length > 0 && (
        <div className={s.scrollX}>
          <table className={sec.table}>
            <thead>
              <tr>
                <th>Monitor</th>
                <th className={sec.num}>24 h</th>
                <th className={sec.num}>7 days</th>
                <th className={sec.num}>30 days</th>
                <th className={sec.num}>Avg</th>
                <th>Certificate</th>
                <th>Domain</th>
                <th>Last check</th>
              </tr>
            </thead>
            <tbody>
              {list.map((m) => (
                <tr key={m._id} className={`${s.clickRow} ${open === m._id ? s.selected : ''}`} onClick={() => setOpen(open === m._id ? null : m._id)}>
                  <td>
                    <div className={s.row} style={{ gap: 8, flexWrap: 'nowrap' }}>
                      <Dot state={m.enabled ? m.state : 'paused'} />
                      <div>
                        <strong>{m.name}</strong>
                        {m.auto && (
                          <span className={s.pill} title="Made from the site's health check URL / domain — follows its settings">
                            default
                          </span>
                        )}
                        <div className={`${sec.muted} ${sec.mono} ${s.small}`}>
                          {m.url}
                          {m.siteId && !site && siteName(m.siteId) ? ` · ${siteName(m.siteId)}` : ''}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className={`${sec.num} ${u.nowrap} ${pctClass(m.uptime.d1)}`}>{pct(m.uptime.d1)}</td>
                  <td className={`${sec.num} ${u.nowrap} ${pctClass(m.uptime.d7)}`}>{pct(m.uptime.d7)}</td>
                  <td className={`${sec.num} ${u.nowrap} ${pctClass(m.uptime.d30)}`}>{pct(m.uptime.d30)}</td>
                  <td className={`${sec.num} ${u.nowrap}`}>{m.uptime.avgMs == null ? '—' : `${m.uptime.avgMs} ms`}</td>
                  <td className={daysClass(m.cert?.daysLeft, warnC)}>{m.cert ? `${m.cert.daysLeft} d` : '—'}</td>
                  <td className={daysClass(m.domainExpiry?.daysLeft, warnD)}>{m.domainExpiry?.daysLeft != null ? `${m.domainExpiry.daysLeft} d` : '—'}</td>
                  <td className={sec.muted}>
                    {m.lastCheck ? (
                      <>
                        {m.lastCheck.ok ? `${m.lastCheck.status} · ${m.lastCheck.ms} ms` : m.lastCheck.error} · {ago(m.lastCheck.t)}
                      </>
                    ) : (
                      'waiting…'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && list.length === 0 && <p className={s.empty}>{isAdmin ? 'Add the sites and API you want watched.' : 'No monitors yet — an admin adds them here.'}</p>}

      {open && (
        <Detail
          key={open}
          id={open}
          canWrite={canWrite}
          isAdmin={isAdmin}
          settings={data?.settings}
          onEdit={(m) => setForm(m)}
          onDelete={(m) => setDeleting(m)}
          onChanged={refresh}
        />
      )}
    </div>

      {form && (
        <MonitorForm
          initial={form._id || form.siteId ? form : null}
          onCancel={() => setForm(null)}
          onDone={(m) => {
            setForm(null);
            setOpen(m._id);
            refresh();
          }}
        />
      )}
      {deleting && (
        <ConfirmPanel
          title={`Delete "${deleting.name}"?`}
          text="It stops being checked. Its history (checks 35 days, outages 1 year) stays until it expires."
          busy={busy}
          error={err}
          onCancel={() => (setDeleting(null), setErr(''))}
          actions={[
            {
              label: 'Delete',
              variant: 'danger',
              onClick: async () => {
                setBusy(true);
                setErr('');
                try {
                  await api.del(`/uptime/${deleting._id}`);
                  setDeleting(null);
                  setOpen(null);
                  refresh();
                } catch (e) {
                  if (!e.cancelled) setErr(e.message);
                } finally {
                  setBusy(false);
                }
              },
            },
          ]}
        />
      )}
    </div>
  );
}
