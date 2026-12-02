/**
 * =============================================================================
 * apps/jobs/Jobs.jsx — Scheduled jobs (cron, systemd timers, Behemoth's own)
 * =============================================================================
 * Server timers:  systemd timers (apt updates, certbot renewals, logrotate,
 *                 backups…) — next run, last run, last result; "Run now".
 * Cron jobs:      every line in /etc/crontab, /etc/cron.d and the users'
 *                 crontabs — schedule, user, command; "Run now" (the command
 *                 is taken from the crontab on the server, never from here).
 * Console jobs:   Behemoth's own timers (vuln scan, uptime checks, cost
 *                 checks, automations on a schedule…) with their last run —
 *                 shown for the full picture; manage them in their own app.
 * "Run now" asks for the server code; it then shows in Deploy center →
 * History with its log. Admins only.
 * Server: GET /api/ops/jobs, POST /api/ops/jobs/run (→ root ops helper).
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import { useApp } from '../../App.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import { ago, when } from '../soc/common.jsx';
import sec from '../soc/Security.module.css';
import s from '../soc/soc.module.css';
import d from '../deploy/Deploy.module.css';

/** "*\/5 * * * *" → "every 5 min" for the common shapes; else the raw text. */
function cronText(sch) {
  const named = { '@reboot': 'at boot', '@hourly': 'hourly', '@daily': 'daily', '@midnight': 'daily', '@weekly': 'weekly', '@monthly': 'monthly', '@yearly': 'yearly', '@annually': 'yearly' };
  if (named[sch]) return named[sch];
  const [m, h, dom, mon, dow] = sch.split(' ');
  if (/^\*\/\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `every ${m.slice(2)} min`;
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') return `daily ${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
  if (/^\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `hourly at :${m.padStart(2, '0')}`;
  return sch;
}

const resultPill = (r) => {
  if (!r) return <span className={s.pill}>—</span>;
  const ok = ['success', 'ok', 'done', 'running'].includes(r);
  const bad = ['failed', 'exit-code', 'timeout', 'signal', 'core-dump'].includes(r);
  return <span className={`${s.pill} ${ok ? s.pillOk : bad ? s.pillBad : ''}`}>{r}</span>;
};

export default function Jobs() {
  const { user } = useApp();
  if (user?.role !== 'admin') {
    return (
      <div className={d.shell}>
        <div className={d.wrap}>
          <p className={s.empty}>Scheduled jobs are for console admins only.</p>
        </div>
      </div>
    );
  }
  return <JobList />;
}

function JobList() {
  const { data, error, refresh } = usePoll('/ops/jobs', 60_000);
  const [running, setRunning] = useState(null); // the job the code dialog is for
  const [msg, setMsg] = useState('');

  return (
    <div className={d.shell}>
      <div className={d.wrap}>
        <div className={s.row}>
          <div>
            <strong>Scheduled jobs</strong>
            <div className={`${sec.muted} ${s.small}`}>Cron + systemd timers on the server, and Behemoth's own timers. “Run now” needs the server code.</div>
          </div>
          <span className={s.spacer} />
          <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
            <Icon name="refresh" />
          </GlassButton>
        </div>
        {error && <p className="error-text">{error}</p>}
        {data?.serverError && <p className={s.warnBox}>{data.serverError}</p>}
        {msg && <p className={`${s.pill} ${s.pillOk}`}>{msg}</p>}

        <section className={s.panel}>
          <h4 className={s.panelTitle}>Server timers (systemd)</h4>
          {!data ? (
            <p>Loading…</p>
          ) : !data.timers.length ? (
            <p className={s.empty}>{data.serverError ? 'Shown on a Linux server.' : 'No timers.'}</p>
          ) : (
            <div className={s.scrollX}>
              <table className={sec.table}>
                <thead>
                  <tr>
                    <th>Timer</th>
                    <th>Next</th>
                    <th>Last</th>
                    <th>Result</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.timers.map((t) => (
                    <tr key={t.id}>
                      <td>
                        <span className={sec.mono}>{t.timer}</span>
                        <div className={`${sec.muted} ${s.small}`}>{t.description}</div>
                      </td>
                      <td className={sec.muted} style={{ whiteSpace: 'nowrap' }}>
                        {t.next ? when(t.next) : '—'}
                      </td>
                      <td className={sec.muted} style={{ whiteSpace: 'nowrap' }}>
                        {t.last ? ago(t.last) : 'never'}
                      </td>
                      <td>
                        {t.running ? resultPill('running') : resultPill(t.result)}
                        {t.exitCode ? <span className={sec.muted}> exit {t.exitCode}</span> : null}
                      </td>
                      <td>
                        <GlassButton variant="ghost" disabled={t.running} onClick={() => setRunning({ id: t.id, label: t.service })}>
                          <Icon name="play" /> Run now
                        </GlassButton>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className={s.panel}>
          <h4 className={s.panelTitle}>Cron jobs</h4>
          {!data ? null : !data.cron.length ? (
            <p className={s.empty}>{data.serverError ? 'Shown on a Linux server.' : 'No cron jobs.'}</p>
          ) : (
            <div className={s.scrollX}>
              <table className={sec.table}>
                <thead>
                  <tr>
                    <th>When</th>
                    <th>As</th>
                    <th>Command</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.cron.map((c) => (
                    <tr key={c.id}>
                      <td style={{ whiteSpace: 'nowrap' }} title={c.schedule}>
                        {cronText(c.schedule)}
                      </td>
                      <td>{c.user}</td>
                      <td>
                        <div className={d.cmd}>{c.command}</div>
                        <div className={`${sec.muted} ${s.small}`}>{c.file}</div>
                      </td>
                      <td>
                        <GlassButton variant="ghost" onClick={() => setRunning({ id: c.id, label: c.command.slice(0, 120) })}>
                          <Icon name="play" /> Run now
                        </GlassButton>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className={`${sec.muted} ${s.small}`} style={{ margin: 0 }}>
            Cron doesn't record results by itself — a cron job's output goes to its own log (or mail). Run it now to see its output in Deploy center → History.
          </p>
        </section>

        <section className={s.panel}>
          <h4 className={s.panelTitle}>Console jobs</h4>
          <table className={sec.table}>
            <tbody>
              {(data?.consoleJobs || []).map((j) => (
                <tr key={j.id}>
                  <td>{j.name}</td>
                  <td className={sec.muted}>{j.every}</td>
                  <td className={sec.muted}>{j.last ? ago(j.last) : '—'}</td>
                  <td>{resultPill(j.result)}</td>
                  <td className={sec.muted}>{j.where}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>

      {running && (
        <ServerCodeDialog
          title="Run this job now?"
          text={running.label}
          confirmLabel="Run now"
          onCancel={() => setRunning(null)}
          onSubmit={(code) => api.post('/ops/jobs/run', { code, id: running.id, label: running.label })}
          onDone={() => {
            setRunning(null);
            setMsg('Started — its output is in Deploy center → History.');
            setTimeout(() => setMsg(''), 8000);
            refresh();
          }}
        />
      )}
    </div>
  );
}
