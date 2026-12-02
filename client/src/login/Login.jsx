/**
 * =============================================================================
 * login/Login.jsx — Sign in to Behemoth
 * =============================================================================
 * Steps (whichever the server asks for — routes/auth.js):
 *   password     username (or email) + password       → POST /api/auth/login
 *   code         6-digit code from an authenticator   → POST /api/auth/verify
 *   enroll       an account's FIRST sign-in: scan the QR code into an
 *                authenticator app (or type the key), then its first code
 *                                                     → POST /api/auth/verify
 *   newPassword  an account with a temporary password: choose your own
 *                (utils/passwordPolicy.js rules)      → POST /api/auth/new-password
 * Code fields auto-submit at 6 digits. "RESTART" from the server (too slow /
 * too many wrong codes) goes back to the password step.
 * =============================================================================
 */

import { useEffect, useRef, useState } from 'react';
import { GlassTextField } from 'glassparency';
import { api } from '../lib/api.js';
import logo from '../img/logo-256.png';
import Icon from '../components/Icon.jsx';
import GlassButton from '../components/GlassButton.jsx';
import styles from './Login.module.css';

export default function Login({ notice, onSignedIn }) {
  const [step, setStep] = useState('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [enroll, setEnroll] = useState(null); // { qrSvg, secret, account, issuer }
  const [newPw, setNewPw] = useState('');
  const [newPw2, setNewPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const codeRef = useRef(null);

  useEffect(() => {
    if (step === 'code' || step === 'enroll') codeRef.current?.focus();
  }, [step]);

  /** Whatever the server answered → the next step (or signed in). */
  const next = (data) => {
    setCode('');
    if (data?.user) return onSignedIn(data.user);
    if (data?.enroll) {
      setEnroll(data.enroll);
      return setStep('enroll');
    }
    if (data?.mustChangePassword) return setStep('newPassword');
    return setStep('code');
  };

  const restart = () => {
    setStep('password');
    setError('');
    setCode('');
    setEnroll(null);
    setNewPw('');
    setNewPw2('');
  };

  const run = async (fn) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      next(await fn());
    } catch (err) {
      setError(err.message);
      setCode('');
      if (err.code === 'RESTART') {
        restart();
        setError(err.message);
      } else codeRef.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = (e) => {
    e.preventDefault();
    run(async () => {
      const d = await api.post('/auth/login', { username, password });
      setPassword('');
      return d;
    });
  };

  const submitCode = (value) => run(() => api.post('/auth/verify', { code: value }));

  const onCodeChange = (e) => {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
    setCode(digits);
    if (digits.length === 6) submitCode(digits);
  };

  // Pasting a code (most authenticator apps copy it on tap) REPLACES what's in the box rather
  // than appending to it, and keeps only the digits — so "617 632",
  // "617-632" or a leftover half-typed code still give the right 6 digits.
  const onCodePaste = (e) => {
    const text = e.clipboardData?.getData('text') || '';
    const digits = text.replace(/\D/g, '').slice(0, 6);
    if (!digits) return; // nothing usable — let the browser do its thing
    e.preventDefault();
    setCode(digits);
    if (digits.length === 6) submitCode(digits);
  };

  const submitNewPassword = (e) => {
    e.preventDefault();
    if (newPw !== newPw2) return setError("The two passwords don't match.");
    return run(() => api.post('/auth/new-password', { password: newPw }));
  };

  const codeField = (label) => (
    <div className="field">
      <label htmlFor="cl-code">{label}</label>
      <GlassTextField
        id="cl-code"
        ref={codeRef}
        className={`glass-field ${styles.code}`}
        inputMode="numeric"
        autoComplete="one-time-code"
        placeholder="000000"
        value={code}
        onChange={onCodeChange}
        onPaste={onCodePaste}
        disabled={busy}
      />
    </div>
  );

  const backLink = (
    <GlassButton variant="link" className={styles.back} onClick={restart}>
      <Icon name="arrowLeft" size={14} /> Use a different account
    </GlassButton>
  );

  return (
    <main className={styles.screen}>
      <div className={`${styles.card} ${step === 'enroll' ? styles.cardWide : ''}`}>
        <img className={styles.logo} src={logo} alt="" width="64" height="64" />
        <h1 className={styles.title}>Behemoth</h1>
        <p className={styles.subtitle}>Huge in capability, light in footprint.</p>

        {notice && step === 'password' && <p className={styles.notice}>{notice}</p>}

        {step === 'password' && (
          <form className={styles.form} onSubmit={submitPassword}>
            <div className="field">
              <label htmlFor="cl-user">Username or email</label>
              <GlassTextField id="cl-user" className="glass-field" autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="cl-pass">Password</label>
              <GlassTextField id="cl-pass" className="glass-field" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy || !username || !password}>
              {busy ? 'Checking…' : 'Continue'}
            </GlassButton>
          </form>
        )}

        {step === 'code' && (
          <form className={styles.form} onSubmit={(e) => (e.preventDefault(), code.length === 6 && submitCode(code))}>
            {codeField('2FA code from your authenticator app')}
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy || code.length !== 6}>
              {busy ? 'Verifying…' : 'Sign in'}
            </GlassButton>
            {backLink}
          </form>
        )}

        {step === 'enroll' && enroll && (
          <form className={styles.form} onSubmit={(e) => (e.preventDefault(), code.length === 6 && submitCode(code))}>
            <p className={styles.stepTitle}>
              <Icon name="key" size={16} /> Set up two-factor sign-in
            </p>
            <p className={styles.help}>
              Open your <strong>authenticator app</strong> (2FAS, Google Authenticator, Microsoft Authenticator…), tap <strong>+</strong> and scan this code. It adds <strong>{enroll.issuer}</strong> ({enroll.account}).
            </p>
            {/* SVG made on the server by the qrcode package from the otpauth link. */}
            <div className={styles.qr} dangerouslySetInnerHTML={{ __html: enroll.qrSvg }} />
            <p className={styles.help}>
              Can't scan? Enter this key by hand: <code className={styles.secret}>{enroll.secret}</code>
            </p>
            {codeField('Then type the 6-digit code it shows')}
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy || code.length !== 6}>
              {busy ? 'Checking…' : 'Turn on 2FA'}
            </GlassButton>
            {backLink}
          </form>
        )}

        {step === 'newPassword' && (
          <form className={styles.form} onSubmit={submitNewPassword}>
            <p className={styles.stepTitle}>
              <Icon name="lock" size={16} /> Choose your own password
            </p>
            <p className={styles.help}>You signed in with a temporary password. At least 12 characters with upper and lower case letters, a number and a symbol — no common words or parts of your name.</p>
            <div className="field">
              <label htmlFor="cl-new">New password</label>
              <GlassTextField id="cl-new" className="glass-field" type="password" autoComplete="new-password" autoFocus value={newPw} onChange={(e) => setNewPw(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="cl-new2">Type it again</label>
              <GlassTextField id="cl-new2" className="glass-field" type="password" autoComplete="new-password" value={newPw2} onChange={(e) => setNewPw2(e.target.value)} />
            </div>
            {error && <p className="error-text" role="alert">{error}</p>}
            <GlassButton type="submit" disabled={busy || !newPw || !newPw2}>
              {busy ? 'Saving…' : 'Save and sign in'}
            </GlassButton>
            {backLink}
          </form>
        )}
      </div>
      <p className={styles.footer}>Every sign-in and action here is recorded in the security log.</p>
    </main>
  );
}
