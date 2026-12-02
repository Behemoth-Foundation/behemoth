/**
 * =============================================================================
 * apps/vessels/Vessels.jsx — Vessels: containers on this server (Phase 18)
 * =============================================================================
 * Containers  every container: state, image, ports; start / stop / restart /
 *             remove; open one → its live logs, CPU + memory, settings (env
 *             NAMES only — values never leave the root helper), mounts, and
 *             "Run a command" (the server code).
 *             New container: image, name, ports (127.0.0.1 unless you say
 *             otherwise), env, volumes, restart policy, limits — and the
 *             risky switches (privileged, host network, a host folder…),
 *             which need the server code: the helper says exactly why.
 * Stacks      a compose.yaml in a site's folder: its services + containers,
 *             Up / Restart (the server code when the file has anything
 *             risky — checked again every time) / Pull / Down, logs.
 * Images      pull, remove.     Volumes · Networks   what's there.
 * Server: /api/vessels → the root Docker helper (never the docker group).
 * Which server (Phase 18b): a picker at the top — this server and every Go
 *             agent on Linux. On an agent's server every call carries
 *             ?on=<agentId> (useV) and that agent does it (agent-go/docker.go,
 *             the same rules); the code dialogs ask for THAT AGENT's code.
 *             Vessels is off on an agent until allowed there with its code.
 *             In Docker, Behemoth's host agent is the first choice.
 * =============================================================================
 */

import { createContext, useContext, useState } from 'react';
import { GlassTabBar } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import { useApp } from '../../App.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import Icon from '../../components/Icon.jsx';
import s from '../soc/soc.module.css';
import v from './Vessels.module.css';

const gb = (n) => (n == null ? '?' : n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);
const ago = (sec) => {
  const d = Date.now() / 1000 - sec;
  return d < 3600 ? `${Math.max(1, Math.round(d / 60))} min ago` : d < 86400 ? `${Math.round(d / 3600)} h ago` : `${Math.round(d / 86400)} d ago`;
};
const portsText = (ps) =>
  [...new Set((ps || []).map((p) => (p.host ? `${p.ip && p.ip !== '0.0.0.0' && p.ip !== '::' ? `${p.ip}:` : ''}${p.host}→${p.container}` : `${p.container}`) + (p.proto === 'udp' ? '/udp' : '')))].join(', ');

function useAct(refresh) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const run = async (key, fn) => {
    setBusy(key);
    setError('');
    try {
      await fn();
      refresh?.();
    } catch (e) {
      if (!e.cancelled) setError(e.message);
    } finally {
      setBusy('');
    }
  };
  return { busy, error, run, setError };
}

// ---- which server: this one, or an agent's (Phase 18b) ----------------------------
const Here = createContext({ on: '', agent: null });
const withOn = (on) => (p) => (on ? `${p}${p.includes('?') ? '&' : '?'}on=${encodeURIComponent(on)}` : p);
/** V(path) → the same path on the server being looked at. */
const useV = () => withOn(useContext(Here).on);
/** The agent whose code the code dialogs ask for (null = this server's code). */
const useAgentName = () => useContext(Here).agent;

// ---- one container ------------------------------------------------------------------
function Detail({ c, isAdmin, onClose }) {
  const V = useV();
  const agentName = useAgentName();
  const { data: info } = usePoll(V(`/vessels/containers/${c.id}`), 10_000);
  const { data: logs } = usePoll(V(`/vessels/containers/${c.id}/logs?tail=300`), 3000);
  const { data: stats } = usePoll(c.state === 'running' ? V(`/vessels/containers/${c.id}/stats`) : null, 5000, { paused: c.state !== 'running' });
  const [cmd, setCmd] = useState('');
  const [ask, setAsk] = useState(false);
  const [out, setOut] = useState(null);
  return (
    <div className={v.detail}>
      <div className={s.row}>
        <strong>{c.name}</strong>
        <span className={v.muted}>{c.image}</span>
        <span className={s.spacer} />
        <GlassButton variant="small" onClick={onClose}>
          Close
        </GlassButton>
      </div>
      <div className={v.facts}>
        {stats && (
          <span>
            CPU {stats.cpuPct}% · memory {gb(stats.memUsed)}
            {stats.memLimit ? ` of ${gb(stats.memLimit)}` : ''}
          </span>
        )}
        {info && <span>restart: {info.restart || 'no'}</span>}
        {info && <span>network: {info.network}</span>}
        {info?.privileged && <span className={s.pillBad}>privileged</span>}
        {info?.envNames?.length > 0 && <span title="Names only — the values stay on the server">env: {info.envNames.join(', ')}</span>}
        {info?.mounts?.length > 0 && <span>mounts: {info.mounts.map((m) => `${m.source} → ${m.target}${m.rw ? '' : ' (ro)'}`).join(', ')}</span>}
      </div>
      <pre className={v.logs}>{(logs?.lines || []).join('\n') || 'No log lines.'}</pre>
      {isAdmin && c.state === 'running' && (
        <form className={s.row} onSubmit={(e) => (e.preventDefault(), cmd.trim() && setAsk(true))}>
          <input className={`${s.input} ${s.mono}`} style={{ flex: 1 }} value={cmd} onChange={(e) => setCmd(e.target.value)} placeholder="Run a command inside it, e.g. ls -la /app (needs the server code)" aria-label="Command" />
          <GlassButton variant="small" type="submit" disabled={!cmd.trim()}>
            Run
          </GlassButton>
        </form>
      )}
      {out && (
        <pre className={v.logs}>
          $ {out.cmd}
          {'\n'}
          {out.output}
          {`\n(exit ${out.exitCode})`}
        </pre>
      )}
      {ask && (
        <ServerCodeDialog
          title={`Run a command in ${c.name}?`}
          text={`Runs "${cmd}" inside the container (no shell — start with sh -c '…' for one). Its output shows here.`}
          confirmLabel="Run"
          agent={agentName}
          onSubmit={(code) => api.post(V(`/vessels/containers/${c.id}/exec`), { cmd, code })}
          onDone={(r) => (setOut({ ...r, cmd }), setAsk(false))}
          onCancel={() => setAsk(false)}
        />
      )}
    </div>
  );
}

// ---- new container ------------------------------------------------------------------
function NewContainer({ onCancel, onDone }) {
  const V = useV();
  const agentName = useAgentName();
  const [f, setF] = useState({ image: '', name: '', ports: [{ host: '', container: '', ip: '127.0.0.1' }], env: '', volumes: [], restart: 'unless-stopped', memoryMB: '', cpus: '', privileged: false, network: 'bridge' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [risky, setRisky] = useState(null); // reasons → ask for the server code
  const spec = () => ({
    image: f.image.trim(),
    ...(f.name.trim() ? { name: f.name.trim() } : {}),
    ports: f.ports.filter((p) => p.container).map((p) => ({ host: p.host ? Number(p.host) : undefined, container: Number(p.container), ip: p.ip })),
    env: f.env
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#')),
    volumes: f.volumes.filter((x) => x.source && x.target),
    restart: f.restart,
    ...(f.memoryMB ? { memoryMB: Number(f.memoryMB) } : {}),
    ...(f.cpus ? { cpus: Number(f.cpus) } : {}),
    ...(f.privileged ? { privileged: true } : {}),
    ...(f.network !== 'bridge' ? { network: f.network } : {}),
  });
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onDone(await api.post(V('/vessels/containers'), { spec: spec() }));
    } catch (err) {
      if (err.code === 'NEEDS_CODE' || err.data?.code === 'NEEDS_CODE') setRisky(err.data?.risky || [err.message]);
      else if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const setRow = (k, i, patch) => setF({ ...f, [k]: f[k].map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={`${s.dialog} ${v.form}`} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="nc-title">
        <h3 id="nc-title">New container</h3>
        <div className={s.row}>
          <label className={s.label} style={{ flex: 2 }}>
            Image
            <input className={`${s.input} ${s.mono}`} value={f.image} onChange={(e) => setF({ ...f, image: e.target.value })} placeholder="nginx:1.27" autoFocus />
          </label>
          <label className={s.label} style={{ flex: 1 }}>
            Name (optional)
            <input className={`${s.input} ${s.mono}`} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="web" />
          </label>
        </div>
        <div className={s.label}>
          Ports (host → container)
          {f.ports.map((p, i) => (
            <div key={i} className={s.row}>
              <input className={`${s.input} ${s.mono}`} style={{ width: 90 }} inputMode="numeric" value={p.host} onChange={(e) => setRow('ports', i, { host: e.target.value.replace(/\D/g, '') })} placeholder="8080" aria-label="Host port" />→
              <input className={`${s.input} ${s.mono}`} style={{ width: 90 }} inputMode="numeric" value={p.container} onChange={(e) => setRow('ports', i, { container: e.target.value.replace(/\D/g, '') })} placeholder="80" aria-label="Container port" />
              <GlassSelect className={s.select} value={p.ip} onChange={(e) => setRow('ports', i, { ip: e.target.value })} aria-label="Who can reach it">
                <option value="127.0.0.1">only this server (127.0.0.1)</option>
                <option value="0.0.0.0">everyone (0.0.0.0 — server code)</option>
              </GlassSelect>
            </div>
          ))}
          <div>
            <GlassButton variant="small" onClick={() => setF({ ...f, ports: [...f.ports, { host: '', container: '', ip: '127.0.0.1' }] })}>
              <Icon name="plus" size={13} /> Port
            </GlassButton>
          </div>
        </div>
        <label className={s.label}>
          Environment (KEY=value, one per line)
          <textarea className={`${s.input} ${s.mono}`} rows={3} value={f.env} onChange={(e) => setF({ ...f, env: e.target.value })} placeholder={'NODE_ENV=production\nPORT=3000'} />
        </label>
        <div className={s.label}>
          Volumes (a volume name — or a host folder, which needs the server code)
          {f.volumes.map((x, i) => (
            <div key={i} className={s.row}>
              <input className={`${s.input} ${s.mono}`} style={{ flex: 1 }} value={x.source} onChange={(e) => setRow('volumes', i, { source: e.target.value.trim() })} placeholder="appdata  or  /srv/app/data" aria-label="Volume or host folder" />→
              <input className={`${s.input} ${s.mono}`} style={{ flex: 1 }} value={x.target} onChange={(e) => setRow('volumes', i, { target: e.target.value.trim() })} placeholder="/data" aria-label="Path in the container" />
              <label className={s.checkLabel}>
                <input type="checkbox" className={s.check} checked={Boolean(x.readOnly)} onChange={(e) => setRow('volumes', i, { readOnly: e.target.checked })} />
                read-only
              </label>
            </div>
          ))}
          <div>
            <GlassButton variant="small" onClick={() => setF({ ...f, volumes: [...f.volumes, { source: '', target: '', readOnly: false }] })}>
              <Icon name="plus" size={13} /> Volume
            </GlassButton>
          </div>
        </div>
        <div className={s.row}>
          <label className={s.label}>
            Restart
            <GlassSelect className={s.select} value={f.restart} onChange={(e) => setF({ ...f, restart: e.target.value })}>
              <option value="unless-stopped">unless stopped</option>
              <option value="always">always</option>
              <option value="on-failure">on failure</option>
              <option value="no">never</option>
            </GlassSelect>
          </label>
          <label className={s.label}>
            Memory limit (MB)
            <input className={s.input} inputMode="numeric" value={f.memoryMB} onChange={(e) => setF({ ...f, memoryMB: e.target.value.replace(/\D/g, '') })} placeholder="none" />
          </label>
          <label className={s.label}>
            CPUs
            <input className={s.input} value={f.cpus} onChange={(e) => setF({ ...f, cpus: e.target.value.replace(/[^\d.]/g, '') })} placeholder="none" />
          </label>
        </div>
        <details>
          <summary className={v.muted}>Risky settings (each needs the server code)</summary>
          <div className={s.row}>
            <label className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={f.privileged} onChange={(e) => setF({ ...f, privileged: e.target.checked })} />
              Privileged (full access to the host)
            </label>
            <label className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={f.network === 'host'} onChange={(e) => setF({ ...f, network: e.target.checked ? 'host' : 'bridge' })} />
              Host network
            </label>
          </div>
        </details>
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy || !f.image.trim()}>
            {busy ? 'Starting… (pulling the image if needed)' : 'Create + start'}
          </GlassButton>
        </div>
      </form>
      {risky && (
        <ServerCodeDialog
          danger
          title="This container needs the server code"
          text={`What makes it risky: ${risky.join(' · ')}.`}
          confirmLabel="Create + start"
          agent={agentName}
          onSubmit={(code) => api.post(V('/vessels/containers'), { spec: spec(), code })}
          onDone={(r) => (setRisky(null), onDone(r))}
          onCancel={() => setRisky(null)}
        />
      )}
    </div>
  );
}

// ---- tabs -------------------------------------------------------------------------------
function Containers({ isAdmin }) {
  const V = useV();
  const { data, error: loadErr, refresh } = usePoll(V('/vessels/containers'), 5000);
  const { busy, error, run } = useAct(refresh);
  const [open, setOpen] = useState(null);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState(null);
  const list = data?.containers || [];
  const sel = list.find((c) => c.id === open);
  return (
    <div className={v.col}>
      <div className={s.row}>
        <span className={v.muted}>
          {list.filter((c) => c.state === 'running').length} running · {list.length} in all
        </span>
        <span className={s.spacer} />
        {isAdmin && (
          <GlassButton variant="primary" onClick={() => setCreating(true)}>
            <Icon name="plus" /> New container
          </GlassButton>
        )}
      </div>
      {(loadErr || error) && <p className="error-text">{loadErr || error}</p>}
      <table className={v.table}>
        <thead>
          <tr>
            <th>Name</th>
            <th>Image</th>
            <th>State</th>
            <th>Ports</th>
            <th>Created</th>
            {isAdmin && <th aria-label="Actions" />}
          </tr>
        </thead>
        <tbody>
          {list.map((c) => (
            <tr key={c.id} className={c.id === open ? v.on : ''}>
              <td>
                <button type="button" className={v.link} onClick={() => setOpen(c.id === open ? null : c.id)}>
                  {c.name}
                </button>
                {c.compose && <span className={v.muted}> · {c.compose.project}</span>}
              </td>
              <td className={s.mono}>{c.image}</td>
              <td>
                <span className={`${s.pill} ${c.state === 'running' ? s.pillOk : c.state === 'exited' ? s.pillBad : ''}`}>{c.state}</span> <span className={v.muted}>{c.status}</span>
              </td>
              <td className={s.mono}>{portsText(c.ports)}</td>
              <td className={v.muted}>{ago(c.created)}</td>
              {isAdmin && (
                <td className={v.actions}>
                  {c.state === 'running' ? (
                    <>
                      <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => run(`r${c.id}`, () => api.post(V(`/vessels/containers/${c.id}/restart`)))}>
                        {busy === `r${c.id}` ? '…' : 'Restart'}
                      </GlassButton>
                      <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => run(`s${c.id}`, () => api.post(V(`/vessels/containers/${c.id}/stop`)))}>
                        {busy === `s${c.id}` ? '…' : 'Stop'}
                      </GlassButton>
                    </>
                  ) : (
                    <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => run(`g${c.id}`, () => api.post(V(`/vessels/containers/${c.id}/start`)))}>
                      {busy === `g${c.id}` ? '…' : 'Start'}
                    </GlassButton>
                  )}
                  <GlassButton variant="small" onClick={() => setRemoving(c)} aria-label={`Remove ${c.name}`}>
                    <Icon name="trash" size={13} />
                  </GlassButton>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {data && !list.length && <p className={v.muted}>No containers yet.</p>}
      {sel && <Detail key={sel.id} c={sel} isAdmin={isAdmin} onClose={() => setOpen(null)} />}
      {creating && <NewContainer onCancel={() => setCreating(false)} onDone={() => (setCreating(false), refresh())} />}
      {removing && (
        <ConfirmPanel
          title={`Remove ${removing.name}?`}
          text="The container is stopped and removed. Its named volumes are kept (Volumes tab)."
          actions={[{ label: 'Remove', variant: 'danger', onClick: () => run('rm', () => api.del(V(`/vessels/containers/${removing.id}`))).then(() => setRemoving(null)) }]}
          busy={busy === 'rm'}
          error={error}
          onCancel={() => setRemoving(null)}
        />
      )}
    </div>
  );
}

function Stacks({ isAdmin }) {
  const V = useV();
  const agentName = useAgentName();
  const { data, error: loadErr, refresh } = usePoll(V('/vessels/stacks'), 10_000);
  const { busy, error, run } = useAct(refresh);
  const [ask, setAsk] = useState(null); // { stack, op, risky }
  const [logsFor, setLogsFor] = useState(null);
  const { data: logs } = usePoll(logsFor ? V(`/vessels/stacks/${logsFor}/logs?tail=300`) : null, 4000, { paused: !logsFor });
  const doOp = (st, op) =>
    run(`${op}${st.siteId}`, async () => {
      try {
        await api.post(V(`/vessels/stacks/${st.siteId}`), { op });
      } catch (e) {
        if (e.code === 'NEEDS_CODE') setAsk({ stack: st, op, risky: e.data?.risky || [] });
        else throw e;
      }
    });
  const stacks = data?.stacks || [];
  return (
    <div className={v.col}>
      <p className={v.muted} style={{ margin: 0 }}>
        A compose.yaml in a site&apos;s folder (Sites app) is a stack. Up / Restart need the server code when the file has anything risky (privileged, host folders, public ports…) — checked again every time.
      </p>
      {(loadErr || error) && <p className="error-text">{loadErr || error}</p>}
      {data && !stacks.length && <p className={v.muted}>No site has a compose.yaml in its folder.</p>}
      {stacks.map((st) => (
        <div key={st.siteId} className={v.detail}>
          <div className={s.row}>
            <strong>{st.site}</strong>
            <span className={`${v.muted} ${s.mono}`}>
              {st.dir}/{st.file} · {st.project}
            </span>
            <span className={s.spacer} />
            {isAdmin && !st.error && (
              <>
                {['up', 'restart', 'pull', 'down'].map((op) => (
                  <GlassButton key={op} variant="small" disabled={Boolean(busy)} onClick={() => doOp(st, op)}>
                    {busy === `${op}${st.siteId}` ? '…' : op[0].toUpperCase() + op.slice(1)}
                  </GlassButton>
                ))}
              </>
            )}
            <GlassButton variant="small" onClick={() => setLogsFor(logsFor === st.siteId ? null : st.siteId)}>
              {logsFor === st.siteId ? 'Hide logs' : 'Logs'}
            </GlassButton>
          </div>
          {st.error && <p className="error-text">{st.error}</p>}
          {st.risky?.length > 0 && <p className={s.warnBox}>Needs the server code to start: {st.risky.join(' · ')}</p>}
          <div className={v.facts}>
            {(st.services || []).map((sv) => {
              const c = (st.containers || []).find((x) => x.service === sv.name);
              return (
                <span key={sv.name}>
                  <strong>{sv.name}</strong> {sv.image} — <span className={c?.state === 'running' ? '' : v.down}>{c ? c.state : 'not created'}</span>
                </span>
              );
            })}
          </div>
          {logsFor === st.siteId && <pre className={v.logs}>{(logs?.lines || []).join('\n') || 'No log lines.'}</pre>}
        </div>
      ))}
      {ask && (
        <ServerCodeDialog
          danger
          title={`${ask.op === 'up' ? 'Start' : 'Restart'} ${ask.stack.site}'s stack?`}
          text={`Its compose file asks for: ${ask.risky.join(' · ')}.`}
          confirmLabel={ask.op === 'up' ? 'Up' : 'Restart'}
          agent={agentName}
          onSubmit={(code) => api.post(V(`/vessels/stacks/${ask.stack.siteId}`), { op: ask.op, code })}
          onDone={() => (setAsk(null), refresh())}
          onCancel={() => setAsk(null)}
        />
      )}
    </div>
  );
}

function Images({ isAdmin }) {
  const V = useV();
  const { data, error: loadErr, refresh } = usePoll(V('/vessels/images'), 15_000);
  const { busy, error, run } = useAct(refresh);
  const [image, setImage] = useState('');
  return (
    <div className={v.col}>
      {isAdmin && (
        <form className={s.row} onSubmit={(e) => (e.preventDefault(), image.trim() && run('pull', () => api.post(V('/vessels/images/pull'), { image: image.trim() })).then(() => setImage('')))}>
          <input className={`${s.input} ${s.mono}`} style={{ flex: 1 }} value={image} onChange={(e) => setImage(e.target.value)} placeholder="Pull an image, e.g. postgres:17" aria-label="Image" />
          <GlassButton variant="primary" type="submit" disabled={busy === 'pull' || !image.trim()}>
            {busy === 'pull' ? 'Pulling…' : 'Pull'}
          </GlassButton>
        </form>
      )}
      {(loadErr || error) && <p className="error-text">{loadErr || error}</p>}
      <table className={v.table}>
        <thead>
          <tr>
            <th>Image</th>
            <th>Id</th>
            <th>Size</th>
            <th>Created</th>
            {isAdmin && <th aria-label="Actions" />}
          </tr>
        </thead>
        <tbody>
          {(data?.images || []).map((i) => (
            <tr key={i.id}>
              <td className={s.mono}>{i.tags.join(', ') || '<none>'}</td>
              <td className={s.mono}>{i.id}</td>
              <td>{gb(i.size)}</td>
              <td className={v.muted}>{ago(i.created)}</td>
              {isAdmin && (
                <td className={v.actions}>
                  <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => run(`d${i.id}`, () => api.del(V(`/vessels/images/${i.id}`)))} aria-label={`Remove ${i.tags[0] || i.id}`}>
                    <Icon name="trash" size={13} />
                  </GlassButton>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Simple({ path, cols, row }) {
  const { data, error } = usePoll(path, 20_000);
  const key = path.split('?')[0].split('/').pop();
  return (
    <div className={v.col}>
      {error && <p className="error-text">{error}</p>}
      <table className={v.table}>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {(data?.[key] || []).map((x) => (
            <tr key={x.name || x.id}>
              {row(x).map((cell, i) => (
                <td key={i} className={i === 0 ? s.mono : ''}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** No Docker yet: install it (Docker's apt repo, pinned key) + the Docker helper — server code. */
function InstallDocker() {
  const V = useV();
  const [ask, setAsk] = useState(false);
  const [runId, setRunId] = useState(null);
  const { data: run } = usePoll(runId ? `/ops/runs/${runId}` : null, 3000, { paused: !runId });
  return (
    <div className={s.row}>
      <GlassButton variant="primary" onClick={() => setAsk(true)} disabled={Boolean(runId) && run?.status === 'running'}>
        {runId ? (run?.status === 'running' || !run ? 'Installing Docker…' : run.status === 'success' ? 'Installed — reopen Vessels' : 'Install failed — see Deploy → history') : 'Install Docker'}
      </GlassButton>
      <span className={v.muted}>From Docker&apos;s official apt repository (its signing key is pinned), plus Behemoth&apos;s Docker helper. Behemoth&apos;s user is never added to the docker group.</span>
      {ask && (
        <ServerCodeDialog
          title="Install Docker on this server?"
          text="Installs Docker Engine (docker-ce, containerd, the compose plugin) from Docker's apt repository and starts the Docker helper. Takes a minute or two."
          confirmLabel="Install"
          onSubmit={(code) => api.post(V('/vessels/install'), { code })}
          onDone={(r) => (setRunId(r.runId), setAsk(false))}
          onCancel={() => setAsk(false)}
        />
      )}
    </div>
  );
}

/** An agent's server where Vessels isn't allowed yet: allow it with that agent's code. */
function AllowHere({ server, isAdmin, onDone }) {
  const [ask, setAsk] = useState(false);
  return (
    <div className={v.col}>
      <p className={s.panel}>
        Vessels isn&apos;t allowed on {server.name} yet. Allowing it lets Behemoth list, start, stop and remove containers there through its agent — creating anything risky, a
        command inside a container and risky stacks still need that agent&apos;s code every time.
      </p>
      {!server.online && <p className={v.muted}>The agent on {server.name} is offline.</p>}
      {isAdmin && (
        <div className={s.row}>
          <GlassButton variant="primary" disabled={!server.online} onClick={() => setAsk(true)}>
            Allow Vessels on {server.name}
          </GlassButton>
        </div>
      )}
      {ask && (
        <ServerCodeDialog
          title={`Allow Vessels on ${server.name}?`}
          text="Adds a Docker entry to that agent's allow-list. You can take it away again here."
          agent={server.name}
          confirmLabel="Allow"
          onSubmit={(code) => api.post(`/vessels/servers/${server.id}/allow`, { code })}
          onDone={() => (setAsk(false), onDone())}
          onCancel={() => setAsk(false)}
        />
      )}
    </div>
  );
}

export default function Vessels() {
  const { user } = useApp();
  const isAdmin = user?.role === 'admin';
  const [tab, setTab] = useState(0);
  const { data: sv, refresh: refreshServers } = usePoll('/vessels/servers', 30_000);
  const [pick, setPick] = useState(null);
  const [taking, setTaking] = useState(false);
  const servers = sv?.servers || [];
  const here = servers.find((x) => x.id === pick) || servers[0] || null;
  const on = here && !here.local ? here.id : '';
  const ready = Boolean(here) && (here.local || here.allowed);
  const V = withOn(on);
  const { data: st } = usePoll(ready ? V('/vessels/status') : null, 30_000, { paused: !ready });
  return (
    <Here.Provider value={{ on, agent: on ? here.name : null }}>
      <div className={v.wrap} key={on || 'local'}>
        {servers.length > 1 && (
          <div className={s.row}>
            <select className={s.input} style={{ maxWidth: 320 }} value={here?.id ?? ''} onChange={(e) => setPick(e.target.value)} aria-label="Which server">
              {servers.map((x) => (
                <option key={x.id || 'local'} value={x.id}>
                  {x.name}
                  {x.host ? ' — Behemoth\'s host' : ''}
                  {!x.local && !x.allowed ? ' (not allowed yet)' : ''}
                  {!x.local && !x.online ? ' (offline)' : ''}
                </option>
              ))}
            </select>
            {on && here.allowed && isAdmin && (
              <GlassButton variant="small" onClick={() => setTaking(true)}>
                Stop allowing it here
              </GlassButton>
            )}
          </div>
        )}
        {taking && (
          <ServerCodeDialog
            title={`Stop allowing Vessels on ${here.name}?`}
            text="The Docker entry is taken off that agent's allow-list. Containers keep running — Behemoth just can't reach them any more."
            agent={here.name}
            danger
            confirmLabel="Stop allowing"
            onSubmit={(code) => api.post(`/vessels/servers/${here.id}/disallow`, { code })}
            onDone={() => (setTaking(false), refreshServers())}
            onCancel={() => setTaking(false)}
          />
        )}
        {here && !ready ? (
          <AllowHere server={here} isAdmin={isAdmin} onDone={refreshServers} />
        ) : (
          <VesselsTabs isAdmin={isAdmin} tab={tab} setTab={setTab} st={st} V={V} />
        )}
      </div>
    </Here.Provider>
  );
}

function VesselsTabs({ isAdmin, tab, setTab, st, V }) {
  return (
    <>
      <div className={s.row}>
        <GlassTabBar glassProps={TAB_BAR_GLASS} className={v.tabs} value={tab} onChange={setTab} role="tablist" aria-label="Vessels">
          {['Containers', 'Stacks', 'Images', 'Volumes', 'Networks'].map((t, i) => (
            <button key={t} type="button" role="tab" data-gp-item aria-selected={i === tab} className={v.tab}>
              {t}
            </button>
          ))}
        </GlassTabBar>
        <span className={s.spacer} />
        {st?.version && (
          <span className={v.muted}>
            Docker {st.version} · {st.os}/{st.arch}
          </span>
        )}
      </div>
      {st?.unavailable ? (
        <div className={v.col}>
          <p className={s.warnBox}>{st.unavailable}</p>
          {st.canInstall && isAdmin && <InstallDocker />}
        </div>
      ) : st?.ok === false ? (
        <p className={s.warnBox}>{st.error}</p>
      ) : (
        <>
          {tab === 0 && <Containers isAdmin={isAdmin} />}
          {tab === 1 && <Stacks isAdmin={isAdmin} />}
          {tab === 2 && <Images isAdmin={isAdmin} />}
          {tab === 3 && <Simple path={V('/vessels/volumes')} cols={['Volume', 'Driver', 'Created']} row={(x) => [x.name, x.driver, x.created ? new Date(x.created).toLocaleString() : '']} />}
          {tab === 4 && <Simple path={V('/vessels/networks')} cols={['Network', 'Driver', 'Scope', 'Internal']} row={(x) => [x.name, x.driver, x.scope, x.internal ? 'yes' : 'no']} />}
        </>
      )}
    </>
  );
}
