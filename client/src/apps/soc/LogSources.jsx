/**
 * =============================================================================
 * apps/soc/LogSources.jsx — SOC → Log sources (syslog / CEF senders)
 * =============================================================================
 * Firewalls and other servers can send their logs to Behemoth (server:
 * soc/syslog.js): syslog over TLS (RFC 5425) or plain UDP, carrying CEF,
 * pfSense / OPNsense filterlog, sshd or UFW lines. Only the addresses listed
 * here are accepted. Shows the listener (on? port, certificate fingerprint,
 * refused senders) and per source what arrived; admins add / remove sources.
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import SitePicker from '../../components/SitePicker.jsx';
import { useApp } from '../../App.jsx';
import { ago } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';

export default function LogSources() {
  const { user } = useApp();
  const isAdmin = user?.role === 'admin';
  const { data, error, refresh } = usePoll('/soc/log-sources', 15_000);
  const [f, setF] = useState({ name: '', address: '', siteId: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const add = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await api.post('/soc/log-sources', f);
      setF({ name: '', address: '', siteId: '' });
      refresh();
    } catch (e2) {
      if (!e2.cancelled) setErr(e2.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (src) => {
    setErr('');
    try {
      await api.del(`/soc/log-sources/${src.id}`);
      refresh();
    } catch (e2) {
      if (!e2.cancelled) setErr(e2.message);
    }
  };

  if (!data) return error ? <p className="error-text">{error}</p> : <p>Loading…</p>;
  const L = data.listener;
  const host = window.location.hostname;
  return (
    <>
      <section className={s.panel}>
        <h4 className={s.panelTitle}>Listener</h4>
        {!L.configured ? (
          <p className={styles.muted} style={{ margin: 0 }}>
            Off. To receive logs, set SOC_SYSLOG_TLS_PORT (e.g. 6514) and / or SOC_SYSLOG_UDP_PORT (e.g. 5514) in the Environment Manager, then open that port in the firewall for your senders only.
          </p>
        ) : (
          <div className={s.grid2}>
            <div>
              <strong>TLS (RFC 5425)</strong>{' '}
              {L.tls.port ? <span className={`${s.pill} ${L.tls.on ? s.pillOk : s.pillBad}`}>{L.tls.on ? `port ${L.tls.port}` : `failed — ${L.tls.error}`}</span> : <span className={styles.muted}>off</span>}
              {L.fingerprint && (
                <div className={`${styles.muted} ${s.small}`}>
                  Certificate SHA-256: <span className={s.mono}>{L.fingerprint}</span>
                </div>
              )}
            </div>
            <div>
              <strong>UDP (unencrypted)</strong>{' '}
              {L.udp.port ? <span className={`${s.pill} ${L.udp.on ? s.pillOk : s.pillBad}`}>{L.udp.on ? `port ${L.udp.port}` : `failed — ${L.udp.error}`}</span> : <span className={styles.muted}>off</span>}
              <div className={`${styles.muted} ${s.small}`}>Only over a private link / VPN.</div>
            </div>
          </div>
        )}
        {L.rejected > 0 && (
          <p className={`${styles.muted} ${s.small}`} style={{ margin: 0 }}>
            Refused {L.rejected} time(s) from addresses that aren&apos;t log sources — last {L.lastRejected?.ip} {ago(L.lastRejected?.at)}.
          </p>
        )}
        {L.queueDropped > 0 && <p className={s.warnBox}>{L.queueDropped} events were dropped because too many arrived at once.</p>}
      </section>

      <section className={s.panel}>
        <h4 className={s.panelTitle}>Senders</h4>
        {data.sources.length === 0 ? (
          <p className={s.empty}>No log sources yet — only the addresses listed here may send.</p>
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Name</th>
                <th>Address</th>
                <th>Received</th>
                <th>Used</th>
                <th>Last</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.sources.map((x) => (
                <tr key={x.id}>
                  <td>{x.name}</td>
                  <td className={s.mono}>{x.address}</td>
                  <td className={styles.num}>{x.received}</td>
                  <td className={styles.num} title="Turned into SOC events (the rest isn't security-relevant and is dropped)">
                    {x.kept}
                  </td>
                  <td className={styles.muted}>{x.lastAt ? ago(x.lastAt) : 'nothing yet'}</td>
                  <td>
                    {isAdmin && (
                      <GlassButton variant="small" onClick={() => remove(x)} aria-label={`Remove ${x.name}`}>
                        <Icon name="trash" size={13} />
                      </GlassButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {isAdmin && (
          <form className={s.row} onSubmit={add} style={{ alignItems: 'end', flexWrap: 'wrap' }}>
            <label className={s.label}>
              Name
              <input className={s.input} value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Office firewall" />
            </label>
            <label className={s.label}>
              Sends from (IP or range)
              <input className={`${s.input} ${s.mono}`} value={f.address} onChange={(e) => setF({ ...f, address: e.target.value.trim() })} placeholder="203.0.113.10" />
            </label>
            <label className={s.label}>
              Belongs to (optional)
              <SitePicker className={s.select} self="No site" value={f.siteId} onChange={(v) => setF({ ...f, siteId: v })} />
            </label>
            <GlassButton variant="primary" type="submit" disabled={busy || !f.name || !f.address}>
              <Icon name="plus" /> Add
            </GlassButton>
          </form>
        )}
        {err && <p className={s.warnBox}>{err}</p>}
      </section>

      <section className={s.panel}>
        <h4 className={s.panelTitle}>Setting up a sender</h4>
        <ul className={`${styles.muted} ${s.small}`} style={{ margin: 0, paddingLeft: 18 }}>
          <li>
            <strong>Palo Alto / FortiGate / Check Point…</strong>: a syslog server profile → {host}, TCP + TLS (SSL) port {L.tls.port || 6514}, format <strong>CEF</strong>. Denied traffic becomes “firewall dropped” events (port scans are detected); IPS / threat hits of severity high or critical raise alerts.
          </li>
          <li>
            <strong>pfSense / OPNsense</strong>: Status → System Logs → Settings → Remote logging → {host}:{L.udp.port || 5514} (UDP), contents “Firewall events”. OPNsense can also use TLS on port {L.tls.port || 6514}.
          </li>
          <li>
            <strong>Another Linux server (rsyslog)</strong>: <span className={s.mono}>*.* @@(o){host}:{L.tls.port || 6514}</span> with rsyslog&apos;s gtls driver — or simply install the Behemoth agent there (Sites → Servers).
          </li>
        </ul>
      </section>
    </>
  );
}
