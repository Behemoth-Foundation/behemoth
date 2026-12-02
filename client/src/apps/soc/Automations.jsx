/**
 * =============================================================================
 * apps/soc/Automations.jsx — SOC → Automations (Zapier-style workflows)
 * =============================================================================
 * Top:    every automation as a card — WHEN → THEN summary, on / off
 *         switch, runs / failures, last run. Admins: Edit, Run now (real,
 *         with the latest event; 2FA code), New automation — blank or from
 *         a starter template.
 * Bottom: the run log (all automations, or the one picked): status, what
 *         started it, and each step's result (click a row).
 * The builder is WorkflowBuilder.jsx. Server: /api/soc/workflows…
 * (routes/soc.js → soc/workflows/engine.js + catalog.js).
 *
 * Statuses: success · failed (a step went wrong — the "if a step failed"
 * steps ran) · filtered (stopped by a filter, or a step had nothing to do)
 * · skipped (cooldown / hourly limit) · dry-run (Test).
 * =============================================================================
 */

import { Fragment, useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import WorkflowBuilder from './WorkflowBuilder.jsx';
import { useSoc, ago, whenSec } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';
import a from './Automations.module.css';

/** Ready-made starting points (edited in the builder before saving). */
const TEMPLATES = [
  {
    name: 'Block known-bad attackers',
    description: 'High / critical alert about an IP → AbuseIPDB score ≥ 75 → block for 24 h, note it on the incident.',
    trigger: { type: 'alert.new', config: {} },
    steps: [
      { type: 'filter', params: { match: 'all', conditions: [{ field: 'severity', op: 'sev_gte', value: 'high' }, { field: 'entityKind', op: 'eq', value: 'ip' }] } },
      { type: 'abuse.lookup', params: {} },
      { type: 'filter', params: { match: 'all', conditions: [{ field: 'abuse.score', op: 'gte', value: '75' }] } },
      { type: 'block.ip', params: { targets: 'both', hours: 24, reason: 'Automation: {{ruleTitle}} (AbuseIPDB {{abuse.score}}%)' } },
      { type: 'incident.note', params: { text: 'Blocked {{ip}} automatically — AbuseIPDB {{abuse.score}}% ({{abuse.countryCode}}, {{abuse.isp}}, {{abuse.totalReports}} reports)' } },
    ],
    onSuccess: [{ type: 'notify', params: { title: 'Blocked {{ip}}', message: 'AbuseIPDB {{abuse.score}}% · {{ruleTitle}}', severity: 'high' } }],
    onFailure: [{ type: 'notify', params: { title: 'Automation failed', message: '{{failedStep}}: {{error}}', severity: 'high' } }],
    cooldownMinutes: 60,
    maxPerHour: 20,
  },
  {
    name: 'SSH attacks: playbook + report',
    description: 'SSH password guessing → put the SSH playbook on the incident and report the address to AbuseIPDB.',
    trigger: { type: 'alert.new', config: {} },
    steps: [
      { type: 'filter', params: { match: 'any', conditions: [{ field: 'rule', op: 'eq', value: 'ssh.bruteforce' }] } },
      { type: 'abuse.report', params: { categories: 'auto', comment: '{{ruleTitle}}: {{message}}' } },
      { type: 'incident.playbook', params: {} },
    ],
    onSuccess: [],
    onFailure: [{ type: 'notify', params: { title: 'Automation failed', message: '{{failedStep}}: {{error}}' } }],
    cooldownMinutes: 60,
    maxPerHour: 30,
  },
  {
    name: 'Tell everyone about critical incidents',
    description: 'A critical incident opens → a console notification for everyone.',
    trigger: { type: 'incident.opened', config: {} },
    steps: [
      { type: 'filter', params: { match: 'all', conditions: [{ field: 'severity', op: 'eq', value: 'critical' }] } },
      { type: 'notify', params: { title: 'Critical: INC-{{number}}', message: '{{title}}', severity: 'critical' } },
    ],
    onSuccess: [],
    onFailure: [],
    cooldownMinutes: 0,
    maxPerHour: 30,
  },
  {
    name: 'Nightly vulnerability scan',
    description: 'Every night at 02:00 → start a scan (Vuln Scan tab).',
    trigger: { type: 'schedule', config: { dailyAt: '02:00' } },
    steps: [{ type: 'vuln.scan', params: {} }],
    onSuccess: [],
    onFailure: [{ type: 'notify', params: { title: 'Nightly scan did not start', message: '{{error}}' } }],
    cooldownMinutes: 0,
    maxPerHour: 5,
  },
];

const STATUS_CLASS = { success: 'pillOk', failed: 'pillBad' };

/** A run's steps (also used by the builder's Test result). */
export function RunSteps({ steps }) {
  if (!steps?.length) return <p className={s.empty}>No steps ran.</p>;
  return (
    <ol className={a.runSteps}>
      {steps.map((st) => (
        <li key={`${st.part}-${st.i}`} className={a.runStep}>
          <span className={`${s.pill} ${st.ok ? s.pillOk : s.pillBad}`}>{st.ok ? 'ok' : 'failed'}</span>
          <span className={s.small}>
            {st.part === 'onSuccess' ? 'if it worked → ' : st.part === 'onFailure' ? 'if failed → ' : ''}
            {st.label}
          </span>
          <span className={a.out}>{st.ok ? JSON.stringify(st.output) : st.error}</span>
          <span className={`${styles.muted} ${s.small}`}>{st.ms} ms</span>
        </li>
      ))}
    </ol>
  );
}

/** "WHEN New alert → Filter → Look up… → Block…" */
function flow(wf, catalog) {
  const t = catalog?.triggers[wf.trigger.type]?.label || wf.trigger.type;
  const sched = wf.trigger.config?.everyMinutes ? ` (every ${wf.trigger.config.everyMinutes} min)` : wf.trigger.config?.dailyAt ? ` (daily ${wf.trigger.config.dailyAt})` : '';
  const steps = wf.steps.map((x) => (x.type === 'filter' ? 'Filter' : catalog?.actions[x.type]?.label || x.type));
  return `When: ${t}${sched} → ${steps.join(' → ')}`;
}

function RunLog({ workflows, catalog }) {
  const [wid, setWid] = useState('');
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState(null);
  const qs = new URLSearchParams({ ...(wid ? { workflowId: wid } : {}), ...(status ? { status } : {}), limit: '100' }).toString();
  const { data, error, refresh } = usePoll(`/soc/workflows/runs?${qs}`, 20_000);
  const runs = data?.runs || [];
  return (
    <section className={s.panel}>
      <div className={s.row}>
        <h4 className={s.panelTitle} style={{ margin: 0 }}>
          Run log
        </h4>
        <span className={s.spacer} />
        <GlassSelect className={s.select} value={wid} onChange={(e) => setWid(e.target.value)} aria-label="Automation">
          <option value="">All automations</option>
          {workflows.map((w) => (
            <option key={w._id} value={w._id}>
              {w.name}
            </option>
          ))}
        </GlassSelect>
        <GlassSelect className={s.select} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">Any result</option>
          <option value="success">Worked</option>
          <option value="failed">Failed</option>
          <option value="filtered">Stopped by a filter</option>
          <option value="skipped">Skipped (cooldown / limit)</option>
        </GlassSelect>
        <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
      </div>
      {error && <p className="error-text">{error}</p>}
      {!data ? (
        <p>Loading…</p>
      ) : runs.length === 0 ? (
        <p className={s.empty}>No runs yet.</p>
      ) : (
        <div className={s.scrollX} style={{ minHeight: 'min-content' }}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>When</th>
                <th>Automation</th>
                <th>Started by</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <Fragment key={r._id}>
                  <tr className={`${s.clickRow} ${open === r._id ? s.selected : ''}`} onClick={() => setOpen(open === r._id ? null : r._id)}>
                    <td className={styles.muted} style={{ whiteSpace: 'nowrap' }}>
                      {whenSec(r.startedAt)}
                    </td>
                    <td>{r.name}</td>
                    <td className={styles.muted}>
                      {catalog?.triggers[r.trigger]?.label || r.trigger}
                      {r.ctx?.ip ? ` · ${r.ctx.ip}` : r.ctx?.number ? ` · INC-${r.ctx.number}` : ''}
                      {r.by && r.by !== 'SOC' ? ` · by ${r.by}` : ''}
                    </td>
                    <td>
                      <span className={`${s.pill} ${s[STATUS_CLASS[r.status]] || ''}`}>{r.status}</span>
                      {r.note && <div className={`${styles.muted} ${s.small}`}>{r.note}</div>}
                    </td>
                  </tr>
                  {open === r._id && (
                    <tr>
                      <td colSpan={4}>
                        <div className={s.panel} style={{ background: 'var(--surface)' }}>
                          <p className={`${styles.meta} ${a.ctx}`}>
                            Started with: <span className={styles.mono}>{JSON.stringify(r.ctx).slice(0, 400)}</span>
                          </p>
                          <RunSteps steps={r.steps} />
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default function Automations() {
  const soc = useSoc();
  const cat = usePoll('/soc/workflows/catalog', 3_600_000);
  const { data, error, refresh } = usePoll('/soc/workflows', 30_000);
  const [editing, setEditing] = useState(null); // null | {} (blank) | template | workflow
  const [choosing, setChoosing] = useState(false);
  const [deleting, setDeleting] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [lastRun, setLastRun] = useState(null);
  const catalog = cat.data;
  const workflows = data?.workflows || [];

  const act = async (fn) => {
    setBusy(true);
    setErr('');
    try {
      await fn();
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (editing && catalog) {
    return (
      <WorkflowBuilder
        catalog={catalog}
        initial={editing._id || editing.name ? editing : null}
        onCancel={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          refresh();
        }}
      />
    );
  }

  return (
    <>
      <div className={s.row}>
        <div>
          <strong>Automations</strong>
          <div className={`${styles.muted} ${s.small}`}>When something happens → steps run by themselves. Automations never trigger each other.</div>
        </div>
        <span className={s.spacer} />
        {soc.isAdmin && (
          <GlassButton variant="primary" onClick={() => setChoosing(!choosing)} disabled={!catalog}>
            <Icon name="plus" /> New automation
          </GlassButton>
        )}
      </div>
      {(error || cat.error || err) && <p className="error-text">{error || cat.error || err}</p>}

      {choosing && (
        <section className={s.panel}>
          <h4 className={s.panelTitle}>Start from…</h4>
          <div className={a.cards}>
            <button type="button" className={`${a.card} ${s.clickRow}`} style={{ textAlign: 'left', color: 'var(--text)' }} onClick={() => (setChoosing(false), setEditing({}))}>
              <strong>A blank automation</strong>
              <span className={a.flow}>Pick the trigger and steps yourself.</span>
            </button>
            {TEMPLATES.map((t) => (
              <button key={t.name} type="button" className={`${a.card} ${s.clickRow}`} style={{ textAlign: 'left', color: 'var(--text)' }} onClick={() => (setChoosing(false), setEditing(structuredClone(t)))}>
                <strong>{t.name}</strong>
                <span className={a.flow}>{t.description}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {!data ? (
        <p>Loading…</p>
      ) : workflows.length === 0 ? (
        <p className={s.empty}>{soc.isAdmin ? 'No automations yet — press "New automation" (the templates are a good start).' : 'No automations yet. Admins set them up here.'}</p>
      ) : (
        <div className={a.cards}>
          {workflows.map((w) => (
            <div key={w._id} className={`${a.card} ${w.enabled ? '' : a.cardOff}`}>
              <div className={s.row}>
                <strong>{w.name}</strong>
                <span className={s.spacer} />
                {soc.isAdmin ? (
                  <label className={s.checkLabel} title={w.enabled ? 'On — click to switch off' : 'Off — click to switch on'}>
                    <input type="checkbox" className={s.check} checked={w.enabled} disabled={busy} onChange={(e) => act(() => api.patch(`/soc/workflows/${w._id}`, { enabled: e.target.checked }))} />
                    {w.enabled ? 'On' : 'Off'}
                  </label>
                ) : (
                  <span className={`${s.pill} ${w.enabled ? s.pillOk : ''}`}>{w.enabled ? 'on' : 'off'}</span>
                )}
              </div>
              {w.description && <span className={`${styles.muted} ${s.small}`}>{w.description}</span>}
              <span className={a.flow}>{flow(w, catalog)}</span>
              <span className={`${styles.muted} ${s.small}`}>
                {w.stats?.runs || 0} run{w.stats?.runs === 1 ? '' : 's'}
                {w.stats?.failures ? ` · ${w.stats.failures} failed` : ''}
                {w.stats?.lastRunAt ? ` · last ${ago(w.stats.lastRunAt)} (${w.stats.lastStatus})` : ' · never ran'}
              </span>
              {soc.isAdmin && (
                <div className={s.row}>
                  <GlassButton variant="small" onClick={() => setEditing(w)} disabled={!catalog}>
                    <Icon name="edit" /> Edit
                  </GlassButton>
                  <GlassButton
                    variant="ghost"
                    disabled={busy}
                    title="Run it now for real, with the latest event of its kind"
                    onClick={() =>
                      act(async () => {
                        const r = await api.post(`/soc/workflows/${w._id}/run`);
                        setLastRun({ name: w.name, ...r });
                      })
                    }
                  >
                    <Icon name="play" /> Run now
                  </GlassButton>
                  <span className={s.spacer} />
                  <GlassButton variant="ghost" onClick={() => setDeleting(w)} aria-label={`Delete ${w.name}`} title="Delete">
                    <Icon name="trash" />
                  </GlassButton>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {lastRun && (
        <section className={s.panel}>
          <div className={s.row}>
            <h4 className={s.panelTitle} style={{ margin: 0 }}>
              “{lastRun.name}” ran: <span className={`${s.pill} ${s[STATUS_CLASS[lastRun.status]] || ''}`}>{lastRun.status}</span>
            </h4>
            <span className={s.spacer} />
            <GlassButton variant="ghost" onClick={() => setLastRun(null)} aria-label="Close">
              ✕
            </GlassButton>
          </div>
          {lastRun.note && <p className={styles.meta}>{lastRun.note}</p>}
          <RunSteps steps={lastRun.steps} />
        </section>
      )}

      <RunLog workflows={workflows} catalog={catalog} />

      {deleting && (
        <ConfirmPanel
          title={`Delete "${deleting.name}"?`}
          text="It stops running at once. Its run log stays for 30 days."
          busy={busy}
          error={err}
          onCancel={() => (setDeleting(null), setErr(''))}
          actions={[{ label: 'Delete', variant: 'danger', onClick: () => act(async () => (await api.del(`/soc/workflows/${deleting._id}`), setDeleting(null))) }]}
        />
      )}
    </>
  );
}
