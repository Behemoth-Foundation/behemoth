/**
 * =============================================================================
 * apps/settings/Notifications.jsx — Settings → Notifications
 * =============================================================================
 * Channels  WHERE messages go: email, Slack, Teams, Discord, Telegram, ntfy,
 *           Pushover, SMS (Twilio), signed webhook. Each has a Test button.
 *           Secrets are typed once and never shown again ("set" — leave the
 *           field empty to keep it).
 * Rules     WHAT goes where: which events (alerts, sites down, deploys,
 *           agents, sign-ins…), from what severity up, to which channels,
 *           at once or as a daily / weekly digest.
 * Settings  (admins) the shared email server, quiet hours, how often the
 *           same thing may repeat, when digests go out.
 * Recent    the last 50 messages: sent, waiting (retry / quiet hours) or
 *           failed, with why.
 * SHARED channels and rules are for admins (a 2FA code — lib/api.js asks).
 * Everyone can keep PERSONAL ones ("just for me") — their own email, ntfy,
 * Pushover or Telegram.
 * Server: /api/notify (routes/notify.js → src/notify/)
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import s from '../soc/soc.module.css';
import styles from './Settings.module.css';

const SEV_LABEL = { info: 'Everything', low: 'Low and up', medium: 'Medium and up', high: 'High and up', critical: 'Critical only' };
const DELIVERY = { instant: 'Right away', daily: 'Daily digest', weekly: 'Weekly digest' };
const STATUS = { sent: 'sent', pending: 'waiting', failed: 'failed' };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const when = (d) => (d ? new Date(d).toLocaleString() : '');

// -----------------------------------------------------------------------------
// Add / edit a channel
// -----------------------------------------------------------------------------
function ChannelForm({ data, initial, onDone, onCancel }) {
  const types = data.types;
  const [type, setType] = useState(initial?.type || (data.isAdmin ? 'slack' : 'ntfy'));
  const [name, setName] = useState(initial?.name || '');
  const [cfg, setCfg] = useState({ ...(initial?.config || {}) });
  const [personal, setPersonal] = useState(initial ? Boolean(initial.owner) : !data.isAdmin);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState(null); // a webhook secret shown once
  const def = types[type];
  // Personal channels: only the types allowed for them.
  const typeChoices = Object.entries(types).filter(([, t]) => !personal || t.personal);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { name, type, config: cfg, personal };
      const r = initial ? await api.put(`/notify/channels/${initial.id}`, body) : await api.post('/notify/channels', body);
      if (r.secret) setMade(r.secret);
      else onDone();
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (made) {
    return (
      <div className={s.dialogWrap}>
        <div className={s.dialog} role="dialog" aria-modal="true" aria-labelledby="nc-made">
          <h3 id="nc-made">Webhook signing secret</h3>
          <p className={styles.note}>Shown only now. Your receiver checks each request with it (Standard Webhooks — any of its libraries works):</p>
          <code className={styles.mono} style={{ wordBreak: 'break-all' }}>{made}</code>
          <div className={s.row}>
            <span className={s.spacer} />
            <GlassButton variant="primary" onClick={onDone}>
              Done
            </GlassButton>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="nc-title">
        <h3 id="nc-title">{initial ? `Edit "${initial.name}"` : 'Add a channel'}</h3>
        {data.isAdmin && !initial && (
          <label className={s.checkLabel}>
            <input type="checkbox" className={s.check} checked={personal} onChange={(e) => setPersonal(e.target.checked)} />
            Just for me (a personal channel — not shared with the team)
          </label>
        )}
        <label className={s.label}>
          Type
          <select className={s.input} value={type} disabled={Boolean(initial)} onChange={(e) => (setType(e.target.value), setCfg({}))}>
            {typeChoices.map(([k, t]) => (
              <option key={k} value={k}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        <label className={s.label}>
          Name
          <input className={s.input} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder={`e.g. Ops ${def?.label || ''}`} autoFocus />
        </label>
        {def?.fields
          .filter((f) => !(personal && f.adminOnly))
          .map((f) =>
            f.type === 'boolean' ? (
              <label key={f.key} className={s.checkLabel}>
                <input type="checkbox" className={s.check} checked={Boolean(cfg[f.key])} onChange={(e) => setCfg({ ...cfg, [f.key]: e.target.checked })} />
                {f.label}
              </label>
            ) : (
              <label key={f.key} className={s.label}>
                {f.label}
                {f.secret && initial?.secretsSet?.includes(f.key) ? ' (set — empty keeps it)' : ''}
                <input
                  className={`${s.input} ${s.mono}`}
                  type={f.secret ? 'password' : 'text'}
                  autoComplete="off"
                  value={cfg[f.key] ?? ''}
                  placeholder={f.placeholder || ''}
                  onChange={(e) => setCfg({ ...cfg, [f.key]: e.target.value })}
                />
              </label>
            ),
          )}
        {type === 'email' && !cfg.host && <p className={styles.note}>Sent through the shared email server (Settings → Notifications → Email server){data.isAdmin ? ' — or fill in a server of its own.' : '.'}</p>}
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy || !name.trim()}>
            {busy ? 'Checking…' : 'Save'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

// -----------------------------------------------------------------------------
// Add / edit a rule
// -----------------------------------------------------------------------------
function RuleForm({ data, initial, onDone, onCancel }) {
  const [personal, setPersonal] = useState(initial ? Boolean(initial.owner) : !data.isAdmin);
  const [f, setF] = useState(() => ({ name: initial?.name || '', events: initial?.events || [], minSeverity: initial?.minSeverity || 'medium', channels: initial?.channels || [], delivery: initial?.delivery || 'instant' }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // A shared rule uses shared channels; a personal one, your own.
  const channels = data.channels.filter((c) => Boolean(c.owner) === personal);
  const toggle = (k, v) => setF((x) => ({ ...x, [k]: x[k].includes(v) ? x[k].filter((y) => y !== v) : [...x[k], v] }));

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { ...f, personal };
      if (initial) await api.put(`/notify/rules/${initial.id}`, body);
      else await api.post('/notify/rules', body);
      onDone();
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="nr-title">
        <h3 id="nr-title">{initial ? `Edit "${initial.name}"` : 'Add a rule'}</h3>
        {data.isAdmin && !initial && (
          <label className={s.checkLabel}>
            <input type="checkbox" className={s.check} checked={personal} onChange={(e) => (setPersonal(e.target.checked), setF((x) => ({ ...x, channels: [] })))} />
            Just for me (uses my personal channels)
          </label>
        )}
        <label className={s.label}>
          Name
          <input className={s.input} value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Outages to the on-call phone" autoFocus />
        </label>
        <fieldset className={s.label} style={{ border: 0, padding: 0, margin: 0 }}>
          <legend>Tell me about</legend>
          <label className={s.checkLabel}>
            <input type="checkbox" className={s.check} checked={f.events.includes('*')} onChange={() => toggle('events', '*')} />
            Everything (now and anything added later)
          </label>
          {!f.events.includes('*') &&
            data.events.map((ev) => (
              <label key={ev.id} className={s.checkLabel}>
                <input type="checkbox" className={s.check} checked={f.events.includes(ev.id)} onChange={() => toggle('events', ev.id)} />
                {ev.label}
              </label>
            ))}
        </fieldset>
        <div className={s.row}>
          <label className={s.label}>
            How serious
            <select className={s.input} value={f.minSeverity} onChange={(e) => setF({ ...f, minSeverity: e.target.value })}>
              {data.severities.map((v) => (
                <option key={v} value={v}>
                  {SEV_LABEL[v]}
                </option>
              ))}
            </select>
          </label>
          <label className={s.label}>
            When
            <select className={s.input} value={f.delivery} onChange={(e) => setF({ ...f, delivery: e.target.value })}>
              {Object.entries(DELIVERY).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>
        <fieldset className={s.label} style={{ border: 0, padding: 0, margin: 0 }}>
          <legend>Send to</legend>
          {channels.length === 0 && <p className={styles.note}>No {personal ? 'personal' : 'shared'} channels yet — add one first.</p>}
          {channels.map((c) => (
            <label key={c.id} className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={f.channels.includes(c.id)} onChange={() => toggle('channels', c.id)} />
              {c.name} <span className={styles.note}>({c.typeLabel})</span>
            </label>
          ))}
        </fieldset>
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy || !f.name.trim() || !f.events.length || !f.channels.length}>
            {busy ? 'Saving…' : 'Save'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

// -----------------------------------------------------------------------------
// Admin settings: email server, quiet hours, repeats, digests
// -----------------------------------------------------------------------------
function SettingsForm({ settings, onSaved }) {
  const [f, setF] = useState(() => ({
    smtp: { host: settings.smtp?.host || '', port: settings.smtp?.port || 587, secure: Boolean(settings.smtp?.secure), user: settings.smtp?.user || '', pass: '', from: settings.smtp?.from || '' },
    quiet: settings.quiet,
    dedupeMinutes: settings.dedupeMinutes,
    digestHour: settings.digestHour,
    digestWeekday: settings.digestWeekday,
  }));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState({ ok: '', error: '' });
  const smtp = (k) => (e) => setF({ ...f, smtp: { ...f.smtp, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value } });
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setMsg({ ok: '', error: '' });
    try {
      await api.put('/notify/settings', { ...f, smtp: f.smtp.host.trim() ? f.smtp : null });
      setMsg({ ok: 'Saved.', error: '' });
      onSaved();
    } catch (err) {
      if (!err.cancelled) setMsg({ ok: '', error: err.message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={save} className={styles.section}>
      <h3 className={styles.h3}>Email server (SMTP)</h3>
      <p className={styles.note}>Used by every email channel without a server of its own — including people&apos;s personal email notifications. Gmail / Microsoft 365: use an app password. Empty server = no shared email.</p>
      <div className={s.row}>
        <label className={s.label}>
          Server
          <input className={`${s.input} ${s.mono}`} value={f.smtp.host} onChange={smtp('host')} placeholder="smtp.example.com" />
        </label>
        <label className={s.label} style={{ maxWidth: 110 }}>
          Port
          <input className={s.input} value={f.smtp.port} onChange={smtp('port')} />
        </label>
      </div>
      <label className={s.checkLabel}>
        <input type="checkbox" className={s.check} checked={f.smtp.secure} onChange={smtp('secure')} />
        TLS from the start (port 465) — otherwise STARTTLS is required
      </label>
      <div className={s.row}>
        <label className={s.label}>
          User name
          <input className={s.input} value={f.smtp.user} onChange={smtp('user')} autoComplete="off" />
        </label>
        <label className={s.label}>
          Password{settings.smtp?.passSet ? ' (set — empty keeps it)' : ''}
          <input className={s.input} type="password" value={f.smtp.pass} onChange={smtp('pass')} autoComplete="new-password" />
        </label>
      </div>
      <label className={s.label}>
        From
        <input className={s.input} value={f.smtp.from} onChange={smtp('from')} placeholder="Behemoth <behemoth@example.com>" />
      </label>

      <h3 className={styles.h3}>Quiet hours</h3>
      <label className={s.checkLabel}>
        <input type="checkbox" className={s.check} checked={f.quiet.on} onChange={(e) => setF({ ...f, quiet: { ...f.quiet, on: e.target.checked } })} />
        Hold everything below critical during these hours (server time) — sent when they end
      </label>
      <div className={s.row}>
        <label className={s.label}>
          From
          <input className={s.input} type="time" value={f.quiet.start} onChange={(e) => setF({ ...f, quiet: { ...f.quiet, start: e.target.value } })} />
        </label>
        <label className={s.label}>
          Until
          <input className={s.input} type="time" value={f.quiet.end} onChange={(e) => setF({ ...f, quiet: { ...f.quiet, end: e.target.value } })} />
        </label>
      </div>

      <h3 className={styles.h3}>Repeats and digests</h3>
      <div className={s.row}>
        <label className={s.label}>
          The same thing at most once every (minutes)
          <input className={s.input} type="number" min={0} max={1440} value={f.dedupeMinutes} onChange={(e) => setF({ ...f, dedupeMinutes: e.target.value })} />
        </label>
        <label className={s.label}>
          Digests at (hour)
          <input className={s.input} type="number" min={0} max={23} value={f.digestHour} onChange={(e) => setF({ ...f, digestHour: e.target.value })} />
        </label>
        <label className={s.label}>
          Weekly digest on
          <select className={s.input} value={f.digestWeekday} onChange={(e) => setF({ ...f, digestWeekday: Number(e.target.value) })}>
            {DAYS.map((d, i) => (
              <option key={d} value={i}>
                {d}
              </option>
            ))}
          </select>
        </label>
      </div>
      {msg.error && <p className={s.warnBox}>{msg.error}</p>}
      {msg.ok && <p className={styles.ok}>{msg.ok}</p>}
      <div className={s.row}>
        <span className={s.spacer} />
        <GlassButton variant="primary" type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Save settings'}
        </GlassButton>
      </div>
    </form>
  );
}

// -----------------------------------------------------------------------------
// The section
// -----------------------------------------------------------------------------
export default function Notifications() {
  const { data, error, refresh } = usePoll('/notify', 30_000);
  const [chForm, setChForm] = useState(null); // null | {} | channel
  const [ruleForm, setRuleForm] = useState(null);
  const [removing, setRemoving] = useState(null); // { kind, item }
  const [tests, setTests] = useState({}); // channel id → result
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  if (!data) return <p className={error ? 'error-text' : styles.note}>{error || 'Loading…'}</p>;
  const chName = (id) => data.channels.find((c) => c.id === id)?.name || '?';

  const test = async (c) => {
    setTests((t) => ({ ...t, [c.id]: { busy: true } }));
    try {
      const r = await api.post(`/notify/channels/${c.id}/test`);
      setTests((t) => ({ ...t, [c.id]: r }));
    } catch (e) {
      setTests((t) => ({ ...t, [c.id]: { ok: false, error: e.message } }));
    }
  };

  const remove = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.del(`/notify/${removing.kind}/${removing.item.id}`);
      setRemoving(null);
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <p className={styles.note}>
        Get told when something happens — a security alert, a site going down, a deploy failing, an agent going offline, a sign-in from a new address — by email, Slack, Teams, Discord, Telegram, ntfy, Pushover, SMS or your own webhook.
        {!data.isAdmin && ' Shared channels are set up by admins; here you can add your own.'}
      </p>

      <section className={styles.section}>
        <div className={s.row}>
          <h3 className={styles.h3}>Channels</h3>
          <span className={s.spacer} />
          <GlassButton variant="small" onClick={() => setChForm({})}>
            <Icon name="plus" size={13} /> Add channel
          </GlassButton>
        </div>
        {data.channels.length === 0 ? (
          <p className={styles.note}>No channels yet.</p>
        ) : (
          <table className={styles.table}>
            <tbody>
              {data.channels.map((c) => {
                const t = tests[c.id] || (c.lastTest ? { ok: c.lastTest.ok, error: c.lastTest.error, at: c.lastTest.at } : null);
                return (
                  <tr key={c.id}>
                    <td>
                      <strong>{c.name}</strong> <span className={styles.note}>{c.typeLabel}</span>
                      {c.owner && <span className={`${s.pill}`}> just for {c.owner}</span>}
                      {!c.enabled && <span className={`${s.pill}`}> off</span>}
                      {t && !t.busy && <div className={styles.note}>{t.ok ? '✓ test went through' : `✗ test failed: ${t.error}`}{t.at ? ` · ${when(t.at)}` : ''}</div>}
                    </td>
                    <td className={styles.actionsCell}>
                      <GlassButton variant="small" onClick={() => test(c)} disabled={tests[c.id]?.busy}>
                        {tests[c.id]?.busy ? 'Sending…' : 'Test'}
                      </GlassButton>
                      <GlassButton variant="small" onClick={() => setChForm(c)} aria-label={`Edit ${c.name}`}>
                        <Icon name="edit" size={13} />
                      </GlassButton>
                      <GlassButton variant="small" onClick={() => setRemoving({ kind: 'channels', item: c })} aria-label={`Remove ${c.name}`}>
                        <Icon name="trash" size={13} />
                      </GlassButton>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className={styles.section}>
        <div className={s.row}>
          <h3 className={styles.h3}>Rules</h3>
          <span className={s.spacer} />
          <GlassButton variant="small" onClick={() => setRuleForm({})} disabled={!data.channels.length}>
            <Icon name="plus" size={13} /> Add rule
          </GlassButton>
        </div>
        {data.rules.length === 0 ? (
          <p className={styles.note}>No rules yet — nothing is sent until a rule says what goes where.</p>
        ) : (
          <table className={styles.table}>
            <tbody>
              {data.rules.map((r) => (
                <tr key={r.id}>
                  <td>
                    <strong>{r.name}</strong>
                    {r.owner && <span className={s.pill}> just for {r.owner}</span>}
                    <div className={styles.note}>
                      {r.events.includes('*') ? 'Everything' : r.events.map((e) => data.events.find((x) => x.id === e)?.label || e).join(', ')} · {SEV_LABEL[r.minSeverity]} · {DELIVERY[r.delivery]} → {r.channels.map(chName).join(', ')}
                    </div>
                  </td>
                  <td className={styles.actionsCell}>
                    <GlassButton variant="small" onClick={() => setRuleForm(r)} aria-label={`Edit ${r.name}`}>
                      <Icon name="edit" size={13} />
                    </GlassButton>
                    <GlassButton variant="small" onClick={() => setRemoving({ kind: 'rules', item: r })} aria-label={`Remove ${r.name}`}>
                      <Icon name="trash" size={13} />
                    </GlassButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {data.isAdmin && data.settings && <SettingsForm settings={data.settings} onSaved={refresh} />}

      <section className={styles.section}>
        <h3 className={styles.h3}>Recent</h3>
        {data.recent.length === 0 ? (
          <p className={styles.note}>Nothing sent yet.</p>
        ) : (
          <table className={styles.table}>
            <tbody>
              {data.recent.map((r) => (
                <tr key={r.id}>
                  <td className={styles.note} style={{ whiteSpace: 'nowrap' }}>
                    {when(r.at)}
                  </td>
                  <td>
                    {r.title}
                    <div className={styles.note}>
                      → {r.channel} · {r.severity}
                      {r.quietUntil && r.status === 'pending' ? ` · held for quiet hours until ${when(r.quietUntil)}` : ''}
                      {r.error ? ` · ${r.error}` : ''}
                    </div>
                  </td>
                  <td>
                    <span className={`${s.pill} ${r.status === 'sent' ? s.pillOk : r.status === 'failed' ? s.pillBad : ''}`}>{STATUS[r.status] || r.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {chForm && <ChannelForm data={data} initial={chForm.id ? chForm : null} onCancel={() => setChForm(null)} onDone={() => (setChForm(null), refresh())} />}
      {ruleForm && <RuleForm data={data} initial={ruleForm.id ? ruleForm : null} onCancel={() => setRuleForm(null)} onDone={() => (setRuleForm(null), refresh())} />}
      {removing && (
        <ConfirmPanel
          title={`Remove ${removing.kind === 'channels' ? 'channel' : 'rule'} "${removing.item.name}"?`}
          text={removing.kind === 'channels' ? 'Rules stop sending to it; messages still waiting for it are dropped.' : 'Nothing is sent for it any more.'}
          busy={busy}
          error={err}
          onCancel={() => (setRemoving(null), setErr(''))}
          actions={[{ label: 'Remove', variant: 'danger', onClick: remove }]}
        />
      )}
    </div>
  );
}
