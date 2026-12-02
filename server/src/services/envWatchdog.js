#!/usr/bin/env node
/**
 * =============================================================================
 * services/envWatchdog.js — Restart Behemoth after ITS OWN .env changed,
 *                           and put the old .env back if it doesn't come up
 * =============================================================================
 * Behemoth can't restart-and-check ITSELF — the process that would check and
 * roll back is the one being restarted. So the Env
 * Manager (services/envManager.js) starts THIS small script, fully detached
 * (double fork, own session: pm2 / nodemon kill Behemoth's process tree
 * on a restart, and this must not be in it), BEFORE it writes the new .env:
 *
 *   1. RESTART   pm2 reload <Behemoth app>; systemd mode: SIGTERM to the
 *                unit's main process (systemd's Restart=always starts it
 *                again — the unit uses KillMode=process so THIS script, in
 *                the same cgroup, survives); watch mode: nodemon already
 *                restarts Behemoth the moment the .env changes
 *   2. WAIT      for the marker file to disappear — the NEW Behemoth process
 *                deletes it once it is listening (envManager.confirmStartup)
 *   3. ROLL BACK if that doesn't happen in time: copy the backup over the
 *                .env, note "rolled_back" in the backup's .json, restart
 *                again and check /api/health answers
 *
 * Deliberately depends on NOTHING from Behemoth (no config/env.js, no
 * node_modules): it has to work exactly when Behemoth's settings are
 * broken. One argument: a JSON object with paths and names only (no values).
 * Output goes nowhere (stdio ignored); what happened is written to the
 * backup's .json ("watchdog" notes), which the History panel shows.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @type {{ envFile: string, backupFile: string, metaFile: string, markerFile: string,
 *          restart: 'systemd'|'pm2'|'watch', pm2Bin: string, pm2App: string,
 *          systemdUnit: string, timeoutSec: number }}
 */
const job = JSON.parse(process.argv[2] || '{}');

/** Merge fields into the backup's .json (History reads it). */
function note(fields) {
  try {
    const meta = JSON.parse(fs.readFileSync(job.metaFile, 'utf8'));
    meta.watchdog = [...(meta.watchdog || []), ...(fields.text ? [`${new Date().toISOString()} ${fields.text}`] : [])];
    delete fields.text;
    fs.writeFileSync(job.metaFile, JSON.stringify({ ...meta, ...fields }, null, 2), { mode: 0o600 });
  } catch {
    /* backup pruned meanwhile — nothing to note into */
  }
}

/**
 * pm2 reload with a clean environment: only PATH / HOME (+ PM2_HOME), so
 * nothing from this process's environment leaks into the restarted app.
 */
function pm2Reload() {
  if (job.restart === 'systemd') return systemdRestart();
  if (job.restart !== 'pm2') return Promise.resolve();
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    if (process.env.PM2_HOME) env.PM2_HOME = process.env.PM2_HOME;
    execFile(job.pm2Bin, ['reload', job.pm2App], { env, timeout: 30_000 }, (err, _out, stderr) => {
      if (err) note({ text: `pm2 reload ${job.pm2App} failed: ${String(stderr || err.message).trim().slice(0, 200)}` });
      resolve();
    });
  });
}

/**
 * systemd mode: find the unit's main PID (`systemctl show`, no root needed)
 * and ask it to stop — systemd (Restart=always) starts a fresh one. Asked
 * fresh each time, so the roll-back restart reaches the NEW process.
 */
function systemdRestart() {
  return new Promise((resolve) => {
    execFile('systemctl', ['show', '-p', 'MainPID', '--value', `${job.systemdUnit}.service`], { env: { PATH: process.env.PATH }, timeout: 10_000 }, (err, out) => {
      const pid = Number(String(out || '').trim());
      if (err || !pid) {
        note({ text: `couldn't find ${job.systemdUnit}'s process: ${String(err?.message || 'no main PID').slice(0, 200)}` });
        return resolve();
      }
      try {
        process.kill(pid, 'SIGTERM');
      } catch (e) {
        note({ text: `couldn't stop ${job.systemdUnit} (PID ${pid}): ${e.message}` });
      }
      resolve();
    });
  });
}

/** Same atomic write as envFile.writeAtomic (copied: no Behemoth code here). */
function writeAtomic(file, text) {
  let mode = 0o600;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    /* new file */
  }
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.watchdog.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

/** Behemoth's port from a .env text (for the health check after a roll-back). */
function portOf(text) {
  const m = text.match(/^\s*(?:export\s+)?BEHEMOTH_PORT\s*=\s*["']?(\d+)/m);
  return m ? Number(m[1]) : 5055;
}

async function healthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** true once the new Behemoth process removed the marker (= it started). */
async function waitForMarkerGone(timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (!fs.existsSync(job.markerFile)) return true;
    await sleep(1000);
  }
  return !fs.existsSync(job.markerFile);
}

async function main() {
  // A moment first, so the Env Manager window sees "Restarting…" before the
  // Behemoth goes away.
  await sleep(1500);
  await pm2Reload();

  if (await waitForMarkerGone(job.timeoutSec)) return; // the new Behemoth process noted "applied" itself

  // ---- Roll back ------------------------------------------------------------
  const oldText = fs.readFileSync(job.backupFile, 'utf8');
  writeAtomic(job.envFile, oldText);
  fs.rmSync(job.markerFile, { force: true });
  note({ outcome: 'rolled_back', finishedAt: new Date().toISOString(), text: `Behemoth did not start within ${job.timeoutSec}s — put the previous .env back` });
  await pm2Reload();

  const port = portOf(oldText);
  const deadline = Date.now() + job.timeoutSec * 1000;
  while (Date.now() < deadline) {
    await sleep(1500);
    if (await healthy(port)) {
      note({ recovered: true, text: 'Behemoth is running again on the previous settings' });
      return;
    }
  }
  note({ recovered: false, text: `Behemoth is STILL not answering after the roll-back — check its logs (${job.restart === 'systemd' ? `journalctl -u ${job.systemdUnit}` : `pm2 logs ${job.pm2App}`})` });
}

main().catch((err) => note({ text: `watchdog error: ${err.message}` }));
