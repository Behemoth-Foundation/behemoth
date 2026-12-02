#!/usr/bin/env node
/**
 * =============================================================================
 * ops-helper/backup.js — The backup RUNNER (restic + rclone + mongodump)
 * =============================================================================
 * One small program does every backup operation, so there is ONE way it's
 * done, whoever runs it:
 *   - Behemoth itself (development, Docker): spawned as Behemoth's own
 *     user, the job SPEC on stdin (server/src/backups/runner.js);
 *   - the root ops helper (a real server): run as root inside a transient
 *     systemd unit, the spec read from the ROOT allow-list
 *     (/etc/behemoth/backup-jobs.d/<id>.json, mode 600) — so a taken-over
 *     Behemoth can only run jobs a person approved with a server code.
 *
 *   node backup.js <op>               spec as JSON on stdin
 *   node backup.js <op> --job <id>    spec from the allow-list (root)
 *     op: init | backup | snapshots | restore | test | unlock
 *
 * OUTPUT: one JSON object per line on stdout — { t: 'log', msg } ·
 * { t: 'progress', pct, files, bytes } · { t: 'result', … } · { t: 'error',
 * msg }. Exit 0 = done, 1 = failed. (A systemd unit's journal keeps them;
 * Behemoth reads them back either way.)
 *
 * THE SPEC:
 *   { id, name, host,
 *     bins: { restic, rclone, mongodump },
 *     repo: { url, env: {…}, password, obscure: [env names rclone must
 *             obscure first] },
 *     sources: { paths: [abs paths], dumps: [{ name, uri }], files: [{ name,
 *                from }] }, excludes: [patterns],
 *     retention: { hourly, daily, weekly, monthly },
 *     stagingRoot, restoreRoot,
 *     restore: { snapshot, inPlace (→ back to the original paths: target /)
 *                or a new folder under restoreRoot, onlyDatabases (restore
 *                just the dumps), include: [],
 *                databases: [{ name, mode: 'new' | 'replace' }] } }
 *   (the database's URI — it holds a password — always comes from the job's
 *   own sources.dumps, never from the restore request)
 *   bins also needs mongorestore for a database restore.
 * DATABASE RESTORE (after the files, from the snapshot's db/<name>.archive.gz):
 *   new      into "<db>_restored_<YYYYMMDDHHmm>" — the live one is untouched
 *   replace  mongorestore --drop: the live collections are REPLACED
 * SECRETS never go on a command line (other users can read those in `ps`):
 * the repository password is RESTIC_PASSWORD, credentials are env vars,
 * a database URI goes into a 600 --config file, rclone obscure reads stdin.
 *
 * WHAT A BACKUP CONTAINS: the source paths as they are, plus a staging folder
 * (<stagingRoot>/<job id>/ — the same path every run, so restic de-duplicates
 * it) holding:  db/<name>.archive.gz (mongodump --archive --gzip),
 * files/<name> (single files copied in, e.g. Behemoth's own .env) and
 * meta.json (what's what — restores read it). After the backup:
 * restic forget --prune with the job's retention.
 *
 * TEST (the monthly proof): restic check (5 % of the data re-read), then the
 * latest snapshot restored to a temporary folder, every database archive
 * gunzipped and checked for the mongodump archive magic number, file count
 * compared with the snapshot — then the folder is deleted.
 * =============================================================================
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const JOBS_DIR = process.env.BACKUP_JOBS_DIR || '/etc/behemoth/backup-jobs.d';
const SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin';
const ARCHIVE_MAGIC = 0x8199e26d; // mongodump --archive files start with it (little-endian)

const out = (o) => process.stdout.write(`${JSON.stringify({ ...o, at: Date.now() })}\n`);
const say = (msg) => out({ t: 'log', msg });
class Fail extends Error {}

// -----------------------------------------------------------------------------
// Running a program (no shell; env only; lines streamed)
// -----------------------------------------------------------------------------
function run(bin, args, { env = {}, input, onLine, quiet = false } = {}) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { env: { PATH: SAFE_PATH, HOME: os.tmpdir(), LANG: 'C', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let buf = '';
    p.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      stdout += s.length + stdout.length > 64 * 1024 * 1024 ? '' : s;
      if (!onLine) return;
      buf += s;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    p.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      if (!quiet) for (const l of d.toString('utf8').split('\n')) if (l.trim()) say(l.trim().slice(0, 500));
    });
    p.on('error', (err) => resolve({ ok: false, code: -1, stdout, stderr: err.message }));
    p.on('close', (code) => {
      if (onLine && buf) onLine(buf);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
    if (input !== undefined) p.stdin.end(input);
    else p.stdin.end();
  });
}

// -----------------------------------------------------------------------------
// restic with this spec's repository
// -----------------------------------------------------------------------------
async function resticEnv(spec) {
  const env = { ...(spec.repo.env || {}), RESTIC_REPOSITORY: spec.repo.url, RESTIC_PASSWORD: spec.repo.password, RESTIC_CACHE_DIR: path.join(spec.stagingRoot, '.restic-cache'), RESTIC_PROGRESS_FPS: '0.2' };
  // rclone wants some secrets "obscured" (its own reversible encoding).
  for (const k of spec.repo.obscure || []) {
    if (!env[k]) continue;
    const r = await run(spec.bins.rclone, ['obscure', '-'], { input: env[k], quiet: true });
    if (!r.ok) throw new Fail(`rclone obscure failed: ${r.stderr.trim().slice(0, 200)}`);
    env[k] = r.stdout.trim();
  }
  return env;
}

const rcloneArgs = (spec) => (spec.repo.url.startsWith('rclone:') ? ['-o', `rclone.program=${spec.bins.rclone}`] : []);

async function restic(spec, args, opts = {}) {
  const env = await resticEnv(spec);
  return run(spec.bins.restic, [...rcloneArgs(spec), ...args], { ...opts, env });
}

const tag = (spec) => `bhm-job:${spec.id}`;

/** restic's message for a repository that is locked by a run that died → a clearer one. */
function why(r, what) {
  const e = r.stderr.trim();
  if (/repository is already locked/i.test(e)) return `${what}: the repository is locked by another run (if none is running, use "Unlock").`;
  if (/wrong password|no key found/i.test(e)) return `${what}: wrong recovery key for this repository.`;
  if (/Is there a repository at the following location|unable to open config file|repository does not exist/i.test(e)) return `${what}: no backup repository there yet.`;
  return `${what} failed: ${e.split('\n').slice(-3).join(' ').slice(0, 400)}`;
}

// -----------------------------------------------------------------------------
// Operations
// -----------------------------------------------------------------------------
/**
 * A FOLDER repository is made — and later read (snapshots, test restores) —
 * by Behemoth's own user, while backups run as ROOT (they read any file).
 * restic writes its files 0400, so root's files were unreadable for Behemoth
 * ("the repository index is damaged"). restic gives new files the GROUP
 * permissions of the repository's config file: config 0440 + every folder
 * setgid (new files keep the folder's group) → root's files come out
 * root:<Behemoth's group> 0440, readable by Behemoth — no chown by root
 * anywhere. Runs as the repository's owner (never follows symlinks).
 * (Found by the tutorial recording, 2026-12-02.)
 */
function shareFolderRepo(dir) {
  fs.chmodSync(path.join(dir, 'config'), 0o440);
  const walk = (d) => {
    fs.chmodSync(d, 0o2750);
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(d, e.name));
  };
  walk(dir);
}

async function opInit(spec) {
  const folder = spec.repo.url.startsWith('/') ? spec.repo.url : null;
  // Already a repository (e.g. reconnecting after a rebuild)? Check the key.
  const probe = await restic(spec, ['cat', 'config'], { quiet: true });
  if (probe.ok) {
    if (folder && process.getuid?.() === fs.statSync(path.join(folder, 'config')).uid) shareFolderRepo(folder);
    return out({ t: 'result', existed: true });
  }
  if (!/does not exist|unable to open config|Is there a repository/i.test(probe.stderr)) throw new Fail(why(probe, 'Checking the repository'));
  const r = await restic(spec, ['init']);
  if (!r.ok) throw new Fail(why(r, 'Creating the repository'));
  if (folder) shareFolderRepo(folder);
  out({ t: 'result', existed: false });
}

/** Dumps + copied files into the job's staging folder (always the same path). */
async function stage(spec) {
  const dir = path.join(spec.stagingRoot, spec.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'db'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  const meta = { job: spec.id, name: spec.name, at: new Date().toISOString(), dumps: [], files: [], paths: spec.sources.paths || [] };
  for (const d of spec.sources.dumps || []) {
    say(`Dumping database "${d.name}"…`);
    const cfg = path.join(dir, `.${d.name}.mongo.yaml`);
    fs.writeFileSync(cfg, `uri: ${JSON.stringify(d.uri)}\n`, { mode: 0o600 });
    const file = path.join(dir, 'db', `${d.name}.archive.gz`);
    const r = await run(spec.bins.mongodump, [`--config=${cfg}`, `--archive=${file}`, '--gzip', '--quiet']);
    fs.rmSync(cfg, { force: true });
    if (!r.ok) throw new Fail(`mongodump of "${d.name}" failed: ${r.stderr.trim().slice(-300)}`);
    let db = null;
    try {
      db = new URL(d.uri.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.replace(/^\//, '') || null;
    } catch {
      /* no database name in the URI */
    }
    meta.dumps.push({ name: d.name, file: `db/${d.name}.archive.gz`, db, bytes: fs.statSync(file).size });
  }
  for (const f of spec.sources.files || []) {
    try {
      fs.copyFileSync(f.from, path.join(dir, 'files', f.name));
      fs.chmodSync(path.join(dir, 'files', f.name), 0o600);
      meta.files.push({ name: f.name, from: f.from });
    } catch (err) {
      throw new Fail(`Couldn't copy ${f.from}: ${err.message}`);
    }
  }
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  return dir;
}

async function opBackup(spec) {
  const started = Date.now();
  const staged = await stage(spec);
  const paths = [...(spec.sources.paths || []), staged];
  for (const p of spec.sources.paths || []) if (!fs.existsSync(p)) throw new Fail(`${p} doesn't exist (any more).`);
  let summary = null;
  const args = ['backup', '--json', '--host', spec.host || 'behemoth', '--tag', 'behemoth', '--tag', tag(spec), '--exclude-caches', ...(spec.excludes || []).flatMap((e) => ['--exclude', e]), ...paths];
  say(`Backing up ${paths.length} location(s)…`);
  const r = await restic(spec, args, {
    onLine: (l) => {
      let m;
      try {
        m = JSON.parse(l);
      } catch {
        return;
      }
      if (m.message_type === 'status') out({ t: 'progress', pct: Math.round((m.percent_done || 0) * 100), files: m.files_done || 0, bytes: m.bytes_done || 0 });
      else if (m.message_type === 'summary') summary = m;
      else if (m.message_type === 'error') say(`warning: ${m.error?.message || JSON.stringify(m.error)} (${m.item || ''})`.slice(0, 400));
    },
  });
  fs.rmSync(staged, { recursive: true, force: true });
  // restic exit 3 = "some files couldn't be read" — a snapshot WAS made.
  if (!r.ok && !(r.code === 3 && summary)) throw new Fail(why(r, 'The backup'));
  const keep = spec.retention || {};
  const forgetArgs = Object.entries({ '--keep-hourly': keep.hourly, '--keep-daily': keep.daily, '--keep-weekly': keep.weekly, '--keep-monthly': keep.monthly }).filter(([, v]) => Number(v) > 0).flatMap(([k, v]) => [k, String(Math.round(v))]);
  let pruned = null;
  if (forgetArgs.length) {
    say('Applying the retention policy (forget --prune)…');
    const f = await restic(spec, ['forget', '--json', '--tag', tag(spec), '--group-by', 'tags', ...forgetArgs, '--prune'], { quiet: true });
    if (!f.ok) say(`warning: ${why(f, 'Forget / prune')}`);
    else {
      try {
        pruned = JSON.parse(f.stdout.split('\n').find((l) => l.startsWith('[')) || '[]').reduce((n, g) => n + (g.remove?.length || 0), 0);
      } catch {
        /* not fatal */
      }
    }
  }
  out({
    t: 'result',
    snapshot: summary?.snapshot_id?.slice(0, 8) || null,
    filesNew: summary?.files_new ?? null,
    filesChanged: summary?.files_changed ?? null,
    files: summary?.total_files_processed ?? null,
    bytes: summary?.total_bytes_processed ?? null,
    added: summary?.data_added ?? null,
    partial: r.code === 3,
    removed: pruned,
    seconds: Math.round((Date.now() - started) / 1000),
  });
}

async function snapshots(spec) {
  const r = await restic(spec, ['snapshots', '--json', '--tag', tag(spec)], { quiet: true });
  if (!r.ok) throw new Fail(why(r, 'Listing snapshots'));
  return (JSON.parse(r.stdout || '[]') || []).map((s) => ({ id: s.short_id || s.id.slice(0, 8), time: s.time, paths: s.paths, files: s.summary?.total_files_processed ?? null, bytes: s.summary?.total_bytes_processed ?? null })).sort((a, b) => new Date(b.time) - new Date(a.time));
}

async function opSnapshots(spec) {
  out({ t: 'result', snapshots: await snapshots(spec) });
}

async function opRestore(spec) {
  const r0 = spec.restore || {};
  if (!/^[0-9a-f]{8,64}$|^latest$/.test(String(r0.snapshot || ''))) throw new Fail('Pick a snapshot.');
  // In place = back where everything came from; otherwise a new, dated folder.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = r0.inPlace ? '/' : String(r0.target || path.join(spec.restoreRoot, `${stamp}-${spec.id}`));
  if (!target.startsWith('/')) throw new Fail('The restore target must be an absolute path.');
  const include = r0.onlyDatabases ? [path.join(spec.stagingRoot, spec.id)] : r0.include || [];
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  say(`Restoring ${r0.snapshot} to ${target}…`);
  const args = ['restore', r0.snapshot === 'latest' ? 'latest' : r0.snapshot, '--target', target, ...(r0.snapshot === 'latest' ? ['--tag', tag(spec)] : []), ...include.flatMap((i) => ['--include', i]), '--json'];
  let summary = null;
  const r = await restic(spec, args, {
    onLine: (l) => {
      try {
        const m = JSON.parse(l);
        if (m.message_type === 'status') out({ t: 'progress', pct: Math.round((m.percent_done || 0) * 100), files: m.files_restored || 0, bytes: m.bytes_restored || 0 });
        if (m.message_type === 'summary') summary = m;
      } catch {
        /* not JSON */
      }
    },
  });
  if (!r.ok) throw new Fail(why(r, 'The restore'));
  // Databases from the restored archives.
  const restoredDbs = [];
  const staged = path.join(target, spec.stagingRoot, spec.id);
  let meta = null;
  if ((r0.databases || []).length) {
    try {
      meta = JSON.parse(fs.readFileSync(path.join(staged, 'meta.json'), 'utf8'));
    } catch {
      throw new Fail('This snapshot has no database dumps (no meta.json).');
    }
  }
  for (const want of r0.databases || []) {
    const d = (meta.dumps || []).find((x) => x.name === want.name);
    if (!d) throw new Fail(`No dump called "${want.name}" in this snapshot.`);
    const file = path.join(staged, d.file);
    const cfg = path.join(staged, `.${d.name}.restore.yaml`);
    const uri = (spec.sources.dumps || []).find((x) => x.name === d.name)?.uri;
    if (!uri) throw new Fail(`The job no longer has the database "${d.name}" — can't restore it.`);
    fs.writeFileSync(cfg, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
    const into = want.mode === 'replace' ? d.db : `${d.db}_restored_${stamp}`;
    const args = [`--config=${cfg}`, `--archive=${file}`, '--gzip', '--quiet', ...(want.mode === 'replace' ? ['--drop'] : [`--nsFrom=${d.db}.*`, `--nsTo=${into}.*`])];
    say(`Restoring database "${d.name}" ${want.mode === 'replace' ? `over ${d.db} (replace)` : `into ${into}`}…`);
    const m = await run(spec.bins.mongorestore, args);
    fs.rmSync(cfg, { force: true });
    if (!m.ok) throw new Fail(`mongorestore of "${d.name}" failed: ${m.stderr.trim().slice(-300)}`);
    restoredDbs.push({ name: d.name, into, mode: want.mode });
  }
  out({ t: 'result', target, databases: restoredDbs, files: summary?.files_restored ?? summary?.total_files ?? null, bytes: summary?.bytes_restored ?? summary?.total_bytes ?? null });
}

/** Is this a readable mongodump archive (gzip OK + the archive magic)? */
function checkArchive(file) {
  return new Promise((resolve) => {
    const gun = zlib.createGunzip();
    let first = null;
    let size = 0;
    gun.on('data', (d) => {
      if (!first) first = Buffer.from(d.subarray(0, 4));
      size += d.length;
    });
    gun.on('end', () => resolve(first && first.length === 4 && first.readUInt32LE(0) === ARCHIVE_MAGIC ? { ok: true, bytes: size } : { ok: false, error: 'not a mongodump archive' }));
    gun.on('error', (err) => resolve({ ok: false, error: err.message }));
    fs.createReadStream(file).on('error', (err) => resolve({ ok: false, error: err.message })).pipe(gun);
  });
}

function countFiles(dir) {
  let n = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else n += 1;
    }
  };
  walk(dir);
  return n;
}

/**
 * Where the job's staging folder was when THIS snapshot was made. Not always
 * spec.stagingRoot: on a real server backups run as ROOT (staging under
 * /var/lib/behemoth-backup) while the monthly test runs as Behemoth's own user
 * (staging under its backup-work folder) — so look for "<…>/staging/<job id>"
 * among the paths restic recorded, and fall back to our own staging root.
 */
function stagedPath(spec, snapPaths) {
  const recorded = (snapPaths || []).find((p) => path.basename(p) === spec.id && path.basename(path.dirname(p)) === 'staging');
  return recorded || path.join(spec.stagingRoot, spec.id);
}

async function opTest(spec) {
  const started = Date.now();
  say('Checking the repository (re-reading 5 % of the data)…');
  const c = await restic(spec, ['check', '--read-data-subset=5%'], { quiet: true });
  if (!c.ok) throw new Fail(why(c, 'The repository check'));
  const list = await snapshots(spec);
  if (!list.length) throw new Fail('No snapshot to test yet — run a backup first.');
  const snap = list[0];
  const target = fs.mkdtempSync(path.join(spec.restoreRoot, `.test-${spec.id}-`));
  try {
    say(`Test-restoring snapshot ${snap.id} (${new Date(snap.time).toISOString()})…`);
    const r = await restic(spec, ['restore', snap.id, '--target', target], { quiet: true });
    if (!r.ok) throw new Fail(why(r, 'The test restore'));
    const restoredFiles = countFiles(target);
    // The staging folder inside the restore: meta.json → each database archive.
    const stagedRel = stagedPath(spec, snap.paths);
    const meta = JSON.parse(fs.readFileSync(path.join(target, stagedRel, 'meta.json'), 'utf8'));
    const dumps = [];
    for (const d of meta.dumps || []) {
      const res = await checkArchive(path.join(target, stagedRel, d.file));
      if (!res.ok) throw new Fail(`The database archive "${d.name}" in the backup is damaged: ${res.error}`);
      dumps.push({ name: d.name, bytes: res.bytes });
    }
    out({ t: 'result', snapshot: snap.id, snapshotTime: snap.time, files: restoredFiles, expectedFiles: snap.files, dumps, seconds: Math.round((Date.now() - started) / 1000) });
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

async function opUnlock(spec) {
  const r = await restic(spec, ['unlock'], { quiet: true });
  if (!r.ok) throw new Fail(why(r, 'Unlock'));
  out({ t: 'result', unlocked: true });
}

const OPS = { init: opInit, backup: opBackup, snapshots: opSnapshots, restore: opRestore, test: opTest, unlock: opUnlock };

// -----------------------------------------------------------------------------
// Entry
// -----------------------------------------------------------------------------
function readStdin() {
  return new Promise((resolve) => {
    let s = '';
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => resolve(s));
  });
}

async function main() {
  const op = process.argv[2];
  if (!OPS[op]) throw new Fail(`Unknown operation "${op}".`);
  let spec;
  const j = process.argv.indexOf('--job');
  if (j > 0) {
    const id = String(process.argv[j + 1] || '');
    if (!/^[0-9a-f]{24}$/.test(id)) throw new Fail('Bad job id.');
    spec = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, `${id}.json`), 'utf8'));
    // Restores carry WHAT to restore (not secrets) in BHM_RESTORE — the job
    // itself, with its secrets, comes from the root allow-list on disk.
    if (op === 'restore') spec.restore = JSON.parse(process.env.BHM_RESTORE || '{}');
  } else spec = JSON.parse(await readStdin());
  fs.mkdirSync(spec.stagingRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(spec.restoreRoot, { recursive: true, mode: 0o700 });
  // The real paths (e.g. macOS /tmp → /private/tmp): restic records real
  // paths, and test restores look the staging folder up by its path.
  spec.stagingRoot = fs.realpathSync(spec.stagingRoot);
  spec.restoreRoot = fs.realpathSync(spec.restoreRoot);
  await OPS[op](spec);
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (err) => {
      out({ t: 'error', msg: err instanceof Fail ? err.message : `Unexpected: ${err.message}` });
      process.exit(1);
    },
  );
}

module.exports = { checkArchive, ARCHIVE_MAGIC };
