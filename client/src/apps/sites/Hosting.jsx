/**
 * =============================================================================
 * apps/sites/Hosting.jsx — A site's web server ("Serve it", Phase 16)
 * =============================================================================
 *   <HostingFields f={…} setF={…} mode=… />   the wizard's "Serve it" step
 *   <HostingDialog site onClose onChanged />    the card's Hosting button:
 *        status (last apply / remove, its URL, certificate expiry, errors),
 *        the EXACT file that will be written (GET …/hosting/preview — nothing
 *        hidden behind the button), a pasted Cloudflare origin certificate,
 *        "Set it up" / "Remove" — with the SERVER code (this server: the root
 *        ops helper) or that server's AGENT code; in Docker (Caddy) only the
 *        sign-in step-up. A running apply is followed live (its log).
 * Server: routes/sites.js → sites/hosting.js (+ ops-helper/hosting.js,
 * agent-go/hosting.go, Caddy in Docker).
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import usePoll from '../../lib/usePoll.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import Icon from '../../components/Icon.jsx';
import { ago } from '../soc/common.jsx';
import s from '../soc/soc.module.css';
import st from './Sites.module.css';

export const HOSTING_TYPES = {
  none: "Don't set up — it's already served (or not a website)",
  static: 'Static files (HTML, a built single-page app…)',
  proxy: 'An app on a port (Node, Python, Go…) — reverse proxy',
  php: 'PHP (nginx + PHP-FPM)',
};
const HTTPS_LABEL = { letsencrypt: "HTTPS — Let's Encrypt (free, renewed automatically)", cloudflare: 'HTTPS — a Cloudflare origin certificate (paste it)', none: 'HTTP only (something in front does HTTPS)' };

export const emptyHosting = () => ({ type: 'none', webRoot: '', spa: false, port: '', host: '', www: false, https: 'letsencrypt', email: '', agree: false, maxBodyMB: 50, app: { command: '', user: '' } });

/** The wizard step. mode: helper | agent | container | none (where it'd be applied). */
export function HostingFields({ f, setF, onAgent }) {
  const h = f.hosting;
  const set = (k, v) => setF({ ...f, hosting: { ...h, [k]: v } });
  const container = !onAgent && h._mode === 'container';
  return (
    <>
      <label className={s.label}>
        What Behemoth sets up
        <GlassSelect className={s.select} value={h.type} onChange={(e) => set('type', e.target.value)}>
          {Object.entries(HOSTING_TYPES).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </GlassSelect>
      </label>
      {h.type !== 'none' && (
        <>
          {!f.domain && <p className={s.warnBox}>Hosting needs the site&apos;s domain — set it in Basics.</p>}
          {(h.type === 'static' || h.type === 'php') && (
            <div className={s.row}>
              <label className={s.label} style={{ flex: 1 }}>
                Web folder inside {f.root || 'the site folder'} (optional)
                <input className={`${s.input} ${s.mono}`} value={h.webRoot} onChange={(e) => set('webRoot', e.target.value.trim())} placeholder="public, dist, build… (empty = the site folder)" />
              </label>
              {h.type === 'static' && (
                <label className={s.checkLabel}>
                  <input type="checkbox" className={s.check} checked={h.spa} onChange={(e) => set('spa', e.target.checked)} />
                  Single-page app (unknown paths → index.html)
                </label>
              )}
            </div>
          )}
          {h.type === 'proxy' && (
            <>
              <div className={s.row}>
                {container && (
                  <label className={s.label} style={{ flex: 1 }}>
                    App host (a container name, or host.docker.internal)
                    <input className={`${s.input} ${s.mono}`} value={h.host} onChange={(e) => set('host', e.target.value.trim())} placeholder="host.docker.internal" />
                  </label>
                )}
                <label className={s.label}>
                  Its port {container ? '' : 'on 127.0.0.1'}
                  <input className={`${s.input} ${s.mono}`} inputMode="numeric" value={h.port} onChange={(e) => set('port', e.target.value.replace(/\D/g, '').slice(0, 5))} placeholder="3000" />
                </label>
              </div>
              {!container && (
                <>
                  <p className={st.hint}>Optional: let Behemoth run the app as its own systemd service (restarted on failure, its .env loaded, never as root) — then the Updates app and .env saves can restart it.</p>
                  <div className={s.row}>
                    <label className={s.label} style={{ flex: 2 }}>
                      Command (full path, no shell)
                      <input className={`${s.input} ${s.mono}`} value={h.app?.command || ''} onChange={(e) => set('app', { ...h.app, command: e.target.value })} placeholder="/usr/bin/node server.js" />
                    </label>
                    <label className={s.label} style={{ flex: 1 }}>
                      Runs as (user)
                      <input className={`${s.input} ${s.mono}`} value={h.app?.user || ''} onChange={(e) => set('app', { ...h.app, user: e.target.value.trim() })} placeholder="shop" />
                    </label>
                  </div>
                </>
              )}
            </>
          )}
          <div className={s.row}>
            <label className={s.label} style={{ flex: 1 }}>
              HTTPS
              <GlassSelect className={s.select} value={h.https} onChange={(e) => set('https', e.target.value)}>
                {Object.entries(HTTPS_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </GlassSelect>
            </label>
            {f.domain && !f.domain.startsWith('www.') && (
              <label className={s.checkLabel}>
                <input type="checkbox" className={s.check} checked={h.www} onChange={(e) => set('www', e.target.checked)} />
                Also www.{f.domain}
              </label>
            )}
          </div>
          {h.https === 'letsencrypt' && (
            <>
              <label className={s.label}>
                Email for certificate notices
                <input className={s.input} type="email" value={h.email} onChange={(e) => set('email', e.target.value.trim())} placeholder="you@example.com" />
              </label>
              <label className={s.checkLabel}>
                <input type="checkbox" className={s.check} checked={h.agree} onChange={(e) => set('agree', e.target.checked)} />
                <span>
                  I agree to Let&apos;s Encrypt&apos;s{' '}
                  <a href="https://letsencrypt.org/repository/" target="_blank" rel="noreferrer">
                    Subscriber Agreement
                  </a>
                  . (The domain must already point at {onAgent ? 'that' : 'this'} server, with port 80 open.)
                </span>
              </label>
            </>
          )}
          {h.https === 'cloudflare' && <p className={st.hint}>You paste the certificate when you set it up (Hosting on the site&apos;s card) — it&apos;s written root-only on the server, never stored in Behemoth.</p>}
          <p className={st.hint}>Saving only stores these fields. The site&apos;s card → Hosting shows the exact config and sets it up (with the server code).</p>
        </>
      )}
    </>
  );
}

const STATE = { ok: ['pillOk', 'set up'], running: ['', 'working…'], failed: ['pillBad', 'failed'], removed: ['', 'removed'] };
const WHERE = { helper: 'this server (nginx, through the root ops helper — needs the server code)', agent: "its server (nginx, through the Go agent — needs that server's agent code)", container: 'Caddy (this Docker stack)', none: 'nowhere here — development has no root ops helper (preview only)' };

/**
 * `api` (optional) points the same dialog at another target — a public
 * status page (Uptime → Status pages): { live, preview, apply, remove } URLs.
 */
export function HostingDialog({ site, agentName, onClose, onChanged, api: urls }) {
  const U = urls || { live: `/sites/${site.id}`, preview: `/sites/${site.id}/hosting/preview`, apply: `/sites/${site.id}/hosting/apply`, remove: `/sites/${site.id}/hosting/remove` };
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [ask, setAsk] = useState(null); // 'apply' | 'remove'
  const [cert, setCert] = useState({ crt: '', key: '' });
  const [busy, setBusy] = useState(false);
  const { data: live, refresh } = usePoll(U.live, 2000);
  const st8 = (live || site).hosting?.status || null;
  const mode = (live || site).hostingMode || 'none';
  const runId = st8?.state === 'running' ? st8.runId : null;
  const { data: runLog } = usePoll(runId ? `/sites/hosting/runs/${runId}` : null, 2000, { paused: !runId });

  useEffect(() => {
    api
      .get(U.preview)
      .then(setPreview)
      .catch((e) => setError(e.message));
  }, [site.id]);
  useEffect(() => {
    if (st8 && st8.state !== 'running') onChanged?.();
  }, [st8?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const https = (live || site).hosting?.https || (live || site).https; // a status page keeps it at the top
  const needsCode = mode === 'helper' || mode === 'agent';
  const body = (code) => ({ code, ...(https === 'cloudflare' && cert.crt.trim() ? { cert } : {}) });
  const go = async (op, code) => {
    const r = await api.post(op === 'apply' ? U.apply : U.remove, op === 'apply' ? body(code) : { code });
    refresh();
    return r;
  };
  const noCode = async (op) => {
    setBusy(true);
    setError('');
    try {
      await go(op);
    } catch (e) {
      if (!e.cancelled) setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`${s.dialog} ${st.hostingDialog}`} role="dialog" aria-modal="true" aria-labelledby="hosting-title">
        <h3 id="hosting-title">Hosting — {site.name}</h3>
        <p className={st.hint}>
          Served by {WHERE[mode]}
          {site.domain ? ` for ${site.domain}` : ''}.
        </p>
        {st8 && (
          <div className={s.row}>
            <span className={`${s.pill} ${s[STATE[st8.state]?.[0]] || ''}`}>{STATE[st8.state]?.[1] || st8.state}</span>
            <span className={st.meta}>
              {st8.op === 'remove' ? 'remove' : 'set up'} by {st8.by} {st8.at ? ago(st8.at) : ''}
              {st8.url && st8.state === 'ok' ? ' · ' : ''}
              {st8.url && st8.state === 'ok' && (
                <a href={st8.url} target="_blank" rel="noreferrer">
                  {st8.url}
                </a>
              )}
              {st8.certificate?.expires ? ` · certificate until ${new Date(st8.certificate.expires).toLocaleDateString()}` : ''}
            </span>
          </div>
        )}
        {st8?.state === 'failed' && st8.error && <p className={s.warnBox}>{st8.error}</p>}
        {runId && runLog?.log?.length > 0 && <pre className={st.hostingPre}>{runLog.log.join('\n')}</pre>}
        {preview && (
          <details open={!st8}>
            <summary className={st.hint}>
              The file Behemoth writes: <span className={s.mono}>{preview.file}</span>
            </summary>
            <pre className={st.hostingPre}>{preview.conf}</pre>
            {preview.unit && (
              <>
                <p className={st.hint}>
                  And the app&apos;s service: <span className={s.mono}>{preview.unit.file}</span>
                </p>
                <pre className={st.hostingPre}>{preview.unit.text}</pre>
              </>
            )}
          </details>
        )}
        {https === 'cloudflare' && (
          <div className={s.row}>
            <label className={s.label} style={{ flex: 1 }}>
              Origin certificate (PEM){st8?.state === 'ok' ? ' — only to replace it' : ''}
              <textarea className={`${s.input} ${s.mono}`} rows={4} value={cert.crt} onChange={(e) => setCert({ ...cert, crt: e.target.value })} placeholder="-----BEGIN CERTIFICATE-----" />
            </label>
            <label className={s.label} style={{ flex: 1 }}>
              Its private key
              <textarea className={`${s.input} ${s.mono}`} rows={4} value={cert.key} onChange={(e) => setCert({ ...cert, key: e.target.value })} placeholder="-----BEGIN PRIVATE KEY-----" autoComplete="off" />
            </label>
          </div>
        )}
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          {st8?.state === 'ok' && (
            <GlassButton variant="ghost" onClick={() => (needsCode ? setAsk('remove') : noCode('remove'))} disabled={busy || mode === 'none' || Boolean(runId)}>
              <Icon name="trash" size={13} /> Remove the web server config
            </GlassButton>
          )}
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onClose}>
            Close
          </GlassButton>
          <GlassButton variant="primary" onClick={() => (needsCode ? setAsk('apply') : noCode('apply'))} disabled={busy || mode === 'none' || Boolean(runId) || !preview}>
            {runId ? 'Working…' : st8?.state === 'ok' ? 'Apply again' : 'Set it up'}
          </GlassButton>
        </div>
      </div>
      {ask && (
        <ServerCodeDialog
          agent={mode === 'agent' ? agentName || 'its server' : null}
          danger={ask === 'remove'}
          title={ask === 'apply' ? `Set up ${site.domain}?` : `Remove ${site.domain}'s web server config?`}
          text={
            ask === 'apply'
              ? `Writes the file shown, checks it (nginx -t) and reloads — anything nginx refuses is rolled back.${https === 'letsencrypt' ? " Then asks Let's Encrypt for the certificate." : ''}`
              : 'Takes the nginx file (and the app service, if any) away and reloads nginx. Certificates are kept.'
          }
          confirmLabel={ask === 'apply' ? 'Set it up' : 'Remove'}
          onSubmit={(code) => go(ask, code)}
          onDone={() => setAsk(null)}
          onCancel={() => setAsk(null)}
        />
      )}
    </div>
  );
}
