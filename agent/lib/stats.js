/**
 * =============================================================================
 * agent/lib/stats.js — A small picture of this host, sent with each poll
 * =============================================================================
 * { hostname, os, kernel, uptimeSec, load: [1, 5, 15], cpus, cpuPct,
 *   mem: { total, used }, disk: { total, used } (the / filesystem) }
 * CPU % is measured between two calls (the first call reports null).
 * =============================================================================
 */

const fs = require('node:fs');
const os = require('node:os');

let lastCpu = null;

function cpuPct() {
  const t = os.cpus().reduce(
    (a, c) => {
      const total = Object.values(c.times).reduce((x, y) => x + y, 0);
      return { idle: a.idle + c.times.idle, total: a.total + total };
    },
    { idle: 0, total: 0 },
  );
  const prev = lastCpu;
  lastCpu = t;
  if (!prev || t.total === prev.total) return null;
  return Math.round((1 - (t.idle - prev.idle) / (t.total - prev.total)) * 1000) / 10;
}

function osName() {
  try {
    const m = fs.readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)"?/m);
    if (m) return m[1];
  } catch {
    /* not Linux? */
  }
  return `${os.type()} ${os.release()}`;
}

function disk() {
  try {
    const s = fs.statfsSync('/');
    return { total: s.blocks * s.bsize, used: (s.blocks - s.bfree) * s.bsize };
  } catch {
    return null;
  }
}

function snapshot() {
  return {
    hostname: os.hostname(),
    os: osName(),
    kernel: os.release(),
    uptimeSec: Math.round(os.uptime()),
    load: os.loadavg().map((x) => Math.round(x * 100) / 100),
    cpus: os.cpus().length,
    cpuPct: cpuPct(),
    mem: { total: os.totalmem(), used: os.totalmem() - os.freemem() },
    disk: disk(),
  };
}

module.exports = { snapshot };
