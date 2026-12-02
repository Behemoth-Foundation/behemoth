/**
 * =============================================================================
 * apps/soc/WorkflowBuilder.jsx — Build / edit one automation (admins)
 * =============================================================================
 *   <WorkflowBuilder catalog={…} initial={workflow | template | null}
 *                    onSaved(wf) onCancel() />
 *
 * Laid out like Zapier, top to bottom:
 *   1. WHEN      the trigger (+ its settings for a schedule) and the fields
 *                it brings, shown as {{chips}} to copy into templates
 *   2. THEN      the steps, in order: actions, and "Filter — only continue
 *                if…" steps (field / comparison / value rows, all or any).
 *                A filter can check anything an earlier step found, e.g.
 *                abuse.score after "Look up the IP on AbuseIPDB".
 *   3. RESULT    "If it worked" steps and "If a step failed" steps (the
 *                failure's text is {{error}}, the step {{failedStep}})
 *   4. SETTINGS  cooldown per IP / incident, max runs per hour, on / off
 * Test = a dry run with the latest real event of that kind (look-ups run,
 * changes are only described) — shown under the builder. Save asks for a
 * 2FA code (an automation acts on its own from then on).
 * Every form comes from GET /api/soc/workflows/catalog (soc/workflows/
 * catalog.js), so the builder and the engine always agree.
 * =============================================================================
 */

import { useMemo, useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import { RunSteps } from './Automations.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';
import a from './Automations.module.css';

// Fields an action ADDS for the steps after it (catalog `as` → names).
const OUTPUT_FIELDS = {
  abuse: ['abuse.score', 'abuse.countryCode', 'abuse.countryName', 'abuse.isp', 'abuse.usageType', 'abuse.totalReports', 'abuse.isTor'],
  incident: ['incident.number', 'incidentId'],
};

const blankStep = (type, catalog) => {
  if (type === 'filter') return { type, params: { match: 'all', conditions: [{ field: '', op: 'eq', value: '' }] } };
  const params = {};
  for (const f of catalog.actions[type]?.params || []) if (f.default !== undefined) params[f.key] = f.default;
  return { type, params };
};

/** One parameter's input. */
function ParamField({ f, value, onChange, playbooks }) {
  if (f.type === 'select') {
    return (
      <GlassSelect className={s.select} value={value ?? f.default ?? ''} onChange={(e) => onChange(e.target.value)} aria-label={f.label}>
        {f.options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </GlassSelect>
    );
  }
  if (f.type === 'playbook') {
    return (
      <GlassSelect className={s.select} value={value || ''} onChange={(e) => onChange(e.target.value)} aria-label={f.label}>
        <option value="">Pick a playbook…</option>
        {playbooks.map((p) => (
          <option key={p._id} value={p._id}>
            {p.title}
          </option>
        ))}
      </GlassSelect>
    );
  }
  return (
    <input
      className={`${s.input} ${f.type === 'template' ? a.tpl : ''}`}
      type={f.type === 'number' ? 'number' : 'text'}
      min={f.min}
      max={f.max}
      value={value ?? ''}
      placeholder={f.placeholder || ''}
      onChange={(e) => onChange(f.type === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value)}
      aria-label={f.label}
    />
  );
}

/** A filter step's conditions. */
function FilterEditor({ params, onChange, fields, ops }) {
  const set = (i, patch) => onChange({ ...params, conditions: params.conditions.map((c, k) => (k === i ? { ...c, ...patch } : c)) });
  return (
    <div className={a.conds}>
      <div className={s.row}>
        <span className={s.small}>Continue only if</span>
        <GlassSelect className={s.select} value={params.match} onChange={(e) => onChange({ ...params, match: e.target.value })} aria-label="All or any">
          <option value="all">ALL of these match</option>
          <option value="any">ANY of these match</option>
        </GlassSelect>
      </div>
      {params.conditions.map((c, i) => (
        <div key={i} className={a.cond}>
          <input className={`${s.input} ${s.mono}`} list="wf-fields" value={c.field} placeholder="field, e.g. severity" onChange={(e) => set(i, { field: e.target.value })} aria-label="Field" />
          <GlassSelect className={s.select} value={c.op} onChange={(e) => set(i, { op: e.target.value })} aria-label="Comparison">
            {Object.entries(ops).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </GlassSelect>
          {!['exists', 'missing'].includes(c.op) && <input className={s.input} value={c.value} placeholder="value" onChange={(e) => set(i, { value: e.target.value })} aria-label="Value" />}
          <GlassButton variant="ghost" onClick={() => onChange({ ...params, conditions: params.conditions.filter((_, k) => k !== i) })} aria-label="Remove condition" disabled={params.conditions.length === 1}>
            ✕
          </GlassButton>
        </div>
      ))}
      <GlassButton variant="ghost" onClick={() => onChange({ ...params, conditions: [...params.conditions, { field: '', op: 'eq', value: '' }] })}>
        + condition
      </GlassButton>
      <datalist id="wf-fields">
        {fields.map((f) => (
          <option key={f} value={f} />
        ))}
      </datalist>
    </div>
  );
}

/** A list of steps (THEN / if it worked / if a step failed). */
function StepList({ title, hint, steps, onChange, catalog, playbooks, fieldsBefore, allowFilter = true }) {
  const move = (i, d) => {
    const n = [...steps];
    [n[i], n[i + d]] = [n[i + d], n[i]];
    onChange(n);
  };
  return (
    <section className={s.panel}>
      <h4 className={s.panelTitle}>{title}</h4>
      {hint && <p className={`${styles.muted} ${s.small}`} style={{ margin: 0 }}>{hint}</p>}
      {steps.map((st, i) => {
        const def = catalog.actions[st.type];
        return (
          <div key={i} className={a.step}>
            <div className={s.row}>
              <span className={a.num}>{i + 1}</span>
              <strong>{def?.label || st.type}</strong>
              <span className={s.spacer} />
              <GlassButton variant="ghost" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up">
                ↑
              </GlassButton>
              <GlassButton variant="ghost" onClick={() => move(i, 1)} disabled={i === steps.length - 1} aria-label="Move down">
                ↓
              </GlassButton>
              <GlassButton variant="ghost" onClick={() => onChange(steps.filter((_, k) => k !== i))} aria-label="Remove step">
                ✕
              </GlassButton>
            </div>
            {def?.help && <p className={`${styles.muted} ${s.small}`} style={{ margin: 0 }}>{def.help}</p>}
            {def?.needs?.length > 0 && <p className={`${styles.muted} ${s.small}`} style={{ margin: 0 }}>Needs: {def.needs.join(', ')} (fails when the event has none)</p>}
            {st.type === 'filter' ? (
              <FilterEditor params={st.params} ops={catalog.ops} fields={fieldsBefore(i)} onChange={(p) => onChange(steps.map((x, k) => (k === i ? { ...x, params: p } : x)))} />
            ) : (
              def?.params.map((f) => (
                <label key={f.key} className={s.label}>
                  {f.label}
                  <ParamField f={f} value={st.params[f.key]} playbooks={playbooks} onChange={(v) => onChange(steps.map((x, k) => (k === i ? { ...x, params: { ...x.params, [f.key]: v } } : x)))} />
                </label>
              ))
            )}
          </div>
        );
      })}
      <GlassSelect className={s.select} value="" onChange={(e) => e.target.value && onChange([...steps, blankStep(e.target.value, catalog)])} aria-label={`Add a step to ${title}`}>
        <option value="">+ Add a step…</option>
        {Object.entries(catalog.actions)
          .filter(([k]) => allowFilter || k !== 'filter')
          .map(([k, d]) => (
            <option key={k} value={k}>
              {d.label}
            </option>
          ))}
      </GlassSelect>
    </section>
  );
}

export default function WorkflowBuilder({ catalog, initial, onSaved, onCancel }) {
  const editing = Boolean(initial?._id);
  const [wf, setWf] = useState(() => ({
    name: initial?.name || '',
    description: initial?.description || '',
    enabled: initial ? initial.enabled !== false : true,
    trigger: initial?.trigger || { type: 'alert.new', config: {} },
    steps: initial?.steps || [],
    onSuccess: initial?.onSuccess || [],
    onFailure: initial?.onFailure || [],
    cooldownMinutes: initial?.cooldownMinutes ?? 60,
    maxPerHour: initial?.maxPerHour ?? 30,
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [test, setTest] = useState(null);
  const pbs = usePoll('/soc/playbooks', 300_000);
  const playbooks = pbs.data?.playbooks || [];
  const set = (patch) => setWf((w) => ({ ...w, ...patch }));
  const trig = catalog.triggers[wf.trigger.type];

  // Fields usable at step i: the trigger's + whatever earlier steps add.
  const triggerFields = useMemo(() => Object.keys(trig?.fields || {}), [trig]);
  const fieldsBefore = (list, extra = []) => (i) => {
    const out = [...triggerFields, ...extra];
    list.slice(0, i).forEach((st) => out.push(...(OUTPUT_FIELDS[catalog.actions[st.type]?.as] || [])));
    return [...new Set(out)];
  };

  const body = () => ({ ...wf, ...(editing ? { baseVersion: initial.version } : {}) });

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      onSaved(editing ? await api.put(`/soc/workflows/${initial._id}`, body()) : await api.post('/soc/workflows', body()));
    } catch (e) {
      if (!e.cancelled) setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const runTest = async () => {
    setBusy(true);
    setError('');
    setTest(null);
    try {
      setTest(await api.post('/soc/workflows/test', { workflow: wf }));
    } catch (e) {
      if (!e.cancelled) setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={a.builder}>
      <div className={s.row}>
        <strong>{editing ? `Editing "${initial.name}"` : 'New automation'}</strong>
        <span className={s.spacer} />
        <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </GlassButton>
        <GlassButton variant="small" onClick={runTest} disabled={busy} title="Dry run with the latest real event — nothing is changed">
          Test
        </GlassButton>
        <GlassButton variant="primary" onClick={save} disabled={busy || !wf.name.trim()}>
          {busy ? 'Working…' : 'Save'}
        </GlassButton>
      </div>
      {error && <p className={s.warnBox}>{error}</p>}

      <label className={s.label}>
        Name
        <input className={s.input} value={wf.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Block known-bad SSH guessers" />
      </label>
      <label className={s.label}>
        Description (optional)
        <input className={s.input} value={wf.description} maxLength={500} onChange={(e) => set({ description: e.target.value })} placeholder="What it's for" />
      </label>

      <section className={s.panel}>
        <h4 className={s.panelTitle}>When…</h4>
        <GlassSelect className={s.select} value={wf.trigger.type} onChange={(e) => set({ trigger: { type: e.target.value, config: {} } })} aria-label="Trigger">
          {Object.entries(catalog.triggers).map(([k, t]) => (
            <option key={k} value={k}>
              {t.label}
            </option>
          ))}
        </GlassSelect>
        {trig?.help && <p className={`${styles.muted} ${s.small}`} style={{ margin: 0 }}>{trig.help}</p>}
        {trig?.config.map((f) => (
          <label key={f.key} className={s.label}>
            {f.label}
            <ParamField f={f} value={wf.trigger.config?.[f.key]} playbooks={[]} onChange={(v) => set({ trigger: { ...wf.trigger, config: { ...wf.trigger.config, [f.key]: v } } })} />
          </label>
        ))}
        <div className={a.chips}>
          <span className={`${styles.muted} ${s.small}`}>Fields you can use:</span>
          {Object.entries(trig?.fields || {}).map(([k, d]) => (
            <code key={k} className={a.chip} title={d}>{`{{${k}}}`}</code>
          ))}
        </div>
      </section>

      <StepList title="Then…" hint="Runs top to bottom. A filter that doesn't match — or a step with nothing to do (already blocked, private address…) — ends the run quietly." steps={wf.steps} onChange={(steps) => set({ steps })} catalog={catalog} playbooks={playbooks} fieldsBefore={fieldsBefore(wf.steps)} />
      <StepList title="If it worked…" steps={wf.onSuccess} onChange={(onSuccess) => set({ onSuccess })} catalog={catalog} playbooks={playbooks} fieldsBefore={fieldsBefore(wf.steps)} allowFilter={false} />
      <StepList title="If a step failed…" hint="{{error}} = what went wrong, {{failedStep}} = which step." steps={wf.onFailure} onChange={(onFailure) => set({ onFailure })} catalog={catalog} playbooks={playbooks} fieldsBefore={fieldsBefore(wf.steps, ['error', 'failedStep'])} allowFilter={false} />

      <section className={s.panel}>
        <h4 className={s.panelTitle}>Settings</h4>
        <div className={s.row}>
          <label className={s.label}>
            Cooldown (minutes) — once per IP / incident within this
            <input className={s.input} type="number" min={0} max={10080} value={wf.cooldownMinutes} onChange={(e) => set({ cooldownMinutes: e.target.value })} />
          </label>
          <label className={s.label}>
            Max runs per hour
            <input className={s.input} type="number" min={1} max={500} value={wf.maxPerHour} onChange={(e) => set({ maxPerHour: e.target.value })} />
          </label>
        </div>
        <label className={s.checkLabel}>
          <input type="checkbox" className={s.check} checked={wf.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          On
        </label>
      </section>

      {test && (
        <section className={s.panel}>
          <h4 className={s.panelTitle}>Test result (nothing was changed)</h4>
          <p className={`${styles.meta} ${a.ctx}`}>
            Started with: <span className={styles.mono}>{JSON.stringify(test.ctx).slice(0, 300)}</span>
          </p>
          {test.note && <p className={styles.meta}>{test.note}</p>}
          <RunSteps steps={test.steps} />
        </section>
      )}
    </div>
  );
}
