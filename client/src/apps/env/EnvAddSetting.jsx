/**
 * =============================================================================
 * apps/env/EnvAddSetting.jsx — "Add setting": a brand-new .env variable
 * =============================================================================
 * For settings that aren't in the .env yet (e.g. a new API key a new
 * feature reads). The name is checked as you type:
 *   - A–Z, 0–9 and _ only, starting with a letter (typed lower-case and
 *     spaces are turned into upper-case and _ for you)
 *   - not already in the .env / .env.example — then "Go to it" jumps there
 * Adding does NOT write anything yet: the new setting joins the pending
 * changes (a "New settings" section) and goes through Review → Apply like
 * every other change (backup, restart, health check, roll-back).
 *
 * Props:
 *   exists(name) → true when the name is already a setting
 *   onAdd({ key, value }), onGoTo(key), onClose()
 * =============================================================================
 */

import { useState } from 'react';
import { GlassTextField } from 'glassparency';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import { isSecretName } from './envTypes.js';
import styles from './EnvManager.module.css';

const NAME_RE = /^[A-Z][A-Z0-9_]{0,99}$/;

export default function EnvAddSetting({ exists, onAdd, onGoTo, onClose }) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [showValue, setShowValue] = useState(false);

  const key = name.trim();
  const already = key && exists(key);
  const badName = key && !NAME_RE.test(key);
  const badValue = /[\r\n]/.test(value) || (value.includes('"') && value.includes("'"));
  const secret = key && isSecretName(key);
  const canAdd = key && !already && !badName && !badValue;

  const submit = (e) => {
    e.preventDefault();
    if (canAdd) onAdd({ key, value });
  };

  return (
    <div className={styles.overlay}>
      <form className={styles.panel} role="dialog" aria-modal="true" aria-labelledby="env-add-title" onSubmit={submit}>
        <h3 id="env-add-title" className={styles.panelTitle}>
          <Icon name="plus" size={18} /> Add a setting
        </h3>
        <p className={styles.panelText}>A new variable for this .env. It's saved only when you Review and Apply your changes.</p>

        <div className="field">
          <label htmlFor="env-add-name">Name</label>
          <GlassTextField
            id="env-add-name"
            className={`glass-field ${styles.mono}`}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            placeholder="e.g. NEW_SERVICE_API_KEY"
            value={name}
            // Type it any way: "new service key" → NEW_SERVICE_KEY
            onChange={(e) => setName(e.target.value.toUpperCase().replace(/[\s-]+/g, '_'))}
          />
          {badName && <p className="error-text">Use only A–Z, 0–9 and _ , starting with a letter.</p>}
          {already && (
            <p className={styles.danger}>
              <Icon name="warning" size={14} /> {key} already exists.
              <GlassButton variant="small" className={styles.inlineBtn} onClick={() => onGoTo(key)}>
                Go to it
              </GlassButton>
            </p>
          )}
          {secret && !already && !badName && <p className={styles.note}>Its name looks like a secret, so its value will be hidden like the other secrets.</p>}
        </div>

        <div className="field">
          <label htmlFor="env-add-value">Value</label>
          <div className={styles.secretEdit}>
            <GlassTextField
              id="env-add-value"
              className={`glass-field ${styles.textField} ${styles.mono}`}
              type={secret && !showValue ? 'password' : 'text'}
              spellCheck={false}
              autoComplete="new-password"
              placeholder="(can be empty)"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            {secret && (
              <GlassButton variant="icon" onClick={() => setShowValue((s) => !s)} aria-label={showValue ? 'Hide the value' : 'Show the value'} title={showValue ? 'Hide' : 'Show'}>
                <Icon name={showValue ? 'eyeOff' : 'eye'} />
              </GlassButton>
            )}
          </div>
          {badValue && <p className="error-text">No line breaks, and not both ' and " in one value.</p>}
        </div>

        <p className={styles.note}>An app only uses a setting its code reads — adding a name it doesn't know does nothing (harmless).</p>

        <div className={styles.panelActions}>
          <GlassButton variant="ghost" onClick={onClose}>
            Cancel
          </GlassButton>
          <GlassButton type="submit" disabled={!canAdd}>
            Add to changes
          </GlassButton>
        </div>
      </form>
    </div>
  );
}
