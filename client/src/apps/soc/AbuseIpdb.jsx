/**
 * =============================================================================
 * apps/soc/AbuseIpdb.jsx — AbuseIPDB reputation + "Report" (inside IpPanel)
 * =============================================================================
 *   <AbuseSection ip="203.0.113.7" />
 *
 * Shows the address's AbuseIPDB score (0-100 % "confidence of abuse"),
 * country, ISP, usage type, Tor, how many reports — from Behemoth's
 * cache when it's younger than ABUSEIPDB_CACHE_HOURS, otherwise a live
 * look-up (1 of the 1,000 free look-ups a day). "Refresh" forces a live one.
 *
 * "Report to AbuseIPDB" (not viewers, 2FA code asked) opens ReportDialog:
 * categories pre-ticked from the address's alerts (server maps our rules →
 * AbuseIPDB categories) and a comment. NO personal data in the comment —
 * the server strips e-mail addresses, but usernames etc. are up to us.
 *
 * Server: GET /api/soc/ip/:ip/abuse(?refresh=1), POST /api/soc/ip/:ip/abuse/report
 * (routes/soc.js → soc/abuseipdb.js). The API key never reaches the browser.
 * =============================================================================
 */

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import { useSoc, when, ago } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';

/** Score → severity colour class (same look as the SOC's severity badges). */
const scoreClass = (n) => (n >= 75 ? s.sev_critical : n >= 40 ? s.sev_high : n >= 10 ? s.sev_medium : s.sev_low);

export default function AbuseSection({ ip }) {
  const soc = useSoc();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [done, setDone] = useState(''); // "Reported — score now 87 %"

  // refresh = true → skip the cache (a live look-up)
  const load = useCallback(
    async (refresh = false) => {
      setBusy(true);
      setError('');
      try {
        setData(await api.get(`/soc/ip/${encodeURIComponent(ip)}/abuse${refresh ? '?refresh=1' : ''}`));
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    },
    [ip],
  );

  useEffect(() => {
    setData(null);
    setDone('');
    load(false);
  }, [load]);

  const c = data?.check;
  const left = data?.status?.limits?.check;

  return (
    <section className={s.panel}>
      <div className={s.row}>
        <h4 className={s.panelTitle} style={{ margin: 0 }}>
          AbuseIPDB reputation
        </h4>
        <span className={s.spacer} />
        {data?.status?.configured && !data.refused && (
          <GlassButton variant="ghost" onClick={() => load(true)} disabled={busy} title="Ask AbuseIPDB again (uses 1 look-up)">
            {busy ? 'Checking…' : 'Refresh'}
          </GlassButton>
        )}
        {soc.canWrite && data?.status?.configured && !data.refused && (
          <GlassButton variant="small" onClick={() => setReporting(true)}>
            Report to AbuseIPDB
          </GlassButton>
        )}
      </div>

      {error && <p className="error-text">{error}</p>}
      {!data && !error && <p className={s.empty}>Looking up…</p>}
      {data?.refused && <p className={s.empty}>{data.refused}</p>}
      {data?.error && <p className={s.warnBox}>{data.error}</p>}
      {done && <p className={`${s.pill} ${s.pillOk}`}>{done}</p>}

      {c && (
        <>
          <div className={s.row}>
            <span className={`${s.sev} ${scoreClass(c.score)}`} title="AbuseIPDB confidence of abuse">
              {c.score}% abusive
            </span>
            {c.isTor && <span className={`${s.pill} ${s.pillBad}`}>Tor exit</span>}
            {c.isWhitelisted && <span className={`${s.pill} ${s.pillOk}`}>whitelisted by AbuseIPDB</span>}
            <span className={`${styles.muted} ${s.small}`}>
              {data.cached ? `cached ${ago(data.checkedAt)}` : 'live'} · reports from the last {data.status.maxAgeDays} days
            </span>
          </div>
          <table className={styles.table}>
            <tbody>
              <tr>
                <td className={styles.muted}>Reports</td>
                <td>
                  {c.totalReports.toLocaleString()} from {c.distinctUsers.toLocaleString()} reporter(s){c.lastReportedAt ? ` · last ${when(c.lastReportedAt)}` : ''}
                </td>
              </tr>
              <tr>
                <td className={styles.muted}>Country</td>
                <td>{c.countryName || c.countryCode || '—'}</td>
              </tr>
              <tr>
                <td className={styles.muted}>ISP</td>
                <td>
                  {c.isp || '—'}
                  {c.domain ? ` (${c.domain})` : ''}
                </td>
              </tr>
              <tr>
                <td className={styles.muted}>Usage</td>
                <td>{c.usageType || '—'}</td>
              </tr>
              {c.hostnames?.length > 0 && (
                <tr>
                  <td className={styles.muted}>Hostnames</td>
                  <td className={styles.mono}>{c.hostnames.join(', ')}</td>
                </tr>
              )}
            </tbody>
          </table>
          <a className={s.link} href={`https://www.abuseipdb.com/check/${encodeURIComponent(data.ip)}`} target="_blank" rel="noopener noreferrer">
            Open on abuseipdb.com ↗
          </a>
        </>
      )}

      {data?.reports?.length > 0 && (
        <>
          <h4 className={s.panelTitle}>Our reports</h4>
          <table className={styles.table}>
            <tbody>
              {[...data.reports].reverse().map((r) => (
                <tr key={String(r.t)}>
                  <td className={styles.muted}>{when(r.t)}</td>
                  <td>{r.categories.map((n) => data.categories?.[n] || n).join(', ')}</td>
                  <td className={styles.muted}>{r.auto ? 'automation' : r.by}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {left && (
        <p className={`${styles.muted} ${s.small}`} style={{ margin: 0 }}>
          Look-ups left today: {left.remaining ?? '?'} / {left.limit ?? '?'}
          {data.status.limits.report ? ` · reports left: ${data.status.limits.report.remaining ?? '?'} / ${data.status.limits.report.limit ?? '?'}` : ''}
        </p>
      )}

      {reporting && (
        <ReportDialog
          ip={data.ip}
          categories={data.categories}
          suggested={data.suggested}
          onCancel={() => setReporting(false)}
          onDone={(r) => {
            setReporting(false);
            setDone(`Reported — AbuseIPDB score now ${r.score ?? '?'}%`);
            load(false);
          }}
        />
      )}
    </section>
  );
}

/** Pick categories + write a comment → POST …/abuse/report (2FA code asked). */
function ReportDialog({ ip, categories, suggested, onCancel, onDone }) {
  const [picked, setPicked] = useState(() => new Set(suggested || []));
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const toggle = (n) =>
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onDone(await api.post(`/soc/ip/${encodeURIComponent(ip)}/abuse/report`, { categories: [...picked], comment }));
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="report-title">
        <h3 id="report-title">
          Report <span className={s.mono}>{ip}</span> to AbuseIPDB
        </h3>
        <div className={s.label}>
          What did it do?
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 2 }}>
            {Object.entries(categories || {}).map(([n, name]) => (
              <label key={n} className={s.checkLabel}>
                <input type="checkbox" className={s.check} checked={picked.has(Number(n))} onChange={() => toggle(Number(n))} />
                {name}
              </label>
            ))}
          </div>
        </div>
        <label className={s.label}>
          Comment (public — log lines, ports; NO usernames or personal data)
          <textarea className={s.input} rows={4} maxLength={1024} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="e.g. 40 failed SSH logins in 5 minutes on port 22" />
        </label>
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="danger" type="submit" disabled={busy || picked.size === 0}>
            {busy ? 'Reporting…' : 'Report'}
          </GlassButton>
        </div>
        <p className={`muted ${s.small}`} style={{ margin: 0 }}>
          Reports are public on abuseipdb.com. You'll be asked for a 2FA code. One report per address every 15 minutes.
        </p>
      </form>
    </div>
  );
}
