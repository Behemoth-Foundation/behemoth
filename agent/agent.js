#!/usr/bin/env node
/**
 * =============================================================================
 * agent/agent.js — The Behemoth agent (runs as root, systemd: behemoth-agent)
 * =============================================================================
 * Huge in capability, light in footprint: plain Node, no packages, no open
 * port. Three loops, all calling OUT to Behemoth (lib/http.js signs every
 * request with this agent's key):
 *
 *   poll     POST /api/agent/poll — "here I am" (version, allow-list, host
 *            stats); Behemoth holds it up to 25 s and answers with commands.
 *            Each command runs (lib/actions.js) and its result goes back with
 *            POST /api/agent/result. Several commands may run at once.
 *   ship     every 10 s: new log lines (lib/sources.js) → POST /api/agent/ingest
 *   sweep    every minute: end expired firewall blocks
 *
 * If Behemoth can't be reached it keeps trying (5 s, growing to 60 s). A
 * revoked agent (401 REVOKED) stops polling and says so in the journal.
 * Set up by `behemoth-agent enroll` (cli.js) — see install.sh.
 * =============================================================================
 */

const crypto = require('node:crypto');
const actions = require('./lib/actions');
const firewall = require('./lib/firewall');
const sources = require('./lib/sources');
const stats = require('./lib/stats');
const selfUpdate = require('./lib/update');
const { client } = require('./lib/http');
const { PATHS, VERSION, log, readJson, readSecretFile } = require('./lib/util');

const cfg = readJson(PATHS.config);
if (!cfg?.url || !cfg?.agentId) {
  log('Not enrolled yet — run: sudo behemoth-agent enroll --url … --token …');
  process.exit(78); // EX_CONFIG: systemd won't hammer-restart (RestartPreventExitStatus)
}
// Its working state (log cursors, firewall blocks…). install.sh makes it;
// made here too so a wiped /var/lib never stops the agent. Root only.
require('node:fs').mkdirSync(PATHS.state, { recursive: true, mode: 0o700 });
const key = crypto.createPrivateKey(readSecretFile(PATHS.key, "The agent's key"));
const api = client(cfg, key);
const short = client(cfg, key, { timeoutMs: 20_000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stopping = false;
let revoked = false;

const errJson = (err) => ({ message: String(err.message || err).slice(0, 500), status: err.status || 500, code: err.code || null });

/** A deploy's log, a few lines at a time (the run is Behemoth's opsRuns record). */
async function report(chunk) {
  for (let i = 0; i < 5; i += 1) {
    try {
      await short.request('POST', '/api/agent/run', chunk);
      return;
    } catch (err) {
      if (err.status && err.status < 500) return;
      await sleep(3000);
    }
  }
}

async function runCommand(cmd) {
  let body;
  try {
    body = { id: cmd.id, ok: true, data: await actions.dispatch(cmd, { cfg, report, api }) };
  } catch (err) {
    body = { id: cmd.id, ok: false, error: errJson(err) };
  }
  try {
    await short.request('POST', '/api/agent/result', body);
  } catch (err) {
    log(`couldn't send the result of ${cmd.type}: ${err.message}`);
  }
  // A self-update swapped the code folder: exit so systemd starts the new
  // version (the rollback watchdog is armed — lib/update.js).
  if (body.ok && body.data?.restart) {
    stopping = true;
    setTimeout(() => process.exit(0), 300);
  }
}

async function pollLoop() {
  let wait = 5000;
  let announced = false;
  while (!stopping && !revoked) {
    try {
      const s = await actions.status(cfg);
      const res = await api.request('POST', '/api/agent/poll', { version: VERSION, flavor: 'node', platform: selfUpdate.goTarget(), allow: s.allow, firewall: s.firewall, stats: stats.snapshot(), update: selfUpdate.lastResult() });
      if (!announced) {
        // Reaching Behemoth is what proves a fresh update works.
        await selfUpdate.confirm().catch((err) => log(`couldn't confirm the update: ${err.message}`));
        log(`connected to ${cfg.url} as "${res.name || cfg.agentId}"`);
        announced = true;
      }
      wait = 5000;
      for (const cmd of res.commands || []) runCommand(cmd); // not awaited: a deploy mustn't hold the queue
    } catch (err) {
      if (err.status === 401 && err.code === 'REVOKED') {
        revoked = true;
        log('This agent was REMOVED in Behemoth — it stops here. Re-enrol it (sudo behemoth-agent enroll …) or uninstall it.');
        break;
      }
      log(`poll failed: ${err.message} — trying again in ${wait / 1000} s`);
      announced = false;
      await sleep(wait);
      wait = Math.min(wait * 2, 60_000);
    }
  }
}

async function shipLoop() {
  while (!stopping && !revoked) {
    try {
      const r = await sources.collect(cfg);
      if (r.batches.length) {
        // Big rounds go in parts (Behemoth accepts ~1 MB per request).
        let part = [];
        let size = 0;
        const send = async () => {
          if (part.length) await short.request('POST', '/api/agent/ingest', { batches: part });
          part = [];
          size = 0;
        };
        for (const b of r.batches) {
          const n = b.lines.reduce((a, l) => a + l.text.length + 24, 200);
          if (size + n > 700_000) await send();
          part.push(b);
          size += n;
        }
        await send();
      }
      r.commit();
    } catch (err) {
      if (err.code === 'REVOKED') revoked = true;
      else log(`log shipping failed: ${err.message}`);
    }
    await sleep(10_000);
  }
}

async function sweepLoop() {
  while (!stopping) {
    await firewall.sweep().catch((err) => log(`firewall sweep failed: ${err.message}`));
    await sleep(60_000);
  }
}

process.on('SIGTERM', () => {
  stopping = true;
  log('stopping');
  setTimeout(() => process.exit(0), 500);
});

log(`Behemoth agent ${VERSION} starting (${cfg.url})`);
pollLoop();
shipLoop();
sweepLoop();
