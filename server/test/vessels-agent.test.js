/**
 * =============================================================================
 * test/vessels-agent.test.js — Vessels on an AGENT's server (Phase 18b, slice 2)
 * =============================================================================
 * The Linux build of agent-go/ runs as root in a throwaway container that has
 * the Docker CLI + compose plugin and the real Docker socket (Docker Desktop
 * here; on a real server, the agent's own). Behemoth (this process) talks to
 * it exactly as Vessels does — services/vessels.js helper(…, { on }):
 *   - before it's allowed: NOT_ALLOWED; allowed with the agent's code
 *   - containers: list, create (plain), a risky one → NEEDS_CODE with the
 *     reasons, a never-mount refused, logs, stop / start, inspect without env
 *     VALUES, exec (always the agent's code), remove
 *   - images, volumes, networks
 *   - a compose stack in an APPROVED site's folder: state, up, logs, down;
 *     a folder that isn't an approved site is refused
 *   - ai.http (Phase 20): only to a port published on 127.0.0.1 by a running
 *     AI-engine container; not an ordinary container's; bad paths / methods
 *     refused (the agent is in a container here: BEHEMOTH_AGENT_AI_HOST)
 *   - "Stop allowing" → NOT_ALLOWED again
 * Needs Docker + Go (skipped without them) and the throwaway MongoDB.
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_vessels_agent`;
process.env.NODE_ENV = 'development';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync, spawnSync } = require('node:child_process');
const { alsoOnDockerBridge, bridgeForward } = require('./helpers/docker-bridge');

const R = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IMAGE = 'behemoth-test-agent-docker:26'; // node + nftables + the Docker CLI / compose plugin
const RUN_IMAGE = 'node:26-trixie-slim'; // what the test containers run (small, already pulled for IMAGE)
const NAME = `bhm-test-vessels-agent-${process.pid}`;
const PID = process.pid;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-vessels-agent-'));
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 600_000 });
const dockerAsync = (...args) =>
  new Promise((resolve) => {
    require('node:child_process').execFile('docker', args, { encoding: 'utf8', timeout: 120_000 }, (err, stdout, stderr) => resolve({ status: err ? err.code || 1 : 0, stdout, stderr }));
  });

test('Vessels on an agent: allow, containers, exec, stacks, disallow', { timeout: 900_000 }, async (t) => {
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (spawnSync('go', ['version']).status !== 0) return t.skip('Go is not installed');
  if (docker('image', 'inspect', IMAGE).status !== 0) {
    const b = spawnSync('docker', ['build', '-t', IMAGE, '-'], {
      input: `FROM docker:29-cli AS d\nFROM ${RUN_IMAGE}\nRUN apt-get update && apt-get install -y --no-install-recommends nftables && rm -rf /var/lib/apt/lists/*\nCOPY --from=d /usr/local/bin/docker /usr/bin/docker\nCOPY --from=d /usr/local/libexec/docker/cli-plugins /usr/libexec/docker/cli-plugins\n`,
      encoding: 'utf8',
      timeout: 900_000,
    });
    if (b.status !== 0) return t.skip(`couldn't build the test image: ${b.stderr.slice(-300)}`);
  }
  const arch = docker('version', '--format', '{{.Server.Arch}}').stdout.trim() === 'arm64' ? 'arm64' : 'amd64';
  fs.mkdirSync(path.join(work, 'bin'));
  execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags', '-s -w -X main.version=0.2.0', '-o', path.join(work, 'bin', 'behemoth-agent'), '.'], { cwd: path.join(R, 'agent-go'), env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: arch } });
  // The site's stack: named volumes only (a bind path would be the DOCKER HOST's, not this container's).
  fs.mkdirSync(path.join(work, 'shop'));
  fs.writeFileSync(path.join(work, 'shop', 'compose.yaml'), `services:\n  web:\n    image: ${RUN_IMAGE}\n    command: ["node", "-e", "console.log('stack up'); setInterval(() => {}, 1000)"]\n    volumes:\n      - data:/data\nvolumes:\n  data: {}\n`);

  // --- Behemoth (HTTPS, pinned self-signed certificate) -----------------------------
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
  const srv = https.createServer({ key: fs.readFileSync(path.join(work, 'tls.key')), cert: certPem }, app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(await alsoOnDockerBridge(srv)); // Linux: the agent container reaches it via the Docker bridge
  t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));
  const agents = require(`${R}/server/src/agents`);
  const vessels = require(`${R}/server/src/services/vessels`);
  const { siteToEntry } = require(`${R}/server/src/agents/hash`);
  const totp = require(`${R}/server/src/utils/totp`);

  // --- The agent's server: root, the Docker socket, the site folder ---------------------
  const SHOP = `/srv/shop-${PID}`;
  const run = docker(
    'run', '-d', '--rm', '--name', NAME, '--add-host', 'host.docker.internal:host-gateway', '-e', 'BEHEMOTH_AGENT_SUPERVISED=1', '-e', 'BEHEMOTH_AGENT_AI_HOST=host.docker.internal',
    '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', `${work}:/in:ro`, IMAGE, 'sh', '-c',
    `mkdir -p /opt/behemoth-agent ${SHOP} && cp /in/bin/behemoth-agent /opt/behemoth-agent/ && cp /in/shop/compose.yaml ${SHOP}/`
      + ' && while [ ! -f /etc/behemoth-agent/agent.json ]; do sleep 0.5; done'
      + ' && while true; do /opt/behemoth-agent/behemoth-agent run; sleep 1; done',
  );
  assert.equal(run.status, 0, run.stderr);
  const web = `bhm-va-web-${PID}`;
  t.after(() => {
    docker('exec', NAME, 'docker', 'compose', '-p', `site-shop-${PID}`, 'down', '-v');
    docker('rm', '-f', NAME, web, `bhm-va-risky-${PID}`);
  });
  const logs = () => docker('logs', NAME).stdout + docker('logs', NAME).stderr;

  const token = crypto.randomBytes(24).toString('base64url');
  await dbo.collection('agentTokens').insertOne({ _id: crypto.createHash('sha256').update(token).digest('hex'), createdBy: 'alice', createdAt: new Date(), expiresAt: new Date(Date.now() + 600_000), name: 'Docker box' });
  const en = await dockerAsync('exec', NAME, '/opt/behemoth-agent/behemoth-agent', 'enroll', '--url', `https://host.docker.internal:${srv.address().port}`, '--token', token, '--pin', pin, '--no-host-logs');
  assert.equal(en.status, 0, `${en.stdout}\n${en.stderr}`);
  const agentId = String((await dbo.collection('agents').findOne({ name: 'Docker box' }))._id);
  for (let i = 0; i < 120 && !(await agents.get(agentId))?.online; i += 1) await sleep(250);
  assert.ok((await agents.get(agentId))?.online, `the agent came online\n${logs()}`);
  const secret = docker('exec', NAME, 'cat', '/etc/behemoth-agent/totp').stdout.trim();
  const code = () => totp.codeAt(secret, totp.stepAt());
  const nextStep = () => sleep(31_000 - (Date.now() % 30_000));
  const V = (method, p, json) => vessels.helper(method, p, { json, user: 'alice', on: agentId });

  // --- Not allowed yet -------------------------------------------------------------------
  await assert.rejects(V('GET', '/containers'), (e) => e.code === 'NOT_ALLOWED');
  let list = await vessels.servers();
  assert.deepEqual(list.find((x) => x.id === agentId), { id: agentId, name: 'Docker box', online: true, allowed: false, host: undefined });
  assert.ok(list.find((x) => x.local), 'this server is listed too (not in a container)');

  // --- Allow it (the agent's code) ------------------------------------------------------
  await assert.rejects(vessels.allowOn(agentId, '000000', 'alice'), (e) => e.code === 'BAD_CODE');
  await vessels.allowOn(agentId, code(), 'alice');
  assert.equal((await vessels.servers()).find((x) => x.id === agentId).allowed, true);
  const st = await V('GET', '/status');
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.match(st.version, /^\d+\./);

  // --- Through the HTTP routes too (routes/vessels.js — ?on=<agentId>) ------------------
  // A real Express app with a signed-in admin: the request finishes cleanly
  // (once, a router value named req.on replaced the request's own event method
  // and crashed Node when the response ended).
  const http = require('node:http');
  const api = express();
  api.use(express.json());
  api.use((req, _res, next) => ((req.session = { user: { username: 'alice', role: 'admin' } }), next()));
  api.use('/api/vessels', require(`${R}/server/src/routes/vessels`));
  const hsrv = http.createServer(api);
  await new Promise((r) => hsrv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => (hsrv.closeAllConnections(), hsrv.close(r))));
  const get = async (p) => {
    const r = await fetch(`http://127.0.0.1:${hsrv.address().port}/api/vessels${p}`);
    return { status: r.status, body: await r.json() };
  };
  const viaRoute = await get(`/containers?on=${agentId}`);
  assert.equal(viaRoute.status, 200, JSON.stringify(viaRoute.body));
  assert.ok(Array.isArray(viaRoute.body.containers));
  assert.equal((await get('/servers')).body.servers.find((x) => x.id === agentId).allowed, true);
  assert.equal((await get('/containers?on=nope')).status, 400, 'a bad server id is refused');
  assert.equal((await get(`/stacks?on=${agentId}`)).status, 200);
  await sleep(200); // a crash would happen as the responses finish

  // --- Containers -------------------------------------------------------------------------
  const made = await V('POST', '/containers', { spec: { name: web, image: RUN_IMAGE, cmd: ['node', '-e', "console.log('hello from vessels'); setInterval(() => {}, 1000)"], env: ['SECRET_TOKEN=do-not-leak'], volumes: [{ source: `bhm-va-vol-${PID}`, target: '/data' }] } });
  assert.match(made.id, /^[0-9a-f]{12}$/);
  assert.deepEqual(made.risky, []);
  t.after(() => docker('volume', 'rm', '-f', `bhm-va-vol-${PID}`));
  const all = await V('GET', '/containers');
  const row = all.containers.find((c) => c.name === web);
  assert.equal(row.state, 'running');
  assert.equal(row.vessels, true, 'labelled as made by Vessels');
  const info = await V('GET', `/containers/${web}`);
  assert.deepEqual(info.envNames.filter((n) => n === 'SECRET_TOKEN'), ['SECRET_TOKEN']);
  assert.doesNotMatch(JSON.stringify(info), /do-not-leak/, 'env VALUES never leave the agent');
  let lines = [];
  for (let i = 0; i < 20 && !lines.some((l) => /hello from vessels/.test(l)); i += 1) {
    lines = (await V('GET', `/containers/${web}/logs?tail=50`)).lines;
    await sleep(300);
  }
  assert.ok(lines.some((l) => /hello from vessels/.test(l)), JSON.stringify(lines));
  const stats = await V('GET', `/containers/${web}/stats`);
  assert.equal(typeof stats.cpuPct, 'number');
  await V('POST', `/containers/${web}/stop`);
  // The listing can still say "running" for a moment after the stop answers (seen on CI): wait for it.
  let state;
  for (let i = 0; i < 30; i += 1) {
    state = (await V('GET', '/containers')).containers.find((c) => c.name === web).state;
    if (state === 'exited') break;
    await sleep(500);
  }
  assert.equal(state, 'exited');
  await V('POST', `/containers/${web}/start`);

  // A risky one: refused without the code, WITH the reasons; a never-mount refused outright.
  const risky = await V('POST', '/containers', { spec: { name: `bhm-va-risky-${PID}`, image: RUN_IMAGE, privileged: true, network: 'host' } }).catch((e) => e);
  assert.equal(risky.code, 'NEEDS_CODE');
  assert.deepEqual(risky.risky, ['privileged (full access to the host)', "uses the host's network"]);
  const never = await V('POST', '/containers', { spec: { image: RUN_IMAGE, volumes: [{ source: '/etc/behemoth-agent', target: '/x' }] } }).catch((e) => e);
  assert.equal(never.status, 403);
  assert.match(never.message, /never mounted/);
  const unknown = await V('POST', '/containers', { spec: { image: RUN_IMAGE, binds: ['/:/host'] } }).catch((e) => e);
  assert.match(unknown.message, /Unknown setting "binds"/);

  // exec: always the agent's code.
  await assert.rejects(V('POST', `/containers/${web}/exec`, { cmd: ['node', '-v'] }), (e) => e.code === 'BAD_CODE');
  await nextStep();
  const ex = await V('POST', `/containers/${web}/exec`, { cmd: ['node', '-e', 'console.log(6*7)'], code: code() });
  assert.equal(ex.exitCode, 0);
  assert.equal(ex.output.trim(), '42');

  // --- Images, volumes, networks ------------------------------------------------------------
  assert.ok((await V('GET', '/images')).images.some((i) => i.tags.includes(RUN_IMAGE)));
  assert.ok((await V('GET', '/volumes')).volumes.some((v) => v.name === `bhm-va-vol-${PID}`));
  assert.ok((await V('GET', '/networks')).networks.some((n) => n.name === 'bridge'));
  await assert.rejects(V('POST', '/images/pull', { image: 'Not An Image' }), /Image: like/);

  // --- A compose stack: only in an approved site's folder -----------------------------------
  await assert.rejects(V('GET', `/compose?dir=${SHOP}`), (e) => e.code === 'NOT_APPROVED');
  const site = { _id: crypto.randomBytes(12).toString('hex'), name: 'Shop', root: SHOP, logs: [], process: { kind: 'none' } };
  await nextStep();
  await agents.send(agentId, 'approve', { entry: siteToEntry(site), code: code() }, { by: 'alice' });
  const stack = await V('GET', `/compose?dir=${SHOP}`);
  assert.equal(stack.project, `site-shop-${PID}`);
  assert.deepEqual(stack.services, [{ name: 'web', image: RUN_IMAGE }]);
  assert.deepEqual(stack.risky, []);
  const up = await V('POST', '/compose', { dir: SHOP, op: 'up' });
  assert.equal(up.ok, true);
  let ps = [];
  for (let i = 0; i < 20 && !ps.some((c) => c.state === 'running'); i += 1) {
    ps = (await V('GET', `/compose?dir=${SHOP}`)).containers;
    await sleep(500);
  }
  assert.ok(ps.some((c) => c.service === 'web' && c.state === 'running'), JSON.stringify(ps));
  let slog = [];
  for (let i = 0; i < 20 && !slog.some((l) => /stack up/.test(l)); i += 1) {
    slog = (await V('GET', `/compose/logs?dir=${SHOP}&service=web&tail=20`)).lines;
    await sleep(300);
  }
  assert.ok(slog.some((l) => /stack up/.test(l)), JSON.stringify(slog));
  assert.equal((await V('POST', '/compose', { dir: SHOP, op: 'down' })).ok, true);
  await assert.rejects(V('GET', '/compose?dir=/etc'), /system folder|isn't the folder/);

  // --- ai.http (Phase 20): only to an AI-engine container's 127.0.0.1 port -----------------
  const enginePort = 21000 + (PID % 9000);
  const plainPort = enginePort + 1;
  const engineSrc = `require('http').createServer((q, s) => s.end(JSON.stringify({ engine: true, path: q.url }))).listen(7000)`;
  const engine = `bhm-va-engine-${PID}`;
  const plain = `bhm-va-plain-${PID}`;
  t.after(() => docker('rm', '-f', engine, plain));
  assert.equal(docker('run', '-d', '--name', engine, '--label', 'org.behemoth.ai-engine=test', '-p', `127.0.0.1:${enginePort}:7000`, RUN_IMAGE, 'node', '-e', engineSrc).status, 0);
  assert.equal(docker('run', '-d', '--name', plain, '-p', `127.0.0.1:${plainPort}:7000`, RUN_IMAGE, 'node', '-e', engineSrc).status, 0);
  t.after(await bridgeForward(enginePort)); // Linux: the agent's container reaches the engine's 127.0.0.1 port
  let ai;
  for (let i = 0; i < 20; i += 1) {
    ai = await agents.send(agentId, 'ai.http', { port: enginePort, method: 'GET', path: '/api/version?x=1' }, { by: 'alice' }).catch((e) => e);
    if (ai.status === 200) break;
    await sleep(500);
  }
  assert.deepEqual(ai, { status: 200, body: { engine: true, path: '/api/version?x=1' } }, JSON.stringify(ai));
  assert.equal((await agents.send(agentId, 'ai.http', { port: plainPort, method: 'GET', path: '/' }, { by: 'alice' }).catch((e) => e)).code, 'NOT_ENGINE', "an ordinary container's port is refused");
  assert.equal((await agents.send(agentId, 'ai.http', { port: 22, method: 'GET', path: '/' }, { by: 'alice' }).catch((e) => e)).code, 'NOT_ENGINE', 'SSH is not an engine');
  assert.match((await agents.send(agentId, 'ai.http', { port: enginePort, method: 'GET', path: 'http://evil/' }, { by: 'alice' }).catch((e) => e)).message, /Bad path/);
  assert.match((await agents.send(agentId, 'ai.http', { port: enginePort, method: 'PUT', path: '/' }, { by: 'alice' }).catch((e) => e)).message, /GET, POST or DELETE/);

  // --- Remove + stop allowing -------------------------------------------------------------
  await V('DELETE', `/containers/${web}`);
  assert.equal((await V('GET', '/containers')).containers.some((c) => c.name === web), false);
  await nextStep();
  await vessels.disallowOn(agentId, code(), 'alice');
  await assert.rejects(V('GET', '/containers'), (e) => e.code === 'NOT_ALLOWED');
  list = await vessels.servers();
  assert.equal(list.find((x) => x.id === agentId).allowed, false);
});
