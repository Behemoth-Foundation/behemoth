/**
 * =============================================================================
 * apps/sites/Agents.jsx — Behemoth agents (other servers) in the Sites app
 * =============================================================================
 * AgentsPanel    every agent: online?, host, OS, version, CPU / memory /
 *                disk, what's approved on it. Admins: "Add a server" (a
 *                one-time install command — 1 h), rename, remove.
 * SiteAgentRow   on an agent-hosted site's card: which server, is the site
 *                approved there, "Approve on its server…" (the AGENT's code).
 * FeedDialog     the site's block-list feed token for @behemoth/agent-node
 *                (shown once) + how to use it.
 * Server: /api/agents (routes/agents.js), /api/sites/:id/agent/…,
 * /api/sites/:id/feed-token.
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import { ago } from '../soc/common.jsx';
import s from '../soc/soc.module.css';
import st from './Sites.module.css';

const gb = (n) => (n == null ? '?' : `${(n / 1024 ** 3).toFixed(n < 10 * 1024 ** 3 ? 1 : 0)} GB`);
const pct = (u, t) => (t ? Math.round((u / t) * 100) : null);
const uptime = (sec) => (!sec ? '?' : sec >= 86_400 ? `${Math.floor(sec / 86_400)} d` : sec >= 3600 ? `${Math.floor(sec / 3600)} h` : `${Math.max(1, Math.floor(sec / 60))} min`);
const FIREWALL = { nft: 'nftables', ufw: 'UFW', pf: 'pf' };

/** A tiny line of the last half hour (0–100 %), drawn with currentColor. */
function Spark({ points, label }) {
  const vals = points.filter((v) => v != null);
  if (vals.length < 2) return null;
  const w = 64;
  const h = 16;
  const d = vals.map((v, i) => `${i ? 'L' : 'M'}${((i / (vals.length - 1)) * w).toFixed(1)},${(h - (Math.min(Math.max(v, 0), 100) / 100) * h).toFixed(1)}`).join(' ');
  return (
    <svg className={st.spark} width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${label}, the last half hour`}>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** Lines of logs shipped: today + the last 7 days. */
function shippedText(sh) {
  const today = sh?.[new Date().toISOString().slice(0, 10)] || 0;
  const week = Object.values(sh || {}).reduce((a, n) => a + n, 0);
  return `${today.toLocaleString()} today · ${week.toLocaleString()} in 7 days`;
}

export function CopyBox({ text }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* the text can still be selected by hand */
    }
  };
  return (
    <div className={st.copyBox}>
      <code className={s.mono}>{text}</code>
      <GlassButton variant="small" onClick={copy}>
        <Icon name={copied ? 'check' : 'copy'} size={13} /> {copied ? 'Copied' : 'Copy'}
      </GlassButton>
    </div>
  );
}

/** "Add a server": a name → the one-time install command. */
function AddServer({ onClose }) {
  const [name, setName] = useState('');
  const [out, setOut] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const make = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      setOut(await api.post('/agents/token', { name }));
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className={st.agentAdd} onSubmit={make}>
      {!out ? (
        <>
          <p className={st.hint}>
            The Behemoth agent runs on the other server, ships its logs to the SOC and does what you approve there (deploys, .env changes, restarts, firewall blocks). It only calls out to Behemoth — no port is opened on that server.
          </p>
          <label className={s.label}>
            Name for the server (optional — else its hostname)
            <input className={s.input} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. Web 1" autoFocus />
          </label>
          {error && <p className={s.warnBox}>{error}</p>}
          <div className={s.row}>
            <span className={s.spacer} />
            <GlassButton variant="ghost" onClick={onClose}>
              Cancel
            </GlassButton>
            <GlassButton variant="primary" type="submit" disabled={busy}>
              {busy ? 'Making…' : 'Make the install command'}
            </GlassButton>
          </div>
        </>
      ) : (
        <>
          <p style={{ margin: 0 }}>
            {out.flavor === 'go' ? 'On the other server (Linux with systemd, or a Mac)' : 'On the other server (Ubuntu / Debian with systemd)'}, as a user who can sudo, run this <strong>once</strong> — it works until{' '}
            {new Date(out.expiresAt).toLocaleTimeString()}:
          </p>
          <CopyBox text={out.command} />
          <ol className={st.hint} style={{ margin: 0, paddingLeft: 18 }}>
            <li>
              {out.flavor === 'go'
                ? 'It installs the agent — one small program, checked against its signed release (root-owned, its own systemd / launchd service).'
                : 'It installs Node.js if needed and the agent (root-owned, its own systemd service).'}
            </li>
            <li>
              It shows a <strong>QR code</strong>: scan it into your authenticator (entry “Behemoth agent: …”) and type the code it shows. That code is asked whenever something is approved, deployed or saved on that server — Behemoth never knows its secret.
            </li>
            <li>The server then appears here as online.</li>
          </ol>
          {out.flavor === 'go' && out.nodeCommand && (
            <details className={st.hint}>
              <summary>The Node.js agent instead (supported for one more version)</summary>
              <CopyBox text={out.nodeCommand} />
            </details>
          )}
          {out.pinned && <p className={st.hint}>Behemoth has a self-signed certificate, so the command pins its key (--pin) — the agent trusts exactly this Behemoth.</p>}
          <div className={s.row}>
            <span className={s.spacer} />
            <GlassButton variant="primary" onClick={onClose}>
              Done
            </GlassButton>
          </div>
        </>
      )}
    </form>
  );
}

/** The servers list. As a dialog (Sites → Servers), or inline (the Agents app). */
export function AgentsPanel({ isAdmin, onClose, inline = false }) {
  const { data, error, refresh } = usePoll('/agents', 10_000);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [renaming, setRenaming] = useState(null); // { id, name }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const doRemove = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.del(`/agents/${removing.id}`);
      setRemoving(null);
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  const doRename = async (e) => {
    e.preventDefault();
    try {
      await api.put(`/agents/${renaming.id}`, { name: renaming.name });
      setRenaming(null);
      refresh();
    } catch (e2) {
      if (!e2.cancelled) setErr(e2.message);
    }
  };

  const list = data?.agents || [];
  return (
    <div className={inline ? undefined : s.dialogWrap} onMouseDown={inline ? undefined : (e) => e.target === e.currentTarget && onClose()}>
      <div className={inline ? st.agentsInline : `${s.dialog} ${st.agentsDialog}`} role={inline ? undefined : 'dialog'} aria-modal={inline ? undefined : 'true'} aria-labelledby="agents-title">
        <div className={s.row}>
          <h3 id="agents-title">Servers (Behemoth agents)</h3>
          <span className={s.spacer} />
          {isAdmin && !adding && (
            <GlassButton variant="primary" onClick={() => setAdding(true)}>
              <Icon name="plus" /> Add a server
            </GlassButton>
          )}
          {!inline && (
            <GlassButton variant="icon" onClick={onClose} aria-label="Close">
              <Icon name="x" />
            </GlassButton>
          )}
        </div>
        {adding && (
          <AddServer
            onClose={() => {
              setAdding(false);
              refresh();
            }}
          />
        )}
        {error && <p className="error-text">{error}</p>}
        {err && <p className={s.warnBox}>{err}</p>}
        {!data ? (
          <p>Loading…</p>
        ) : !list.length ? (
          <p className={s.empty}>No other servers yet. {isAdmin ? 'Add one to manage sites that run there.' : ''}</p>
        ) : (
          <ul className={st.agentList}>
            {list.map((a) => {
              const x = a.stats;
              return (
                <li key={a.id} className={st.agentCard}>
                  <div className={s.row}>
                    <span className={`${st.dot} ${a.online ? st.dotOk : st.dotBad}`} title={a.online ? 'Online' : 'Offline'} />
                    {renaming?.id === a.id ? (
                      <form onSubmit={doRename} className={s.row} style={{ flex: 1 }}>
                        <input className={s.input} value={renaming.name} maxLength={60} onChange={(e) => setRenaming({ ...renaming, name: e.target.value })} autoFocus />
                        <GlassButton variant="small" type="submit">
                          Save
                        </GlassButton>
                        <GlassButton variant="small" onClick={() => setRenaming(null)}>
                          Cancel
                        </GlassButton>
                      </form>
                    ) : (
                      <div className={st.title}>
                        <strong>{a.name}</strong>
                        <span className={st.meta}>
                          {a.hostname} · {a.os || '?'} · {a.flavor === 'go' ? 'Go agent' : 'agent'} {a.version || '?'} · {a.online ? 'online' : a.lastSeen ? `last seen ${ago(a.lastSeen)}` : 'never connected'}
                          {a.lastIp ? ` · ${a.lastIp}` : ''}
                        </span>
                      </div>
                    )}
                    <span className={s.spacer} />
                    {isAdmin && renaming?.id !== a.id && (
                      <div className={st.actions}>
                        <GlassButton variant="small" onClick={() => setRenaming({ id: a.id, name: a.name })}>
                          <Icon name="edit" size={13} /> Rename
                        </GlassButton>
                        <GlassButton variant="small" onClick={() => (setErr(''), setRemoving(a))} aria-label={`Remove ${a.name}`}>
                          <Icon name="trash" size={13} />
                        </GlassButton>
                      </div>
                    )}
                  </div>
                  {x && (
                    <div className={st.agentStats}>
                      <span>
                        CPU {x.cpuPct ?? '–'}% <Spark points={(a.history || []).map((p) => p.cpu)} label="CPU" /> · load {x.load?.join(' ')}
                      </span>
                      <span>
                        Memory {pct(x.mem?.used, x.mem?.total)}% of {gb(x.mem?.total)} <Spark points={(a.history || []).map((p) => p.mem)} label="Memory" />
                      </span>
                      <span>
                        Disk {pct(x.disk?.used, x.disk?.total)}% of {gb(x.disk?.total)}
                      </span>
                      <span>Up {uptime(x.uptimeSec)}</span>
                      <span>Firewall: {FIREWALL[a.firewall] || 'none'}</span>
                      <span>Last contact {a.lastSeen ? ago(a.lastSeen) : 'never'}</span>
                      <span>Logs shipped: {shippedText(a.shipped)}</span>
                    </div>
                  )}
                  <span className={st.meta}>
                    Approved on it: {a.allow.length ? a.allow.map((e) => (e.kind === 'host' ? 'Behemoth’s host (services, Ubuntu updates, reboot)' : `${e.kind === 'deploy' ? 'deploy' : 'site'} “${e.name || e.id}”`)).join(', ') : 'nothing yet'}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {removing && (
        <ConfirmPanel
          title={`Remove ${removing.name}?`}
          text="Behemoth stops trusting this agent: its next call is refused and it stops by itself. Nothing on that server is changed — to uninstall it there: sudo systemctl disable --now behemoth-agent && sudo rm -rf /opt/behemoth-agent /etc/behemoth-agent /var/lib/behemoth-agent."
          actions={[{ label: 'Remove', variant: 'danger', onClick: doRemove }]}
          busy={busy}
          error={err}
          onCancel={() => (setRemoving(null), setErr(''))}
        />
      )}
    </div>
  );
}

const APPROVAL = {
  approved: ['approved on its server', 'pillOk'],
  changed: ['changed — approve again', 'pillBad'],
  not_approved: ['not approved on its server yet', 'pillBad'],
};

/** On an agent-hosted site's card: where it is + approval + the buttons. */
export function SiteAgentRow({ site, isAdmin, onChanged }) {
  const [dialog, setDialog] = useState(null); // 'approve' | 'remove'
  const a = site.agent;
  if (!a) return null;
  const [label, cls] = APPROVAL[a.status] || APPROVAL.not_approved;
  return (
    <div className={st.agentRow}>
      <Icon name="server" size={13} />
      <span>
        On <strong>{a.name}</strong> {a.online ? '' : '(offline)'}
      </span>
      <span className={`${s.pill} ${s[cls] || ''}`}>{label}</span>
      {a.approvedBy && a.status === 'approved' && <span className={st.meta}>by {a.approvedBy}</span>}
      <span className={s.spacer} />
      {isAdmin && a.status !== 'approved' && (
        <GlassButton variant="small" disabled={!a.online} onClick={() => setDialog('approve')}>
          Approve on its server…
        </GlassButton>
      )}
      {isAdmin && a.status !== 'not_approved' && (
        <GlassButton variant="small" disabled={!a.online} onClick={() => setDialog('remove')}>
          Revoke…
        </GlassButton>
      )}
      {dialog === 'approve' && (
        <ServerCodeDialog
          agent={a.name}
          title={`Approve ${site.name} on ${a.name}?`}
          text={`The agent checks the folder ${site.root}${site.envFile ? `, the .env` : ''}${site.logs.length ? `, ${site.logs.length} log(s)` : ''}${site.process?.kind !== 'none' ? ` and ${site.process.kind} “${site.process.name}”` : ''}, then lets Behemoth read the .env and logs and restart the process. Saving the .env still needs this code every time.`}
          confirmLabel="Approve"
          onSubmit={(code) => api.post(`/sites/${site.id}/agent/approve`, { code })}
          onDone={() => (setDialog(null), onChanged())}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === 'remove' && (
        <ServerCodeDialog
          agent={a.name}
          danger
          title={`Revoke ${site.name} on ${a.name}?`}
          text="The agent takes the site off its allow-list: Behemoth can no longer read its .env or logs or restart it. Nothing on the server is deleted."
          confirmLabel="Revoke"
          onSubmit={(code) => api.post(`/sites/${site.id}/agent/remove`, { code })}
          onDone={() => (setDialog(null), onChanged())}
          onCancel={() => setDialog(null)}
        />
      )}
    </div>
  );
}

/** The block-list feed token for @behemoth/agent-node (shown once). */
export function FeedDialog({ site, onClose, onChanged }) {
  const [out, setOut] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const make = async () => {
    setBusy(true);
    setError('');
    try {
      setOut(await api.post(`/sites/${site.id}/feed-token`));
      onChanged();
    } catch (e) {
      if (!e.cancelled) setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const feedUrl = `${window.location.origin}/feed/blocklist.txt`;
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className={`${s.dialog} ${st.agentsDialog}`} role="dialog" aria-modal="true" aria-labelledby="feed-title">
        <h3 id="feed-title">App package — {site.name}</h3>
        <p className={st.hint} style={{ margin: 0 }}>
          <strong>@behemoth/agent-node</strong> (packages/agent-node in Behemoth) connects a Node app: a security log in ECS format (add it to this site&apos;s logs as “JSON lines”), a honeypot, maintenance notices — and it refuses every address the SOC blocks, using this site&apos;s block-list feed:
        </p>
        <CopyBox text={feedUrl} />
        {out ? (
          <>
            <p style={{ margin: 0 }}>The feed token — shown only now. Put it in the app&apos;s .env as BEHEMOTH_FEED_TOKEN:</p>
            <CopyBox text={out.token} />
          </>
        ) : (
          <p className={st.hint} style={{ margin: 0 }}>
            {site.feed ? `A token was made ${ago(site.feed.createdAt)} by ${site.feed.createdBy}${site.feed.lastFetchAt ? `, last used ${ago(site.feed.lastFetchAt)}` : ', not used yet'}. A new one replaces it.` : 'No token yet.'}
          </p>
        )}
        <pre className={st.snippet}>{`const { blocklist } = require('@behemoth/agent-node');
app.use(blocklist({
  url: '${feedUrl}',
  token: process.env.BEHEMOTH_FEED_TOKEN,
}));`}</pre>
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          {!out && (
            <GlassButton variant="ghost" onClick={make} disabled={busy}>
              {busy ? 'Making…' : site.feed ? 'Make a new token' : 'Make a token'}
            </GlassButton>
          )}
          <GlassButton variant="primary" onClick={onClose} disabled={busy}>
            Done
          </GlassButton>
        </div>
      </div>
    </div>
  );
}
