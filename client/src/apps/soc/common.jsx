/**
 * =============================================================================
 * apps/soc/common.jsx — Shared bits of the SOC tabs
 * =============================================================================
 *   SocContext   { openIp(ip), openIncident(id), go(tab, filters), user, canWrite }
 *                provided by Security.jsx so any tab can open the IP panel
 *                or jump to an incident
 *   <Sev s="high" />            severity badge
 *   <IpLink ip="1.2.3.4" />     an address that opens the IP panel
 *   <Entity entity={…} />       what an alert / incident is about
 *   <BlockDialog ip onDone onCancel incidentId />
 *                               "Block this address" (where, how long, why);
 *                               the server asks for a 2FA code (step-up)
 *   doUnblock(ip, targets)      DELETE /soc/blocks/:ip (confirm first)
 *   when(t) / ago(t)            date formatting
 * =============================================================================
 */

import { createContext, useContext, useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { since } from '../../lib/format.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import s from './soc.module.css';

export const SocContext = createContext(null);
export const useSoc = () => useContext(SocContext);

export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
export const SOURCE_NAMES = { app: 'Apps', console: 'Behemoth', ssh: 'SSH', nginx: 'Website', ufw: 'Firewall', external: 'Log sources (syslog / CEF)', host: 'Server', soc: 'SOC' };

export const when = (t) => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
export const whenSec = (t) => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '—');
export const ago = (t) => (t ? `${since(new Date(t).getTime())} ago` : '—');

export function Sev({ s: sev }) {
  return <span className={`${s.sev} ${s[`sev_${sev}`] || ''}`}>{sev}</span>;
}

export function IpLink({ ip, className = '' }) {
  const soc = useSoc();
  if (!ip) return <span className="muted">—</span>;
  return (
    <button type="button" className={`${s.link} ${s.mono} ${className}`} onClick={(e) => (e.stopPropagation(), soc.openIp(ip))} title="Everything about this address">
      {ip}
    </button>
  );
}

/** Which app was targeted: App / Behemoth / Server (events' `app`, alerts' + incidents' `apps`). */
export const APP_NAMES = { app: 'App', console: 'Behemoth', server: 'Server' };
export function Targets({ apps, counts }) {
  const list = (apps || []).filter(Boolean);
  if (!list.length) return <span className="muted">—</span>;
  return (
    <span className={s.targets}>
      {list.map((a) => (
        <span key={a} className={`${s.pill} ${s[`app_${a}`] || ''}`} title={`Targeted ${APP_NAMES[a] || a}`}>
          {APP_NAMES[a] || a}
          {counts?.[a] != null && ` · ${counts[a].toLocaleString()}`}
        </span>
      ))}
    </span>
  );
}

export function Entity({ entity }) {
  if (!entity) return <span>—</span>;
  if (entity.kind === 'ip') return <IpLink ip={entity.value} />;
  return (
    <span>
      <span className={s.pill}>{entity.kind}</span> <span>{entity.value}</span>
    </span>
  );
}

const DURATIONS = [
  { h: 1, label: '1 hour' },
  { h: 24, label: '24 hours' },
  { h: 24 * 7, label: '7 days' },
  { h: 24 * 30, label: '30 days' },
  { h: 0, label: 'Until unblocked' },
];

/**
 * Block an address. `ip` may be empty (Blocks tab → "Block an address").
 * Checks with the server first whether it may be blocked at all.
 */
export function BlockDialog({ ip: initialIp = '', incidentId, onDone, onCancel }) {
  const [ip, setIp] = useState(initialIp);
  const [app, setApp] = useState(true);
  const [ufw, setUfw] = useState(true);
  const [hours, setHours] = useState(24);
  const [reason, setReason] = useState('');
  const [refusal, setRefusal] = useState(null); // { reason, soft } from the server
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [partial, setPartial] = useState(null); // blocked, but not everywhere asked: { action, text }

  // "Can this be blocked?" as the address is typed (debounced).
  useEffect(() => {
    setRefusal(null);
    setForce(false);
    if (!ip.trim()) return undefined;
    const t = setTimeout(() => {
      api
        .get(`/soc/blocks/check?ip=${encodeURIComponent(ip.trim())}`)
        .then((r) => setRefusal(r.reason ? r : null))
        .catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [ip]);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api.post('/soc/blocks', { ip: ip.trim(), targets: [app && 'app', ufw && 'ufw'].filter(Boolean), hours, reason, incidentId, force });
      const failed = Object.entries(r.results || {}).filter(([, x]) => !x.ok);
      if (failed.length) setPartial({ action: r, text: `Blocked in ${r.okTargets.map((k) => (k === 'app' ? 'app block list' : 'UFW')).join(' + ')}, but NOT in ${failed.map(([k, x]) => `${k === 'app' ? 'app block list' : 'UFW'} (${x.error})`).join('; ')}.` });
      else onDone(r);
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="block-title">
        <h3 id="block-title">Block an address</h3>
        <label className={s.label}>
          Address or range
          <input className={`${s.input} ${s.mono}`} value={ip} onChange={(e) => setIp(e.target.value)} placeholder="203.0.113.7 or 203.0.113.0/24" autoFocus={!initialIp} readOnly={Boolean(initialIp)} />
        </label>
        {refusal && <p className={s.warnBox}>{refusal.reason}</p>}
        {refusal?.soft && (
          <label className={s.checkLabel}>
            <input type="checkbox" className={s.check} checked={force} onChange={(e) => setForce(e.target.checked)} />
            That sign-in wasn't one of us — block anyway
          </label>
        )}
        <div className={s.label}>
          Where
          <label className={s.checkLabel}>
            <input type="checkbox" className={s.check} checked={app} onChange={(e) => setApp(e.target.checked)} />
            App block list (enforced by your apps — the one that stops web attackers behind a proxy / CDN)
          </label>
          <label className={s.checkLabel}>
            <input type="checkbox" className={s.check} checked={ufw} onChange={(e) => setUfw(e.target.checked)} />
            Server firewall / UFW (SSH, direct hits on the server's IP, other open ports)
          </label>
        </div>
        <label className={s.label}>
          For how long
          <GlassSelect className={s.select} value={hours} onChange={(e) => setHours(Number(e.target.value))}>
            {DURATIONS.map((d) => (
              <option key={d.h} value={d.h}>
                {d.label}
              </option>
            ))}
          </GlassSelect>
        </label>
        <label className={s.label}>
          Reason (shown in the block lists)
          <input className={s.input} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder="e.g. SSH password guessing" />
        </label>
        {error && <p className={s.warnBox}>{error}</p>}
        {partial && <p className={s.warnBox}>{partial.text}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          {partial ? (
            <GlassButton onClick={() => onDone(partial.action)}>Done</GlassButton>
          ) : (
            <>
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="danger" type="submit" disabled={busy || !ip.trim() || (refusal && !(refusal.soft && force)) || (!app && !ufw)}>
            {busy ? 'Blocking…' : 'Block'}
          </GlassButton>
            </>
          )}
        </div>
        <p className={`muted ${s.small}`} style={{ margin: 0 }}>
          You'll be asked for a 2FA code. Cloudflare, private and trusted addresses — and your own — can never be blocked.
        </p>
      </form>
    </div>
  );
}

/** Unblock — DELETE /soc/blocks/:ip (step-up). Callers confirm first (ConfirmPanel). */
export const doUnblock = (ip, targets = ['app', 'ufw']) => api.del(`/soc/blocks/${encodeURIComponent(ip)}?targets=${targets.join(',')}`);
