/**
 * =============================================================================
 * test/updates.test.js — The Updates app (direct mode: a site's npm fix)
 * =============================================================================
 * A real site folder pinned to a vulnerable minimist (1.2.0, range ^1.2.0 —
 * a SAFE fix exists): the audit sees it, a plan for Ubuntu / Node.js is
 * refused without the root helper, the npm fix runs, minimist ends up fixed,
 * the run is recorded and "ops.run.done" is published. Needs the npm
 * registry (skipped offline). Against a THROWAWAY MongoDB (test/run.sh).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_updates`;
process.env.NODE_ENV = 'development';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const R = path.join(__dirname, '..', '..');
const db = require(`${R}/server/src/config/db`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('Updates: npm audit per site, plan rules, a safe npm fix end to end', { timeout: 240_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-update-site-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', version: '1.0.0', private: true }));
  try {
    execFileSync('npm', ['install', 'minimist@1.2.0', '--no-fund', '--no-audit'], { cwd: dir, stdio: 'ignore', timeout: 120_000 });
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    return t.skip('the npm registry is not reachable');
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await db.connect();
  const dbo = db.getClient().db();
  t.after(() => db.getClient().close());
  await dbo.dropDatabase();
  const { insertedId } = await dbo.collection('sites').insertOne({ name: 'Shop', slug: 'shop', location: 'local', root: dir, process: { kind: 'none' }, logs: [] });
  const updates = require(`${R}/server/src/updates`);
  const events = [];
  require(`${R}/server/src/soc/bus`).subscribe((e) => e.type === 'ops.run.done' && events.push(e));

  // The audit sees the vulnerable package and that a SAFE fix exists.
  const npm = await updates.npmAudit({ refresh: true });
  const site = npm.sites.find((x) => x.site === 'Shop');
  assert.ok(site && site.total >= 1, JSON.stringify(npm));
  assert.ok(site.safe >= 1, 'a safe fix is available');
  assert.equal(site.ownedByBehemoth, true);

  // Ubuntu / Node.js need the root helper — refused here.
  await assert.rejects(updates.runUpdate({ apt: 'security' }, 'alice'), /real server|Docker/);
  await assert.rejects(updates.runUpdate({}, 'alice'), /Pick something/);

  // The npm fix, end to end.
  const { run } = await updates.runUpdate({ npm: [String(insertedId)] }, 'alice');
  await assert.rejects(updates.runUpdate({ npm: [String(insertedId)] }, 'alice'), /already running/);
  let r;
  for (let i = 0; i < 300; i += 1) {
    r = await updates.getRun(run.id);
    if (r.status !== 'running') break;
    await sleep(250);
  }
  assert.equal(r.status, 'success', `${r.error} ${r.log.join('\n')}`);
  assert.equal(r.result.npm[0].ok, true);
  assert.ok(r.result.npm[0].after < r.result.npm[0].before, JSON.stringify(r.result.npm[0]));
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  assert.notEqual(lock.packages['node_modules/minimist'].version, '1.2.0', 'minimist was upgraded');
  assert.deepEqual(r.plan.npm, ['Shop']);
  await sleep(100);
  assert.ok(events.some((e) => e.ctx.kind === 'update' && e.ctx.status === 'success'), 'Notifications heard about it');
  await dbo.dropDatabase();
});
