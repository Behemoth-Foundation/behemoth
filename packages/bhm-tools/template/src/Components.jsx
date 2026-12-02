/**
 * Every component of Behemoth's UI kit (/bhm/ui.css) — copy what you need.
 * Light / dark follows Behemoth when bhm.json asks for the "theme" permission.
 */
import { useState } from 'react';

export default function Components() {
  const [dialog, setDialog] = useState(false);
  const [tab, setTab] = useState('a');
  return (
    <div className="bhm-stack">
      <div className="bhm-card bhm-stack">
        <h3>Buttons</h3>
        <div className="bhm-row">
          <button type="button" className="bhm-btn">Default</button>
          <button type="button" className="bhm-btn primary">Primary</button>
          <button type="button" className="bhm-btn danger">Danger</button>
          <button type="button" className="bhm-btn small">Small</button>
          <button type="button" className="bhm-btn" disabled>Disabled</button>
        </div>
      </div>
      <div className="bhm-card bhm-stack">
        <h3>Fields</h3>
        <div className="bhm-row">
          <label className="bhm-field">
            Name
            <input placeholder="Type here" />
          </label>
          <label className="bhm-field">
            Choice
            <select>
              <option>One</option>
              <option>Two</option>
            </select>
          </label>
        </div>
        <label className="bhm-field">
          Notes
          <textarea rows={2} />
        </label>
      </div>
      <div className="bhm-card bhm-stack">
        <h3>Pills, tabs, notices</h3>
        <div className="bhm-row">
          <span className="bhm-pill">default</span>
          <span className="bhm-pill ok">ok</span>
          <span className="bhm-pill warn">warn</span>
          <span className="bhm-pill bad">bad</span>
          <div className="bhm-tabs" role="tablist">
            {['a', 'b', 'c'].map((t) => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
                Tab {t.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <p className="bhm-notice">A notice.</p>
        <p className="bhm-notice warn">A warning.</p>
        <p className="bhm-notice bad">An error.</p>
        <p className="bhm-muted">Muted text · <span className="bhm-mono">monospace</span></p>
      </div>
      <div className="bhm-card bhm-stack">
        <h3>Table + dialog</h3>
        <table className="bhm-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>web-1</td>
              <td>
                <span className="bhm-pill ok">up</span>
              </td>
            </tr>
            <tr>
              <td>web-2</td>
              <td>
                <span className="bhm-pill bad">down</span>
              </td>
            </tr>
          </tbody>
        </table>
        <div>
          <button type="button" className="bhm-btn" onClick={() => setDialog(true)}>
            Open a dialog
          </button>
        </div>
      </div>
      {dialog && (
        <div className="bhm-dialog-wrap" onClick={() => setDialog(false)} role="presentation">
          <div className="bhm-dialog bhm-stack" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h3>A dialog</h3>
            <p className="bhm-muted">Behemoth&apos;s look, inside your app.</p>
            <div className="bhm-row">
              <span className="bhm-spacer" />
              <button type="button" className="bhm-btn primary" onClick={() => setDialog(false)}>
                OK
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
