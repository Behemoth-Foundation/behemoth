#!/usr/bin/env node
/**
 * =============================================================================
 * agent/rollback.js — The update WATCHDOG (runs from the OLD copy)
 * =============================================================================
 * lib/update.js arms a one-shot systemd timer that runs THIS file from
 * /opt/behemoth-agent.prev 60 s after an update. If the new version reached
 * Behemoth in that time, it already cleared /var/lib/behemoth-agent/update.json
 * and this does nothing. Otherwise the new version is broken (won't start,
 * can't connect…): put the old copy back, record "rolled back" for Behemoth
 * and restart the agent.
 *
 * Deliberately tiny and dependency-free: it must work even when the new
 * version is completely broken.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PATHS, readJson, writeJsonAtomic, log } = require('./lib/util');
// Loaded NOW: this folder is renamed below, so a later require() would miss.
const { restoreSwitch } = require('./lib/update');

const PENDING = path.join(PATHS.state, 'update.json');
const RESULT = path.join(PATHS.state, 'update-result.json');

const pending = readJson(PENDING);
if (!pending) process.exit(0); // the new version confirmed itself — all good

const here = path.resolve(__dirname); // /opt/behemoth-agent.prev
if (!here.endsWith('.prev')) {
  log(`rollback: refusing — not running from a .prev copy (${here})`);
  process.exit(1);
}
const dest = here.slice(0, -'.prev'.length);
const failed = `${dest}.failed`;

fs.rmSync(failed, { recursive: true, force: true });
if (fs.existsSync(dest)) fs.renameSync(dest, failed);
fs.renameSync(here, dest);
// A failed switch to the Go agent: the Node agent's unit + command come back too.
if (pending.switchTo === 'go') restoreSwitch();
writeJsonAtomic(RESULT, { status: 'rolled-back', from: pending.from, to: pending.to, at: new Date().toISOString(), reason: `${pending.to} didn't reach Behemoth within 60 s` });
fs.rmSync(PENDING, { force: true });
log(`rollback: ${pending.to} never reached Behemoth — back to ${pending.from} (the failed copy is in ${failed})`);

if (fs.existsSync('/run/systemd/system')) {
  try {
    execFileSync('systemctl', ['restart', 'behemoth-agent'], { stdio: 'ignore', timeout: 30_000 });
  } catch (err) {
    log(`rollback: couldn't restart behemoth-agent: ${err.message}`);
    process.exit(1);
  }
}
