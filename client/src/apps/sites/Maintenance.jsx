/**
 * =============================================================================
 * apps/sites/Maintenance.jsx — A site's maintenance webhook (the Sites app)
 * =============================================================================
 * Where Behemoth tells this site about maintenance windows: an address in
 * the site's own app + a shared secret. Every notice is signed the Standard
 * Webhooks way, so the app can be sure it came from Behemoth
 * (@behemoth/agent-node's maintenanceWebhook() checks it for you).
 *   1. Address   e.g. https://shop.example.com/hooks/behemoth → Save
 *                (the first save makes the secret — shown ONCE: put it in
 *                the app's .env as BEHEMOTH_WEBHOOK_SECRET)
 *   2. Test      Behemoth sends a signed "maintenance.test"; a 2xx answer
 *                = connected. Only connected sites can be picked for a
 *                window in the Changes app.
 * A new address or a new secret needs a new Test. Save / Remove ask for
 * sign-in 2FA (lib/api.js does that by itself).
 * Server: PUT / POST …/test / DELETE /api/sites/:id/maintenance
 *         (routes/sites.js → maintenance/webhooks.js)
 * =============================================================================
 */

import { useState } from 'react';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import { ago } from '../soc/common.jsx';
import { CopyBox } from './Agents.jsx';
import s from '../soc/soc.module.css';
import st from './Sites.module.css';

export default function MaintenanceDialog({ site, onClose, onChanged }) {
  const cur = site.maintenance;
  const [url, setUrl] = useState(cur?.url || (site.domain ? `https://${site.domain}/hooks/behemoth` : ''));
  const [hook, setHook] = useState(cur);
  const [secret, setSecret] = useState(''); // only right after it was made
  const [notes, setNotes] = useState([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [test, setTest] = useState(null);

  const run = async (what, fn) => {
    setBusy(what);
    setError('');
    try {
      await fn();
      onChanged();
    } catch (e) {
      if (!e.cancelled) setError(e.message);
    } finally {
      setBusy('');
    }
  };

  const save = (newSecret) =>
    run(newSecret ? 'secret' : 'save', async () => {
      const r = await api.put(`/sites/${site.id}/maintenance`, { url: url.trim(), newSecret });
      setHook(r.maintenance);
      setSecret(r.secret || '');
      setNotes(r.notes || []);
      setTest(null);
    });

  const sendTest = () =>
    run('test', async () => {
      const r = await api.post(`/sites/${site.id}/maintenance/test`);
      setHook(r.maintenance);
      setTest(r);
    });

  const remove = () =>
    run('remove', async () => {
      await api.del(`/sites/${site.id}/maintenance`);
      setHook(null);
      setSecret('');
      setNotes([]);
      setTest(null);
    });

  const dirty = url.trim() !== (hook?.url || '');

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className={`${s.dialog} ${st.agentsDialog}`} role="dialog" aria-modal="true" aria-labelledby="mh-title">
        <h3 id="mh-title">Maintenance notices — {site.name}</h3>
        <p className={st.hint} style={{ margin: 0 }}>
          When you schedule maintenance in the Changes app, Behemoth tells this site&apos;s app — planned, started, ended or cancelled, with the notice text — so it can show a banner or a &ldquo;back soon&rdquo; page. Every notice is signed (Standard Webhooks).
        </p>

        <label className={s.label}>
          Webhook address in the site&apos;s app
          <input className={`${s.input} ${s.mono}`} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://shop.example.com/hooks/behemoth" />
        </label>

        {hook && (
          <p style={{ margin: 0 }}>
            {hook.connected ? (
              <span className={`${s.pill} ${s.pillOk}`}>connected</span>
            ) : (
              <span className={`${s.pill} ${s.pillBad}`}>not connected — press Test</span>
            )}{' '}
            <span className={st.meta}>
              {hook.verifiedAt ? `Last good test ${ago(hook.verifiedAt)}.` : ''}
              {hook.lastTest && !hook.lastTest.ok ? ` Last test ${ago(hook.lastTest.at)} failed: ${hook.lastTest.error}.` : ''}
            </span>
          </p>
        )}

        {secret && (
          <>
            <p style={{ margin: 0 }}>
              The signing secret — <strong>shown only now</strong>. Put it in the site&apos;s .env as BEHEMOTH_WEBHOOK_SECRET:
            </p>
            <CopyBox text={secret} />
          </>
        )}
        {notes.map((n) => (
          <p key={n} className={s.warnBox}>
            {n}
          </p>
        ))}
        {test && (test.ok ? <p style={{ margin: 0 }}>
              <span className={`${s.pill} ${s.pillOk}`}>HTTP {test.status}</span> The test got through — the site is connected.
            </p> : <p className={s.warnBox}>Test failed: {test.error}. Is the route mounted, and does the app have the right secret?</p>)}

        <pre className={st.snippet}>{`const { maintenanceWebhook, maintenance } = require('@behemoth/agent-node');
// Before express.json() — it reads the raw body to check the signature.
app.post('/hooks/behemoth', maintenanceWebhook({
  secret: process.env.BEHEMOTH_WEBHOOK_SECRET,
  onEvent: (type, data) => { /* data.notice, data.startsAt, data.endsAt … */ },
}));
// maintenance.active() → true while a window runs`}</pre>

        {error && <p className={s.warnBox}>{error}</p>}
        <div className={s.row}>
          {hook && (
            <GlassButton variant="ghost" onClick={remove} disabled={Boolean(busy)}>
              {busy === 'remove' ? 'Removing…' : 'Remove'}
            </GlassButton>
          )}
          {hook && !secret && (
            <GlassButton variant="ghost" onClick={() => save(true)} disabled={Boolean(busy) || !url.trim()} title="Make a new secret (the old one stops working)">
              {busy === 'secret' ? 'Making…' : 'New secret'}
            </GlassButton>
          )}
          <span className={s.spacer} />
          {(!hook || dirty) && (
            <GlassButton variant="primary" onClick={() => save(false)} disabled={Boolean(busy) || !url.trim()}>
              {busy === 'save' ? 'Saving…' : 'Save'}
            </GlassButton>
          )}
          {hook && !dirty && (
            <GlassButton variant="primary" onClick={sendTest} disabled={Boolean(busy)}>
              {busy === 'test' ? 'Sending…' : 'Test'}
            </GlassButton>
          )}
          <GlassButton variant="ghost" onClick={onClose} disabled={Boolean(busy)}>
            Done
          </GlassButton>
        </div>
      </div>
    </div>
  );
}
