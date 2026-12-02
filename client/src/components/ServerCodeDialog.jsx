/**
 * =============================================================================
 * components/ServerCodeDialog.jsx — "Enter the server code" before a root action
 * =============================================================================
 *   <ServerCodeDialog title="Deploy 3 commits?" text="…" danger
 *     confirmLabel="Deploy" onSubmit={(code) => api.post('/ops/deploy', { code })}
 *     onDone={(result) => …} onCancel={…} />
 *
 * Deploy center / Jobs actions run as root through the ops helper, which
 * checks a 6-digit code from the "Behemoth server actions" entry in your
 * authenticator app — NOT your sign-in 2FA (that's a different entry). The
 * helper refuses wrong / reused codes and locks after 5 wrong ones.
 * onSubmit gets the code and returns a promise; its error is shown here.
 *
 * agent="Web 1" → the same dialog for a Behemoth AGENT on another server:
 * it asks for THAT server's code ("Behemoth agent: Web 1" in the
 * authenticator — shown when the agent was installed), not the server code.
 * =============================================================================
 */

import { useState } from 'react';
import GlassButton from './GlassButton.jsx';
import s from '../apps/soc/soc.module.css';

export default function ServerCodeDialog({ title, text, children, confirmLabel = 'Confirm', danger = false, agent = null, onSubmit, onDone, onCancel }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onDone(await onSubmit(code));
    } catch (err) {
      setError(err.message);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="srv-code-title">
        <h3 id="srv-code-title">{title}</h3>
        {text && <p style={{ margin: 0 }}>{text}</p>}
        {children}
        <label className={s.label}>
          {agent ? `Agent code — the “Behemoth agent: ${agent}” entry in your authenticator` : 'Server code — the “Behemoth server actions” entry in your authenticator'}
          <input
            className={`${s.input} ${s.mono}`}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="123456"
            autoFocus
            aria-label={agent ? 'Agent code' : 'Server code'}
          />
        </label>
        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant={danger ? 'danger' : 'primary'} type="submit" disabled={busy || code.length !== 6}>
            {busy ? 'Working…' : confirmLabel}
          </GlassButton>
        </div>
        <p className={`muted ${s.small}`} style={{ margin: 0 }}>
          {agent
            ? `Not your sign-in code. No entry for ${agent}? It was shown when the agent was installed — on that server: sudo behemoth-agent new-code.`
            : 'Not your sign-in code. No “Behemoth server actions” entry yet? Run deploy.sh once over SSH — it shows the QR code (or use --ops-totp-reset).'}
        </p>
      </form>
    </div>
  );
}
