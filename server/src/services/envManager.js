/**
 * =============================================================================
 * services/envManager.js — Change Behemoth's own .env safely
 * =============================================================================
 * Two kinds of target (targetOf):
 *   "behemoth"     Behemoth's OWN .env (BEHEMOTH_ENV_FILE / server/.env)
 *   "site:<id>"    a site's .env (the Sites app) — read and written through
 *                  the root file helper (services/files.js), because a site's
 *                  files usually belong to another user. Editable ONLY when
 *                  the site's .env.example is in Behemoth env syntax
 *                  (services/envSchema.js — otherwise 409 NOT_SUPPORTED).
 *
 * A SITE's change: check → back up (Behemoth's data folder) → write. The
 * site is NOT restarted (that needs the Behemoth agent — a later phase):
 * the job ends as "saved" and says a restart is needed.
 *
 * Behemoth's OWN .env: it can't restart-and-check itself (this process is
 * the one that restarts), so one change ("apply") goes:
 *
 *   1. CHECK      the file wasn't changed by someone else since the page
 *                 loaded (fingerprint), every value is valid for its type,
 *                 PLUS a start-up check: config/env.js is run in a
 *                 throw-away child process on a temp copy of the new file,
 *                 so Behemoth's own start-up refusals (no 2FA key,
 *                 placeholder secret…) stop it HERE
 *   2. BACK UP    the current .env → data/env-backups/behemoth/<time>__<user>.env
 *                 (0600, folder 0700) + a small .json saying who/what/why
 *   3. WATCHDOG   start services/envWatchdog.js, detached, and leave a
 *                 marker file; the watchdog restarts Behemoth and rolls
 *                 back if the new process doesn't remove the marker in time
 *   4. WRITE      the new .env atomically (temp file + rename, keeps 0600);
 *                 the job ends as "restarting"
 *   5. CONFIRM    the NEW process, once listening, removes the marker and
 *                 notes "applied" (confirmStartup, from server.js) — the
 *                 window reconnects and reads that from the History
 *
 * Some settings are only read by deploy.sh (Nginx, firewall, sudo rules) —
 * redeployKeys. Changing them works like any change, but the job says
 * plainly that a deploy (Deploy center) is needed to finish.
 *
 * Applying runs as a JOB: apply() returns a job id at once, and the window
 * polls jobStatus() to show each step as it happens. Only ONE job runs at a
 * time.
 *
 * Secrets: values of secret settings are never sent to the browser unless
 * someone explicitly reveals one (step-up 2FA + audit). The audit log only
 * ever records KEY NAMES, never values.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const config = require('../config/env');
const envFile = require('./envFile');
const envSchema = require('./envSchema');
const files = require('./files');
const audit = require('../utils/audit');
const log = require('../utils/logger')('env');

const SERVER_DIR = path.join(__dirname, '..', '..');

/**
 * The .env files the Env Manager can edit.
 *   redeployKeys  read by deploy.sh (Nginx upstream, sudo rules, upload
 *                 limit…) — a restart alone doesn't apply them; run a
 *                 deploy afterwards.
 */
const TARGETS = {
  behemoth: {
    id: 'behemoth',
    label: 'Behemoth',
    owner: 'Behemoth',
    envPath: () => config.envFile, // server/.env, or BEHEMOTH_ENV_FILE in production
    examplePath: () => path.join(SERVER_DIR, '.env.example'),
    backupDir: () => path.join(config.envBackupDir, 'behemoth'),
    self: true, // applying restarts THIS process (runSelf)
    read: async (p) => envFile.readText(p),
    write: async (p, text) => envFile.writeAtomic(p, text),
    redeployKeys: ['BEHEMOTH_PORT', 'BEHEMOTH_SYSTEMD_UNITS', 'SOC_TRUSTED_IPS', 'BEHEMOTH_UPLOAD_MAX_MB'],
  },
};
const DEFAULT_TARGET = 'behemoth';

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/**
 * "behemoth" | "site:<id>" → the target (missing → Behemoth's own .env).
 * `user` is passed to the file helper (its log says who read / wrote).
 */
/**
 * id → a target: Behemoth itself, or "site:<id>". A site on ANOTHER server
 * (location 'agent') reads + writes through its Behemoth agent: reading
 * needs the site approved on the agent; WRITING also needs the agent's own
 * code (agentCode — the browser asks for it), and afterwards the agent
 * restarts the site's process (if one is set) — no manual restart.
 */
async function targetOf(id, user, { agentCode } = {}) {
  const key = String(id || DEFAULT_TARGET);
  if (TARGETS[key]) return TARGETS[key];
  const m = key.match(/^site:([0-9a-f]{24})$/);
  if (!m) throw httpError(400, 'Unknown .env.');
  const site = await require('../sites').internal(m[1]);
  if (!site) throw httpError(404, 'That site no longer exists.');
  if (!site.envFile) throw httpError(400, `${site.name} has no .env file set — add it in the Sites app.`, { code: 'NO_ENV' });
  if (site.location === 'agent') return agentTarget(key, site, user, agentCode);
  return {
    id: key,
    label: site.name,
    owner: site.name,
    self: false,
    site: { id: site.id, name: site.name, process: site.process },
    envPath: () => site.envFile,
    examplePath: () => site.envExample,
    // Behemoth's own data folder (0700) — never next to the site's files.
    backupDir: () => path.join(config.envBackupDir, 'sites', site.id),
    // Through the root file helper: the site's files belong to another user.
    read: async (p) => {
      if (!p) return '';
      try {
        return (await files.readText(p, user)).text;
      } catch (err) {
        if (err.status === 404 || /ENOENT|doesn.t exist|not found/i.test(err.message)) return '';
        throw err;
      }
    },
    write: async (p, text) => files.writeText(p, text, undefined, user),
    // A Docker site on THIS server: restarted through the Docker helper (Vessels).
    restart: site.process?.kind === 'docker' && !require('./vessels').unavailable() ? () => require('./vessels').restartSite(site, user) : null,
    redeployKeys: [],
  };
}

function agentTarget(key, site, user, agentCode) {
  const agents = require('../agents');
  const lastSha = {}; // what was read — the agent refuses a write if the file changed since
  const which = (p) => (p === site.envExample ? 'example' : 'env');
  return {
    id: key,
    label: site.name,
    owner: site.name,
    self: false,
    site: { id: site.id, name: site.name, process: site.process },
    agent: { id: site.agentId },
    envPath: () => site.envFile,
    examplePath: () => site.envExample,
    backupDir: () => path.join(config.envBackupDir, 'sites', site.id),
    read: async (p) => {
      if (!p) return '';
      const r = await agents.send(site.agentId, 'env.read', { siteId: site.id, which: which(p) }, { by: user });
      lastSha[which(p)] = r.sha;
      return r.text;
    },
    write: async (p, text) => {
      if (!/^\d{6}$/.test(String(agentCode || ''))) throw httpError(428, "Saving needs the agent's code (the \"Behemoth agent\" entry for that server).", { code: 'AGENT_CODE' });
      const r = await agents.send(site.agentId, 'env.write', { siteId: site.id, text, expectSha: lastSha.env, code: agentCode }, { by: user });
      lastSha.env = r.sha;
      agentCode = null; // a code works once
    },
    restart: site.process?.kind && site.process.kind !== 'none' ? () => agents.send(site.agentId, 'service.restart', { siteId: site.id }, { by: user, timeoutMs: 150_000 }) : null,
    redeployKeys: [],
  };
}

// The new Behemoth process removes this once it's listening (confirmStartup).
const markerFile = () => path.join(TARGETS.behemoth.backupDir(), 'restart-pending.marker');

// -----------------------------------------------------------------------------
// Reading
// -----------------------------------------------------------------------------

/** Schema (from .env.example) + the live file, parsed. */
async function load(t) {
  const exampleText = await t.read(t.examplePath());
  const schema = envSchema.build(exampleText);
  if (!schema.supported) {
    throw httpError(
      409,
      !exampleText
        ? `${t.label} has no .env.example${t.examplePath() ? ` at ${t.examplePath()}` : ''} — the Environment Manager needs one written in Behemoth env syntax.`
        : `${t.label}'s .env.example isn't written in Behemoth env syntax (its first line must be "# @behemoth-env 1"), so its .env can't be edited here.`,
      { code: 'NOT_SUPPORTED', example: t.examplePath() || null },
    );
  }
  const liveText = await t.read(t.envPath());
  return { schema, liveText, live: envFile.parse(liveText) };
}

/** The field definition for a key (documented or not). */
function fieldFor(t, schema, key, value) {
  return schema.fields[key] || envSchema.fieldForUnknown(key, value, { owner: t.owner });
}

/**
 * Everything the Env Manager window shows. Secret values are NOT included —
 * only whether they're set and how long they are.
 */
async function state(targetId, user) {
  const t = await targetOf(targetId, user);
  const { schema, liveText, live } = await load(t);
  if (!liveText) throw httpError(404, `${t.label}'s .env wasn't found at ${t.envPath()}`);
  const values = envFile.toObject(live);

  const describe = (key) => {
    const field = fieldFor(t, schema, key, values[key]);
    const isSet = key in values;
    const value = values[key] ?? '';
    return {
      ...field,
      redeploy: t.redeployKeys.includes(key) || undefined,
      inFile: isSet,
      value: field.type === 'secret' ? undefined : value,
      secretLength: field.type === 'secret' ? value.length : undefined,
    };
  };

  const sections = schema.sections.map((s) => ({ name: s.name, fields: s.keys.map(describe) }));
  const unknown = Object.keys(values).filter((k) => !schema.fields[k]);
  if (unknown.length) sections.push({ name: 'Not in .env.example', fields: unknown.map(describe) });

  return {
    target: t.id,
    targets: Object.values(TARGETS).map(({ id, label }) => ({ id, label })),
    label: t.label,
    self: t.self,
    site: t.site || null,
    file: t.envPath(),
    example: t.examplePath(),
    // Lines of the .env.example the parser didn't understand (shown in the window).
    problems: schema.problems,
    version: envFile.fingerprint(liveText),
    sections,
    drift: {
      notInExample: unknown,
      notInFile: Object.keys(schema.fields).filter((k) => !(k in values)),
    },
    // Behemoth itself restarts after a change; a site isn't restarted (yet).
    restartMode: t.self ? config.selfRestart.mode : t.restart ? (t.agent ? 'agent' : 'docker') : 'site',
    // A site on another server: saving asks for its agent's code.
    agent: t.agent ? { id: t.agent.id, name: (await require('../agents').get(t.agent.id))?.name || 'its server' } : null,
    busy: Boolean(running),
  };
}

/** The real value of one setting (step-up checked by the route). */
async function reveal(targetId, key, req) {
  const t = await targetOf(targetId, req.session.user.username);
  const { live } = await load(t);
  const value = envFile.get(live, key);
  if (value === undefined) throw httpError(404, `${key} isn't in the .env`);
  audit.event('console.env.revealed', req, { keys: [key], message: `revealed ${key} (${t.label} .env)` });
  return value;
}

// -----------------------------------------------------------------------------
// Backups
// -----------------------------------------------------------------------------

// Every function below takes the target's backup folder (t.backupDir()).

function ensureBackupDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/** Save a copy of `text` + who/what/why. Returns the backup id. */
function backup(dir, text, meta) {
  ensureBackupDir(dir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const id = `${stamp}__${String(meta.user || 'unknown').replace(/[^a-z0-9_-]/gi, '')}`;
  fs.writeFileSync(path.join(dir, `${id}.env`), text, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, at: new Date().toISOString(), ...meta }, null, 2), { mode: 0o600 });
  prune(dir);
  return id;
}

/** Keep only the newest BEHEMOTH_ENV_BACKUP_KEEP backups. */
function prune(dir) {
  const ids = listIds(dir);
  for (const id of ids.slice(config.envBackupKeep)) {
    for (const ext of ['.env', '.json']) fs.rmSync(path.join(dir, id + ext), { force: true });
  }
}

/** Backup ids, newest first (the id starts with an ISO time, so it sorts). */
function listIds(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.env'))
      .map((f) => f.slice(0, -4))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** Change history for the window: who changed which keys, when, and how it went. */
async function history(targetId, user) {
  const dir = (await targetOf(targetId, user)).backupDir();
  return listIds(dir).map((id) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
    } catch {
      return { id, at: null };
    }
  });
}

/** Update a backup's .json (the outcome is only known after the restart). */
function noteOutcome(dir, id, outcome) {
  const file = path.join(dir, `${id}.json`);
  try {
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...meta, ...outcome }, null, 2), { mode: 0o600 });
  } catch {
    /* backup pruned meanwhile */
  }
}

// -----------------------------------------------------------------------------
// Applying (one job at a time)
// -----------------------------------------------------------------------------

/** @type {null | { id, status, steps, keys, startedAt, finishedAt, user, backupId, result }} */
let running = null;
const jobs = new Map(); // id → job (kept 1 h so the window can read the result)

function newJob(t, user, keys, kind) {
  // job.t = the target itself (server-side only — publicJob leaves it out).
  const job = { id: crypto.randomUUID(), target: t.id, t, kind, status: 'running', needsRedeploy: keys.filter((k) => t.redeployKeys.includes(k)), steps: [], keys, startedAt: Date.now(), finishedAt: null, user, backupId: null, result: null };
  jobs.set(job.id, job);
  for (const [id, j] of jobs) if (j.finishedAt && Date.now() - j.finishedAt > 3_600_000) jobs.delete(id);
  return job;
}

function step(job, text, level = 'info') {
  job.steps.push({ at: Date.now(), text, level });
  log[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'](`[job ${job.id.slice(0, 8)}] ${text}`);
}

/**
 * Validate a set of changes and build the new file text.
 * @param {Record<string, string|null>} changes - key → new value (null = remove)
 */
async function prepare(t, changes, version, username = 'unknown') {
  const { schema, liveText, live } = await load(t);
  if (!liveText) throw httpError(404, `${t.label}'s .env wasn't found at ${t.envPath()}`);
  if (version !== envFile.fingerprint(liveText)) {
    throw httpError(409, 'The .env was changed (by someone else, or by hand) since you opened it. Reload to see the current values.', { code: 'STALE' });
  }
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw httpError(400, 'Nothing to change.');

  const doc = envFile.parse(liveText);
  const changed = [];
  const errors = [];
  for (const [key, raw] of Object.entries(changes)) {
    if (!envFile.KEY_RE.test(key)) {
      errors.push(`"${String(key).slice(0, 60)}" isn't a valid setting name`);
      continue;
    }
    const before = envFile.get(live, key);
    if (raw === null) {
      if (before !== undefined) {
        envFile.remove(doc, key);
        changed.push(key);
      }
      continue;
    }
    const value = String(raw);
    const problem = envSchema.validate(fieldFor(t, schema, key, value), value);
    if (problem) {
      errors.push(problem);
      continue;
    }
    if (before === value) continue; // no change
    // A setting that isn't in the file yet is appended at the end with a
    // note saying who added it and when (new custom settings included).
    const comment = before === undefined ? `Added in Behemoth by ${String(username).replace(/[^a-z0-9_.-]/gi, '')} on ${new Date().toISOString().slice(0, 10)}` : undefined;
    envFile.set(doc, key, value, { comment });
    changed.push(key);
  }
  if (errors.length) throw httpError(400, errors.join(' · '));
  if (!changed.length) throw httpError(400, 'Nothing changed.');
  // Behemoth's own start-up refusals are caught by preflight() in runSelf.
  return { oldText: liveText, newText: envFile.serialize(doc), changed };
}

/** Settings only deploy.sh reads were changed → say a deploy is needed. */
function redeployNote(job) {
  if (!job.needsRedeploy.length) return;
  step(job, `${job.needsRedeploy.join(', ')} ${job.needsRedeploy.length === 1 ? 'is' : 'are'} also used by deploy.sh (Nginx / firewall / sudo rules) — run a deploy from the Deploy center to finish applying ${job.needsRedeploy.length === 1 ? 'it' : 'them'}.`, 'warn');
}

/**
 * Would Behemoth START with this .env? Runs config/env.js (its start-up
 * checks) in a child process pointed at a temp copy (BEHEMOTH_ENV_FILE).
 * Clean environment: only PATH / HOME, so nothing from THIS process's
 * environment hides a missing setting.
 */
function preflight(text) {
  const dir = TARGETS.behemoth.backupDir();
  ensureBackupDir(dir);
  // Not "*.env": listIds() would take it for a backup.
  const tmp = path.join(dir, `.preflight-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  const script = `require(${JSON.stringify(path.join(__dirname, '..', 'config', 'env.js'))})`;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', script], { env: { PATH: process.env.PATH, HOME: process.env.HOME, BEHEMOTH_ENV_FILE: tmp }, timeout: 15_000 }, (err, _out, stderr) => {
      fs.rmSync(tmp, { force: true });
      if (!err) return resolve();
      // config/env.js prints "Behemoth can't start — fix …:\n  - problem…"
      const problems = String(stderr || err.message)
        .split('\n')
        .filter((l) => l.trim().startsWith('- '))
        .map((l) => l.trim().slice(2));
      reject(new Error(`Behemoth would refuse to start with these settings: ${problems.length ? problems.join(' · ') : String(stderr || err.message).trim().slice(0, 300)}`));
    });
  });
}

/**
 * Start services/envWatchdog.js fully detached: `sh -c '… &'` exits at
 * once, so the watchdog is re-parented away from Behemoth — pm2 and
 * nodemon kill Behemoth's process TREE on a restart, and it must not be
 * in it. Arguments are paths and names only (never values).
 */
function startWatchdog(t, backupId) {
  const dir = t.backupDir();
  const args = JSON.stringify({
    envFile: t.envPath(),
    backupFile: path.join(dir, `${backupId}.env`),
    metaFile: path.join(dir, `${backupId}.json`),
    markerFile: markerFile(),
    restart: config.selfRestart.mode,
    pm2Bin: config.selfRestart.pm2Bin,
    pm2App: process.env.name || config.pm2SelfApp, // pm2 sets "name" for its apps
    systemdUnit: config.selfRestart.systemdUnit,
    timeoutSec: config.selfRestart.timeoutSec,
  });
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  if (process.env.PM2_HOME) env.PM2_HOME = process.env.PM2_HOME;
  const child = spawn('/bin/sh', ['-c', 'nohup "$0" "$1" "$2" >/dev/null 2>&1 &', process.execPath, path.join(__dirname, 'envWatchdog.js'), args], {
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.unref();
}

/**
 * Behemoth's OWN .env: check → back up → watchdog → write. Ends as
 * "restarting"; the new process (confirmStartup) or the watchdog (roll
 * back) writes the final outcome into the backup's .json.
 */
/**
 * A SITE's .env: back up → write (through the file helper). No restart —
 * the job ends "saved" and says the site needs one.
 */
async function runSite(job, plan, req) {
  const t = job.t;
  let written = false;
  try {
    job.backupId = backup(t.backupDir(), plan.oldText, { user: job.user, keys: plan.changed, kind: job.kind, reason: job.kind === 'restore' ? `restore of ${job.restoreOf}` : 'before change' });
    step(job, `Backed up the current .env (${job.backupId})`);
    await t.write(t.envPath(), plan.newText);
    written = true;
    step(job, `Saved ${plan.changed.length} change${plan.changed.length === 1 ? '' : 's'}: ${plan.changed.join(', ')}`);
    const p = t.site?.process;
    if (t.restart) {
      try {
        const r = await t.restart();
        step(job, r?.message || `Restarted ${p.kind} "${p.name}" on its server — it uses the new settings now.`);
      } catch (err) {
        step(job, err.code === 'NEEDS_CODE' ? `Saved. Its compose stack has settings that need the server code (${(err.risky || []).join('; ')}) — run "Up" in Vessels → Stacks to use the new .env.` : `Saved, but restarting ${p.kind} "${p.name}" failed: ${err.message} — restart it by hand.`, 'warn');
      }
      return finish(job, 'saved', req);
    }
    if (t.agent) {
      step(job, `${t.label} reads its .env when it starts — restart it to use the new settings (no process is set for it in the Sites app).`, 'warn');
      return finish(job, 'saved', req);
    }
    step(
      job,
      p && p.kind !== 'none'
        ? `${t.label} reads its .env when it starts — restart it to use the new settings (${p.kind} "${p.name}" — e.g. the Services app). Automatic restarts come with the Behemoth agent.`
        : `${t.label} reads its .env when it starts — restart it to use the new settings. Automatic restarts come with the Behemoth agent.`,
      'warn',
    );
    return finish(job, 'saved', req);
  } catch (err) {
    step(job, `Failed: ${err.message}`, 'error');
    if (written) {
      try {
        await t.write(t.envPath(), plan.oldText);
        step(job, 'Put the previous .env back', 'warn');
      } catch (e) {
        step(job, `Couldn't restore the previous .env: ${e.message}`, 'error');
      }
    }
    return finish(job, 'failed', req);
  }
}

async function runSelf(job, plan, req) {
  const t = job.t;
  let written = false;
  try {
    step(job, 'Checking Behemoth can start with the new settings…');
    await preflight(plan.newText);
    step(job, 'Start-up check passed');

    job.backupId = backup(t.backupDir(), plan.oldText, { user: job.user, keys: plan.changed, kind: job.kind, reason: job.kind === 'restore' ? `restore of ${job.restoreOf}` : 'before change' });
    step(job, `Backed up the current .env (${job.backupId})`);

    if (config.selfRestart.mode === 'none') {
      envFile.writeAtomic(t.envPath(), plan.newText);
      step(job, `Saved ${plan.changed.length} change${plan.changed.length === 1 ? '' : 's'}: ${plan.changed.join(', ')}`);
      step(job, 'Saved only — restart Behemoth yourself to use the new settings (BEHEMOTH_RESTART_MODE=none).', 'warn');
      redeployNote(job);
      return finish(job, 'saved', req);
    }

    fs.writeFileSync(markerFile(), JSON.stringify({ backupId: job.backupId, jobId: job.id, at: new Date().toISOString() }), { mode: 0o600 });
    startWatchdog(t, job.backupId);
    envFile.writeAtomic(t.envPath(), plan.newText);
    written = true;
    step(job, `Saved ${plan.changed.length} change${plan.changed.length === 1 ? '' : 's'}: ${plan.changed.join(', ')}`);
    redeployNote(job);
    step(
      job,
      `${config.selfRestart.mode === 'pm2' ? 'Restarting Behemoth (pm2 reload)…' : config.selfRestart.mode === 'systemd' ? 'Restarting Behemoth (systemd)…' : 'Behemoth restarts by itself (nodemon)…'} This window reconnects when it's back — if it doesn't start within ${config.selfRestart.timeoutSec}s, the previous settings are put back automatically.`,
    );
  } catch (err) {
    step(job, `Failed: ${err.message}`, 'error');
    try {
      if (written && envFile.readText(t.envPath()) === plan.newText) {
        envFile.writeAtomic(t.envPath(), plan.oldText);
        step(job, 'Put the previous .env back', 'warn');
      }
      fs.rmSync(markerFile(), { force: true });
    } catch (e) {
      step(job, `Couldn't restore the previous .env: ${e.message}`, 'error');
    }
    return finish(job, 'failed', req);
  }
  // Outside the try: once the new file is written and the watchdog is
  // running, nothing here may put the old file back behind its back.
  return finish(job, 'restarting', req);
}

/**
 * Called by server.js once Behemoth is listening: if it was restarted for
 * a change to its own .env, that change worked — note "applied" (the
 * watchdog sees the marker gone and stops).
 */
function confirmStartup() {
  let pending;
  try {
    pending = JSON.parse(fs.readFileSync(markerFile(), 'utf8'));
  } catch {
    return; // no change pending (the usual case)
  }
  fs.rmSync(markerFile(), { force: true });
  if (!pending?.backupId) return;
  noteOutcome(TARGETS.behemoth.backupDir(), pending.backupId, { outcome: 'applied', finishedAt: new Date().toISOString() });
  log.info(`started with the new .env (backup ${pending.backupId})`);
  audit.event('console.env.applied', null, { message: 'Behemoth .env: applied (Behemoth started with the new settings)' });
}

function finish(job, status, req) {
  job.status = status;
  job.finishedAt = Date.now();
  running = null;
  if (job.backupId) noteOutcome(job.t.backupDir(), job.backupId, { outcome: status, finishedAt: new Date(job.finishedAt).toISOString() });
  const event = { applied: 'console.env.applied', saved: 'console.env.applied', restarting: 'console.env.applied', rolled_back: 'console.env.rolled_back', failed: 'console.env.failed' }[status];
  audit.event(event, req, { srcuser: job.user, keys: job.keys, message: `${job.t.label} .env ${job.kind}: ${status}` });
}

/**
 * Start applying changes. Returns the job at once (poll jobStatus).
 * @param {{ changes: Record<string,string|null>, version: string }} body
 */
async function apply({ target, changes, version }, req, kind = 'change', extra = {}) {
  if (running) throw httpError(409, 'Another change is being applied right now — wait for it to finish.', { code: 'BUSY' });
  // Reserve the one job slot BEFORE anything waits (reading the files can
  // take a moment), so two clicks can't both get through.
  running = { reserved: true };
  let job;
  try {
    const t = await targetOf(target, req.session.user.username, { agentCode: req.body?.agentCode });
    if (t.agent && !/^\d{6}$/.test(String(req.body?.agentCode || ''))) throw httpError(428, "Saving needs the agent's code (the \"Behemoth agent\" entry for that server).", { code: 'AGENT_CODE' });
    if (t.self && fs.existsSync(markerFile())) throw httpError(409, 'Behemoth is still restarting from the last change — wait a moment and reload.', { code: 'BUSY' });
    const plan = await prepare(t, changes, version, req.session.user.username);
    job = newJob(t, req.session.user.username, plan.changed, kind);
    Object.assign(job, extra);
    running = job;
    (t.self ? runSelf : runSite)(job, plan, req).catch((err) => log.error(`job crashed: ${err.stack || err.message}`));
  } catch (err) {
    if (!job) running = null; // nothing started — free the slot
    throw err;
  }
  return publicJob(job);
}

/** Restore a backup: diff it against the live file and apply like any change. */
async function restore(targetId, id, version, req) {
  const t = await targetOf(targetId, req.session.user.username);
  if (!/^[0-9TZ-]+__[A-Za-z0-9_-]*$/.test(String(id))) throw httpError(400, 'Unknown backup.');
  const file = path.join(t.backupDir(), `${id}.env`);
  if (!fs.existsSync(file)) throw httpError(404, 'That backup no longer exists.');
  const target = envFile.toObject(envFile.parse(fs.readFileSync(file, 'utf8')));
  const { live } = await load(t);
  const current = envFile.toObject(live);
  const changes = {};
  for (const [k, v] of Object.entries(target)) if (current[k] !== v) changes[k] = v;
  for (const k of Object.keys(current)) if (!(k in target)) changes[k] = null;
  if (!Object.keys(changes).length) throw httpError(400, 'The .env already matches that backup.');
  return apply({ target: t.id, changes, version }, req, 'restore', { restoreOf: id });
}

function publicJob(job) {
  return {
    id: job.id,
    target: job.target,
    kind: job.kind,
    status: job.status,
    steps: job.steps,
    keys: job.keys,
    needsRedeploy: job.needsRedeploy,
    // Backup id (not secret): after a restart the window finds the
    // outcome in the History under this id (the job itself is gone).
    backupId: job.backupId,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    result: job.result,
  };
}

function jobStatus(id) {
  const job = jobs.get(String(id));
  if (!job) throw httpError(404, 'Unknown job.');
  return publicJob(job);
}

module.exports = { state, reveal, apply, restore, history, jobStatus, confirmStartup, TARGETS };
