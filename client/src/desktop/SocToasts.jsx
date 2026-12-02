/**
 * =============================================================================
 * desktop/SocToasts.jsx — New high / critical SOC alerts (and automation
 *                         notifications), top-right
 * =============================================================================
 * Fed by lib/socNotify.js. Click a toast → the Security window opens on the
 * incident (or the Alerts tab); ✕ dismisses it. Each disappears by itself
 * after 15 seconds. Screen readers hear them (role="status", polite).
 * =============================================================================
 */

import styles from './SocToasts.module.css';

export default function SocToasts({ toasts, onOpen, onDismiss }) {
  if (!toasts.length) return null;
  return (
    <div className={styles.stack} role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t._id} className={`${styles.toast} ${t.severity === 'critical' ? styles.critical : ''}`}>
          <button type="button" className={styles.body} onClick={() => onOpen(t)}>
            <span className={styles.sev}>{t.kind === 'workflow' ? 'automation' : `${t.severity} alert`}</span>
            <strong className={styles.title}>{t.title}</strong>
            <span className={styles.msg}>{t.message}</span>
          </button>
          <button type="button" className={styles.close} onClick={() => onDismiss(t._id)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
