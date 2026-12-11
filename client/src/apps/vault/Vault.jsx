/**
 * =============================================================================
 * apps/vault/Vault.jsx — Employee passwords + 2FA codes (end-to-end encrypted)
 * =============================================================================
 * Two tabs:
 *   Passwords  website/name, employee, email, username, password, secret key
 *   2FA codes  website, employee, email + the 2FA secret (or a pasted
 *              otpauth:// link) → the live rotating 6-digit code, so an
 *              employee who loses their phone can still get in
 * Add, edit, delete, search, reveal + copy.
 *
 * LOCKED until BOTH:
 *   1. a "Behemoth server actions" code (same authenticator entry as the Deploy
 *      center — checked by the root ops helper), and
 *   2. the vault master password — it never leaves this browser: it derives
 *      the AES-256 key that decrypts the entries here (vaultCrypto.js).
 * Locks itself after IDLE_MS without activity in this window, when the window
 * closes, or when the server says the unlock expired. Locking forgets the key
 * and every decrypted entry.
 * Server: routes/vault.js (stores only encrypted blobs).
 * =============================================================================
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GlassSegmented, GlassTextField } from 'glassparency';
import { api } from '../../lib/api.js';
import { useApp } from '../../App.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import * as vc from './vaultCrypto.js';
import s from './Vault.module.css';

const IDLE_MS = 5 * 60_000; // auto-lock after 5 minutes without activity

const PW_FIELDS = [
  { k: 'site', label: 'Website / name', required: true },
  { k: 'employee', label: 'Employee name' },
  { k: 'email', label: 'Email' },
  { k: 'username', label: 'Username' },
  { k: 'password', label: 'Password', secret: true },
  { k: 'secretKey', label: 'Secret key', secret: true },
];
const OTP_FIELDS = [
  { k: 'site', label: 'Website name', required: true },
  { k: 'employee', label: 'Employee name' },
  { k: 'email', label: 'Employee email' },
  { k: 'secret', label: '2FA secret key (or paste an otpauth:// link)', secret: true, required: true },
];

const copy = (text) => navigator.clipboard?.writeText(String(text || '')).catch(() => {});

/** A secret value: dots until revealed, plus copy. */
function SecretValue({ value }) {
  const [show, setShow] = useState(false);
  if (!value) return <span className={s.muted}>—</span>;
  return (
    <span className={s.secretRow}>
      <code className={s.mono}>{show ? value : '••••••••••'}</code>
      <GlassButton variant="icon" aria-label={show ? 'Hide' : 'Show'} onClick={() => setShow((v) => !v)}>
        <Icon name={show ? 'eyeOff' : 'eye'} size={14} />
      </GlassButton>
      <GlassButton variant="icon" aria-label="Copy" onClick={() => copy(value)}>
        <Icon name="copy" size={14} />
      </GlassButton>
    </span>
  );
}

/** The live rotating code for one 2FA entry. */
function LiveCode({ entry }) {
  const [now, setNow] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let alive = true;
    const tick = () =>
      vc
        .totpNow(entry.secret, entry)
        .then((r) => alive && setNow(r))
        .catch((e) => alive && setErr(e.message));
    tick();
    const t = setInterval(tick, 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [entry]);
  if (err) return <span className="error-text">{err}</span>;
  if (!now) return null;
  return (
    <span className={s.secretRow}>
      <code className={s.otp}>
        {now.code.slice(0, 3)} {now.code.slice(3)}
      </code>
      <span className={s.timer} style={{ '--p': now.left / now.period }}>
        {now.left}s
      </span>
      <GlassButton variant="icon" aria-label="Copy code" onClick={() => copy(now.code)}>
        <Icon name="copy" size={14} />
      </GlassButton>
    </span>
  );
}

/** Add / edit form (one entry). */
function EntryForm({ kind, initial, onSave, onCancel }) {
  const fields = kind === 'totp' ? OTP_FIELDS : PW_FIELDS;
  const [v, setV] = useState(() => ({ ...Object.fromEntries(fields.map((f) => [f.k, ''])), ...(initial || {}) }));
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setV((o) => ({ ...o, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    let out = { ...v, kind };
    if (kind === 'totp') {
      const link = vc.parseOtpauth(v.secret);
      if (link) out = { ...out, secret: link.secret, digits: link.digits, period: link.period, algorithm: link.algorithm, site: out.site || link.issuer, email: out.email || (link.account.includes('@') ? link.account : '') };
      out.secret = String(out.secret).toUpperCase().replace(/[\s-]/g, '');
      if (!vc.validSecret(out.secret)) return setErr('That 2FA secret key doesn\'t look right (letters A–Z and digits 2–7, usually 16–32 of them).');
    }
    if (!String(out.site || '').trim()) return setErr('Enter the website / name.');
    setBusy(true);
    try {
      await onSave(out);
    } catch (ex) {
      setErr(ex.message);
      setBusy(false);
    }
  };

  return (
    <form className={s.form} onSubmit={submit}>
      <h3 className={s.h3}>{initial ? 'Edit' : 'Add'} {kind === 'totp' ? '2FA code' : 'password'}</h3>
      {fields.map((f) => (
        <label key={f.k} className={s.field}>
          <span>
            {f.label}
            {f.required && ' *'}
          </span>
          <GlassTextField className="glass-field" value={v[f.k] || ''} onChange={set(f.k)} autoComplete="off" spellCheck={false} aria-label={f.label} />
        </label>
      ))}
      {err && <p className="error-text">{err}</p>}
      <div className={s.row}>
        <GlassButton type="submit" disabled={busy}>
          <Icon name="save" size={14} /> {busy ? 'Encrypting…' : 'Save'}
        </GlassButton>
        <GlassButton variant="ghost" onClick={onCancel}>
          Cancel
        </GlassButton>
      </div>
    </form>
  );
}

export default function Vault() {
  const { user } = useApp();
  const [status, setStatus] = useState(null); // GET /vault
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const keyRef = useRef(null); // the AES key — only in memory, only while open
  const [entries, setEntries] = useState(null); // decrypted [{ id, kind, ... }] — null = locked
  const [tab, setTab] = useState('password');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState(null); // null | 'new' | entry
  const [confirmDel, setConfirmDel] = useState(null);
  const lastActive = useRef(Date.now());

  const loadStatus = useCallback(() => api.get('/vault').then(setStatus, (e) => setErr(e.message)), []);
  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  /** Forget everything decrypted + tell the server. */
  const lock = useCallback((why = '') => {
    keyRef.current = null;
    setEntries(null);
    setEditing(null);
    setConfirmDel(null);
    setPw('');
    setPw2('');
    setCode('');
    if (why) setErr(why);
    api.post('/vault/lock', {}).catch(() => {});
    loadStatus();
  }, [loadStatus]);

  // Lock on close (unmount).
  useEffect(() => () => {
    if (keyRef.current) {
      keyRef.current = null;
      api.post('/vault/lock', {}).catch(() => {});
    }
  }, []);

  // Idle auto-lock.
  useEffect(() => {
    if (!entries) return undefined;
    const t = setInterval(() => {
      if (Date.now() - lastActive.current > IDLE_MS) lock('Locked after 5 minutes without activity.');
    }, 5000);
    return () => clearInterval(t);
  }, [entries, lock]);
  const touch = () => {
    lastActive.current = Date.now();
  };

  /** Server call while open; 423 → lock. */
  const call = async (fn) => {
    try {
      return await fn();
    } catch (ex) {
      if (ex.status === 423) lock('The vault unlock expired — unlock it again.');
      throw ex;
    }
  };

  const loadItems = async (key) => {
    const r = await api.get('/vault/items');
    const out = [];
    for (const it of r.items) {
      try {
        out.push({ ...(await vc.open(key, it)), id: it.id, updatedAt: it.updatedAt });
      } catch {
        out.push({ id: it.id, kind: 'broken', site: '(can\'t decrypt this entry)' });
      }
    }
    setEntries(out);
  };

  const unlock = async (e) => {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      if (!status.setUp) {
        if (pw.length < 12) throw new Error('Use a master password of at least 12 characters.');
        if (pw !== pw2) throw new Error('The two master passwords don\'t match.');
        const salt = vc.newSalt();
        const key = await vc.deriveKey(pw, salt, vc.ITERATIONS);
        const check = await vc.makeCheck(key);
        await api.post('/vault/setup', { code: code.replace(/\s/g, ''), salt, iterations: vc.ITERATIONS, check });
        keyRef.current = key;
        setEntries([]);
      } else {
        const { meta } = await api.post('/vault/unlock', { code: code.replace(/\s/g, '') });
        const key = await vc.deriveKey(pw, meta.salt, meta.iterations);
        if (!(await vc.testCheck(key, meta.check))) {
          api.post('/vault/lock', {}).catch(() => {});
          throw new Error('Wrong master password.');
        }
        keyRef.current = key;
        await loadItems(key);
      }
      lastActive.current = Date.now();
      setPw('');
      setPw2('');
      setCode('');
      loadStatus();
    } catch (ex) {
      setErr(ex.message);
      setCode(''); // a code is single-use either way
    } finally {
      setBusy(false);
    }
  };

  const save = async (entry) => {
    const { id, updatedAt, ...data } = entry;
    const blob = await vc.seal(keyRef.current, data);
    await call(() => (id ? api.put(`/vault/items/${id}`, blob) : api.post('/vault/items', blob)));
    await call(() => loadItems(keyRef.current));
    setEditing(null);
  };

  const remove = async (id) => {
    await call(() => api.del(`/vault/items/${id}`));
    setConfirmDel(null);
    await call(() => loadItems(keyRef.current));
  };

  const shown = useMemo(() => {
    if (!entries) return [];
    const needle = q.trim().toLowerCase();
    return entries
      .filter((x) => (tab === 'totp' ? x.kind === 'totp' : x.kind !== 'totp'))
      .filter((x) => !needle || [x.site, x.employee, x.email, x.username].some((f) => String(f || '').toLowerCase().includes(needle)))
      .sort((a, b) => String(a.site).localeCompare(String(b.site)) || String(a.employee).localeCompare(String(b.employee)));
  }, [entries, q, tab]);

  if (user?.role !== 'admin') return <p className={s.pad}>Only console admins can open the Vault.</p>;
  if (!status) return <p className={s.pad}>{err ? <span className="error-text">{err}</span> : 'Loading…'}</p>;
  if (!window.isSecureContext || !crypto.subtle) return <p className={`error-text ${s.pad}`}>The Vault needs a secure (https) page for its encryption.</p>;

  // --- Locked / first-time setup ------------------------------------------------
  if (!entries) {
    return (
      <div className={s.lockWrap}>
        <form className={s.lockCard} onSubmit={unlock}>
          <span className={s.lockIcon}>
            <Icon name="lock" size={30} />
          </span>
          <h2 className={s.title}>{status.setUp ? 'Vault is locked' : 'Set up the Vault'}</h2>
          <p className={s.muted}>
            {status.setUp
              ? 'Enter a code from the "Behemoth server actions" entry in your authenticator and the vault master password.'
              : 'Choose a master password. Everything in the vault is encrypted with it in your browser — the server never sees it. If it is lost, the vault can NOT be recovered.'}
          </p>
          {status.needsCode && (
            <label className={s.field}>
              <span>"Behemoth server actions" code</span>
              <GlassTextField className={`glass-field ${s.code}`} value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={7} placeholder="123456" aria-label="Server actions code" />
            </label>
          )}
          <label className={s.field}>
            <span>Master password</span>
            <GlassTextField className="glass-field" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete={status.setUp ? 'current-password' : 'new-password'} aria-label="Master password" />
          </label>
          {!status.setUp && (
            <label className={s.field}>
              <span>Master password again</span>
              <GlassTextField className="glass-field" type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" aria-label="Master password again" />
            </label>
          )}
          {err && <p className="error-text">{err}</p>}
          <GlassButton type="submit" disabled={busy || !pw || (status.needsCode && !/^\d{6}$/.test(code.replace(/\s/g, '')))}>
            <Icon name="key" size={14} /> {busy ? 'Unlocking…' : status.setUp ? 'Unlock' : 'Create vault'}
          </GlassButton>
        </form>
      </div>
    );
  }

  // --- Open ---------------------------------------------------------------------------
  return (
    <div className={s.wrap} onPointerDown={touch} onKeyDown={touch} onPointerMove={touch}>
      <div className={s.toolbar}>
        <GlassSegmented className={s.tabs} value={tab === 'totp' ? 1 : 0} onChange={(i) => setTab(i === 1 ? 'totp' : 'password')} role="tablist" aria-label="Vault">
          <button type="button" role="tab" data-gp-item aria-selected={tab === 'password'} className={s.tab}>
            <Icon name="key" size={14} /> Passwords ({entries.filter((x) => x.kind !== 'totp').length})
          </button>
          <button type="button" role="tab" data-gp-item aria-selected={tab === 'totp'} className={s.tab}>
            <Icon name="shield" size={14} /> 2FA codes ({entries.filter((x) => x.kind === 'totp').length})
          </button>
        </GlassSegmented>
        <GlassTextField className={`glass-field ${s.search}`} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search website, employee, email…" aria-label="Search the vault" />
        <GlassButton onClick={() => setEditing('new')}>
          <Icon name="plus" size={14} /> Add
        </GlassButton>
        <GlassButton variant="danger" onClick={() => lock()}>
          <Icon name="lock" size={14} /> Lock
        </GlassButton>
      </div>

      {editing && <EntryForm kind={editing === 'new' ? tab : editing.kind} initial={editing === 'new' ? null : editing} onSave={save} onCancel={() => setEditing(null)} />}

      {shown.length === 0 ? (
        <p className={s.muted}>{q ? 'Nothing matches.' : tab === 'totp' ? 'No 2FA codes stored yet.' : 'No passwords stored yet.'}</p>
      ) : (
        <ul className={s.list}>
          {shown.map((x) => (
            <li key={x.id} className={s.card}>
              <div className={s.cardHead}>
                <strong>{x.site}</strong>
                {x.employee && <span className={s.muted}> · {x.employee}</span>}
                <span className={s.spacer} />
                {x.kind !== 'broken' && (
                  <GlassButton variant="icon" aria-label="Edit" onClick={() => setEditing(x)}>
                    <Icon name="edit" size={14} />
                  </GlassButton>
                )}
                {confirmDel === x.id ? (
                  <>
                    <GlassButton variant="danger" onClick={() => remove(x.id).catch((e) => setErr(e.message))}>
                      Delete for good
                    </GlassButton>
                    <GlassButton variant="ghost" onClick={() => setConfirmDel(null)}>
                      Keep
                    </GlassButton>
                  </>
                ) : (
                  <GlassButton variant="icon" aria-label="Delete" onClick={() => setConfirmDel(x.id)}>
                    <Icon name="trash" size={14} />
                  </GlassButton>
                )}
              </div>
              <dl className={s.grid}>
                {x.email && (
                  <>
                    <dt>Email</dt>
                    <dd>{x.email}</dd>
                  </>
                )}
                {x.kind === 'totp' ? (
                  <>
                    <dt>Code</dt>
                    <dd>
                      <LiveCode entry={x} />
                    </dd>
                    <dt>Secret key</dt>
                    <dd>
                      <SecretValue value={x.secret} />
                    </dd>
                  </>
                ) : (
                  x.kind !== 'broken' && (
                    <>
                      <dt>Username</dt>
                      <dd className={s.secretRow}>
                        {x.username || <span className={s.muted}>—</span>}
                        {x.username && (
                          <GlassButton variant="icon" aria-label="Copy username" onClick={() => copy(x.username)}>
                            <Icon name="copy" size={14} />
                          </GlassButton>
                        )}
                      </dd>
                      <dt>Password</dt>
                      <dd>
                        <SecretValue value={x.password} />
                      </dd>
                      <dt>Secret key</dt>
                      <dd>
                        <SecretValue value={x.secretKey} />
                      </dd>
                    </>
                  )
                )}
              </dl>
            </li>
          ))}
        </ul>
      )}
      {err && <p className="error-text">{err}</p>}
      <p className={s.muted}>
        <Icon name="lock" size={12} /> End-to-end encrypted in this browser · locks after 5 minutes idle or when this window closes.
      </p>
    </div>
  );
}
