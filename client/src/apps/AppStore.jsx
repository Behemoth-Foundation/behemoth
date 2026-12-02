/**
 * =============================================================================
 * apps/AppStore.jsx — The App Store: switch Behemoth's apps on and off
 * =============================================================================
 * One card per app: what it does, and a switch (admins). Switching an app
 * off hides it from EVERY account's desktop, closes its API and stops its
 * background work (the Uptime monitor stops checking) — its data is kept,
 * so switching it back on carries on where it left off. Core apps (Sites,
 * Security, Users, Settings, About, the App Store) are part of Behemoth
 * itself and stay on. Apps are grouped by category, with a search box. Changing a switch asks for a 2FA code (lib/api.js)
 * and is audited.
 * Server: GET /api/apps, PUT /api/apps/:id { enabled } (routes/apps.js →
 *         services/apps.js)
 * CUSTOM APPS (.bhm, Phase 19): "Install from file" → the package is checked
 * on the server (POST /api/bhm/inspect) → a preview: name, version, who
 * signed it (or a loud UNSIGNED warning), the permissions it asks for in
 * plain words (new ones marked on an update) → Install (the server code on a
 * real server, else a 2FA step-up). Installed ones are listed under Custom
 * with Remove. Server: routes/bhm.js → bhm/.
 * =============================================================================
 */

import { useRef, useState } from 'react';
import { GlassSwitch, GlassTextField } from 'glassparency';
import Icon from '../components/Icon.jsx';
import usePoll from '../lib/usePoll.js';
import { api } from '../lib/api.js';
import { useApp } from '../App.jsx';
import { AppIcon } from '../desktop/apps.jsx';
import GlassButton from '../components/GlassButton.jsx';
import ConfirmPanel from '../components/ConfirmPanel.jsx';
import InstallPreview from './custom/InstallPreview.jsx';
import s from './soc/soc.module.css';
import st from './AppStore.module.css';

export default function AppStore() {
  const { user, caps, setCaps } = useApp();
  const isAdmin = user?.role === 'admin';
  const { data, error, refresh } = usePoll('/apps', 60_000);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  // Custom apps (.bhm)
  const { data: custom, refresh: refreshCustom } = usePoll('/bhm', 60_000);
  const fileRef = useRef(null);
  const [preview, setPreview] = useState(null);
  const [removing, setRemoving] = useState(null);
  /** The desktop learns about installed / removed custom apps (icons, windows). */
  const refreshDesktop = async () => {
    refreshCustom();
    try {
      const me = await api.get('/auth/me');
      setCaps(me.capabilities || {});
    } catch {
      /* the next sign-in picks it up */
    }
  };
  const choose = async (file) => {
    if (!file) return;
    setErr('');
    setBusy('upload');
    try {
      // The raw file (not JSON) — the server checks it and answers with a preview.
      const res = await fetch('/api/bhm/inspect', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Upload failed (${res.status})`);
      setPreview(data);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy('');
      if (fileRef.current) fileRef.current.value = '';
    }
  };
  const removeApp = async () => {
    setBusy('remove');
    try {
      await api.del(`/bhm/${encodeURIComponent(removing.id)}`);
      setRemoving(null);
      await refreshDesktop();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };
  const toggle = async (app, enabled) => {
    setBusy(app.id);
    setErr('');
    try {
      const r = await api.put(`/apps/${app.id}`, { enabled });
      // Tell the desktop straight away (icons appear / disappear, open windows close).
      setCaps({ ...caps, apps: { disabled: r.apps.filter((a) => !a.enabled).map((a) => a.id) } });
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };

  const list = data?.apps || [];
  const on = list.filter((a) => a.enabled).length;
  const needle = q.trim().toLowerCase();
  const shown = list.filter((a) => !needle || `${a.name} ${a.description} ${a.category}`.toLowerCase().includes(needle));
  // Category order from the server; a category with nothing in it isn't shown.
  const groups = (data?.categories || []).map((c) => ({ name: c, apps: shown.filter((a) => a.category === c) })).filter((g) => g.apps.length);

  return (
    <div className={st.wrap}>
      <div className={s.row}>
        <div>
          <strong>App Store</strong>
          <div className={st.meta}>
            {data ? `${on} of ${list.length} apps on.` : 'Loading…'} Switch off what this server doesn&apos;t need: it disappears for everyone, its API closes and its background work stops. Nothing is deleted — switch it back on any time.
            {!isAdmin && ' Only admins can change this.'}
          </div>
        </div>
        <span className={s.spacer} />
        <GlassTextField className={`glass-field ${s.field}`} icon={<Icon name="search" />} clearable type="search" placeholder="Find an app" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find an app" />
        {isAdmin && (
          <>
            <input ref={fileRef} type="file" accept=".bhm" hidden onChange={(e) => choose(e.target.files?.[0])} aria-label="A .bhm package" />
            <GlassButton variant="primary" onClick={() => fileRef.current?.click()} disabled={busy === 'upload'}>
              <Icon name="plus" /> {busy === 'upload' ? 'Checking…' : 'Install from file'}
            </GlassButton>
          </>
        )}
      </div>
      {(error || err) && <p className={s.warnBox}>{err || error}</p>}
      {data && groups.length === 0 && <p className={st.meta}>No app matches “{q}”.</p>}
      {groups.map((g) => (
        <section key={g.name} aria-label={g.name}>
          <h3 className={st.category}>{g.name}</h3>
          <ul className={st.grid}>
            {g.apps.map((a) => (
              <li key={a.id} className={`${st.card} ${a.enabled ? '' : st.off}`}>
                <AppIcon id={a.id} className={st.icon} glyphSize={22} />
                <div className={st.body}>
                  <strong>{a.name}</strong>
                  <span className={st.meta}>{a.description}</span>
                  {a.core && <span className={st.tag}>Part of Behemoth — always on</span>}
                  {a.unavailable && <span className={st.tag}>{a.unavailable}</span>}
                </div>
                {!a.core && (
                  <GlassSwitch checked={a.enabled} disabled={!isAdmin || busy === a.id} onChange={(e) => toggle(a, typeof e === 'boolean' ? e : e.target.checked)} aria-label={`${a.name}: ${a.enabled ? 'on' : 'off'}`} />
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {(custom?.apps || []).length > 0 && (
        <section aria-label="Custom apps">
          <h3 className={st.category}>Custom apps</h3>
          <ul className={st.grid}>
            {custom.apps
              .filter((a) => !needle || `${a.name} ${a.description}`.toLowerCase().includes(needle))
              .map((a) => (
                <li key={a.id} className={st.card}>
                  <AppIcon id={`bhm:${a.id}`} className={st.icon} glyphSize={22} />
                  <div className={st.body}>
                    <strong>
                      {a.name} <span className={st.meta}>{a.version}</span>
                    </strong>
                    <span className={st.meta}>{a.description}</span>
                    <span className={st.tag}>
                      {a.signer ? `Signed · key ${a.signer.keyId}` : 'UNSIGNED'}
                      {a.author ? ` · ${a.author}` : ''}
                      {a.permissions.length ? ` · ${a.permissions.join(', ')}` : ''}
                    </span>
                  </div>
                  {isAdmin && (
                    <GlassButton variant="small" onClick={() => setRemoving(a)} aria-label={`Remove ${a.name}`}>
                      <Icon name="trash" size={13} />
                    </GlassButton>
                  )}
                </li>
              ))}
          </ul>
        </section>
      )}
      {preview && <InstallPreview p={preview} onCancel={() => setPreview(null)} onDone={() => (setPreview(null), refreshDesktop())} />}
      {removing && (
        <ConfirmPanel
          title={`Remove ${removing.name}?`}
          text="Its files and the settings it stored in Behemoth are deleted. Install the package again to bring it back."
          busy={busy === 'remove'}
          error={err}
          onCancel={() => (setRemoving(null), setErr(''))}
          actions={[{ label: 'Remove', variant: 'danger', onClick: removeApp }]}
        />
      )}
    </div>
  );
}
