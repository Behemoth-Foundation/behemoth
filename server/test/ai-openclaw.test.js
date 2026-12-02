/**
 * =============================================================================
 * test/ai-openclaw.test.js — OpenClaw as a Vessels app (Phase 20, slice 3)
 * =============================================================================
 * The Docker helper runs as THIS user against the real Docker (as in
 * ai-engines.test.js), with a stand-in for the ops helper's code check (two
 * one-time codes). Then, for real:
 *   - creating OpenClaw is RISKY: no code → NEEDS_CODE ("runs OpenClaw…"),
 *     a wrong code → refused; with the code → the pinned image (digest), its
 *     gateway on 127.0.0.1 ONLY, its own volume, the bhm-ai network, no host
 *     folder (no docker.sock), no-new-privileges; it comes up and answers
 *   - OpenClaw itself refuses a made-up identity and no identity (only
 *     Behemoth's secret one works)
 *   - Behemoth's OpenClaw port (ai/openclawProxy.js), with real sessions:
 *       not signed in → 401 (a page for a browser); a viewer → 403; an admin
 *       → OpenClaw's UI; a WebSocket from OpenClaw's origin → OpenClaw's
 *       handshake (connect.challenge); from another origin → 403; a forged
 *       x-behemoth-user without a session → 401; Behemoth's session cookie
 *       is never passed on (its other cookies are)
 *   - AI Chat: OpenClaw is a target for admins only; a message reaches it
 *     (as Behemoth's identity) and its answer — or its error, with no model
 *     set up in it — comes back
 *   - re-create (another code): a new secret — the old identity is refused,
 *     the volume (OpenClaw's own settings) is kept
 *   - remove → the container goes, the volume stays
 * Needs Docker, internet (the ≈ 3 GB image, once) and the throwaway MongoDB.
 * =============================================================================
 */

const BASE = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099';
process.env.BEHEMOTH_MONGODB_URI = `${BASE}/bhm_test_ai_openclaw`;
process.env.NODE_ENV = 'development';
process.env.DEV_SKIP_SECURITY_PROMPTS = 'true';
process.env.BEHEMOTH_ORIGIN = 'http://localhost:5173';
const SOCK = `/tmp/bhmoc-${process.pid}.sock`;
const OPS = `/tmp/bhmoc-ops-${process.pid}.sock`;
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

/** A WebSocket handshake by hand → { status, head, firstFrame } (the first text frame, if any). */
function wsHandshake(port, headers) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const lines = ['GET / HTTP/1.1', `Host: localhost:${port}`, 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      s.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    const done = (out) => {
      s.destroy();
      resolve(out);
    };
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.subarray(0, end).toString('utf8');
      const status = Number(head.split(' ')[1]);
      if (status !== 101) return done({ status, head, body: buf.subarray(end + 4).toString('utf8') });
      const f = buf.subarray(end + 4);
      if (f.length < 2) return;
      let len = f[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (f.length < 4) return;
        len = f.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (f.length < 10) return;
        len = Number(f.readBigUInt64BE(2));
        off = 10;
      }
      if (f.length < off + len) return;
      return done({ status, head, firstFrame: f.subarray(off, off + len).toString('utf8') });
    });
    s.on('error', reject);
    setTimeout(() => done({ status: 0, head: 'timeout' }), 20_000);
  });
}

const get = (port, p, headers = {}) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
      })
      .on('error', reject);
  });

test('OpenClaw: risky to create, its own port behind Behemoth’s sign-in, AI Chat, re-create, remove', { timeout: 1_500_000 }, async (t) => {
  if (docker('info', '--format', '{{.ServerVersion}}').status !== 0) return t.skip('Docker is not running');
  if (process.env.BEHEMOTH_TEST_SKIP_BIG_IMAGES) return t.skip('BEHEMOTH_TEST_SKIP_BIG_IMAGES is set (multi-GB images — CI)');
  // The stand-in ops helper: two one-time codes.
  const codes = new Set(['246810', '135790']);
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
  const ocPort = await freePort();
  const proxyPort = await freePort();
  process.env.BEHEMOTH_OPENCLAW_PORT = String(proxyPort); // read when config loads (below)
  const helper = spawn(process.execPath, [`${R}/docker-helper/helper.js`], { env: { ...process.env, DOCKER_HELPER_ALLOW_USER: '1', DOCKER_HELPER_SOCKET: SOCK, DOCKER_HELPER_GID: String(process.getgid()), DOCKER_SOCK: dockerSocket(), OPS_SOCKET: OPS }, stdio: 'ignore' });
  t.after(() => {
    helper.kill();
    ops.close();
    docker('rm', '-f', 'bhm-openclaw');
    docker('volume', 'rm', '-f', 'bhm-openclaw'); // checked to SURVIVE a remove — then cleaned up here
    fs.rmSync(SOCK, { force: true });
    fs.rmSync(OPS, { force: true });
  });
  for (let i = 0; i < 40 && !fs.existsSync(SOCK); i++) await sleep(100);
  docker('rm', '-f', 'bhm-openclaw');
  docker('volume', 'rm', '-f', 'bhm-openclaw');

  const config = require(`${R}/server/src/config/env`);
  assert.equal(config.openclaw.port, proxyPort);
  assert.equal(config.openclaw.publicPort, proxyPort, 'without a proxy (development) the browser uses the listen port');
  const db = require(`${R}/server/src/config/db`);
  await db.connect();
  t.after(() => db.getClient().close());
  const dbo = db.getClient().db();
  await dbo.dropDatabase();
  const openclaw = require(`${R}/server/src/ai/openclaw`);
  const proxy = require(`${R}/server/src/ai/openclawProxy`);
  const chat = require(`${R}/server/src/ai/chat`);
  assert.deepEqual(openclaw.origins(), [`http://localhost:${proxyPort}`], "Behemoth's origins with OpenClaw's port");

  // --- Creating it is RISKY ----------------------------------------------------------------
  const noCode = await openclaw.create({ port: ocPort }, 'alice').catch((e) => e);
  assert.equal(noCode.code, 'NEEDS_CODE', noCode.message);
  assert.ok(noCode.risky.some((r) => /OpenClaw, an AI agent that runs tools/.test(r)), JSON.stringify(noCode.risky));
  const badCode = await openclaw.create({ port: ocPort, code: '000000' }, 'alice').catch((e) => e);
  assert.equal(badCode.status, 403, badCode.message);
  await assert.rejects(openclaw.create({ port: 80, code: '246810' }, 'alice'), /1024 to 65535/);
  assert.equal((await openclaw.status('alice')).set, false);

  try {
    await openclaw.create({ port: ocPort, code: '246810' }, 'alice');
  } catch (err) {
    if (/pull|download|registry|timeout/i.test(err.message)) return t.skip(`couldn't get the image: ${err.message}`);
    throw err;
  }
  await assert.rejects(openclaw.create({ port: ocPort, code: '135790' }, 'alice'), /already set up/);
  codes.add('135790'); // (refused before the helper — the code wasn't used)
  const insp = JSON.parse(docker('container', 'inspect', 'bhm-openclaw').stdout)[0];
  assert.ok(insp.Config.Image.includes('@sha256:e73f689d'), 'the pinned digest');
  assert.deepEqual(insp.HostConfig.PortBindings['18789/tcp'], [{ HostIp: '127.0.0.1', HostPort: String(ocPort) }], '127.0.0.1 only — never the internet');
  assert.deepEqual(Object.keys(insp.HostConfig.PortBindings), ['18789/tcp'], 'only the gateway');
  assert.ok(insp.Mounts.every((m) => m.Type === 'volume'), 'no host folder (no docker.sock)');
  assert.ok(insp.Mounts.some((m) => m.Name === 'bhm-openclaw' && m.Destination === '/home/node/.openclaw'));
  assert.ok(Object.keys(insp.NetworkSettings.Networks).includes('bhm-ai'), 'on the AI network');
  assert.equal(insp.HostConfig.Privileged, false);
  assert.deepEqual(insp.HostConfig.SecurityOpt, ['no-new-privileges:true']);
  assert.equal(insp.Config.Labels['org.behemoth.app'], 'openclaw');
  assert.equal(insp.Config.User, 'node');
  const stored = await dbo.collection('behemothSettings').findOne({ _id: 'openclaw' });
  assert.ok(stored.secret && !/^[0-9a-f]{64}$/.test(String(stored.secret)), 'the secret is SEALED in MongoDB');

  // It comes up.
  let st;
  for (let i = 0; i < 90; i += 1) {
    st = await openclaw.status('alice');
    if (st.answers) break;
    await sleep(2000);
  }
  assert.ok(st.answers, `OpenClaw answers (${st.state} ${st.detail}) ${docker('logs', '--tail', '20', 'bhm-openclaw').stderr.slice(-800)}`);
  assert.equal(st.originsChanged, false);
  // Its config: Behemoth's gateway section included; the terminal off.
  const cfg = JSON.parse(docker('exec', 'bhm-openclaw', 'cat', '/home/node/.openclaw/openclaw.json').stdout);
  assert.deepEqual(cfg.gateway, { $include: './behemoth-gateway.json' });
  const gw = JSON.parse(docker('exec', 'bhm-openclaw', 'cat', '/home/node/.openclaw/behemoth-gateway.json').stdout);
  assert.equal(gw.auth.mode, 'trusted-proxy');
  assert.equal(gw.terminal.enabled, false);
  assert.equal(gw.trustedProxies.length, 1, 'ONE trusted address: the network gateway');

  // --- OpenClaw itself: only Behemoth's secret identity -------------------------------------
  const fwd = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'example' };
  assert.ok([401, 403].includes((await get(ocPort, '/v1/models')).status), 'no identity → refused');
  assert.equal((await get(ocPort, '/v1/models', { ...fwd, 'x-behemoth-user': 'behemoth-guess' })).status, 401, 'a made-up identity → refused');
  const a = await openclaw.access();
  assert.equal((await get(ocPort, '/v1/models', { ...fwd, 'x-behemoth-user': a.identity })).status, 200, "Behemoth's identity → in");

  // --- Behemoth's OpenClaw port --------------------------------------------------------------
  const srv = proxy.start();
  t.after(() => (srv.closeAllConnections(), srv.close()));
  for (let i = 0; i < 40 && !srv.listening; i++) await sleep(50);
  config.devSkipLogin = false;
  const anon = await get(proxyPort, '/', { accept: 'text/html' });
  assert.equal(anon.status, 401);
  assert.match(anon.body, /sign in to Behemoth/i, 'a page that says what to do');
  assert.equal((await get(proxyPort, '/v1/models')).status, 401, 'fetch → JSON 401');
  // Sessions: DEV_SKIP_LOGIN signs in the first request; the cookie then works on its own.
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
  assert.equal(ui.status, 200);
  assert.match(ui.body, /OpenClaw/i, "OpenClaw's own UI, through Behemoth");
  assert.equal((await get(proxyPort, '/', { accept: 'text/html', cookie: viewer })).status, 403, 'viewers: no');
  const audited = require(`${R}/server/src/utils/audit`).recent(50);
  assert.ok(audited.some((e) => e.event === 'console.ai.openclaw.opened' && e.srcuser === 'ann'));
  assert.ok(audited.some((e) => e.event === 'console.ai.openclaw.denied' && e.srcuser === 'vic'));

  // The WebSocket.
  const origin = `http://localhost:${proxyPort}`;
  const ws = await wsHandshake(proxyPort, { Origin: origin, Cookie: admin });
  assert.equal(ws.status, 101, ws.head);
  assert.match(ws.firstFrame || '', /connect\.challenge/, "OpenClaw's handshake, through Behemoth");
  assert.equal((await wsHandshake(proxyPort, { Origin: 'http://localhost:5173', Cookie: admin })).status, 403, "another origin (even Behemoth's own) → refused");
  assert.equal((await wsHandshake(proxyPort, { Origin: 'https://evil.example', Cookie: admin })).status, 403);
  assert.equal((await wsHandshake(proxyPort, { Origin: origin, 'x-behemoth-user': a.identity })).status, 401, 'a forged identity without a session → refused');
  assert.equal((await wsHandshake(proxyPort, { Origin: origin, Cookie: viewer })).status, 403);

  // What goes on to OpenClaw: no session cookie, no browser-sent identity.
  const fake = { headers: { cookie: `${config.session.cookieName}=s%3Asecret; oc_ui=1`, 'x-behemoth-user': 'forged', 'x-forwarded-for': '1.2.3.4', 'x-openclaw-scopes': 'operator.admin', accept: 'text/html' }, protocol: 'http', ip: '::ffff:127.0.0.1', get: (n) => ({ host: 'localhost:1' })[n.toLowerCase()] };
  const out = proxy.forwardHeaders(fake, 'behemoth-x');
  assert.equal(out.cookie, 'oc_ui=1', "Behemoth's session cookie removed, OpenClaw's kept");
  assert.equal(out['x-behemoth-user'], 'behemoth-x');
  assert.equal(out['x-forwarded-for'], '192.0.2.1', 'a loopback client → the documentation address');
  assert.equal(out['x-openclaw-scopes'], undefined);

  // --- AI Chat ---------------------------------------------------------------------------------
  const tAdmin = await chat.targets('ann', 'admin');
  assert.ok(tAdmin.some((x) => x.type === 'openclaw'), 'admins can talk to OpenClaw');
  assert.ok(!(await chat.targets('vic', 'viewer')).some((x) => x.type === 'openclaw'));
  await assert.rejects(chat.create({ target: { type: 'openclaw', model: 'openclaw/default' } }, 'vic', 'viewer'), /Only admins/);
  const { chat: c1 } = await chat.create({ target: { type: 'openclaw', model: 'openclaw/default' } }, 'ann', 'admin');
  const events = [];
  const msg = await chat.send(c1.id, 'Say hello.', 'ann', (ev) => events.push(ev), undefined, 'admin');
  // No model is set up IN OpenClaw here: its default (an OpenAI model) has no
  // key — OpenClaw streams that as an error, which AI Chat shows. Never a
  // Behemoth sign-in problem.
  assert.ok(msg.content || msg.error, JSON.stringify(events).slice(0, 500));
  if (msg.error) assert.ok(events.some((e) => e.t === 'error'), 'the error reaches the browser');
  // Refused at OpenClaw's door would be "The model answered 401/403"; an error
  // streamed BY OpenClaw (from the model it calls) is "The model: …".
  assert.doesNotMatch(String(msg.error || ''), /^The model answered (401|403)/, `reached OpenClaw as Behemoth: ${msg.error}`);
  await assert.rejects(chat.send(c1.id, 'again', 'vic', () => {}, undefined, 'viewer'), /No such conversation/, "someone else's conversation");

  // --- Re-create: a new secret; the volume (OpenClaw's own settings) stays -------------------
  docker('exec', 'bhm-openclaw', 'sh', '-c', 'echo kept > /home/node/.openclaw/behemoth-test-marker');
  const old = a.identity;
  await assert.rejects(openclaw.recreate({}, 'alice'), (e) => e.code === 'NEEDS_CODE');
  await openclaw.recreate({ code: '135790' }, 'alice');
  for (let i = 0; i < 90; i += 1) {
    st = await openclaw.status('alice');
    if (st.answers) break;
    await sleep(2000);
  }
  assert.ok(st.answers, 'answers again after re-create');
  const a2 = await openclaw.access();
  assert.notEqual(a2.identity, old);
  assert.equal((await get(ocPort, '/v1/models', { ...fwd, 'x-behemoth-user': old })).status, 401, 'the old identity → refused');
  assert.equal(docker('exec', 'bhm-openclaw', 'cat', '/home/node/.openclaw/behemoth-test-marker').stdout.trim(), 'kept');

  // --- Remove: the container goes, the volume stays ---------------------------------------------
  await openclaw.remove('alice');
  assert.notEqual(docker('container', 'inspect', 'bhm-openclaw').status, 0, 'the container is gone');
  assert.equal(docker('volume', 'inspect', 'bhm-openclaw').status, 0, 'its volume stays');
  assert.equal((await openclaw.status('alice')).set, false);
  assert.equal((await get(proxyPort, '/', { accept: 'text/html', cookie: admin })).status, 404, 'not set up → says so');
});
