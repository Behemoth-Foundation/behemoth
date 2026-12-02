/**
 * =============================================================================
 * test/agents.test.js — A REAL agent, end to end (the Agents app's console)
 * =============================================================================
 * The Node agent (agent/agent.js) runs as root inside a throwaway Linux
 * container with nftables, the way it runs on a client's server, and talks to
 * a real HTTPS Behemoth (this process) over a PINNED self-signed certificate:
 *
 *   enrol with a one-time token  → the agent polls  → it shows as online
 *   the test console: status, inspect, service.status (refused: not on the
 *   allow-list), firewall.list, firewall.test (a real nft block + unblock of
 *   192.0.2.123), an unknown action (400), a replayed request (401)
 *   SELF-UPDATE: a tampered bundle, an untrusted key and a downgrade are
 *   refused; a signed release rolls out (agents/rollout.js) and the agent
 *   comes back on it; a signed-but-BROKEN release is rolled back by the
 *   watchdog (agent/rollback.js) and the roll reports it
 *   remove the agent in Behemoth → the agent hears REVOKED and stops.
 *
 * The agent runs from a writable /opt/behemoth-agent under a restart loop
 * (what systemd's Restart=always does on a real server); the 60 s systemd
 * timer that runs the watchdog is stood in for by running it directly.
 *
 * Needs Docker (skipped without it) and builds a small image the first time
 * (node:26-trixie-slim + nftables). Against a THROWAWAY MongoDB (test/run.sh).
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_agents`;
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
const IMAGE = 'behemoth-test-agent:26';
const NAME = `bhm-test-agent-${process.pid}`;

// The agent's files are made here, then copied into the container's
// /etc/behemoth-agent (owned by root, as the agent insists).
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-agent-'));
const etc = path.join(work, 'etc');
fs.mkdirSync(etc);
process.env.BEHEMOTH_AGENT_ETC = etc; // so agent/lib/http.js reads OUR server.pem when enrolling

const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 300_000 });

test('Agents: a real agent enrols, answers the test console, and stops when removed', { timeout: 420_000 }, async (t) => {
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');

  // A tiny image: the Node Behemoth itself ships on + nftables (no network
  // needed after the first build).
  if (docker('image', 'inspect', IMAGE).status !== 0) {
    const b = spawnSync('docker', ['build', '-t', IMAGE, '-'], {
      input: 'FROM node:26-trixie-slim\nRUN apt-get update && apt-get install -y --no-install-recommends nftables && rm -rf /var/lib/apt/lists/*\n',
      encoding: 'utf8',
      timeout: 300_000,
    });
    if (b.status !== 0) return t.skip(`couldn't build the test image: ${b.stderr.slice(-300)}`);
  }

  // --- Behemoth: HTTPS on a self-signed certificate ---------------------------
  // Names: 127.0.0.1 (enrolment from this process) + host.docker.internal
  // (the agent, from inside the container).
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=behemoth-test', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:host.docker.internal',
    '-keyout', path.join(work, 'tls.key'), '-out', path.join(work, 'tls.crt'),
  ], { stdio: 'ignore' });
  const certPem = fs.readFileSync(path.join(work, 'tls.crt'), 'utf8');
  const { spkiPin, client } = require(`${R}/agent/lib/http`);
  const pin = spkiPin(new crypto.X509Certificate(certPem).raw);

  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  const dbo = db.getClient().db();
  t.after(() => db.getClient().close());
  await dbo.dropDatabase();

  const express = require(`${R}/server/node_modules/express`);
  const app = express();
  app.use('/api/agent', require(`${R}/server/src/routes/agentApi`).api);
  // The release downloads (production: agentApi.files, from <install>/agent).
  const offer = { release: null, tgz: null };
  app.get('/agent/release.json', (_req, res) => (offer.release ? res.json(offer.release) : res.status(404).json({ error: 'none' })));
  app.get('/agent/behemoth-agent.tar.gz', (_req, res) => (offer.tgz ? res.type('application/gzip').send(offer.tgz) : res.status(404).end()));
  // The Go agent's build (the Node → Go switch).
  const goOffer = { release: null, bin: null };
  app.get('/agent/go/:target/release.json', (_req, res) => (goOffer.release ? res.json(goOffer.release) : res.status(404).json({ error: 'none' })));
  app.get('/agent/go/:target/behemoth-agent', (_req, res) => (goOffer.bin ? res.type('application/octet-stream').send(goOffer.bin) : res.status(404).end()));
  const srv = https.createServer({ key: fs.readFileSync(path.join(work, 'tls.key')), cert: certPem }, app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(await alsoOnDockerBridge(srv)); // Linux: the agent container reaches it via the Docker bridge
  const port = srv.address().port;
  t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));

  const agents = require(`${R}/server/src/agents`);
  const agentConsole = require(`${R}/server/src/agents/console`);

  // --- Enrol (what `behemoth-agent enroll` does, minus the authenticator QR) ---
  const token = crypto.randomBytes(24).toString('base64url');
  await dbo.collection('agentTokens').insertOne({ _id: crypto.createHash('sha256').update(token).digest('hex'), createdBy: 'alice', createdAt: new Date(), expiresAt: new Date(Date.now() + 600_000), name: 'Web 1' });
  fs.writeFileSync(path.join(etc, 'server.pem'), certPem);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const enrolApi = client({ url: `https://127.0.0.1:${port}`, agentId: 'enroll', pin }, privateKey);
  const body = { token, publicKey: pub, hostname: 'web1', os: 'Debian (test)', version: 'test' };
  const { agentId, name } = await enrolApi.request('POST', '/api/agent/enroll', body);
  assert.equal(name, 'Web 1', 'the name from the token wins');
  await assert.rejects(enrolApi.request('POST', '/api/agent/enroll', body), (e) => e.status === 401 && e.code === 'BAD_TOKEN', 'a token works once');

  // --- The agent's files → the container ---------------------------------------
  fs.writeFileSync(path.join(etc, 'agent.json'), JSON.stringify({ url: `https://host.docker.internal:${port}`, agentId, name, pin, hostLogs: false }));
  fs.writeFileSync(path.join(etc, 'key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  // A throwaway RELEASE key the agent trusts (root-owned extra key — the
  // built-in RELEASE_KEYS are Behemoth's real ones).
  const rel = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.join(etc, 'release-keys'));
  fs.writeFileSync(path.join(etc, 'release-keys', 'test.pub'), rel.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
  const run = docker(
    'run', '-d', '--rm', '--name', NAME, '--cap-add', 'NET_ADMIN', '--add-host', 'host.docker.internal:host-gateway',
    '-e', 'BEHEMOTH_AGENT_SUPERVISED=1', '-v', `${etc}:/in:ro`, '-v', `${R}/agent:/src:ro`, IMAGE,
    'sh', '-c',
    'mkdir -p /etc/behemoth-agent && cp -r /in/. /etc/behemoth-agent/ && chown -R root:root /etc/behemoth-agent && chmod 700 /etc/behemoth-agent && chmod 600 /etc/behemoth-agent/*.pem /etc/behemoth-agent/agent.json'
      + ' && cp -r /src /opt/behemoth-agent && rm -f /opt/behemoth-agent/release.json && chown -R root:root /opt/behemoth-agent'
      // systemd's job here: run whichever agent the unit would start (Go after a switch).
      + ' && while true; do if [ -x /opt/behemoth-agent/behemoth-agent ]; then /opt/behemoth-agent/behemoth-agent run; else node /opt/behemoth-agent/agent.js; fi; sleep 1; done',
  );
  assert.equal(run.status, 0, run.stderr);
  t.after(() => docker('rm', '-f', NAME));
  const logs = () => docker('logs', NAME).stdout + docker('logs', NAME).stderr;

  // --- Online -------------------------------------------------------------------
  let a;
  for (let i = 0; i < 120; i += 1) {
    a = await agents.get(agentId);
    if (a?.online) break;
    await sleep(250);
  }
  assert.ok(a?.online, `the agent came online\n${logs()}`);

  // --- The test console ---------------------------------------------------------
  const status = await agentConsole.run(agentId, 'status', {}, 'alice');
  assert.equal(status.ok, true, JSON.stringify(status));
  assert.ok(typeof status.ms === 'number' && status.ms >= 0);
  assert.ok(status.response && typeof status.response === 'object', 'status answered');

  const inspect = await agentConsole.run(agentId, 'inspect', {}, 'alice');
  assert.equal(inspect.ok, true, JSON.stringify(inspect));
  assert.deepEqual(inspect.request, { paths: [{ path: '/etc/os-release', firstLine: false }] });
  assert.deepEqual(inspect.response[0], { path: '/etc/os-release', exists: true, type: 'file', size: inspect.response[0].size }, 'saw /etc/os-release in the container');
  const secret = await agentConsole.run(agentId, 'inspect', { paths: [{ path: '/etc/behemoth-agent/key.pem', firstLine: true }] }, 'alice');
  assert.equal(secret.response[0].firstLine, undefined, "first lines only of *.example files — never the agent's key");

  const svc = await agentConsole.run(agentId, 'service.status', { id: 'nope' }, 'alice');
  assert.equal(svc.ok, false, 'not on the allow-list → the agent refuses');
  assert.ok(svc.error, JSON.stringify(svc));

  const fwTest = await agentConsole.run(agentId, 'firewall.test', {}, 'alice');
  assert.equal(fwTest.ok, true, `${JSON.stringify(fwTest)}\n${logs()}`);
  assert.deepEqual(fwTest.steps.map((s) => s.action), ['firewall.block', 'firewall.unblock']);
  const nft = docker('exec', NAME, 'nft', 'list', 'ruleset').stdout;
  assert.match(nft, /behemoth_agent/, 'the agent made its nftables table');
  assert.doesNotMatch(nft, /192\.0\.2\.123/, 'and the test block is gone again');
  const list = await agentConsole.run(agentId, 'firewall.list', {}, 'alice');
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.doesNotMatch(JSON.stringify(list.response), /192\.0\.2\.123/);

  await assert.rejects(agentConsole.run(agentId, 'env.write', {}, 'alice'), (e) => e.status === 400, 'only the console actions');

  // --- A replayed request is refused ------------------------------------------
  const api = client({ url: `https://127.0.0.1:${port}`, agentId, pin }, privateKey);
  const time = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const { canonical } = require(`${R}/agent/lib/http`);
  const raw = JSON.stringify({ batches: [] });
  const sig = crypto.sign(null, Buffer.from(canonical({ method: 'POST', path: '/api/agent/ingest', agentId, time, nonce, body: raw })), privateKey).toString('base64');
  const send = () =>
    new Promise((resolve) => {
      const req = https.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/agent/ingest', ca: certPem, headers: { 'Content-Type': 'application/json', 'X-Agent-Id': agentId, 'X-Agent-Time': String(time), 'X-Agent-Nonce': nonce, 'X-Agent-Signature': sig } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.end(raw);
    });
  assert.equal(await send(), 200, 'first time: fine');
  assert.equal(await send(), 401, 'the same nonce again: refused');
  assert.ok(api, 'client builds with a pin');

  // --- Self-update ----------------------------------------------------------------
  const { buildManifest, signManifest } = require(`${R}/scripts/sign-agent`);
  const rollout = require(`${R}/server/src/agents/rollout`);
  rollout.setComeBackMs(90_000);
  /** A copy of the agent at `version` (+ optional damage), signed by `key`. */
  const makeRelease = (version, { key = rel.privateKey, edit } = {}) => {
    const d = path.join(work, `v${version}-${crypto.randomBytes(3).toString('hex')}`);
    fs.cpSync(path.join(R, 'agent'), path.join(d, 'agent'), { recursive: true, filter: (f) => !f.endsWith('release.json') && !f.includes('node_modules') });
    const pkg = JSON.parse(fs.readFileSync(path.join(d, 'agent', 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(d, 'agent', 'package.json'), JSON.stringify({ ...pkg, version }, null, 2));
    if (edit?.before) edit.before(path.join(d, 'agent'));
    const release = signManifest(buildManifest(path.join(d, 'agent')), key);
    if (edit?.after) edit.after(path.join(d, 'agent'));
    const tgz = execFileSync('tar', ['-czf', '-', '-C', d, 'agent'], { env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 50 * 1024 * 1024 });
    const relFile = path.join(d, 'release.json');
    fs.writeFileSync(relFile, JSON.stringify(release));
    return { release, tgz, relFile };
  };
  const offerIt = (r) => {
    offer.release = r.release;
    offer.tgz = r.tgz;
    rollout.setReleaseFile(r.relFile);
  };
  const ask = (version) => agents.send(agentId, 'agent.update', { version }, { by: 'alice', timeoutMs: 60_000 });

  // Changed AFTER signing → refused, and nothing was swapped.
  offerIt(makeRelease('99.0.0', { edit: { after: (d) => fs.appendFileSync(path.join(d, 'lib', 'util.js'), '\n// evil\n') } }));
  await assert.rejects(ask('99.0.0'), (e) => e.code === 'BAD_BUNDLE', 'a tampered bundle');
  // Signed by a key the agent doesn't trust → refused.
  offerIt(makeRelease('99.0.0', { key: crypto.generateKeyPairSync('ed25519').privateKey }));
  await assert.rejects(ask('99.0.0'), (e) => e.code === 'UNTRUSTED_KEY', 'an untrusted key');
  assert.equal((await agents.get(agentId)).version, require(`${R}/agent/package.json`).version, 'still the old version');

  // A good release rolls out.
  const good = makeRelease('99.0.0');
  offerIt(good);
  assert.equal(rollout.offered().node.version, '99.0.0');
  let roll = await rollout.start([agentId], 'alice');
  await assert.rejects(rollout.start([agentId], 'alice'), (e) => e.code === 'ROLL_RUNNING', 'one roll at a time');
  for (let i = 0; i < 200 && roll.status === 'running'; i += 1) await sleep(500);
  assert.equal(roll.status, 'success', `${JSON.stringify(roll)}\n${logs()}`);
  a = await agents.get(agentId);
  assert.equal(a.version, '99.0.0');
  assert.equal(a.lastUpdate?.status, 'updated', JSON.stringify(a.lastUpdate));
  assert.equal(docker('exec', NAME, 'test', '-d', '/opt/behemoth-agent.prev').status, 0, 'the old copy is kept');
  assert.equal(docker('exec', NAME, 'test', '-e', '/var/lib/behemoth-agent/update.json').status, 1, 'confirmed: no pending note');

  // An old (genuinely signed) release can't be replayed to downgrade.
  offerIt(makeRelease('1.0.0'));
  await assert.rejects(ask('1.0.0'), (e) => e.code === 'UP_TO_DATE', 'no downgrades');

  // A signed but BROKEN release: it never reaches Behemoth → the watchdog
  // (on a real server: the systemd timer, 60 s) puts 99.0.0 back.
  offerIt(makeRelease('99.1.0', { edit: { before: (d) => fs.writeFileSync(path.join(d, 'agent.js'), "throw new Error('broken release');\n") } }));
  roll = await rollout.start([agentId], 'alice');
  let swapped = false;
  for (let i = 0; i < 120 && !swapped; i += 1) {
    swapped = /99\.1\.0/.test(docker('exec', NAME, 'cat', '/opt/behemoth-agent/package.json').stdout);
    if (!swapped) await sleep(250);
  }
  assert.ok(swapped, `the broken release was installed\n${logs()}`);
  await sleep(3000); // it crashes on start, again and again
  const wd = docker('exec', NAME, 'node', '/opt/behemoth-agent.prev/rollback.js');
  assert.equal(wd.status, 0, wd.stderr);
  for (let i = 0; i < 200 && roll.status === 'running'; i += 1) await sleep(500);
  assert.equal(roll.status, 'failed', JSON.stringify(roll));
  assert.equal(roll.steps[0].status, 'rolled-back', JSON.stringify(roll.steps[0]));
  a = await agents.get(agentId);
  assert.equal(a.version, '99.0.0', 'back on the version that worked');
  assert.ok(a.online);
  assert.equal(docker('exec', NAME, 'test', '-d', '/opt/behemoth-agent.failed').status, 0, 'the failed copy is kept to look at');

  // --- One "Update" press: the Node agent SWITCHES to the Go agent ---------------
  if (spawnSync('go', ['version']).status === 0) {
    const arch = docker('version', '--format', '{{.Server.Arch}}').stdout.trim() === 'arm64' ? 'arm64' : 'amd64';
    const target = `linux-${arch}`;
    assert.equal(a.platform, target, 'the Node agent reports its platform');
    const goBin = (version) => {
      const out = path.join(work, `go-${version}`);
      execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags', `-s -w -X main.version=${version}`, '-o', out, '.'], { cwd: path.join(R, 'agent-go'), env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: arch } });
      return fs.readFileSync(out);
    };
    const goDist = path.join(work, 'go-dist');
    rollout.setGoDist(goDist);
    const offerGo = (version, bin) => {
      const release = signManifest(JSON.stringify({ product: `behemoth-agent-go-${target}`, version, files: { 'behemoth-agent': crypto.createHash('sha256').update(bin).digest('hex') } }), rel.privateKey);
      fs.mkdirSync(path.join(goDist, target), { recursive: true });
      fs.writeFileSync(path.join(goDist, target, 'release.json'), JSON.stringify(release));
      goOffer.release = release;
      goOffer.bin = bin;
    };
    // A broken Go build (signed): the switch is rolled back — Node again.
    offerGo('99.0.0', Buffer.from('#!/bin/sh\necho broken go; exit 3\n'));
    assert.equal(rollout.offeredFor(await agents.get(agentId)).switch, true, 'a Node agent is offered the switch');
    roll = await rollout.start([agentId], 'alice');
    let onGo = false;
    for (let i = 0; i < 120 && !onGo; i += 1) {
      onGo = docker('exec', NAME, 'test', '-x', '/opt/behemoth-agent/behemoth-agent').status === 0;
      if (!onGo) await sleep(250);
    }
    assert.ok(onGo, `the Go binary was put in place\n${logs()}`);
    await sleep(3000);
    const wd2 = docker('exec', NAME, 'node', '/opt/behemoth-agent.prev/rollback.js');
    assert.equal(wd2.status, 0, wd2.stderr);
    for (let i = 0; i < 200 && roll.status === 'running'; i += 1) await sleep(500);
    assert.equal(roll.steps[0].status, 'rolled-back', JSON.stringify(roll));
    a = await agents.get(agentId);
    assert.equal(a.flavor, 'node', 'back on the Node agent');
    // The real switch.
    offerGo('99.0.0', goBin('99.0.0'));
    roll = await rollout.start([agentId], 'alice');
    for (let i = 0; i < 200 && roll.status === 'running'; i += 1) await sleep(500);
    assert.equal(roll.status, 'success', `${JSON.stringify(roll)}\n${logs()}`);
    a = await agents.get(agentId);
    assert.equal(a.flavor, 'go', 'now the Go agent');
    assert.equal(a.platform, target);
    assert.equal(a.lastUpdate?.status, 'updated', JSON.stringify(a.lastUpdate));
    const st2 = await agentConsole.run(agentId, 'status', {}, 'alice');
    assert.equal(st2.response.flavor, 'go', 'and it answers as the Go agent (same key, same enrolment)');
    assert.equal(docker('exec', NAME, 'test', '-f', '/opt/behemoth-agent.prev/agent.js').status, 0, 'the Node agent is kept in .prev');
  }

  // --- Removed in Behemoth → the agent stops ------------------------------------
  await agents.remove(agentId);
  let stopped = false;
  for (let i = 0; i < 160 && !stopped; i += 1) {
    stopped = /REMOVED in Behemoth/.test(logs());
    if (!stopped) await sleep(250);
  }
  assert.ok(stopped, `the agent heard it was removed\n${logs()}`);
  await dbo.dropDatabase();
});
