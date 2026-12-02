/**
 * Your custom app. It runs SANDBOXED inside Behemoth: no network, no cookies,
 * no Behemoth API — only `window.bhm` (the bridge, /bhm/sdk.js), and only
 * what bhm.json's "permissions" allow (the admin approves them at install).
 */
import { useEffect, useState } from 'react';
import Components from './Components.jsx';

const bhm = window.bhm;

export default function App() {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('overview');
  const [sites, setSites] = useState([]);
  const [opens, setOpens] = useState(null);

  useEffect(() => {
    if (!bhm) return setError('Not inside Behemoth — install the packed app (bhm pack) to try it.');
    const offRoute = bhm.on('route', (r) => r?.path === '/components' && setTab('components'));
    bhm.ready
      .then(async ({ app }) => {
        setInfo(app);
        if (app.permissions.includes('sites:read')) setSites(await bhm.sites.list());
        if (app.permissions.includes('storage')) {
          const n = ((await bhm.storage.get('opens')) || 0) + 1;
          await bhm.storage.set('opens', n);
          setOpens(n);
        }
      })
      .catch((e) => setError(e.message));
    return offRoute;
  }, []);

  return (
    <div className="bhm-stack">
      <div className="bhm-row">
        <h2>{info?.name || 'My app'}</h2>
        <span className="bhm-spacer" />
        <div className="bhm-tabs" role="tablist">
          {['overview', 'components'].map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
              {t === 'overview' ? 'Overview' : 'Components'}
            </button>
          ))}
        </div>
      </div>
      {error && <p className="bhm-notice bad">{error}</p>}
      {tab === 'overview' ? (
        <>
          <p className="bhm-muted">{info ? `Version ${info.version} · permissions: ${info.permissions.join(', ') || 'none'}` : 'Connecting to Behemoth…'}</p>
          <div className="bhm-card">
            <table className="bhm-table">
              <thead>
                <tr>
                  <th>Site</th>
                  <th>Health</th>
                </tr>
              </thead>
              <tbody>
                {sites.map((s) => (
                  <tr key={s.id}>
                    <td>{s.name}</td>
                    <td>
                      <span className={`bhm-pill ${s.health ? (s.health.ok ? 'ok' : 'bad') : 'warn'}`}>{s.health ? (s.health.ok ? 'healthy' : 'problems') : 'not checked'}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {opens != null && <p className="bhm-muted">Opened {opens} time(s) — kept in this app&apos;s own storage in Behemoth.</p>}
        </>
      ) : (
        <Components />
      )}
    </div>
  );
}
