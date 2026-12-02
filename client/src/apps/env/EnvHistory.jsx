/**
 * =============================================================================
 * apps/env/EnvHistory.jsx — Earlier versions of the .env (one per change)
 * =============================================================================
 * Every apply backs up the .env first, so each row here is "the .env as it
 * was just BEFORE this change": when, who, which settings, and how the change
 * went. Restore puts that version back (through the same apply → restart →
 * health check → roll-back flow, and asks for a 2FA code).
 *
 * `target` (a server TARGETS id) — each .env has its own history.
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import styles from './EnvManager.module.css';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import { TARGET_NAME } from './envTypes.js';

const OUTCOME = { applied: 'applied', saved: 'saved', rolled_back: 'rolled back', failed: 'failed', restarting: 'restarting' };

export default function EnvHistory({ target, label, self, error: restoreError, onRestore, onClose }) {
  const [items, setItems] = useState(null);
  const [loadError, setError] = useState('');
  const error = loadError || restoreError;

  useEffect(() => {
    api
      .get(`/env/history?target=${target}`)
      .then((d) => setItems(d.items))
      .catch((e) => setError(e.message));
  }, [target]);

  return (
    <div className={styles.overlay}>
      <div className={`${styles.panel} ${styles.panelWide}`} role="dialog" aria-modal="true" aria-labelledby="env-history-title">
        <h3 id="env-history-title" className={styles.panelTitle}>
          History
        </h3>
        <p className={styles.panelText}>
          Each entry is {label || TARGET_NAME[target] || target}'s .env as it was just before that change. Restore puts it back{self === false ? ' (restart the site yourself afterwards)' : ` (${label || TARGET_NAME[target] || target} restarts, with automatic roll-back)`}.
        </p>
        {error && <p className="error-text">{error}</p>}
        {!items && !error && <p>Loading…</p>}
        {items && items.length === 0 && <p className={styles.panelText}>No changes made from Behemoth yet.</p>}
        {items && items.length > 0 && (
          <ul className={styles.history}>
            {items.map((h) => (
              <li key={h.id}>
                <div className={styles.historyMain}>
                  <strong>{h.at ? new Date(h.at).toLocaleString() : h.id}</strong>
                  <span>
                    {h.user || 'unknown'} · {h.kind === 'restore' ? 'restore' : 'change'}
                    {h.outcome && (
                      <span className={`${styles.badge} ${h.outcome === 'applied' || h.outcome === 'saved' ? styles.badgeOk : styles.badgeBad}`}>{OUTCOME[h.outcome] || h.outcome}</span>
                    )}
                  </span>
                  {h.keys?.length > 0 && <code className={styles.historyKeys}>{h.keys.join(', ')}</code>}
                </div>
                <GlassButton variant="small" onClick={() => onRestore(h)}>
                  <Icon name="rollback" size={14} /> Restore
                </GlassButton>
              </li>
            ))}
          </ul>
        )}
        <div className={styles.panelActions}>
          <GlassButton variant="ghost" onClick={onClose}>
            Close
          </GlassButton>
        </div>
      </div>
    </div>
  );
}
