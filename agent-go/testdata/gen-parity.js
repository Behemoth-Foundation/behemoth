#!/usr/bin/env node
/**
 * =============================================================================
 * agent-go/testdata/gen-parity.js — Test vectors FROM the JavaScript side
 * =============================================================================
 * parity_test.go runs this (node) and checks the Go agent gives exactly the
 * same answers as the code it must interoperate with:
 *   canonical + Ed25519 signatures   agent/lib/http.js  (server verifyRequest)
 *   allow-list fingerprints          server/src/agents/hash.js
 *   TOTP codes                       agent/lib/totp.js
 *   risky env names                  agent/lib/allow.js
 *   signed releases                  scripts/sign-agent.js
 *   hosting: checks + nginx files    ops-helper/hosting.js (Phase 16)
 *   Docker rules (Vessels)           docker-helper/rules.js (Phase 18b)
 * Prints JSON to stdout. Deterministic (fixed keys + inputs).
 * =============================================================================
 */
const crypto = require('node:crypto');
const path = require('node:path');
const R = path.join(__dirname, '..', '..');
const { canonical } = require(`${R}/agent/lib/http`);
const { siteHash, deployHash, hostHash, dockerHash, backupHash } = require(`${R}/server/src/agents/hash`);
const dockerRules = require(`${R}/docker-helper/rules`);
const totp = require(`${R}/agent/lib/totp`);
const { riskyEnv } = require(`${R}/agent/lib/allow`);
const { signManifest } = require(`${R}/scripts/sign-agent`);
const hosting = require(`${R}/ops-helper/hosting`);

// A fixed Ed25519 key from a fixed seed (PKCS#8 = prefix + 32-byte seed).
const keyFrom = (seedHex) => crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seedHex, 'hex')]), format: 'der', type: 'pkcs8' });
const key = keyFrom('11'.repeat(32));
const relKey = keyFrom('22'.repeat(32));

const reqs = [
  { method: 'post', path: '/api/agent/poll', agentId: '65a1b2c3d4e5f60718293a4b', time: 1763000000123, nonce: '00112233445566778899aabbccddeeff', body: '{"version":"0.2.0"}' },
  { method: 'GET', path: '/agent/go/linux-amd64/release.json?x=1&y=%20', agentId: 'enroll', time: 1, nonce: 'ffeeddccbbaa99887766554433221100', body: '' },
  { method: 'POST', path: '/api/agent/result', agentId: 'a', time: 1763000000999, nonce: 'abababababababababababababababab', body: '{"text":"héllo — ✓ \\u0000"}' },
].map((r) => {
  const c = canonical(r);
  return { ...r, canonical: c, signature: crypto.sign(null, Buffer.from(c), key).toString('base64') };
});

const sites = [
  { root: '/srv/shop', envFile: '/srv/shop/.env', envExample: '/srv/shop/.env.example', logs: [{ path: '/var/log/shop/b.log', format: 'plain' }, { path: '/srv/shop/a.log', format: 'nginx' }], process: { kind: 'systemd', name: 'shop' } },
  { root: '/srv/ünï "quoted" \\ back\tslash\n', logs: [], process: null },
  { root: '', logs: [{ path: '/x' }, { format: 'json-ecs' }] },
  {},
  { root: '/srv/a', envFile: null, logs: [{ path: '/srv/a/z,y.log', format: 'plain' }, { path: '/srv/a/z', format: 'y.log' }], process: { kind: 'pm2' } },
  { root: '/srv/emoji 😀', process: { kind: '', name: 'n' } },
].map((e) => ({ entry: e, hash: siteHash(e) }));

const deploys = [
  { script: '/srv/shop/deploy.sh', cwd: '/srv/shop', user: 'shop', timeoutMin: 30, env: { NODE_ENV: 'production', B: 'x', A: '2' } },
  { script: '/d.sh', user: 'root', timeoutMin: '12.5', env: { N: 5, T: true, Z: null } },
  { script: '/d.sh', timeoutMin: 0 },
  { script: '/d.sh', timeoutMin: 'abc', env: {} },
  { script: '/d.sh', timeoutMin: 2.5 },
  { script: '/d.sh', timeoutMin: -2.5, env: { 'B,C': 'd', B: 'C,d' } },
  {},
].map((e) => ({ entry: e, hash: deployHash(e) }));

const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const codes = [0, 1, 59, 56666666, 1763000000 / 30].map((s) => Math.floor(s)).map((step) => ({ step, code: totp.codeAt(secret, step) }));

const envNames = ['PATH', 'NODE_ENV', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'GOMAXPROCS', 'GOPATH', 'PYTHONUNBUFFERED', 'PYTHONPATH', 'GIT_DIR', 'PORT', 'NODE_OPTIONS', 'BASH_FUNC_x%%', 'DATABASE_URL', 'RUSTC_WRAPPER', 'HOME'].map((name) => ({ name, risky: riskyEnv(name) }));

const relSpki = crypto.createPublicKey(relKey).export({ type: 'spki', format: 'der' }).toString('base64');
const sha = 'ab'.repeat(32);
const release = signManifest(JSON.stringify({ product: 'behemoth-agent-go-linux-amd64', version: '0.3.0', files: { 'behemoth-agent': sha } }), relKey);

// Hosting: specs → the nginx file (+ unit), or the refusal message.
const hb = { slug: 'shop', name: 'Shop & Co (main)', domain: 'shop.example.com', root: '/srv/shop', https: 'none' };
const hostingCases = [
  { ...hb, type: 'static' },
  { ...hb, type: 'static', webRoot: '/public/', spa: true, www: true, https: 'cloudflare' },
  { ...hb, type: 'static', https: 'letsencrypt', email: 'me@example.com', agree: true, stage: 'acme' },
  { ...hb, slug: 'my-api', type: 'proxy', port: 3000, maxBodyMB: '12.6', https: 'letsencrypt', email: 'me@example.com', agree: true },
  { ...hb, slug: 'my-api', type: 'proxy', port: 3000, app: { command: '/usr/bin/node  server.js --port=3000', user: 'shop', envFile: '/srv/shop/.env' } },
  { ...hb, type: 'php', webRoot: 'web', maxBodyMB: 5000, www: true, domain: 'www.shop.example.com' },
  { ...hb, name: '<script>"x"</script>', type: 'static' },
  // refusals (the message must match too)
  { ...hb, type: 'static', domain: '' },
  { ...hb, type: 'cgi' },
  { ...hb, type: 'static', root: '/srv/sh op' },
  { ...hb, type: 'static', root: '/etc' },
  { ...hb, type: 'static', root: '/etc/nginx' },
  { ...hb, type: 'static', webRoot: '../x' },
  { ...hb, type: 'proxy', port: 80 },
  { ...hb, type: 'proxy', port: 3000.5 },
  { ...hb, type: 'proxy', port: 3000, app: { command: 'node s.js', user: 'shop' } },
  { ...hb, type: 'proxy', port: 3000, app: { command: '/usr/bin/node $X', user: 'shop' } },
  { ...hb, type: 'proxy', port: 3000, app: { command: '/usr/bin/node s.js', user: 'root' } },
  { ...hb, type: 'proxy', port: 3000, app: { command: '/usr/bin/node s.js', user: 'shop', envFile: '/srv/other/.env' } },
  { ...hb, type: 'static', https: 'letsencrypt', email: 'me@example.com' },
  { ...hb, type: 'static', https: 'letsencrypt', email: 'bad', agree: true },
  { ...hb, type: 'static', slug: 'Bad' },
].map((c) => {
  const { stage, ...raw } = c;
  try {
    const spec = hosting.clean(raw);
    return { raw, stage: stage || 'final', conf: hosting.render(spec, { stage }), unit: spec.app ? hosting.renderUnit(spec) : null };
  } catch (err) {
    return { raw, stage: stage || 'final', error: err.message };
  }
});

// ---- Docker rules (docker-helper/rules.js ↔ agent-go/docker_rules.go) ----
const outcome = (fn) => {
  try {
    return { ok: fn() };
  } catch (err) {
    return { error: err.message, status: err.status || 500 };
  }
};
const creates = [
  { image: 'nginx:1.27' },
  { name: 'web', image: 'ghcr.io/owner/app:2.1', env: ['A=1', 'B=two words', 'EMPTY='], cmd: ['node', 'server.js', 7], ports: [{ host: 8080, container: 80 }, { host: '8443', container: '443', ip: '0.0.0.0' }, { container: 53, proto: 'udp' }], restart: 'always', memoryMB: '512', cpus: 1.5, labels: { b: 'x', 'a.b/c': 2 } },
  { image: 'redis', volumes: [{ source: 'data', target: '/data' }, { source: '/srv/shop/uploads/', target: '/up', readOnly: true }] },
  { image: 'alpine', privileged: true, network: 'host', pid: 'host', ipc: 'host', usernsMode: 'host', capAdd: ['NET_ADMIN', 'CAP_SYS_TIME'], devices: ['/dev/fuse'], securityOpt: ['apparmor=unconfined'] },
  { image: 'alpine', network: 'my-net', restart: 'weird', memoryMB: 'abc', cpus: 0 },
  { image: 'alpine', name: '' },
  { image: 'alpine', zzz: 1, aaa: 2 },
  { image: 'Not An Image' },
  { image: 'alpine', volumes: [{ source: '/etc', target: '/x' }] },
  { image: 'alpine', volumes: [{ source: '/var', target: '/x' }] },
  { image: 'alpine', volumes: [{ source: '/etc/behemoth-agent/x', target: '/x' }] },
  { image: 'alpine', volumes: [{ source: '/', target: '/x' }] },
  { image: 'alpine', volumes: [{ source: 'vol', target: 'relative' }] },
  { image: 'alpine', volumes: [{ source: '/srv/a b', target: '/x' }] },
  { image: 'alpine', volumes: [{ source: 'bad name!', target: '/x' }] },
  { image: 'alpine', env: ['1BAD=x'] },
  { image: 'alpine', env: ['OK=has\0nul'] },
  { image: 'alpine', ports: [{ host: 70000, container: 80 }] },
  { image: 'alpine', ports: [{ container: 'x' }] },
  { image: 'alpine', memoryMB: 3 },
  { image: 'alpine', cpus: 600 },
  { image: 'alpine', cpus: -1 },
  { image: 'alpine', labels: { 'bad label': 1 } },
  { image: 'alpine', capAdd: ['bad cap'] },
  { image: 'alpine', devices: ['/etc/passwd'] },
  { image: 'alpine', network: 'bad net!' },
  { image: 'alpine', name: 'bad name!' },
  { image: 'alpine', privileged: 'true' },
  // Phase 20: GPUs (risky) + shared memory (not)
  { image: 'vllm/vllm-openai:v0.33.0', gpus: 'all', shmSizeMB: 8192, ports: [{ host: 8000, container: 8000 }] },
  { image: 'alpine', gpus: 2, shmSizeMB: '64' },
  { image: 'alpine', gpus: 0 },
  { image: 'alpine', gpus: 17 },
  { image: 'alpine', gpus: 'some' },
  { image: 'alpine', shmSizeMB: 70000 },
  { image: 'alpine', gpus: false, shmSizeMB: 0 },
  // Phase 20: an AI agent's image (OpenClaw) is risky by itself
  { image: `ghcr.io/openclaw/openclaw:2026.11.3@sha256:${'e'.repeat(64)}`, ports: [{ host: 18789, container: 18789 }], network: 'bhm-ai', securityOpt: ['no-new-privileges:true'] },
  { image: 'openclaw:local' },
  { image: 'example/openclaw-tools:1' },
  { image: 'myopenclaw' },
  { image: `nousresearch/hermes-agent:v0.23.2@sha256:${'d'.repeat(64)}`, ports: [{ host: 9119, container: 9119 }, { host: 8642, container: 8642 }], network: 'bhm-ai' },
  { image: 'example/hermes-agent-tools:1' },
  { image: 'hermes' },
  null,
].map((spec) => ({ spec, out: outcome(() => dockerRules.checkCreate(spec)) }));
const composes = [
  { services: { web: { image: 'nginx', ports: [{ target: 80, published: '8080', host_ip: '127.0.0.1' }, { target: 443, published: '8443' }] }, db: { build: { context: '.' }, volumes: [{ type: 'volume', source: 'pg', target: '/var/lib/postgresql' }, { type: 'bind', source: '/srv/shop/db/', target: '/x' }] } } },
  { services: { z: { privileged: true, network_mode: 'host', pid: 'host', ipc: 'host', userns_mode: 'host', cap_add: ['SYS_ADMIN'], devices: ['/dev/fuse'], security_opt: ['seccomp=unconfined'] }, a: {} } },
  { services: { bad: { image: 'x', volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/s' }] } } },
  { services: { p: { image: 'x', ports: [{ target: 80, published: '80', host_ip: '::' }, { target: 81 }] } } },
  {},
  { services: { oc: { image: 'ghcr.io/openclaw/openclaw:2026.11.3' }, other: { image: 'openclaw-helper' }, hm: { image: 'nousresearch/hermes-agent:v0.23.2' } } },
  { services: { claw: { image: 'x', security_opt: ['no-new-privileges:true'], cap_drop: ['NET_RAW'] }, gpu: { image: 'y', deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: 'all', capabilities: ['gpu'] }] } } } }, g2: { image: 'z', gpus: 'all', security_opt: ['no-new-privileges', 'seccomp=unconfined'] } } },
].map((cfg) => ({ cfg, out: outcome(() => dockerRules.composeRisky(cfg)) }));
const execs = [['ls', '-la'], 'sh -c   "echo hi"', '', [], Array(51).fill('x'), ['a\0b']].map((cmd) => ({ cmd, out: outcome(() => dockerRules.cleanExec(cmd)) }));
const images = ['nginx', 'nginx:1.27', 'ghcr.io/o/a:2', 'localhost:5000/a/b:c', `a@sha256:${'0'.repeat(64)}`, 'UPPER', 'a:', ' nginx ', '', 'x'.repeat(301)].map((image) => ({ image, out: outcome(() => dockerRules.imageRef(image)) }));

// ---- backup jobs on an agent (server/src/agents/hash.js ↔ agent-go/backup.go) ----
const backupJobs = [
  { id: '65a1b2c3d4e5f60718293a4b', name: 'Shop nightly', host: 'web-1', repo: { url: 's3:https://s3.example.com/bucket/shop', env: { AWS_SECRET_ACCESS_KEY: 'sec "ret"', AWS_ACCESS_KEY_ID: 'AKIA1' }, obscure: [], password: 'ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2-34567' }, sources: { paths: ['/srv/shop', '/var/www/ünïcode'], dumps: [{ name: 'shop', uri: 'mongodb://u:p@127.0.0.1/shop' }], files: [{ name: 'shop.env', from: '/srv/shop/.env' }] }, excludes: ['node_modules', '*.log'], retention: { hourly: 0, daily: 7, weekly: 4, monthly: 12 } },
  { id: '65a1b2c3d4e5f60718293a4c', name: 'Docs', host: 'nas', repo: { url: 'rclone:bhm:backups/docs', env: { RCLONE_CONFIG_BHM_TYPE: 'sftp', RCLONE_CONFIG_BHM_HOST: 'nas.lan', RCLONE_CONFIG_BHM_PASS: 'pw' }, obscure: ['RCLONE_CONFIG_BHM_PASS'], password: 'x'.repeat(40) }, sources: { paths: ['/srv/docs'], dumps: [], files: [] }, excludes: [], retention: { hourly: 24, daily: 0, weekly: 0, monthly: 0 } },
].map((job) => ({ job, hash: backupHash(job) }));

console.log(
  JSON.stringify({
    backups: backupJobs,
    docker: { hash: dockerHash(), creates, composes, execs, images },
    hosting: hostingCases,
    keyPem: key.export({ type: 'pkcs8', format: 'pem' }),
    reqs,
    sites,
    deploys,
    hostHash: hostHash(),
    totp: { secret, codes },
    envNames,
    release: { doc: release, publicKey: relSpki },
  }),
);
