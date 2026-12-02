/**
 * =============================================================================
 * apps/Overview.jsx — Live server overview (GET /api/system/overview)
 * =============================================================================
 *   tiles   CPU %, memory, load average, network in / out, uptime
 *   charts  CPU and memory % (0–100), network in / out. A range bar above
 *           them picks the time span:
 *             Live   the last 10 minutes, sampled every 5 s by the server
 *                    (services/systemStats.js) — filled the moment it opens
 *             1 h … 90 d   stored history (GET /api/system/metrics, one
 *                    averaged point per minute in MongoDB, grouped into
 *                    ≤ ~300 points — services/metricsHistory.js). History
 *                    adds the busiest moment to CPU (peak) and two more
 *                    charts: load average and the root disk's % used.
 *                    Gaps = minutes Behemoth wasn't running.
 *   disks   every mounted disk with a Glassparency bar; amber from 80 %,
 *           red from 90 % (a full disk stops MongoDB, logs and uploads)
 * Refreshes every 5 seconds (lib/usePoll.js).
 * =============================================================================
 */

import { useState } from 'react';
import { GlassProgress, GlassTabBar } from 'glassparency';
import { TAB_BAR_GLASS } from '../glass.config.js';
import usePoll from '../lib/usePoll.js';
import { bytes, rate, duration, percent } from '../lib/format.js';
import LineChart from '../components/chart/LineChart.jsx';
import Icon from '../components/Icon.jsx';
import styles from './Overview.module.css';

const CPU_SERIES = [{ key: 'cpu', label: 'CPU' }];
const MEM_SERIES = [{ key: 'mem', label: 'Memory' }];
const NET_SERIES = [
  { key: 'rx', label: 'In (received)' },
  { key: 'tx', label: 'Out (sent)' },
];
// History charts: CPU average + the busiest 5 s in each point.
const CPU_HIST_SERIES = [
  { key: 'cpu', label: 'CPU (average)' },
  { key: 'cpuMax', label: 'CPU (peak)' },
];
const LOAD_SERIES = [{ key: 'load1', label: 'Load (1 min)' }];
const DISK_SERIES = [{ key: 'disk', label: 'Root disk used' }];

/** The range bar. 'live' = the in-memory 10 minutes; the rest = stored history. */
const RANGES = [
  { id: 'live', label: 'Live', title: 'last 10 minutes' },
  { id: '1h', label: '1 h', title: 'last hour' },
  { id: '6h', label: '6 h', title: 'last 6 hours' },
  { id: '24h', label: '24 h', title: 'last 24 hours' },
  { id: '7d', label: '7 d', title: 'last 7 days' },
  { id: '30d', label: '30 d', title: 'last 30 days' },
  { id: '90d', label: '90 d', title: 'last 90 days' },
];

const pct = (v) => (v == null ? '—' : `${Math.round(v)}%`);

/** amber / red level for a % that's "fuller is worse" */
const level = (p) => (p >= 90 ? 'bad' : p >= 80 ? 'warn' : 'ok');

function Tile({ label, value, sub, tone }) {
  return (
    <div className={`${styles.tile} ${tone ? styles[`tone_${tone}`] : ''}`}>
      <span className={styles.tileLabel}>{label}</span>
      <strong className={styles.tileValue}>{value}</strong>
      {sub && <span className={styles.tileSub}>{sub}</span>}
    </div>
  );
}

/** Stored history for one range (refreshed every minute = one new point). */
function useHistory(range) {
  // Live doesn't need it — poll a cheap range very rarely instead of nothing,
  // so the hook order stays the same.
  return usePoll(`/system/metrics?range=${range === 'live' ? '1h' : range}`, range === 'live' ? 3_600_000 : 60_000);
}

export default function Overview() {
  const { data, error } = usePoll('/system/overview', 5000);
  const [range, setRange] = useState('live');
  const hist = useHistory(range);

  if (error && !data) return <p className={`error-text ${styles.pad}`}>{error}</p>;
  if (!data) return <p className={styles.pad}>Loading…</p>;

  const mem = data.memory;
  const memPct = (mem.used / mem.total) * 100;
  const cores = data.cpu.cores;
  // Load above the number of cores = work is queuing.
  const loadTone = data.load[0] > cores ? 'bad' : data.load[0] > cores * 0.7 ? 'warn' : undefined;

  // What the charts draw: the live 10 minutes, or the stored history.
  const live = range === 'live';
  const picked = RANGES.find((r) => r.id === range);
  const title = picked.title;
  const points = live ? data.history : hist.data?.range === range ? hist.data.points : [];
  // 7 days and longer: label the time axis with the day too.
  const multiDay = range === '7d' || range === '30d' || range === '90d';
  const emptyText = live ? 'Collecting data…' : !hist.data || hist.data.range !== range ? 'Loading…' : 'No history yet — one point is saved every minute from now on.';

  return (
    <div className={styles.wrap}>
      <div className={styles.tiles}>
        <Tile label="CPU" value={percent(data.cpu.percent)} sub={`${cores} core${cores === 1 ? '' : 's'} · ${data.cpu.model}`} tone={data.cpu.percent >= 90 ? 'bad' : data.cpu.percent >= 75 ? 'warn' : undefined} />
        <Tile label="Memory" value={pct(memPct)} sub={`${bytes(mem.used)} of ${bytes(mem.total)}`} tone={memPct >= 90 ? 'bad' : memPct >= 80 ? 'warn' : undefined} />
        <Tile label="Load (1 / 5 / 15 min)" value={data.load[0].toFixed(2)} sub={`${data.load[1].toFixed(2)} · ${data.load[2].toFixed(2)} — ${cores} core${cores === 1 ? '' : 's'}`} tone={loadTone} />
        <Tile label="Network" value={rate(data.net.rx)} sub={`in · ${rate(data.net.tx)} out`} />
        <Tile label="Uptime" value={duration(data.uptimeSec)} sub={data.hostname} />
        {mem.swap && mem.swap.total > 0 && <Tile label="Swap" value={bytes(mem.swap.used)} sub={`of ${bytes(mem.swap.total)}`} tone={mem.swap.used / mem.swap.total > 0.5 ? 'warn' : undefined} />}
      </div>

      <div className={styles.rangeRow}>
        <GlassTabBar glassProps={TAB_BAR_GLASS} className={styles.rangeBar} value={RANGES.findIndex((r) => r.id === range)} onChange={(i) => setRange(RANGES[i].id)} role="tablist" aria-label="Time range">
          {RANGES.map((r) => (
            <button key={r.id} type="button" role="tab" data-gp-item aria-selected={range === r.id} className={styles.rangeBtn}>
              {r.label}
            </button>
          ))}
        </GlassTabBar>
        {!live && hist.error && <span className="error-text">{hist.error}</span>}
        {!live && hist.data?.unavailable && <span className={styles.muted}>History isn't available (database).</span>}
      </div>

      <div className={styles.charts}>
        <section className={styles.card}>
          <h3 className={styles.cardTitle}>CPU · {title}</h3>
          <LineChart points={points} series={live ? CPU_SERIES : CPU_HIST_SERIES} max={100} format={pct} height={150} withDates={multiDay} emptyText={emptyText} />
        </section>
        <section className={styles.card}>
          <h3 className={styles.cardTitle}>Memory used · {title}</h3>
          <LineChart points={points} series={MEM_SERIES} max={100} format={pct} height={150} withDates={multiDay} emptyText={emptyText} />
        </section>
        <section className={`${styles.card} ${styles.wide}`}>
          <h3 className={styles.cardTitle}>Network · {title}</h3>
          <LineChart points={points} series={NET_SERIES} format={rate} height={150} withDates={multiDay} emptyText={emptyText} />
        </section>
        {!live && (
          <>
            <section className={styles.card}>
              <h3 className={styles.cardTitle}>Load (1 min) · {title}</h3>
              <LineChart points={points} series={LOAD_SERIES} height={150} withDates={multiDay} emptyText={emptyText} refLine={{ value: cores, label: `${cores} core${cores === 1 ? '' : 's'}` }} />
            </section>
            <section className={styles.card}>
              <h3 className={styles.cardTitle}>Root disk used · {title}</h3>
              <LineChart points={points} series={DISK_SERIES} max={100} format={pct} height={150} withDates={multiDay} emptyText={emptyText} />
            </section>
          </>
        )}
      </div>

      <section className={styles.card}>
        <h3 className={styles.cardTitle}>Disks</h3>
        {data.disks.length === 0 && <p className={styles.muted}>No disks reported.</p>}
        <ul className={styles.disks}>
          {data.disks.map((d) => (
            <li key={d.mount} className={styles[`disk_${level(d.percent)}`]}>
              <div className={styles.diskHead}>
                <strong className={styles.mono}>{d.mount}</strong>
                <span className={styles.muted}>{d.device}</span>
                <span className={styles.diskNums}>
                  {level(d.percent) !== 'ok' && <Icon name="warning" size={14} />} {bytes(d.used)} of {bytes(d.size)} · {pct(d.percent)} · {bytes(d.available)} free
                </span>
              </div>
              <GlassProgress value={d.percent / 100} bead className={styles.bar} aria-label={`${d.mount} ${pct(d.percent)} used`} />
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
