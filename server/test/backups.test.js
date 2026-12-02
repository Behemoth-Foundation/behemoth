/**
 * =============================================================================
 * test/backups.test.js — Backups end to end (direct mode: restic + mongodump)
 * =============================================================================
 * A real round trip: a destination (a local restic repository) with its
 * recovery key, a job backing up Behemoth's own database + a folder, a run,
 * snapshots, the monthly test restore, and a restore of files AND a database
 * (into a new database name) — then the restored data is compared.
 * Skipped when restic / mongodump aren't installed (brew install restic
 * rclone mongodb-database-tools). Against a THROWAWAY MongoDB (test/run.sh).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_backups`;
process.env.NODE_ENV = 'development';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const R = path.join(__dirname, '..', '..');
const db = require(`${R}/server/src/config/db`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('Backups: destination + recovery key, backup, snapshots, test restore, restore files + database', { timeout: 180_000 }, async (t) => {
  const backups = require(`${R}/server/src/backups`);
  const tools = backups.toolStatus();
  if (!tools.restic || !tools.mongodump) return t.skip('restic / mongodump not installed');
  await db.connect();
  const client = db.getClient();
  t.after(() => client.close());
  const dbo = client.db();
  await dbo.dropDatabase();
  await dbo.collection('marker').insertOne({ hello: 'backup', n: 42 });

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-backup-test-'));
  const src = path.join(work, 'src');
  fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(src, 'a.txt'), 'first file');
  fs.writeFileSync(path.join(src, 'sub', 'b.txt'), 'second file');
  fs.writeFileSync(path.join(src, 'skip.tmp'), 'excluded');
  const repo = path.join(work, 'repo');
  const bus = require(`${R}/server/src/soc/bus`);
  const events = [];
  bus.subscribe((e) => e.type.startsWith('backup.') && events.push(e));

  // --- Destination: a new repository + the recovery key, shown once -------------
  const made = await backups.createDest({ name: 'Disk', type: 'local', config: { path: repo } }, 'alice');
  assert.match(made.recoveryKey, /^([A-Z2-9]{5}-){5}[A-Z2-9]{5}$/);
  assert.ok(fs.existsSync(path.join(repo, 'config')), 'a restic repository was made');
  const stored = await dbo.collection('backupDestinations').findOne({});
  assert.ok(!JSON.stringify(stored).includes(made.recoveryKey), 'the key is sealed at rest');
  const ov = await backups.overview();
  assert.ok(!JSON.stringify(ov).includes(made.recoveryKey), 'never in the overview');
  // The same place again without its key → refused; with the key → connected.
  await assert.rejects(backups.createDest({ name: 'Again', type: 'local', config: { path: repo } }, 'alice'), /recovery key/);
  await assert.rejects(backups.createDest({ name: 'Again', type: 'local', config: { path: repo }, recoveryKey: 'WRONG-WRONG-WRONG-WRONG-WRONG-WRONG' }, 'alice'), /wrong recovery key/i);
  const again = await backups.createDest({ name: 'Again', type: 'local', config: { path: repo }, recoveryKey: made.recoveryKey }, 'alice');
  assert.equal(again.connected, true);
  await backups.removeDest(again.destination.id);

  // --- Job: Behemoth itself + a folder, with an exclude ------------------------------
  const { job } = await backups.createJob({ name: 'Nightly', destinationId: made.destination.id, sources: [{ kind: 'behemoth' }, { kind: 'path', path: src }], excludes: '*.tmp', schedule: { every: 'daily', at: '03:15' }, retention: { daily: 7 } }, 'alice');
  assert.equal(new Date(job.nextRunAt).getHours(), 3);
  await assert.rejects(backups.createJob({ name: 'x', destinationId: made.destination.id, sources: [{ kind: 'path', path: '/proc' }] }, 'alice'), /system area/);

  // --- Backup ------------------------------------------------------------------------
  const wait = async (runId) => {
    for (let i = 0; i < 240; i += 1) {
      const r = await backups.getRun(String(runId));
      if (r.status !== 'running') return r;
      await sleep(250);
    }
    throw new Error('run did not finish');
  };
  let run = await backups.startRun(job.id, 'backup', { by: 'alice' });
  await assert.rejects(backups.startRun(job.id, 'backup', { by: 'alice' }), /already running/);
  run = await wait(run._id);
  assert.equal(run.status, 'success', run.error || run.lines.join('\n'));
  assert.ok(run.result.snapshot && run.result.files >= 4, JSON.stringify(run.result));
  const after = await dbo.collection('backupJobs').findOne({});
  assert.equal(after.lastRun.ok, true);

  // The first good backup also starts the monthly test restore (never tested before).
  for (let i = 0; i < 200 && !(await dbo.collection('backupJobs').findOne({})).lastTest; i += 1) await sleep(250);
  const tested = (await dbo.collection('backupJobs').findOne({})).lastTest;
  assert.equal(tested.ok, true, tested.error);
  assert.deepEqual(tested.dumps.map((d) => d.name), ['behemoth'], 'the database dump was verified');

  // --- Snapshots ----------------------------------------------------------------------
  const snaps = await backups.snapshots(job.id);
  assert.equal(snaps.snapshots.length, 1);
  assert.deepEqual(snaps.databases, ['behemoth']);

  // --- Restore: files to a new folder + the database into a NEW name -----------------
  await dbo.collection('marker').deleteMany({});
  const { run: rr } = await backups.restore(job.id, { snapshot: snaps.snapshots[0].id, files: 'new', databases: [{ name: 'behemoth', mode: 'new' }] }, 'alice');
  const restored = await wait(rr._id);
  assert.equal(restored.status, 'success', restored.error || restored.lines.join('\n'));
  const target = restored.result.target;
  const back = path.join(target, src); // restic keeps the path as the job gave it
  assert.equal(fs.readFileSync(path.join(back, 'a.txt'), 'utf8'), 'first file');
  assert.equal(fs.readFileSync(path.join(back, 'sub', 'b.txt'), 'utf8'), 'second file');
  assert.ok(!fs.existsSync(path.join(back, 'skip.tmp')), 'the exclude pattern was applied');
  const into = restored.result.databases[0].into;
  assert.match(into, /^bhm_test_backups_restored_\d{12}$/);
  const doc = await client.db(into).collection('marker').findOne({});
  assert.equal(doc.n, 42, 'the database came back (into a new name — the live one untouched)');
  assert.equal(await dbo.collection('marker').countDocuments(), 0, 'the live database was not touched');

  // Notifications were told.
  await sleep(100);
  const types = events.map((e) => e.type);
  assert.ok(types.includes('backup.done') && types.includes('backup.test') && types.includes('backup.restored'), types.join(','));

  await client.db(into).dropDatabase();
  await dbo.dropDatabase();
  fs.rmSync(target, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});
