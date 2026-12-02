/**
 * =============================================================================
 * apps/sites/Firewall.jsx — How the SOC's blocks reach one site
 * =============================================================================
 * The SOC blocks an address once; each site picks how ITS firewall enforces
 * it (PUT /api/sites/:id/firewall — server: soc/firewalls.js):
 *   none        nothing (the app package's block list still works)
 *   behemoth    the site's own server firewall: UFW here, or nftables / UFW
 *               through the Behemoth agent on another server
 *   feed        your firewall pulls Behemoth's block list (Palo Alto EDL,
 *               FortiGate threat feed, pfSense / OPNsense URL table…)
 *   cloudflare  a Cloudflare IP list + one WAF rule
 * Saving needs an admin + sign-in 2FA (lib/api.js asks by itself).
 * =============================================================================
 */

import { useState } from 'react';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import s from '../soc/soc.module.css';
import st from './Sites.module.css';

const MODES = [
  ['behemoth', "The site's own server firewall", (site) => (site.location === 'agent' ? `nftables (or UFW) on ${site.agent?.name || 'its server'}, through the Behemoth agent.` : 'UFW on this server.') + ' Blocks are added and removed automatically.'],
  ['feed', 'My firewall pulls the block list', () => 'For firewalls that read an “external dynamic list” / threat feed / URL table: Palo Alto, FortiGate, pfSense, OPNsense, Check Point… Behemoth pushes nothing; the firewall fetches the list every few minutes.'],
  ['cloudflare', 'Cloudflare (WAF IP list)', () => 'For sites behind Cloudflare — the server only sees Cloudflare, so attackers are stopped there. Behemoth keeps an IP list in your Cloudflare account in step; one WAF rule blocks it.'],
  ['none', 'None', () => "SOC blocks don't reach this site's firewall (a Node app using @behemoth/agent-node still refuses blocked addresses)."],
];

export default function FirewallDialog({ site, onClose, onSaved }) {
  const cur = site.firewall || { mode: 'none' };
  const [mode, setMode] = useState(cur.mode || 'none');
  const [cf, setCf] = useState({ accountId: cur.cloudflare?.accountId || '', listId: cur.cloudflare?.listId || '', token: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(null);
  const origin = window.location.origin;

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api.put(`/sites/${site.id}/firewall`, { mode, ...(mode === 'cloudflare' ? { cloudflare: cf } : {}) });
      setDone(r);
      onSaved();
    } catch (err) {
      if (!err.cancelled) setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <form className={`${s.dialog} ${st.agentsDialog}`} onSubmit={save} role="dialog" aria-modal="true" aria-labelledby="fw-title">
        <h3 id="fw-title">Firewall — {site.name}</h3>
        <p className={st.hint} style={{ margin: 0 }}>
          When the SOC blocks an attacker (by hand or a rule), it&apos;s blocked everywhere at once. Choose how this site&apos;s firewall gets it:
        </p>
        {done ? (
          <>
            <p style={{ margin: 0 }}>
              Saved — {MODES.find((m) => m[0] === done.firewall.mode)?.[1]}.{done.firewall.cloudflare ? ` Cloudflare list: ${done.firewall.cloudflare.listName}.` : ''}
            </p>
            {done.notes?.map((n) => (
              <p key={n} className={s.warnBox}>
                {n}
              </p>
            ))}
            <div className={s.row}>
              <span className={s.spacer} />
              <GlassButton variant="primary" onClick={onClose}>
                Done
              </GlassButton>
            </div>
          </>
        ) : (
          <>
            <div className={st.modeList} role="radiogroup" aria-label="Firewall">
              {MODES.map(([id, label, text]) => (
                <label key={id} className={`${st.modeOption} ${mode === id ? st.modeOn : ''}`}>
                  <input type="radio" name="fwmode" value={id} checked={mode === id} onChange={() => setMode(id)} />
                  <span>
                    <strong>{label}</strong>
                    <span className={st.meta}>{text(site)}</span>
                  </span>
                </label>
              ))}
            </div>

            {mode === 'feed' && (
              <div className={st.agentAdd}>
                <p style={{ margin: 0 }}>Give your firewall one of these (the token comes from this site&apos;s App package button — {site.feed ? 'one exists' : 'make one first'}):</p>
                <ul className={st.hint} style={{ margin: 0, paddingLeft: 18 }}>
                  <li>
                    Palo Alto EDL / FortiGate threat feed: <code>{origin}/feed/blocklist.txt</code> with basic auth — any user name, the token as password
                  </li>
                  <li>
                    pfSense / OPNsense URL table (no headers): <code>{origin}/feed/&lt;token&gt;/blocklist.txt</code>
                  </li>
                  <li>
                    Anything else: <code>Authorization: Bearer &lt;token&gt;</code>
                  </li>
                </ul>
                <p className={st.hint} style={{ margin: 0 }}>Plain text, one IP / range per line — everything the SOC blocks right now (app and network level).</p>
              </div>
            )}

            {mode === 'cloudflare' && (
              <div className={st.agentAdd}>
                <label className={s.label}>
                  Cloudflare account ID
                  <input className={`${s.input} ${s.mono}`} value={cf.accountId} onChange={(e) => setCf({ ...cf, accountId: e.target.value.trim() })} placeholder="32 characters — Account home → ⋯ → Copy account ID" />
                </label>
                <label className={s.label}>
                  IP list ID (empty = Behemoth finds or makes “behemoth_blocklist”)
                  <input className={`${s.input} ${s.mono}`} value={cf.listId} onChange={(e) => setCf({ ...cf, listId: e.target.value.trim() })} placeholder="optional" />
                </label>
                <label className={s.label}>
                  API token — permission “Account Filter Lists: Edit” only{cur.cloudflare?.tokenSet ? ' (empty = keep the saved one)' : ''}
                  <input className={`${s.input} ${s.mono}`} type="password" autoComplete="off" value={cf.token} onChange={(e) => setCf({ ...cf, token: e.target.value.trim() })} />
                </label>
                <p className={st.hint} style={{ margin: 0 }}>The token is checked against Cloudflare now and stored encrypted.</p>
              </div>
            )}

            {error && <p className={s.warnBox}>{error}</p>}
            <div className={s.row}>
              <span className={s.spacer} />
              <GlassButton variant="ghost" onClick={onClose} disabled={busy}>
                Cancel
              </GlassButton>
              <GlassButton variant="primary" type="submit" disabled={busy}>
                {busy ? 'Checking…' : 'Save'}
              </GlassButton>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
