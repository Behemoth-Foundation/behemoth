/**
 * =============================================================================
 * apps/soc/Incidents.jsx — SOC → Incidents (cases)
 * =============================================================================
 * List (open / closed / all) → click one for the case:
 *   status (new → investigating → resolved | false positive), owner,
 *   severity, what it's about (an IP gets Block / Unblock buttons), its
 *   alerts, the blocks on that address, the playbook checklists (ticked
 *   steps are written to the timeline), and the timeline with notes.
 * The SOC opens incidents by itself for high / critical alerts; playbooks
 * linked to an alert's rule are added by themselves (soc/playbooks.js).
 * Server: GET /api/soc/incidents, GET/PATCH /incidents/:id,
 *         POST /incidents/:id/notes, GET /people,
 *         POST/DELETE /incidents/:id/playbooks(/:pbId), PATCH …/steps/:i
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import { useSoc, Sev, Entity, Targets, BlockDialog, doUnblock, ago, when, SEVERITIES } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';
import p from './Playbooks.module.css';

const STATUS_TEXT = { new: 'New', investigating: 'Investigating', resolved: 'Resolved', false_positive: 'False positive' };

/**
 * The playbooks on this incident: progress bar + tickable steps, "Open"
 * (the whole playbook in the Playbooks tab), remove, and "Add playbook".
 * Steps can only be ticked while the incident is open.
 */
function PlaybookChecklists({ inc, onChange }) {
  const soc = useSoc();
  const all = usePoll('/soc/playbooks', 300_000);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [adding, setAdding] = useState('');
  const open = inc.status === 'new' || inc.status === 'investigating';
  const attached = inc.playbooks || [];
  const available = (all.data?.playbooks || []).filter((x) => x.enabled !== false && !attached.some((a) => String(a.playbookId) === String(x._id)));

  const call = async (fn) => {
    setBusy(true);
    setErr('');
    try {
      onChange(await fn());
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (!attached.length && !(soc.canWrite && available.length)) return null;
  return (
    <section className={s.panel}>
      <h3 className={s.panelTitle}>Playbooks</h3>
      {err && <p className="error-text">{err}</p>}
      {attached.map((pb) => {
        const done = pb.steps.filter((x) => x.done).length;
        return (
          <div key={pb.playbookId} style={{ display: 'grid', gap: 6 }}>
            <div className={s.row}>
              <strong>{pb.title}</strong>
              <span className={`${styles.muted} ${s.small}`}>
                v{pb.version} · added by {pb.attachedBy} {ago(pb.attachedAt)} · {done}/{pb.steps.length} done
              </span>
              <span className={s.spacer} />
              <GlassButton variant="ghost" onClick={() => soc.go('Playbooks', { id: String(pb.playbookId) })}>
                Open →
              </GlassButton>
              {soc.canWrite && (
                <GlassButton variant="ghost" disabled={busy} onClick={() => call(() => api.del(`/soc/incidents/${inc._id}/playbooks/${pb.playbookId}`))} aria-label={`Remove ${pb.title}`} title="Remove from this incident">
                  ✕
                </GlassButton>
              )}
            </div>
            {pb.steps.length > 0 && (
              <div className={p.progress} aria-hidden="true">
                <span style={{ width: `${Math.round((done / pb.steps.length) * 100)}%` }} />
              </div>
            )}
            {pb.steps.length === 0 ? (
              <p className={s.empty}>This playbook has no checklist items — open it for the instructions.</p>
            ) : (
              <ul className={p.steps}>
                {pb.steps.map((st, i) => (
                  <li key={i} className={`${p.step} ${st.done ? p.stepDone : ''}`} style={{ paddingLeft: 6 + (st.depth || 0) * 18 }}>
                    <input
                      type="checkbox"
                      className={s.check}
                      checked={Boolean(st.done)}
                      disabled={!soc.canWrite || !open || busy}
                      onChange={(e) => call(() => api.patch(`/soc/incidents/${inc._id}/playbooks/${pb.playbookId}/steps/${i}`, { done: e.target.checked }))}
                      aria-label={st.text}
                    />
                    <span className={p.stepText}>{st.text}</span>
                    {st.done && st.by && (
                      <span className={p.stepBy}>
                        {st.by} · {ago(st.at)}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
      {soc.canWrite && available.length > 0 && (
        <div className={s.row}>
          <GlassSelect className={s.select} value={adding} onChange={(e) => setAdding(e.target.value)} aria-label="Playbook to add">
            <option value="">Add a playbook…</option>
            {available.map((x) => (
              <option key={x._id} value={x._id}>
                {x.title} ({x.steps} steps)
              </option>
            ))}
          </GlassSelect>
          <GlassButton
            variant="small"
            disabled={!adding || busy}
            onClick={() =>
              call(async () => {
                const r = await api.post(`/soc/incidents/${inc._id}/playbooks`, { playbookId: adding });
                setAdding('');
                return r;
              })
            }
          >
            Add
          </GlassButton>
        </div>
      )}
    </section>
  );
}

function Case({ id, onBack }) {
  const soc = useSoc();
  const { data, error, refresh } = usePoll(`/soc/incidents/${id}`, 15_000);
  const people = usePoll('/soc/people', 300_000);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [blocking, setBlocking] = useState(false);
  const [unblocking, setUnblocking] = useState(false);

  const save = async (patch) => {
    setBusy(true);
    setErr('');
    try {
      await api.patch(`/soc/incidents/${id}`, patch);
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  const addNote = async (e) => {
    e.preventDefault();
    if (!note.trim()) return;
    setBusy(true);
    setErr('');
    try {
      await api.post(`/soc/incidents/${id}/notes`, { text: note });
      setNote('');
      refresh();
    } catch (e2) {
      if (!e2.cancelled) setErr(e2.message);
    } finally {
      setBusy(false);
    }
  };

  if (error && !data) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;
  const isIp = data.entity?.kind === 'ip';
  const activeBlock = data.actions?.find((a) => a.kind === 'block' && a.active);
  const ro = !soc.canWrite;

  return (
    <>
      <div className={s.row}>
        <GlassButton variant="ghost" onClick={onBack}>
          ← All incidents
        </GlassButton>
        <span className={s.spacer} />
        <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
      </div>

      <section className={s.panel}>
        <div className={s.row}>
          <h3 style={{ margin: 0, fontSize: 17 }}>
            INC-{data.number} · {data.title}
          </h3>
          <Sev s={data.severity} />
        </div>
        <p className={styles.meta}>
          Opened {when(data.createdAt)} · updated {ago(data.updatedAt)}
          {data.resolvedAt && ` · closed ${when(data.resolvedAt)}`}
        </p>
        <div className={s.row}>
          <label className={s.label}>
            Status
            <GlassSelect className={s.select} value={data.status} disabled={ro || busy} onChange={(e) => save({ status: e.target.value })}>
              {Object.entries(STATUS_TEXT).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </GlassSelect>
          </label>
          <label className={s.label}>
            Owner
            <GlassSelect className={s.select} value={data.assignee || ''} disabled={ro || busy} onChange={(e) => save({ assignee: e.target.value || null })}>
              <option value="">Nobody</option>
              {(people.data?.people || []).map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </GlassSelect>
          </label>
          <label className={s.label}>
            Severity
            <GlassSelect className={s.select} value={data.severity} disabled={ro || busy} onChange={(e) => save({ severity: e.target.value })}>
              {SEVERITIES.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </GlassSelect>
          </label>
          <label className={s.label}>
            About
            <span style={{ minHeight: 34, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Entity entity={data.entity} />
              <Targets apps={data.apps} />
              {isIp &&
                soc.canWrite &&
                (activeBlock ? (
                  <GlassButton variant="small" onClick={() => setUnblocking(true)}>
                    Unblock
                  </GlassButton>
                ) : (
                  <GlassButton variant="small" onClick={() => setBlocking(true)}>
                    <Icon name="ban" /> Block
                  </GlassButton>
                ))}
            </span>
          </label>
        </div>
        {activeBlock && (
          <p className={styles.meta}>
            Blocked in {activeBlock.okTargets.map((t) => (t === 'app' ? 'app block list' : 'UFW')).join(' + ')} by {activeBlock.by} {ago(activeBlock.t)}
            {activeBlock.expiresAt ? ` · ends ${when(activeBlock.expiresAt)}` : ' · until unblocked'}
          </p>
        )}
        {err && <p className="error-text">{err}</p>}
      </section>

      <PlaybookChecklists inc={data} onChange={() => refresh()} />

      <section className={s.panel}>
        <h3 className={s.panelTitle}>Alerts ({data.alerts.length})</h3>
        <div className={s.scrollX}>
          <table className={styles.table}>
            <tbody>
              {data.alerts.map((a) => (
                <tr key={a._id}>
                  <td>
                    <Sev s={a.severity} />
                  </td>
                  <td>
                    <strong>{a.title}</strong>
                    <div className={styles.muted}>{a.message}</div>
                  </td>
                  <td className={styles.num}>{a.count}×</td>
                  <td className={styles.muted}>{ago(a.lastSeen)}</td>
                  <td>
                    <span className={s.pill}>{a.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className={s.panel}>
        <h3 className={s.panelTitle}>Timeline</h3>
        <ol className={s.timeline}>
          {[...data.timeline].reverse().map((t, i) => (
            <li key={i} className={s[`tl_${t.kind}`]}>
              <span className={s.tlWhen}>{when(t.t)}</span>
              <span className={s.tlBody}>
                <span className={s.tlBy}>{t.by}</span>
                {t.text}
              </span>
            </li>
          ))}
        </ol>
        {soc.canWrite && (
          <form onSubmit={addNote} style={{ display: 'grid', gap: 8 }}>
            <textarea className={s.note} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note — what you checked, what you did…" aria-label="Note" maxLength={4000} />
            <div className={s.row}>
              <span className={s.spacer} />
              <GlassButton type="submit" variant="small" disabled={busy || !note.trim()}>
                Add note
              </GlassButton>
            </div>
          </form>
        )}
      </section>

      {blocking && (
        <BlockDialog
          ip={data.entity.value}
          incidentId={id}
          onCancel={() => setBlocking(false)}
          onDone={() => {
            setBlocking(false);
            refresh();
          }}
        />
      )}
      {unblocking && (
        <ConfirmPanel
          title={`Unblock ${data.entity.value}?`}
          text="It can reach your apps and the server again straight away."
          busy={busy}
          error={err}
          onCancel={() => setUnblocking(false)}
          actions={[
            {
              label: 'Unblock',
              variant: 'danger',
              onClick: async () => {
                setBusy(true);
                try {
                  await doUnblock(data.entity.value);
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
    </>
  );
}

export default function Incidents({ openId, onOpen }) {
  const [status, setStatus] = useState('open');
  const { data, error, refresh } = usePoll(`/soc/incidents?status=${status}`, 20_000);
  useEffect(() => {
    if (!openId) refresh();
  }, [openId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (openId) return <Case id={openId} onBack={() => onOpen(null)} />;
  const list = data?.incidents || [];

  return (
    <>
      <div className={s.row}>
        <GlassSelect className={s.select} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="open">Open</option>
          <option value="closed">Closed</option>
          <option value="all">All</option>
        </GlassSelect>
        <span className={s.spacer} />
        <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
          <Icon name="refresh" />
        </GlassButton>
      </div>
      {error && <p className="error-text">{error}</p>}
      {!data ? (
        <p>Loading…</p>
      ) : list.length === 0 ? (
        <p className={s.empty}>{status === 'open' ? 'No open incidents.' : 'No incidents.'}</p>
      ) : (
        <div className={s.scrollX}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>#</th>
                <th>Severity</th>
                <th>Incident</th>
                <th>Target</th>
                <th>Status</th>
                <th>Owner</th>
                <th className={styles.num}>Alerts</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {list.map((i) => (
                <tr key={i._id} className={s.clickRow} onClick={() => onOpen(i._id)}>
                  <td className={styles.mono}>INC-{i.number}</td>
                  <td>
                    <Sev s={i.severity} />
                  </td>
                  <td>{i.title}</td>
                  <td>
                    <Targets apps={i.apps} />
                  </td>
                  <td>
                    <span className={`${s.pill} ${i.status === 'new' ? s.pillBad : i.status === 'resolved' ? s.pillOk : ''}`}>{STATUS_TEXT[i.status]}</span>
                  </td>
                  <td className={styles.muted}>{i.assignee || '—'}</td>
                  <td className={styles.num}>{i.alertIds?.length || 0}</td>
                  <td className={styles.muted}>{ago(i.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
