/**
 * =============================================================================
 * apps/uptime/StatusPages.jsx — Uptime → Status pages (Phase 17)
 * =============================================================================
 * Public status pages: which monitors (under PUBLIC names — visitors never
 * see URLs, hosts or errors), whose maintenance windows, a title, intro,
 * accent colour and logo; short incident notes ("Investigating slow
 * checkout" → resolved); a live PREVIEW (the very page that is published,
 * with its current data). Behemoth writes the page as static files every
 * minute (the folder is shown). PUBLISH puts a page on its own domain
 * (Phase 16's hosting: the exact file first, then the server code — or Caddy
 * in Docker); the TUNNEL (Cloudflare) puts every page on the internet
 * without an open port — it reaches only the status files, never Behemoth.
 * Server: /api/uptime/status-pages (status/index.js)
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import { useSites } from '../../lib/sites.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import Icon from '../../components/Icon.jsx';
import { ago } from '../soc/common.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import { HostingDialog } from '../sites/Hosting.jsx';
import s from '../soc/soc.module.css';
import u from './Uptime.module.css';

const NOTE_STATES = { investigating: 'Investigating', identified: 'Identified', monitoring: 'Monitoring', resolved: 'Resolved' };

/**
 * The published page itself (byte for byte, its script allowed by hash in
 * Behemoth's CSP), reading its status.json + logo from the preview route.
 */
function Preview({ id }) {
  const { data } = usePoll(`/uptime/status-pages/${id}/preview`, 60_000);
  if (!data) return <p className={u.muted}>Loading the preview…</p>;
  const html = data.html.replace('<head>', `<head>\n<base href="/api/uptime/status-pages/${id}/files/">`);
  return <iframe className={u.statusPreview} title="Status page preview" sandbox="allow-scripts allow-same-origin" srcDoc={html} />;
}

function Editor({ page, monitors, onCancel, onSaved }) {
  const { sites } = useSites();
  const [f, setF] = useState(() => ({
    title: page?.title || '',
    slug: page?.slug || '',
    intro: page?.intro || '',
    components: page?.components || [],
    sites: page?.sites || [],
    accent: page?.accent || '#4f7cff',
    domain: page?.domain || '',
    https: page?.https || 'letsencrypt',
    email: page?.email || '',
    agree: page?.agree || false,
    logo: undefined, // undefined = keep · null = remove · { type, data } = new
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const has = (id) => f.components.some((c) => c.monitorId === id);
  const toggle = (m) => setF({ ...f, components: has(m._id) ? f.components.filter((c) => c.monitorId !== m._id) : [...f.components, { monitorId: m._id, label: '' }] });
  const label = (id, v) => setF({ ...f, components: f.components.map((c) => (c.monitorId === id ? { ...c, label: v } : c)) });
  const pickLogo = (file) => {
    if (!file) return;
    const r = new FileReader();
    r.onload = () => setF({ ...f, logo: { type: file.type, data: String(r.result).split(',')[1] } });
    r.readAsDataURL(file);
  };
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { ...f, ...(f.logo === undefined ? {} : { logo: f.logo }) };
      if (f.logo === undefined) delete body.logo;
      onSaved(page ? await api.put(`/uptime/status-pages/${page.id}`, body) : await api.post('/uptime/status-pages', body));
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={`${s.dialog} ${u.statusEditor}`} onSubmit={save} role="dialog" aria-modal="true" aria-labelledby="sp-title">
        <h3 id="sp-title">{page ? `Edit ${page.title}` : 'New status page'}</h3>
        <div className={s.row}>
          <label className={s.label} style={{ flex: 2 }}>
            Title
            <input className={s.input} value={f.title} maxLength={80} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Acme status" autoFocus />
          </label>
          <label className={s.label} style={{ flex: 1 }}>
            Short name (its folder{page ? ' — fixed' : ''})
            <input className={`${s.input} ${s.mono}`} value={f.slug} disabled={Boolean(page)} onChange={(e) => setF({ ...f, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })} placeholder="status" />
          </label>
        </div>
        <label className={s.label}>
          Intro (optional)
          <input className={s.input} value={f.intro} maxLength={400} onChange={(e) => setF({ ...f, intro: e.target.value })} placeholder="Live status of our services." />
        </label>
        <div className={s.label}>
          What it shows — tick monitors and give each a PUBLIC name (visitors never see URLs, hosts or errors)
          <div className={u.statusPick}>
            {monitors.map((m) => (
              <div key={m._id} className={s.row}>
                <label className={s.checkLabel} style={{ flex: 1 }}>
                  <input type="checkbox" className={s.check} checked={has(m._id)} onChange={() => toggle(m)} />
                  {m.name}
                </label>
                {has(m._id) && <input className={s.input} style={{ flex: 1 }} value={f.components.find((c) => c.monitorId === m._id).label} maxLength={60} onChange={(e) => label(m._id, e.target.value)} placeholder="Public name, e.g. Website" aria-label={`Public name for ${m.name}`} />}
              </div>
            ))}
            {!monitors.length && <p className={u.muted}>No monitors yet — add some in the Monitors tab.</p>}
          </div>
        </div>
        {sites?.length > 0 && (
          <div className={s.label}>
            Show the maintenance windows of
            <div className={s.row} style={{ flexWrap: 'wrap' }}>
              {sites.map((x) => (
                <label key={x.id} className={s.checkLabel}>
                  <input type="checkbox" className={s.check} checked={f.sites.includes(x.id)} onChange={(e) => setF({ ...f, sites: e.target.checked ? [...f.sites, x.id] : f.sites.filter((y) => y !== x.id) })} />
                  {x.name}
                </label>
              ))}
            </div>
          </div>
        )}
        <div className={s.row}>
          <label className={s.label}>
            Accent colour
            <input type="color" className={u.color} value={f.accent} onChange={(e) => setF({ ...f, accent: e.target.value })} />
          </label>
          <label className={s.label} style={{ flex: 1 }}>
            Logo (PNG, JPEG or WebP, ≤ 200 KB){page?.logo && f.logo === undefined ? ' — one is set' : ''}
            <input type="file" accept="image/png,image/jpeg,image/webp" className={s.input} onChange={(e) => pickLogo(e.target.files?.[0])} />
          </label>
          {page?.logo && f.logo !== null && (
            <GlassButton variant="small" onClick={() => setF({ ...f, logo: null })}>
              Remove logo
            </GlassButton>
          )}
        </div>
        <div className={s.row}>
          <label className={s.label} style={{ flex: 1 }}>
            Custom domain (optional — then Publish serves it there)
            <input className={`${s.input} ${s.mono}`} value={f.domain} onChange={(e) => setF({ ...f, domain: e.target.value.trim().toLowerCase() })} placeholder="status.example.com" />
          </label>
          {f.domain && (
            <label className={s.label}>
              HTTPS
              <GlassSelect className={s.select} value={f.https} onChange={(e) => setF({ ...f, https: e.target.value })}>
                <option value="letsencrypt">Let&apos;s Encrypt</option>
                <option value="cloudflare">Cloudflare origin certificate</option>
                <option value="none">HTTP only (a proxy does HTTPS)</option>
              </GlassSelect>
            </label>
          )}
        </div>
        {f.domain && f.https === 'letsencrypt' && (
          <div className={s.row}>
            <input className={s.input} style={{ flex: 1 }} type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value.trim() })} placeholder="Email for certificate notices" aria-label="Email for certificate notices" />
            <label className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={f.agree} onChange={(e) => setF({ ...f, agree: e.target.checked })} />
              <span>
                I agree to Let&apos;s Encrypt&apos;s{' '}
                <a href="https://letsencrypt.org/repository/" target="_blank" rel="noreferrer">
                  Subscriber Agreement
                </a>
              </span>
            </label>
          </div>
        )}
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy}>
            {busy ? 'Saving…' : page ? 'Save' : 'Make it'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

function Notes({ page, onChanged }) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [state, setState] = useState('investigating');
  const [error, setError] = useState('');
  const post = async (payload) => {
    setError('');
    try {
      await api.post(`/uptime/status-pages/${page.id}/notes`, payload);
      onChanged();
    } catch (e) {
      if (!e.cancelled) setError(e.message);
    }
  };
  return (
    <div className={u.statusNotes}>
      <strong>Incident notes</strong>
      {(page.notes || []).map((n) => (
        <div key={n.id} className={s.row}>
          <span className={`${s.pill} ${n.state === 'resolved' ? s.pillOk : s.pillBad}`}>{NOTE_STATES[n.state]}</span>
          <span style={{ flex: 1 }}>
            {n.title} <span className={u.muted}>· {ago(n.updatedAt || n.at)}</span>
          </span>
          {n.state !== 'resolved' && (
            <GlassSelect className={s.select} value={n.state} onChange={(e) => post({ noteId: n.id, state: e.target.value })} aria-label={`State of ${n.title}`}>
              {Object.entries(NOTE_STATES).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </GlassSelect>
          )}
        </div>
      ))}
      <div className={s.row}>
        <input className={s.input} style={{ flex: 1 }} value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="New note, e.g. Slow checkout" />
        <input className={s.input} style={{ flex: 2 }} value={body} maxLength={1000} onChange={(e) => setBody(e.target.value)} placeholder="What visitors should know (optional)" />
        <GlassSelect className={s.select} value={state} onChange={(e) => setState(e.target.value)} aria-label="State">
          {Object.entries(NOTE_STATES).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </GlassSelect>
        <GlassButton variant="small" onClick={() => title.trim() && post({ title, body, state }).then(() => (setTitle(''), setBody('')))} disabled={!title.trim()}>
          Post
        </GlassButton>
      </div>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

/** The Cloudflare tunnel: every page on the internet without an open port. */
function Tunnel({ isAdmin }) {
  const { data: t, refresh } = usePoll(isAdmin ? '/uptime/status-tunnel' : null, 5000);
  const [ask, setAsk] = useState(null); // 'quick' | 'named' | 'stop'
  const [token, setToken] = useState('');
  const [hostname, setHostname] = useState('');
  if (!isAdmin || !t) return null;
  const running = t.active;
  return (
    <div className={u.statusCard}>
      <div className={s.row}>
        <strong>Cloudflare tunnel</strong>
        {running ? <span className={`${s.pill} ${s.pillOk}`}>on ({t.mode})</span> : <span className={s.pill}>off</span>}
        {t.publicUrl && (
          <a href={t.publicUrl} target="_blank" rel="noreferrer" className={s.mono}>
            {t.publicUrl}
          </a>
        )}
        <span className={s.spacer} />
        {t.mode === 'helper' && !running && (
          <>
            <GlassButton variant="small" onClick={() => setAsk('quick')}>
              Quick tunnel (try it)
            </GlassButton>
            <GlassButton variant="small" onClick={() => (setHostname(t.hostname || ''), setAsk('named'))}>
              My own tunnel…
            </GlassButton>
          </>
        )}
        {t.mode === 'helper' && running && (
          <GlassButton variant="small" onClick={() => setAsk('stop')}>
            Stop
          </GlassButton>
        )}
      </div>
      <p className={u.muted} style={{ margin: 0 }}>
        Puts the status pages on the internet without opening a port — pages are at <span className={s.mono}>&lt;address&gt;/&lt;short name&gt;/</span>. The tunnel reaches only the status files (a local listener on 127.0.0.1:8099), never Behemoth.
      </p>
      {t.mode === 'container' && (
        <div className={u.muted}>
          In Docker, cloudflared is a compose service:
          <pre className={u.pre}>{`${t.docker.quick}
${t.docker.named}`}</pre>
        </div>
      )}
      {t.mode === 'none' && <p className={u.muted}>{t.note}</p>}
      {t.error && <p className="error-text">{t.error}</p>}
      {ask && (
        <ServerCodeDialog
          danger={ask === 'stop'}
          title={ask === 'stop' ? 'Stop the tunnel?' : ask === 'quick' ? 'Start a quick tunnel?' : 'Start your Cloudflare tunnel?'}
          text={
            ask === 'quick'
              ? 'Installs the pinned cloudflared (checksum-checked) and gives the status pages a random trycloudflare.com address. Good for trying it; the address changes when it restarts.'
              : ask === 'named'
                ? 'In Cloudflare (Zero Trust → Networks → Tunnels) create a tunnel, set its public hostname to point at http://localhost:8099, and paste its token here. The token is kept sealed in Behemoth and root-only on the server.'
                : 'The status pages stop being reachable through Cloudflare.'
          }
          confirmLabel={ask === 'stop' ? 'Stop' : 'Start'}
          onSubmit={(code) => (ask === 'stop' ? api.post('/uptime/status-tunnel/stop', { code }) : api.post('/uptime/status-tunnel/start', { code, mode: ask, token: token || undefined, hostname }))}
          onDone={() => (setAsk(null), setToken(''), refresh())}
          onCancel={() => setAsk(null)}
        >
          {ask === 'named' && (
            <>
              <label className={s.label}>
                Tunnel token{t.tokenSaved ? ' (one is saved — leave empty to reuse it)' : ''}
                <input className={`${s.input} ${s.mono}`} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value.trim())} placeholder="eyJh…" />
              </label>
              <label className={s.label}>
                Its public hostname (to show the address)
                <input className={`${s.input} ${s.mono}`} value={hostname} onChange={(e) => setHostname(e.target.value.trim().toLowerCase())} placeholder="status.example.com" />
              </label>
            </>
          )}
        </ServerCodeDialog>
      )}
    </div>
  );
}

export default function StatusPages({ isAdmin, monitors }) {
  const { data, error, refresh } = usePoll('/uptime/status-pages', 30_000);
  const [edit, setEdit] = useState(null); // null | {} | page
  const [open, setOpen] = useState(null); // page id with its preview open
  const [deleting, setDeleting] = useState(null);
  const [publish, setPublish] = useState(null); // the page whose Publish dialog is open
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const pages = data?.pages || [];
  const del = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.del(`/uptime/status-pages/${deleting.id}`);
      setDeleting(null);
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={u.statusWrap}>
      <div className={s.row}>
        <p className={u.muted} style={{ margin: 0 }}>
          Public pages showing chosen monitors under public names — no URLs, hosts or errors. Written as static files every minute{data?.dir ? ` into ${data.dir}` : ''}; Behemoth itself is never behind them.
        </p>
        <span className={s.spacer} />
        {isAdmin && (
          <GlassButton variant="primary" onClick={() => setEdit({})}>
            <Icon name="plus" /> New status page
          </GlassButton>
        )}
      </div>
      {error && <p className="error-text">{error}</p>}
      <Tunnel isAdmin={isAdmin} />
      {!pages.length && data && <p className={u.muted}>No status pages yet.</p>}
      {pages.map((p) => (
        <div key={p.id} className={u.statusCard}>
          <div className={s.row}>
            <strong>{p.title}</strong>
            <span className={u.muted}>
              {p.components.length} component(s) · <span className={s.mono}>{p.path}</span>
            </span>
            <span className={s.spacer} />
            <GlassButton variant="small" onClick={() => setOpen(open === p.id ? null : p.id)}>
              <Icon name="eye" size={13} /> {open === p.id ? 'Hide preview' : 'Preview'}
            </GlassButton>
            {isAdmin && (
              <>
                {p.domain && (
                  <GlassButton variant="small" onClick={() => setPublish(p)} title={`Serve it on ${p.domain}`}>
                    <Icon name="globe" size={13} /> {p.hosting?.status?.state === 'ok' ? 'Published' : 'Publish'}
                  </GlassButton>
                )}
                <GlassButton variant="small" onClick={() => setEdit(p)}>
                  <Icon name="edit" size={13} /> Edit
                </GlassButton>
                <GlassButton variant="small" onClick={() => setDeleting(p)} aria-label={`Delete ${p.title}`}>
                  <Icon name="trash" size={13} />
                </GlassButton>
              </>
            )}
          </div>
          {isAdmin && <Notes page={p} onChanged={refresh} />}
          {open === p.id && <Preview id={p.id} />}
        </div>
      ))}
      {publish && (
        <HostingDialog
          site={{ id: publish.id, name: publish.title, domain: publish.domain, hosting: { ...publish.hosting, https: publish.https }, hostingMode: publish.hostingMode }}
          api={{ live: `/uptime/status-pages/${publish.id}`, preview: `/uptime/status-pages/${publish.id}/publish/preview`, apply: `/uptime/status-pages/${publish.id}/publish`, remove: `/uptime/status-pages/${publish.id}/unpublish` }}
          onClose={() => setPublish(null)}
          onChanged={refresh}
        />
      )}
      {edit && <Editor page={edit.id ? edit : null} monitors={monitors} onCancel={() => setEdit(null)} onSaved={() => (setEdit(null), refresh())} />}
      {deleting && <ConfirmPanel title={`Delete ${deleting.title}?`} text="Its public files are removed too." actions={[{ label: 'Delete', variant: 'danger', onClick: del }]} busy={busy} error={err} onCancel={() => (setDeleting(null), setErr(''))} />}
    </div>
  );
}
