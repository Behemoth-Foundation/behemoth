/**
 * =============================================================================
 * routes/system.js — Basic facts about the server ("About this server" window)
 * =============================================================================
 *   GET  /api/system/about     host name, OS, kernel, CPU, memory, uptime, load,
 *                              Node version, Behemoth's install folder
 *   GET  /api/system/overview  live CPU / memory / network (+ 10 min history),
 *                              load, uptime, disks        (services/systemStats.js)
 *   GET  /api/system/metrics?range=1h|6h|24h|7d|30d|90d   stored history, one
 *                              averaged point per bucket (services/metricsHistory.js)
 *   GET  /api/system/processes every process, CPU % "right now" (services/processes.js)
 *   POST /api/system/processes/:pid/signal { signal: 'TERM' | 'KILL' }   (2FA step-up)
 *   GET  /api/system/services  PM2 apps + system services (services/services.js)
 *   POST /api/system/services/:kind/:name/:action   kind pm2 | systemd,
 *        action restart | reload | stop | start                         (2FA step-up)
 *
 * The windows refresh these every few seconds as "background" requests
 * (they don't keep an idle console signed in — middleware/auth.js).
 * =============================================================================
 */

const os = require('node:os');
const fs = require('node:fs');
const express = require('express');
const config = require('../config/env');
const { requireStepUp } = require('../middleware/auth');
const systemStats = require('../services/systemStats');
const metricsHistory = require('../services/metricsHistory');
const processes = require('../services/processes');
const services = require('../services/services');

const router = express.Router();

/** "Ubuntu 24.04.1 LTS" from /etc/os-release (Linux), else the os module's view. */
function osName() {
  try {
    const text = fs.readFileSync('/etc/os-release', 'utf8');
    const m = text.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
    if (m) return m[1];
  } catch {
    /* not Linux (local Mac dev) */
  }
  return `${os.type()} ${os.release()}`;
}

/**
 * Free memory as people mean it. os.freemem() leaves out the disk cache the
 * kernel gives back on demand, so a healthy server looks "98% full". On Linux
 * MemAvailable (/proc/meminfo) is the kernel's own estimate of what programs
 * can still get — the number `free -h` shows as "available".
 */
function availableMemory() {
  try {
    const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (m) return Number(m[1]) * 1024;
  } catch {
    /* not Linux */
  }
  return os.freemem();
}

router.get('/about', (_req, res) => {
  const cpus = os.cpus();
  res.json({
    hostname: os.hostname(),
    os: osName(),
    kernel: os.release(),
    arch: os.arch(),
    platform: process.platform,
    cpu: { model: cpus[0]?.model?.trim() || 'Unknown', cores: cpus.length },
    memory: { total: os.totalmem(), free: availableMemory() },
    uptimeSec: Math.round(os.uptime()),
    loadavg: os.loadavg(),
    node: process.version,
    consoleUptimeSec: Math.round(process.uptime()),
    installRoot: config.installRoot,
    serverTime: new Date().toISOString(),
  });
});

/** async handler → JSON; thrown { status, message } → that status. */
const wrap = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
};

router.get('/overview', wrap(() => systemStats.overview()));
router.get('/metrics', wrap((req) => metricsHistory.history(String(req.query.range || '24h'))));
router.get('/processes', wrap(() => processes.list()));
router.post('/processes/:pid/signal', requireStepUp, wrap((req) => processes.signal(req.params.pid, String(req.body?.signal || ''), req)));
router.get('/services', wrap(() => services.list()));
// In Docker the HOST agent's code confirms a service action (services.js) — no 2FA step-up on top.
const confirmService = (req, res, next) => (require('../config/env').container ? next() : requireStepUp(req, res, next));
router.post('/services/:kind/:name/:action', confirmService, wrap((req) => services.action(req.params.kind, req.params.name, req.params.action, req)));

module.exports = router;
