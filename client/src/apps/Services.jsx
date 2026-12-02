/**
 * =============================================================================
 * apps/Services.jsx — PM2 apps and system services, with control buttons
 * =============================================================================
 * GET /api/system/services every 5 s.
 *   Apps (PM2)       Behemoth and other PM2 apps: status, CPU, memory,
 *                    uptime, restarts · Restart / Reload / Stop / Start
 *   System services  nginx, SSH, cron… (BEHEMOTH_SYSTEMD_UNITS)
 *                    · Restart / Reload / Stop / Start
 * Every button asks "are you sure?" here, then the server asks for a 2FA code
 * (not in dev mode) and records it in the audit log. Rules the server
 * enforces are mirrored in the buttons: Behemoth can't stop itself, and
 * nginx / SSH can't be stopped (only restarted).
 * Behemoth in Docker (viaAgent, Phase 18b): the system services are the
 * HOST's, through its host agent — each action asks for THAT AGENT's code
 * (ServerCodeDialog agent=…) instead; Docker / containerd can't be stopped.
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../lib/usePoll.js';
import { api } from '../lib/api.js';
import { bytes, since } from '../lib/format.js';
import GlassButton from '../components/GlassButton.jsx';
import ConfirmPanel from '../components/ConfirmPanel.jsx';
import ServerCodeDialog from '../components/ServerCodeDialog.jsx';
import Icon from '../components/Icon.jsx';
import styles from './Services.module.css';

/** What each action means, for the "are you sure?" panel. */
const EXPLAIN = {
  restart: 'Stops it and starts it again. Anyone using it notices a short interruption.',
  reload: 'Asks it to re-read its settings without fully stopping (if it supports that).',
  stop: 'Stops it until someone starts it again.',
  start: 'Starts it.',
};

const STATUS = {
  online: 'ok',
  active: 'ok',
  launching: 'warn',
  activating: 'warn',
  reloading: 'warn',
  stopping: 'warn',
  stopped: 'off',
  inactive: 'off',
  errored: 'bad',
  failed: 'bad',
};

function Dot({ status }) {
  const tone = STATUS[status] || 'off';
  return <span className={`${styles.dot} ${styles[`dot_${tone}`]}`} aria-hidden="true" />;
}

export default function Services() {
  const { data, error, refresh } = usePoll('/system/services', 5000);
  const [pending, setPending] = useState(null); // { kind, name, action, label }
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');

  const ask = (kind, name, action) => {
    setActionError('');
    setPending({ kind, name, action });
  };

  const run = async (code) => {
    const { kind, name, action } = pending;
    setBusy(true);
    setActionError('');
    try {
      const r = await api.post(`/system/services/${kind}/${encodeURIComponent(name)}/${action}`, code ? { code } : undefined);
      setNotice(r.message || `${action[0].toUpperCase()}${action.slice(1)} of ${name} done.`);
      setPending(null);
      setTimeout(refresh, 1500); // give it a moment to change state
    } catch (err) {
      if (!err.cancelled) setActionError(err.message);
      if (code) throw err; // the code dialog shows it (and clears the code)
    } finally {
      setBusy(false);
    }
  };
  // In Docker: the host's services, through its agent — its code confirms.
  const viaAgent = Boolean(data?.viaAgent);

  if (error && !data) return <p className={`error-text ${styles.pad}`}>{error}</p>;
  if (!data) return <p className={styles.pad}>Loading…</p>;

  /** The buttons for one row. canStop = false → Stop hidden. */
  const buttons = (kind, name, running, { canStop = true } = {}) => (
    <div className={styles.buttons}>
      {running ? (
        <>
          <GlassButton variant="small" onClick={() => ask(kind, name, 'restart')}>
            <Icon name="refresh" size={14} /> Restart
          </GlassButton>
          <GlassButton variant="small" onClick={() => ask(kind, name, 'reload')}>
            Reload
          </GlassButton>
          {canStop && (
            <GlassButton variant="small" onClick={() => ask(kind, name, 'stop')}>
              <Icon name="stop" size={12} /> Stop
            </GlassButton>
          )}
        </>
      ) : (
        <GlassButton variant="small" onClick={() => ask(kind, name, 'start')}>
          <Icon name="play" size={12} /> Start
        </GlassButton>
      )}
    </div>
  );

  return (
    <div className={styles.wrap}>
      {notice && (
        <p className={styles.notice}>
          <Icon name="checkCircle" size={14} /> {notice}
        </p>
      )}

      <section>
        <h3 className={styles.heading}>Apps (PM2)</h3>
        {!data.pm2.available ? (
          <p className={styles.unavailable}>{data.pm2.reason}</p>
        ) : (
          <ul className={styles.list}>
            {data.pm2.apps.map((a) => (
              <li key={a.name} className={styles.row}>
                <Dot status={a.status} />
                <div className={styles.main}>
                  <strong>{a.name}</strong>
                  {a.self && <span className={styles.badge}>Behemoth</span>}
                  <span className={styles.meta}>
                    {a.status}
                    {a.status === 'online' && ` · up ${since(a.startedAt)} · CPU ${a.cpu ?? '—'}% · ${bytes(a.memory)}`}
                    {` · ${a.restarts} restart${a.restarts === 1 ? '' : 's'}`}
                    {a.version && ` · v${a.version}`}
                  </span>
                </div>
                {buttons('pm2', a.name, a.status === 'online', { canStop: !a.self })}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h3 className={styles.heading}>System services{viaAgent && data.systemd.host ? ` — on the host (${data.systemd.host})` : ''}</h3>
        {!data.systemd.available ? (
          <p className={styles.unavailable}>{data.systemd.reason}</p>
        ) : (
          <ul className={styles.list}>
            {data.systemd.units.map((u) => (
              <li key={u.name} className={styles.row}>
                <Dot status={u.installed ? u.active : 'inactive'} />
                <div className={styles.main}>
                  <strong>{u.name}</strong>
                  <span className={styles.meta}>
                    {!u.installed
                      ? 'not installed on this server'
                      : `${u.active} (${u.sub})${u.startedAt ? ` · up ${since(u.startedAt)}` : ''}${u.memory != null ? ` · ${bytes(u.memory)}` : ''}${u.pid ? ` · PID ${u.pid}` : ''}`}
                  </span>
                  {u.description && <span className={styles.desc}>{u.description}</span>}
                </div>
                {u.installed && buttons('systemd', u.name, u.active === 'active', { canStop: u.canStop })}
              </li>
            ))}
          </ul>
        )}
      </section>

      {pending && viaAgent && pending.kind === 'systemd' && (
        <ServerCodeDialog
          title={`${pending.action[0].toUpperCase()}${pending.action.slice(1)} ${pending.name} on the host?`}
          text={EXPLAIN[pending.action]}
          agent={data.systemd.host || 'the host'}
          confirmLabel={`${pending.action[0].toUpperCase()}${pending.action.slice(1)}`}
          danger={pending.action === 'stop'}
          onSubmit={(code) => run(code)}
          onDone={() => {}}
          onCancel={() => setPending(null)}
        />
      )}
      {pending && !(viaAgent && pending.kind === 'systemd') && (
        <ConfirmPanel
          title={`${pending.action[0].toUpperCase()}${pending.action.slice(1)} ${pending.name}?`}
          text={EXPLAIN[pending.action]}
          warning={
            pending.kind === 'pm2' && pending.action === 'stop'
              ? `${pending.name} goes OFFLINE for everyone until it is started again.`
              : pending.name === 'nginx'
                ? 'nginx serves your sites AND Behemoth — the page may blink for a moment.'
                : undefined
          }
          actions={[{ label: `${pending.action[0].toUpperCase()}${pending.action.slice(1)}`, variant: pending.action === 'stop' ? 'danger' : 'primary', onClick: () => run() }]}
          busy={busy}
          error={actionError}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}
