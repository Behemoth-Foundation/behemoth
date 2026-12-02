/**
 * =============================================================================
 * apps/files/RecycleBin.jsx — Deleted files and folders (kept 7 days)
 * =============================================================================
 * GET /api/files/trash. Each item: where it was, when, by whom, its size.
 *   Restore        puts it back where it was (or next to it with
 *                  "(restored …)" if that name is taken now)
 *   Delete forever removes it for good — typed confirmation
 *   Empty          removes everything — typed confirmation
 * All of them ask for a fresh 2FA code and are audited.
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import { GlassTextField } from 'glassparency';
import { api } from '../../lib/api.js';
import { bytes, since } from '../../lib/format.js';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import styles from './Files.module.css';

export default function RecycleBin({ onRestored }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState(null); // { id, label }
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () =>
    api
      .get('/files/trash')
      .then(setItems)
      .catch((e) => setError(e.message));

  useEffect(() => {
    load();
  }, []);

  const restore = async (item) => {
    setError('');
    try {
      const r = await api.post('/files/restore', { id: item.id });
      setNotice(`Restored to ${r.restoredTo}`);
      load();
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    }
  };

  const purge = async () => {
    setBusy(true);
    setError('');
    try {
      await api.post('/files/purge', { id: confirm.id });
      setNotice(confirm.id === 'all' ? 'Recycle Bin emptied.' : `${confirm.label} deleted for good.`);
      setConfirm(null);
      setTyped('');
      load();
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const word = confirm?.id === 'all' ? 'EMPTY' : confirm?.label;

  return (
    <div className={styles.bin}>
      <div className={styles.binHead}>
        <div>
          <h3 className={styles.panelTitle}>
            <Icon name="trash" size={18} /> Recycle Bin
          </h3>
          <p className={styles.panelText}>Deleted items are kept for 7 days, then removed for good.</p>
        </div>
        <GlassButton variant="danger" disabled={!items?.length} onClick={() => (setConfirm({ id: 'all' }), setTyped(''))}>
          Empty
        </GlassButton>
      </div>
      {notice && (
        <p className={styles.savedNote}>
          <Icon name="checkCircle" size={14} /> {notice}
        </p>
      )}
      {error && <p className="error-text">{error}</p>}
      {items && items.length === 0 && <p className={styles.empty}>The Recycle Bin is empty.</p>}
      <ul className={styles.binList}>
        {items?.map((it) => (
          <li key={it.id}>
            <Icon name={it.type === 'dir' ? 'folder' : 'file'} size={18} />
            <div className={styles.binMain}>
              <strong>{it.name}</strong>
              <code>{it.originalPath}</code>
              <span className={styles.muted}>
                deleted {since(Date.parse(it.deletedAt))} ago by {it.deletedBy} · {bytes(it.size)}
              </span>
            </div>
            <GlassButton
              variant="small"
              onClick={async () => {
                await restore(it);
                onRestored?.(null);
              }}
            >
              <Icon name="rollback" size={14} /> Restore
            </GlassButton>
            <GlassButton variant="small" onClick={() => (setConfirm({ id: it.id, label: it.name }), setTyped(''))}>
              Delete forever
            </GlassButton>
          </li>
        ))}
      </ul>

      {confirm && (
        <div className={styles.overlay}>
          <form
            className={styles.panel}
            role="dialog"
            aria-modal="true"
            onSubmit={(e) => {
              e.preventDefault();
              if (typed === word && !busy) purge();
            }}
          >
            <h3 className={styles.panelTitle}>{confirm.id === 'all' ? 'Empty the Recycle Bin?' : `Delete ${confirm.label} forever?`}</h3>
            <p className={styles.panelText}>
              This can't be undone. Type <strong>{word}</strong> to confirm.
            </p>
            <GlassTextField className="glass-field" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Type to confirm" />
            {error && <p className="error-text">{error}</p>}
            <div className={styles.panelActions}>
              <GlassButton variant="ghost" onClick={() => setConfirm(null)} disabled={busy}>
                Cancel
              </GlassButton>
              <GlassButton type="submit" variant="danger" disabled={typed !== word || busy}>
                {busy ? 'Deleting…' : 'Delete forever'}
              </GlassButton>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
