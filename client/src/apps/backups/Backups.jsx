/**
 * =============================================================================
 * apps/backups/Backups.jsx — The Backups app
 * =============================================================================
 * Jobs          what is backed up, where, when: Behemoth itself (its database,
 *               .env and data), sites (files, .env, database) and any folder.
 *               Run now · Test restore · Snapshots & restore · Edit · Delete.
 *               "Last proven restore" = the monthly test restore (repository
 *               check + a real restore to a temporary folder + every database
 *               dump verified). On a real server a job must be APPROVED with
 *               a server code before it runs (what goes where, as root).
 * Destinations  where backups go: S3-compatible (AWS, Backblaze B2, Wasabi,
 *               DigitalOcean Spaces, Cloudflare R2, MinIO), SFTP, FTP / FTPS,
 *               WebDAV (Nextcloud…), SMB (Windows / NAS), Google Drive /
 *               OneDrive / Dropbox, or a folder. Everything is ENCRYPTED
 *               before it leaves the server. Adding one shows its RECOVERY
 *               KEY once — store it somewhere safe, off this server.
 * Activity      every run (backup, test, restore) with its log.
 * Restore       a snapshot's files to a new folder (safe) or back in place,
 *               and its databases into a new database (safe) or replacing the
 *               live one. In-place / replace ask for a 2FA code (and the
 *               server code on a real server).
 * Server: /api/backups (routes/backups.js → src/backups/)
 * Other servers (Phase 18b): a job can run ON an agent's server ("Runs on")
 *   — its sites / folders there; restic runs there and sends straight to the
 *   destination. Approving it, restoring, removing it and installing that
 *   server's tools take THAT AGENT's code (the dialogs name the agent).
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import { GlassTabBar } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import { useSites } from '../../lib/sites.js';
import GlassButton from '../../components/GlassButton.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import Icon from '../../components/Icon.jsx';
import s from '../soc/soc.module.css';
import st from './Backups.module.css';

const when = (d) => (d ? new Date(d).toLocaleString() : '—');
const size = (b) => (b == null ? '—' : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`);
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const EVERY = { off: 'Only by hand', hourly: 'Every hour', daily: 'Every day', weekly: 'Every week' };
const OP = { backup: 'Backup', test: 'Test restore', restore: 'Restore', unlock: 'Unlock' };

function schedText(sc) {
  if (!sc || sc.every === 'off') return 'Only by hand';
  if (sc.every === 'hourly') return `Every hour at :${sc.at.slice(3)}`;
  if (sc.every === 'daily') return `Every day at ${sc.at}`;
  return `${DAYS[sc.weekday]}s at ${sc.at}`;
}

// -----------------------------------------------------------------------------
// Recovery key — shown once
// -----------------------------------------------------------------------------
function RecoveryKey({ name, keyText, onDone }) {
  const [stored, setStored] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <div className={s.dialogWrap}>
      <div className={s.dialog} role="dialog" aria-modal="true" aria-labelledby="rk-title">
        <h3 id="rk-title">Recovery key — {name}</h3>
        <p className={st.meta}>
          Your backups there are encrypted with this key. <strong>Without it, nobody can read them</strong> — not even Behemoth on a new server after this one is gone. It is shown <strong>only now</strong>: put it in your password manager or print it, somewhere other than this server.
        </p>
        <code className={st.key}>{keyText}</code>
        <div className={s.row}>
          <GlassButton
            variant="small"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(keyText);
                setCopied(true);
              } catch {
                /* select it by hand */
              }
            }}
          >
            <Icon name="copy" size={13} /> {copied ? 'Copied' : 'Copy'}
          </GlassButton>
        </div>
        <label className={s.checkLabel}>
          <input type="checkbox" className={s.check} checked={stored} onChange={(e) => setStored(e.target.checked)} />I stored the recovery key somewhere safe, away from this server
        </label>
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="primary" disabled={!stored} onClick={onDone}>
            Done
          </GlassButton>
        </div>
      </div>
    </div>
  );
}

// -----------------------------------------------------------------------------
// Destination form
// -----------------------------------------------------------------------------
function DestForm({ data, initial, onDone, onCancel }) {
  const [type, setType] = useState(initial?.type || 's3');
  const [name, setName] = useState(initial?.name || '');
  const [cfg, setCfg] = useState({ ...(initial?.config || {}) });
  const [connect, setConnect] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const def = data.types[type];
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { name, type, config: cfg, ...(connect ? { recoveryKey } : {}) };
      onDone(initial ? await api.put(`/backups/destinations/${initial.id}`, body) : await api.post('/backups/destinations', body));
    } catch (err) {
      if (!err.cancelled) setError(err.code === 'REPO_EXISTS' ? `${err.message}` : err.message);
      if (err.code === 'REPO_EXISTS') setConnect(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={`${s.dialog} ${st.wide}`} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="bd-title">
        <h3 id="bd-title">{initial ? `Edit "${initial.name}"` : 'Add a destination'}</h3>
        <label className={s.label}>
          Where to
          <select className={s.input} value={type} disabled={Boolean(initial)} onChange={(e) => (setType(e.target.value), setCfg({}))}>
            {Object.entries(data.types).map(([k, t]) => (
              <option key={k} value={k}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        <p className={st.meta}>{def.hint}</p>
        {def.presets && !initial && (
          <label className={s.label}>
            Provider
            <select className={s.input} defaultValue="" onChange={(e) => e.target.value && setCfg({ ...cfg, endpoint: def.presets[e.target.value].endpoint })}>
              <option value="">Pick to fill in the endpoint…</option>
              {Object.entries(def.presets).map(([k, p]) => (
                <option key={k} value={k}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className={s.label}>
          Name
          <input className={s.input} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. Backblaze — offsite" />
        </label>
        {def.fields.map((f) => (
          <label key={f.key} className={s.label}>
            {f.label}
            {f.secret && initial?.secretsSet?.includes(f.key) ? ' (set — empty keeps it)' : ''}
            {f.type === 'select' ? (
              <select className={s.input} value={cfg[f.key] ?? f.options[0][0]} onChange={(e) => setCfg({ ...cfg, [f.key]: e.target.value })}>
                {f.options.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
            ) : f.multiline ? (
              <textarea className={`${s.input} ${s.mono}`} rows={4} value={cfg[f.key] ?? ''} onChange={(e) => setCfg({ ...cfg, [f.key]: e.target.value })} autoComplete="off" spellCheck={false} />
            ) : (
              <input className={`${s.input} ${s.mono}`} type={f.secret ? 'password' : 'text'} value={cfg[f.key] ?? ''} placeholder={f.placeholder || ''} onChange={(e) => setCfg({ ...cfg, [f.key]: e.target.value })} autoComplete="off" />
            )}
          </label>
        ))}
        {!initial && (
          <>
            <label className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={connect} onChange={(e) => setConnect(e.target.checked)} />
              There are already Behemoth backups there — connect with their recovery key
            </label>
            {connect && (
              <label className={s.label}>
                Recovery key
                <input className={`${s.input} ${s.mono}`} value={recoveryKey} onChange={(e) => setRecoveryKey(e.target.value.trim())} placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" autoComplete="off" />
              </label>
            )}
          </>
        )}
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy || !name.trim()}>
            {busy ? 'Connecting…' : initial ? 'Save' : connect ? 'Connect' : 'Create'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

// -----------------------------------------------------------------------------
// Job form
// -----------------------------------------------------------------------------
function JobForm({ data, initial, onDone, onCancel }) {
  const { sites } = useSites();
  const init = initial || {};
  // Where the job runs: '' = this server, or one agent's server (its sites only).
  const [agentId, setAgentId] = useState(init.agentId || '');
  const [agentList, setAgentList] = useState([]);
  useEffect(() => {
    api
      .get('/agents')
      .then((r) => setAgentList((r.agents || []).filter((a) => a.flavor === 'go' && String(a.platform || '').startsWith('linux-'))))
      .catch(() => setAgentList([]));
  }, []);
  const local = (sites || []).filter((x) => (agentId ? x.location === 'agent' && x.agentId === agentId : x.location !== 'agent'));
  const agentName = agentList.find((a) => a.id === agentId)?.name || 'that server';
  const siteSrc = (id) => (init.sources || []).find((x) => x.kind === 'site' && x.siteId === id);
  const [f, setF] = useState(() => ({
    name: init.name || '',
    destinationId: init.destinationId || data.destinations[0]?.id || '',
    behemoth: initial ? (init.sources || []).some((x) => x.kind === 'behemoth') : true,
    sites: Object.fromEntries((init.sources || []).filter((x) => x.kind === 'site').map((x) => [x.siteId, { files: x.files, env: x.env, database: x.database }])),
    paths: (init.sources || [])
      .filter((x) => x.kind === 'path')
      .map((x) => x.path)
      .join('\n'),
    volumes: (init.sources || []).filter((x) => x.kind === 'volume').map((x) => x.name),
    excludes: (init.excludes || ['node_modules', '.cache', '*.log']).join('\n'),
    schedule: init.schedule || { every: 'daily', at: '02:30', weekday: 0 },
    retention: init.retention || { hourly: 0, daily: 7, weekly: 4, monthly: 12 },
  }));
  // Docker volumes (Vessels) — null while asking, [] when there's no Docker helper here.
  const [dockerVolumes, setDockerVolumes] = useState(null);
  useEffect(() => {
    api
      .get('/vessels/volumes')
      // Anonymous volumes (64 hex characters, made by an image's VOLUME line) mean nothing to a person — left out.
      .then((r) => setDockerVolumes((r.volumes || []).filter((v) => !/^[0-9a-f]{64}$/.test(v.name))))
      .catch(() => setDockerVolumes([]));
  }, []);
  const toggleVolume = (name, on) => setF((x) => ({ ...x, volumes: on ? [...x.volumes, name] : x.volumes.filter((v) => v !== name) }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toggleSite = (id, on) => setF((x) => ({ ...x, sites: { ...x.sites, ...(on ? { [id]: { files: true, env: true, database: true } } : { [id]: undefined }) } }));
  const sitePart = (id, k, v) => setF((x) => ({ ...x, sites: { ...x.sites, [id]: { ...x.sites[id], [k]: v } } }));
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    const sources = [
      ...(f.behemoth && !agentId ? [{ kind: 'behemoth' }] : []),
      ...Object.entries(f.sites)
        .filter(([, v]) => v)
        .map(([siteId, v]) => ({ kind: 'site', siteId, ...v })),
      ...f.paths
        .split('\n')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => ({ kind: 'path', path: p })),
      ...(agentId ? [] : f.volumes.map((name) => ({ kind: 'volume', name }))),
    ];
    try {
      const body = { name: f.name, destinationId: f.destinationId, agentId: agentId || null, sources, excludes: f.excludes, schedule: f.schedule, retention: f.retention };
      onDone(initial ? await api.put(`/backups/jobs/${initial.id}`, body) : await api.post('/backups/jobs', body));
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const sch = (k, v) => setF((x) => ({ ...x, schedule: { ...x.schedule, [k]: v } }));
  const ret = (k, v) => setF((x) => ({ ...x, retention: { ...x.retention, [k]: Number(v) } }));
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={`${s.dialog} ${st.wide}`} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="bj-title">
        <h3 id="bj-title">{initial ? `Edit "${initial.name}"` : 'New backup job'}</h3>
        <div className={s.row}>
          <label className={s.label}>
            Name
            <input className={s.input} value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Nightly — everything" autoFocus />
          </label>
          <label className={s.label}>
            Destination
            <select className={s.input} value={f.destinationId} onChange={(e) => setF({ ...f, destinationId: e.target.value })}>
              {data.destinations.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} — {d.typeLabel}
                </option>
              ))}
            </select>
          </label>
        </div>

        {agentList.length > 0 && (
          <label className={s.label}>
            Runs on
            <select
              className={s.input}
              value={agentId}
              disabled={Boolean(initial)}
              onChange={(e) => (setAgentId(e.target.value), setF((x) => ({ ...x, sites: {}, behemoth: !e.target.value, volumes: [] })))}
            >
              <option value="">This server</option>
              {agentList.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} (through its agent){a.online ? '' : ' — offline'}
                </option>
              ))}
            </select>
            {agentId && (
              <span className={st.meta}>
                restic runs on {agentName} and sends straight to the destination — nothing passes through Behemoth. Approving it there needs that agent&apos;s code.
                {data.destinations.find((d) => d.id === f.destinationId)?.type === 'local' && ` This destination is a folder — for this job, that folder is on ${agentName}.`}
              </span>
            )}
          </label>
        )}

        <fieldset className={st.fieldset}>
          <legend>What to back up{agentId ? ` — on ${agentName}` : ''}</legend>
          {!agentId && (
            <label className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={f.behemoth} onChange={(e) => setF({ ...f, behemoth: e.target.checked })} />
              <span>
                <strong>Behemoth itself</strong> <span className={st.meta}>— its database (accounts, sites, SOC, vault…), its .env and its data folder</span>
              </span>
            </label>
          )}
          {local.map((site) => {
            const v = f.sites[site.id];
            return (
              <div key={site.id} className={st.siteRow}>
                <label className={s.checkLabel}>
                  <input type="checkbox" className={s.check} checked={Boolean(v)} onChange={(e) => toggleSite(site.id, e.target.checked)} />
                  <strong>{site.name}</strong> <span className={st.meta}>{site.root}</span>
                </label>
                {v && (
                  <div className={st.parts}>
                    <label className={s.checkLabel}>
                      <input type="checkbox" className={s.check} checked={v.files} onChange={(e) => sitePart(site.id, 'files', e.target.checked)} />
                      Files
                    </label>
                    {site.envFile && (
                      <label className={s.checkLabel}>
                        <input type="checkbox" className={s.check} checked={v.env} onChange={(e) => sitePart(site.id, 'env', e.target.checked)} />
                        .env
                      </label>
                    )}
                    {site.capabilities?.database && (
                      <label className={s.checkLabel}>
                        <input type="checkbox" className={s.check} checked={v.database} onChange={(e) => sitePart(site.id, 'database', e.target.checked)} />
                        Database
                      </label>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {agentId && !local.length && <p className={st.meta}>No sites on {agentName} yet — folders below still work.</p>}
          {/* Volumes the job already has stay listed even if Docker can't be asked right now. */}
          {!agentId && [...new Set([...(dockerVolumes || []).map((v) => v.name), ...f.volumes])].length > 0 && (
            <div className={st.siteRow}>
              <strong>Docker volumes</strong>{' '}
              <span className={st.meta}>— copied as files; a database in a volume is safest also backed up by its own dump (or with it stopped)</span>
              <div className={st.parts}>
                {[...new Set([...(dockerVolumes || []).map((v) => v.name), ...f.volumes])].map((name) => (
                  <label key={name} className={s.checkLabel}>
                    <input type="checkbox" className={s.check} checked={f.volumes.includes(name)} onChange={(e) => toggleVolume(name, e.target.checked)} />
                    <span className={s.mono}>{name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
          <label className={s.label}>
            Other folders or files on {agentId ? agentName : 'this server'} (one per line)
            <textarea className={`${s.input} ${s.mono}`} rows={3} value={f.paths} onChange={(e) => setF({ ...f, paths: e.target.value })} placeholder={'/etc/nginx\n/home/alice/documents'} spellCheck={false} />
          </label>
          <label className={s.label}>
            Skip (one pattern per line)
            <textarea className={`${s.input} ${s.mono}`} rows={3} value={f.excludes} onChange={(e) => setF({ ...f, excludes: e.target.value })} spellCheck={false} />
          </label>
        </fieldset>

        <fieldset className={st.fieldset}>
          <legend>When</legend>
          <div className={s.row}>
            <label className={s.label}>
              Runs
              <select className={s.input} value={f.schedule.every} onChange={(e) => sch('every', e.target.value)}>
                {Object.entries(EVERY).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            {f.schedule.every === 'weekly' && (
              <label className={s.label}>
                On
                <select className={s.input} value={f.schedule.weekday} onChange={(e) => sch('weekday', Number(e.target.value))}>
                  {DAYS.map((d, i) => (
                    <option key={d} value={i}>
                      {d}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {f.schedule.every !== 'off' && (
              <label className={s.label}>
                {f.schedule.every === 'hourly' ? 'At minute (HH:MM — the minutes count)' : 'At (server time)'}
                <input className={s.input} type="time" value={f.schedule.at} onChange={(e) => sch('at', e.target.value)} />
              </label>
            )}
          </div>
          <p className={st.meta}>Keep (older backups are thinned out to these):</p>
          <div className={s.row}>
            {[
              ['hourly', 'hourly'],
              ['daily', 'daily'],
              ['weekly', 'weekly'],
              ['monthly', 'monthly'],
            ].map(([k, l]) => (
              <label key={k} className={s.label} style={{ maxWidth: 110 }}>
                {l}
                <input className={s.input} type="number" min={0} max={1000} value={f.retention[k]} onChange={(e) => ret(k, e.target.value)} />
              </label>
            ))}
          </div>
        </fieldset>
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy || !f.name.trim() || !f.destinationId}>
            {busy ? 'Saving…' : 'Save'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

// -----------------------------------------------------------------------------
// Snapshots + restore
// -----------------------------------------------------------------------------
function RestoreDialog({ job, helper, agentName, onStarted, onCancel }) {
  // A job on an agent's server: every restore takes that agent's code.
  const viaAgent = Boolean(job.agentId);
  const [snaps, setSnaps] = useState(null);
  const [error, setError] = useState('');
  const [pick, setPick] = useState('');
  const [files, setFiles] = useState('new');
  const [dbs, setDbs] = useState({}); // name → 'skip' | 'new' | 'replace'
  const [busy, setBusy] = useState(false);
  const [askCode, setAskCode] = useState(false);
  useEffect(() => {
    api
      .get(`/backups/jobs/${job.id}/snapshots`)
      .then((r) => {
        setSnaps(r);
        setPick(r.snapshots[0]?.id || '');
        setDbs(Object.fromEntries(r.databases.map((n) => [n, 'skip'])));
      })
      .catch((e) => setError(e.message));
  }, [job.id]);
  const databases = Object.entries(dbs)
    .filter(([, m]) => m !== 'skip')
    .map(([name, mode]) => ({ name, mode }));
  const risky = files === 'inplace' || databases.some((d) => d.mode === 'replace');
  const go = async (code) => {
    setBusy(true);
    setError('');
    try {
      const r = await api.post(`/backups/jobs/${job.id}/restore`, { snapshot: pick, files, databases, code });
      onStarted(r.run);
    } catch (e) {
      if (!e.cancelled) setError(e.message);
      throw e;
    } finally {
      setBusy(false);
    }
  };
  if (askCode)
    return (
      <ServerCodeDialog
        title={`Restore "${job.name}"?`}
        text={viaAgent ? `Restores run as root on ${agentName} — enter that agent's code.` : 'Restores run as root on this server — enter the server code.'}
        agent={viaAgent ? agentName : null}
        danger={risky}
        confirmLabel="Restore"
        onSubmit={(code) => go(code)}
        onDone={() => {}}
        onCancel={() => setAskCode(false)}
      />
    );
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className={`${s.dialog} ${st.wide}`} role="dialog" aria-modal="true" aria-labelledby="br-title">
        <h3 id="br-title">Snapshots — {job.name}</h3>
        {error && <p className={s.warnBox}>{error}</p>}
        {!snaps && !error && <p className={st.meta}>Asking the repository…</p>}
        {snaps && snaps.snapshots.length === 0 && <p className={st.meta}>No snapshots yet — run a backup first.</p>}
        {snaps && snaps.snapshots.length > 0 && (
          <>
            <div className={st.snapList} role="radiogroup" aria-label="Snapshot">
              {snaps.snapshots.map((sn) => (
                <label key={sn.id} className={`${st.snap} ${pick === sn.id ? st.snapOn : ''}`}>
                  <input type="radio" name="snap" checked={pick === sn.id} onChange={() => setPick(sn.id)} />
                  <span>
                    <strong>{when(sn.time)}</strong> <span className={`${st.meta} ${s.mono}`}>{sn.id}</span>
                    <span className={st.meta}>
                      {sn.files ?? '?'} files · {size(sn.bytes)}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            <label className={s.label}>
              Files
              <select className={s.input} value={files} onChange={(e) => setFiles(e.target.value)}>
                <option value="new">Restore to a new folder (safe — nothing is overwritten)</option>
                <option value="inplace">Put them back where they were (OVERWRITES the current files)</option>
                <option value="none">Don&apos;t restore files</option>
              </select>
            </label>
            {Object.keys(dbs).map((n) => (
              <label key={n} className={s.label}>
                Database &ldquo;{n}&rdquo;
                <select className={s.input} value={dbs[n]} onChange={(e) => setDbs({ ...dbs, [n]: e.target.value })}>
                  <option value="skip">Leave it</option>
                  <option value="new">Restore into a NEW database (&hellip;_restored_&lt;date&gt; — the live one is untouched)</option>
                  <option value="replace">REPLACE the live database with this snapshot</option>
                </select>
              </label>
            ))}
            {risky && <p className={s.warnBox}>This overwrites live data. A fresh 2FA code is asked{viaAgent ? `, and ${agentName}'s agent code` : helper ? ', and the server code' : ''}.</p>}
            <div className={s.row}>
              <span className={s.spacer} />
              <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
                Close
              </GlassButton>
              <GlassButton variant={risky ? 'danger' : 'primary'} disabled={busy || !pick || (files === 'none' && !databases.length)} onClick={() => (helper || viaAgent ? setAskCode(true) : go().catch(() => {}))}>
                {busy ? 'Starting…' : 'Restore'}
              </GlassButton>
            </div>
          </>
        )}
        {(!snaps || !snaps.snapshots.length) && (
          <div className={s.row}>
            <span className={s.spacer} />
            <GlassButton variant="ghost" onClick={onCancel}>
              Close
            </GlassButton>
          </div>
        )}
      </div>
    </div>
  );
}

/** One run's log, live while it runs. */
function RunLog({ runId, onClose }) {
  const { data } = usePoll(`/backups/runs/${runId}`, 2000);
  const r = data;
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`${s.dialog} ${st.wide}`} role="dialog" aria-modal="true" aria-labelledby="rl-title">
        <h3 id="rl-title">
          {r ? `${OP[r.op] || r.op} — ${r.job}` : 'Run'} {r && <span className={`${s.pill} ${r.status === 'success' ? s.pillOk : r.status === 'failed' ? s.pillBad : ''}`}>{r.status}</span>}
        </h3>
        {r?.progress && r.status === 'running' && (
          <div className={st.bar} aria-label={`${r.progress.pct}%`}>
            <span style={{ width: `${r.progress.pct}%` }} />
          </div>
        )}
        {r?.error && <p className={s.warnBox}>{r.error}</p>}
        {r?.result && (
          <p className={st.meta}>
            {r.result.snapshot && `Snapshot ${r.result.snapshot} · `}
            {r.result.files != null && `${r.result.files} files · `}
            {r.result.bytes != null && `${size(r.result.bytes)} · `}
            {r.result.added != null && `${size(r.result.added)} new · `}
            {r.result.target && `Restored to ${r.result.target}`}
            {r.result.databases?.length > 0 && ` · databases: ${r.result.databases.map((d) => `${d.name} → ${d.into}`).join(', ')}`}
            {r.result.dumps?.length > 0 && `${r.result.dumps.length} database dump(s) verified`}
          </p>
        )}
        <pre className={st.log}>{(r?.lines || []).join('\n') || 'Starting…'}</pre>
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="primary" onClick={onClose}>
            Close
          </GlassButton>
        </div>
      </div>
    </div>
  );
}

// -----------------------------------------------------------------------------
// The app
// -----------------------------------------------------------------------------
export default function Backups() {
  const { data, error, refresh } = usePoll('/backups', 10_000);
  const [tab, setTab] = useState(0);
  const [destForm, setDestForm] = useState(null);
  const [jobForm, setJobForm] = useState(null);
  const [recovery, setRecovery] = useState(null); // { name, key }
  const [restoreFor, setRestoreFor] = useState(null);
  const [logFor, setLogFor] = useState(null);
  const [removing, setRemoving] = useState(null); // { kind, item }
  const [codeFor, setCodeFor] = useState(null); // { kind: 'approve' | 'tools', job? }
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  if (!data) return <div className={st.wrap}>{error ? <p className="error-text">{error}</p> : <p className={st.meta}>Loading…</p>}</div>;
  const helper = data.mode === 'helper';
  const destName = (id) => data.destinations.find((d) => d.id === id)?.name || '(removed)';
  const servers = data.agentServers || {};
  const agentName = (id) => servers[id]?.name || 'its server';

  const run = async (job, op) => {
    setBusy(`${job.id}:${op}`);
    setErr('');
    try {
      const r = await api.post(`/backups/jobs/${job.id}/run`, { op });
      setLogFor(r.run._id);
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };
  const remove = async () => {
    setBusy('remove');
    setErr('');
    try {
      await api.del(`/backups/${removing.kind}/${removing.item.id}`);
      setRemoving(null);
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };

  const tools = data.tools;
  return (
    <div className={st.wrap}>
      <div className={s.row}>
        <p className={st.intro}>Encrypted backups of Behemoth, your sites and any folder — off this server, on a schedule, with one-button restores and a monthly test restore that proves they work.</p>
      </div>
      {!tools.ready && (
        <div className={s.warnBox}>
          Missing on this server: {['restic', 'rclone', 'mongodump'].filter((k) => !tools[k]).join(', ')}.{' '}
          {helper ? (
            <GlassButton variant="small" onClick={() => setCodeFor({ kind: 'tools' })}>
              Install them
            </GlassButton>
          ) : (
            <span>Install them on this machine (macOS: brew install restic rclone mongodb-database-tools) — the Docker image already has them.</span>
          )}
        </div>
      )}
      {err && <p className={s.warnBox}>{err}</p>}
      <div className={s.row}>
        <GlassTabBar glassProps={TAB_BAR_GLASS} className={st.tabs} value={tab} onChange={setTab} role="tablist" aria-label="Backups">
          {['Jobs', 'Destinations', 'Activity'].map((t, i) => (
            <button key={t} type="button" role="tab" data-gp-item aria-selected={i === tab} className={st.tab}>
              {t}
            </button>
          ))}
        </GlassTabBar>
        <span className={s.spacer} />
        {tab === 0 && (
          <GlassButton variant="primary" onClick={() => setJobForm({})} disabled={!data.destinations.length} title={data.destinations.length ? '' : 'Add a destination first'}>
            <Icon name="plus" /> New job
          </GlassButton>
        )}
        {tab === 1 && (
          <GlassButton variant="primary" onClick={() => setDestForm({})}>
            <Icon name="plus" /> Add destination
          </GlassButton>
        )}
      </div>

      {tab === 0 &&
        (data.jobs.length === 0 ? (
          <p className={st.empty}>{data.destinations.length ? 'No backup jobs yet — make one.' : 'Start by adding a destination (where backups go), then a job (what to back up).'}</p>
        ) : (
          <ul className={st.list}>
            {data.jobs.map((j) => (
              <li key={j.id} className={st.card}>
                <div className={st.head}>
                  <span className={`${st.dot} ${j.lastRun ? (j.lastRun.ok ? st.ok : st.bad) : ''}`} />
                  <div className={st.title}>
                    <strong>{j.name}</strong>
                    <span className={st.meta}>
                      → {destName(j.destinationId)} · {schedText(j.schedule)}
                      {j.nextRunAt && j.schedule.every !== 'off' ? ` · next ${when(j.nextRunAt)}` : ''}
                    </span>
                    <span className={st.meta}>
                      {j.sources.map((x) => (x.kind === 'behemoth' ? 'Behemoth' : x.kind === 'path' ? x.path : x.kind === 'volume' ? `volume ${x.name}` : `site (${[x.files && 'files', x.env && '.env', x.database && 'database'].filter(Boolean).join(', ')})`)).join(' · ')}
                    </span>
                  </div>
                  <span className={s.spacer} />
                  <div className={st.actions}>
                    <GlassButton variant="small" onClick={() => run(j, 'backup')} disabled={j.running || busy === `${j.id}:backup` || ((helper || j.agentId) && j.approval !== 'approved')}>
                      <Icon name="play" size={13} /> {j.running ? 'Running…' : 'Back up now'}
                    </GlassButton>
                    <GlassButton variant="small" onClick={() => setRestoreFor(j)}>
                      <Icon name="history" size={13} /> Restore
                    </GlassButton>
                    <GlassButton variant="small" onClick={() => run(j, 'test')} disabled={j.running} title="Check the repository and restore the latest snapshot to a temporary folder">
                      <Icon name="checkCircle" size={13} /> Test
                    </GlassButton>
                    <GlassButton variant="small" onClick={() => setJobForm(j)} aria-label={`Edit ${j.name}`}>
                      <Icon name="edit" size={13} />
                    </GlassButton>
                    <GlassButton variant="small" onClick={() => (j.agentId && j.approval !== 'not_approved' ? setCodeFor({ kind: 'remove', job: j }) : setRemoving({ kind: 'jobs', item: j }))} aria-label={`Remove ${j.name}`}>
                      <Icon name="trash" size={13} />
                    </GlassButton>
                  </div>
                </div>
                <div className={st.facts}>
                  <span>
                    Last backup:{' '}
                    {j.lastRun ? (
                      <>
                        <span className={`${s.pill} ${j.lastRun.ok ? s.pillOk : s.pillBad}`}>{j.lastRun.ok ? (j.lastRun.partial ? 'ok — some files unreadable' : 'ok') : 'failed'}</span> {when(j.lastRun.at)}
                        {j.lastRun.added != null ? ` · ${size(j.lastRun.added)} new` : ''}
                        {j.lastRun.error ? ` · ${j.lastRun.error}` : ''}
                      </>
                    ) : (
                      'never'
                    )}
                  </span>
                  <span>
                    Last proven restore:{' '}
                    {j.lastTest ? (
                      <>
                        <span className={`${s.pill} ${j.lastTest.ok ? s.pillOk : s.pillBad}`}>{j.lastTest.ok ? 'passed' : 'FAILED'}</span> {when(j.lastTest.at)}
                        {j.lastTest.error ? ` · ${j.lastTest.error}` : ''}
                      </>
                    ) : (
                      'not yet (runs after the first backup, then monthly)'
                    )}
                  </span>
                  {j.agentId && (
                    <span>
                      On {agentName(j.agentId)}:{' '}
                      {!servers[j.agentId]?.online ? (
                        <span className={`${s.pill} ${s.pillBad}`}>agent offline</span>
                      ) : servers[j.agentId]?.tools && !servers[j.agentId].tools.restic ? (
                        <>
                          <span className={`${s.pill} ${s.pillBad}`}>no restic there</span>{' '}
                          <GlassButton variant="small" onClick={() => setCodeFor({ kind: 'agentTools', job: j })}>
                            Install the tools there
                          </GlassButton>
                        </>
                      ) : null}{' '}
                      {j.approval === 'approved' ? (
                        <span className={`${s.pill} ${s.pillOk}`}>approved</span>
                      ) : (
                        <>
                          <span className={`${s.pill} ${s.pillBad}`}>{j.approval === 'changed' ? 'changed since approval' : 'not approved'}</span>{' '}
                          <GlassButton variant="small" onClick={() => setCodeFor({ kind: 'approve', job: j })} disabled={!servers[j.agentId]?.online}>
                            Approve
                          </GlassButton>
                        </>
                      )}
                    </span>
                  )}
                  {helper && !j.agentId && (
                    <span>
                      On the server:{' '}
                      {j.approval === 'approved' ? (
                        <span className={`${s.pill} ${s.pillOk}`}>approved</span>
                      ) : (
                        <>
                          <span className={`${s.pill} ${s.pillBad}`}>{j.approval === 'changed' ? 'changed since approval' : 'not approved'}</span>{' '}
                          <GlassButton variant="small" onClick={() => setCodeFor({ kind: 'approve', job: j })}>
                            Approve
                          </GlassButton>
                        </>
                      )}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ))}

      {tab === 1 &&
        (data.destinations.length === 0 ? (
          <p className={st.empty}>No destinations yet. Everything is encrypted before it leaves — the destination only ever sees encrypted chunks.</p>
        ) : (
          <ul className={st.list}>
            {data.destinations.map((d) => (
              <li key={d.id} className={st.card}>
                <div className={st.head}>
                  <div className={st.title}>
                    <strong>{d.name}</strong>
                    <span className={st.meta}>
                      {d.typeLabel} · <span className={s.mono}>{d.where}</span>
                    </span>
                    <span className={st.meta}>Added {when(d.createdAt)} by {d.createdBy}</span>
                  </div>
                  <span className={s.spacer} />
                  <div className={st.actions}>
                    <GlassButton variant="small" onClick={() => setDestForm(d)} aria-label={`Edit ${d.name}`}>
                      <Icon name="edit" size={13} />
                    </GlassButton>
                    <GlassButton variant="small" onClick={() => setRemoving({ kind: 'destinations', item: d })} aria-label={`Remove ${d.name}`}>
                      <Icon name="trash" size={13} />
                    </GlassButton>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ))}

      {tab === 2 &&
        (data.runs.length === 0 ? (
          <p className={st.empty}>Nothing has run yet.</p>
        ) : (
          <div className={s.scrollX}>
            <table className={st.table}>
              <tbody>
                {data.runs.map((r) => (
                  <tr key={r.id} className={s.clickRow} onClick={() => setLogFor(r.id)}>
                    <td className={st.meta} style={{ whiteSpace: 'nowrap' }}>
                      {when(r.startedAt)}
                    </td>
                    <td>
                      {OP[r.op] || r.op} — <strong>{r.job}</strong>
                      <div className={st.meta}>
                        by {r.by}
                        {r.result?.added != null ? ` · ${size(r.result.added)} new` : ''}
                        {r.status === 'running' && r.progress ? ` · ${r.progress.pct}%` : ''}
                        {r.error ? ` · ${r.error}` : ''}
                      </div>
                    </td>
                    <td>
                      <span className={`${s.pill} ${r.status === 'success' ? s.pillOk : r.status === 'failed' ? s.pillBad : ''}`}>{r.status}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}

      {destForm && (
        <DestForm
          data={data}
          initial={destForm.id ? destForm : null}
          onCancel={() => setDestForm(null)}
          onDone={(r) => {
            setDestForm(null);
            if (r.recoveryKey) setRecovery({ name: r.destination.name, key: r.recoveryKey });
            refresh();
          }}
        />
      )}
      {recovery && <RecoveryKey name={recovery.name} keyText={recovery.key} onDone={() => setRecovery(null)} />}
      {jobForm && <JobForm data={data} initial={jobForm.id ? jobForm : null} onCancel={() => setJobForm(null)} onDone={() => (setJobForm(null), refresh())} />}
      {restoreFor && (
        <RestoreDialog
          job={restoreFor}
          helper={helper}
          agentName={restoreFor.agentId ? agentName(restoreFor.agentId) : null}
          onCancel={() => setRestoreFor(null)}
          onStarted={(r) => {
            setRestoreFor(null);
            setLogFor(r._id);
            refresh();
          }}
        />
      )}
      {logFor && <RunLog runId={logFor} onClose={() => (setLogFor(null), refresh())} />}
      {codeFor && (
        <ServerCodeDialog
          title={
            { tools: 'Install the backup tools?', agentTools: `Install the backup tools on ${agentName(codeFor.job?.agentId)}?`, remove: `Remove job "${codeFor.job?.name}"?` }[codeFor.kind] || `Approve "${codeFor.job.name}"${codeFor.job.agentId ? ` on ${agentName(codeFor.job.agentId)}` : ''}?`
          }
          text={
            {
              tools: 'restic and rclone (pinned versions, checked against their published SHA-256) and mongodump, installed as root.',
              agentTools: 'restic and rclone — the same pinned versions, checked against their published SHA-256 — installed as root on that server by its agent. (mongodump comes from the MongoDB database tools package there.)',
              remove: "It stops running, and its approved copy (with the destination's secrets) comes off that server. Its snapshots stay at the destination.",
            }[codeFor.kind] || 'This job then reads exactly these sources as root and sends them, encrypted, to its destination — on its schedule, without asking again. Changing it needs a new approval.'
          }
          agent={codeFor.job?.agentId ? agentName(codeFor.job.agentId) : null}
          danger={codeFor.kind === 'remove'}
          confirmLabel={{ tools: 'Install', agentTools: 'Install', remove: 'Remove' }[codeFor.kind] || 'Approve'}
          onSubmit={(code) =>
            codeFor.kind === 'tools'
              ? api.post('/backups/tools/install', { code })
              : codeFor.kind === 'agentTools'
                ? api.post(`/backups/agents/${codeFor.job.agentId}/tools`, { code })
                : codeFor.kind === 'remove'
                  ? api.del(`/backups/jobs/${codeFor.job.id}?code=${encodeURIComponent(code)}`)
                  : api.post(`/backups/jobs/${codeFor.job.id}/approve`, { code })
          }
          onDone={() => (setCodeFor(null), refresh())}
          onCancel={() => setCodeFor(null)}
        />
      )}
      {removing && (
        <ConfirmPanel
          title={`Remove ${removing.kind === 'jobs' ? 'job' : 'destination'} "${removing.item.name}"?`}
          text={removing.kind === 'jobs' ? 'It stops running. Its snapshots stay at the destination (you can connect to them again with the recovery key).' : 'Behemoth forgets it. The backups stored there are NOT deleted.'}
          busy={busy === 'remove'}
          error={err}
          onCancel={() => (setRemoving(null), setErr(''))}
          actions={[{ label: 'Remove', variant: 'danger', onClick: remove }]}
        />
      )}
    </div>
  );
}
