/**
 * =============================================================================
 * apps/soc/IpPanel.jsx — Everything about one address (slide-over)
 * =============================================================================
 * Opened from any address in the SOC tabs. Shows: trusted / Cloudflare /
 * blocked status, first / last seen, what it did (counts per event type),
 * successful sign-ins from it, its alerts and incidents, block history and
 * the latest events — with Block / Unblock (2FA code asked), plus its
 * AbuseIPDB reputation and "Report to AbuseIPDB" (AbuseIpdb.jsx).
 * Server: GET /api/soc/ip/:ip (+ /api/soc/ip/:ip/abuse)
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import GlassButton from '../../components/GlassButton.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import AbuseSection from './AbuseIpdb.jsx';
import { useSoc, Sev, Targets, BlockDialog, doUnblock, when, whenSec, ago, SOURCE_NAMES } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';

export default function IpPanel({ ip, onClose }) {
  const soc = useSoc();
  const { data, error, refresh } = usePoll(`/soc/ip/${encodeURIComponent(ip)}`, 30_000);
  const [blocking, setBlocking] = useState(false);
  const [unblocking, setUnblocking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && !blocking && !unblocking && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, blocking, unblocking]);

  const blocked = data && (data.appBlock || data.socBlock);

  return (
    <div className={s.overlay} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className={s.drawer} aria-label={`Address ${ip}`}>
        <div className={s.row}>
          <h3 className={styles.mono} style={{ fontSize: 16 }}>
            {ip}
          </h3>
          {data?.trusted && <span className={`${s.pill} ${s.pillOk}`}>trusted</span>}
          {data?.cloudflare && <span className={s.pill}>Cloudflare</span>}
          {data?.private && <span className={s.pill}>private</span>}
          {blocked && <span className={`${s.pill} ${s.pillBad}`}>blocked</span>}
          <span className={s.spacer} />
          <GlassButton variant="icon" onClick={onClose} aria-label="Close" title="Close (Esc)">
            ✕
          </GlassButton>
        </div>
        {error && <p className="error-text">{error}</p>}
        {!data ? (
          <p>Loading…</p>
        ) : (
          <>
            <p className={styles.meta}>
              First seen {when(data.firstSeen)} · last seen {ago(data.lastSeen)}
            </p>
            {data.byApp?.length > 0 && (
              <p className={styles.meta}>
                Went after: <Targets apps={data.byApp.map((x) => x.app)} counts={Object.fromEntries(data.byApp.map((x) => [x.app, x.n]))} />
              </p>
            )}
            {soc.canWrite && (
              <div className={s.row}>
                {blocked ? (
                  <GlassButton variant="small" onClick={() => setUnblocking(true)}>
                    Unblock
                  </GlassButton>
                ) : data.blockRefusal && !data.blockRefusalSoft ? (
                  <span className={`${styles.muted} ${s.small}`}>Can't be blocked: {data.blockRefusal}</span>
                ) : (
                  <GlassButton variant="danger" onClick={() => setBlocking(true)}>
                    <Icon name="ban" /> Block {ip}
                  </GlassButton>
                )}
                <GlassButton variant="ghost" onClick={() => soc.go('Events', { ip })}>
                  All its events →
                </GlassButton>
              </div>
            )}
            {data.appBlock && (
              <p className={styles.meta}>
                App list block: {data.appBlock.reason} (by {data.appBlock.by}, {ago(data.appBlock.since)}, ends {data.appBlock.expiresAt ? when(data.appBlock.expiresAt) : 'never'}) · {data.appBlock.hits} requests refused
              </p>
            )}

            {!data.private && <AbuseSection ip={data.ip} />}

            <section className={s.panel}>
              <h4 className={s.panelTitle}>What it did</h4>
              {data.byType.length === 0 ? (
                <p className={s.empty}>No events from this address.</p>
              ) : (
                <table className={styles.table}>
                  <tbody>
                    {data.byType.map((t) => (
                      <tr key={t.type}>
                        <td className={styles.mono}>{t.type}</td>
                        <td className={styles.num}>{t.n.toLocaleString()}</td>
                        <td className={styles.muted}>{ago(t.last)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>

            {data.signIns.length > 0 && (
              <section className={s.panel}>
                <h4 className={s.panelTitle}>Successful sign-ins from here</h4>
                <table className={styles.table}>
                  <tbody>
                    {data.signIns.map((e) => (
                      <tr key={e._id}>
                        <td>{SOURCE_NAMES[e.source]}</td>
                        <td>{e.user}</td>
                        <td className={styles.muted}>{whenSec(e.t)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {(data.alerts.length > 0 || data.incidents.length > 0) && (
              <section className={s.panel}>
                <h4 className={s.panelTitle}>Alerts and incidents</h4>
                <table className={styles.table}>
                  <tbody>
                    {data.incidents.map((i) => (
                      <tr key={i._id} className={s.clickRow} onClick={() => soc.openIncident(i._id)}>
                        <td>
                          <Sev s={i.severity} />
                        </td>
                        <td>
                          INC-{i.number} · {i.title}
                        </td>
                        <td>
                          <span className={s.pill}>{i.status}</span>
                        </td>
                      </tr>
                    ))}
                    {data.alerts.map((a) => (
                      <tr key={a._id}>
                        <td>
                          <Sev s={a.severity} />
                        </td>
                        <td>
                          {a.title}
                          <div className={styles.muted}>{a.message}</div>
                        </td>
                        <td className={styles.muted}>
                          {a.count}× · {a.status}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {data.actions.length > 0 && (
              <section className={s.panel}>
                <h4 className={s.panelTitle}>Block history</h4>
                <table className={styles.table}>
                  <tbody>
                    {data.actions.map((a) => (
                      <tr key={a._id}>
                        <td>{a.kind}</td>
                        <td>{a.kind === 'block' ? (a.okTargets?.length ? a.okTargets.join(' + ') : 'failed') : (a.targets || []).join(' + ')}</td>
                        <td className={styles.muted}>{a.auto ? `auto (${a.rule})` : a.by}</td>
                        <td className={styles.muted}>{whenSec(a.t)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            <section className={s.panel}>
              <h4 className={s.panelTitle}>Latest events</h4>
              <table className={styles.table}>
                <tbody>
                  {data.events.slice(0, 50).map((e) => (
                    <tr key={e._id}>
                      <td className={styles.muted} style={{ whiteSpace: 'nowrap' }}>
                        {whenSec(e.t)}
                      </td>
                      <td>
                        <Sev s={e.severity} />
                      </td>
                      <td>{e.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </>
        )}
      </aside>

      {blocking && (
        <BlockDialog
          ip={ip}
          onCancel={() => setBlocking(false)}
          onDone={() => {
            setBlocking(false);
            refresh();
          }}
        />
      )}
      {unblocking && (
        <ConfirmPanel
          title={`Unblock ${ip}?`}
          text="It can reach your apps and the server again straight away."
          busy={busy}
          error={err}
          onCancel={() => (setUnblocking(false), setErr(''))}
          actions={[
            {
              label: 'Unblock',
              variant: 'danger',
              onClick: async () => {
                setBusy(true);
                setErr('');
                try {
                  await doUnblock(ip);
                  setUnblocking(false);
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
