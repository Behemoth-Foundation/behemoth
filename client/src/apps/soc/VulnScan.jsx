/**
 * =============================================================================
 * apps/soc/VulnScan.jsx — SOC → Vuln Scan
 * =============================================================================
 * Top:    open findings per severity (cards), last scan + what each part
 *         checked (or why it was skipped), "Scan now" (not viewers),
 *         when the next automatic scan runs (VULN_SCAN_EVERY_HOURS).
 * Middle: filters — status (open / accepted / fixed / all), minimum
 *         severity, part (npm, Ubuntu, ports, settings, Node.js, websites),
 *         search (package, CVE / GHSA id, title).
 * List:   one row per finding; click for details: the advisory text,
 *         aliases (CVE ids), where it is (lockfiles / Ubuntu packages), the
 *         fixed version + how to fix, links — and "Accept risk" (reason
 *         required, optional expiry; back to open when it expires) or
 *         "Undo accept".
 * "Copy for AI" copies the current list as short lines (ids + fixed versions).
 * While a scan runs the tab polls every 3 s and shows which part it is on.
 * Server: routes/soc.js /api/soc/vuln… → soc/vuln/
 * =============================================================================
 */

import { Fragment, useEffect, useState } from 'react';
import { GlassTextField } from 'glassparency';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import Icon from '../../components/Icon.jsx';
import { useSoc, Sev, ago, when } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';

const CATEGORY_NAMES = { npm: 'npm package', os: 'Ubuntu package', ports: 'Open port', config: 'Server setting', node: 'Node.js', web: 'Website' };
const SEV_ORDER = ['critical', 'high', 'medium', 'low'];
const TONE = { critical: 'bad', high: 'bad', medium: 'warn', low: 'ok' };

/**
 * "Copy for AI" text: one short line per finding in the CURRENT list (filters
 * apply) — severity, title, advisory ids (GHSA + CVE), fixed version, where.
 * No advisory write-ups (the list endpoint leaves `details` out anyway), so
 * it stays small enough to paste into a chat.
 *   [HIGH] vite@8.3.1: Vite: … | GHSA-xxxx, CVE-2026-1 | fixed in 8.3.3 | in: client (dev)
 */
function findingsForAi(findings) {
  const lines = findings.map((f) => {
    const ids = [f.vulnId, ...(f.aliases || [])].filter(Boolean);
    const parts = [`[${(f.severity || '?').toUpperCase()}] ${f.title}`];
    if (ids.length) parts.push([...new Set(ids)].join(', '));
    if (f.fixedIn?.length) parts.push(`fixed in ${f.fixedIn.join(' / ')}`);
    // Package findings: which projects / Ubuntu packages. Others: the suggested fix.
    if (f.where?.length) parts.push(`in: ${f.where.slice(0, 6).join(', ')}${f.where.length > 6 ? ', …' : ''}${f.dev ? ' (dev)' : ''}`);
    else if (f.fix) parts.push(`fix: ${f.fix}`);
    return parts.join(' | ');
  });
  return `Vulnerability scan findings (${findings.length}):\n${lines.join('\n')}\n`;
}

/** Severity count card (click = filter the list to that severity and up). */
function Count({ sev, n, onPick }) {
  return (
    <button type="button" className={`${styles.card} ${styles[`tone_${n ? TONE[sev] : 'off'}`]}`} onClick={() => onPick(sev)}>
      <span className={styles.cardIcon}>
        <Icon name={n ? 'warning' : 'shield'} />
      </span>
      <span className={styles.cardTitle}>{sev[0].toUpperCase() + sev.slice(1)}</span>
      <strong className={styles.cardValue}>{n}</strong>
      <span className={styles.cardDetail}>open finding{n === 1 ? '' : 's'}</span>
    </button>
  );
}

/** One finding's details + Accept risk / Undo. */
function FindingDetail({ id, onChanged }) {
  const soc = useSoc();
  const { data, error, refresh } = usePoll(`/soc/vuln/findings/${encodeURIComponent(id)}`, 120_000);
  const [accepting, setAccepting] = useState(false);
  const [reason, setReason] = useState('');
  const [days, setDays] = useState(90);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const change = async (body) => {
    setBusy(true);
    setErr('');
    try {
      await api.patch(`/soc/vuln/findings/${encodeURIComponent(id)}`, body);
      setAccepting(false);
      refresh();
      onChanged();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (error) return <p className="error-text">{error}</p>;
  if (!data) return <p className={styles.muted}>Loading…</p>;
  return (
    <div className={s.panel} style={{ background: 'var(--surface)' }}>
      <p className={styles.meta}>
        {CATEGORY_NAMES[data.category] || data.category}
        {data.vulnId && (
          <>
            {' '}
            · <span className={styles.mono}>{data.vulnId}</span>
          </>
        )}
        {data.aliases?.length > 0 && <> · {data.aliases.join(', ')}</>}
        {data.score != null && <> · CVSS {data.score}</>} · first seen {when(data.firstSeen)} · last seen {ago(data.lastSeen)}
      </p>
      {data.where?.length > 0 && (
        <p className={styles.meta}>
          {data.category === 'os' ? 'Installed as' : 'In'}: <span className={styles.mono}>{data.where.join(', ')}</span>
          {data.dev && ' (development tools only)'}
        </p>
      )}
      <p>
        <strong>Fix:</strong> {data.fix || '—'}
      </p>
      {data.details && <pre className={s.pre}>{data.details}</pre>}
      {data.references?.length > 0 && (
        <div className={s.row}>
          {data.references.map((r) => (
            <a key={r.url} className={`${s.link} ${s.small}`} href={r.url} target="_blank" rel="noopener noreferrer">
              {r.type || 'link'} ↗
            </a>
          ))}
        </div>
      )}
      {data.status === 'accepted' && data.accepted && (
        <p className={s.warnBox}>
          Risk accepted by {data.accepted.by} {ago(data.accepted.at)}: “{data.accepted.reason}”{data.accepted.until ? ` — until ${when(data.accepted.until)}` : ' — no end date'}
        </p>
      )}
      {err && <p className="error-text">{err}</p>}
      {soc.canWrite && data.status !== 'fixed' && (
        <div className={s.row}>
          {data.status === 'accepted' ? (
            <GlassButton variant="small" disabled={busy} onClick={() => change({ status: 'open' })}>
              Undo accept
            </GlassButton>
          ) : accepting ? (
            <form className={s.row} onSubmit={(e) => (e.preventDefault(), change({ status: 'accepted', reason, days }))}>
              <input className={s.input} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is this OK? (e.g. dev tool, never on the server)" aria-label="Reason" maxLength={300} autoFocus style={{ minWidth: 260 }} />
              <GlassSelect className={s.select} value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="For how long">
                <option value={30}>30 days</option>
                <option value={90}>90 days</option>
                <option value={180}>180 days</option>
                <option value={365}>1 year</option>
                <option value={0}>No end date</option>
              </GlassSelect>
              <GlassButton variant="small" type="submit" disabled={busy || !reason.trim()}>
                Accept risk
              </GlassButton>
              <GlassButton variant="ghost" onClick={() => setAccepting(false)}>
                Cancel
              </GlassButton>
            </form>
          ) : (
            <GlassButton variant="small" onClick={() => setAccepting(true)}>
              Accept risk…
            </GlassButton>
          )}
        </div>
      )}
    </div>
  );
}

export default function VulnScan() {
  const soc = useSoc();
  const [status, setStatus] = useState('open');
  const [severity, setSeverity] = useState('');
  const [category, setCategory] = useState('');
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [open, setOpen] = useState(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');

  // Search is done by the server (it can be thousands of Ubuntu findings).
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);

  const ov = usePoll('/soc/vuln', 30_000);
  const running = ov.data?.running;
  const qs = new URLSearchParams({ status, ...(severity ? { severity } : {}), ...(category ? { category } : {}), ...(debouncedQ ? { q: debouncedQ } : {}) }).toString();
  const list = usePoll(`/soc/vuln/findings?${qs}`, 60_000);

  // While a scan runs: check every 3 s; when it ends, reload the list.
  useEffect(() => {
    if (!running) return undefined;
    const t = setInterval(() => ov.refresh(), 3000);
    return () => {
      clearInterval(t);
      list.refresh();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Boolean(running)]);

  const scanNow = async () => {
    setStarting(true);
    setError('');
    try {
      await api.post('/soc/vuln/scan');
      ov.refresh();
    } catch (e) {
      if (!e.cancelled) setError(e.message);
    } finally {
      setStarting(false);
    }
  };

  const last = ov.data?.last;
  const counts = ov.data?.counts || {};
  const findings = list.data?.findings || [];

  // "Copy for AI" — copies what the list shows right now; the label flips to
  // "Copied" for 2 s (or the error shows if the browser refused the clipboard).
  const [copied, setCopied] = useState(false);
  const copyForAi = async () => {
    try {
      await navigator.clipboard.writeText(findingsForAi(findings));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Could not copy — the browser blocked clipboard access.');
    }
  };

  return (
    <>
      <div className={s.row}>
        <div>
          <strong>Vulnerability scan</strong>
          <div className={`${styles.muted} ${s.small}`}>
            {running
              ? `Scanning: ${running.part || 'starting'}… (started ${ago(running.startedAt)})`
              : last
                ? `Last scan ${ago(last.startedAt)} (${last.trigger === 'manual' ? `by ${last.by}` : last.trigger}) · ${last.status}`
                : 'Never scanned yet.'}
            {!running && ov.data && (ov.data.everyHours ? ` · automatic every ${ov.data.everyHours} h${ov.data.nextAt ? `, next ≈ ${when(ov.data.nextAt)}` : ''}` : ' · automatic scans off (VULN_SCAN_EVERY_HOURS=0)')}
          </div>
        </div>
        <span className={s.spacer} />
        {soc.canWrite && (
          <GlassButton variant="primary" onClick={scanNow} disabled={starting || Boolean(running)}>
            <Icon name="shield" /> {running ? 'Scanning…' : 'Scan now'}
          </GlassButton>
        )}
      </div>
      {(error || ov.error) && <p className="error-text">{error || ov.error}</p>}

      <div className={styles.cards}>
        {SEV_ORDER.map((sev) => (
          <Count key={sev} sev={sev} n={counts[sev] || 0} onPick={(v) => (setStatus('open'), setSeverity(v))} />
        ))}
      </div>

      {last?.parts && (
        <section className={s.panel}>
          <h4 className={s.panelTitle}>What the last scan checked{ov.data.accepted ? ` · ${ov.data.accepted} accepted risk(s)` : ''}</h4>
          <table className={styles.table}>
            <tbody>
              {Object.entries(last.parts).map(([id, p]) => (
                <tr key={id} className={s.clickRow} onClick={() => setCategory(id)}>
                  <td>
                    <span className={`${s.pill} ${p.ok ? s.pillOk : p.unavailable ? '' : s.pillBad}`}>{p.ok ? 'checked' : p.unavailable ? 'skipped' : 'failed'}</span>
                  </td>
                  <td>{p.label}</td>
                  <td className={styles.muted}>{p.note}</td>
                  <td className={styles.num}>{p.ok ? `${ov.data.byCategory?.[id] || 0} open` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <div className={s.row}>
        <GlassSelect className={s.select} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="open">Open</option>
          <option value="accepted">Accepted</option>
          <option value="fixed">Fixed</option>
          <option value="all">All</option>
        </GlassSelect>
        <GlassSelect className={s.select} value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Minimum severity">
          <option value="">Any severity</option>
          <option value="low">Low and up</option>
          <option value="medium">Medium and up</option>
          <option value="high">High and up</option>
          <option value="critical">Critical only</option>
        </GlassSelect>
        <GlassSelect className={s.select} value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Part">
          <option value="">Everything</option>
          {Object.entries(CATEGORY_NAMES).map(([id, name]) => (
            <option key={id} value={id}>
              {name}s
            </option>
          ))}
        </GlassSelect>
        <GlassTextField className={`glass-field ${s.field}`} icon={<Icon name="search" />} clearable type="search" placeholder="Package, CVE, GHSA…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search findings" />
        <span className={s.spacer} />
        <GlassButton variant="small" onClick={copyForAi} disabled={findings.length === 0} title="Copy the findings in this list (ids + fixed versions, no write-ups) to paste into an AI chat">
          <Icon name="copy" /> {copied ? 'Copied' : 'Copy for AI'}
        </GlassButton>
        <GlassButton variant="icon" onClick={() => (ov.refresh(), list.refresh())} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
      </div>
      {list.error && <p className="error-text">{list.error}</p>}

      {!list.data ? (
        <p>Loading…</p>
      ) : findings.length === 0 ? (
        <p className={s.empty}>{status === 'open' && !severity && !category && !debouncedQ ? (last ? 'Nothing open. The last scan found no problems that are still open.' : 'Run a scan to see results.') : 'No findings match.'}</p>
      ) : (
        // minHeight: the tab body is a fixed-height grid, and a scroll box in a
        // grid row may shrink to 0 px when the cards + parts panel above it
        // already fill the window — this keeps the list at its full height
        // (the tab body scrolls instead).
        <div className={s.scrollX} style={{ minHeight: 'min-content' }}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Severity</th>
                <th>Finding</th>
                <th>Part</th>
                <th>Fixed in</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {findings.map((f) => (
                <Fragment key={f._id}>
                  <tr className={`${s.clickRow} ${open === f._id ? s.selected : ''}`} onClick={() => setOpen(open === f._id ? null : f._id)}>
                    <td>
                      <Sev s={f.severity} />
                    </td>
                    <td>
                      <strong>{f.title}</strong>
                      {f.vulnId && <div className={`${styles.muted} ${styles.mono}`}>{[f.vulnId, ...(f.aliases || []).slice(0, 2)].join(' · ')}</div>}
                    </td>
                    <td className={styles.muted}>
                      {CATEGORY_NAMES[f.category] || f.category}
                      {f.dev ? ' (dev)' : ''}
                    </td>
                    <td className={styles.mono}>{f.fixedIn?.length ? f.fixedIn.join(', ') : '—'}</td>
                    <td>
                      <span className={`${s.pill} ${f.status === 'open' ? s.pillBad : f.status === 'fixed' ? s.pillOk : ''}`}>{f.status}</span>
                    </td>
                  </tr>
                  {open === f._id && (
                    <tr>
                      <td colSpan={5}>
                        <FindingDetail id={f._id} onChanged={() => (list.refresh(), ov.refresh())} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
          {findings.length >= 500 && <p className={`${styles.muted} ${s.small}`}>Showing the first 500 — narrow it down with the filters.</p>}
        </div>
      )}
    </>
  );
}
