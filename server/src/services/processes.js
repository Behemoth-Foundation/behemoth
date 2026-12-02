/**
 * =============================================================================
 * services/processes.js — Running processes (the Processes window)
 * =============================================================================
 *   list()               → [{ pid, ppid, user, name, command, cpu, mem, rss, startedAt }]
 *   signal(pid, 'TERM' | 'KILL', req)
 *
 * CPU % is "right now", like `top`: the CPU time each process used between
 * this call and the previous one, divided by the wall time in between. (`ps`
 * %CPU on Linux is a LIFETIME average — a process busy for the last 10 s but
 * idle for a week would show ~0 %.) So on Linux we read /proc
 * directly; the very first call has no previous reading, so its CPU column
 * is empty for one refresh. On a Mac (local development) `ps` is used — its
 * %CPU is already a recent average there.
 *
 * Ending a process (signal):
 *   - refused for PID 1, Behemoth itself and its parent (the PM2 daemon —
 *     killing it would take EVERY PM2 app down, Behemoth included)
 *   - Behemoth runs as Behemoth's user, so other users' processes (root's
 *     nginx, mongod…) can't be signalled: the OS answers EPERM, shown as a
 *     plain message. Restart those from the Services window instead.
 *   - always audited (pid, name, signal).
 * =============================================================================
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const audit = require('../utils/audit');
const { run } = require('./systemStats');

const isLinux = process.platform === 'linux';
const httpError = (status, message) => Object.assign(new Error(message), { status });

// -----------------------------------------------------------------------------
// Linux: /proc
// -----------------------------------------------------------------------------
const CLK_TCK = 100; // USER_HZ — 100 on every mainstream Linux build
const PAGE = 4096;
let prev = { at: 0, cpu: new Map() }; // pid → utime+stime ticks at the previous call
let users = { at: 0, byUid: new Map() };

/** uid → user name (from /etc/passwd, re-read every minute). */
function userName(uid) {
  if (Date.now() - users.at > 60_000) {
    const byUid = new Map();
    try {
      for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
        const f = line.split(':');
        if (f.length > 2) byUid.set(f[2], f[0]);
      }
    } catch {
      /* fall back to numbers */
    }
    users = { at: Date.now(), byUid };
  }
  return users.byUid.get(String(uid)) || String(uid);
}

function listLinux() {
  const now = Date.now();
  const total = os.totalmem();
  const bootMs = now - Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000;
  const wallTicks = prev.at ? ((now - prev.at) / 1000) * CLK_TCK : 0;
  const cpuNow = new Map();
  const out = [];

  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const dir = `/proc/${entry}`;
    try {
      const stat = fs.readFileSync(`${dir}/stat`, 'utf8');
      // "pid (comm) state ppid …" — comm may contain spaces/brackets: split at the LAST ')'.
      const close = stat.lastIndexOf(')');
      const name = stat.slice(stat.indexOf('(') + 1, close);
      const f = stat.slice(close + 2).split(' ');
      // f[0] = state (field 3), so field N is f[N - 3].
      const ppid = Number(f[1]);
      const ticks = Number(f[11]) + Number(f[12]); // utime + stime
      const startTicks = Number(f[19]); // starttime
      const rss = Number(f[21]) * PAGE;
      const uid = (fs.readFileSync(`${dir}/status`, 'utf8').match(/^Uid:\s+(\d+)/m) || [])[1];
      let command = fs.readFileSync(`${dir}/cmdline`, 'utf8').replace(/\0+$/, '').replace(/\0/g, ' ');
      if (!command) command = `[${name}]`; // kernel thread
      const pid = Number(entry);
      cpuNow.set(pid, ticks);
      const before = prev.cpu.get(pid);
      const cpu = wallTicks > 0 && before !== undefined ? Math.max(0, ((ticks - before) / wallTicks) * 100) : null;
      out.push({
        pid,
        ppid,
        user: userName(uid),
        name,
        command,
        cpu: cpu === null ? null : Math.round(cpu * 10) / 10,
        mem: Math.round((rss / total) * 1000) / 10,
        rss,
        startedAt: Math.round(bootMs + (startTicks / CLK_TCK) * 1000),
      });
    } catch {
      /* the process ended while we were reading it — skip */
    }
  }
  prev = { at: now, cpu: cpuNow };
  return out;
}

// -----------------------------------------------------------------------------
// macOS (local development): ps
// -----------------------------------------------------------------------------
/** "[[DD-]HH:]MM:SS" → seconds */
function etimeSeconds(s) {
  const [days, rest] = s.includes('-') ? s.split('-') : ['0', s];
  const parts = rest.split(':').map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Number(days) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
}

async function listPs() {
  const out = await run('ps', ['-axww', '-o', 'pid=,ppid=,user=,pcpu=,pmem=,rss=,etime=,args=']);
  const now = Date.now();
  const list = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const command = m[8];
    list.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      user: m[3],
      name: path.basename(command.split(' ')[0]) || command,
      command,
      cpu: Number(m[4]),
      mem: Number(m[5]),
      rss: Number(m[6]) * 1024,
      startedAt: now - etimeSeconds(m[7]) * 1000,
    });
  }
  return list;
}

async function list() {
  const procs = isLinux ? listLinux() : await listPs();
  const self = process.pid;
  for (const p of procs) p.protected = isProtected(p.pid, procs) || undefined;
  return { now: Date.now(), self, consoleUser: os.userInfo().username, processes: procs };
}

// -----------------------------------------------------------------------------
// Ending a process
// -----------------------------------------------------------------------------
/** PID 1, Behemoth, and Behemoth's parent (the PM2 daemon). */
function isProtected(pid) {
  return pid <= 1 || pid === process.pid || pid === process.ppid;
}

const SIGNALS = { TERM: 'SIGTERM', KILL: 'SIGKILL' };

async function signal(pidRaw, sig, req) {
  const pid = Number(pidRaw);
  if (!Number.isInteger(pid) || pid < 1) throw httpError(400, 'Bad process id.');
  const signalName = SIGNALS[sig];
  if (!signalName) throw httpError(400, 'Signal must be TERM (ask to stop) or KILL (force).');
  if (isProtected(pid)) {
    throw httpError(403, pid === process.ppid ? "That's the PM2 daemon — ending it would stop every app, Behemoth included. Use the Services window." : "That process can't be ended from the console.");
  }
  const target = (await list()).processes.find((p) => p.pid === pid);
  if (!target) throw httpError(404, 'That process has already ended.');
  try {
    process.kill(pid, signalName);
  } catch (err) {
    if (err.code === 'EPERM') {
      throw httpError(403, `Not allowed: it runs as "${target.user}" and Behemoth runs as "${os.userInfo().username}". Restart system services from the Services window.`);
    }
    if (err.code === 'ESRCH') throw httpError(404, 'That process has already ended.');
    throw err;
  }
  audit.event('console.process.signal', req, { target: `pid ${pid} (${target.name})`, message: `${signalName} sent to ${target.name}` });
  return { ok: true, pid, signal: signalName };
}

module.exports = { list, signal };
