/**
 * =============================================================================
 * apps/soc/Honeypot.jsx — SOC → Honeypot (GET /api/soc/honeypot)
 * =============================================================================
 * Attacker intel from the deception layer in your apps (app.http.honeypot_*
 * events — the Behemoth agent package serves the decoys).
 * When a scanner fetches a decoy (/.env, /.git/config, /wp-login.php …) it gets
 * believable but 100% FABRICATED content, and the hit lands here so we can see:
 *
 *   - big numbers: decoy hits (window + last 24 h), unique attacker addresses,
 *     and canary triggers (a planted fake credential actually used against us)
 *   - hits per hour over the window
 *   - top attacking addresses: how many decoys, which ones, last seen, with a
 *     Block button (open the IP for country / ASN / AbuseIPDB reputation);
 *     open an address for its hits, and open a hit for EVERYTHING about it:
 *     the full canary token and the exact file we served that attacker
 *   - which decoys they go for most
 *   - canary triggers — the bait being tried back against us
 *
 * Everything the honeypot serves is fake, so this is pure watching: it never
 * auto-blocks and never opens an incident (the rules are alert-only).
 * Refreshes every 30 seconds.
 * =============================================================================
 */

import { useState, useEffect, Fragment } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import LineChart from '../../components/chart/LineChart.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import { useSoc, IpLink, BlockDialog, ago, when, whenSec } from './common.jsx';
import { useSites } from '../../lib/sites.js';
import styles from './Security.module.css';
import s from './soc.module.css';

// Friendly names for the decoy ids @behemoth/agent-node's honeypot() logs
// (packages/agent-node/lib/honeypot.js).
const DECOY_NAMES = {
  'env-file': '.env secrets file',
  'git-config': '.git/config (repo creds)',
  'aws-credentials': '.aws/credentials',
  'config-json': 'config.json',
  'backup-sql': 'database backup (.sql)',
  wordpress: 'WordPress login',
  xmlrpc: 'WordPress xmlrpc.php',
  phpinfo: 'phpinfo()',
  phpmyadmin: 'phpMyAdmin',
};
const decoyName = (d) => DECOY_NAMES[d] || d || 'decoy';

// Plain-words description of what each decoy actually hands back — all fake.
const DECOY_SERVES = {
  'env-file': 'A fake .env: bogus database password, Redis URL, Stripe and AWS keys — every value carries the canary.',
  'git-config': 'A fake .git/config with a bogus remote URL and an embedded deploy token.',
  'aws-credentials': 'A fake ~/.aws/credentials with dead keys.',
  'config-json': 'A fake config.json: database block, API key, SMTP password.',
  'backup-sql': 'A fake SQL dump with admin users and API tokens.',
  wordpress: 'A fake WordPress login page (inert form).',
  xmlrpc: 'A fake WordPress XML-RPC answer.',
  phpinfo: 'A fake phpinfo() page leaking a bogus DB password.',
  phpmyadmin: 'A fake phpMyAdmin login page (inert).',
};
const fmtBytes = (n) => (n == null ? '—' : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);

/**
 * The individual decoy hits from one address — lazy-loaded when a row is
 * expanded. Shows protocol, method, exact route, what data we served (decoy
 * type + size) and the unique canary token planted in each response.
 */
function HitDetail({ ip }) {
  const [state, setState] = useState({ loading: true });
  const [openHit, setOpenHit] = useState(null); // which hit shows everything
  const siteName = Object.fromEntries((useSites().sites || []).map((x) => [x.id, x.name]));
  useEffect(() => {
    let alive = true;
    api
      .get(`/soc/events?type=app.http.honeypot_hit&ip=${encodeURIComponent(ip)}&limit=50`)
      .then((r) => alive && setState({ loading: false, events: r.events || [] }))
      .catch((e) => alive && setState({ loading: false, error: e.message }));
    return () => {
      alive = false;
    };
  }, [ip]);

  if (state.loading) return <p className={s.empty}>Loading hits…</p>;
  if (state.error) return <p className="error-text">{state.error}</p>;
  if (!state.events.length) return <p className={s.empty}>No individual hits kept for this address (they may be older than what the SOC stores).</p>;

  return (
    <div className={s.scrollX}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th />
            <th>When</th>
            <th>Protocol</th>
            <th>Method</th>
            <th>Route</th>
            <th>Data served</th>
            <th className={styles.num}>Size</th>
          </tr>
        </thead>
        <tbody>
          {state.events.map((e) => {
            const d = e.fields?.details || {};
            const open = openHit === e._id;
            return (
              <Fragment key={e._id}>
                <tr className={s.clickRow} onClick={() => setOpenHit(open ? null : e._id)}>
                  <td>
                    <button type="button" className={s.caret} aria-expanded={open} aria-label={open ? 'Hide everything about this hit' : 'Show everything about this hit'}>
                      <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
                    </button>
                  </td>
                  <td className={styles.muted} title={when(e.t)}>{whenSec(e.t)}</td>
                  <td className={styles.mono}>{(d.proto || 'http').toUpperCase()}</td>
                  <td className={styles.mono}>{e.fields?.method || 'GET'}</td>
                  <td className={styles.mono}>{e.fields?.url || d.path || '—'}</td>
                  <td className={styles.muted}>{decoyName(d.decoy)}</td>
                  <td className={styles.num}>{fmtBytes(d.bytes)}</td>
                </tr>
                {open && (
                  <tr className={s.detailRow}>
                    <td colSpan={7}>
                      <dl className={s.detailList}>
                        <dt>Decoy</dt>
                        <dd>
                          {decoyName(d.decoy)} — {DECOY_SERVES[d.decoy] || 'fabricated content'}
                        </dd>
                        <dt>Requested</dt>
                        <dd className={styles.mono}>
                          {(d.proto || 'http').toUpperCase()} {e.fields?.method || 'GET'} {e.fields?.url || d.path || '—'}
                          {d.host ? ` (host ${d.host})` : ''}
                        </dd>
                        <dt>From</dt>
                        <dd className={styles.mono}>{e.srcip || '—'}</dd>
                        <dt>User agent</dt>
                        <dd className={styles.muted}>{e.fields?.user_agent || '—'}</dd>
                        <dt>Canary token</dt>
                        <dd className={`${styles.mono} ${s.wrapAll}`}>{d.canary || '—'}</dd>
                        <dt>Site / server</dt>
                        <dd className={styles.muted}>{[siteName[e.fields?.siteId] || (e.fields?.siteId ? 'a removed site' : null), e.fields?.host, e.fields?.logSource].filter(Boolean).join(' · ') || 'not tagged'}</dd>
                      </dl>
                      <p className={s.servedLabel}>
                        Exact content we served this attacker ({d.contentType || 'text'}, {fmtBytes(d.bytes)}) — all fake:
                      </p>
                      <pre className={s.served}>{d.served || '(the served content was not recorded for this hit)'}</pre>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Stat({ tone, icon, title, value, detail }) {
  return (
    <div className={`${styles.card} ${styles[`tone_${tone}`]}`}>
      <span className={styles.cardIcon}>
        <Icon name={icon} size={18} />
      </span>
      <span className={styles.cardTitle}>{title}</span>
      <strong className={styles.cardValue}>{value}</strong>
      {detail && <span className={styles.cardDetail}>{detail}</span>}
    </div>
  );
}

export default function Honeypot() {
  const soc = useSoc();
  const [days, setDays] = useState(7);
  const { data, error, refresh } = usePoll(`/soc/honeypot?days=${days}`, 30_000);
  const [blockIp, setBlockIp] = useState(null);
  const [openIp, setOpenIp] = useState(null); // which attacker row is expanded
  const [openCanary, setOpenCanary] = useState(null); // which canary row is expanded

  if (error && !data) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;

  const t = data.totals;
  const points = data.perHour; // [{ t: ms, hits }] — dense + numeric (server)
  const anyHits = points.some((p) => p.hits);

  return (
    <>
      <div className={s.stats}>
        <Stat tone={t.hits ? 'warn' : 'ok'} icon="eye" title={`Decoy hits (${days} days)`} value={t.hits.toLocaleString()} detail={`${t.hits24h.toLocaleString()} in the last 24 h`} />
        <Stat tone="off" icon="globe" title="Unique attackers" value={t.uniqueIps.toLocaleString()} detail="distinct outside addresses" />
        <Stat tone={t.canaries ? 'bad' : 'ok'} icon="key" title="Canary triggers" value={t.canaries.toLocaleString()} detail={t.canaries ? 'a fake credential was used!' : 'no bait taken'} />
        <Stat tone="off" icon="shield" title="Response" value="Alert only" detail="no auto-block · no incident" />
      </div>

      {t.canaries > 0 && (
        <p className={styles.banner}>
          <Icon name="warning" size={14} /> A planted fake credential was replayed against us — an attacker read a decoy and tried the bait. It is worthless, but it means hands-on targeting. See the canary list below.
        </p>
      )}

      <section className={s.panel}>
        <div className={s.row}>
          <h3 className={s.panelTitle}>
            Decoy hits per {data.bucketHours > 1 ? `${data.bucketHours} hours` : 'hour'} ({days} days)
          </h3>
          <span className={s.spacer} />
          <div className={s.segmented} role="group" aria-label="Window">
            {[7, 30].map((d) => (
              <button key={d} type="button" className={d === days ? s.segOn : s.seg} onClick={() => setDays(d)}>
                {d}d
              </button>
            ))}
          </div>
          <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
            <Icon name="refresh" />
          </GlassButton>
        </div>
        {anyHits ? <LineChart points={points} series={[{ key: 'hits', label: 'Decoy hits' }]} withDates /> : <p className={s.empty}>No decoy hits in this window. Either it is quiet, or no app is serving the decoys yet (the Behemoth agent package does that).</p>}
      </section>

      <section className={s.panel}>
        <h3 className={s.panelTitle}>Top attacking addresses ({days} days)</h3>
        {data.topIps.length === 0 ? (
          <p className={s.empty}>Nothing has taken the bait in this window.</p>
        ) : (
          <div className={s.scrollX}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th />
                  <th>Address</th>
                  <th className={styles.num}>Hits</th>
                  <th>Decoys tried</th>
                  <th>User agent</th>
                  <th>Last</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.topIps.map((x) => {
                  const open = openIp === x.ip;
                  return (
                    <Fragment key={x.ip}>
                      <tr className={s.clickRow} onClick={() => setOpenIp(open ? null : x.ip)}>
                        <td>
                          <button type="button" className={s.caret} aria-expanded={open} aria-label={open ? 'Hide hits' : 'Show hits'}>
                            <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
                          </button>
                        </td>
                        <td onClick={(ev) => ev.stopPropagation()}>
                          <IpLink ip={x.ip} />
                          {x.canaries > 0 && <span className={`${s.pill} ${s.pillBad}`} title="Replayed a planted credential">canary</span>}
                        </td>
                        <td className={styles.num}>{x.hits.toLocaleString()}</td>
                        <td className={styles.muted}>{x.decoys.map(decoyName).join(', ') || '—'}</td>
                        <td className={styles.muted} title={x.agent}>{x.agent ? x.agent.slice(0, 40) : '—'}</td>
                        <td className={styles.muted}>{ago(x.last)}</td>
                        <td onClick={(ev) => ev.stopPropagation()}>
                          {x.blocked ? (
                            <span className={`${s.pill} ${s.pillBad}`}>blocked</span>
                          ) : x.trusted ? (
                            <span className={`${s.pill} ${s.pillOk}`}>trusted</span>
                          ) : x.cloudflare ? (
                            <span className={s.pill}>Cloudflare</span>
                          ) : soc.canWrite ? (
                            <GlassButton variant="small" onClick={() => setBlockIp(x.ip)}>
                              <Icon name="ban" /> Block
                            </GlassButton>
                          ) : null}
                        </td>
                      </tr>
                      {open && (
                        <tr className={s.detailRow}>
                          <td colSpan={7}>
                            <HitDetail ip={x.ip} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className={s.empty} style={{ marginTop: 8 }}>Click a row to see each hit, then a hit to see everything about it — the full canary token and the exact file we served. Click the address itself for its country, network (ASN) and AbuseIPDB reputation.</p>
      </section>

      <section className={s.panel}>
        <h3 className={s.panelTitle}>Canary triggers ({days} days)</h3>
        {data.canaries.length === 0 ? (
          <p className={s.empty}>None — no planted credential has been used against us. Good.</p>
        ) : (
          <div className={s.scrollX}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th />
                  <th>When</th>
                  <th>Address</th>
                  <th>Leaked from</th>
                </tr>
              </thead>
              <tbody>
                {data.canaries.map((c) => {
                  const open = openCanary === c.id;
                  return (
                    <Fragment key={c.id}>
                      <tr className={s.clickRow} onClick={() => setOpenCanary(open ? null : c.id)}>
                        <td>
                          <button type="button" className={s.caret} aria-expanded={open} aria-label={open ? 'Hide detail' : 'Show detail'}>
                            <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
                          </button>
                        </td>
                        <td className={styles.muted} title={when(c.t)}>{ago(c.t)}</td>
                        <td onClick={(ev) => ev.stopPropagation()}>{c.srcip ? <IpLink ip={c.srcip} /> : '—'}</td>
                        <td className={styles.muted}>{c.fromDecoy ? `${decoyName(c.fromDecoy)}${c.firstServedToIp ? ` — served to ${c.firstServedToIp}` : ''}` : '—'}</td>
                      </tr>
                      {open && (
                        <tr className={s.detailRow}>
                          <td colSpan={4}>
                            <dl className={s.detailList}>
                              <dt>When</dt>
                              <dd>{whenSec(c.t)}</dd>
                              <dt>Where they sent it</dt>
                              <dd className={styles.mono}>{(c.proto ? `${c.proto.toUpperCase()} ` : '') + (c.method || 'GET')} {c.url || '—'}{c.host ? ` (host ${c.host})` : ''}</dd>
                              <dt>Bait (decoy)</dt>
                              <dd>{c.fromDecoy ? `${decoyName(c.fromDecoy)}${c.fromPath ? ` (${c.fromPath})` : ''} — ${DECOY_SERVES[c.fromDecoy] || ''}` : 'unknown (the app restarted or served 5,000 decoys since)'}</dd>
                              <dt>Canary token</dt>
                              <dd className={`${styles.mono} ${s.wrapAll}`}>{c.canary || '—'}</dd>
                              <dt>First handed out</dt>
                              <dd>{c.firstServedAt ? `${whenSec(c.firstServedAt)}${c.firstServedToIp ? ` to ${c.firstServedToIp}` : ''}` : '—'}</dd>
                              <dt>User agent</dt>
                              <dd className={styles.muted}>{c.userAgent || '—'}</dd>
                            </dl>
                            {c.origin ? (
                              <>
                                <p className={s.servedLabel}>
                                  The file that leaked it — served to {c.origin.srcip} {whenSec(c.origin.t)} ({c.origin.contentType || 'text'}, {fmtBytes(c.origin.bytes)}) — all fake:
                                </p>
                                <pre className={s.served}>{c.origin.served || '(the served content was not recorded for that hit)'}</pre>
                              </>
                            ) : (
                              <p className={s.servedLabel}>The hit that handed this token out is no longer in the SOC (older than its event retention).</p>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className={s.panel}>
        <h3 className={s.panelTitle}>Most-probed decoys ({days} days)</h3>
        {data.topDecoys.length === 0 ? (
          <p className={s.empty}>No decoys fetched yet.</p>
        ) : (
          <table className={styles.table}>
            <tbody>
              {data.topDecoys.map((d) => (
                <tr key={d.decoy}>
                  <td>{decoyName(d.decoy)}</td>
                  <td className={`${styles.num} ${styles.muted}`}>
                    {d.hits.toLocaleString()} hit{d.hits === 1 ? '' : 's'} · {d.ips} IP{d.ips === 1 ? '' : 's'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {blockIp && <BlockDialog ip={blockIp} onDone={() => (setBlockIp(null), refresh())} onCancel={() => setBlockIp(null)} />}
    </>
  );
}
