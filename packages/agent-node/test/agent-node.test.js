// Tests for @behemoth/agent-node (node --test test/). No network, no Express:
// tiny fake req / res objects are enough for middleware.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { securityLog, blocklist, honeypot, maintenanceWebhook, verifyWebhook, maintenance } = require('..');

const fakeReq = (o = {}) => Object.assign(Readable.from([]), { method: 'GET', url: '/', originalUrl: o.url || '/', headers: {}, ip: '203.0.113.7', ...o });
function fakeRes() {
  const r = { statusCode: 200, headers: {}, body: undefined, ended: false };
  r.setHeader = (k, v) => (r.headers[k.toLowerCase()] = v);
  r.end = (b) => {
    r.body = b;
    r.ended = true;
  };
  return r;
}
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-')), 'security.json');
const readLines = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('securityLog writes ECS JSON lines without secrets', async () => {
  const file = tmpFile();
  const s = securityLog({ file, service: 'shop' });
  s.authFailed(fakeReq({ url: '/login?next=/x', method: 'POST', headers: { 'user-agent': 'curl/8', authorization: 'Bearer SECRET' } }), 'alice', 'wrong password');
  s.threat(fakeReq(), 'sql injection', 'UNION SELECT', 'high');
  await s.close();
  const [a, b] = readLines(file);
  assert.equal(a.event.action, 'auth.login.failed');
  assert.equal(a.event.outcome, 'failure');
  assert.equal(a.source.ip, '203.0.113.7');
  assert.equal(a.user.name, 'alice');
  assert.equal(a.url.path, '/login');
  assert.equal(a.http.request.method, 'POST');
  assert.equal(a.service.name, 'shop');
  assert.ok(!JSON.stringify(a).includes('SECRET'), 'the Authorization header is never logged');
  assert.equal(b.event.action, 'threat.sql_injection');
  assert.equal(b.event.severity_label, 'high');
  assert.equal(b.log.level, 'error');
});

test('blocklist refuses listed addresses and keeps the list when the feed fails', async () => {
  let fail = false;
  const fetchImpl = async (url, opts) => {
    assert.equal(opts.headers.Authorization, 'Bearer bhf_test');
    if (fail) throw new Error('down');
    return { ok: true, text: async () => '203.0.113.7\n# comment\nnot-an-ip\n2001:db8::1\n' };
  };
  const errors = [];
  const mw = blocklist({ url: 'https://b.invalid/feed/blocklist.txt', token: 'bhf_test', fetchImpl, onError: (e) => errors.push(e.message) });
  await mw.ready;
  assert.equal(mw.size(), 2);
  const res = fakeRes();
  let nexted = false;
  mw(fakeReq({ ip: '::ffff:203.0.113.7' }), res, () => (nexted = true));
  assert.equal(res.statusCode, 403);
  assert.equal(nexted, false);
  mw(fakeReq({ ip: '198.51.100.1' }), fakeRes(), () => (nexted = true));
  assert.equal(nexted, true);
  fail = true;
  await mw.refresh();
  assert.equal(mw.size(), 2, 'fail open: the old list stays');
  assert.deepEqual(errors, ['down']);
  mw.stop();
});

test('honeypot: decoys are logged, a canary coming back is logged as high', async () => {
  const file = tmpFile();
  const s = securityLog({ file });
  const trap = honeypot({ log: s });
  const res = fakeRes();
  trap.decoys(fakeReq({ url: '/.env' }), res, () => assert.fail('a decoy must answer'));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /DB_PASSWORD=BHMCANARY[0-9a-f]+/);
  assert.match(res.body, /\.invalid/);
  // A normal path passes through.
  let passed = false;
  trap.decoys(fakeReq({ url: '/products' }), fakeRes(), () => (passed = true));
  assert.ok(passed);
  // The planted password comes back in a body.
  const stolen = res.body.match(/DB_PASSWORD=(\S+)/)[1];
  trap.canaries(fakeReq({ method: 'POST', url: '/login', body: { user: 'admin', password: stolen } }), fakeRes(), () => {});
  await s.close();
  const lines = readLines(file);
  assert.equal(lines[0].event.action, 'http.honeypot_hit');
  assert.equal(lines[0].event.severity_label, 'low');
  // The hit carries everything: the decoy, the full token, the EXACT file served.
  const token = res.body.match(/BHMCANARY[0-9a-f]{24}/)[0];
  assert.equal(lines[0].labels.decoy, 'env-file');
  assert.equal(lines[0].labels.canary, token);
  assert.equal(lines[0].labels.served, res.body);
  assert.equal(lines[0].labels.bytes, Buffer.byteLength(res.body));
  assert.equal(res.body.match(/BHMCANARY[0-9a-f]{24}/g).every((x) => x === token), true, 'one token per response');
  // The canary trigger names the token and the response it came from.
  assert.equal(lines[1].event.action, 'http.honeypot_canary');
  assert.equal(lines[1].event.severity_label, 'high');
  assert.equal(lines[1].labels.canary, token);
  assert.equal(lines[1].labels.fromDecoy, 'env-file');
  assert.equal(lines[1].labels.fromPath, '/.env');
  assert.equal(lines[1].labels.firstServedToIp, '203.0.113.7');
  assert.ok(stolen.startsWith(token));
});

test('maintenanceWebhook: Standard Webhooks signature, timestamp, replay', async () => {
  const secret = `whsec_${crypto.randomBytes(24).toString('base64')}`;
  const sign = (id, ts, body) => `v1,${crypto.createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64')}`;
  const events = [];
  const h = maintenanceWebhook({ secret, onEvent: (t, d) => events.push([t, d]), onError: () => {} });
  const send = async (headers, body) => {
    const req = Object.assign(Readable.from([Buffer.from(body)]), { method: 'POST', headers });
    const res = fakeRes();
    await h(req, res);
    return res.statusCode;
  };
  const now = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type: 'maintenance.started', data: { id: 'w1', notice: 'Back soon' } });
  assert.equal(await send({ 'webhook-id': 'msg_1', 'webhook-timestamp': now, 'webhook-signature': sign('msg_1', now, body) }, body), 204);
  assert.ok(maintenance.active());
  assert.equal(await send({ 'webhook-id': 'msg_1', 'webhook-timestamp': now, 'webhook-signature': sign('msg_1', now, body) }, body), 204, 'a replay is acknowledged but not handled again');
  assert.equal(events.length, 1);
  assert.equal(await send({ 'webhook-id': 'msg_2', 'webhook-timestamp': now, 'webhook-signature': 'v1,AAAA' }, body), 400);
  const old = String(Number(now) - 3600);
  assert.equal(await send({ 'webhook-id': 'msg_3', 'webhook-timestamp': old, 'webhook-signature': sign('msg_3', old, body) }, body), 400);
  const end = JSON.stringify({ type: 'maintenance.ended', data: { id: 'w1' } });
  assert.equal(await send({ 'webhook-id': 'msg_4', 'webhook-timestamp': now, 'webhook-signature': sign('msg_4', now, end) }, end), 204);
  assert.equal(maintenance.active(), false);
  assert.throws(() => verifyWebhook({ secret, headers: {}, body: '' }), /missing/);
});
