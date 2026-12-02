/**
 * =============================================================================
 * apps/changes/Changes.jsx — The Changes app (change log + maintenance)
 * =============================================================================
 * Change log:  one timeline, newest first — app changes (users,
 *              passwords, 2FA, settings… from apps' security logs), Behemoth
 *              changes (.env, files, blocks, rules, automations,
 *              playbooks…), deploys (git + deploy-config runs), and
 *              maintenance windows. Filter by site (or everything), where,
 *              how far back, search. One site = only what concerns it, with
 *              the git history of its own folder (on this server).
 * Maintenance: what's running now (banner), what's planned, what happened.
 *              Admins schedule a window (type, title, start, end, the sites
 *              to tell, what it affects, the notice, mute outage alerts) and
 *              can change it, cancel it, or end it early. Types: Maintenance
 *              · Scheduled update · Shutoff · Critical security emergency.
 *              Each picked site's app gets signed notices (webhooks); the
 *              list shows how that went per site (sent / retrying / failed).
 *              Only sites whose webhook is connected (Sites app →
 *              Maintenance → Test) can be picked — with none, the tab is
 *              hidden (unless a window is still planned or running).
 * Server: GET /api/changes, GET/POST/PUT /api/changes/maintenance(/:id),
 *         POST /api/changes/maintenance/:id/stop (routes/changes.js)
 * =============================================================================
 */

import { useState } from 'react';
import { GlassTabBar, GlassTextField } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import { useApp } from '../../App.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import SitePicker from '../../components/SitePicker.jsx';
import { Sev, when, whenSec } from '../soc/common.jsx';
import sec from '../soc/Security.module.css';
import s from '../soc/soc.module.css';
import ch from './Changes.module.css';

const SOURCE = { app: 'Apps', console: 'Behemoth', deploy: 'Deploy', maintenance: 'Maintenance' };
const PHASE = { scheduled: 'planned', active: 'NOW', done: 'done', cancelled: 'cancelled' };
/** Window types (server maintenance/index.js KINDS). */
const KIND = { maintenance: 'Maintenance', update: 'Scheduled update', shutoff: 'Shutoff', security: 'Critical security emergency' };
/** How telling one site went (server maintenance/webhooks.js outbox). */
const DELIVERY = { delivered: 'told', pending: 'sending…', failed: 'NOT told' };

/** <input type="datetime-local"> value ↔ Date (local time). */
const toLocal = (d) => {
  const x = new Date(d);
  x.setMinutes(x.getMinutes() - x.getTimezoneOffset());
  return x.toISOString().slice(0, 16);
};

function ChangeLog() {
  const [days, setDays] = useState(14);
  const [source, setSource] = useState('');
  const [q, setQ] = useState('');
  const [site, setSite] = useState('');
  const qs = new URLSearchParams({ days: String(days), ...(source ? { source } : {}), ...(site ? { site } : {}) }).toString();
  const { data, error, refresh } = usePoll(`/changes?${qs}`, 60_000);
  const needle = q.trim().toLowerCase();
  const rows = (data?.rows || []).filter((r) => !needle || `${r.who} ${r.text} ${r.kind} ${r.target || ''}`.toLowerCase().includes(needle));
  return (
    <>
      <div className={s.row}>
        <SitePicker className={s.select} value={site} onChange={setSite} self="Every site + Behemoth" />
        <GlassSelect className={s.select} value={source} onChange={(e) => setSource(e.target.value)} aria-label="Where">
          <option value="">Everything</option>
          {Object.entries(SOURCE).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </GlassSelect>
        <GlassSelect className={s.select} value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="How far back">
          <option value={1}>Last 24 hours</option>
          <option value={7}>Last 7 days</option>
          <option value={14}>Last 14 days</option>
          <option value={30}>Last 30 days</option>
        </GlassSelect>
        <GlassTextField className={`glass-field ${s.field}`} icon={<Icon name="search" />} clearable type="search" placeholder="Who, what…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search changes" />
        <span className={s.spacer} />
        <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
      </div>
      {error && <p className="error-text">{error}</p>}
      {data && (
        <p className={`${sec.muted} ${s.small}`}>
          App and Behemoth changes are kept {data.retentionDays} days (SOC_EVENT_RETENTION_DAYS).
          {data.site && (data.site.gitHistory ? ` Deploys: ${data.site.name}'s deploy runs, and its folder's git history when it is a git checkout.` : ` Deploys: ${data.site.name}'s deploy runs (it is on another server — its git history isn't shared).`)}
        </p>
      )}
      {!data ? (
        <p>Loading…</p>
      ) : rows.length === 0 ? (
        <p className={s.empty}>No changes in this range.</p>
      ) : (
        <div className={s.scrollX}>
          <table className={sec.table}>
            <thead>
              <tr>
                <th>When</th>
                <th>Where</th>
                <th>Who</th>
                <th>What</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.t}-${i}`}>
                  <td className={sec.muted} style={{ whiteSpace: 'nowrap' }}>
                    {whenSec(r.t)}
                  </td>
                  <td>
                    <span className={`${s.pill} ${ch[`src_${r.source}`] || ''}`}>{SOURCE[r.source] || r.source}</span>
                  </td>
                  <td>{r.who}</td>
                  <td>
                    {r.severity && ['high', 'critical'].includes(r.severity) && <Sev s={r.severity} />} {r.text}
                    {r.outcome === 'failure' && <span className={`${s.pill} ${s.pillBad}`}> failed</span>}
                    <div className={`${sec.muted} ${sec.mono} ${s.small}`}>{r.kind}{r.target ? ` · ${r.target}` : ''}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function WindowForm({ initial, connected, onDone, onCancel }) {
  const soon = new Date(Math.ceil(Date.now() / 3600_000) * 3600_000 + 3600_000);
  const [f, setF] = useState(() => ({
    kind: initial?.kind || 'maintenance',
    title: initial?.title || '',
    start: toLocal(initial?.start || soon),
    end: toLocal(initial?.end || new Date(soon.getTime() + 3600_000)),
    affects: (initial?.affects || ['Website']).join(', '),
    notice: initial?.notice || '',
    muteAlerts: initial ? initial.muteAlerts !== false : true,
    // New window: every connected site ticked (untick the ones it doesn't touch).
    sites: initial?.sites || connected.map((c) => c.id),
  }));
  // Sites already on the window stay listed even if their webhook broke since.
  const siteOptions = [...connected, ...(initial?.sites || []).filter((id) => !connected.some((c) => c.id === id)).map((id) => ({ id, name: initial.deliveries?.find((d) => d.siteId === id)?.site || 'a site (not connected now)', broken: true }))];
  const toggleSite = (id) => setF((x) => ({ ...x, sites: x.sites.includes(id) ? x.sites.filter((y) => y !== id) : [...x.sites, id] }));
  // A security emergency is usually happening NOW: picking it on a new window
  // moves the start to now (the end stays — set how long it should show).
  const setKind = (e) => {
    const kind = e.target.value;
    setF((x) => ({ ...x, kind, ...(kind === 'security' && !initial?._id ? { start: toLocal(new Date()) } : {}) }));
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    const body = { ...f, start: new Date(f.start).toISOString(), end: new Date(f.end).toISOString() };
    try {
      onDone(initial?._id ? await api.put(`/changes/maintenance/${initial._id}`, body) : await api.post('/changes/maintenance', body));
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="mw-title">
        <h3 id="mw-title">{initial?._id ? 'Change the notice' : 'New maintenance / notice'}</h3>
        <label className={s.label}>
          Type
          <select className={s.input} value={f.kind} onChange={setKind}>
            {Object.entries(KIND).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className={s.label}>
          What
          <input className={s.input} value={f.title} maxLength={120} onChange={set('title')} placeholder="e.g. Ubuntu updates + reboot" autoFocus />
        </label>
        <div className={s.row}>
          <label className={s.label}>
            Start
            <input className={s.input} type="datetime-local" value={f.start} onChange={set('start')} />
          </label>
          <label className={s.label}>
            End
            <input className={s.input} type="datetime-local" value={f.end} onChange={set('end')} />
          </label>
        </div>
        <fieldset className={s.label} style={{ border: 0, padding: 0, margin: 0 }}>
          <legend>Tell these sites (their apps get the notice)</legend>
          {siteOptions.map((c) => (
            <label key={c.id} className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={f.sites.includes(c.id)} onChange={() => toggleSite(c.id)} />
              {c.name}
              {c.domain ? ` — ${c.domain}` : ''}
              {c.broken ? ' (webhook not connected now)' : ''}
            </label>
          ))}
        </fieldset>
        <label className={s.label}>
          Affects (comma list)
          <input className={s.input} value={f.affects} onChange={set('affects')} placeholder="Website, API" />
        </label>
        <label className={s.label}>
          Notice
          <textarea className={s.input} rows={3} maxLength={500} value={f.notice} onChange={set('notice')} placeholder="The website will be unavailable for about 15 minutes while we install updates." />
        </label>
        <label className={s.checkLabel}>
          <input type="checkbox" className={s.check} checked={f.muteAlerts} onChange={set('muteAlerts')} />
          Mute outage alerts while it runs (site down, 5xx errors — attacks still alert)
        </label>
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy || !f.title.trim() || f.sites.length === 0}>
            {busy ? 'Saving…' : 'Save'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

function Maintenance({ data, error, isAdmin, onForm, onStop }) {
  const list = data?.windows || [];
  const now = data?.active || [];
  return (
    <>
      {now.length > 0 && (
        <div className={ch.banner}>
          <strong>Maintenance now: {now.map((w) => w.title).join(', ')}</strong>
          <span>
            until {when(now[0].end)}
            {now[0].muteAlerts ? ` · outage alerts muted (${(data.muted || []).join(', ')})` : ''}
          </span>
        </div>
      )}
      <div className={s.row}>
        <span className={`${sec.muted} ${s.small}`}>Maintenance, scheduled updates, shutoffs and security emergencies. Outage alerts can be muted while a window runs; its start and end are automation triggers.</span>
        <span className={s.spacer} />
        {isAdmin && data?.connected?.length > 0 && (
          <GlassButton variant="primary" onClick={() => onForm({})}>
            <Icon name="plus" /> Schedule maintenance
          </GlassButton>
        )}
      </div>
      {error && <p className="error-text">{error}</p>}
      {!data ? (
        <p>Loading…</p>
      ) : list.length === 0 ? (
        <p className={s.empty}>No maintenance scheduled.</p>
      ) : (
        <div className={s.scrollX}>
          <table className={sec.table}>
            <thead>
              <tr>
                <th>When</th>
                <th>What</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((w) => (
                <tr key={w._id}>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {when(w.start)} → {when(w.end)}
                  </td>
                  <td>
                    <span className={`${s.pill} ${w.kind === 'security' ? s.pillBad : ''}`}>{KIND[w.kind] || KIND.maintenance}</span> <strong>{w.title}</strong>
                    <div className={`${sec.muted} ${s.small}`}>
                      {[w.affects?.join(', '), w.muteAlerts && 'alerts muted', `by ${w.createdBy}`].filter(Boolean).join(' · ')}
                    </div>
                    {w.notice && <div className={s.small}>“{w.notice}”</div>}
                    {w.deliveries?.length > 0 && (
                      <div className={s.small}>
                        {w.deliveries.map((d) => (
                          <span key={d.siteId} className={`${s.pill} ${d.status === 'delivered' ? s.pillOk : d.status === 'failed' ? s.pillBad : ''}`} title={d.lastError ? `${d.type}: ${d.lastError} (${d.attempts} tries)` : `${d.type}${d.attempts ? ` — ${d.attempts} try` : ''}`}>
                            {d.site}: {DELIVERY[d.status] || d.status} ({d.type.split('.')[1]})
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`${s.pill} ${w.phase === 'active' ? s.pillBad : w.phase === 'done' ? s.pillOk : ''}`}>{PHASE[w.phase] || w.phase}</span>
                  </td>
                  <td>
                    {isAdmin && (w.phase === 'scheduled' || w.phase === 'active') && (
                      <div className={s.row} style={{ flexWrap: 'nowrap' }}>
                        <GlassButton variant="ghost" onClick={() => onForm(w)} aria-label="Change" title="Change">
                          <Icon name="edit" />
                        </GlassButton>
                        <GlassButton variant="ghost" onClick={() => onStop(w)}>
                          {w.phase === 'active' ? 'End now' : 'Cancel'}
                        </GlassButton>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export default function Changes() {
  const { user } = useApp();
  const isAdmin = user?.role === 'admin';
  const [tab, setTab] = useState(0);
  const [form, setForm] = useState(null);
  const [stopping, setStopping] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // Polled here (not in the tab) so the tab can be hidden when no site is connected.
  const mt = usePoll('/changes/maintenance', 30_000);
  const showMaintenance = Boolean(mt.data?.available);
  const tabs = showMaintenance ? ['Change log', 'Maintenance'] : ['Change log'];
  const current = showMaintenance ? tab : 0;

  return (
    <div className={ch.shell}>
      <div className={ch.wrap}>
        <div className={s.row}>
          <GlassTabBar glassProps={TAB_BAR_GLASS} className={ch.tabs} value={current} onChange={setTab} role="tablist" aria-label="Changes">
            {tabs.map((t, i) => (
              <button key={t} type="button" role="tab" data-gp-item aria-selected={i === current} className={ch.tab}>
                {t}
              </button>
            ))}
          </GlassTabBar>
          {!showMaintenance && mt.data && (
            <span className={`${sec.muted} ${s.small}`}>Maintenance notices: connect a site&apos;s webhook first (Sites app → Maintenance → Test).</span>
          )}
        </div>
        {current === 0 ? <ChangeLog /> : <Maintenance data={mt.data} error={mt.error} isAdmin={isAdmin} onForm={setForm} onStop={setStopping} />}
      </div>

      {form && (
        <WindowForm
          initial={form._id ? form : null}
          connected={mt.data?.connected || []}
          onCancel={() => setForm(null)}
          onDone={() => {
            setForm(null);
            mt.refresh();
          }}
        />
      )}
      {stopping && (
        <ConfirmPanel
          title={stopping.phase === 'active' ? `End "${stopping.title}" now?` : `Cancel "${stopping.title}"?`}
          text={stopping.phase === 'active' ? 'Outage alerts stop being muted straight away.' : 'It will not start.'}
          busy={busy}
          error={err}
          onCancel={() => (setStopping(null), setErr(''))}
          actions={[
            {
              label: stopping.phase === 'active' ? 'End now' : 'Cancel it',
              variant: 'danger',
              onClick: async () => {
                setBusy(true);
                setErr('');
                try {
                  await api.post(`/changes/maintenance/${stopping._id}/stop`);
                  setStopping(null);
                  mt.refresh();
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
