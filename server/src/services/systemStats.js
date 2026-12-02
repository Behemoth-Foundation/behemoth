/**
 * =============================================================================
 * services/systemStats.js — Live server numbers for the Overview window
 * =============================================================================
 * A small sampler runs every SAMPLE_MS (5 s) from start-up and keeps the last
 * 10 minutes in memory (120 samples) for the Overview charts:
 *
 *   cpu   %  of all cores busy since the previous sample (os.cpus() deltas)
 *   mem   %  used — total minus MemAvailable (the kernel's "available", the
 *            number `free -h` shows; os.freemem() would count disk cache as
 *            used and show a healthy server as "98 % full")
 *   rx/tx bytes per second received / sent on all real network interfaces
 *            (/proc/net/dev on Linux; `netstat -ibn` on a Mac for local dev)
 *
 * Disks (`df`) are read on request and cached for 30 s — they change slowly
 * and `df` is a process launch, not a file read.
 *
 * Cheap on purpose: one sample = a few small file reads.
 * Long-term history: every sample is also handed to services/metricsHistory.js,
 * which stores one averaged point per minute in MongoDB (Overview → history
 * ranges 1 h … 90 days). The root disk's % used is read once a minute for it.
 * =============================================================================
 */

const os = require('node:os');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const metricsHistory = require('./metricsHistory');

const SAMPLE_MS = 5000;
const KEEP = 120; // 10 minutes

const isLinux = process.platform === 'linux';
const samples = []; // { t, cpu, mem, rx, tx }
let prevCpu = null;
let prevNet = null;
let timer = null;
let lastDiskAt = 0; // last time the root disk % was handed to the history

/** Run a command, resolve its stdout ('' on failure — callers degrade gracefully). */
function run(cmd, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

/** Memory as people mean it (see header). */
function memory() {
  const total = os.totalmem();
  let available = os.freemem();
  if (isLinux) {
    try {
      const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (m) available = Number(m[1]) * 1024;
    } catch {
      /* keep os.freemem() */
    }
  }
  let swap = null;
  if (isLinux) {
    try {
      const text = fs.readFileSync('/proc/meminfo', 'utf8');
      const st = Number((text.match(/^SwapTotal:\s+(\d+)/m) || [])[1] || 0) * 1024;
      const sf = Number((text.match(/^SwapFree:\s+(\d+)/m) || [])[1] || 0) * 1024;
      swap = { total: st, used: st - sf };
    } catch {
      /* no swap info */
    }
  }
  return { total, available, used: total - available, swap };
}

/** Sum of all CPU time counters (for the busy % between two samples). */
function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    for (const [k, v] of Object.entries(c.times)) {
      total += v;
      if (k === 'idle') idle += v;
    }
  }
  return { idle, total };
}

/** Total bytes received / sent on real interfaces (not loopback). */
async function netTotals() {
  let rx = 0;
  let tx = 0;
  if (isLinux) {
    try {
      for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
        const m = line.match(/^\s*([^:]+):\s*(.*)$/);
        if (!m || m[1].trim() === 'lo') continue;
        const f = m[2].trim().split(/\s+/).map(Number);
        rx += f[0] || 0; // receive bytes
        tx += f[8] || 0; // transmit bytes
      }
      return { rx, tx };
    } catch {
      return null;
    }
  }
  // macOS (local development): netstat -ibn → one "<Link#n>" row per interface.
  const out = await run('netstat', ['-ibn']);
  if (!out) return null;
  const seen = new Set();
  for (const line of out.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || !f[2]?.startsWith('<Link') || f[0].startsWith('lo') || seen.has(f[0])) continue;
    seen.add(f[0]);
    // Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes …
    const ib = Number(f[f.length - 5]);
    const ob = Number(f[f.length - 2]);
    if (Number.isFinite(ib)) rx += ib;
    if (Number.isFinite(ob)) tx += ob;
  }
  return { rx, tx };
}

async function sample() {
  const t = Date.now();
  const c = cpuTimes();
  let cpu = null;
  if (prevCpu) {
    const dt = c.total - prevCpu.total;
    cpu = dt > 0 ? Math.max(0, Math.min(100, 100 * (1 - (c.idle - prevCpu.idle) / dt))) : 0;
  }
  prevCpu = c;

  const n = await netTotals();
  let rx = null;
  let tx = null;
  if (n && prevNet) {
    const secs = (t - prevNet.t) / 1000;
    // Counters can reset (interface restarted) — a negative step isn't traffic.
    rx = Math.max(0, (n.rx - prevNet.rx) / secs);
    tx = Math.max(0, (n.tx - prevNet.tx) / secs);
  }
  if (n) prevNet = { ...n, t };

  const m = memory();
  if (cpu !== null) {
    const point = { t, cpu: Math.round(cpu * 10) / 10, mem: Math.round((m.used / m.total) * 1000) / 10, rx, tx };
    samples.push(point);
    if (samples.length > KEEP) samples.shift();
    metricsHistory.record(point);
  }
  // Root disk % for the history, once a minute ("/" — or the first disk on a Mac).
  if (t - lastDiskAt >= 60_000) {
    lastDiskAt = t;
    disks()
      .then((list) => metricsHistory.setDisk((list.find((d) => d.mount === '/') || list[0])?.percent))
      .catch(() => {});
  }
}

/** Start the sampler (server.js, once). */
function start() {
  if (timer) return;
  metricsHistory.init(); // indexes; until ready, points just aren't stored
  sample();
  timer = setInterval(() => sample().catch(() => {}), SAMPLE_MS);
  timer.unref();
}

/** Stop the sampler (the Overview app switched off in the App Store — its history is kept). */
function stop() {
  clearInterval(timer);
  timer = null;
}

// -----------------------------------------------------------------------------
// Disks
// -----------------------------------------------------------------------------
let diskCache = { at: 0, list: [] };

/** Mounted disks: [{ mount, device, size, used, available, percent }] */
async function disks() {
  if (Date.now() - diskCache.at < 30_000) return diskCache.list;
  // -P = one line per filesystem (POSIX format), sizes in 1 KiB blocks.
  const out = await run('df', ['-kP']);
  const list = [];
  for (const line of out.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 6) continue;
    const [device, size, used, avail] = f;
    const mount = f.slice(5).join(' ');
    // Real disks only: skip tmpfs, overlay, snap loops, macOS system sub-volumes.
    if (!device.startsWith('/dev/') || device.startsWith('/dev/loop')) continue;
    if (/^\/(System\/Volumes\/(VM|Preboot|Update|xarts|iSCPreboot|Hardware)|boot\/efi|private\/)|^\/Volumes\/[0-9A-F-]{36}$/.test(mount)) continue;
    const s = Number(size) * 1024;
    const u = Number(used) * 1024;
    list.push({ mount, device, size: s, used: u, available: Number(avail) * 1024, percent: s ? Math.round((u / s) * 1000) / 10 : 0 });
  }
  diskCache = { at: Date.now(), list };
  return list;
}

/** Everything the Overview window shows. */
async function overview() {
  const cpus = os.cpus();
  const last = samples[samples.length - 1] || null;
  return {
    now: Date.now(),
    hostname: os.hostname(),
    cpu: { model: cpus[0]?.model?.trim() || 'Unknown', cores: cpus.length, percent: last?.cpu ?? null },
    memory: memory(),
    load: os.loadavg(),
    uptimeSec: Math.round(os.uptime()),
    net: { rx: last?.rx ?? null, tx: last?.tx ?? null },
    disks: await disks(),
    sampleMs: SAMPLE_MS,
    history: samples,
  };
}

module.exports = { start, stop, overview, memory, run };
