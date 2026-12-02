/**
 * =============================================================================
 * components/ConfirmPanel.jsx — "Are you sure?" inside a window
 * =============================================================================
 *   <ConfirmPanel
 *     title="Restart nginx?"
 *     text="Websites go offline for a second or two."
 *     actions={[{ label: 'Restart', onClick: go }, { label: 'Force', variant: 'danger', onClick: force }]}
 *     busy={busy} error={error} onCancel={close} />
 *
 * Covers the window it's in (not the whole desktop), with glass buttons. The
 * server still asks for a 2FA code on top for anything that changes the
 * server (lib/api.js → StepUpDialog), unless dev mode is on.
 * =============================================================================
 */

import GlassButton from './GlassButton.jsx';
import Icon from './Icon.jsx';
import styles from './ConfirmPanel.module.css';

export default function ConfirmPanel({ title, text, warning, actions, busy, error, onCancel }) {
  return (
    <div className={styles.overlay} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className={styles.panel} role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <h3 id="confirm-title" className={styles.title}>
          {title}
        </h3>
        {text && <p className={styles.text}>{text}</p>}
        {warning && (
          <p className={styles.warning}>
            <Icon name="warning" size={14} /> {warning}
          </p>
        )}
        {error && <p className="error-text">{error}</p>}
        <div className={styles.actions}>
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          {actions.map((a) => (
            <GlassButton key={a.label} variant={a.variant || 'primary'} onClick={a.onClick} disabled={busy}>
              {a.label}
            </GlassButton>
          ))}
        </div>
      </div>
    </div>
  );
}
