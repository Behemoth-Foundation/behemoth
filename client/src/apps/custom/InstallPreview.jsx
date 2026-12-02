/**
 * =============================================================================
 * apps/custom/InstallPreview.jsx — "Install / update this custom app?" (Phase 19)
 * =============================================================================
 * The preview of a CHECKED package (POST /api/bhm/inspect, or an update
 * fetched by the Updates app — /api/updates/apps/:id/fetch): what it is, who
 * signed it (or a loud UNSIGNED warning), the permissions it asks for in
 * plain words (new ones marked on an update), the publisher's notes. Install
 * = POST /api/bhm/install { token } — the server code on a real server
 * (needsServerCode), else a 2FA step-up. Used by the App Store and Updates.
 * =============================================================================
 */

import { useState } from 'react';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import s from '../soc/soc.module.css';
import st from '../AppStore.module.css';

const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** The preview of a checked package: what it is, who signed it, what it may do. */
export default function InstallPreview({ p, onCancel, onDone }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [askCode, setAskCode] = useState(false);
  const a = p.app;
  const install = (code) => api.post('/bhm/install', { token: p.token, ...(code ? { code } : {}) });
  const go = async () => {
    if (p.needsServerCode) return setAskCode(true);
    setBusy(true);
    setErr('');
    try {
      onDone(await install());
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
    return null;
  };
  if (askCode) return <ServerCodeDialog title={`${p.update ? 'Update' : 'Install'} ${a.name}?`} text="Custom apps are approved with the server code." confirmLabel={p.update ? 'Update' : 'Install'} onSubmit={(code) => install(code)} onDone={onDone} onCancel={() => setAskCode(false)} />;
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className={s.dialog} role="dialog" aria-modal="true" aria-labelledby="bhm-title">
        <h3 id="bhm-title">
          {p.update ? `Update ${a.name} ${p.update.from} → ${a.version}?` : `Install ${a.name} ${a.version}?`}
        </h3>
        <p className={st.meta}>
          {a.description || 'No description.'}
          {a.author ? ` · by ${a.author}` : ''} · {p.files} files, {kb(p.unpacked)}
        </p>
        {p.notes && <p className={st.meta}>What&apos;s new: {p.notes}</p>}
        {a.signer ? (
          <p className={st.meta}>
            Signed — key <span className={s.mono}>{a.signer.keyId}</span>
            {a.signer.comment ? ` (“${a.signer.comment}”)` : ''}. {p.update ? 'The same key as the installed version.' : 'Updates must come with this same key.'}
          </p>
        ) : (
          <p className={s.warnBox}>{p.warnings[0]}</p>
        )}
        <strong>It asks to:</strong>
        {p.permissions.length ? (
          <ul className={st.perms}>
            {p.permissions.map((x) => (
              <li key={x.name}>
                {x.means} <span className={`${st.meta} ${s.mono}`}>{x.name}</span>
                {p.update?.newPermissions.includes(x.name) && <span className={st.tag}> new in this version</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className={st.meta}>Nothing — it only shows its own page.</p>
        )}
        <p className={st.meta}>It runs sandboxed: it can&apos;t see your session, call Behemoth&apos;s API or reach the network — only what these permissions allow, through Behemoth.</p>
        {err && <p className={s.warnBox}>{err}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant={a.signer ? 'primary' : 'danger'} onClick={go} disabled={busy}>
            {busy ? 'Installing…' : p.update ? 'Update' : a.signer ? 'Install' : 'Install unsigned'}
          </GlassButton>
        </div>
      </div>
    </div>
  );
}
