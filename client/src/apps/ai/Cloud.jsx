/**
 * =============================================================================
 * apps/ai/Cloud.jsx — Cloud model keys (admins) — Phase 20, slice 2
 * =============================================================================
 * An Anthropic and / or OpenAI API key, so AI Chat can also talk to cloud
 * models. Checked against the provider before it's kept; stored SEALED in
 * Behemoth and never shown again (only who set it, when). Removing a key
 * stops cloud conversations at once; their saved history stays.
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import s from '../soc/soc.module.css';
import a from './AI.module.css';

export default function Cloud({ isAdmin }) {
  const { data, refresh } = usePoll('/ai/providers', 60_000);
  const [keys, setKeys] = useState({});
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const run = async (id, fn) => {
    setBusy(id);
    setErr('');
    try {
      await fn();
      setKeys((k) => ({ ...k, [id]: '' }));
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };
  return (
    <div className={a.col}>
      <p className={a.meta}>With a key, AI Chat can also use cloud models. A conversation with one is sent to that company — it leaves your servers (the chat says so).</p>
      {err && <p className={s.warnBox}>{err}</p>}
      {(data?.providers || []).map((p) => (
        <section key={p.id} className={a.card}>
          <div className={s.row}>
            <strong>{p.label}</strong>
            <span className={`${s.pill} ${p.set ? s.pillOk : ''}`}>{p.set ? 'key set' : 'no key'}</span>
            {p.set && (
              <span className={a.meta}>
                by {p.setBy}, {new Date(p.setAt).toLocaleString()}
              </span>
            )}
          </div>
          {isAdmin && (
            <form className={s.row} onSubmit={(e) => (e.preventDefault(), keys[p.id] && run(p.id, () => api.put(`/ai/providers/${p.id}`, { key: keys[p.id] })))}>
              <input className={`${s.input} ${s.mono}`} style={{ maxWidth: 380 }} type="password" autoComplete="off" value={keys[p.id] || ''} onChange={(e) => setKeys({ ...keys, [p.id]: e.target.value })} placeholder={p.id === 'anthropic' ? 'sk-ant-…' : 'sk-…'} aria-label={`${p.label} API key`} />
              <GlassButton variant="small" type="submit" disabled={Boolean(busy) || !keys[p.id]}>
                {busy === p.id ? 'Checking…' : p.set ? 'Replace key' : 'Save key'}
              </GlassButton>
              {p.set && (
                <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => run(p.id, () => api.del(`/ai/providers/${p.id}`))}>
                  Remove
                </GlassButton>
              )}
            </form>
          )}
        </section>
      ))}
    </div>
  );
}
