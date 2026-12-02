/**
 * =============================================================================
 * apps/soc/Rules.jsx — SOC → Rules (the detection rules)
 * =============================================================================
 * Every rule with what it watches for (and the MITRE ATT&CK technique), its
 * severity, whether it blocks automatically, its numbers (threshold, time
 * window…) and how often it fired in 7 days. Admins can switch a rule off
 * or change its numbers (2FA code asked); everyone else sees them read-only.
 * Server: GET /api/soc/rules, PATCH /api/soc/rules/:id
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import { useSoc, Sev, ago } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';

const PARAM_TEXT = { threshold: 'events', windowMin: 'minutes', failures: 'failures', probes: 'probes', errors: 'errors', days: 'days' };
const BLOCK_TEXT = { ufw: 'server firewall', app: 'app block list', both: 'app block list + firewall' };

function RuleRow({ rule, editable, autoBlockOn, onSaved }) {
  const [params, setParams] = useState(rule.params);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const dirty = JSON.stringify(params) !== JSON.stringify(rule.params);

  const save = async (patch) => {
    setBusy(true);
    setErr('');
    try {
      await api.patch(`/soc/rules/${rule.id}`, patch);
      onSaved();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <tr style={rule.enabled ? undefined : { opacity: 0.55 }}>
      <td>
        <input type="checkbox" className={s.check} checked={rule.enabled} disabled={!editable || busy} onChange={(e) => save({ enabled: e.target.checked })} aria-label={`${rule.title} on`} />
      </td>
      <td>
        <strong>{rule.title}</strong>
        <div className={styles.muted}>{rule.description}</div>
        <div className={`${styles.muted} ${s.small}`}>
          {rule.mitre} · <span className={styles.mono}>{rule.id}</span>
        </div>
        {err && <div className="error-text">{err}</div>}
      </td>
      <td>
        <Sev s={rule.severity} />
      </td>
      <td className={styles.muted}>{rule.autoBlock ? <span className={autoBlockOn ? styles.warnText : ''}>{BLOCK_TEXT[rule.autoBlock]}</span> : '—'}</td>
      <td>
        {Object.keys(rule.defaults).length === 0 ? (
          <span className={styles.muted}>—</span>
        ) : (
          <div style={{ display: 'grid', gap: 4 }}>
            {Object.keys(rule.defaults).map((k) => (
              <label key={k} className={s.checkLabel} style={{ whiteSpace: 'nowrap' }}>
                <input
                  className={s.input}
                  style={{ width: 72, height: 28 }}
                  type="number"
                  min={1}
                  max={100000}
                  value={params[k]}
                  disabled={!editable || busy}
                  onChange={(e) => setParams((p) => ({ ...p, [k]: e.target.value }))}
                  aria-label={`${rule.title} ${k}`}
                />
                <span className={styles.muted}>{PARAM_TEXT[k] || k}</span>
              </label>
            ))}
            {dirty && editable && (
              <span className={s.row}>
                <GlassButton variant="small" disabled={busy} onClick={() => save({ params })}>
                  Save
                </GlassButton>
                <GlassButton variant="ghost" disabled={busy} onClick={() => setParams(rule.params)}>
                  Undo
                </GlassButton>
              </span>
            )}
          </div>
        )}
      </td>
      <td className={styles.num}>
        {rule.stats.alerts}
        {rule.stats.last && <div className={`${styles.muted} ${s.small}`}>{ago(rule.stats.last)}</div>}
      </td>
    </tr>
  );
}

export default function Rules() {
  const soc = useSoc();
  const { data, error, refresh } = usePoll('/soc/rules', 60_000);
  if (error && !data) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;
  return (
    <>
      <p className={styles.meta}>
        {data.rules.filter((r) => r.enabled).length} of {data.rules.length} rules on.{' '}
        {soc.isAdmin ? 'Switching a rule off or changing its numbers asks for a 2FA code and is written to the audit log.' : 'Only console admins can change rules.'}
      </p>
      <div className={s.scrollX}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>On</th>
              <th>Rule</th>
              <th>Severity</th>
              <th>Auto-block</th>
              <th>Fires at</th>
              <th className={styles.num}>Alerts (7 d)</th>
            </tr>
          </thead>
          <tbody>
            {data.rules.map((r) => (
              <RuleRow key={`${r.id}:${JSON.stringify(r.params)}:${r.enabled}`} rule={r} editable={soc.isAdmin} autoBlockOn={data.autoBlock} onSaved={refresh} />
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
