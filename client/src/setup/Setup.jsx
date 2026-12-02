/**
 * =============================================================================
 * setup/Setup.jsx — The browser setup wizard (install.sh --gui)
 * =============================================================================
 * Shown instead of the sign-in page when the server answers GET
 * /api/setup/info with { mode: 'setup' } — i.e. this is the temporary setup
 * server (server/src/setup/setupServer.js), not Behemoth itself.
 *
 * Steps (each one checked by the server before moving on):
 *   token     the one-time setup token install.sh printed in the terminal
 *   database  local (install.sh installs MongoDB here) or a remote URI
 *             (the server connects to it and refuses one without TLS)
 *   admin     username / email / name / password → QR code → first 2FA code
 *   address   domain (+ Let's Encrypt email, optional Cloudflare Access) or
 *             IP only (self-signed certificate)
 *   review    → Finish: the answers go to install.sh
 *   progress  install.sh's steps, live, until Behemoth's address is ready
 *
 * The token is kept only in this page's memory (never in storage) and sent
 * as the X-Setup-Token header on every call.
 * =============================================================================
 */

import { useEffect, useRef, useState } from 'react';
import { GlassTextField } from 'glassparency';
import logo from '../img/logo-256.png';
import Icon from '../components/Icon.jsx';
import GlassButton from '../components/GlassButton.jsx';
import styles from '../login/Login.module.css';
import s from './Setup.module.css';

const STEPS = [
  ['token', 'Token'],
  ['database', 'Database'],
  ['admin', 'Admin'],
  ['address', 'Address'],
  ['review', 'Finish'],
];

/** One call to the setup server, with the token header. Throws { message } on errors. */
async function call(token, method, path, body) {
  const res = await fetch(`/api/setup${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), 'X-Setup-Token': token },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), { code: data?.code });
  return data;
}

export default function Setup({ info }) {
  const [step, setStep] = useState(info.finished ? 'progress-token' : 'token');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  // Answers as the person typed them (the server keeps the checked copies).
  const [db, setDb] = useState({ mode: 'local', uri: '' });
  const [admin, setAdmin] = useState({ username: '', email: '', name: '', password: '', password2: '' });
  const [enroll, setEnroll] = useState(null);
  const [code, setCode] = useState('');
  const [address, setAddress] = useState({ mode: 'domain', domain: '', email: '', cf: false, cfTeam: '', cfAud: '' });
  const [progress, setProgress] = useState(null);

  /** Run a server call; on success go to `next` (or run onOk). */
  const run = async (fn, next) => {
    setBusy(true);
    setError('');
    try {
      const r = await fn();
      setNote(r?.note || '');
      if (typeof next === 'function') next(r);
      else if (next) setStep(next);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const at = STEPS.findIndex(([id]) => id === step);

  return (
    <main className={styles.screen}>
      <div className={`${styles.card} ${s.card}`}>
        <img className={styles.logo} src={logo} alt="" width="64" height="64" />
        <h1 className={styles.title}>Set up Behemoth</h1>
        <p className={styles.subtitle}>Huge in capability, light in footprint.</p>

        {at >= 0 && (
          <ol className={s.steps} aria-label="Setup steps">
            {STEPS.map(([id, label], i) => (
              <li key={id} className={i < at ? s.done : i === at ? s.current : ''}>
                {i < at ? <Icon name="checkCircle" size={12} /> : i + 1} {label}
              </li>
            ))}
          </ol>
        )}

        {/* ---- 1. Token -------------------------------------------------- */}
        {(step === 'token' || step === 'progress-token') && (
          <form className={styles.form} onSubmit={(e) => (e.preventDefault(), run(() => call(token, 'POST', '/token'), step === 'progress-token' ? 'progress' : 'database'))}>
            <p className={styles.help}>
              Paste the <strong>setup token</strong> that <code>install.sh</code> printed in your SSH terminal. It works for 60 minutes.
            </p>
            <div className="field">
              <label htmlFor="su-token">Setup token</label>
              <GlassTextField id="su-token" className="glass-field" autoFocus autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value.trim())} />
            </div>
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy || token.length < 16}>
              {busy ? 'Checking…' : 'Continue'}
            </GlassButton>
          </form>
        )}

        {/* ---- 2. Database ----------------------------------------------- */}
        {step === 'database' && (
          <form className={styles.form} onSubmit={(e) => (e.preventDefault(), run(() => call(token, 'POST', '/database', db.mode === 'local' ? { mode: 'local' } : { mode: 'remote', uri: db.uri }), 'admin'))}>
            <p className={styles.stepTitle}>
              <Icon name="disk" size={16} /> Where should Behemoth keep its data?
            </p>
            <p className={styles.help}>Accounts, 2FA secrets (encrypted), security events and settings live in MongoDB.</p>
            <label className={s.choice}>
              <input type="radio" name="db" checked={db.mode === 'local'} onChange={() => setDb({ ...db, mode: 'local' })} />
              <span>
                <strong>On this server</strong> — install.sh installs MongoDB here, reachable only from this machine, with its own password.
              </span>
            </label>
            <label className={s.choice}>
              <input type="radio" name="db" checked={db.mode === 'remote'} onChange={() => setDb({ ...db, mode: 'remote' })} />
              <span>
                <strong>A remote database</strong> — MongoDB Atlas or another server. It must use TLS (<code>mongodb+srv://…</code> or <code>tls=true</code>).
              </span>
            </label>
            {db.mode === 'remote' && (
              <div className="field">
                <label htmlFor="su-uri">Connection string</label>
                <GlassTextField id="su-uri" className="glass-field" type="password" autoComplete="off" placeholder="mongodb+srv://user:password@cluster.example.net/behemoth" value={db.uri} onChange={(e) => setDb({ ...db, uri: e.target.value })} />
              </div>
            )}
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy || (db.mode === 'remote' && !db.uri.trim())}>
              {busy ? (db.mode === 'remote' ? 'Connecting…' : 'Saving…') : 'Continue'}
            </GlassButton>
          </form>
        )}

        {/* ---- 3. Admin (details, then 2FA) ------------------------------ */}
        {step === 'admin' && !enroll && (
          <form
            className={styles.form}
            onSubmit={(e) => {
              e.preventDefault();
              if (admin.password !== admin.password2) return setError("The two passwords don't match.");
              return run(() => call(token, 'POST', '/admin', admin), (r) => setEnroll(r.enroll));
            }}
          >
            {note && <p className={s.ok}>{note}</p>}
            <p className={styles.stepTitle}>
              <Icon name="shield" size={16} /> The first admin account
            </p>
            <div className="field">
              <label htmlFor="su-user">Username</label>
              <GlassTextField id="su-user" className="glass-field" autoFocus autoComplete="username" value={admin.username} onChange={(e) => setAdmin({ ...admin, username: e.target.value.toLowerCase() })} />
            </div>
            <div className="field">
              <label htmlFor="su-name">Full name (optional)</label>
              <GlassTextField id="su-name" className="glass-field" autoComplete="name" value={admin.name} onChange={(e) => setAdmin({ ...admin, name: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="su-email">Email (optional)</label>
              <GlassTextField id="su-email" className="glass-field" type="email" autoComplete="email" value={admin.email} onChange={(e) => setAdmin({ ...admin, email: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="su-pw">Password</label>
              <GlassTextField id="su-pw" className="glass-field" type="password" autoComplete="new-password" value={admin.password} onChange={(e) => setAdmin({ ...admin, password: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="su-pw2">Password again</label>
              <GlassTextField id="su-pw2" className="glass-field" type="password" autoComplete="new-password" value={admin.password2} onChange={(e) => setAdmin({ ...admin, password2: e.target.value })} />
            </div>
            <p className={styles.help}>At least 12 characters with upper and lower case letters, a number and a symbol — no common words or parts of your name.</p>
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy || !admin.username || !admin.password || !admin.password2}>
              {busy ? 'Checking…' : 'Continue to 2FA'}
            </GlassButton>
          </form>
        )}

        {step === 'admin' && enroll && (
          <form className={styles.form} onSubmit={(e) => (e.preventDefault(), run(() => call(token, 'POST', '/admin/verify', { code }), () => (setEnroll(null), setCode(''), setStep('address'))))}>
            <p className={styles.stepTitle}>
              <Icon name="key" size={16} /> Set up two-factor sign-in
            </p>
            <p className={styles.help}>
              Open your <strong>authenticator app</strong>, tap <strong>+</strong> and scan this code. It adds <strong>{enroll.issuer}</strong> ({enroll.account}).
            </p>
            {/* SVG made by the setup server (qrcode package) from the otpauth link. */}
            <div className={styles.qr} dangerouslySetInnerHTML={{ __html: enroll.qrSvg }} />
            <p className={styles.help}>
              Can't scan? Enter this key by hand: <code className={styles.secret}>{enroll.secret}</code>
            </p>
            <div className="field">
              <label htmlFor="su-code">Then type the 6-digit code it shows</label>
              <GlassTextField id="su-code" className={`glass-field ${styles.code}`} inputMode="numeric" autoComplete="one-time-code" placeholder="000000" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
            </div>
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy || code.length !== 6}>
              {busy ? 'Checking…' : 'Turn on 2FA'}
            </GlassButton>
            <GlassButton variant="link" className={styles.back} onClick={() => (setEnroll(null), setCode(''), setError(''))}>
              <Icon name="arrowLeft" size={14} /> Change the admin details
            </GlassButton>
          </form>
        )}

        {/* ---- 4. Address ------------------------------------------------ */}
        {step === 'address' && (
          <form
            className={styles.form}
            onSubmit={(e) => {
              e.preventDefault();
              const body = address.mode === 'ip' ? { mode: 'ip' } : { mode: 'domain', domain: address.domain, email: address.email, ...(address.cf ? { cfTeam: address.cfTeam, cfAud: address.cfAud } : {}) };
              run(() => call(token, 'POST', '/address', body), 'review');
            }}
          >
            <p className={styles.stepTitle}>
              <Icon name="globe" size={16} /> How will you reach Behemoth?
            </p>
            <label className={s.choice}>
              <input type="radio" name="addr" checked={address.mode === 'domain'} onChange={() => setAddress({ ...address, mode: 'domain' })} />
              <span>
                <strong>A domain</strong> (recommended) — e.g. <code>behemoth.example.com</code>, with a free Let's Encrypt certificate. Point its DNS record at this server first.
              </span>
            </label>
            <label className={s.choice}>
              <input type="radio" name="addr" checked={address.mode === 'ip'} onChange={() => setAddress({ ...address, mode: 'ip' })} />
              <span>
                <strong>IP address only</strong> — a self-signed certificate. Browsers will warn on every visit; fine for a private network.
              </span>
            </label>
            {address.mode === 'domain' && (
              <>
                <div className="field">
                  <label htmlFor="su-domain">Domain</label>
                  <GlassTextField id="su-domain" className="glass-field" placeholder="behemoth.example.com" value={address.domain} onChange={(e) => setAddress({ ...address, domain: e.target.value.trim().toLowerCase() })} />
                </div>
                <div className="field">
                  <label htmlFor="su-le">Email for Let's Encrypt (certificate expiry warnings)</label>
                  <GlassTextField id="su-le" className="glass-field" type="email" value={address.email} onChange={(e) => setAddress({ ...address, email: e.target.value.trim() })} />
                </div>
                <label className={s.choice}>
                  <input type="checkbox" checked={address.cf} onChange={(e) => setAddress({ ...address, cf: e.target.checked })} />
                  <span>It sits behind <strong>Cloudflare Access</strong> (optional extra sign-in in front of Behemoth)</span>
                </label>
                {address.cf && (
                  <>
                    <div className="field">
                      <label htmlFor="su-cft">Team domain</label>
                      <GlassTextField id="su-cft" className="glass-field" placeholder="yourteam.cloudflareaccess.com" value={address.cfTeam} onChange={(e) => setAddress({ ...address, cfTeam: e.target.value.trim() })} />
                    </div>
                    <div className="field">
                      <label htmlFor="su-cfa">Application Audience (AUD) tag</label>
                      <GlassTextField id="su-cfa" className="glass-field" value={address.cfAud} onChange={(e) => setAddress({ ...address, cfAud: e.target.value.trim() })} />
                    </div>
                  </>
                )}
              </>
            )}
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy || (address.mode === 'domain' && (!address.domain || !address.email))}>
              {busy ? 'Checking…' : 'Continue'}
            </GlassButton>
          </form>
        )}

        {/* ---- 5. Review + Finish ----------------------------------------- */}
        {step === 'review' && (
          <form className={styles.form} onSubmit={(e) => (e.preventDefault(), run(() => call(token, 'POST', '/finish'), 'progress'))}>
            <p className={styles.stepTitle}>
              <Icon name="checkCircle" size={16} /> Ready to install
            </p>
            <dl className={s.review}>
              <dt>Database</dt>
              <dd>{db.mode === 'local' ? 'MongoDB on this server' : 'Remote MongoDB (connection tested)'}</dd>
              <dt>Admin</dt>
              <dd>
                {admin.username} · 2FA on
              </dd>
              <dt>Address</dt>
              <dd>{address.mode === 'ip' ? 'IP only (self-signed certificate)' : `https://${address.domain}${address.cf ? ' · behind Cloudflare Access' : ''}`}</dd>
            </dl>
            <p className={styles.help}>After Finish nothing here can be changed — install.sh takes over and this page shows its progress.</p>
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy}>
              {busy ? 'Saving…' : 'Finish and install'}
            </GlassButton>
            <GlassButton variant="link" className={styles.back} onClick={() => setStep('database')}>
              <Icon name="arrowLeft" size={14} /> Change something
            </GlassButton>
          </form>
        )}

        {/* ---- 6. Progress (install.sh's status.json) --------------------- */}
        {step === 'progress' && <Progress token={token} progress={progress} setProgress={setProgress} />}
      </div>
      <p className={styles.footer}>This setup page closes when installation finishes.</p>
    </main>
  );
}

/** install.sh's steps, polled every 2 s until it's done (or failed). */
function Progress({ token, progress, setProgress }) {
  const [lost, setLost] = useState(false);
  const timer = useRef(null);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const p = await call(token, 'GET', '/progress');
        if (!alive) return;
        setProgress(p);
        setLost(false);
        if (p.done || p.error) return;
      } catch {
        // The setup server stops when install.sh finishes — so a lost
        // connection near the end is expected.
        if (alive) setLost(true);
      }
      if (alive) timer.current = setTimeout(tick, 2000);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer.current);
    };
  }, [token, setProgress]);

  const steps = progress?.steps || [];
  return (
    <div className={styles.form}>
      <p className={styles.stepTitle}>
        <Icon name="refresh" size={16} /> Installing…
      </p>
      {steps.length === 0 && <p className={styles.help}>Waiting for install.sh to start…</p>}
      <ul className={s.progress}>
        {steps.map((st) => (
          <li key={st.name} className={s[st.state] || ''}>
            <span className={s.dot} aria-hidden="true" />
            <span>
              {st.name}
              {st.detail && <small>{st.detail}</small>}
            </span>
          </li>
        ))}
      </ul>
      {progress?.error && <p className="error-text">Installation stopped: {progress.error} — see the SSH terminal for details.</p>}
      {progress?.done && progress.url && (
        <p className={s.ok}>
          Behemoth is ready: <a href={progress.url}>{progress.url}</a> — sign in with your new admin account and 2FA code.
        </p>
      )}
      {lost && !progress?.done && <p className={styles.help}>Lost contact with the setup server — if install.sh finished, open your Behemoth address directly.</p>}
    </div>
  );
}
