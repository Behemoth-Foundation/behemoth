/**
 * =============================================================================
 * apps/settings/Settings.jsx — Behemoth's own settings
 * =============================================================================
 * Sections (GlassSidebar):
 *   Appearance  light / dark / system (applies at once, everywhere) and the
 *               desktop wallpaper: a built-in one, or your own picture
 *               (PNG / JPEG / WebP, ≤ 10 MB). Saved per person on the server,
 *               so it follows you to another computer.
 *               Also the Liquid Glass switch: off = plain look everywhere,
 *               for slower computers. Saved for THIS computer only
 *               (lib/glassPref.js) — it's about the machine, not the person.
 *   My account  who you are, what kind of account and role; console accounts
 *               change their password here
 *   Notifications  channels, rules, email server, quiet hours, recent sends
 *               (apps/settings/Notifications.jsx) — everyone: admins manage
 *               the shared ones, everyone their own
 *   Users       Behemoth's accounts — admins only (apps/settings/Users.jsx)
 * =============================================================================
 */

import { useRef, useState, useSyncExternalStore } from 'react';
import { GlassSidebar, GlassSwitch, GlassTabBar, GlassTextField } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import { api } from '../../lib/api.js';
import { useApp } from '../../App.jsx';
import { WALLPAPERS, imageUrl } from '../../desktop/wallpapers.js';
import { getGlassOn, setGlassOn, subscribeGlass } from '../../lib/glassPref.js';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import Users from './Users.jsx';
import Notifications from './Notifications.jsx';
import styles from './Settings.module.css';

const THEMES = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
];
const ROLE_TEXT = {
  admin: 'Admin — everything, including managing users',
  operator: 'Operator — everything except managing users',
  viewer: 'Viewer — can look at everything, change nothing',
};

function Appearance() {
  const { prefs, setPrefs } = useApp();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  // Liquid Glass on / off for this computer (live — main.jsx listens too).
  const glassOn = useSyncExternalStore(subscribeGlass, getGlassOn);

  const save = async (change) => {
    setError('');
    const before = prefs;
    setPrefs({ ...prefs, ...change }); // show it right away…
    try {
      setPrefs(await api.put('/settings/prefs', change)); // …and keep what the server saved
    } catch (err) {
      setPrefs(before);
      setError(err.message);
    }
  };

  const upload = async (file) => {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/settings/background', { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Upload failed (${res.status})`);
      setPrefs(body);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (!prefs) return null;
  const bg = prefs.background;

  return (
    <div className={styles.section}>
      <h3 className={styles.h3}>Light or dark</h3>
      <GlassTabBar glassProps={TAB_BAR_GLASS} className={styles.themeBar} value={THEMES.findIndex((t) => t.id === prefs.theme)} onChange={(i) => save({ theme: THEMES[i].id })} role="tablist" aria-label="Theme">
        {THEMES.map((t) => (
          <button key={t.id} type="button" role="tab" data-gp-item aria-selected={prefs.theme === t.id} className={styles.themeBtn}>
            {t.label}
          </button>
        ))}
      </GlassTabBar>
      <p className={styles.note}>System follows this computer's setting and switches with it.</p>

      <h3 className={styles.h3}>Liquid Glass</h3>
      <div className={styles.switchRow}>
        <GlassSwitch checked={glassOn} onChange={setGlassOn} aria-label="Liquid Glass" />
        <span>{glassOn ? 'On' : 'Off — plain look'}</span>
      </div>
      <p className={styles.note}>
        The glass effect uses the graphics card. Turn it off on slower computers (8 GB of memory or less) to keep Behemoth quick — everything works the same, it just looks flat. This only changes this computer.
      </p>

      <h3 className={styles.h3}>Wallpaper</h3>
      <div className={styles.wallpapers}>
        {WALLPAPERS.map((w) => {
          const on = bg?.kind === 'preset' && bg.id === w.id;
          return (
            <button key={w.id} type="button" className={`${styles.swatch} ${on ? styles.swatchOn : ''}`} onClick={() => save({ background: { kind: 'preset', id: w.id } })} aria-pressed={on}>
              <span className={styles.swatchArt} style={{ background: w.css }}>
                {w.waves && <span className={styles.swatchWaves} />}
              </span>
              <span className={styles.swatchName}>{w.name}</span>
            </button>
          );
        })}
        {bg?.kind === 'image' && (
          <button type="button" className={`${styles.swatch} ${styles.swatchOn}`} aria-pressed="true">
            <span className={styles.swatchArt} style={{ background: `#0b0d24 url("${imageUrl(bg.file)}") center / cover no-repeat` }} />
            <span className={styles.swatchName}>Your picture</span>
          </button>
        )}
        <button type="button" className={`${styles.swatch} ${styles.swatchUpload}`} onClick={() => fileRef.current.click()} disabled={busy}>
          <span className={styles.swatchArt}>
            <Icon name="upload" size={22} />
          </span>
          <span className={styles.swatchName}>{busy ? 'Uploading…' : 'Your own picture…'}</span>
        </button>
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => (upload(e.target.files[0]), (e.target.value = ''))} />
      </div>
      <p className={styles.note}>PNG, JPEG or WebP, up to 10 MB. Only you see your picture; choosing another wallpaper deletes it from the server.</p>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

function MyAccount() {
  const { user } = useApp();
  const [current, setCurrent] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState({ ok: '', error: '' });

  const change = async (e) => {
    e.preventDefault();
    if (pw !== pw2) return setMsg({ ok: '', error: "The two new passwords don't match." });
    setBusy(true);
    setMsg({ ok: '', error: '' });
    try {
      await api.post('/auth/password', { current, password: pw });
      setCurrent('');
      setPw('');
      setPw2('');
      setMsg({ ok: 'Password changed.', error: '' });
    } catch (err) {
      setMsg({ ok: '', error: err.message });
    } finally {
      setBusy(false);
    }
    return undefined;
  };

  return (
    <div className={styles.section}>
      <dl className={styles.facts}>
        <div>
          <dt>Name</dt>
          <dd>{user.displayName || user.username}</dd>
        </div>
        <div>
          <dt>Username</dt>
          <dd className={styles.mono}>{user.username}</dd>
        </div>
        {user.email && (
          <div>
            <dt>Email</dt>
            <dd>{user.email}</dd>
          </div>
        )}
        <div>
          <dt>Account</dt>
          <dd>Behemoth account (Users app)</dd>
        </div>
        <div>
          <dt>Role</dt>
          <dd>{ROLE_TEXT[user.role] || user.role}</dd>
        </div>
      </dl>

      <form className={styles.pwForm} onSubmit={change}>
        <h3 className={styles.h3}>Change your password</h3>
        <GlassTextField className="glass-field" type="password" autoComplete="current-password" placeholder="Current password" value={current} onChange={(e) => setCurrent(e.target.value)} aria-label="Current password" />
        <GlassTextField className="glass-field" type="password" autoComplete="new-password" placeholder="New password" value={pw} onChange={(e) => setPw(e.target.value)} aria-label="New password" />
        <GlassTextField className="glass-field" type="password" autoComplete="new-password" placeholder="New password again" value={pw2} onChange={(e) => setPw2(e.target.value)} aria-label="New password again" />
        <p className={styles.note}>At least 12 characters with upper and lower case, a number and a symbol — no common words or parts of your name. Lost your 2FA phone? Ask a Behemoth admin to reset your 2FA.</p>
        {msg.error && <p className="error-text">{msg.error}</p>}
        {msg.ok && (
          <p className={styles.ok}>
            <Icon name="checkCircle" size={14} /> {msg.ok}
          </p>
        )}
        <div>
          <GlassButton type="submit" disabled={busy || !current || !pw || !pw2}>
            {busy ? 'Saving…' : 'Change password'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

export default function Settings() {
  const { user } = useApp();
  const sections = [
    { id: 'appearance', label: 'Appearance', icon: 'image' },
    { id: 'account', label: 'My account', icon: 'key' },
    { id: 'notifications', label: 'Notifications', icon: 'bell' },
    ...(user.role === 'admin' ? [{ id: 'users', label: 'Users', icon: 'shield' }] : []),
  ];
  const [section, setSection] = useState('appearance');
  const current = sections.find((s) => s.id === section) || sections[0];

  return (
    <div className={styles.wrap}>
      <nav className={styles.sidebar} aria-label="Settings sections">
        <GlassSidebar className={styles.sectionList} value={sections.indexOf(current)} onChange={(i) => setSection(sections[i].id)} aria-label="Settings sections">
          {sections.map((s) => (
            <button key={s.id} type="button" data-gp-item className={`${styles.sectionBtn} ${s.id === current.id ? styles.sectionActive : ''}`}>
              <Icon name={s.icon} size={15} /> {s.label}
            </button>
          ))}
        </GlassSidebar>
      </nav>
      <div className={styles.main}>
        <h2 className={styles.title}>{current.label}</h2>
        {current.id === 'appearance' && <Appearance />}
        {current.id === 'account' && <MyAccount />}
        {current.id === 'notifications' && <Notifications />}
        {current.id === 'users' && <Users />}
      </div>
    </div>
  );
}
