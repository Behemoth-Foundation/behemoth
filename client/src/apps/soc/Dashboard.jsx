/**
 * =============================================================================
 * apps/soc/Dashboard.jsx — SOC → Dashboard (GET /api/soc/overview)
 * =============================================================================
 *   - big numbers: open alerts (by severity), open incidents, active blocks,
 *     alerts in 24 h, MTTA / MTTR (30 days)
 *   - charts (24 h): security events per hour by source; website requests
 *     and errors per hour
 *   - top attacking addresses (24 h) with a Block button
 *   - the rules that fired most (7 days)
 *   - what the collector can read here, and the scheduled checks
 * Refreshes every 30 seconds.
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { duration } from '../../lib/format.js';
import LineChart from '../../components/chart/LineChart.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import { useSoc, Sev, IpLink, BlockDialog, ago, SOURCE_NAMES } from './common.jsx';
import styles from './Security.module.css';
import s from './soc.module.css';

const COLLECTOR_NAMES = { 'console-audit': 'Behemoth audit log', 'nginx-access': 'Website (nginx) access log', ssh: 'SSH sign-ins (journal)', ufw: 'Firewall drops (journal)' };

/** Every source the collector reports: the fixed ones + each app security log (app-security-1, -2… from SOC_APP_SECURITY_LOGS). */
const collectorRows = (collector) => [
  ...Object.keys(collector || {})
    .filter((id) => id.startsWith('app-security-'))
    .sort()
    .map((id) => [id, `App security log ${id.slice('app-security-'.length)}`]),
  ...Object.entries(COLLECTOR_NAMES),
];
const ms = (v) => (v == null ? '—' : duration(v / 1000));

function Stat({ tone, icon, title, value, detail, onOpen }) {
  return (
    <button type="button" className={`${styles.card} ${styles[`tone_${tone}`]}`} onClick={onOpen}>
      <span className={styles.cardIcon}>
        <Icon name={icon} size={18} />
      </span>
      <span className={styles.cardTitle}>{title}</span>
      <strong className={styles.cardValue}>{value}</strong>
      {detail && <span className={styles.cardDetail}>{detail}</span>}
    </button>
  );
}

export default function Dashboard() {
  const soc = useSoc();
  const { data, error, refresh } = usePoll('/soc/overview', 30_000);
  const [blockIp, setBlockIp] = useState(null);

  if (error && !data) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;

  const a = data.alerts.open;
  const urgent = a.critical + a.high;
  const eventSeries = ['nginx', 'ssh', 'app']
    .filter((k) => data.sources.includes(k))
    .map((k) => ({ key: k, label: SOURCE_NAMES[k] }));
  // Fill gaps with 0 so lines don't break in quiet hours.
  const hours = data.hours.map((h) => ({ ...h, nginx: h.nginx || 0, ssh: h.ssh || 0, app: h.app || 0, requests: h.requests || 0, errors4xx: h.errors4xx || 0, errors5xx: h.errors5xx || 0 }));
  const anyRequests = hours.some((h) => h.requests);

  return (
    <>
      <div className={s.stats}>
        <Stat
          tone={a.critical ? 'bad' : a.high ? 'warn' : 'ok'}
          icon="warning"
          title="Open alerts"
          value={String(data.alerts.openTotal)}
          detail={
            ['critical', 'high', 'medium', 'low']
              .filter((k) => a[k])
              .map((k) => `${a[k]} ${k}`)
              .join(' · ') || 'none'
          }
          onOpen={() => soc.go('Alerts')}
        />
        <Stat tone={data.incidents.new ? 'bad' : data.incidents.investigating ? 'warn' : 'ok'} icon="shield" title="Open incidents" value={String(data.incidents.new + data.incidents.investigating)} detail={`${data.incidents.new} new · ${data.incidents.investigating} investigating`} onOpen={() => soc.go('Incidents')} />
        <Stat tone="off" icon="ban" title="Blocked addresses" value={String(data.blocks.app)} detail={`${data.blocks.app} in the app block list · ${data.blocks.soc} SOC block${data.blocks.soc === 1 ? '' : 's'} active`} onOpen={() => soc.go('Blocks')} />
        <Stat tone="off" icon="history" title="Alerts in 24 h" value={String(data.alerts.last24h)} detail={urgent ? `${urgent} still need a look` : 'all looked at'} onOpen={() => soc.go('Alerts')} />
        <Stat tone="off" icon="history" title="Response times (30 days)" value={`${ms(data.mttr)}`} detail={`to resolve · ${ms(data.mtta)} to acknowledge · ${data.resolved30d} resolved`} onOpen={() => soc.go('Incidents')} />
      </div>

      <div className={s.grid2}>
        <section className={s.panel}>
          <h3 className={s.panelTitle}>Security events per hour (24 h)</h3>
          <LineChart points={hours} series={eventSeries.length ? eventSeries : [{ key: 'app', label: SOURCE_NAMES.app }]} emptyText="No events yet" />
        </section>
        <section className={s.panel}>
          <h3 className={s.panelTitle}>Website requests per hour (24 h)</h3>
          {anyRequests ? (
            <LineChart
              points={hours}
              series={[
                { key: 'requests', label: 'All requests' },
                { key: 'errors4xx', label: '4xx (refused / not found)' },
                { key: 'errors5xx', label: '5xx (server errors)' },
              ]}
            />
          ) : (
            <p className={s.empty}>No website requests counted here (the nginx log is on a Linux server).</p>
          )}
        </section>
      </div>

      <section className={s.panel}>
        <div className={s.row}>
          <h3 className={s.panelTitle}>Top attacking addresses (24 h)</h3>
          <span className={s.spacer} />
          <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
            <Icon name="refresh" />
          </GlassButton>
        </div>
        {data.topIps.length === 0 ? (
          <p className={s.empty}>Nothing suspicious in the last 24 hours.</p>
        ) : (
          <div className={s.scrollX}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Address</th>
                  <th className={styles.num}>Events</th>
                  <th>What</th>
                  <th>Last</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.topIps.map((x) => (
                  <tr key={x.ip}>
                    <td>
                      <IpLink ip={x.ip} />
                    </td>
                    <td className={styles.num}>{x.events.toLocaleString()}</td>
                    <td className={styles.muted}>
                      {x.sources.map((k) => SOURCE_NAMES[k] || k).join(', ')} — {x.types.slice(0, 3).map((t) => t.split('.').slice(1).join(' ')).join(', ')}
                    </td>
                    <td className={styles.muted}>{ago(x.last)}</td>
                    <td>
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
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className={s.grid2}>
        <section className={s.panel}>
          <h3 className={s.panelTitle}>Rules that fired most (7 days)</h3>
          {data.topRules.length === 0 ? (
            <p className={s.empty}>No alerts this week.</p>
          ) : (
            <table className={styles.table}>
              <tbody>
                {data.topRules.map((r) => (
                  <tr key={r.rule} className={s.clickRow} onClick={() => soc.go('Alerts', { rule: r.rule, status: 'all' })}>
                    <td>{r.title}</td>
                    <td className={`${styles.num} ${styles.muted}`}>
                      {r.alerts} alert{r.alerts === 1 ? '' : 's'} · {r.hits} hit{r.hits === 1 ? '' : 's'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        <section className={s.panel}>
          <h3 className={s.panelTitle}>What the SOC is watching</h3>
          <table className={styles.table}>
            <tbody>
              {collectorRows(data.collector).map(([id, label]) => {
                const c = data.collector[id];
                return (
                  <tr key={id}>
                    <td>{label}</td>
                    <td className={c?.available ? styles.okText : styles.muted}>
                      {!c ? 'starting…' : !c.available ? c.reason : `${c.kept || 0} kept since start`}
                    </td>
                  </tr>
                );
              })}
              {Object.entries(data.checks).map(([id, c]) => (
                <tr key={id}>
                  <td>Check: {id === 'integrity' ? 'critical files' : id}</td>
                  <td className={c.ok ? styles.okText : styles.muted}>
                    {c.note} <span className={styles.muted}>({ago(c.at)})</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {urgent > 0 && (
            <p className={styles.banner}>
              <Icon name="warning" size={14} /> {urgent} high / critical alert{urgent === 1 ? '' : 's'} open — <Sev s={a.critical ? 'critical' : 'high'} />
            </p>
          )}
        </section>
      </div>

      {blockIp && (
        <BlockDialog
          ip={blockIp}
          onCancel={() => setBlockIp(null)}
          onDone={() => {
            setBlockIp(null);
            refresh();
          }}
        />
      )}
    </>
  );
}
