/**
 * =============================================================================
 * apps/soc/Blocks.jsx — SOC → Blocks (what's blocked right now)
 * =============================================================================
 * One row per address, from all three places:
 *   App list       the app block list (stops web attackers — behind a proxy /
 *                  CDN only the app sees the real address; apps enforce it)
 *   UFW            the server firewall's "Behemoth SOC block" rules (SSH, direct
 *                  hits on the server, other open ports)
 *   SOC            who / which rule blocked it and when it ends
 * "Block an address" and "Unblock" both ask for a 2FA code.
 * Server: GET/POST/DELETE /api/soc/blocks
 * =============================================================================
 */

import { useMemo, useState } from 'react';
import { GlassTextField } from 'glassparency';
import usePoll from '../../lib/usePoll.js';
import GlassButton from '../../components/GlassButton.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import { useSoc, IpLink, BlockDialog, doUnblock, when, ago } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';

export default function Blocks() {
  const soc = useSoc();
  const { data, error, refresh } = usePoll('/soc/blocks', 30_000);
  const [adding, setAdding] = useState(false);
  const [unblocking, setUnblocking] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');

  const items = useMemo(() => {
    const list = data?.items || [];
    const needle = q.trim().toLowerCase();
    return needle ? list.filter((b) => JSON.stringify(b).toLowerCase().includes(needle)) : list;
  }, [data, q]);

  if (error && !data) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;
  const ab = data.autoBlock;

  return (
    <>
      <p className={styles.meta}>
        Automatic blocking is <strong className={ab.on ? styles.okText : styles.warnText}>{ab.on ? 'on' : 'off'}</strong>
        {ab.on && ` — ${ab.hours} h per block, at most ${ab.maxPerHour} an hour`} (SOC_AUTO_BLOCK in Behemoth's .env).
        {!data.ufwAvailable && ' The server firewall (UFW) part is only available on a Linux server once deploy.sh has installed behemoth-fw.'}
      </p>
      <div className={s.row}>
        <GlassTextField className={`glass-field ${s.field}`} icon={<Icon name="search" />} clearable type="search" placeholder="Filter" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter blocks" />
        <span className={s.spacer} />
        {soc.canWrite && (
          <GlassButton variant="small" onClick={() => setAdding(true)}>
            <Icon name="ban" /> Block an address
          </GlassButton>
        )}
        <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
      </div>
      {err && <p className="error-text">{err}</p>}

      {items.length === 0 ? (
        <p className={s.empty}>Nothing is blocked{q ? ' that matches' : ''}.</p>
      ) : (
        <div className={s.scrollX}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Address</th>
                <th>Where</th>
                <th>Why / by</th>
                <th>Since</th>
                <th>Ends</th>
                <th className={styles.num}>Refused</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((b) => {
                const ends = b.soc?.expiresAt || b.app?.expiresAt;
                return (
                  <tr key={b.ip}>
                    <td>
                      <IpLink ip={b.ip} />
                    </td>
                    <td>
                      {b.app && <span className={`${s.pill} ${s.pillBad}`}>App list</span>} {b.ufw && <span className={`${s.pill} ${s.pillBad}`}>UFW</span>}{' '}
                      {(b.soc?.where || []).map((w) => (
                        <span key={w} className={`${s.pill} ${s.pillBad}`}>
                          {w}
                        </span>
                      ))}
                    </td>
                    <td>
                      {b.soc?.reason || b.app?.reason || '—'}
                      <div className={styles.muted}>{b.soc ? (b.soc.auto ? `auto · rule ${b.soc.rule}` : b.soc.by) : b.app?.by || ''}</div>
                    </td>
                    <td className={styles.muted}>{ago(b.soc?.since || b.app?.since)}</td>
                    <td className={styles.muted}>{ends ? when(ends) : 'never'}</td>
                    <td className={styles.num}>{b.app?.hits ?? '—'}</td>
                    <td>
                      {soc.canWrite && (
                        <GlassButton variant="small" onClick={() => setUnblocking(b)}>
                          Unblock
                        </GlassButton>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className={styles.note}>Apps pick up a change within a minute. For a block at Cloudflare's edge as well, add the address in Cloudflare → Security → WAF → Tools.</p>

      {adding && (
        <BlockDialog
          onCancel={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            refresh();
          }}
        />
      )}
      {unblocking && (
        <ConfirmPanel
          title={`Unblock ${unblocking.ip}?`}
          text={`It's removed from ${[unblocking.app && 'the app block list', unblocking.ufw && 'the server firewall'].filter(Boolean).join(' and ') || 'the SOC'} straight away.`}
          busy={busy}
          error={err}
          onCancel={() => (setUnblocking(null), setErr(''))}
          actions={[
            {
              label: 'Unblock',
              variant: 'danger',
              onClick: async () => {
                setBusy(true);
                setErr('');
                try {
                  await doUnblock(unblocking.ip);
                  setUnblocking(null);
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
    </>
  );
}
