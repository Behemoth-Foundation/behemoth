/**
 * =============================================================================
 * apps/soc/Posture.jsx — Security → Posture (GET /api/security, read-only)
 * =============================================================================
 * The security centre from before the SOC, unchanged (now one tab of the
 * Security window — apps/soc/Security.jsx). Its own tabs (a GlassTabBar):
 *   Summary          the important things at a glance: console protection
 *                    (Cloudflare Access token check, 2FA, who may sign in),
 *                    firewall on/off, security updates, reboot needed, failed
 *                    SSH attempts, blocked IPs — each with a status colour
 *   Firewall         UFW rules (to, action, from, comment)
 *   Updates          pending packages, security ones first
 *   SSH              failed sign-in attempts by IP (24 h) + successful sign-ins
 *   Blocked IPs      the app block list (changed in the Blocks tab)
 *   Behemoth activity Behemoth's audit log: sign-ins, refusals, every change
 * Refreshes every minute (background) and on the Refresh button.
 * =============================================================================
 */

import { useMemo, useState } from 'react';
import { GlassTabBar, GlassTextField } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import usePoll from '../../lib/usePoll.js';
import { since } from '../../lib/format.js';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import styles from './Security.module.css';

const TABS = ['Summary', 'Firewall', 'Updates', 'SSH', 'Blocked IPs', 'Console activity'];
const when = (t) => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');

function Unavailable({ part }) {
  return <p className={styles.unavailable}>{part?.reason || 'Not available.'}</p>;
}

/** One summary card: status colour, title, the main fact, a detail line. */
function Card({ tone, icon, title, value, detail, onOpen }) {
  return (
    <button type="button" className={`${styles.card} ${styles[`tone_${tone}`]}`} onClick={onOpen}>
      <span className={styles.cardIcon}>
        <Icon name={icon} size={18} />
      </span>
      <span className={styles.cardTitle}>{title}</span>
      <strong className={styles.cardValue}>{value}</strong>
      {detail && <span className={styles.cardDetail}>{detail}</span>}
    </button>
  );
}

export default function Posture() {
  const { data, error, refresh } = usePoll('/security', 60_000);
  const audit = usePoll('/security/audit?limit=500', 60_000);
  const [tab, setTab] = useState(0);
  const [auditFilter, setAuditFilter] = useState('');

  const events = useMemo(() => {
    const q = auditFilter.trim().toLowerCase();
    const list = audit.data?.events || [];
    return q ? list.filter((e) => JSON.stringify(e).toLowerCase().includes(q)) : list;
  }, [audit.data, auditFilter]);

  if (error && !data) return <p className={`error-text ${styles.pad}`}>{error}</p>;
  if (!data) return <p className={styles.pad}>Checking…</p>;

  const { protection: pr, firewall: fw, updates: up, ssh, blocked } = data;
  const cf = pr.cloudflareAccess;

  return (
    <div className={styles.wrap}>
      <div className={styles.toolbar}>
        <GlassTabBar glassProps={TAB_BAR_GLASS} className={styles.tabs} value={tab} onChange={setTab} role="tablist" aria-label="Security sections">
          {TABS.map((t, i) => (
            <button key={t} type="button" role="tab" data-gp-item aria-selected={i === tab} className={styles.tab}>
              {t}
            </button>
          ))}
        </GlassTabBar>
        <GlassButton variant="icon" onClick={() => (refresh(), audit.refresh())} aria-label="Refresh" title={`Refresh (checked ${new Date(data.now).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})`}>
          <Icon name="refresh" />
        </GlassButton>
      </div>

      <div className={styles.body}>
        {tab === 0 && (
          <>
            <div className={styles.cards}>
              <Card
                tone={cf.enabled ? (cf.lastError && Date.now() - cf.lastError.at < 3600_000 ? 'warn' : 'ok') : pr.production ? 'bad' : 'off'}
                icon="lock"
                title="Cloudflare Access check"
                value={cf.enabled ? 'On' : 'Off'}
                detail={cf.enabled ? (cf.lastError ? `Last refused: ${cf.lastError.message} (${since(cf.lastError.at)} ago)` : `Team ${cf.teamDomain}`) : 'Tokens are not verified (set BEHEMOTH_CF_ACCESS_TEAM_DOMAIN + _AUD)'}
              />
              <Card
                tone={pr.devSkipSecurityPrompts ? 'bad' : 'ok'}
                icon="key"
                title="Behemoth sign-in"
                value={pr.devSkipSecurityPrompts ? '2FA OFF (dev mode)' : '2FA required'}
                detail={`${pr.accounts ?? '?'} active account${pr.accounts === 1 ? '' : 's'} · idle sign-out ${pr.idleMinutes} min`}
              />
              <Card
                tone={!fw.available ? 'off' : fw.status === 'active' ? 'ok' : 'bad'}
                icon="shield"
                title="Firewall (UFW)"
                value={!fw.available ? 'Unknown' : fw.status === 'active' ? 'Active' : fw.status}
                detail={fw.available ? `${fw.rules.length} rules · ${fw.defaults}` : fw.reason}
                onOpen={() => setTab(1)}
              />
              <Card
                tone={!up.available ? 'off' : up.security > 0 ? 'bad' : up.packages.length ? 'warn' : 'ok'}
                icon="download"
                title="Updates"
                value={!up.available ? 'Unknown' : up.packages.length === 0 ? 'Up to date' : `${up.packages.length} pending`}
                detail={up.available ? `${up.security} security update${up.security === 1 ? '' : 's'}${up.reboot?.required ? ' · REBOOT NEEDED' : ''}` : up.reason}
                onOpen={() => setTab(2)}
              />
              <Card
                tone={!ssh.available ? 'off' : ssh.totalFailed > 50 ? 'warn' : 'ok'}
                icon="warning"
                title="Failed SSH sign-ins (24 h)"
                value={!ssh.available ? 'Unknown' : String(ssh.totalFailed)}
                detail={ssh.available ? `from ${ssh.failedIps} address${ssh.failedIps === 1 ? '' : 'es'} · ${ssh.accepted.length} successful sign-in${ssh.accepted.length === 1 ? '' : 's'}` : ssh.reason}
                onOpen={() => setTab(3)}
              />
              <Card
                tone={!blocked.available ? 'off' : 'ok'}
                icon="ban"
                title="App block list"
                value={!blocked.available ? 'Unknown' : String(blocked.items.length)}
                detail={blocked.available ? `${blocked.items.filter((b) => b.by.startsWith('auto')).length} blocked automatically` : blocked.reason}
                onOpen={() => setTab(4)}
              />
            </div>
            {up.available && up.reboot?.required && (
              <p className={styles.banner}>
                <Icon name="warning" size={14} /> The server needs a reboot to finish installing updates{up.reboot.packages.length ? ` (${up.reboot.packages.slice(0, 6).join(', ')})` : ''}.
              </p>
            )}
          </>
        )}

        {tab === 1 &&
          (fw.available ? (
            <>
              <p className={styles.meta}>
                Status <strong className={fw.status === 'active' ? styles.okText : styles.badText}>{fw.status}</strong> · {fw.defaults}
              </p>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>To</th>
                    <th>Action</th>
                    <th>From</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {fw.rules.map((r, i) => (
                    <tr key={i}>
                      <td className={styles.mono}>{r.to}</td>
                      <td className={/DENY|REJECT/.test(r.action) ? styles.badText : styles.okText}>{r.action}</td>
                      <td className={styles.mono}>{r.from}</td>
                      <td className={styles.muted}>{r.comment}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className={styles.note}>Firewall rules are managed by deploy.sh (and its .env ports). Behemoth only adds and removes its own “Behemoth SOC block” rules (Blocks tab).</p>
            </>
          ) : (
            <Unavailable part={fw} />
          ))}

        {tab === 2 &&
          (up.available ? (
            <>
              <p className={styles.meta}>
                {up.packages.length} pending · {up.security} security
                {up.listsUpdatedAt && ` · package lists refreshed ${since(up.listsUpdatedAt)} ago`}
              </p>
              {up.reboot?.required && (
                <p className={styles.banner}>
                  <Icon name="warning" size={14} /> Reboot needed{up.reboot.packages.length ? `: ${up.reboot.packages.join(', ')}` : ''}.
                </p>
              )}
              {up.packages.length === 0 ? (
                <p className={styles.unavailable}>Everything is up to date.</p>
              ) : (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Package</th>
                      <th>Installed</th>
                      <th>New</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {[...up.packages]
                      .sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name))
                      .map((p) => (
                        <tr key={p.name}>
                          <td className={styles.mono}>{p.name}</td>
                          <td className={`${styles.mono} ${styles.muted}`}>{p.from}</td>
                          <td className={styles.mono}>{p.to}</td>
                          <td>{p.security && <span className={styles.badgeBad}>security</span>}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              )}
              <p className={styles.note}>Install them over SSH: sudo apt update && sudo apt upgrade (Ubuntu also installs security updates by itself overnight with unattended-upgrades).</p>
            </>
          ) : (
            <Unavailable part={up} />
          ))}

        {tab === 3 &&
          (ssh.available ? (
            <>
              <h3 className={styles.h3}>Failed attempts, last 24 hours ({ssh.totalFailed})</h3>
              {ssh.failed.length === 0 ? (
                <p className={styles.unavailable}>No failed SSH sign-ins.</p>
              ) : (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>From</th>
                      <th className={styles.num}>Attempts</th>
                      <th>User names tried</th>
                      <th>Last try</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ssh.failed.map((f) => (
                      <tr key={f.ip}>
                        <td className={styles.mono}>{f.ip}</td>
                        <td className={`${styles.num} ${f.attempts >= 20 ? styles.badText : ''}`}>{f.attempts}</td>
                        <td className={styles.muted}>
                          {f.users.join(', ')}
                          {f.usersTried > f.users.length && ` +${f.usersTried - f.users.length} more`}
                        </td>
                        <td className={styles.muted}>{when(f.last)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <h3 className={styles.h3}>Successful sign-ins</h3>
              {ssh.accepted.length === 0 ? (
                <p className={styles.unavailable}>None in the last 24 hours.</p>
              ) : (
                <table className={styles.table}>
                  <tbody>
                    {ssh.accepted.map((a, i) => (
                      <tr key={i}>
                        <td>{a.user}</td>
                        <td className={styles.mono}>{a.ip}</td>
                        <td className={a.method === 'password' ? styles.warnText : styles.muted}>{a.method === 'publickey' ? 'SSH key' : a.method}</td>
                        <td className={styles.muted}>{when(a.t)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          ) : (
            <Unavailable part={ssh} />
          ))}

        {tab === 4 &&
          (blocked.available ? (
            <>
              {blocked.items.length === 0 ? (
                <p className={styles.unavailable}>The app block list is empty.</p>
              ) : (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Address</th>
                      <th>Reason</th>
                      <th>By</th>
                      <th>Since</th>
                      <th>Ends</th>
                      <th className={styles.num}>Refused</th>
                    </tr>
                  </thead>
                  <tbody>
                    {blocked.items.map((b) => (
                      <tr key={b.ip}>
                        <td className={styles.mono}>{b.ip}</td>
                        <td>{b.reason}</td>
                        <td className={styles.muted}>{b.by}</td>
                        <td className={styles.muted}>{when(b.since)}</td>
                        <td className={styles.muted}>{b.expiresAt ? when(b.expiresAt) : 'never'}</td>
                        <td className={styles.num}>{b.hits}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className={styles.note}>Block or unblock addresses in the Blocks tab — apps pick a change up within a minute.</p>
            </>
          ) : (
            <Unavailable part={blocked} />
          ))}

        {tab === 5 && (
          <>
            <GlassTextField className={`glass-field ${styles.filter}`} icon={<Icon name="search" />} clearable type="search" placeholder="Filter (user, event, path, IP…)" value={auditFilter} onChange={(e) => setAuditFilter(e.target.value)} aria-label="Filter console activity" />
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Event</th>
                  <th>Who</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <tr key={e.id} className={e.severity === 'high' || e.severity === 'critical' ? styles.rowHigh : ''}>
                    <td className={styles.muted}>{when(e.timestamp)}</td>
                    <td className={`${styles.mono} ${e.outcome === 'blocked' || e.outcome === 'failure' ? styles.badText : ''}`}>{e.event}</td>
                    <td>
                      {e.srcuser || '—'}
                      <span className={styles.muted}> {e.srcip}</span>
                    </td>
                    <td className={styles.muted}>{[e.target, e.message, e.keys?.length ? `keys: ${e.keys.join(', ')}` : ''].filter(Boolean).join(' · ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {events.length === 0 && <p className={styles.unavailable}>No console activity{auditFilter ? ' matches' : ' since Behemoth started'}.</p>}
            <p className={styles.note}>The full history is in the Logs app (Behemoth → Audit log) and in Wazuh.</p>
          </>
        )}
      </div>
    </div>
  );
}
