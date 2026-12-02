/**
 * =============================================================================
 * test/agents-go.test.js — The GO agent, end to end, against a real Behemoth
 * =============================================================================
 * The Linux build of agent-go/ (cross-compiled here for Docker's CPU) runs as
 * root in a throwaway container with nftables, talking to a real HTTPS
 * Behemoth (this process) over a PINNED self-signed certificate:
 *
 *   `behemoth-agent enroll --pin …` (its own CLI)  → it polls, flavor "go"
 *   the test console: status, inspect, firewall.test (real nft)
 *   approve a site with the agent's own authenticator code → the agent's
 *     fingerprint equals Behemoth's (server/src/agents/hash.js); a wrong
 *     code is refused; env.read / env.write (code, backup, owner kept)
 *   self-update: a signed newer Go release rolls out; a downgrade is
 *     refused; a signed-but-broken one is rolled back by the watchdog
 *   removed in Behemoth → it stops.
 *
 * Needs Docker + Go (skipped without them). Against a THROWAWAY MongoDB.
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_agents_go`;
process.env.NODE_ENV = 'development';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync, spawnSync } = require('node:child_process');
const { alsoOnDockerBridge } = require('./helpers/docker-bridge');

const R = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IMAGE = 'behemoth-test-agent-web:26'; // + nftables + nginx (Phase 16 hosting)
const NAME = `bhm-test-agent-go-${process.pid}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-agent-go-'));
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 300_000 });
// For anything that talks to the test's own HTTPS server: spawnSync would
// block this process's event loop, so the server couldn't answer.
const dockerAsync = (...args) =>
  new Promise((resolve) => {
    require('node:child_process').execFile('docker', args, { encoding: 'utf8', timeout: 120_000 }, (err, stdout, stderr) => resolve({ status: err ? err.code || 1 : 0, stdout, stderr }));
  });

test('Go agent: enrol, console, approvals, signed self-update + rollback, revoke', { timeout: 600_000 }, async (t) => {
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (spawnSync('go', ['version']).status !== 0) return t.skip('Go is not installed');
  if (docker('image', 'inspect', IMAGE).status !== 0) {
    const b = spawnSync('docker', ['build', '-t', IMAGE, '-'], { input: 'FROM node:26-trixie-slim\nRUN apt-get update && apt-get install -y --no-install-recommends nftables nginx curl && rm -rf /var/lib/apt/lists/* && rm -f /etc/nginx/sites-enabled/default\n', encoding: 'utf8', timeout: 600_000 });
    if (b.status !== 0) return t.skip(`couldn't build the test image: ${b.stderr.slice(-300)}`);
  }
  const arch = docker('version', '--format', '{{.Server.Arch}}').stdout.trim() === 'arm64' ? 'arm64' : 'amd64';
  const TARGET = `linux-${arch}`;
  /** A Linux build of the Go agent at `version` → its bytes. */
  const build = (version, out) => {
    execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags', `-s -w -X main.version=${version}`, '-o', out, '.'], { cwd: path.join(R, 'agent-go'), env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: arch } });
    return fs.readFileSync(out);
  };
  const v1 = build('0.2.0', path.join(work, 'agent-v1'));

  // --- Behemoth: HTTPS on a self-signed certificate -------------------------------
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=behemoth-test', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:host.docker.internal', '-keyout', path.join(work, 'tls.key'), '-out', path.join(work, 'tls.crt')], { stdio: 'ignore' });
  const certPem = fs.readFileSync(path.join(work, 'tls.crt'), 'utf8');
  const { spkiPin } = require(`${R}/agent/lib/http`);
  const pin = spkiPin(new crypto.X509Certificate(certPem).raw);

  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  const dbo = db.getClient().db();
  t.after(() => db.getClient().close());
  await dbo.dropDatabase();

  const express = require(`${R}/server/node_modules/express`);
  const app = express();
  app.use('/api/agent', require(`${R}/server/src/routes/agentApi`).api);
  const offer = { release: null, bin: null };
  app.get(`/agent/go/${TARGET}/release.json`, (_q, res) => (offer.release ? res.json(offer.release) : res.status(404).json({ error: 'none' })));
  app.get(`/agent/go/${TARGET}/behemoth-agent`, (_q, res) => (offer.bin ? res.type('application/octet-stream').send(offer.bin) : res.status(404).end()));
  const srv = https.createServer({ key: fs.readFileSync(path.join(work, 'tls.key')), cert: certPem }, app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(await alsoOnDockerBridge(srv)); // Linux: the agent container reaches it via the Docker bridge
  const port = srv.address().port;
  t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));
  const URL_ = `https://host.docker.internal:${port}`;

  const agents = require(`${R}/server/src/agents`);
  // The install commands Behemoth hands out (Go when it carries the builds).
  require(`${R}/server/src/config/env`).origins.unshift(`https://127.0.0.1:${port}`);
  const made = await require(`${R}/server/src/agents`).createToken('alice', { name: "O'Brien" });
  assert.equal(made.pinned, true);
  assert.match(made.nodeCommand, /--pinnedpubkey sha256\/\/\S+ https:\/\/127\.0\.0\.1:\d+\/agent\/install\.sh \| sudo bash -s -- --url https:\/\/127\.0\.0\.1:\d+ --token \S+ --pin \S+ --name 'O'\\''Brien'$/);
  const goBuilt = fs.existsSync(path.join(R, 'agent-go', 'dist', 'linux-amd64', 'behemoth-agent'));
  if (goBuilt) {
    assert.equal(made.command, made.goCommand, 'the Go installer is the default');
    assert.match(made.goCommand, /\/agent\/install-go\.sh \| sudo bash -s -- --url /);
  } else assert.equal(made.command, made.nodeCommand, 'no Go builds here → the Node installer');
  const agentConsole = require(`${R}/server/src/agents/console`);
  const rollout = require(`${R}/server/src/agents/rollout`);
  const { siteToEntry } = require(`${R}/server/src/agents/hash`);
  const totp = require(`${R}/server/src/utils/totp`);
  rollout.setComeBackMs(90_000);

  // --- The container: the binary at /opt/behemoth-agent, a restart loop ---------
  fs.mkdirSync(path.join(work, 'bin'));
  fs.writeFileSync(path.join(work, 'bin', 'behemoth-agent'), v1, { mode: 0o755 });
  const rel = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(work, 'test.pub'), rel.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
  const run = docker(
    'run', '-d', '--rm', '--name', NAME, '--cap-add', 'NET_ADMIN', '--add-host', 'host.docker.internal:host-gateway', '-e', 'BEHEMOTH_AGENT_SUPERVISED=1',
    '-v', `${work}:/in:ro`, IMAGE, 'sh', '-c',
    'mkdir -p /opt/behemoth-agent /etc/behemoth-agent/release-keys && cp /in/bin/behemoth-agent /opt/behemoth-agent/ && cp /in/test.pub /etc/behemoth-agent/release-keys/'
      + ' && chmod 600 /etc/behemoth-agent/release-keys/test.pub && mkdir -p /srv/shop && echo "A=1" > /srv/shop/.env && chown -R 1000:1000 /srv/shop && chmod 640 /srv/shop/.env'
      + ' && nginx && while [ ! -f /etc/behemoth-agent/agent.json ]; do sleep 0.5; done'
      + ' && while true; do /opt/behemoth-agent/behemoth-agent run; sleep 1; done',
  );
  assert.equal(run.status, 0, run.stderr);
  t.after(() => docker('rm', '-f', NAME));
  const logs = () => docker('logs', NAME).stdout + docker('logs', NAME).stderr;

  // --- Enrol with the Go agent's OWN command (no terminal → no code prompt) ------
  const token = crypto.randomBytes(24).toString('base64url');
  await dbo.collection('agentTokens').insertOne({ _id: crypto.createHash('sha256').update(token).digest('hex'), createdBy: 'alice', createdAt: new Date(), expiresAt: new Date(Date.now() + 600_000), name: 'Go 1' });
  const en = await dockerAsync('exec', NAME, '/opt/behemoth-agent/behemoth-agent', 'enroll', '--url', URL_, '--token', token, '--pin', pin, '--no-host-logs');
  assert.equal(en.status, 0, `${en.stdout}\n${en.stderr}`);
  assert.match(en.stdout, /certificate matches the pin/);
  assert.match(en.stdout, /Enrolled as "Go 1"/);
  const wrongPin = await dockerAsync('exec', NAME, '/opt/behemoth-agent/behemoth-agent', 'enroll', '--url', URL_, '--token', 'x', '--pin', 'AAAA');
  assert.notEqual(wrongPin.status, 0, 'a wrong pin is refused');
  assert.match(wrongPin.stderr, /doesn't match the pin/);

  const agentId = String((await dbo.collection('agents').findOne({ name: 'Go 1' }))._id);
  let a;
  for (let i = 0; i < 120; i += 1) {
    a = await agents.get(agentId);
    if (a?.online) break;
    await sleep(250);
  }
  assert.ok(a?.online, `the Go agent came online\n${logs()}`);
  assert.equal(a.flavor, 'go');
  assert.equal(a.platform, TARGET);
  assert.equal(a.version, '0.2.0');
  assert.ok(a.stats?.mem?.total > 0 && a.stats.cpus > 0, JSON.stringify(a.stats));
  assert.ok(a.history.length >= 1 && a.history.at(-1).mem > 0, 'the sparkline history fills from the polls');

  // --- The test console -------------------------------------------------------------
  const st = await agentConsole.run(agentId, 'status', {}, 'alice');
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.equal(st.response.flavor, 'go');
  assert.equal(st.response.firewall, 'nft');
  const ins = await agentConsole.run(agentId, 'inspect', { paths: [{ path: '/etc/os-release' }, { path: '/etc/behemoth-agent/key.pem' }, { path: '/nope' }] }, 'alice');
  assert.equal(ins.response[0].exists, true);
  assert.match(ins.response[1].error, /can't be used through the agent/, "the agent's own folder is off limits");
  assert.equal(ins.response[2].error, 'not found');
  const fw = await agentConsole.run(agentId, 'firewall.test', {}, 'alice');
  assert.equal(fw.ok, true, `${JSON.stringify(fw)}\n${logs()}`);
  assert.doesNotMatch(docker('exec', NAME, 'nft', 'list', 'ruleset').stdout, /192\.0\.2\.123/, 'unblocked again');
  const priv = await agents.send(agentId, 'firewall.block', { ip: '10.0.0.5' }, { by: 'alice' }).catch((e) => e);
  assert.match(priv.message, /private/);

  // --- Approvals with the agent's own code; fingerprint parity ----------------------
  const secret = docker('exec', NAME, 'cat', '/etc/behemoth-agent/totp').stdout.trim();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  const siteDoc = { _id: '65a1b2c3d4e5f60718293a4b', name: 'Shop', root: '/srv/shop', envFile: '/srv/shop/.env', logs: [{ path: '/srv/shop/app.log', format: 'plain' }], process: { kind: 'none' } };
  const entry = siteToEntry(siteDoc);
  const bad = await agents.send(agentId, 'approve', { entry, code: '000000' }, { by: 'alice' }).catch((e) => e);
  assert.equal(bad.code, 'BAD_CODE');
  const code = () => totp.codeAt(secret, totp.stepAt());
  const approved = await agents.send(agentId, 'approve', { entry, code: code() }, { by: 'alice' });
  assert.equal(approved.hash, require(`${R}/server/src/agents/hash`).siteHash(entry), "the Go agent's fingerprint = Behemoth's");
  const reused = await agents.send(agentId, 'approve', { entry, code: code() }, { by: 'alice' }).catch((e) => e);
  assert.equal(reused.code, 'BAD_CODE', 'a used code is refused');
  const etcEnv = await agents.send(agentId, 'approve', { entry: { ...entry, id: '65a1b2c3d4e5f60718293a4c', envFile: '/etc/passwd' }, code: '123456' }, { by: 'alice' }).catch((e) => e);
  assert.match(etcEnv.message, /inside the site's folder/, 'checked BEFORE the code');

  const envr = await agents.send(agentId, 'env.read', { siteId: entry.id }, { by: 'alice' });
  assert.equal(envr.text, 'A=1\n');
  await sleep(31_000 - (Date.now() % 30_000)); // the next code step
  const w = await agents.send(agentId, 'env.write', { siteId: entry.id, text: 'A=2\n', expectSha: envr.sha, code: code() }, { by: 'alice' });
  assert.equal(w.sha, crypto.createHash('sha256').update('A=2\n').digest('hex'));
  assert.equal(docker('exec', NAME, 'stat', '-c', '%u:%g %a', '/srv/shop/.env').stdout.trim(), '1000:1000 640', 'owner + mode kept');
  assert.match(docker('exec', NAME, 'sh', '-c', 'cat /var/lib/behemoth-agent/env-backups/*/*.env').stdout, /A=1/, 'the old one is backed up');

  // The console on that approved site: the log's last lines, its process.
  docker('exec', NAME, 'sh', '-c', 'for i in 1 2 3 4 5; do echo "line $i" >> /srv/shop/app.log; done');
  const tail = await agentConsole.run(agentId, 'log.tail', { siteId: entry.id, lines: 2 }, 'alice');
  assert.deepEqual(tail.response?.lines, ['line 4', 'line 5'], JSON.stringify(tail));
  const svcSt = await agentConsole.run(agentId, 'service.status', { siteId: entry.id }, 'alice');
  assert.match(svcSt.error, /No process is set/, 'reached the approved site (it has no process)');
  const notHere = await agentConsole.run(agentId, 'log.tail', { siteId: '65a1b2c3d4e5f60718293a4f' }, 'alice');
  assert.equal(notHere.code, 'NOT_APPROVED');

  // Its log lines were shipped (and counted for the Agents app).
  let shippedToday = 0;
  for (let i = 0; i < 60 && !shippedToday; i += 1) {
    shippedToday = (await agents.get(agentId)).shipped?.[new Date().toISOString().slice(0, 10)] || 0;
    if (!shippedToday) await sleep(500);
  }
  assert.ok(shippedToday >= 5, `the site's log was shipped and counted (${shippedToday})`);

  // --- Phase 16: hosting through the Go agent (its own code) ----------------------
  docker('exec', NAME, 'sh', '-c', 'mkdir -p /srv/shop/public && echo "<h1>via agent</h1>" > /srv/shop/public/index.html && echo X=1 > /srv/shop/public/.env');
  const H = require(`${R}/ops-helper/hosting`);
  const hraw = { slug: 'shop', name: 'Shop', domain: 'shop.example.test', type: 'static', root: '/srv/shop', webRoot: 'public', https: 'none' };
  const hspec = H.clean(hraw);
  const noCode = await agents.send(agentId, 'hosting.apply', { spec: hraw, code: '000000' }, { by: 'alice', timeoutMs: 60_000 }).catch((e) => e);
  assert.equal(noCode.code, 'BAD_CODE', `hosting needs the agent code: ${noCode.message}`);
  const sneaky = await agents.send(agentId, 'hosting.apply', { spec: { ...hraw, root: '/etc' }, code: '123456' }, { by: 'alice', timeoutMs: 60_000 }).catch((e) => e);
  assert.match(sneaky.message, /system folder/, 'the agent re-checks the fields (before the code)');
  await sleep(31_000 - (Date.now() % 30_000));
  const hosted = await agents.send(agentId, 'hosting.apply', { spec: hraw, code: code() }, { by: 'alice', timeoutMs: 120_000 });
  assert.equal(hosted.url, 'http://shop.example.test/');
  assert.equal(docker('exec', NAME, 'cat', '/etc/nginx/sites-available/behemoth-site-shop.conf').stdout, H.render(hspec), 'the Go agent wrote exactly what Behemoth previews');
  await sleep(600);
  const page = docker('exec', NAME, 'curl', '-s', '-H', 'Host: shop.example.test', 'http://127.0.0.1/').stdout;
  assert.match(page, /via agent/);
  assert.match(docker('exec', NAME, 'curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', '-H', 'Host: shop.example.test', 'http://127.0.0.1/.env').stdout, /404/);
  await sleep(31_000 - (Date.now() % 30_000));
  await agents.send(agentId, 'hosting.remove', { slug: 'shop', code: code() }, { by: 'alice', timeoutMs: 60_000 });
  assert.notEqual(docker('exec', NAME, 'test', '-f', '/etc/nginx/sites-available/behemoth-site-shop.conf').status, 0, 'removed');

  // --- Self-update ------------------------------------------------------------------
  const { signManifest } = require(`${R}/scripts/sign-agent`);
  const goDist = path.join(work, 'dist');
  rollout.setGoDist(goDist);
  const offerIt = (version, bin, { key = rel.privateKey } = {}) => {
    const release = signManifest(JSON.stringify({ product: `behemoth-agent-go-${TARGET}`, version, files: { 'behemoth-agent': crypto.createHash('sha256').update(bin).digest('hex') } }), key);
    fs.mkdirSync(path.join(goDist, TARGET), { recursive: true });
    fs.writeFileSync(path.join(goDist, TARGET, 'release.json'), JSON.stringify(release));
    offer.release = release;
    offer.bin = bin;
  };
  const v2 = build('99.0.0', path.join(work, 'agent-v2'));
  // Swapped binary after signing → refused.
  offerIt('99.0.0', v2);
  offer.bin = v1;
  const swapped = await agents.send(agentId, 'agent.update', {}, { by: 'alice', timeoutMs: 60_000 }).catch((e) => e);
  assert.equal(swapped.code, 'BAD_BUNDLE');
  // Untrusted key → refused.
  offerIt('99.0.0', v2, { key: crypto.generateKeyPairSync('ed25519').privateKey });
  const untrusted = await agents.send(agentId, 'agent.update', {}, { by: 'alice', timeoutMs: 60_000 }).catch((e) => e);
  assert.equal(untrusted.code, 'UNTRUSTED_KEY');
  // The real thing.
  offerIt('99.0.0', v2);
  assert.equal(rollout.offeredFor(await agents.get(agentId)).version, '99.0.0');
  let roll = await rollout.start([agentId], 'alice');
  for (let i = 0; i < 200 && roll.status === 'running'; i += 1) await sleep(500);
  assert.equal(roll.status, 'success', `${JSON.stringify(roll)}\n${logs()}`);
  a = await agents.get(agentId);
  assert.equal(a.version, '99.0.0');
  assert.equal(a.lastUpdate?.status, 'updated');
  // Downgrade → refused.
  offerIt('0.2.0', v1);
  const down = await agents.send(agentId, 'agent.update', {}, { by: 'alice', timeoutMs: 60_000 }).catch((e) => e);
  assert.equal(down.code, 'UP_TO_DATE');
  // A signed but broken release (exits at once) → the watchdog rolls back.
  const broken = Buffer.from('#!/bin/sh\necho broken release; exit 3\n');
  offerIt('99.1.0', broken);
  roll = await rollout.start([agentId], 'alice');
  let installed = false;
  for (let i = 0; i < 120 && !installed; i += 1) {
    installed = /broken release/.test(docker('exec', NAME, 'cat', '/opt/behemoth-agent/behemoth-agent').stdout);
    if (!installed) await sleep(250);
  }
  assert.ok(installed, `the broken release was installed\n${logs()}`);
  await sleep(3000);
  const wd = docker('exec', NAME, '/opt/behemoth-agent.prev/behemoth-agent', 'rollback');
  assert.equal(wd.status, 0, wd.stdout + wd.stderr);
  for (let i = 0; i < 200 && roll.status === 'running'; i += 1) await sleep(500);
  assert.equal(roll.steps[0].status, 'rolled-back', JSON.stringify(roll));
  a = await agents.get(agentId);
  assert.equal(a.version, '99.0.0', 'back on the version that worked');

  // --- Removed in Behemoth → it stops -----------------------------------------------
  await agents.remove(agentId);
  let stopped = false;
  for (let i = 0; i < 160 && !stopped; i += 1) {
    stopped = /REMOVED in Behemoth/.test(logs());
    if (!stopped) await sleep(250);
  }
  assert.ok(stopped, `the Go agent heard it was removed\n${logs()}`);
  await dbo.dropDatabase();
});
