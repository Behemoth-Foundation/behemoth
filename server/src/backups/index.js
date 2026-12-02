/**
 * =============================================================================
 * backups/index.js — The Backups app: destinations, jobs, runs, restores
 * =============================================================================
 * DESTINATIONS (backupDestinations) — where backups go (destinations.js):
 *   { name, type, config: { plain, sealed }, key (the restic repository
 *     password, SEALED — the "recovery key"), createdBy/At }
 *   Creating one makes an encrypted restic repository there (or connects to
 *   an existing one when its recovery key is given). The recovery key is
 *   shown ONCE: without it, nobody — not even Behemoth on a new server —
 *   can read those backups. Behemoth keeps a sealed copy to run the jobs.
 *
 * JOBS (backupJobs) — what, where, when:
 *   { name, destinationId, sources: [ { kind: 'behemoth' } |
 *     { kind: 'site', siteId, files, env, database } | { kind: 'path', path } |
 *     { kind: 'volume', name } (a Docker volume — Vessels; its folder comes
 *     from the Docker helper when the job runs) ],
 *     excludes, schedule: { every: off|hourly|daily|weekly, at: 'HH:MM',
 *     weekday }, retention: { hourly, daily, weekly, monthly }, enabled,
 *     nextRunAt, lastRun, lastTest }
 *   behemoth = Behemoth's own database (mongodump) + its .env (the key that
 *   opens every sealed secret) + its data folder.
 *
 * RUNS (backupRuns, kept 180 days): { jobId, op: backup|test|restore|unlock,
 *   status: running|success|failed, startedAt, finishedAt, result, error,
 *   lines (last 300), progress, by, unit? }
 *
 * HOW IT RUNS — two modes, ONE runner (ops-helper/backup.js):
 *   direct  (development, Docker — no root ops helper): Behemoth spawns the
 *           runner as its own user. It can back up what that user can read.
 *   helper  (a real server): BACKUPS and RESTORES run as ROOT through the
 *           ops helper, from its root allow-list. A job's sources and
 *           destination must be APPROVED there with a server code (like
 *           deploy configs): a backup reads anything and sends it off the
 *           server — a perfect way to steal data if Behemoth were taken
 *           over, so a person approves exactly what goes where. Restores
 *           need a server code each time. Snapshot lists and test restores
 *           only READ the repository, so Behemoth does them itself.
 *
 * ON AN AGENT'S SERVER (Phase 18b): a job whose sites are on one agent's
 * server (job.agentId) runs THERE — the Go agent's own runner (agent-go/
 * backup_runner.go, the same steps as ops-helper/backup.js) runs restic as
 * root and sends straight to the destination; the data never passes through
 * Behemoth. Like helper mode, the job (sources, destination, its secrets) is
 * APPROVED onto that agent's allow-list with the AGENT's code; restores need
 * that code each time; its tools are installed there (pinned, checked). The
 * run's JSON lines stream back through the agent (agents/index.js runLog →
 * agentRunLog). One job = one server: its sites all on the same agent.
 *
 * SCHEDULE: every minute, due jobs start (one run per job at a time). After
 * a good backup, if the job's last test restore is older than 30 days, a
 * TEST RESTORE runs (repository check + restore to a temporary folder +
 * every database dump verified) — the "last proven restore" date.
 * Notifications: backup.done / backup.failed / backup.test (notify/).
 * =============================================================================
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const secretBox = require('../utils/secretBox');
const log = require('../utils/logger')('backups');
const { TYPES, secretKeys } = require('./destinations');

const col = (n) => db.getClient().db().collection(n);
const dests = () => col('backupDestinations');
const jobs = () => col('backupJobs');
const runs = () => col('backupRuns');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

const SERVER_DIR = path.resolve(__dirname, '..', '..');
const RUNNER = path.resolve(SERVER_DIR, '..', 'ops-helper', 'backup.js');
const DATA_DIR = path.join(SERVER_DIR, 'data');
/**
 * Where runs stage database dumps and put restores: NEXT TO the data folder
 * (never inside it — the data folder is itself backed up). Docker:
 * /data/backup-work; development: server/backup-work (git-ignored).
 */
function workDir() {
  const data = fs.existsSync(DATA_DIR) ? fs.realpathSync(DATA_DIR) : DATA_DIR;
  return path.join(path.dirname(data), 'backup-work');
}
const TEST_EVERY_MS = 30 * 86400_000;
const MAX_LINES = 300;

// -----------------------------------------------------------------------------
// Tools (restic, rclone, mongodump) — where are they?
// -----------------------------------------------------------------------------
const BIN_DIRS = ['/usr/local/lib/behemoth/bin', '/usr/local/bin', '/usr/bin', '/opt/homebrew/bin', '/bin'];
function findBin(name) {
  const env = process.env[`BACKUP_${name.toUpperCase()}_BIN`];
  if (env) return fs.existsSync(env) ? env : null;
  for (const d of BIN_DIRS) {
    const p = path.join(d, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}
const bins = () => ({ restic: findBin('restic'), rclone: findBin('rclone'), mongodump: findBin('mongodump'), mongorestore: findBin('mongorestore') });

function toolStatus() {
  const b = bins();
  return { restic: Boolean(b.restic), rclone: Boolean(b.rclone), mongodump: Boolean(b.mongodump), ready: Boolean(b.restic && b.rclone && b.mongodump) };
}

/** helper = the root ops helper is here (a real server); direct = development / Docker. */
const mode = () => (require('../services/ops').helperUp() ? 'helper' : 'direct');

// -----------------------------------------------------------------------------
// Running the runner (direct mode) — spec on stdin, JSON lines back
// -----------------------------------------------------------------------------
function runDirect(op, spec, onEvent) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [RUNNER, op], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, LANG: 'C' } });
    let buf = '';
    let result = null;
    let error = null;
    p.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.t === 'result') result = m;
        if (m.t === 'error') error = m.msg;
        onEvent?.(m);
      }
    });
    p.stderr.on('data', (d) => onEvent?.({ t: 'log', msg: d.toString('utf8').trim().slice(0, 500) }));
    p.on('close', (code) => resolve(code === 0 && !error ? { ok: true, result } : { ok: false, error: error || `the runner stopped (exit ${code})` }));
    p.on('error', (err) => resolve({ ok: false, error: err.message }));
    p.stdin.end(JSON.stringify(spec));
  });
}

// -----------------------------------------------------------------------------
// Destinations
// -----------------------------------------------------------------------------
const oid = (id, what = 'Not found.') => {
  if (!ObjectId.isValid(String(id))) throw httpError(404, what);
  return new ObjectId(String(id));
};

/** "K3FQ-9XHM-…": 25 random bytes in readable groups (no 0/O/1/I mix-ups). */
function newRecoveryKey() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(30);
  let s = '';
  for (const b of bytes) s += A[b % A.length];
  return s.match(/.{5}/g).join('-');
}

function sealConfig(type, clean, old) {
  const keys = secretKeys(type);
  const out = { plain: {}, sealed: { ...(old?.sealed || {}) } };
  for (const [k, v] of Object.entries(clean)) {
    if (keys.has(k)) {
      if (v) out.sealed[k] = secretBox.seal(String(v));
      else delete out.sealed[k];
    } else out.plain[k] = v;
  }
  return out;
}
function openConfig(d) {
  const c = { ...(d.config?.plain || {}) };
  for (const [k, v] of Object.entries(d.config?.sealed || {})) c[k] = secretBox.open(v);
  return c;
}
function repoOf(d) {
  const r = TYPES[d.type].repo(openConfig(d));
  return { ...r, password: secretBox.open(d.key) };
}

function publicDest(d) {
  const t = TYPES[d.type];
  return { id: String(d._id), name: d.name, type: d.type, typeLabel: t?.label || d.type, where: t ? t.describe(d.config.plain) : '', config: d.config.plain, secretsSet: Object.keys(d.config.sealed || {}), createdBy: d.createdBy, createdAt: d.createdAt, lastCheck: d.lastCheck || null };
}

/** A spec for operations that only touch the repository (init, snapshots…). */
function repoSpec(d, extra = {}) {
  return { id: extra.id || String(d._id), name: d.name, host: os.hostname(), bins: bins(), repo: repoOf(d), sources: { paths: [], dumps: [], files: [] }, stagingRoot: path.join(workDir(), 'staging'), restoreRoot: path.join(workDir(), 'restores'), ...extra };
}

function needTools(which = ['restic', 'rclone']) {
  const t = toolStatus();
  const missing = which.filter((k) => !t[k]);
  if (missing.length) throw httpError(409, `Backups need ${missing.join(', ')} on this server first (Backups → Tools).`, 'TOOLS_MISSING');
}

async function checkDest(b, old) {
  const type = String(old?.type || b.type || '');
  if (!TYPES[type]) throw httpError(400, 'Pick where the backups go.');
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) throw httpError(400, 'Give the destination a name.');
  // Empty secrets on an edit → keep the stored ones.
  const given = { ...(b.config || {}) };
  if (old) for (const [k, v] of Object.entries(old.config.sealed || {})) if (!given[k]) given[k] = secretBox.open(v);
  return { type, name, clean: TYPES[type].check(given) };
}

/**
 * A folder destination's repository is made — and later read — by Behemoth's
 * own unprivileged user (runDirect), so it must be able to write there. A
 * freshly mounted disk is root's: say exactly what to run instead of restic's
 * bare "permission denied".
 */
function folderHint(type, clean, error) {
  if (type !== 'local' || !/permission denied/i.test(String(error))) return error;
  const user = require('node:os').userInfo().username;
  return `Behemoth (it runs as the user "${user}") can't write ${clean.path}. On the server, run once:  sudo install -d -o ${user} -g ${user} -m 0700 ${clean.path}  — then add the destination again.`;
}

async function createDest(b, by) {
  needTools();
  const { type, name, clean } = await checkDest(b);
  const recoveryGiven = String(b.recoveryKey || '').trim();
  const key = recoveryGiven || newRecoveryKey();
  const doc = { name, type, config: sealConfig(type, clean), key: secretBox.seal(key), createdBy: by, createdAt: new Date() };
  // Make the encrypted repository there (or check the key of an existing one).
  const r = await runDirect('init', repoSpec({ ...doc, _id: new ObjectId() }));
  if (!r.ok) throw httpError(400, folderHint(type, clean, r.error));
  if (r.result?.existed && !recoveryGiven) throw httpError(409, 'There are already Behemoth backups there — enter their recovery key to connect to them (or pick another folder).', 'REPO_EXISTS');
  doc.lastCheck = { at: new Date(), ok: true };
  const ins = await dests().insertOne(doc);
  return { destination: publicDest({ ...doc, _id: ins.insertedId }), ...(recoveryGiven ? { connected: true } : { recoveryKey: key }), auditNote: `added ${TYPES[type].label} destination "${name}"${recoveryGiven ? ' (connected to existing backups)' : ''}` };
}

async function updateDest(id, b, by) {
  const old = await dests().findOne({ _id: oid(id) });
  if (!old) throw httpError(404, 'Destination not found.');
  const { name, clean } = await checkDest(b, old);
  const next = { ...old, name, config: sealConfig(old.type, clean, old.config) };
  // New credentials must still open the same repository.
  const r = await runDirect('init', repoSpec(next));
  if (!r.ok) throw httpError(400, r.error);
  await dests().updateOne({ _id: old._id }, { $set: { name, config: next.config, lastCheck: { at: new Date(), ok: true }, updatedBy: by, updatedAt: new Date() } });
  return { destination: publicDest(next), auditNote: `changed destination "${name}"` };
}

async function removeDest(id) {
  const old = await dests().findOne({ _id: oid(id) });
  if (!old) throw httpError(404, 'Destination not found.');
  if (await jobs().countDocuments({ destinationId: String(old._id) })) throw httpError(409, 'Jobs still use this destination — change or remove them first.');
  await dests().deleteOne({ _id: old._id });
  return { name: old.name, auditNote: `removed destination "${old.name}" (the backups there were NOT deleted)` };
}

// -----------------------------------------------------------------------------
// Jobs
// -----------------------------------------------------------------------------
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// A Docker volume's name (what `docker volume create` accepts).
const VOLUME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;

async function checkJob(b) {
  const name = String(b.name || '').trim().slice(0, 60);
  // Which server the job runs on: '' = this one, or one agent (Phase 18b).
  let agentId = ObjectId.isValid(String(b.agentId || '')) ? String(b.agentId) : null;
  const onAgent = (siteAgent, what) => {
    if (agentId && siteAgent !== agentId) throw httpError(400, `${what}: a job runs on ONE server — make a separate job for each.`);
    agentId = siteAgent;
  };
  if (!name) throw httpError(400, 'Give the job a name.');
  const dest = ObjectId.isValid(String(b.destinationId || '')) ? await dests().findOne({ _id: new ObjectId(String(b.destinationId)) }) : null;
  if (!dest) throw httpError(400, 'Pick a destination.');
  const sources = [];
  for (const s of (Array.isArray(b.sources) ? b.sources : []).slice(0, 50)) {
    if (s.kind === 'behemoth') sources.push({ kind: 'behemoth' });
    else if (s.kind === 'site') {
      const site = ObjectId.isValid(String(s.siteId || '')) ? await col('sites').findOne({ _id: new ObjectId(String(s.siteId)) }) : null;
      if (!site) throw httpError(400, 'A picked site no longer exists.');
      if (site.location === 'agent') onAgent(String(site.agentId), site.name);
      else if (agentId) throw httpError(400, `${site.name}: a job runs on ONE server — make a separate job for each.`);
      const part = { files: s.files !== false, env: Boolean(s.env && site.envFile), database: Boolean(s.database && site.database?.uri) };
      if (!part.files && !part.env && !part.database) throw httpError(400, `${site.name}: pick what to back up (files, .env, database).`);
      sources.push({ kind: 'site', siteId: String(site._id), ...part });
    } else if (s.kind === 'path') {
      const p = String(s.path || '').trim().replace(/\/+$/, '');
      if (!p.startsWith('/') || p.split('/').includes('..') || p.includes('\0')) throw httpError(400, `Folder: an absolute path (${p || 'empty'}).`);
      if (p === '' || ['/proc', '/sys', '/dev', '/run'].some((x) => p === x || p.startsWith(`${x}/`))) throw httpError(400, `${p || '/'} can't be backed up (a system area).`);
      sources.push({ kind: 'path', path: p || '/' });
    } else if (s.kind === 'volume') {
      // A Docker volume (Vessels): its folder is looked up when the job runs.
      const v = String(s.name || '').trim();
      if (!VOLUME_RE.test(v)) throw httpError(400, `Volume: its name, like shop_db (${v.slice(0, 40) || 'empty'}).`);
      sources.push({ kind: 'volume', name: v });
    }
  }
  if (!sources.length) throw httpError(400, 'Pick at least one thing to back up.');
  if (agentId) {
    // On an agent: its sites and folders there — Behemoth itself and Docker volumes are this server's.
    if (sources.some((s) => s.kind === 'behemoth' || s.kind === 'volume')) throw httpError(400, "Behemoth itself and Docker volumes are on this server — they can't be in a job that runs on another one.");
    for (const s of sources) if (s.kind === 'site') onAgent(String((await col('sites').findOne({ _id: new ObjectId(s.siteId) }, { projection: { agentId: 1 } }))?.agentId || ''), 'A site');
    const a = await agents().get(agentId);
    if (!a) throw httpError(400, 'That server (agent) no longer exists.');
    if (a.flavor !== 'go' || !String(a.platform || '').startsWith('linux-')) throw httpError(400, `"${a.name}" needs the Go agent on Linux to run backups.`);
  }
  const excludes = (Array.isArray(b.excludes) ? b.excludes : String(b.excludes || '').split('\n'))
    .map((x) => String(x).trim())
    .filter(Boolean)
    .slice(0, 100);
  if (excludes.some((x) => x.length > 300 || x.includes('\0'))) throw httpError(400, 'An exclude pattern is too long.');
  const every = ['off', 'hourly', 'daily', 'weekly'].includes(b.schedule?.every) ? b.schedule.every : 'daily';
  const at = HHMM.test(b.schedule?.at || '') ? b.schedule.at : '02:30';
  const weekday = Math.max(0, Math.min(6, Math.round(Number(b.schedule?.weekday ?? 0))));
  const num = (v, d) => Math.max(0, Math.min(1000, Math.round(Number(v ?? d) || 0)));
  const retention = { hourly: num(b.retention?.hourly, 0), daily: num(b.retention?.daily, 7), weekly: num(b.retention?.weekly, 4), monthly: num(b.retention?.monthly, 12) };
  if (!Object.values(retention).some((v) => v > 0)) throw httpError(400, 'Keep at least some backups (retention).');
  return { name, destinationId: String(dest._id), agentId: agentId || null, sources, excludes, schedule: { every, at, weekday }, retention, enabled: b.enabled !== false };
}

/** The next time a schedule fires after `from` (server time). */
function nextRun(schedule, from = new Date()) {
  if (!schedule || schedule.every === 'off') return null;
  const [h, m] = schedule.at.split(':').map(Number);
  const d = new Date(from);
  if (schedule.every === 'hourly') {
    d.setMinutes(m, 0, 0);
    if (d <= from) d.setHours(d.getHours() + 1);
    return d;
  }
  d.setHours(h, m, 0, 0);
  if (schedule.every === 'daily') {
    if (d <= from) d.setDate(d.getDate() + 1);
    return d;
  }
  // weekly
  const add = (schedule.weekday - d.getDay() + 7) % 7;
  d.setDate(d.getDate() + add);
  if (d <= from) d.setDate(d.getDate() + 7);
  return d;
}

async function createJob(b, by) {
  const doc = { ...(await checkJob(b)), createdBy: by, createdAt: new Date() };
  doc.nextRunAt = nextRun(doc.schedule);
  const r = await jobs().insertOne(doc);
  return { job: { id: String(r.insertedId), ...doc }, auditNote: `added backup job "${doc.name}"` };
}

async function updateJob(id, b, by) {
  const old = await jobs().findOne({ _id: oid(id) });
  if (!old) throw httpError(404, 'Job not found.');
  const doc = await checkJob(b);
  await jobs().updateOne({ _id: old._id }, { $set: { ...doc, nextRunAt: nextRun(doc.schedule), updatedBy: by, updatedAt: new Date() } });
  return { job: { id: String(old._id), ...doc }, auditNote: `changed backup job "${doc.name}"` };
}

async function removeJob(id, code, by) {
  const old = await jobs().findOne({ _id: oid(id) });
  if (!old) throw httpError(404, 'Job not found.');
  if (await runs().findOne({ jobId: String(old._id), status: 'running' })) throw httpError(409, 'It is running right now — wait for it to finish.');
  if (old.agentId) {
    // Its approved copy (with the destination's secrets) comes off the agent too — that needs its code.
    const a = await agents().get(old.agentId);
    if (a && (a.allow || []).some((e) => e.id === String(old._id))) {
      if (!code) throw httpError(403, 'This job is approved on its server — removing it there needs that agent\'s code.', 'NEEDS_CODE');
      await agents().send(old.agentId, 'remove', { id: String(old._id), code }, { by: by || '?' });
    }
  }
  await jobs().deleteOne({ _id: old._id });
  if (mode() === 'helper') await require('../services/ops').helper('POST', '/backup/forget', { json: { id: String(old._id) } }).catch(() => {});
  return { name: old.name, auditNote: `removed backup job "${old.name}" (its snapshots stay at the destination)` };
}

// -----------------------------------------------------------------------------
// From a job to the runner's spec
// -----------------------------------------------------------------------------
/**
 * A Docker volume → the folder Docker keeps it in (local driver:
 * /var/lib/docker/volumes/<name>/_data), asked of the Docker helper — so a
 * moved Docker data-root still works. The answer must look like a local
 * volume's folder, or the job refuses it (the folder is backed up as ROOT).
 * A volume with a live database is best ALSO dumped by the database's own
 * tool: files copied while it writes can be inconsistent.
 */
async function volumeDir(name) {
  const vessels = require('../services/vessels');
  const why = vessels.unavailable();
  if (why) throw httpError(400, `Volume ${name}: ${why}`);
  const { volumes } = await vessels.helper('GET', '/volumes', { user: 'backups' });
  const v = volumes.find((x) => x.name === name);
  if (!v) throw httpError(400, `There's no Docker volume called ${name} (any more).`);
  const dir = String(v.mountpoint || '');
  if (v.driver !== 'local' || !dir.startsWith('/') || dir.split('/').includes('..') || !dir.endsWith(`/${name}/_data`)) throw httpError(400, `Volume ${name} isn't a local volume Behemoth can back up (driver ${v.driver}).`);
  return dir;
}

/** Sources → { paths, dumps, files } (opening the sites' sealed database URIs). */
async function resolveSources(job) {
  const out = { paths: [], dumps: [], files: [] };
  for (const s of job.sources) {
    if (s.kind === 'behemoth') {
      out.dumps.push({ name: 'behemoth', uri: config.mongoUri });
      out.files.push({ name: 'behemoth.env', from: config.envFile });
      if (fs.existsSync(DATA_DIR)) out.paths.push(fs.realpathSync(DATA_DIR));
    } else if (s.kind === 'site') {
      const site = await require('../sites').internal(s.siteId);
      if (!site) throw httpError(400, 'A site in this job no longer exists.');
      const slug = site.slug || `site-${s.siteId}`;
      if (s.files) out.paths.push(site.root);
      if (s.env && site.envFile) out.files.push({ name: `${slug}.env`, from: site.envFile });
      if (s.database && site.databaseUri) out.dumps.push({ name: slug, uri: site.databaseUri });
    } else if (s.kind === 'path') out.paths.push(s.path);
    else if (s.kind === 'volume') out.paths.push(await volumeDir(s.name));
  }
  // Restores (and restic's cache) are never backed up into themselves.
  const skip = [path.join(workDir(), 'restores'), path.join(workDir(), 'staging', '.restic-cache')];
  return { ...out, paths: [...new Set(out.paths)], skip };
}

async function jobSpec(job) {
  const d = await dests().findOne({ _id: new ObjectId(job.destinationId) });
  if (!d) throw httpError(400, "This job's destination was removed.");
  const src = await resolveSources(job);
  return repoSpec(d, { id: String(job._id), name: job.name, sources: { paths: src.paths, dumps: src.dumps, files: src.files }, excludes: [...job.excludes, ...src.skip], retention: job.retention });
}

// -----------------------------------------------------------------------------
// Jobs on an agent's server (Phase 18b)
// -----------------------------------------------------------------------------
const agents = () => require('../agents');
const agentHash = () => require('../agents/hash');
const AGENT_WORK = '/var/lib/behemoth-backup'; // = agent-go/backup.go backupWork

/**
 * What the AGENT's allow-list stores for a job (= agent-go cleanBackupJob's
 * input): no tool paths — the agent finds its own. JSON round trip: what
 * reaches the agent (undefined values dropped) is what gets fingerprinted.
 */
async function agentPayload(job) {
  const d = await dests().findOne({ _id: new ObjectId(job.destinationId) });
  if (!d) throw httpError(400, "This job's destination was removed.");
  const a = await agents().get(job.agentId);
  if (!a) throw httpError(400, 'Its server (agent) no longer exists.');
  const src = await resolveSources(job);
  const host = String(a.name || 'behemoth').replace(/[^\w.-]/g, '').slice(0, 64) || 'behemoth';
  return JSON.parse(JSON.stringify({ id: String(job._id), name: job.name, host, repo: repoOf(d), sources: { paths: src.paths, dumps: src.dumps, files: src.files }, excludes: job.excludes, retention: job.retention }));
}

/** approved | changed | not_approved, from what the agent reports with every poll. */
async function agentApproval(job) {
  const a = await agents().get(job.agentId);
  if (!a) return 'not_approved';
  return agents().approvalOf(a, String(job._id), agentHash().backupHash(await agentPayload(job))).status;
}

/** A run's JSON lines from the agent (agents/index.js runLog) → the run record. */
async function agentRunLog(agent, b) {
  const r = await runs().findOne({ _id: new ObjectId(String(b.runId)), agentId: String(agent._id), status: 'running' });
  if (!r) return false;
  // One batch = ONE write, in the agent's order (the agent sends batches one after another).
  const lines = [];
  const set = {};
  for (const line of (Array.isArray(b.lines) ? b.lines : []).slice(0, 5000)) {
    let m;
    try {
      m = JSON.parse(String(line).slice(String(line).indexOf('{')));
    } catch {
      lines.push(`${new Date().toISOString()} ${String(line).slice(0, 500)}`);
      continue;
    }
    if (m.t === 'log' || m.t === 'error') lines.push(`${new Date(m.at || Date.now()).toISOString()} ${String(m.msg).slice(0, 500)}`);
    if (m.t === 'progress') set.progress = { pct: m.pct, files: m.files, bytes: m.bytes };
    if (m.t === 'result') set.pendingResult = m;
    if (m.t === 'error') set.pendingError = m.msg;
  }
  if (lines.length || Object.keys(set).length) await runs().updateOne({ _id: r._id }, { ...(lines.length ? { $push: { lines: { $each: lines, $slice: -MAX_LINES } } } : {}), ...(Object.keys(set).length ? { $set: set } : {}) });
  if (b.done) {
    const job = await jobs().findOne({ _id: new ObjectId(r.jobId) });
    const fresh = await runs().findOne({ _id: r._id });
    const ok = b.status === 'success' && !fresh.pendingError;
    if (job) await finishRun(r._id, job, r.op, ok ? { ok: true, result: fresh.pendingResult || null } : { ok: false, error: fresh.pendingError || `the run failed (exit ${b.exitCode ?? '?'})` });
  }
  return true;
}

/** The tools on an agent's server (or null when it can't be asked). */
async function agentTools(agentId) {
  return agents()
    .send(agentId, 'backup.status', {}, { by: 'backups', timeoutMs: 10_000 })
    .catch(() => null);
}

/** What the ROOT allow-list stores for a job (helper mode) — and its fingerprint. */
async function approvalPayload(job) {
  const spec = await jobSpec(job);
  const { bins: _b, stagingRoot: _s, restoreRoot: _r, ...rest } = spec; // eslint-disable-line no-unused-vars
  return rest;
}
const fingerprint = (payload) => crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);

// -----------------------------------------------------------------------------
// Runs
// -----------------------------------------------------------------------------
const bus = () => require('../soc/bus');

async function finishRun(runId, job, op, res) {
  const status = res.ok ? 'success' : 'failed';
  const now = new Date();
  await runs().updateOne({ _id: runId }, { $set: { status, finishedAt: now, result: res.result || null, error: res.error || null, progress: null } });
  const ctx = { jobId: String(job._id), job: job.name, runId: String(runId), op, status, error: res.error || null, result: res.result || null };
  if (op === 'backup') {
    await jobs().updateOne({ _id: job._id }, { $set: { lastRun: { at: now, ok: res.ok, error: res.error || null, snapshot: res.result?.snapshot || null, added: res.result?.added ?? null, partial: Boolean(res.result?.partial) } } });
    bus().publish(res.ok ? 'backup.done' : 'backup.failed', ctx);
    // The monthly proof: a test restore after a good backup, when due.
    if (res.ok && (!job.lastTest?.at || now - new Date(job.lastTest.at) > TEST_EVERY_MS)) startRun(String(job._id), 'test', { by: 'schedule' }).catch((err) => log.warn(`Test restore for ${job.name}: ${err.message}`));
  }
  if (op === 'test') {
    await jobs().updateOne({ _id: job._id }, { $set: { lastTest: { at: now, ok: res.ok, error: res.error || null, snapshot: res.result?.snapshot || null, files: res.result?.files ?? null, dumps: res.result?.dumps || [] } } });
    bus().publish('backup.test', ctx);
  }
  if (op === 'restore') bus().publish(res.ok ? 'backup.restored' : 'backup.failed', ctx);
  log.info(`Backup ${op} of "${job.name}": ${status}${res.error ? ` — ${res.error}` : ''}`);
}

/** Record an event line / progress on a run (throttled writes). */
function recorder(runId) {
  let lines = [];
  let progress = null;
  let last = 0;
  const flush = async () => {
    const l = lines;
    lines = [];
    if (!l.length && !progress) return; // nothing new
    await runs().updateOne({ _id: runId }, { ...(l.length ? { $push: { lines: { $each: l, $slice: -MAX_LINES } } } : {}), ...(progress ? { $set: { progress } } : {}) });
  };
  return {
    on(m) {
      if (m.t === 'log' || m.t === 'error') lines.push(`${new Date(m.at || Date.now()).toISOString()} ${m.msg}`);
      if (m.t === 'progress') progress = { pct: m.pct, files: m.files, bytes: m.bytes };
      if (Date.now() - last > 2000) {
        last = Date.now();
        flush().catch(() => {});
      }
    },
    flush,
  };
}

/**
 * Start a run: op = backup | test | restore | unlock. → the run record.
 * Backups / restores go to the ROOT helper in helper mode (see the header).
 */
async function startRun(jobId, op, { by, restore, code } = {}) {
  const job = await jobs().findOne({ _id: oid(jobId, 'Job not found.') });
  if (!job) throw httpError(404, 'Job not found.');
  if (await runs().findOne({ jobId: String(job._id), status: 'running' })) throw httpError(409, 'This job is already running.', 'BUSY');
  if (!job.agentId) needTools(op === 'backup' ? ['restic', 'rclone', ...(job.sources.some((s) => s.kind === 'behemoth' || s.database) ? ['mongodump'] : [])] : ['restic', 'rclone']);
  const runDoc = { jobId: String(job._id), job: job.name, op, status: 'running', startedAt: new Date(), by: by || 'schedule', lines: [], ...(restore ? { restore } : {}) };
  const ins = await runs().insertOne(runDoc);
  const runId = ins.insertedId;
  const rootOp = mode() === 'helper' && (op === 'backup' || op === 'restore');

  if (job.agentId) {
    // On the agent's server: it runs its APPROVED copy of the job (restores: its code).
    try {
      const r = await agents().send(job.agentId, 'backup.run', { id: String(job._id), op, runId: String(runId), ...(restore ? { restore } : {}), ...(code ? { code } : {}) }, { by: by || 'schedule' });
      await runs().updateOne({ _id: runId }, { $set: { agentId: job.agentId, agentUnit: r.unit } });
    } catch (err) {
      await finishRun(runId, job, op, { ok: false, error: err.message });
      throw err;
    }
    return runs().findOne({ _id: runId });
  }

  if (rootOp) {
    // The ROOT helper runs the APPROVED job from its allow-list.
    try {
      const ops = require('../services/ops');
      const payload = await approvalPayload(job);
      const r = await ops.helper('POST', '/backup/start', { json: { id: String(job._id), op, fingerprint: fingerprint(payload), restore, code }, user: by });
      await runs().updateOne({ _id: runId }, { $set: { unit: r.unit } });
    } catch (err) {
      await finishRun(runId, job, op, { ok: false, error: err.message });
      throw err;
    }
    return runs().findOne({ _id: runId });
  }

  // Direct: spawn the runner here, finish in the background.
  const spec = await jobSpec(job);
  if (op === 'restore') spec.restore = restore; // the runner picks the folder (a new one, or / in place)
  const rec = recorder(runId);
  runDirect(op, spec, (m) => rec.on(m))
    .then(async (res) => {
      await rec.flush();
      await finishRun(runId, job, op, res);
    })
    .catch((err) => log.error(`Backup run: ${err.message}`));
  return runs().findOne({ _id: runId });
}

/** A run with its lines; a root run still going → read the helper's journal first. */
async function getRun(id) {
  const r = await runs().findOne({ _id: oid(id, 'Run not found.') });
  if (!r) throw httpError(404, 'Run not found.');
  if (r.status === 'running' && r.unit) await pollHelperRun(r);
  return runs().findOne({ _id: r._id });
}

/** helper mode: a root run's journal → its record (JSON lines like direct mode). */
async function pollHelperRun(r) {
  const ops = require('../services/ops');
  let j;
  try {
    j = await ops.helper('GET', '/job', { query: { unit: r.unit } });
  } catch {
    return;
  }
  const rec = recorder(r._id);
  let result = null;
  let error = null;
  for (const line of j.lines || []) {
    const text = typeof line === 'string' ? line : line.text || '';
    let m;
    try {
      m = JSON.parse(text.slice(text.indexOf('{')));
    } catch {
      continue;
    }
    if (m.t === 'result') result = m;
    if (m.t === 'error') error = m.msg;
  }
  // Lines are replaced (the journal holds them all), not appended.
  await runs().updateOne({ _id: r._id }, { $set: { lines: (j.lines || []).slice(-MAX_LINES).map((l) => (typeof l === 'string' ? l : l.text)) } });
  if (j.done) {
    const job = await jobs().findOne({ _id: new ObjectId(r.jobId) });
    await rec.flush();
    if (job) await finishRun(r._id, job, r.op, j.ok && !error ? { ok: true, result } : { ok: false, error: error || 'the run failed' });
  }
}

/** Snapshots of a job (read-only — Behemoth asks the repository itself). */
async function snapshots(jobId) {
  const job = await jobs().findOne({ _id: oid(jobId, 'Job not found.') });
  if (!job) throw httpError(404, 'Job not found.');
  if (job.agentId) {
    // Asked of the agent: the repository's secrets are on ITS allow-list.
    const r = await agents().send(job.agentId, 'backup.snapshots', { id: String(job._id) }, { by: 'backups', timeoutMs: 120_000 });
    const src = await resolveSources(job);
    return { snapshots: r.snapshots || [], databases: src.dumps.map((d) => d.name) };
  }
  needTools(['restic', 'rclone']);
  const spec = await jobSpec(job);
  const r = await runDirect('snapshots', spec);
  if (!r.ok) throw httpError(502, r.error);
  // Which database dumps a snapshot can restore (from the job — the same names).
  const src = await resolveSources(job);
  return { snapshots: r.result?.snapshots || [], databases: src.dumps.map((d) => d.name) };
}

/** Restore: { snapshot, files: 'none' | 'new' | 'inplace', databases: [{ name, mode }] }. */
async function restore(jobId, b, by) {
  const snapshot = String(b.snapshot || '');
  if (!/^[0-9a-f]{8,64}$/.test(snapshot)) throw httpError(400, 'Pick a snapshot.');
  const files = ['none', 'new', 'inplace'].includes(b.files) ? b.files : 'new';
  const databases = (Array.isArray(b.databases) ? b.databases : []).map((d) => ({ name: String(d.name || ''), mode: d.mode === 'replace' ? 'replace' : 'new' })).filter((d) => /^[\w.-]{1,80}$/.test(d.name));
  if (files === 'none' && !databases.length) throw httpError(400, 'Pick what to restore: files, databases or both.');
  // Databases only: still restore the snapshot's staging part (it holds the dumps), into a new folder.
  const restoreSpec = { snapshot, inPlace: files === 'inplace', onlyDatabases: files === 'none', databases };
  const run = await startRun(jobId, 'restore', { by, restore: restoreSpec, code: b.code });
  return { run, auditNote: `restore of snapshot ${snapshot}: files ${files}${databases.length ? `, databases ${databases.map((d) => `${d.name} (${d.mode})`).join(', ')}` : ''}` };
}

// -----------------------------------------------------------------------------
// helper mode: approvals + tools
// -----------------------------------------------------------------------------
async function approvals() {
  if (mode() !== 'helper') return null;
  try {
    const r = await require('../services/ops').helper('GET', '/backup/jobs');
    return new Map((r.jobs || []).map((j) => [j.id, j]));
  } catch {
    return new Map();
  }
}

async function approve(jobId, code, by) {
  const j0 = await jobs().findOne({ _id: oid(jobId, 'Job not found.') });
  if (j0?.agentId) {
    // Onto the AGENT's allow-list, with its code (agent-go/backup.go checks it again).
    const payload = await agentPayload(j0);
    const r = await agents().send(j0.agentId, 'approve', { entry: { kind: 'backup', id: String(j0._id), name: j0.name, job: payload }, code }, { by });
    // Take the agent's answer now (its next poll confirms it).
    const ac = col('agents');
    await ac.updateOne({ _id: new ObjectId(j0.agentId) }, { $pull: { allow: { id: String(j0._id) } } });
    await ac.updateOne({ _id: new ObjectId(j0.agentId) }, { $push: { allow: { id: String(j0._id), kind: 'backup', name: j0.name, hash: String(r?.hash || ''), approvedBy: `behemoth:${by}`, approvedAt: new Date().toISOString() } } });
    return { name: j0.name, auditNote: `approved backup job "${j0.name}" on its server (agent)` };
  }
  if (mode() !== 'helper') throw httpError(400, 'Approvals are for a real server (the root ops helper) — here jobs run as Behemoth itself.');
  const job = await jobs().findOne({ _id: oid(jobId, 'Job not found.') });
  if (!job) throw httpError(404, 'Job not found.');
  const payload = await approvalPayload(job);
  await require('../services/ops').helper('POST', '/backup/approve', { json: { code, job: payload, fingerprint: fingerprint(payload) }, user: by });
  return { name: job.name, auditNote: `approved backup job "${job.name}" on the server` };
}

async function installTools(code, by, agentId) {
  if (agentId) {
    const r = await agents().send(agentId, 'backup.tools', { code }, { by, timeoutMs: 600_000 });
    return { ...r, auditNote: `installed the backup tools on agent ${agentId}` };
  }
  if (mode() !== 'helper') throw httpError(400, 'Here (development / Docker) the tools come with the system: Homebrew (brew install restic rclone mongodb-database-tools) or the Docker image.');
  const r = await require('../services/ops').helper('POST', '/backup/install-tools', { json: { code }, user: by });
  return { ...r, auditNote: 'installed the backup tools (restic, rclone, mongodump)' };
}

// -----------------------------------------------------------------------------
// The app's overview
// -----------------------------------------------------------------------------
async function overview() {
  const [ds, js, rs, ap] = await Promise.all([dests().find({}).sort({ name: 1 }).toArray(), jobs().find({}).sort({ name: 1 }).toArray(), runs().find({}, { projection: { lines: 0 } }).sort({ startedAt: -1 }).limit(40).toArray(), approvals()]);
  const jobsOut = [];
  for (const j of js) {
    let approval = null;
    if (j.agentId) approval = await agentApproval(j).catch(() => 'not_approved');
    else if (ap) {
      let fp = null;
      try {
        fp = fingerprint(await approvalPayload(j));
      } catch {
        /* a broken job (site removed…) */
      }
      const a = ap.get(String(j._id));
      approval = !a ? 'not_approved' : a.fingerprint === fp ? 'approved' : 'changed';
    }
    jobsOut.push({ id: String(j._id), name: j.name, agentId: j.agentId || null, destinationId: j.destinationId, sources: j.sources, excludes: j.excludes, schedule: j.schedule, retention: j.retention, enabled: j.enabled !== false, nextRunAt: j.nextRunAt || null, lastRun: j.lastRun || null, lastTest: j.lastTest || null, approval, running: rs.some((r) => r.jobId === String(j._id) && r.status === 'running') });
  }
  // The agent servers jobs run on (Phase 18b): name, online, their tools.
  const agentServers = {};
  for (const id of [...new Set(js.map((j) => j.agentId).filter(Boolean))]) {
    const a = await agents()
      .get(id)
      .catch(() => null);
    agentServers[id] = { name: a?.name || '(removed agent)', online: Boolean(a?.online), tools: a?.online ? await agentTools(id) : null };
  }
  return {
    mode: mode(),
    tools: toolStatus(),
    agentServers,
    types: Object.fromEntries(Object.entries(TYPES).map(([k, t]) => [k, { label: t.label, hint: t.hint, fields: t.fields, presets: t.presets || null }])),
    destinations: ds.map(publicDest),
    jobs: jobsOut,
    runs: rs.map((r) => ({ id: String(r._id), jobId: r.jobId, job: r.job, op: r.op, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt || null, result: r.result || null, error: r.error || null, progress: r.progress || null, by: r.by })),
  };
}

// -----------------------------------------------------------------------------
// The scheduler (started / stopped by the App Store switch)
// -----------------------------------------------------------------------------
let timer = null;
async function tick() {
  const now = new Date();
  const due = await jobs()
    .find({ enabled: { $ne: false }, nextRunAt: { $ne: null, $lte: now } })
    .toArray();
  for (const j of due) {
    await jobs().updateOne({ _id: j._id }, { $set: { nextRunAt: nextRun(j.schedule, now) } });
    if (j.agentId) {
      if ((await agentApproval(j).catch(() => 'not_approved')) !== 'approved') {
        bus().publish('backup.failed', { jobId: String(j._id), job: j.name, op: 'backup', status: 'failed', error: 'not approved on its server (Backups → Approve, with that agent\'s code)' });
        continue;
      }
    } else if (mode() === 'helper') {
      const a = (await approvals())?.get(String(j._id));
      if (!a || a.fingerprint !== fingerprint(await approvalPayload(j).catch(() => ({})))) {
        bus().publish('backup.failed', { jobId: String(j._id), job: j.name, op: 'backup', status: 'failed', error: 'not approved on the server (Backups → Approve)' });
        continue;
      }
    }
    startRun(String(j._id), 'backup', { by: 'schedule' }).catch((err) => log.warn(`Scheduled backup "${j.name}": ${err.message}`));
  }
  // Root runs nobody is watching still need finishing.
  for (const r of await runs().find({ status: 'running', unit: { $exists: true } }).limit(10).toArray()) await pollHelperRun(r).catch(() => {});
}

async function start() {
  await runs().createIndex({ jobId: 1, startedAt: -1 });
  await runs().createIndex({ startedAt: 1 }, { expireAfterSeconds: 180 * 86400 });
  // A run left "running" by a Behemoth restart (direct mode) can't finish any more.
  // (An agent's run carries on without Behemoth — it reports when it's done.)
  await runs().updateMany({ status: 'running', unit: { $exists: false }, agentId: { $exists: false } }, { $set: { status: 'failed', error: 'Behemoth restarted during the run', finishedAt: new Date() } });
  if (!timer) timer = setInterval(() => tick().catch((err) => log.warn(`Backups tick: ${err.message}`)), 60_000);
  timer.unref();
}
function stop() {
  clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, tick, overview, volumeDir, agentRunLog, agentTools, agentPayload, createDest, updateDest, removeDest, createJob, updateJob, removeJob, startRun, getRun, snapshots, restore, approve, installTools, nextRun, newRecoveryKey, toolStatus };
