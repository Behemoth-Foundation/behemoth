/**
 * =============================================================================
 * apps/About.jsx — "About this server" (GET /api/system/about)
 * =============================================================================
 * Host name, OS, CPU, memory, uptime and load — refreshed every 10 seconds
 * while the window is open.
 * =============================================================================
 */

import { useEffect, useState } from 'react';
import { GlassProgress } from 'glassparency';
import { api } from '../lib/api.js';
import logo from '../img/logo-256.png';
import styles from './About.module.css';

const GB = 1024 ** 3;

function duration(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return [d && `${d}d`, (d || h) && `${h}h`, `${m}m`].filter(Boolean).join(' ');
}

export default function About() {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    // First load counts as activity; the 10 s refreshes are "background"
    // (they must not keep an unattended console signed in).
    const load = (background) =>
      api
        .get('/system/about', { background })
        .then((d) => alive && (setInfo(d), setError('')))
        .catch((e) => alive && setError(e.message));
    load(false);
    const t = setInterval(() => load(true), 10_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (error) return <p className={`error-text ${styles.pad}`}>{error}</p>;
  if (!info) return <p className={styles.pad}>Loading…</p>;

  const used = info.memory.total - info.memory.free;
  const memPct = Math.round((used / info.memory.total) * 100);
  const rows = [
    ['Host name', info.hostname],
    ['Operating system', info.os],
    ['Kernel', `${info.kernel} (${info.arch})`],
    ['Processor', `${info.cpu.model} · ${info.cpu.cores} core${info.cpu.cores === 1 ? '' : 's'}`],
    ['Server uptime', duration(info.uptimeSec)],
    ['Load (1 / 5 / 15 min)', info.loadavg.map((n) => n.toFixed(2)).join('  ·  ')],
    ['Node.js', info.node],
    ['Behemoth folder', info.installRoot],
    ['Behemoth running for', duration(info.consoleUptimeSec)],
  ];

  return (
    <div className={styles.wrap}>
      <header className={styles.head}>
        <img src={logo} alt="" width="56" height="56" className={styles.logo} />
        <div>
          <h2 className={styles.host}>{info.hostname}</h2>
          <p className={styles.os}>{info.os}</p>
          <p className={styles.os}>Behemoth — huge in capability, light in footprint.</p>
        </div>
      </header>

      <div className={styles.meter} aria-label={`Memory ${memPct}% used`}>
        <div className={styles.meterLabel}>
          <span>Memory</span>
          <span>
            {(used / GB).toFixed(1)} of {(info.memory.total / GB).toFixed(1)} GB · {memPct}%
          </span>
        </div>
        {/* Glassparency progress bar (a glass fill that springs to the value). */}
        <GlassProgress value={memPct / 100} bead className={styles.bar} aria-label={`Memory ${memPct}% used`} />
      </div>

      <dl className={styles.list}>
        {rows.map(([k, v]) => (
          <div key={k} className={styles.row}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
