/**
 * =============================================================================
 * apps/sites/Sites.jsx — The Sites app: the websites / apps Behemoth looks after
 * =============================================================================
 * List:   one card per site — name, domain, folder, its last check, and
 *         chips for what Behemoth can do for it (capabilities): Health,
 *         Logs, Settings (.env), Process, Database, Deploy, Maintenance
 *         (its webhook is connected), Firewall. Maintenance · Firewall ·
 *         App package · Check again · Edit · Remove.
 * Wizard: "Add site" / Edit (admins) — four short steps, each checked live
 *         by the server (POST /api/sites/check) so problems show while you
 *         type, not after:
 *           1. Basics     name, domain, folder on this server
 *           2. Running    health check URL, the process (systemd / PM2 /
 *                         Docker)
 *           3. Serve it   optional: Behemoth sets up its web server (static,
 *                         an app on a port, PHP; HTTPS) — Hosting.jsx
 *           4. Files      .env + .env.example, log files (+ their format)
 *           5. Database   optional MongoDB (read-only Database app later)
 *         Save asks for a 2FA code (server) and is audited.
 * Hosting (card button, when set): the exact config, Set it up / Remove.
 * Removing a site only makes Behemoth forget it — nothing on disk changes
 * (it offers to remove its web server config first).
 * Server: routes/sites.js → sites/index.js
 * =============================================================================
 */

import { useState } from 'react';
import { api } from '../../lib/api.js';
import { useSites } from '../../lib/sites.js';
import { useApp } from '../../App.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import { ago } from '../soc/common.jsx';
import s from '../soc/soc.module.css';
import st from './Sites.module.css';
import { AgentsPanel, SiteAgentRow, FeedDialog } from './Agents.jsx';
import FirewallDialog from './Firewall.jsx';
import MaintenanceDialog from './Maintenance.jsx';
import { HostingFields, HostingDialog, emptyHosting } from './Hosting.jsx';
import usePoll from '../../lib/usePoll.js';

const FORMAT_LABEL = { nginx: 'nginx access log', 'json-ecs': 'JSON lines (security events)', syslog: 'syslog', plain: 'plain text' };
const KIND_LABEL = { none: 'Not managed', systemd: 'systemd unit', pm2: 'PM2 app', docker: 'Docker container' };
const FW_LABEL = { behemoth: 'Firewall: its server', feed: 'Firewall: pulls the feed', cloudflare: 'Firewall: Cloudflare' };
const ENV_LABEL = { supported: 'Settings (.env)', unsupported: '.env — not in Behemoth syntax', unknown: '.env — not checked yet' };

/** The chips: what Behemoth can do for this site. */
function Capabilities({ caps }) {
  const chip = (on, label, title) => (
    <span className={`${st.chip} ${on ? st.chipOn : ''}`} title={title}>
      {on && <Icon name="checkCircle" size={11} />} {label}
    </span>
  );
  return (
    <div className={st.chips}>
      {chip(caps.health, 'Health check', 'Has a health check URL')}
      {chip(caps.logs > 0, caps.logs ? `${caps.logs} log${caps.logs === 1 ? '' : 's'}` : 'Logs', 'Log files Behemoth can read')}
      {caps.env !== 'none' && chip(caps.env === 'supported', ENV_LABEL[caps.env], 'The Environment Manager can edit it when its .env.example is in Behemoth env syntax')}
      {chip(Boolean(caps.process), caps.process ? KIND_LABEL[caps.process] : 'Process', 'The process that runs it')}
      {chip(caps.database, 'Database', 'A MongoDB the Database app can look into')}
      {chip(caps.deploy, 'Deploy', 'Deploy configs (Deploy app → Sites)')}
      {chip(caps.firewall && caps.firewall !== 'none', FW_LABEL[caps.firewall] || 'Firewall', 'How the SOC\'s blocks reach this site (Firewall button)')}
      {chip(caps.maintenance, 'Maintenance notices', 'Its app gets signed maintenance notices (Maintenance button → Test)')}
    </div>
  );
}

export default function Sites() {
  const { user } = useApp();
  const isAdmin = user?.role === 'admin';
  const { sites, error, refresh } = useSites();
  const [form, setForm] = useState(null); // null | {} (add) | site (edit)
  const [removing, setRemoving] = useState(null);
  const [checks, setChecks] = useState({}); // id → { busy, results, error }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [feedFor, setFeedFor] = useState(null); // site whose App package dialog is open
  const [fwFor, setFwFor] = useState(null); // site whose Firewall dialog is open
  const [mhFor, setMhFor] = useState(null); // site whose Maintenance dialog is open
  const [hostFor, setHostFor] = useState(null); // site whose Hosting dialog is open

  const recheck = async (site) => {
    setChecks((c) => ({ ...c, [site.id]: { busy: true } }));
    try {
      const r = await api.post(`/sites/${site.id}/check`);
      setChecks((c) => ({ ...c, [site.id]: { results: r.results } }));
      refresh();
    } catch (e) {
      setChecks((c) => ({ ...c, [site.id]: { error: e.message } }));
    }
  };

  const remove = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.del(`/sites/${removing.id}`);
      setRemoving(null);
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={st.wrap}>
      <div className={s.row}>
        <p className={st.intro}>The websites and apps Behemoth looks after — on this server, or on other servers through the Behemoth agent. Each one tells Behemoth where its folder, logs, settings, process and database are.</p>
        <span className={s.spacer} />
        <GlassButton variant="ghost" onClick={() => setAgentsOpen(true)}>
          <Icon name="server" /> Servers
        </GlassButton>
        {isAdmin && (
          <GlassButton variant="primary" onClick={() => setForm({})}>
            <Icon name="plus" /> Add site
          </GlassButton>
        )}
      </div>
      {error && <p className="error-text">{error}</p>}
      {!sites ? (
        <p>Loading…</p>
      ) : sites.length === 0 ? (
        <div className={st.empty}>
          <Icon name="globe" size={28} />
          <p>No sites yet.{isAdmin ? ' Add your first one — it takes a minute.' : ' An admin can add them.'}</p>
        </div>
      ) : (
        <ul className={st.list}>
          {sites.map((site) => {
            const c = checks[site.id];
            const lc = site.lastCheck;
            return (
              <li key={site.id} className={st.card}>
                <div className={st.head}>
                  <span className={`${st.dot} ${lc ? (lc.ok ? st.dotOk : st.dotBad) : ''}`} title={lc ? (lc.ok ? 'Last check: all good' : `Last check: ${lc.problems || 'some'} problem(s)`) : 'Not checked yet'} />
                  <div className={st.title}>
                    <strong>{site.name}</strong>
                    <span className={st.meta}>
                      {site.domain || 'no domain'} · <span className={s.mono}>{site.root}</span>
                      {lc && ` · checked ${ago(lc.at)}`}
                    </span>
                    {site.description && <span className={st.meta}>{site.description}</span>}
                  </div>
                  <span className={s.spacer} />
                  {isAdmin && (
                    <div className={st.actions}>
                      {site.hosting && site.hosting.type !== 'none' && (
                        <GlassButton variant="small" onClick={() => setHostFor(site)} title="Its web server, set up by Behemoth">
                          <Icon name="globe" size={13} /> Hosting
                        </GlassButton>
                      )}
                      <GlassButton variant="small" onClick={() => setMhFor(site)} title="Where this site hears about maintenance windows">
                        <Icon name="history" size={13} /> Maintenance
                      </GlassButton>
                      <GlassButton variant="small" onClick={() => setFwFor(site)} title="How the SOC's blocks reach this site">
                        <Icon name="shield" size={13} /> Firewall
                      </GlassButton>
                      <GlassButton variant="small" onClick={() => setFeedFor(site)} title="Connect the site's Node app (@behemoth/agent-node)">
                        <Icon name="key" size={13} /> App package
                      </GlassButton>
                      <GlassButton variant="small" onClick={() => recheck(site)} disabled={c?.busy}>
                        <Icon name="refresh" size={13} /> {c?.busy ? 'Checking…' : 'Check'}
                      </GlassButton>
                      <GlassButton variant="small" onClick={() => setForm(site)}>
                        <Icon name="edit" size={13} /> Edit
                      </GlassButton>
                      <GlassButton variant="small" onClick={() => setRemoving(site)} aria-label={`Remove ${site.name}`}>
                        <Icon name="trash" size={13} />
                      </GlassButton>
                    </div>
                  )}
                </div>
                {site.location === 'agent' && <SiteAgentRow site={site} isAdmin={isAdmin} onChanged={refresh} />}
                <Capabilities caps={site.capabilities} />
                {c?.error && <p className="error-text">{c.error}</p>}
                {c?.results && <CheckList results={c.results} />}
              </li>
            );
          })}
        </ul>
      )}

      {form && (
        <SiteWizard
          initial={form.id ? form : null}
          onCancel={() => setForm(null)}
          onDone={() => {
            setForm(null);
            refresh();
          }}
        />
      )}
      {agentsOpen && <AgentsPanel isAdmin={isAdmin} onClose={() => (setAgentsOpen(false), refresh())} />}
      {feedFor && <FeedDialog site={feedFor} onClose={() => setFeedFor(null)} onChanged={refresh} />}
      {fwFor && <FirewallDialog site={fwFor} onClose={() => setFwFor(null)} onSaved={refresh} />}
      {mhFor && <MaintenanceDialog site={mhFor} onClose={() => setMhFor(null)} onChanged={refresh} />}
      {hostFor && <HostingDialog site={hostFor} agentName={hostFor.agent?.name} onClose={() => setHostFor(null)} onChanged={refresh} />}
      {removing && (
        <ConfirmPanel
          title={`Remove ${removing.name}?`}
          text={
            removing.hosting?.status?.state === 'ok'
              ? `Behemoth forgets this site (its settings here). Behemoth set up its web server (${removing.domain}) — that config stays and keeps serving unless you remove it first.`
              : 'Behemoth forgets this site (its settings here). Nothing on the server is touched — no files, no process, no database.'
          }
          actions={[
            ...(removing.hosting?.status?.state === 'ok' ? [{ label: 'Remove its web server config first', onClick: () => (setHostFor(removing), setRemoving(null)) }] : []),
            { label: 'Remove', variant: 'danger', onClick: remove },
          ]}
          busy={busy}
          error={err}
          onCancel={() => (setRemoving(null), setErr(''))}
        />
      )}
    </div>
  );
}

/** One line per check: ✓ / ✗ / – (couldn't check here) + what it found. */
function CheckList({ results, only }) {
  const shown = only ? results.filter((r) => only.some((f) => r.field === f || r.field.startsWith(`${f}.`))) : results;
  if (!shown.length) return null;
  return (
    <ul className={st.checks}>
      {shown.map((r) => (
        <li key={r.field} className={r.ok === true ? st.ok : r.ok === false ? st.bad : st.maybe}>
          <Icon name={r.ok === true ? 'checkCircle' : r.ok === false ? 'xCircle' : 'warning'} size={13} />
          <span>{r.message}</span>
        </li>
      ))}
    </ul>
  );
}

// -----------------------------------------------------------------------------
// The wizard (add + edit)
// -----------------------------------------------------------------------------
const STEPS = [
  ['basics', 'Basics', ['root', 'domain']],
  ['running', 'Running', ['healthUrl', 'process']],
  ['serve', 'Serve it', ['hosting']],
  ['files', 'Files', ['envFile', 'envExample', 'logs']],
  ['database', 'Database', ['database']],
];

function SiteWizard({ initial, onCancel, onDone }) {
  const [f, setF] = useState(() => ({
    name: initial?.name || '',
    description: initial?.description || '',
    location: initial?.location || 'local',
    agentId: initial?.agentId || '',
    domain: initial?.domain || '',
    root: initial?.root || '',
    healthUrl: initial?.healthUrl || '',
    process: initial?.process || { kind: 'none', name: '' },
    envFile: initial?.envFile || '',
    envExample: initial?.envExample || '',
    logs: initial?.logs?.length ? initial.logs : [],
    dbUri: '',
    dbAllowInsecure: initial?.database?.allowInsecure || false,
    dbRemove: false,
    // "Serve it" (Hosting.jsx): the fields only — Hosting on the card applies them.
    hosting: initial?.hosting && initial.hosting.type !== 'none' ? { ...emptyHosting(), ...initial.hosting, port: initial.hosting.port ?? '', app: initial.hosting.app || { command: '', user: '' }, _mode: initial.hostingMode } : { ...emptyHosting(), _mode: initial?.hostingMode },
  }));
  const [step, setStep] = useState(0);
  const [results, setResults] = useState(null);
  const [checking, setChecking] = useState(false);
  // Next found a problem on this step → we stayed; "Continue anyway" appears.
  const [stayed, setStayed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const agents = usePoll('/agents', 30_000).data?.agents || [];
  const onAgent = f.location === 'agent';
  const where = onAgent ? 'on its server' : 'on this server';

  /** What the server gets (the database only when changed). */
  const body = () => ({
    name: f.name,
    description: f.description,
    location: f.location,
    agentId: f.location === 'agent' ? f.agentId : undefined,
    domain: f.domain,
    root: f.root,
    healthUrl: f.healthUrl,
    process: f.process,
    envFile: f.envFile,
    envExample: f.envExample,
    logs: f.logs,
    hosting: (({ _mode, status, ...h }) => h)(f.hosting), // eslint-disable-line no-unused-vars
    database: f.dbRemove ? { remove: true } : f.dbUri.trim() ? { uri: f.dbUri.trim(), allowInsecure: f.dbAllowInsecure } : undefined,
  });

  /** Check everything filled in so far → the results (null on an input error). */
  const runCheck = async () => {
    setChecking(true);
    setError('');
    try {
      const r = (await api.post('/sites/check', body())).results;
      setResults(r);
      return r;
    } catch (e) {
      setError(e.message);
      return null;
    } finally {
      setChecking(false);
    }
  };

  /** Next step — but stay (and show why) when THIS step's checks found a problem. */
  const next = async () => {
    const r = await runCheck();
    if (!r) return;
    const mine = STEPS[step][2];
    const problem = r.some((x) => x.ok === false && mine.some((f) => x.field === f || x.field.startsWith(`${f}.`)));
    if (problem) {
      setStayed(true);
      return;
    }
    setStayed(false);
    setStep((x) => Math.min(x + 1, STEPS.length - 1));
  };

  const save = async (e) => {
    e?.preventDefault();
    setBusy(true);
    setError('');
    try {
      onDone(initial ? await api.put(`/sites/${initial.id}`, body()) : await api.post('/sites', body()));
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const [id, , fields] = STEPS[step];
  const last = step === STEPS.length - 1;
  const setLog = (i, k, v) => setF({ ...f, logs: f.logs.map((l, j) => (j === i ? { ...l, [k]: v } : l)) });

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form
        className={`${s.dialog} ${st.wizard}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="site-title"
        onSubmit={(e) => {
          e.preventDefault();
          if (last) save();
          else next();
        }}
      >
        <h3 id="site-title">{initial ? `Edit ${initial.name}` : 'Add a site'}</h3>
        <ol className={st.steps}>
          {STEPS.map(([sid, label], i) => (
            <li key={sid}>
              <button type="button" className={i === step ? st.stepOn : ''} onClick={() => (f.name && f.root ? (setStep(i), setStayed(false)) : null)} disabled={!f.name || !f.root}>
                {i + 1}. {label}
              </button>
            </li>
          ))}
        </ol>

        {id === 'basics' && (
          <>
            <label className={s.label}>
              Name
              <input className={s.input} value={f.name} maxLength={60} onChange={set('name')} placeholder="e.g. Company website" autoFocus />
            </label>
            <label className={s.label}>
              Description (optional)
              <input className={s.input} value={f.description} maxLength={200} onChange={set('description')} placeholder="What it is, who it's for" />
            </label>
            <label className={s.label}>
              Domain (optional)
              <input className={`${s.input} ${s.mono}`} value={f.domain} onChange={(e) => setF({ ...f, domain: e.target.value.trim().toLowerCase() })} placeholder="shop.example.com" />
            </label>
            <div className={s.row} style={{ alignItems: 'end' }}>
              <label className={s.label}>
                Where it runs
                <GlassSelect className={s.select} value={f.location} onChange={(e) => setF({ ...f, location: e.target.value, agentId: e.target.value === 'agent' ? f.agentId || agents[0]?.id || '' : '' })}>
                  <option value="local">On this server</option>
                  <option value="agent">On another server (Behemoth agent)</option>
                </GlassSelect>
              </label>
              {onAgent && (
                <label className={s.label} style={{ flex: 1 }}>
                  Which server
                  <GlassSelect className={s.select} value={f.agentId} onChange={set('agentId')}>
                    {!agents.length && <option value="">No servers yet — Servers → Add a server</option>}
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                        {a.online ? '' : ' (offline)'}
                      </option>
                    ))}
                  </GlassSelect>
                </label>
              )}
            </div>
            <label className={s.label}>
              Its folder {where}
              <input className={`${s.input} ${s.mono}`} value={f.root} onChange={set('root')} placeholder="/var/www/shop" />
            </label>
            {onAgent && <p className={st.hint}>Paths are on that server. After saving, approve the site on its server (it needs that server&apos;s agent code) so Behemoth may read its .env and logs and restart it.</p>}
          </>
        )}

        {id === 'running' && (
          <>
            <label className={s.label}>
              Health check address (optional — answers 2xx / 3xx when the site works)
              <input className={`${s.input} ${s.mono}`} value={f.healthUrl} onChange={set('healthUrl')} placeholder="https://shop.example.com/health" />
            </label>
            <div className={s.row}>
              <label className={s.label}>
                What runs it
                <GlassSelect className={s.select} value={f.process.kind} onChange={(e) => setF({ ...f, process: { ...f.process, kind: e.target.value } })}>
                  {Object.entries(KIND_LABEL).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </GlassSelect>
              </label>
              {f.process.kind !== 'none' && (
                <label className={s.label} style={{ flex: 1 }}>
                  Its name
                  <input className={`${s.input} ${s.mono}`} value={f.process.name} onChange={(e) => setF({ ...f, process: { ...f.process, name: e.target.value.trim() } })} placeholder={f.process.kind === 'systemd' ? 'shop (for shop.service)' : f.process.kind === 'pm2' ? 'shop-api' : 'shop-web'} />
                </label>
              )}
            </div>
            <p className={st.hint}>Static site served straight by nginx? Leave "Not managed".</p>
          </>
        )}

        {id === 'serve' && <HostingFields f={f} setF={setF} onAgent={onAgent} />}

        {id === 'files' && (
          <>
            <label className={s.label}>
              Its .env file (optional)
              <input className={`${s.input} ${s.mono}`} value={f.envFile} onChange={set('envFile')} placeholder={f.root ? `${f.root}/.env` : '/var/www/shop/.env'} />
            </label>
            <label className={s.label}>
              Its .env.example (documents the settings — first line <code># @behemoth-env 1</code> lets the Environment Manager edit them)
              <input className={`${s.input} ${s.mono}`} value={f.envExample} onChange={set('envExample')} placeholder={f.root ? `${f.root}/.env.example` : '/var/www/shop/.env.example'} />
            </label>
            <div className={s.label}>
              Log files
              {f.logs.map((l, i) => (
                <div key={i} className={st.logRow}>
                  <input className={`${s.input} ${s.mono}`} value={l.path} onChange={(e) => setLog(i, 'path', e.target.value)} placeholder="/var/log/nginx/shop.access.log" aria-label={`Log ${i + 1} path`} />
                  <GlassSelect className={s.select} value={l.format} onChange={(e) => setLog(i, 'format', e.target.value)} aria-label={`Log ${i + 1} format`}>
                    {Object.entries(FORMAT_LABEL).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </GlassSelect>
                  <GlassButton variant="small" onClick={() => setF({ ...f, logs: f.logs.filter((_, j) => j !== i) })} aria-label={`Remove log ${i + 1}`}>
                    <Icon name="trash" size={13} />
                  </GlassButton>
                </div>
              ))}
              <div>
                <GlassButton variant="small" onClick={() => setF({ ...f, logs: [...f.logs, { path: '', format: 'nginx', label: '' }] })} disabled={f.logs.length >= 20}>
                  <Icon name="plus" size={13} /> Add a log
                </GlassButton>
              </div>
            </div>
          </>
        )}

        {id === 'database' && (
          <>
            <p className={st.hint}>Optional: the site's MongoDB, so the (read-only) Database app can look into it. The address is stored encrypted and never shown again — use a READ-ONLY database user.</p>
            {initial?.database && !f.dbRemove && (
              <p className={st.hint}>
                Set now: <span className={s.mono}>{initial.database.shown}</span> — type a new one to replace it, or{' '}
                <button type="button" className={s.link} onClick={() => setF({ ...f, dbRemove: true, dbUri: '' })}>
                  remove it
                </button>
                .
              </p>
            )}
            {f.dbRemove ? (
              <p className={s.warnBox}>
                The database will be removed from this site when you save.{' '}
                <button type="button" className={s.link} onClick={() => setF({ ...f, dbRemove: false })}>
                  Undo
                </button>
              </p>
            ) : (
              <>
                <label className={s.label}>
                  Connection string
                  <input className={`${s.input} ${s.mono}`} type="password" autoComplete="off" value={f.dbUri} onChange={set('dbUri')} placeholder="mongodb+srv://reader:…@cluster.example.net/shop" />
                </label>
                <label className={s.checkLabel}>
                  <input type="checkbox" className={s.check} checked={f.dbAllowInsecure} onChange={(e) => setF({ ...f, dbAllowInsecure: e.target.checked })} />
                  It's a private link (VPN / same network) — allow a remote database without TLS
                </label>
              </>
            )}
          </>
        )}

        {checking && <p className={st.hint}>Checking…</p>}
        {results && <CheckList results={results} only={last ? null : fields} />}
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          {step > 0 && (
            <GlassButton variant="ghost" onClick={() => (setStep(step - 1), setError(''), setStayed(false))} disabled={busy}>
              <Icon name="arrowLeft" size={13} /> Back
            </GlassButton>
          )}
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          {last ? (
            <>
              <GlassButton variant="ghost" onClick={runCheck} disabled={busy || checking}>
                Check everything
              </GlassButton>
              <GlassButton variant="primary" type="submit" disabled={busy || !f.name.trim() || !f.root.trim()}>
                {busy ? 'Saving…' : initial ? 'Save' : 'Add site'}
              </GlassButton>
            </>
          ) : (
            <>
              {stayed && (
                <GlassButton variant="ghost" onClick={() => (setStayed(false), setStep(step + 1))} title="Things can be fixed later — e.g. a log that doesn't exist yet">
                  Continue anyway
                </GlassButton>
              )}
              <GlassButton variant="primary" type="submit" disabled={checking || !f.name.trim() || !f.root.trim()}>
                {checking ? 'Checking…' : stayed ? 'Check again' : 'Next'} <Icon name="arrowRight" size={13} />
              </GlassButton>
            </>
          )}
        </div>
      </form>
    </div>
  );
}
