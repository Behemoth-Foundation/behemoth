/**
 * =============================================================================
 * services/services.js — PM2 apps + system services (the Services window)
 * =============================================================================
 *   list()  → { pm2: { available, apps: [...] }, systemd: { available, units: [...] } }
 *   action('pm2' | 'systemd', name, 'restart' | 'reload' | 'stop' | 'start', req)
 *
 * PM2 apps (Behemoth itself and any app run by PM2): `pm2 jlist`, and pm2
 * restart / reload / stop / start. Run with a clean environment (PATH + HOME
 * only) so Behemoth's own settings never leak into an app.
 *   - Behemoth's OWN app can't be stopped from here (you'd lock yourself
 *     out). Restarting it is allowed: the answer is sent first, the restart
 *     happens a moment later, and the window reconnects.
 *
 * System services (BEHEMOTH_SYSTEMD_UNITS, default nginx, ssh, cron): status
 * via `systemctl show` (no root needed). Actions need root, so they run as
 * `sudo -n /usr/bin/systemctl <action> <unit>`. deploy.sh installs
 * /etc/sudoers.d/behemoth allowing EXACTLY those commands for EXACTLY
 * those units — nothing else runs as root. `-n` = never prompt: without the
 * sudoers rule the action fails with a clear message instead of hanging.
 *   - nginx and ssh can't be STOPPED from here: Behemoth itself is reached
 *     through nginx, and ssh is your way back in if anything breaks.
 *
 * Every action is audited (who, what, which app/unit) and needs a fresh 2FA
 * code (routes/system.js → requireStepUp).
 *
 * BEHEMOTH IN DOCKER (Phase 18b): the system services are the HOST's, read and
 * changed through the host agent (agents/host.js → agent-go/host.go) — the
 * same list (BEHEMOTH_SYSTEMD_UNITS), the same never-stop rules (the agent
 * adds Docker + containerd: Behemoth runs on them), and the AGENT's code
 * instead of the 2FA step-up. PM2 isn't used there (the image runs node).
 * =============================================================================
 */

const { execFile } = require('node:child_process');
const config = require('../config/env');
const audit = require('../utils/audit');
const log = require('../utils/logger')('services');

const ACTIONS = ['restart', 'reload', 'stop', 'start'];
const NEVER_STOP = new Set(['nginx', 'ssh', 'sshd']);
const SYSTEMCTL = '/usr/bin/systemctl';

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** Run a command with a clean environment → { ok, stdout, stderr }. */
function exec(cmd, args, timeout = 30_000) {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    if (process.env.PM2_HOME) env.PM2_HOME = process.env.PM2_HOME;
    execFile(cmd, args, { env, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '').trim() }),
    );
  });
}

/** Behemoth's own PM2 app name (PM2 sets `name` in each app's environment). */
const selfApp = () => process.env.name || config.pm2SelfApp;

// -----------------------------------------------------------------------------
// PM2
// -----------------------------------------------------------------------------
async function pm2List() {
  const r = await exec(config.selfRestart.pm2Bin, ['jlist'], 15_000);
  if (!r.ok) return { available: false, reason: 'PM2 is not running here (local development, or pm2 not installed).', apps: [] };
  let raw;
  try {
    // pm2 can print a warning line before the JSON — start at the first "[".
    raw = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')));
  } catch {
    return { available: false, reason: "Couldn't read PM2's app list.", apps: [] };
  }
  const apps = raw.map((a) => ({
    name: a.name,
    id: a.pm_id,
    pid: a.pid || null,
    status: a.pm2_env?.status || 'unknown', // online | stopped | errored | launching …
    cpu: a.monit?.cpu ?? null,
    memory: a.monit?.memory ?? null,
    startedAt: a.pm2_env?.status === 'online' ? a.pm2_env?.pm_uptime || null : null,
    restarts: a.pm2_env?.restart_time ?? 0,
    version: a.pm2_env?.version || null,
    self: a.name === selfApp() || undefined,
  }));
  return { available: true, apps };
}

// -----------------------------------------------------------------------------
// systemd
// -----------------------------------------------------------------------------
const PROPS = ['Id', 'Description', 'LoadState', 'ActiveState', 'SubState', 'MainPID', 'ActiveEnterTimestamp', 'MemoryCurrent'];

async function systemdList() {
  if (process.platform !== 'linux') return { available: false, reason: 'System services are a Linux feature.', units: [] };
  const units = config.systemdUnits;
  const r = await exec(SYSTEMCTL, ['show', ...units.map((u) => `${u}.service`), `--property=${PROPS.join(',')}`, '--no-pager'], 10_000);
  if (!r.ok && !r.stdout) return { available: false, reason: `systemctl failed: ${r.stderr.slice(0, 200)}`, units: [] };
  // One block of KEY=value lines per unit, blocks separated by a blank line.
  const list = r.stdout
    .trim()
    .split(/\n\s*\n/)
    .map((block) => Object.fromEntries(block.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])))
    .map((u) => {
      const name = String(u.Id || '').replace(/\.service$/, '');
      const mem = Number(u.MemoryCurrent);
      const since = Date.parse(u.ActiveEnterTimestamp);
      return {
        name,
        description: u.Description || '',
        installed: u.LoadState === 'loaded',
        active: u.ActiveState, // active | inactive | failed | activating …
        sub: u.SubState, // running | exited | dead …
        pid: Number(u.MainPID) || null,
        memory: Number.isFinite(mem) && mem < 2 ** 60 ? mem : null, // [not set] = huge number
        startedAt: u.ActiveState === 'active' && Number.isFinite(since) ? since : null,
        canStop: !NEVER_STOP.has(name),
      };
    });
  return { available: true, units: list };
}

const hostAgent = () => require('../agents/host');

/** In Docker: the host's services through the host agent (or why not). */
async function hostSystemdList() {
  const h = await hostAgent().get();
  if (!h?.approved) return { available: false, reason: 'Behemoth runs in Docker — set up a host agent (Agents app → "Behemoth\'s host") to see and restart the server\'s services.', units: [] };
  if (!h.online) return { available: false, reason: `The host agent on "${h.name}" is offline.`, units: [], host: h.name };
  try {
    const r = await hostAgent().send('host.services', { units: config.systemdUnits }, { by: 'services' });
    return { ...r, host: h.name };
  } catch (err) {
    return { available: false, reason: err.message, units: [], host: h.name };
  }
}

async function list() {
  if (config.container) {
    return { now: Date.now(), pm2: { available: false, reason: 'Behemoth runs in Docker — its own process is the container (Vessels shows it).', apps: [] }, systemd: await hostSystemdList(), viaAgent: true };
  }
  const [pm2, systemd] = await Promise.all([pm2List(), systemdList()]);
  return { now: Date.now(), pm2, systemd };
}

// -----------------------------------------------------------------------------
// Actions
// -----------------------------------------------------------------------------
async function action(kind, name, act, req) {
  if (!ACTIONS.includes(act)) throw httpError(400, `Action must be one of: ${ACTIONS.join(', ')}.`);
  const who = `${kind}:${name}`;

  if (kind === 'pm2') {
    const { available, apps } = await pm2List();
    if (!available) throw httpError(409, 'PM2 is not running here.');
    const app = apps.find((a) => a.name === name);
    if (!app) throw httpError(404, `No PM2 app called "${name}".`);
    if (app.self && act === 'stop') throw httpError(403, "Behemoth can't stop itself — you'd be locked out. Restart it instead.");
    if (app.self) {
      // Answer first, restart a moment later (this process is the one restarting).
      audit.event('console.service.action', req, { target: who, message: `${act} (Behemoth itself)` });
      setTimeout(() => exec(config.selfRestart.pm2Bin, [act === 'reload' ? 'reload' : 'restart', name]), 800).unref?.();
      return { ok: true, deferred: true, message: 'Behemoth is restarting — it will be back in a few seconds.' };
    }
    const r = await exec(config.selfRestart.pm2Bin, [act, name]);
    audit.event('console.service.action', req, { target: who, message: `${act}${r.ok ? '' : ' FAILED'}` });
    if (!r.ok) throw httpError(500, `pm2 ${act} ${name} failed: ${r.stderr.slice(0, 300)}`);
    return { ok: true };
  }

  if (kind === 'systemd' && config.container) {
    // The host's unit, through the host agent — its code is the confirmation.
    if (!config.systemdUnits.includes(name)) throw httpError(404, `"${name}" isn't one of Behemoth's services (BEHEMOTH_SYSTEMD_UNITS).`);
    try {
      await hostAgent().send('host.service', { unit: name, action: act, code: req.body?.code }, { by: req.session?.user?.username || '?', timeoutMs: 130_000 });
    } catch (err) {
      audit.event('console.service.action', req, { target: who, message: `${act} on the host REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
      throw err;
    }
    audit.event('console.service.action', req, { target: who, message: `${act} (on the host, through its agent)` });
    return { ok: true };
  }

  if (kind === 'systemd') {
    if (process.platform !== 'linux') throw httpError(409, 'System services are a Linux feature.');
    if (!config.systemdUnits.includes(name)) throw httpError(404, `"${name}" isn't one of Behemoth's services (BEHEMOTH_SYSTEMD_UNITS).`);
    if (act === 'stop' && NEVER_STOP.has(name)) {
      throw httpError(403, name === 'nginx' ? "Stopping nginx would cut off Behemoth itself (and every site behind nginx). Restart it instead." : "Stopping SSH would remove your way back into the server. Restart it instead.");
    }
    // Restarting / starting nginx drops every connection through it — this
    // request's too (Behemoth is reached through nginx): the browser would see
    // a failure although it worked. So answer first, act a moment later; a
    // failure then is in the audit log and Behemoth's log. (Reload is graceful
    // — it keeps connections — and runs right away.)
    if (name === 'nginx' && act !== 'reload') {
      audit.event('console.service.action', req, { target: who, message: `${act} (in a moment — nginx carries this request)` });
      setTimeout(async () => {
        const r = await exec('sudo', ['-n', SYSTEMCTL, act, `${name}.service`]);
        if (!r.ok) {
          log.warn(`sudo systemctl ${act} nginx failed: ${r.stderr}`);
          audit.event('console.service.action', null, { srcuser: req.session?.user?.username, target: who, message: `${act} FAILED: ${r.stderr.slice(0, 200)}`, severity: 'high' });
        }
      }, 800).unref?.();
      return { ok: true, deferred: true, message: `nginx is ${act === 'start' ? 'starting' : 'restarting'} — this page may blink for a moment. If it doesn't come back, see the Changes app.` };
    }
    const r = await exec('sudo', ['-n', SYSTEMCTL, act, `${name}.service`]);
    audit.event('console.service.action', req, { target: who, message: `${act}${r.ok ? '' : ' FAILED'}` });
    if (!r.ok) {
      log.warn(`sudo systemctl ${act} ${name} failed: ${r.stderr}`);
      if (/password is required|not allowed|sudoers/i.test(r.stderr)) {
        throw httpError(403, `Not allowed by the server's sudoers rules. Redeploy (deploy.sh installs them) or check /etc/sudoers.d/behemoth.`);
      }
      throw httpError(500, `systemctl ${act} ${name} failed: ${r.stderr.slice(0, 300)}`);
    }
    return { ok: true };
  }

  throw httpError(400, 'Unknown service kind.');
}

module.exports = { list, action, pm2List, exec, ACTIONS, NEVER_STOP };
