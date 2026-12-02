/**
 * =============================================================================
 * components/SitePicker.jsx — "Which site?" drop-down, shared by the apps
 * =============================================================================
 *   <SitePicker value={siteId} onChange={setSiteId} />
 *   <SitePicker value={id} onChange={…} self="Behemoth itself" need="logs" />
 *
 *   value / onChange  the chosen site's id ('' = Behemoth itself, when `self`
 *                     is given)
 *   self              label for an extra first option meaning "Behemoth's own"
 *                     (e.g. its own .env or logs); omit for sites only
 *   need              only offer sites with this capability (a key of
 *                     site.capabilities — e.g. 'logs', 'database', 'health')
 * With no matching site it says so (and how to add one).
 * =============================================================================
 */

import { useSites } from '../lib/sites.js';
import GlassSelect from './GlassSelect.jsx';

/** Does the site have this capability ("supported" for the .env one)? */
const has = (site, need) => {
  if (!need) return true;
  const v = site.capabilities?.[need];
  return need === 'env' ? v === 'supported' : Boolean(v) && v !== 'none';
};

export default function SitePicker({ value, onChange, self, need, className, disabled }) {
  const { sites, error } = useSites();
  if (error) return <span className="error-text">{error}</span>;
  if (!sites) return <span>Loading sites…</span>;
  const options = sites.filter((s) => has(s, need));
  if (!options.length && !self) return <span>No sites yet — add one in the Sites app.</span>;
  return (
    <GlassSelect className={className} value={value ?? ''} onChange={(e) => onChange(e.target.value)} aria-label="Site" disabled={disabled}>
      {self && <option value="">{self}</option>}
      {options.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
          {s.domain ? ` — ${s.domain}` : ''}
        </option>
      ))}
    </GlassSelect>
  );
}
