/**
 * =============================================================================
 * apps/files/FileViewer.jsx — Open a file: edit text, preview images
 * =============================================================================
 *   text    an editor (≤ 2 MB). Save → "Review changes" shows exactly which
 *           lines change (removed in red, added in green) → Save, with a
 *           fresh 2FA code. If the file changed on disk since it was opened,
 *           saving is refused (STALE) instead of overwriting someone's edit.
 *           Read-only files (system areas, Behemoth's .env…) open read-only with
 *           the reason shown.
 *   image   shown (png, jpg, gif, webp, ico, bmp)
 *   other   size, owner, permissions and a Download button
 * Esc / Close returns to the folder (asks first if there are unsaved edits).
 * =============================================================================
 */

import { useEffect, useMemo, useState } from 'react';
import { api } from '../../lib/api.js';
import { bytes } from '../../lib/format.js';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import styles from './Files.module.css';

const IMAGE = /\.(png|jpe?g|gif|webp|ico|bmp)$/i;
export const isImage = (name) => IMAGE.test(name);
export const rawUrl = (p, download) => `/api/files/raw?path=${encodeURIComponent(p)}${download ? '&download=1' : ''}`;

/**
 * The changed part of a text: the lines between the common start and the
 * common end. (Enough for an editor's review — not a full diff algorithm.)
 */
function changedLines(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  return { line: start + 1, removed: a.slice(start, endA + 1), added: b.slice(start, endB + 1) };
}

export default function FileViewer({ entry, onClose, onSaved }) {
  const image = isImage(entry.name);
  const [doc, setDoc] = useState(null); // { text, mtime, readOnly, why }
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [notText, setNotText] = useState('');
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState('');

  const load = async () => {
    setError('');
    try {
      const d = await api.get(`/files/text?path=${encodeURIComponent(entry.path)}`);
      setDoc(d);
      setText(d.text);
    } catch (err) {
      if (err.code === 'BINARY' || err.code === 'TOO_BIG') setNotText(err.message);
      else setError(err.message);
    }
  };

  useEffect(() => {
    if (!image) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.path]);

  const dirty = doc && text !== doc.text;
  const diff = useMemo(() => (dirty ? changedLines(doc.text, text) : null), [dirty, doc, text]);

  const close = () => {
    // eslint-disable-next-line no-alert
    if (dirty && !window.confirm('Close without saving your changes?')) return;
    onClose();
  };

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && !review && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const st = await api.put('/files/text', { path: doc.path, text, mtime: doc.mtime });
      setDoc({ ...doc, text, mtime: st.mtime });
      setReview(false);
      setSaved(`Saved ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`);
      onSaved?.();
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.viewer}>
      <div className={styles.viewerBar}>
        <GlassButton variant="icon" onClick={close} aria-label="Back to the folder" title="Back to the folder (Esc)">
          <Icon name="arrowLeft" />
        </GlassButton>
        <div className={styles.viewerTitle}>
          <strong>{entry.name}</strong>
          <code>{entry.path}</code>
        </div>
        {saved && !dirty && (
          <span className={styles.savedNote}>
            <Icon name="checkCircle" size={14} /> {saved}
          </span>
        )}
        <GlassButton variant="neutral" onClick={() => window.open(rawUrl(entry.path, true), '_blank', 'noopener')}>
          <Icon name="download" /> Download
        </GlassButton>
        {doc && !doc.readOnly && (
          <GlassButton disabled={!dirty || busy} onClick={() => setReview(true)}>
            Save…
          </GlassButton>
        )}
      </div>

      {doc?.readOnly && (
        <p className={styles.readOnlyNote}>
          <Icon name="lock" size={14} /> Read-only here: {doc.why}
        </p>
      )}
      {error && <p className={`error-text ${styles.viewerError}`}>{error}</p>}

      <div className={styles.viewerBody}>
        {image ? (
          <div className={styles.imageWrap}>
            <img src={rawUrl(entry.path)} alt={entry.name} />
          </div>
        ) : doc ? (
          <textarea
            className={styles.editor}
            value={text}
            onChange={(e) => setText(e.target.value)}
            readOnly={doc.readOnly}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={`Contents of ${entry.name}`}
          />
        ) : notText ? (
          <div className={styles.notText}>
            <Icon name="file" size={40} strokeWidth={1.4} />
            <p>{notText}</p>
            <p className={styles.muted}>
              {bytes(entry.size)} · {entry.owner}:{entry.group} · {entry.mode}
            </p>
            <GlassButton onClick={() => window.open(rawUrl(entry.path, true), '_blank', 'noopener')}>
              <Icon name="download" /> Download
            </GlassButton>
          </div>
        ) : (
          !error && <p className={styles.pad}>Opening…</p>
        )}
      </div>

      {review && diff && (
        <div className={styles.overlay}>
          <div className={`${styles.panel} ${styles.panelWide}`} role="dialog" aria-modal="true" aria-labelledby="review-title">
            <h3 id="review-title" className={styles.panelTitle}>
              Save {entry.name}?
            </h3>
            <p className={styles.panelText}>
              Changes start at line {diff.line}: {diff.removed.length} line{diff.removed.length === 1 ? '' : 's'} removed, {diff.added.length} added. The file keeps its owner and permissions.
            </p>
            <pre className={styles.diff}>
              {diff.removed.slice(0, 200).map((l, i) => (
                <span key={`r${i}`} className={styles.diffDel}>
                  - {l}
                  {'\n'}
                </span>
              ))}
              {diff.added.slice(0, 200).map((l, i) => (
                <span key={`a${i}`} className={styles.diffAdd}>
                  + {l}
                  {'\n'}
                </span>
              ))}
              {(diff.removed.length > 200 || diff.added.length > 200) && <span className={styles.muted}>… (only the first 200 lines of each are shown)</span>}
            </pre>
            {error && <p className="error-text">{error}</p>}
            <div className={styles.panelActions}>
              <GlassButton variant="ghost" onClick={() => setReview(false)} disabled={busy}>
                Keep editing
              </GlassButton>
              {error && /changed since/.test(error) && (
                <GlassButton variant="neutral" onClick={() => (setReview(false), load())}>
                  Reload from disk
                </GlassButton>
              )}
              <GlassButton onClick={save} disabled={busy}>
                {busy ? 'Saving…' : 'Save'}
              </GlassButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
