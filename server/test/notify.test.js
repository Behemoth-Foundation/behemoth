/**
 * =============================================================================
 * test/notify.test.js — Notifications (src/notify/)
 * =============================================================================
 * Channels deliver to a LOCAL receiver (the signed webhook is checked with
 * @behemoth/agent-node's verifyWebhook — the Standard Webhooks spec), rules
 * filter by event + severity, repeats are dropped, quiet hours hold, failures
 * retry, digests combine, personal channels stay off private networks.
 * Against a THROWAWAY MongoDB (test/run.sh, or TEST_MONGODB_URI).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_notify`;
process.env.NODE_ENV = 'development';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const R = path.join(__dirname, '..', '..');
const db = require(`${R}/server/src/config/db`);
const { verifyWebhook } = require(`${R}/packages/agent-node`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const admin = { username: 'alice', role: 'admin' };
const bob = { username: 'bob', role: 'operator' };

test('Notifications: channels, rules, repeats, quiet hours, retries, digests, personal safety', { timeout: 60_000 }, async (t) => {
  await db.connect();
  t.after(() => db.getClient().close());
  const dbo = db.getClient().db();
  await dbo.dropDatabase();
  const notify = require(`${R}/server/src/notify`);
  const outbox = dbo.collection('notifyOutbox');

  // A receiver for every channel: records what arrived; mode decides the answer.
  const got = [];
  let mode = 'ok';
  let secret = null;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (mode === 'fail') return res.writeHead(500).end();
      const rec = { path: req.url, headers: req.headers, body: body.toString('utf8') };
      if (req.url === '/hook') {
        try {
          verifyWebhook({ secret, headers: req.headers, body });
          rec.verified = true;
        } catch (err) {
          rec.verified = err.message;
        }
      }
      got.push(rec);
      return res.writeHead(204).end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;

  // --- Channels -------------------------------------------------------------
  const hook = await notify.createChannel({ name: 'Ops hook', type: 'webhook', config: { url: `${base}/hook` } }, admin);
  assert.match(hook.secret, /^whsec_/, 'a made secret is shown once');
  secret = hook.secret;
  const stored = await dbo.collection('notifyChannels').findOne({});
  assert.ok(stored.config.sealed.secret.startsWith('v1:') && !JSON.stringify(stored).includes(hook.secret), 'the secret is sealed at rest');
  const ov = await notify.overview(admin);
  assert.ok(!JSON.stringify(ov).includes(hook.secret), 'the overview never carries a secret');
  assert.deepEqual(ov.channels[0].secretsSet, ['secret']);

  const tr = await notify.testChannel(hook.id, admin);
  assert.equal(tr.ok, true, JSON.stringify(tr));
  assert.equal(got[0].verified, true, 'the webhook is signed the Standard Webhooks way');
  assert.equal(JSON.parse(got[0].body).type, 'notification.test');

  const teams = await notify.createChannel({ name: 'Teams', type: 'teams', config: { url: `${base}/teams` } }, admin);
  const ntfy = await notify.createChannel({ name: 'Phone', type: 'ntfy', config: { url: `${base}/topic` } }, admin);
  await assert.rejects(notify.createChannel({ name: 'x', type: 'slack', config: { url: `${base}/nope` } }, admin), /slack/i);

  // --- Rules: event + severity filter ------------------------------------------
  await notify.createRule({ name: 'High alerts', events: ['alert'], minSeverity: 'high', channels: [hook.id, teams.id], delivery: 'instant' }, admin);
  got.length = 0;
  await notify.dispatch(notify.message('alert', { rule: 'ssh.brute', ruleTitle: 'SSH brute force', entity: '203.0.113.9', severity: 'medium', message: 'm' }));
  await sleep(200);
  assert.equal(got.length, 0, 'medium is below the rule (high and up)');
  await notify.dispatch(notify.message('alert', { rule: 'ssh.brute', ruleTitle: 'SSH brute force', entity: '203.0.113.9', severity: 'high', message: '40 failures' }));
  await sleep(300);
  assert.deepEqual(got.map((g) => g.path).sort(), ['/hook', '/teams']);
  const card = JSON.parse(got.find((g) => g.path === '/teams').body);
  assert.equal(card.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive', 'Teams gets an Adaptive Card');
  assert.match(JSON.stringify(card), /SSH brute force — 203\.0\.113\.9/);

  // --- The same thing again within the repeat window: dropped ---------------
  got.length = 0;
  await notify.dispatch(notify.message('alert', { rule: 'ssh.brute', ruleTitle: 'SSH brute force', entity: '203.0.113.9', severity: 'high' }));
  await sleep(200);
  assert.equal(got.length, 0, 'a repeat within dedupeMinutes is dropped');

  // --- A bus event end to end (uptime.down → the rule for it) -------------------
  await notify.createRule({ name: 'Outages', events: ['uptime.down', 'deploy'], minSeverity: 'info', channels: [ntfy.id], delivery: 'instant' }, admin);
  got.length = 0;
  await notify.onBus({ type: 'uptime.down', ctx: { monitor: 'Shop — health', error: 'HTTP 502' } });
  await notify.onBus({ type: 'ops.run.done', ctx: { runId: 'r1', kind: 'site-deploy', job: 'Shop — Production', status: 'failed', by: 'alice' } });
  await sleep(300);
  const pushes = got.filter((g) => g.path === '/topic');
  assert.deepEqual(pushes.map((g) => g.headers.title), ['Shop - health is DOWN', 'Shop - Production FAILED'].map((x) => x.replace(' - ', ' — ').replace(/[^\x20-\x7e]/g, '')));
  assert.equal(pushes[0].headers.priority, '4', 'ntfy priority follows severity');

  // --- Quiet hours: below critical waits; critical goes through ----------------
  const now = new Date();
  const hh = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  await notify.setSettings({ quiet: { on: true, start: hh(new Date(now - 60_000)), end: hh(new Date(now.getTime() + 2 * 3600e3)) } }, 'alice');
  got.length = 0;
  await notify.onBus({ type: 'uptime.down', ctx: { monitor: 'Blog', error: 'timeout' } });
  await sleep(200);
  assert.equal(got.length, 0);
  const held = await outbox.findOne({ 'msg.title': 'Blog is DOWN' });
  assert.equal(held.status, 'pending');
  assert.ok(held.quietUntil > now, 'held until quiet hours end');
  await notify.dispatch(notify.message('alert', { rule: 'x.critical', ruleTitle: 'Ransomware note found', severity: 'critical' }));
  await sleep(300);
  assert.ok(got.some((g) => g.path === '/hook' && /Ransomware/.test(g.body)), 'critical breaks through quiet hours');
  await notify.setSettings({ quiet: { on: false, start: '22:00', end: '07:00' } }, 'alice');

  // --- Failure → retried later -------------------------------------------------------
  mode = 'fail';
  await notify.dispatch(notify.message('alert', { rule: 'web.scan', ruleTitle: 'Scanner', entity: '198.51.100.7', severity: 'high' }));
  await sleep(300);
  const failed = await outbox.find({ 'msg.title': 'Scanner — 198.51.100.7' }).toArray();
  assert.equal(failed.length, 2);
  for (const f of failed) {
    assert.equal(f.status, 'pending');
    assert.equal(f.attempts, 1);
    assert.match(f.lastError, /HTTP 500/);
    assert.ok(f.nextAt - Date.now() > 20_000, 'next try ~30 s later');
  }
  mode = 'ok';
  await outbox.updateMany({ 'msg.title': 'Scanner — 198.51.100.7' }, { $set: { nextAt: new Date() } });
  await notify.tick();
  assert.equal(await outbox.countDocuments({ 'msg.title': 'Scanner — 198.51.100.7', status: 'sent' }), 2, 'delivered on retry');

  // --- Digest: collected, then sent as one message at the digest hour ----------------
  await notify.createRule({ name: 'Daily blocks', events: ['block'], minSeverity: 'info', channels: [ntfy.id], delivery: 'daily' }, admin);
  got.length = 0;
  for (const ip of ['192.0.2.1', '192.0.2.2', '192.0.2.3']) await notify.onBus({ type: 'block.created', ctx: { ip, hours: 24, auto: true } });
  await sleep(100);
  assert.equal(await outbox.countDocuments({ status: 'digest' }), 3);
  assert.equal(got.length, 0, 'nothing sent yet');
  // "At the digest hour, today": the waiting rows must be from BEFORE that
  // hour (whatever time of day the test runs).
  const at = new Date();
  at.setHours((await notify.settings()).digestHour, 5, 0, 0);
  // Not in the future: before the digest hour, the digest goes out with
  // nextAt = that later time — so the test failed every morning. Use
  // yesterday's digest hour then.
  if (at > new Date()) at.setDate(at.getDate() - 1);
  await outbox.updateMany({ status: 'digest' }, { $set: { createdAt: new Date(at.getTime() - 3 * 3600e3) } });
  await notify.sendDigests(at);
  const digest = got.filter((g) => g.path === '/topic');
  assert.equal(digest.length, 1, 'one combined message');
  assert.match(digest[0].headers.title, /daily digest: 3 notifications/);
  assert.match(digest[0].body, /192\.0\.2\.1[\s\S]*192\.0\.2\.3/);
  assert.equal(await outbox.countDocuments({ status: 'digest' }), 0);

  // --- Personal channels (a non-admin) -------------------------------------------------
  await assert.rejects(notify.createChannel({ name: 'Mine', type: 'slack', config: { url: 'https://hooks.slack.com/services/x' } }, bob), /can be personal/);
  await assert.rejects(notify.createChannel({ name: 'Mine', type: 'ntfy', config: { url: `${base}/topic` } }, bob), /https/);
  await assert.rejects(notify.createChannel({ name: 'Mine', type: 'ntfy', config: { url: 'https://127.0.0.1/topic' } }, bob), /private network/);
  const mail = await notify.createChannel({ name: 'My email', type: 'email', config: { to: 'bob@example.com', host: 'evil.internal' } }, bob);
  assert.deepEqual(mail.config, { to: 'bob@example.com' }, "a personal email can't bring its own server");
  await assert.rejects(notify.createRule({ name: 'Mine', events: ['alert'], channels: [hook.id] }, bob), /your own channels/);
  const bobView = await notify.overview(bob);
  assert.deepEqual(bobView.channels.map((c) => c.name), ['My email'], 'bob only sees his own');
  assert.equal(bobView.settings, null);
  await assert.rejects(notify.removeChannel(hook.id, bob), /not found/);
  const noServer = await notify.testChannel(mail.id, bob);
  assert.equal(noServer.ok, false);
  assert.match(noServer.error, /no email server/);

  // --- Email end to end: a tiny SMTP server on this machine (a local relay → no TLS) ---
  const net = require('node:net');
  const mails = [];
  const smtpSrv = net.createServer((sock) => {
    let data = false;
    let buf = '';
    const say = (l) => sock.write(`${l}\r\n`);
    say('220 test ESMTP');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') {
            data = false;
            say('250 queued');
          } else mails[mails.length - 1] += `${line}\n`;
        } else if (/^(EHLO|HELO)/i.test(line)) say('250 test');
        else if (/^(MAIL|RCPT)/i.test(line)) say('250 ok');
        else if (/^DATA/i.test(line)) {
          data = true;
          mails.push('');
          say('354 go');
        } else if (/^QUIT/i.test(line)) {
          say('221 bye');
          sock.end();
        } else say('250 ok');
      }
    });
  });
  await new Promise((r) => smtpSrv.listen(0, '127.0.0.1', r));
  t.after(() => smtpSrv.close());
  await notify.setSettings({ smtp: { host: '127.0.0.1', port: smtpSrv.address().port, secure: false, user: '', from: 'Behemoth <behemoth@example.com>' } }, 'alice');
  const sent = await notify.testChannel(mail.id, bob);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.match(mails[0], /To: bob@example\.com/);
  assert.match(mails[0], /Subject: \[Behemoth\] Test from Behemoth \(My email\)/);

  await dbo.dropDatabase();
});
