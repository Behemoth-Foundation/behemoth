/**
 * =============================================================================
 * test/deploy-env.test.js — Deploy configs refuse risky environment names
 * =============================================================================
 * The Phase 10 rule (agent/lib/allow.js riskyEnv — the same list as the ops
 * helper's): variables that change WHICH programs or files run can't be set
 * for a deploy. Checked here at save (sites/deploys.js); the root helpers
 * check again at approval and at every run.
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_deployenv`;
process.env.NODE_ENV = 'development';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const db = require(path.join(__dirname, '..', 'src', 'config', 'db'));
const { riskyEnv } = require(path.join(__dirname, '..', '..', 'agent', 'lib', 'allow'));

test('riskyEnv: the names that change what runs', () => {
  for (const k of ['BASH_ENV', 'ENV', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'PATH', 'HOME', 'GIT_SSH_COMMAND', 'NODE_OPTIONS', 'PYTHONPATH', 'NPM_CONFIG_PREFIX', 'GOFLAGS', 'PERL5OPT', 'DYLD_INSERT_LIBRARIES']) assert.ok(riskyEnv(k), k);
  for (const k of ['APP_ENV', 'NODE_ENV', 'PORT', 'DATABASE_URL', 'PYTHONUNBUFFERED', 'GOMAXPROCS']) assert.ok(!riskyEnv(k), k);
});

test('saving a deploy config with BASH_ENV / LD_PRELOAD is refused; a normal one is saved', { timeout: 60_000 }, async () => {
  await db.connect();
  const dbo = db.getClient().db();
  await dbo.dropDatabase();
  const deploys = require(path.join(__dirname, '..', 'src', 'sites', 'deploys'));
  const { insertedId } = await dbo.collection('sites').insertOne({ name: 'Shop', slug: 'shop', location: 'local', root: '/srv/shop', deploy: [] });
  const base = { name: 'Production', script: '/srv/shop/deploy.sh', user: 'www-data', timeoutMin: 10 };
  await assert.rejects(deploys.add(String(insertedId), { ...base, env: { BASH_ENV: '/tmp/x' } }, 'tester'), /BASH_ENV can't be set/);
  await assert.rejects(deploys.add(String(insertedId), { ...base, env: { LD_PRELOAD: '/tmp/x.so' } }, 'tester'), /LD_PRELOAD can't be set/);
  const ok = await deploys.add(String(insertedId), { ...base, env: { APP_ENV: 'production' } }, 'tester');
  assert.deepEqual(ok.env, { APP_ENV: 'production' });
  assert.equal((await dbo.collection('sites').findOne({ _id: insertedId })).deploy.length, 1);
  await dbo.dropDatabase();
  await db.getClient().close();
});
