/**
 * =============================================================================
 * test/ai-hermes.test.js — Hermes Agent as a Vessels app (Phase 20d)
 * =============================================================================
 * The Docker helper runs as THIS user against the real Docker, with a
 * stand-in for the ops helper's code check (one-time codes). Then, for real:
 *   - creating Hermes is RISKY: no code → NEEDS_CODE ("runs Hermes Agent…"),
 *     a wrong code → refused; an engine without a 64K window → refused
 *     BEFORE the image is pulled; with the code → the pinned image (digest),
 *     its two ports on 127.0.0.1 ONLY, its own volume, the bhm-ai network,
 *     no host folder, no-new-privileges; it comes up and answers
 *   - Hermes itself: its dashboard refuses no token and a made-up one; its
 *     API refuses a made-up key (only Behemoth's sealed secrets work)
 *   - Behemoth's Hermes port (ai/hermesProxy.js), with real sessions: not
 *     signed in → 401; a viewer → 403; an admin → Hermes's own UI and API;
 *     a WebSocket ticket fetched through it opens Hermes's WebSocket; a
 *     WebSocket from another origin → 403; a browser's own bearer /
 *     X-Hermes-Session-Token / session cookie never reaches Hermes
 *   - AI Chat: Hermes is a target for admins only; a message reaches it with
 *     its key (no model set up in it here: its own error comes back)
 *   - re-create (another code): new secrets — the old token is refused, the
 *     volume is kept; remove → the container goes, the volume stays
 * Needs Docker, internet (the ≈ 4.4 GB image, once) and the throwaway MongoDB.
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_ai_hermes`;
process.env.NODE_ENV = 'development';
process.env.DEV_SKIP_SECURITY_PROMPTS = 'true';
process.env.BEHEMOTH_ORIGIN = 'http://localhost:5173';
const SOCK = `/tmp/bhmhm-${process.pid}.sock`;
const OPS = `/tmp/bhmhm-ops-${process.pid}.sock`;
process.env.BEHEMOTH_DOCKER_SOCKET = SOCK;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const R = path.join(__dirname, '..', '..');
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 900_000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
const dockerSocket = () => {
  const h = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}').stdout.trim();
  return h.startsWith('unix://') ? h.slice(7) : '/var/run/docker.sock';
};

/** A WebSocket handshake by hand → { status, head }. */
function wsHandshake(port, p, headers) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const lines = [`GET ${p} HTTP/1.1`, `Host: localhost:${port}`, 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      s.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      s.destroy();
      resolve({ status: Number(buf.split(' ')[1]), head: buf.slice(0, end) });
    });
    s.on('error', reject);
    setTimeout(() => (s.destroy(), resolve({ status: 0, head: 'timeout' })), 20_000);
  });
}

const request = (port, method, p, headers = {}, body) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
const get = (port, p, headers) => request(port, 'GET', p, headers);

test('Hermes Agent: risky to create, its own port behind Behemoth’s sign-in, AI Chat, re-create, remove', { timeout: 1_800_000 }, async (t) => {
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (process.env.BEHEMOTH_TEST_SKIP_BIG_IMAGES) return t.skip('BEHEMOTH_TEST_SKIP_BIG_IMAGES is set (multi-GB images — CI)');
  const codes = new Set(['112233', '445566']);
  fs.rmSync(OPS, { force: true });
  const ops = http
    .createServer((q, s) => {
      let b = '';
      q.on('data', (d) => (b += d));
      q.on('end', () => {
        const c = JSON.parse(b || '{}').code;
        if (q.url === '/verify' && codes.delete(c)) return s.end('{}');
        s.writeHead(403).end(JSON.stringify({ error: 'Wrong or already-used server code.' }));
      });
    })
    .listen(OPS);
  const [dashPort, apiPort, proxyPort] = [await freePort(), await freePort(), await freePort()];
  process.env.BEHEMOTH_HERMES_PORT = String(proxyPort);
  const helper = spawn(process.execPath, [`${R}/docker-helper/helper.js`], { env: { ...process.env, DOCKER_HELPER_ALLOW_USER: '1', DOCKER_HELPER_SOCKET: SOCK, DOCKER_HELPER_GID: String(process.getgid()), DOCKER_SOCK: dockerSocket(), OPS_SOCKET: OPS }, stdio: 'ignore' });
  t.after(() => {
    helper.kill();
    ops.close();
    docker('rm', '-f', 'bhm-hermes');
    docker('volume', 'rm', '-f', 'bhm-hermes'); // checked to SURVIVE a remove — then cleaned up here
    fs.rmSync(SOCK, { force: true });
    fs.rmSync(OPS, { force: true });
  });
  for (let i = 0; i < 40 && !fs.existsSync(SOCK); i++) await sleep(100);
  docker('rm', '-f', 'bhm-hermes');
  docker('volume', 'rm', '-f', 'bhm-hermes');

  const config = require(`${R}/server/src/config/env`);
  assert.equal(config.hermes.port, proxyPort);
  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  t.after(() => db.getClient().close());
  const dbo = db.getClient().db();
  await dbo.dropDatabase();
  const hermes = require(`${R}/server/src/ai/hermes`);
  const proxy = require(`${R}/server/src/ai/hermesProxy`);
  const chat = require(`${R}/server/src/ai/chat`);
  assert.deepEqual(hermes.origins(), [`http://localhost:${proxyPort}`]);

  // --- Refusals first (nothing pulled) ----------------------------------------------------
  const noCode = await hermes.create({ port: dashPort, apiPort }, 'alice').catch((e) => e);
  assert.equal(noCode.code, 'NEEDS_CODE', noCode.message);
  assert.ok(noCode.risky.some((r) => /Hermes Agent, an AI agent that runs tools/.test(r)), JSON.stringify(noCode.risky));
  assert.equal((await hermes.create({ port: dashPort, apiPort, code: '000000' }, 'alice').catch((e) => e)).status, 403);
  await assert.rejects(hermes.create({ port: dashPort, apiPort: dashPort, code: '112233' }, 'alice'), /must differ/);
  // An engine without a 64K window is refused (before anything is pulled).
  const small = await dbo.collection('aiEngines').insertOne({ kind: 'llamacpp', on: null, name: 'bhm-ai-llamacpp', port: 18080, model: 'a/b', network: 'bhm-ai', ctx: 0 });
  const tooSmall = await hermes.create({ port: dashPort, apiPort, engineId: String(small.insertedId), model: 'a/b', code: '112233' }, 'alice').catch((e) => e);
  assert.equal(tooSmall.code, 'CONTEXT_TOO_SMALL', tooSmall.message);
  assert.equal(codes.size, 2, 'refused before the helper — no code used');

  // --- Create for real -------------------------------------------------------------------
  try {
    await hermes.create({ port: dashPort, apiPort, code: '112233' }, 'alice');
  } catch (err) {
    if (/pull|download|registry|timeout/i.test(err.message)) return t.skip(`couldn't get the image: ${err.message}`);
    throw err;
  }
  const insp = JSON.parse(docker('container', 'inspect', 'bhm-hermes').stdout)[0];
  assert.ok(insp.Config.Image.includes('@sha256:d6746a08'), 'the pinned digest');
  assert.deepEqual(insp.HostConfig.PortBindings['9119/tcp'], [{ HostIp: '127.0.0.1', HostPort: String(dashPort) }], '127.0.0.1 only');
  assert.deepEqual(insp.HostConfig.PortBindings['8642/tcp'], [{ HostIp: '127.0.0.1', HostPort: String(apiPort) }], '127.0.0.1 only');
  assert.deepEqual(Object.keys(insp.HostConfig.PortBindings).sort(), ['8642/tcp', '9119/tcp']);
  assert.ok(insp.Mounts.every((m) => m.Type === 'volume'), 'no host folder (no docker.sock)');
  assert.ok(insp.Mounts.some((m) => m.Name === 'bhm-hermes' && m.Destination === '/opt/data'));
  assert.ok(Object.keys(insp.NetworkSettings.Networks).includes('bhm-ai'));
  assert.notEqual(insp.HostConfig.NetworkMode, 'host');
  assert.equal(insp.HostConfig.Privileged, false);
  assert.deepEqual(insp.HostConfig.SecurityOpt, ['no-new-privileges:true']);
  const stored = await dbo.collection('behemothSettings').findOne({ _id: 'hermes' });
  assert.ok(!/^[0-9a-f]{64}$/.test(String(stored.token)) && !/^[0-9a-f]{64}$/.test(String(stored.apiKey)), 'both secrets SEALED in MongoDB');

  let st;
  for (let i = 0; i < 120; i += 1) {
    st = await hermes.status('alice');
    if (st.answers) break;
    await sleep(2000);
  }
  assert.ok(st.answers, `Hermes answers (${st.state} ${st.detail}) ${docker('logs', '--tail', '20', 'bhm-hermes').stdout.slice(-800)}`);

  // --- Hermes itself: only Behemoth's secrets ---------------------------------------------
  const a = await hermes.access();
  assert.equal((await get(dashPort, '/api/sessions')).status, 401, 'no token → refused');
  assert.equal((await get(dashPort, '/api/sessions', { authorization: 'Bearer made-up' })).status, 401);
  assert.equal((await get(dashPort, '/api/sessions', { authorization: `Bearer ${a.token}` })).status, 200, "Behemoth's token → in");
  assert.equal((await get(apiPort, '/v1/models', { authorization: 'Bearer made-up' })).status, 401, 'its API: a made-up key → refused');
  assert.equal((await get(apiPort, '/v1/models', { authorization: `Bearer ${a.apiKey}` })).status, 200);

  // --- Behemoth's Hermes port ----------------------------------------------------------------
  const srv = proxy.start();
  t.after(() => (srv.closeAllConnections(), srv.close()));
  for (let i = 0; i < 40 && !srv.listening; i++) await sleep(50);
  config.devSkipLogin = false;
  const anon = await get(proxyPort, '/', { accept: 'text/html' });
  assert.equal(anon.status, 401);
  assert.match(anon.body, /sign in to Behemoth/i);
  assert.equal((await get(proxyPort, '/api/sessions', { authorization: `Bearer ${a.token}` })).status, 401, "even with Hermes's own token: Behemoth's sign-in first");
  const users = dbo.collection('consoleUsers');
  await users.insertMany([
    { username: 'ann', role: 'admin', active: true, createdAt: new Date(0) },
    { username: 'vic', role: 'viewer', active: true, createdAt: new Date(1) },
  ]);
  const cookieFor = async (username) => {
    config.devSkipLogin = true;
    config.devLoginAs = username;
    const r = await get(proxyPort, '/', { accept: 'text/html' });
    config.devSkipLogin = false;
    const c = (r.headers['set-cookie'] || []).find((x) => x.startsWith(`${config.session.cookieName}=`));
    assert.ok(c, `a session for ${username}`);
    return c.split(';')[0];
  };
  const admin = await cookieFor('ann');
  const viewer = await cookieFor('vic');
  const ui = await get(proxyPort, '/', { accept: 'text/html', cookie: admin });
  assert.equal(ui.status, 200, 'no login page: Behemoth signs Hermes in');
  assert.match(ui.body, /Hermes/i);
  assert.equal((await get(proxyPort, '/api/sessions', { cookie: admin })).status, 200, "Hermes's API through Behemoth");
  assert.equal((await get(proxyPort, '/', { accept: 'text/html', cookie: viewer })).status, 403);

  // A WebSocket: a one-time ticket through the proxy (a change → from Hermes's origin), then the socket.
  const origin = `http://localhost:${proxyPort}`;
  assert.equal((await request(proxyPort, 'POST', '/api/auth/ws-ticket', { cookie: admin, origin: 'https://evil.example' }, {})).status, 403, 'a POST from another origin → refused');
  const tk = await request(proxyPort, 'POST', '/api/auth/ws-ticket', { cookie: admin, origin }, {});
  assert.equal(tk.status, 200, tk.body);
  const ticket = JSON.parse(tk.body).ticket;
  assert.ok(ticket);
  const ws = await wsHandshake(proxyPort, `/api/ws?ticket=${encodeURIComponent(ticket)}`, { Origin: origin, Cookie: admin });
  assert.equal(ws.status, 101, ws.head);
  assert.equal((await wsHandshake(proxyPort, '/api/ws', { Origin: 'http://localhost:5173', Cookie: admin })).status, 403, "another origin (even Behemoth's own) → refused");
  assert.equal((await wsHandshake(proxyPort, '/api/ws', { Origin: origin, Cookie: viewer })).status, 403);

  // What goes on to Hermes: Behemoth's bearer only.
  const fake = { headers: { cookie: `${config.session.cookieName}=s%3Asecret; other=1`, authorization: 'Bearer browser', 'x-hermes-session-token': 'browser', 'x-forwarded-for': '1.2.3.4', accept: 'text/html' }, protocol: 'http', ip: '127.0.0.1', get: () => '' };
  const out = proxy.forwardHeaders(fake, 'tok');
  assert.equal(out.authorization, 'Bearer tok');
  assert.equal(out['x-hermes-session-token'], undefined);
  assert.equal(out['x-forwarded-for'], undefined);
  assert.equal(out.cookie, 'other=1', "Behemoth's session cookie removed");

  // --- AI Chat ---------------------------------------------------------------------------------
  assert.ok((await chat.targets('ann', 'admin')).some((x) => x.type === 'hermes'));
  assert.ok(!(await chat.targets('vic', 'viewer')).some((x) => x.type === 'hermes'));
  await assert.rejects(chat.create({ target: { type: 'hermes' } }, 'vic', 'viewer'), /Only admins/);
  const { chat: c1 } = await chat.create({ target: { type: 'hermes' } }, 'ann', 'admin');
  const events = [];
  const msg = await chat.send(c1.id, 'Say hello.', 'ann', (ev) => events.push(ev), undefined, 'admin');
  // No model is set up IN Hermes here: its own error (not a refused key) comes back.
  assert.ok(msg.content || msg.error, JSON.stringify(events).slice(0, 500));
  assert.doesNotMatch(String(msg.error || ''), /^The model answered (401|403)/, `reached Hermes with its key: ${msg.error}`);

  // --- Re-create: new secrets; the volume stays -----------------------------------------------
  docker('exec', 'bhm-hermes', 'sh', '-c', 'echo kept > /opt/data/behemoth-test-marker');
  await assert.rejects(hermes.recreate({}, 'alice'), (e) => e.code === 'NEEDS_CODE');
  await hermes.recreate({ code: '445566' }, 'alice');
  for (let i = 0; i < 120; i += 1) {
    st = await hermes.status('alice');
    if (st.answers) break;
    await sleep(2000);
  }
  assert.ok(st.answers, 'answers again after re-create');
  const a2 = await hermes.access();
  assert.notEqual(a2.token, a.token);
  assert.equal((await get(dashPort, '/api/sessions', { authorization: `Bearer ${a.token}` })).status, 401, 'the old token → refused');
  assert.equal(docker('exec', 'bhm-hermes', 'cat', '/opt/data/behemoth-test-marker').stdout.trim(), 'kept');

  // --- Remove ------------------------------------------------------------------------------------
  await hermes.remove('alice');
  assert.notEqual(docker('container', 'inspect', 'bhm-hermes').status, 0, 'the container is gone');
  assert.equal(docker('volume', 'inspect', 'bhm-hermes').status, 0, 'its volume stays');
  assert.equal((await hermes.status('alice')).set, false);
  assert.equal((await get(proxyPort, '/', { accept: 'text/html', cookie: admin })).status, 404);
});
