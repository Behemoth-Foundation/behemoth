/**
 * =============================================================================
 * apps/settings/Users.jsx — Behemoth's accounts (admins only)
 * =============================================================================
 * GET /api/settings/users. Everyone who can sign in to Behemoth:
 *   Add · Edit (name, email, role) · Disable / Enable · Reset password ·
 *   Reset 2FA · Sign out everywhere · Delete, plus each person's open
 *   sessions and recent sign-ins (GET /api/settings/users/:id/sign-ins).
 * Shown as its own Users app (standalone → its own padding + a summary line)
 * and in Settings → Users.
 *
 * The server refuses to demote, disable or delete the LAST active admin
 * (409 LAST_ADMIN) — the message shows in the dialog.
 *
 * Adding / resetting a password shows a TEMPORARY password once, with a Copy
 * button: give it to the person; at their first sign-in they set up 2FA (QR
 * code) and choose their own password. Every change asks for a fresh 2FA code
 * (server) and is audited; a disabled / deleted / reset account is signed out
 * of every device at once.
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import { GlassTextField } from 'glassparency';
import { api } from '../../lib/api.js';
import { since } from '../../lib/format.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import Icon from '../../components/Icon.jsx';
import styles from './Settings.module.css';

const ROLE_LABEL = { admin: 'Admin', operator: 'Operator', viewer: 'Viewer' };
const ROLE_HELP = {
  admin: 'everything, including managing users',
  operator: 'everything except managing users',
  viewer: 'can look at everything, change nothing',
};

/** Sign-in history labels (server: services/consoleUsers.js SIGN_IN_TYPES). */
const SIGN_IN_LABEL = {
  'console.login.success': 'Signed in',
  'console.login.failed': 'Failed sign-in',
  'console.2fa.failed': 'Wrong 2FA code',
  'console.2fa.enrolled': '2FA set up',
  'console.logout': 'Signed out',
  'console.stepup.failed': 'Wrong 2FA code (risky action)',
  'console.account.password_changed': 'Password changed',
};
const SIGN_IN_BAD = new Set(['console.login.failed', 'console.2fa.failed', 'console.stepup.failed']);

export default function Users({ standalone = false }) {
  const [data, setData] = useState(null);
  const [history, setHistory] = useState(null); // { id, items, from, error } — the open sign-in list
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState(null); // { kind: 'add'|'edit'|'reset'|'twofa'|'delete'|'toggle', user? }
  const [shown, setShown] = useState(null); // { username, tempPassword, isNew }

  const load = () =>
    api
      .get('/settings/users')
      .then(setData)
      .catch((e) => setError(e.message));

  useEffect(() => {
    load();
  }, []);

  /** Show / hide one person's recent sign-ins (fetched each time it opens). */
  const toggleHistory = (u) => {
    if (history?.id === u.id) return setHistory(null);
    setHistory({ id: u.id, items: null });
    api
      .get(`/settings/users/${u.id}/sign-ins`)
      .then((r) => setHistory((h) => (h?.id === u.id ? { id: u.id, ...r } : h)))
      .catch((e) => setHistory((h) => (h?.id === u.id ? { id: u.id, items: [], error: e.message } : h)));
  };

  const wrapClass = standalone ? `${styles.section} ${styles.usersWindow}` : styles.section;
  if (error && !data) return <p className={`error-text ${standalone ? styles.usersWindow : ''}`}>{error}</p>;
  if (!data) return <p className={`${styles.note} ${standalone ? styles.usersWindow : ''}`}>Loading…</p>;

  const admins = data.users.filter((u) => u.role === 'admin' && u.active).length;
  return (
    <div className={wrapClass}>
      <div className={styles.usersHead}>
        <p className={styles.note}>
          Everyone who can sign in to Behemoth. Each person signs in with their own password and their own 2FA.
          {standalone && ` ${data.users.length} account${data.users.length === 1 ? '' : 's'} · ${admins} active admin${admins === 1 ? '' : 's'}.`}
        </p>
        <GlassButton onClick={() => setDialog({ kind: 'add' })}>
          <Icon name="plus" /> Add user
        </GlassButton>
      </div>

      {data.users.length === 0 ? (
        <p className={styles.empty}>No accounts yet.</p>
      ) : (
        <ul className={styles.userList}>
          {data.users.map((u) => (
            <li key={u.id} className={u.active ? '' : styles.userOff}>
              <span className={styles.avatar}>{(u.displayName || u.username).slice(0, 1).toUpperCase()}</span>
              <div className={styles.userMain}>
                <strong>
                  {u.displayName || u.username} <span className={styles.mono}>@{u.username}</span>
                </strong>
                <span className={styles.userMeta}>
                  <span className={`${styles.role} ${styles[`role_${u.role}`]}`}>{ROLE_LABEL[u.role]}</span>
                  {!u.active && <span className={styles.badgeOff}>disabled</span>}
                  {!u.twoFactor && <span className={styles.badgeWarn}>2FA not set up yet</span>}
                  {u.mustChangePassword && <span className={styles.badgeWarn}>temporary password</span>}
                  {u.email && <span>{u.email}</span>}
                  <span>{u.lastLoginAt ? `last sign-in ${since(Date.parse(u.lastLoginAt))} ago` : 'never signed in'}</span>
                  {u.sessions > 0 && (
                    <span className={styles.badgeOn}>
                      signed in on {u.sessions} device{u.sessions === 1 ? '' : 's'}
                    </span>
                  )}
                </span>
              </div>
              <div className={styles.userActions}>
                <GlassButton variant="small" onClick={() => setDialog({ kind: 'edit', user: u })}>
                  <Icon name="edit" size={13} /> Edit
                </GlassButton>
                <GlassButton variant="small" onClick={() => setDialog({ kind: 'toggle', user: u })}>
                  {u.active ? 'Disable' : 'Enable'}
                </GlassButton>
                <GlassButton variant="small" onClick={() => setDialog({ kind: 'reset', user: u })}>
                  Reset password
                </GlassButton>
                <GlassButton variant="small" onClick={() => setDialog({ kind: 'twofa', user: u })} disabled={!u.twoFactor}>
                  Reset 2FA
                </GlassButton>
                <GlassButton variant="small" onClick={() => setDialog({ kind: 'signout', user: u })} disabled={!u.sessions} title={u.sessions ? '' : 'Not signed in anywhere'}>
                  Sign out everywhere
                </GlassButton>
                <GlassButton variant="small" onClick={() => toggleHistory(u)} aria-expanded={history?.id === u.id}>
                  Sign-ins
                </GlassButton>
                <GlassButton variant="small" onClick={() => setDialog({ kind: 'delete', user: u })} aria-label={`Delete ${u.username}`}>
                  <Icon name="trash" size={13} />
                </GlassButton>
              </div>
              {history?.id === u.id && <SignIns history={history} />}
            </li>
          ))}
        </ul>
      )}


      {dialog && (
        <UserDialog
          dialog={dialog}
          roles={data.roles}
          onCancel={() => setDialog(null)}
          onDone={(result) => {
            setDialog(null);
            if (result?.tempPassword) setShown(result);
            load();
          }}
        />
      )}
      {shown && <TempPassword shown={shown} onClose={() => setShown(null)} />}
    </div>
  );
}

function UserDialog({ dialog, roles, onCancel, onDone }) {
  const { kind, user } = dialog;
  const [form, setForm] = useState({ username: '', displayName: user?.displayName || '', email: user?.email || '', role: user?.role || 'operator' });
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const run = async (fn) => {
    setBusy(true);
    setError('');
    try {
      onDone(await fn());
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  let title;
  let body;
  let action;
  if (kind === 'add' || kind === 'edit') {
    title = kind === 'add' ? 'Add a user' : `Edit ${user.username}`;
    body = (
      <>
        {kind === 'add' && <GlassTextField className="glass-field" autoFocus placeholder="Username (e.g. jsmith)" value={form.username} onChange={set('username')} aria-label="Username" />}
        <GlassTextField className="glass-field" autoFocus={kind === 'edit'} placeholder="Full name" value={form.displayName} onChange={set('displayName')} aria-label="Full name" />
        <GlassTextField className="glass-field" type="email" placeholder="Email (optional)" value={form.email} onChange={set('email')} aria-label="Email" />
        <GlassSelect className={styles.roleSelect} value={form.role} onChange={set('role')} aria-label="Role">
          {roles.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]} — {ROLE_HELP[r]}
            </option>
          ))}
        </GlassSelect>
        {kind === 'add' && <p className={styles.note}>You'll get a temporary password to give them. At their first sign-in they set up 2FA and choose their own password.</p>}
      </>
    );
    action = {
      label: kind === 'add' ? 'Add user' : 'Save',
      disabled: kind === 'add' && !form.username.trim(),
      run: () =>
        kind === 'add'
          ? api.post('/settings/users', form).then((r) => ({ ...r, username: r.user.username, isNew: true }))
          : api.patch(`/settings/users/${user.id}`, { displayName: form.displayName, email: form.email, role: form.role }),
    };
  } else if (kind === 'toggle') {
    title = `${user.active ? 'Disable' : 'Enable'} ${user.username}?`;
    body = <p className={styles.note}>{user.active ? "They're signed out everywhere at once and can't sign in until enabled again." : 'They can sign in again with their password and 2FA.'}</p>;
    action = { label: user.active ? 'Disable' : 'Enable', danger: user.active, run: () => api.patch(`/settings/users/${user.id}`, { active: !user.active }) };
  } else if (kind === 'reset') {
    title = `Reset ${user.username}'s password?`;
    body = <p className={styles.note}>They're signed out everywhere and get a new temporary password (shown next). Their 2FA stays as it is.</p>;
    action = { label: 'Reset password', run: () => api.post(`/settings/users/${user.id}/reset-password`).then((r) => ({ ...r, username: user.username })) };
  } else if (kind === 'twofa') {
    title = `Reset ${user.username}'s 2FA?`;
    body = <p className={styles.note}>For a lost or new phone. They're signed out everywhere; at their next sign-in they scan a new QR code.</p>;
    action = { label: 'Reset 2FA', run: () => api.post(`/settings/users/${user.id}/reset-2fa`) };
  } else if (kind === 'signout') {
    title = `Sign ${user.username} out everywhere?`;
    body = <p className={styles.note}>Ends all {user.sessions} of their sessions right away (every browser and device). Their account stays as it is — they can sign in again.</p>;
    action = { label: 'Sign out everywhere', danger: true, run: () => api.post(`/settings/users/${user.id}/sign-out`) };
  } else {
    title = `Delete ${user.username}?`;
    body = (
      <>
        <p className={styles.note}>
          The account is removed for good (its past actions stay in the audit log). Type <strong>{user.username}</strong> to confirm.
        </p>
        <GlassTextField className="glass-field" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Type the username to confirm" />
      </>
    );
    action = { label: 'Delete', danger: true, disabled: typed !== user.username, run: () => api.del(`/settings/users/${user.id}`) };
  }

  return (
    <div className={styles.overlay}>
      <form
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onSubmit={(e) => {
          e.preventDefault();
          if (!action.disabled && !busy) run(action.run);
        }}
      >
        <h3 className={styles.panelTitle}>{title}</h3>
        {body}
        {error && <p className="error-text">{error}</p>}
        <div className={styles.panelActions}>
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton type="submit" variant={action.danger ? 'danger' : 'primary'} disabled={action.disabled || busy}>
            {busy ? 'Working…' : action.label}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

/** One person's recent sign-ins + failed attempts (newest first). */
function SignIns({ history }) {
  if (!history.items) return <p className={`${styles.note} ${styles.signIns}`}>Loading sign-ins…</p>;
  if (history.error) return <p className={`error-text ${styles.signIns}`}>{history.error}</p>;
  return (
    <div className={styles.signIns}>
      {history.items.length === 0 ? (
        <p className={styles.note}>No sign-ins recorded{history.from === 'memory' ? ' since Behemoth last started (the SOC is off, so history is kept in memory only)' : ''}.</p>
      ) : (
        <ul>
          {history.items.map((e, i) => (
            <li key={`${e.t}-${i}`} className={SIGN_IN_BAD.has(e.type) ? styles.signInBad : ''}>
              <span>{SIGN_IN_LABEL[e.type] || e.type}</span>
              <span className={styles.mono}>{e.ip || '—'}</span>
              <span title={new Date(e.t).toLocaleString()}>{since(Date.parse(e.t))} ago</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The temporary password, shown ONCE (it isn't stored anywhere readable). */
function TempPassword({ shown, onClose }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={styles.overlay}>
      <div className={styles.panel} role="dialog" aria-modal="true" aria-label="Temporary password">
        <h3 className={styles.panelTitle}>
          <Icon name="key" size={18} /> {shown.isNew ? `${shown.username} is ready` : `New password for ${shown.username}`}
        </h3>
        <p className={styles.note}>Give them this temporary password. It's shown only now — you can always reset it again.</p>
        <code className={styles.tempPw}>{shown.tempPassword}</code>
        <ol className={styles.steps}>
          <li>They sign in at Behemoth with username <strong>{shown.username}</strong> and this password.</li>
          <li>They scan the QR code into an authenticator app (if 2FA isn't set up yet).</li>
          <li>They choose their own password.</li>
        </ol>
        <div className={styles.panelActions}>
          <GlassButton
            variant="neutral"
            onClick={() => {
              navigator.clipboard?.writeText(shown.tempPassword);
              setCopied(true);
            }}
          >
            <Icon name={copied ? 'checkCircle' : 'copy'} /> {copied ? 'Copied' : 'Copy'}
          </GlassButton>
          <GlassButton onClick={onClose}>Done</GlassButton>
        </div>
      </div>
    </div>
  );
}
