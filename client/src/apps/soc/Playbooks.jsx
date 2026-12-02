/**
 * =============================================================================
 * apps/soc/Playbooks.jsx — SOC → Playbooks
 * =============================================================================
 * Left:  every playbook (search by title / summary / linked rule), with how
 *        many checklist steps it has and which rules it's linked to.
 *        Admins: "New playbook".
 * Right: the chosen playbook, rendered (PlaybookEditor.jsx → PlaybookDoc),
 *        who saved which version. Admins: Edit / Delete.
 * Edit:  title, one-line summary, linked detection rules (alerts from those
 *        rules put this playbook on their incident automatically), on / off,
 *        and the text in the Markdown rich-text editor. Save = a new version;
 *        if someone else saved meanwhile the server refuses (409) and says so
 *        — nothing is overwritten.
 * Checklist items ("[ ] …") become the steps people tick on an incident
 * (Incidents.jsx → PlaybookChecklists).
 * Server: GET/POST /api/soc/playbooks, GET/PUT/DELETE /playbooks/:id,
 *         GET /playbooks/:id/versions, GET /rules (the rule names)
 * =============================================================================
 */

import { useEffect, useMemo, useState } from 'react';
import { GlassTextField } from 'glassparency';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import PlaybookEditor, { PlaybookDoc } from './PlaybookEditor.jsx';
import { useSoc, ago, when } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';
import p from './Playbooks.module.css';

const TEMPLATE = `## When to use it

Describe what this playbook is for (which alerts, what it looks like).

## Steps

- [ ] Open the IP panel and check the address on AbuseIPDB
- [ ] Check whether anyone signed in from it
- [ ] Block it if it isn't one of ours
- [ ] Write what you found in the incident notes

## Notes

Anything people should know (who to call, links, commands).
`;

/** Edit / create form. `pb` = null for a new playbook. */
function EditForm({ pb, rules, onSaved, onCancel }) {
  const [title, setTitle] = useState(pb?.title || '');
  const [summary, setSummary] = useState(pb?.summary || '');
  const [linked, setLinked] = useState(() => new Set(pb?.rules || []));
  const [enabled, setEnabled] = useState(pb ? pb.enabled !== false : true);
  const [markdown, setMarkdown] = useState(pb ? pb.markdown : TEMPLATE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const toggle = (id) =>
    setLinked((cur) => {
      const n = new Set(cur);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    const body = { title, summary, markdown, rules: [...linked], enabled };
    try {
      const saved = pb ? await api.put(`/soc/playbooks/${pb._id}`, { ...body, baseVersion: pb.version }) : await api.post('/soc/playbooks', body);
      onSaved(saved);
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className={p.main} onSubmit={save}>
      <div className={s.row}>
        <strong>{pb ? `Editing "${pb.title}" (v${pb.version})` : 'New playbook'}</strong>
        <span className={s.spacer} />
        <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </GlassButton>
        <GlassButton variant="primary" type="submit" disabled={busy || !title.trim()}>
          {busy ? 'Saving…' : 'Save'}
        </GlassButton>
      </div>
      {error && <p className={s.warnBox}>{error}</p>}
      <label className={s.label}>
        Title
        <input className={s.input} value={title} maxLength={150} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. SSH password guessing" autoFocus={!pb} />
      </label>
      <label className={s.label}>
        Summary (one line, shown in the list)
        <input className={s.input} value={summary} maxLength={300} onChange={(e) => setSummary(e.target.value)} placeholder="What it's for" />
      </label>
      <div className={s.label}>
        Linked rules — an alert from one of these puts this playbook on its incident by itself
        <div className={p.rules}>
          {rules.map((r) => (
            <label key={r.id} className={s.checkLabel} title={r.description}>
              <input type="checkbox" className={s.check} checked={linked.has(r.id)} onChange={() => toggle(r.id)} />
              {r.title}
            </label>
          ))}
        </div>
      </div>
      <label className={s.checkLabel}>
        <input type="checkbox" className={s.check} checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        On (off = kept, but never added to incidents)
      </label>
      <PlaybookEditor value={markdown} onChange={setMarkdown} />
      <p className={`${styles.muted} ${s.small}`} style={{ margin: 0 }}>
        Checklist items (☑ button, or type “[ ] ” at the start of a line) become the steps people tick off on an incident.
      </p>
    </form>
  );
}

/** One playbook, read-only (+ admin buttons). */
function View({ id, rulesById, onEdit, onDeleted }) {
  const soc = useSoc();
  const { data, error } = usePoll(`/soc/playbooks/${id}`, 60_000);
  const versions = usePoll(`/soc/playbooks/${id}/versions`, 300_000);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  if (error) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;
  return (
    <div className={p.main}>
      <div className={s.row}>
        <div>
          <h3 style={{ margin: 0, fontSize: 18 }}>
            {data.title} {data.enabled === false && <span className={s.pill}>off</span>}
          </h3>
          {data.summary && <div className={styles.muted}>{data.summary}</div>}
        </div>
        <span className={s.spacer} />
        {soc.isAdmin && (
          <>
            <GlassButton variant="small" onClick={() => onEdit(data)}>
              <Icon name="edit" /> Edit
            </GlassButton>
            <GlassButton variant="ghost" onClick={() => setDeleting(true)} aria-label="Delete playbook" title="Delete">
              <Icon name="trash" />
            </GlassButton>
          </>
        )}
      </div>
      <p className={styles.meta}>
        v{data.version} · saved by {data.updatedBy} {ago(data.updatedAt)} · {data.steps.length} checklist step{data.steps.length === 1 ? '' : 's'}
      </p>
      {data.rules?.length > 0 && (
        <div className={s.row}>
          <span className={`${styles.muted} ${s.small}`}>Added automatically for:</span>
          {data.rules.map((r) => (
            <span key={r} className={s.pill} title={r}>
              {rulesById[r]?.title || r}
            </span>
          ))}
        </div>
      )}
      <section className={s.panel}>
        <PlaybookDoc markdown={data.markdown} />
      </section>
      {versions.data?.versions?.length > 1 && (
        <details>
          <summary className={`${styles.muted} ${s.small}`}>History ({versions.data.versions.length} versions)</summary>
          <table className={styles.table}>
            <tbody>
              {versions.data.versions.map((v) => (
                <tr key={v._id}>
                  <td>v{v.version}</td>
                  <td>{v.title}</td>
                  <td>{v.by}</td>
                  <td className={styles.muted}>{when(v.at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      {deleting && (
        <ConfirmPanel
          title={`Delete "${data.title}"?`}
          text="Incidents that already have its checklist keep it. Its version history stays in the database."
          busy={busy}
          error={err}
          onCancel={() => (setDeleting(false), setErr(''))}
          actions={[
            {
              label: 'Delete',
              variant: 'danger',
              onClick: async () => {
                setBusy(true);
                setErr('');
                try {
                  await api.del(`/soc/playbooks/${id}`);
                  setDeleting(false);
                  onDeleted();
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

export default function Playbooks({ filters = {} }) {
  const soc = useSoc();
  const { data, error, refresh } = usePoll('/soc/playbooks', 60_000);
  const rulesPoll = usePoll('/soc/rules', 600_000);
  const [selected, setSelected] = useState(filters.id || null);
  const [editing, setEditing] = useState(null); // null | 'new' | playbook
  const [q, setQ] = useState('');

  // Jumped here from an incident ("open playbook") → show that one.
  useEffect(() => {
    if (filters.id) setSelected(filters.id);
  }, [filters.id]);

  const rules = rulesPoll.data?.rules || [];
  const rulesById = useMemo(() => Object.fromEntries(rules.map((r) => [r.id, r])), [rules]);
  const list = useMemo(() => {
    const all = data?.playbooks || [];
    const n = q.trim().toLowerCase();
    return n ? all.filter((x) => `${x.title} ${x.summary} ${(x.rules || []).map((r) => rulesById[r]?.title || r).join(' ')}`.toLowerCase().includes(n)) : all;
  }, [data, q, rulesById]);

  // Nothing chosen yet → the first one.
  useEffect(() => {
    if (!selected && !editing && list.length) setSelected(list[0]._id);
  }, [selected, editing, list]);

  return (
    <div className={p.layout}>
      <div className={p.list}>
        <div className={s.row}>
          <GlassTextField className={`glass-field ${s.field}`} icon={<Icon name="search" />} clearable type="search" placeholder="Search playbooks" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search playbooks" />
        </div>
        {soc.isAdmin && (
          <GlassButton variant="small" onClick={() => setEditing('new')} disabled={Boolean(editing)}>
            <Icon name="plus" /> New playbook
          </GlassButton>
        )}
        {error && <p className="error-text">{error}</p>}
        {!data ? (
          <p>Loading…</p>
        ) : list.length === 0 ? (
          <p className={s.empty}>{q ? 'No playbooks match.' : soc.isAdmin ? 'No playbooks yet — write the first one.' : 'No playbooks yet. Admins write them here.'}</p>
        ) : (
          list.map((x) => (
            <button
              key={x._id}
              type="button"
              className={`${p.item} ${selected === x._id && editing !== 'new' ? p.itemOn : ''} ${x.enabled === false ? p.off : ''}`}
              onClick={() => !editing && setSelected(x._id)}
              disabled={Boolean(editing)}
            >
              <span className={p.itemTitle}>{x.title}</span>
              {x.summary && <span className={p.itemMeta}>{x.summary}</span>}
              <span className={p.itemMeta}>
                {x.steps} step{x.steps === 1 ? '' : 's'}
                {x.rules?.length ? ` · ${x.rules.length} linked rule${x.rules.length === 1 ? '' : 's'}` : ''}
                {x.enabled === false ? ' · off' : ''}
              </span>
            </button>
          ))
        )}
      </div>

      {editing ? (
        <EditForm
          key={editing === 'new' ? 'new' : `${editing._id}:${editing.version}`}
          pb={editing === 'new' ? null : editing}
          rules={rules}
          onCancel={() => setEditing(null)}
          onSaved={(pb) => {
            setEditing(null);
            setSelected(pb._id);
            refresh();
          }}
        />
      ) : selected ? (
        <View
          key={selected}
          id={selected}
          rulesById={rulesById}
          onEdit={(pb) => setEditing(pb)}
          onDeleted={() => {
            setSelected(null);
            refresh();
          }}
        />
      ) : (
        <p className={s.empty}>Pick a playbook.</p>
      )}
    </div>
  );
}
