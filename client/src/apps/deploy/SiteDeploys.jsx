/**
 * =============================================================================
 * apps/deploy/SiteDeploys.jsx — Deploy app → "Sites" tab + Behemoth "Updates"
 * =============================================================================
 * SitesTab — every site's DEPLOY CONFIGS (run YOUR script, as a user, from a
 * folder) with three steps, each shown as a button:
 *   Save     admin + sign-in 2FA step-up (lib/api.js asks for it by itself)
 *            → /api/sites/:id/deploys (POST / PUT / DELETE)
 *   Approve  a SERVER code → the root ops helper checks the script (owner,
 *            permissions) and copies the config into its root-only allow-list
 *   Run      a server code → the helper runs the APPROVED copy; the log is in
 *            History, then the health URL (if any) is checked
 * Status badges: approved | changed (edited since — approve again) | not
 * approved. Server: routes/ops.js /site-deploys + routes/sites.js /deploys.
 * A site on ANOTHER server: its Behemoth agent approves / runs (the AGENT's
 * code — ServerCodeDialog agent=…), and only while that agent is online.
 *
 * UpdatesPanel — Behemoth updating itself from SIGNED releases
 * (services/updates.js): running version, the key this server trusts, the
 * newer releases with their notes, "Update to vX" (a server code). The root
 * helper checks the signature; Behemoth never decides that itself.
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import { ago, when } from '../soc/common.jsx';
import sec from '../soc/Security.module.css';
import s from '../soc/soc.module.css';

const STATUS = {
  approved: { label: 'approved', cls: 'pillOk' },
  changed: { label: 'changed — approve again', cls: 'pillBad' },
  not_approved: { label: 'not approved yet', cls: '' },
};
const RUN_CLASS = { success: 'pillOk', failed: 'pillBad', running: '' };

const EMPTY = { name: '', script: '', cwd: '', user: '', timeoutMin: 30, healthUrl: '', envText: '' };

/** { A: '1' } ⇄ "A=1\nB=2" for the little env box. */
const envToText = (env) =>
  Object.entries(env || {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
function textToEnv(text) {
  const env = {};
  for (const line of String(text).split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 1) throw new Error(`Environment: "${t}" — write it as NAME=value.`);
    env[t.slice(0, i).trim()] = t.slice(i + 1);
  }
  return env;
}

/** Add / edit one deploy config (saved in Behemoth; approval is separate). */
function ConfigForm({ site, config, onCancel, onSaved }) {
  const [f, setF] = useState(config ? { ...EMPTY, ...config, envText: envToText(config.env) } : EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { name: f.name, script: f.script, cwd: f.cwd, user: f.user, timeoutMin: Number(f.timeoutMin), healthUrl: f.healthUrl, env: textToEnv(f.envText) };
      if (config) await api.put(`/sites/${site.id}/deploys/${config.id}`, body);
      else await api.post(`/sites/${site.id}/deploys`, body);
      onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={save} role="dialog" aria-modal="true" aria-labelledby="deploy-cfg-title" style={{ width: 'min(560px, 100%)' }}>
        <h3 id="deploy-cfg-title">
          {config ? 'Change' : 'New'} deploy config — {site.name}
        </h3>
        <p className={`${sec.muted} ${s.small}`} style={{ margin: 0 }}>
          Behemoth runs YOUR script (.sh, .py… — executable, with a #! line). The server checks it when you approve it: owned by root or the run-as user, not writable by others; if it runs as root, every folder above it must be root-owned too.
          {config ? ' Saving a change means approving it again before it can run.' : ''}
        </p>
        <label className={s.label}>
          Name
          <input className={s.input} value={f.name} maxLength={60} onChange={set('name')} placeholder="e.g. Production" autoFocus />
        </label>
        <label className={s.label}>
          Script (absolute path on the server)
          <input className={`${s.input} ${s.mono}`} value={f.script} onChange={set('script')} placeholder="/var/www/shop/deploy.sh" />
        </label>
        <div className={s.row} style={{ alignItems: 'end' }}>
          <label className={s.label} style={{ flex: 2 }}>
            Working folder (empty = the script&apos;s folder)
            <input className={`${s.input} ${s.mono}`} value={f.cwd} onChange={set('cwd')} placeholder="/var/www/shop" />
          </label>
          <label className={s.label} style={{ flex: 1 }}>
            Run as (Linux user)
            <input className={`${s.input} ${s.mono}`} value={f.user} onChange={set('user')} placeholder="www-data" />
          </label>
          <label className={s.label} style={{ width: 110 }}>
            Time limit (min)
            <input className={s.input} type="number" min={1} max={240} value={f.timeoutMin} onChange={set('timeoutMin')} />
          </label>
        </div>
        <label className={s.label}>
          Health check after deploying (optional)
          <input className={s.input} value={f.healthUrl} onChange={set('healthUrl')} placeholder="https://shop.example.com/health" />
        </label>
        <label className={s.label}>
          Environment for the script (optional, one NAME=value per line — no secrets: use the site&apos;s .env for those)
          <textarea className={`${s.input} ${s.mono}`} style={{ height: 80, padding: 8 }} value={f.envText} onChange={set('envText')} placeholder={'BRANCH=main\nNODE_ENV=production'} />
        </label>
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

/** One config's row: what it runs, status, last run, actions. */
function ConfigRow({ site, d, helperUp, onAction, onEdit, onOpenRun }) {
  const st = STATUS[d.status] || STATUS.not_approved;
  const r = d.lastRun;
  return (
    <tr>
      <td>
        <strong>{d.name}</strong>
        <div className={`${sec.mono} ${s.small}`}>{d.script}</div>
        <div className={`${sec.muted} ${s.small}`}>
          as {d.user}
          {d.cwd ? ` · in ${d.cwd}` : ''} · max {d.timeoutMin} min{d.healthUrl ? ` · then checks ${d.healthUrl}` : ''}
          {Object.keys(d.env || {}).length ? ` · ${Object.keys(d.env).length} env var(s)` : ''}
        </div>
      </td>
      <td>
        <span className={`${s.pill} ${s[st.cls] || ''}`}>{st.label}</span>
        {d.approvedBy && <div className={`${sec.muted} ${s.small}`}>by {d.approvedBy}, {ago(d.approvedAt)}</div>}
      </td>
      <td>
        {r ? (
          <button type="button" className={s.link} onClick={() => onOpenRun(r.id)} title="Open the log in History">
            <span className={`${s.pill} ${s[RUN_CLASS[r.status]] || ''}`}>{r.status}</span> {ago(r.startedAt)}
            {r.health && <div className={`${s.small} ${r.health.ok ? '' : sec.muted}`}>health: {r.health.ok ? `OK (${r.health.status})` : `failed — ${r.health.error || r.health.status}`}</div>}
          </button>
        ) : (
          <span className={sec.muted}>never run</span>
        )}
      </td>
      <td style={{ whiteSpace: 'nowrap' }}>
        <GlassButton variant="primary" disabled={!helperUp || d.status !== 'approved'} onClick={() => onAction({ kind: 'site-run', site, d })} title={d.status === 'approved' ? 'Run it' : 'Approve it first'}>
          <Icon name="upload" /> Run
        </GlassButton>{' '}
        {d.status !== 'approved' && (
          <GlassButton variant="ghost" disabled={!helperUp} onClick={() => onAction({ kind: 'site-approve', site, d })}>
            Approve…
          </GlassButton>
        )}{' '}
        <GlassButton variant="ghost" onClick={() => onEdit(site, d)}>
          Edit
        </GlassButton>{' '}
        <GlassButton variant="ghost" onClick={() => onAction({ kind: d.status === 'not_approved' ? 'site-delete' : 'site-remove', site, d })}>
          Remove
        </GlassButton>
      </td>
    </tr>
  );
}

export function SitesTab({ onDone, onOpenRun }) {
  const { data, error, refresh } = usePoll('/ops/site-deploys', 15_000);
  const [form, setForm] = useState(null); // { site, config? }
  const [action, setAction] = useState(null);
  const [delBusy, setDelBusy] = useState(false);
  const [delError, setDelError] = useState('');

  const finish = (r) => {
    setAction(null);
    refresh();
    if (r?._id) onDone(r);
  };

  const dialog = () => {
    if (!action) return null;
    const { site, d } = action;
    const base = `/ops/site-deploys/${site.id}/${d.id}`;
    // On another server: the agent's code, not the server code.
    const common = { onCancel: () => setAction(null), onDone: finish, agent: site.agent?.name || null };
    switch (action.kind) {
      case 'site-approve':
        return (
          <ServerCodeDialog
            {...common}
            title={`Approve “${d.name}” for ${site.name}?`}
            text={`The server checks ${d.script} (owner, permissions) and adds this exact config to its allow-list: run as ${d.user}${d.cwd ? ` in ${d.cwd}` : ''}, max ${d.timeoutMin} min. Only approved configs can run, and any later change needs approving again.`}
            confirmLabel="Approve"
            onSubmit={(code) => api.post(`${base}/approve`, { code })}
          />
        );
      case 'site-run':
        return <ServerCodeDialog {...common} title={`Deploy ${site.name} (${d.name})?`} text={`Runs ${d.script} as ${d.user}. The log shows in History while it runs${d.healthUrl ? `; afterwards ${d.healthUrl} is checked` : ''}.`} confirmLabel="Run" onSubmit={(code) => api.post(`${base}/run`, { code })} />;
      case 'site-remove':
        return <ServerCodeDialog {...common} danger title={`Remove “${d.name}”?`} text={`Takes it off the server's allow-list (so it can't run) and deletes the config from Behemoth. Your script itself isn't touched.`} confirmLabel="Remove" onSubmit={(code) => api.post(`${base}/remove`, { code, forget: true })} />;
      case 'site-delete':
        return (
          <ConfirmPanel
            title={`Delete “${d.name}”?`}
            text="It was never approved, so it's only in Behemoth. Your script isn't touched."
            busy={delBusy}
            error={delError}
            onCancel={() => setAction(null)}
            actions={[
              {
                label: 'Delete',
                variant: 'danger',
                onClick: async () => {
                  setDelBusy(true);
                  setDelError('');
                  try {
                    await api.del(`/sites/${site.id}/deploys/${d.id}`);
                    finish();
                  } catch (err) {
                    setDelError(err.message);
                  } finally {
                    setDelBusy(false);
                  }
                },
              },
            ]}
          />
        );
      default:
        return null;
    }
  };

  const helperUp = Boolean(data?.helper?.available);
  return (
    <>
      {error && <p className="error-text">{error}</p>}
      {/* (No helper → the Deploy app's HelperNote above already says so; configs can still be saved.) */}
      {!data ? (
        <p>Loading…</p>
      ) : !data.sites.length ? (
        <p className={s.empty}>No sites yet — add one in the Sites app, then give it a deploy config here.</p>
      ) : (
        data.sites.map((site) => (
          <section key={site.id} className={s.panel}>
            <div className={s.row}>
              <h4 className={s.panelTitle} style={{ margin: 0 }}>
                {site.name}
                {site.domain ? <span className={sec.muted}> · {site.domain}</span> : ''}
                {site.agent ? <span className={sec.muted}> · on {site.agent.name}{site.agent.online ? '' : ' (offline)'}</span> : ''}
              </h4>
              <span className={s.spacer} />
              <GlassButton variant="ghost" onClick={() => setForm({ site })} disabled={site.deploys.length >= 10}>
                <Icon name="plus" /> Deploy config
              </GlassButton>
            </div>
            {site.deploys.length === 0 ? (
              <p className={`${sec.muted} ${s.small}`} style={{ margin: 0 }}>
                No deploy config — add one that points at the script you already use to deploy this site.
              </p>
            ) : (
              <table className={sec.table}>
                <tbody>
                  {site.deploys.map((d) => (
                    <ConfigRow key={d.id} site={site} d={d} helperUp={site.agent ? site.agent.online : helperUp} onAction={(a) => (setDelError(''), setAction(a))} onEdit={(st, cfg) => setForm({ site: st, config: cfg })} onOpenRun={onOpenRun} />
                  ))}
                </tbody>
              </table>
            )}
          </section>
        ))
      )}
      {form && (
        <ConfigForm
          site={form.site}
          config={form.config}
          onCancel={() => setForm(null)}
          onSaved={() => {
            setForm(null);
            refresh();
          }}
        />
      )}
      {dialog()}
    </>
  );
}

/** Behemoth's own updates (signed releases). Lives on the "Behemoth" tab. */
export function UpdatesPanel({ helperUp, onDone }) {
  const { data, error, refresh } = usePoll('/ops/updates', 600_000);
  const [checking, setChecking] = useState(false);
  const [target, setTarget] = useState(null); // the release to install

  const checkNow = async () => {
    setChecking(true);
    try {
      await api.get('/ops/updates?refresh=1');
      refresh();
    } finally {
      setChecking(false);
    }
  };

  const key = data?.key;
  return (
    <section className={s.panel}>
      <div className={s.row}>
        <h4 className={s.panelTitle} style={{ margin: 0 }}>
          Updates
        </h4>
        <span className={s.spacer} />
        {data?.configured && (
          <GlassButton variant="ghost" onClick={checkNow} disabled={checking}>
            {checking ? 'Checking…' : 'Check now'}
          </GlassButton>
        )}
      </div>
      {error && <p className="error-text">{error}</p>}
      {!data ? (
        <p>Loading…</p>
      ) : (
        <>
          <p className={sec.meta}>
            Running <strong>v{data.current}</strong>
            {data.latest ? ` · latest release v${data.latest}` : ''}
            {data.checkedAt ? ` · checked ${ago(data.checkedAt)}` : ''}
            {key?.installed ? ` · trusts release key ${key.keyId}` : ''}
          </p>
          {!data.configured && <p className={`${sec.muted} ${s.small}`} style={{ margin: 0 }}>Updates aren&apos;t set up: set BEHEMOTH_UPDATE_REPO (owner/name) — and BEHEMOTH_UPDATE_TOKEN for a private repository — in the Environment Manager.</p>}
          {data.configured && key && !key.installed && <p className={s.warnBox}>This server has no release key (/etc/behemoth/release-key.pub), so it can&apos;t check signatures — updates are refused. deploy.sh installs it from deploy/release-key.pub.</p>}
          {data.error && <p className={s.warnBox}>{data.error}</p>}
          {data.configured && !data.error && (data.newer || []).length === 0 && <p className={s.empty}>Behemoth is up to date.</p>}
          {(data.newer || []).map((r, i) => (
            <details key={r.version} open={i === 0}>
              <summary>
                <strong>v{r.version}</strong> {r.prerelease && <span className={s.pill}>pre-release</span>} <span className={sec.muted}>· {when(r.publishedAt)}</span>
                {!r.signed && <span className={`${s.pill} ${s.pillBad}`}> not signed — can&apos;t be installed</span>}
              </summary>
              <pre className={`${sec.mono} ${s.small}`} style={{ whiteSpace: 'pre-wrap', margin: '6px 0' }}>
                {r.notes || 'No release notes.'}
              </pre>
              <div className={s.row}>
                <GlassButton variant="primary" disabled={!helperUp || !r.signed || !key?.installed} onClick={() => setTarget(r)}>
                  <Icon name="upload" /> Update to v{r.version}
                </GlassButton>
                <a className={`${sec.muted} ${s.small}`} href={r.url} target="_blank" rel="noreferrer">
                  on GitHub
                </a>
              </div>
            </details>
          ))}
        </>
      )}
      {target && (
        <ServerCodeDialog
          title={`Update Behemoth to v${target.version}?`}
          text={`Downloads the release, checks its signature against this server's release key, then runs that release's deploy.sh: build, restart Behemoth (a few seconds), health check — and rolls back by itself if it fails. Your sites aren't touched.`}
          confirmLabel="Update"
          onCancel={() => setTarget(null)}
          onSubmit={(code) => api.post('/ops/updates/apply', { code, version: target.version })}
          onDone={(r) => {
            setTarget(null);
            refresh();
            onDone(r);
          }}
        />
      )}
    </section>
  );
}
