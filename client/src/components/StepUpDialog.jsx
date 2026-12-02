/**
 * =============================================================================
 * components/StepUpDialog.jsx — "Confirm with a 2FA code" pop-up
 * =============================================================================
 * Opens when a risky action (edit .env, delete a file, kill a process…) needs
 * a fresh code. POST /api/auth/step-up; on success the action is repeated
 * automatically (lib/api.js). onDone(true | false).
 * =============================================================================
 */

import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import styles from './StepUpDialog.module.css';
import { GlassTextField } from 'glassparency';
import Icon from './Icon.jsx';
import GlassButton from './GlassButton.jsx';

export default function StepUpDialog({ onDone }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e) => e.key === 'Escape' && onDone(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDone]);

  const submit = async (value) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api.post('/auth/step-up', { code: value });
      onDone(true);
    } catch (err) {
      setError(err.message);
      setCode('');
      inputRef.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop} onMouseDown={(e) => e.target === e.currentTarget && onDone(false)}>
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-labelledby="stepup-title">
        <div className={styles.icon}>
          <Icon name="lock" size={30} strokeWidth={1.8} />
        </div>
        <h2 id="stepup-title" className={styles.title}>Confirm it's you</h2>
        <p className={styles.text}>This action changes the server. Enter the current code from your authenticator app.</p>
        <GlassTextField
          ref={inputRef}
          className={`glass-field ${styles.code}`}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="000000"
          value={code}
          disabled={busy}
          onChange={(e) => {
            const d = e.target.value.replace(/\D/g, '').slice(0, 6);
            setCode(d);
            if (d.length === 6) submit(d);
          }}
        />
        {error && <p className="error-text" role="alert">{error}</p>}
        <div className={styles.actions}>
          <GlassButton variant="ghost" onClick={() => onDone(false)}>
            Cancel
          </GlassButton>
          <GlassButton disabled={busy || code.length !== 6} onClick={() => submit(code)}>
            Confirm
          </GlassButton>
        </div>
      </div>
    </div>
  );
}
