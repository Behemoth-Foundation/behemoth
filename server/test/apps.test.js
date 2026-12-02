/**
 * =============================================================================
 * test/apps.test.js — The App Store (services/apps.js) + lazy routes
 * =============================================================================
 * Against a THROWAWAY MongoDB (test/run.sh, or TEST_MONGODB_URI).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_apps`;
process.env.NODE_ENV = 'development';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const db = require(path.join(__dirname, '..', 'src', 'config', 'db'));

/** A minimal Express-like req / res for the gate. */
function callGate(gate, url) {
  return new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
    gate({ originalUrl: url }, res, () => resolve({ status: 'next' }));
  });
}

test('App Store: routes, gate, persistence, lifecycle, core apps', { timeout: 60_000 }, async () => {
  await db.connect();
  await db.getClient().db().dropDatabase();
  const apps = require(path.join(__dirname, '..', 'src', 'services', 'apps'));
  await apps.load();

  // Which app a path belongs to (longest prefix wins).
  assert.equal(apps.appOfPath('/api/ops/jobs'), 'jobs');
  assert.equal(apps.appOfPath('/api/ops/jobs/run'), 'jobs');
  assert.equal(apps.appOfPath('/api/ops/deploy'), 'deploy');
  assert.equal(apps.appOfPath('/api/system/processes/12/signal'), 'processes');
  assert.equal(apps.appOfPath('/api/system/about'), null);
  assert.equal(apps.appOfPath('/api/opsx'), null);
  assert.equal(apps.appOfPath('/api/sites'), null);

  // Every app has a known category.
  for (const a of apps.catalog()) assert.ok(apps.CATEGORIES.includes(a.category), `${a.id}: ${a.category}`);

  // Background work follows the switch.
  const calls = [];
  apps.lifecycle('vault', { start: () => calls.push('start'), stop: () => calls.push('stop') });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ['start'], 'started at registration (the app is on)');

  // Off → gate closes its routes, stop() runs, others stay open.
  await apps.set('vault', false, 'tester');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ['start', 'stop']);
  const closed = await callGate(apps.gate, '/api/vault/items');
  assert.equal(closed.status, 404);
  assert.equal(closed.body.code, 'APP_DISABLED');
  assert.equal((await callGate(apps.gate, '/api/sites')).status, 'next');
  assert.ok(apps.disabledList().includes('vault'));

  // Jobs off must not close Deploy (they share /api/ops).
  await apps.set('jobs', false, 'tester');
  assert.equal((await callGate(apps.gate, '/api/ops/jobs')).status, 404);
  assert.equal((await callGate(apps.gate, '/api/ops/runs')).status, 'next');

  // Saved: a fresh load sees the same.
  const stored = await db.getClient().db().collection('behemothSettings').findOne({ _id: 'apps' });
  assert.deepEqual(stored.disabled, ['jobs', 'vault']);
  assert.equal(stored.updatedBy, 'tester');

  // Back on → start() again; switching to the same state does nothing.
  await apps.set('vault', true, 'tester');
  await apps.set('vault', true, 'tester');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ['start', 'stop', 'start']);
  assert.equal((await callGate(apps.gate, '/api/vault/items')).status, 'next');

  // Core apps can't be switched off; unknown apps are refused.
  await assert.rejects(apps.set('security', false, 'tester'), /can't be switched off/);
  await assert.rejects(apps.set('nope', false, 'tester'), /No such app/);

  await db.getClient().db().dropDatabase();
  await db.getClient().close();
});
