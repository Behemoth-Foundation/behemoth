/**
 * =============================================================================
 * apps/env/EnvField.jsx — One setting in the Environment Manager
 * =============================================================================
 * Shows the setting's name, description and the right control for its type,
 * all Glassparency Liquid Glass controls:
 *   boolean → GlassSwitch · number / text → GlassTextField
 *   enum    → drop-down (native <select> with the text-field glass)
 *   secret  → hidden ("•••••• 64 characters") with a Reveal button (asks for
 *             a 2FA code) and Change (type a new value in a password field)
 * Badges from the .env.example's decorators: secret, the value type (port /
 * url / email / number), required, a docs link.
 * A changed setting is highlighted, has an Undo button, and shows its
 * warning (if it's a dangerous one) right away — before anything is applied.
 *
 * Props:
 *   field    the setting from GET /api/env
 *   edit     undefined (unchanged) | string (new value) | null (remove)
 *   onEdit   (value | undefined) → set / undo the change
 *   onReveal () → Promise<string>  (the secret's real value)
 * =============================================================================
 */

import { useState } from 'react';
import { GlassSwitch, GlassTextField } from 'glassparency';
import styles from './EnvManager.module.css';
import Icon from '../../components/Icon.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';

export default function EnvField({ field, edit, onEdit, onReveal }) {
  const [revealed, setRevealed] = useState(null); // secret's real value, once revealed
  const [secretEditing, setSecretEditing] = useState(false);
  const [showTyped, setShowTyped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const dirty = edit !== undefined;
  const removing = edit === null;
  const current = field.type === 'secret' ? revealed ?? '' : field.value ?? '';
  const value = dirty && !removing ? edit : current;

  const reveal = async () => {
    setBusy(true);
    setError('');
    try {
      setRevealed(await onReveal());
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Typing the value it already had = no change. (A NEW setting stays a
  // change whatever is typed — only Undo removes it.)
  const set = (v) => onEdit(v === current && field.type !== 'secret' && !field.isNew ? undefined : v);

  let control;
  if (removing) {
    control = <span className={styles.removing}>Will be removed (commented out) from the .env</span>;
  } else if (field.type === 'boolean') {
    control = <GlassSwitch checked={value === 'true'} onChange={(on) => set(on ? 'true' : 'false')} aria-label={field.key} />;
  } else if (field.type === 'enum') {
    control = (
      <GlassSelect className={styles.select} value={value} onChange={(e) => set(e.target.value)} aria-label={field.key}>
        {!field.options.includes(value) && <option value={value}>{value === '' ? '(not set)' : value}</option>}
        {field.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </GlassSelect>
    );
  } else if (field.type === 'secret') {
    control =
      secretEditing || dirty ? (
        <div className={styles.secretEdit}>
          <GlassTextField
            className={`glass-field ${styles.textField} ${styles.mono}`}
            type={showTyped ? 'text' : 'password'}
            autoComplete="new-password"
            spellCheck={false}
            placeholder="New value"
            value={dirty ? edit : ''}
            // Emptying the box = no change (setting a secret to "" isn't a
            // thing) — except for a NEW setting, which may start empty.
            onChange={(e) => onEdit(e.target.value === '' && !field.isNew ? undefined : e.target.value)}
            aria-label={`New value for ${field.key}`}
            autoFocus={secretEditing && !dirty}
          />
          <GlassButton variant="icon" onClick={() => setShowTyped((s) => !s)} title={showTyped ? 'Hide' : 'Show'} aria-label={showTyped ? 'Hide the typed value' : 'Show the typed value'}>
            <Icon name={showTyped ? 'eyeOff' : 'eye'} />
          </GlassButton>
        </div>
      ) : (
        <div className={styles.secretView}>
          <code className={styles.secretValue}>{revealed !== null ? revealed || '(empty)' : field.secretLength ? `•••••••• ${field.secretLength} characters` : '(empty)'}</code>
          {field.inFile && revealed === null && (
            <GlassButton variant="small" onClick={reveal} disabled={busy}>
              <Icon name="eye" size={14} /> Reveal
            </GlassButton>
          )}
          {revealed !== null && (
            <GlassButton variant="small" onClick={() => setRevealed(null)}>
              <Icon name="eyeOff" size={14} /> Hide
            </GlassButton>
          )}
          <GlassButton variant="small" onClick={() => setSecretEditing(true)}>
            <Icon name="edit" size={14} /> Change
          </GlassButton>
        </div>
      );
  } else {
    control = (
      <GlassTextField
        className={`glass-field ${styles.textField} ${field.type === 'number' ? styles.number : ''} ${styles.mono}`}
        inputMode={field.type === 'number' ? 'numeric' : undefined}
        spellCheck={false}
        value={value}
        placeholder={field.example ? `e.g. ${field.example}` : '(not set)'}
        onChange={(e) => set(e.target.value)}
        aria-label={field.key}
      />
    );
  }

  return (
    <div className={`${styles.field} ${dirty ? styles.fieldDirty : ''}`}>
      <div className={styles.fieldHead}>
        <code className={styles.key}>{field.key}</code>
        {!field.inFile && !dirty && <span className={styles.badge}>not set · default</span>}
        {field.isNew && <span className={`${styles.badge} ${styles.badgeNew}`}>new</span>}
        {field.type === 'secret' && <span className={`${styles.badge} ${styles.badgeSecret}`}>secret</span>}
        {/* From the .env.example's decorators (Behemoth env syntax). */}
        {['port', 'url', 'email', 'number'].includes(field.valueType) && <span className={styles.badge}>{field.valueType}</span>}
        {field.required && <span className={styles.badge}>required</span>}
        {field.docs && (
          <a className={styles.badge} href={field.docs} target="_blank" rel="noopener noreferrer">
            docs ↗
          </a>
        )}
        {dirty && (
          <GlassButton
            variant="small"
            className={styles.undo}
            onClick={() => {
              onEdit(undefined);
              setSecretEditing(false);
            }}
            title="Undo this change"
          >
            <Icon name="undo" size={13} /> Undo
          </GlassButton>
        )}
      </div>
      {field.description && <p className={styles.desc}>{field.description}</p>}
      {field.note && <p className={styles.note}>{field.note}</p>}
      <div className={styles.control}>
        {control}
        {field.section === 'Not in .env.example' && !removing && (
          <GlassButton variant="small" onClick={() => onEdit(null)} title="Comment this line out of the .env">
            <Icon name="trash" size={14} /> Remove
          </GlassButton>
        )}
      </div>
      {dirty && field.danger && (
        <p className={styles.danger}>
          <Icon name="warning" size={14} /> {field.danger}
        </p>
      )}
      {/* Read by deploy.sh too (Nginx / firewall / sudo rules): a restart alone isn't enough. */}
      {dirty && field.redeploy && (
        <p className={styles.danger}>
          <Icon name="warning" size={14} /> Also used by deploy.sh — run a deploy (Deploy center) after applying for this to take full effect.
        </p>
      )}
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}
