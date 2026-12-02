#!/usr/bin/env node
/**
 * =============================================================================
 * docker-helper/helper.js — Behemoth's root Docker helper (Vessels, Phase 18)
 * =============================================================================
 * Why it exists: Behemoth's user must NEVER be in the `docker` group — that
 * group is root (a container can mount / and change anything). This small
 * service runs as root, talks to Docker's own socket, and passes on a
 * CHECKED SUBSET of Docker's API (rules.js) on its own Unix socket
 * (/run/behemoth-docker/docker.sock, 0660, Behemoth's group):
 *
 *   GET    /status                      Docker's version (or why it's missing),
 *                                       memory, CPUs, an NVIDIA runtime (GPUs)?
 *   GET    /containers                  every container (state, ports, image…)
 *   GET    /containers/:id              one container — its ENV VALUES are
 *                                       left out (they can be secrets)
 *   GET    /containers/:id/logs?tail=   its last lines (stdout + stderr)
 *   GET    /containers/:id/stats        CPU % + memory, one sample
 *   POST   /containers/:id/start | stop | restart
 *   DELETE /containers/:id              remove (stopped first)
 *   POST   /containers   { spec, code? }  create + start (rules.checkCreate;
 *                                       anything risky needs the SERVER code)
 *   POST   /containers/:id/exec { cmd, code }  run a command inside it
 *                                       (always the server code); its output
 *   GET    /images · POST /images/pull { image } · DELETE /images/:id
 *   GET    /images/updates              per image in use: does its registry
 *                                       have a newer one for the same tag?
 *   GET    /volumes · GET /networks
 *   POST   /networks/bhm-ai             make sure the AI network exists (the
 *                                       only network it can create) → its gateway
 *   GET    /compose?dir=                a COMPOSE STACK in a site's folder: its
 *                                       file, services, what's risky, containers
 *   POST   /compose { dir, op, code? }  up | down | pull | restart — "up" and
 *                                       "restart" with anything risky in the
 *                                       file need the server code (re-checked
 *                                       every time: the file can change)
 *   GET    /compose/logs?dir=&service=&tail=   its logs
 *
 * THE CODE: the same "Behemoth server actions" code as the ops helper — and
 * checked BY the ops helper (POST /verify on its socket), so a code is used
 * once across both helpers and the 5-wrong-codes lock is shared.
 *
 * Settings (environment, /etc/behemoth/docker-helper.env, deploy.sh):
 *   DOCKER_HELPER_SOCKET, DOCKER_HELPER_GROUP, DOCKER_SOCK, OPS_SOCKET
 * =============================================================================
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const rules = require('./rules');

const SOCKET = process.env.DOCKER_HELPER_SOCKET || '/run/behemoth-docker/docker.sock';
const GROUP = process.env.DOCKER_HELPER_GROUP || 'behemoth';
const DOCKER = process.env.DOCKER_SOCK || '/var/run/docker.sock';
const OPS = process.env.OPS_SOCKET || '/run/behemoth-ops/ops.sock';
const MAX_LOG = 2 * 1024 * 1024;
const AI_NETWORK = 'bhm-ai'; // the one network this helper can create (POST /networks/bhm-ai)

const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const fail = (status, message, code) => Object.assign(new Error(message), { status, code });

/** One Docker API call → { status, body (parsed JSON or Buffer) }. */
function docker(method, path, { json, raw = false, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = json ? JSON.stringify(json) : null;
    const req = http.request({ socketPath: DOCKER, method, path, timeout, headers: { Host: 'docker', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size <= MAX_LOG) chunks.push(c);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (raw) return resolve({ status: res.statusCode, body: buf });
        let body = null;
        try {
          body = buf.length ? JSON.parse(buf.toString('utf8')) : null;
        } catch {
          body = buf.toString('utf8');
        }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('timeout', () => req.destroy(fail(504, 'Docker took too long to answer.')));
    req.on('error', (err) => reject(fail(503, `Can't reach Docker (${DOCKER}): ${err.code || err.message} — is Docker installed and running?`, 'NO_DOCKER')));
    req.end(data || undefined);
  });
}

/** Docker answered with an error → a plain one. */
function must(r, what) {
  if (r.status >= 400) throw fail(r.status === 404 ? 404 : r.status === 409 ? 409 : 400, `${what}: ${(r.body && r.body.message) || r.status}`);
  return r.body;
}

/** Logs / exec output without a TTY come multiplexed: 8-byte frame headers. */
function demux(buf) {
  const out = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const kind = buf[i];
    const len = buf.readUInt32BE(i + 4);
    if (kind > 2 || i + 8 + len > buf.length) return buf.toString('utf8'); // not framed (a TTY container)
    out.push(buf.subarray(i + 8, i + 8 + len).toString('utf8'));
    i += 8 + len;
  }
  return i === buf.length ? out.join('') : buf.toString('utf8');
}

/** The SERVER code — checked by the ops helper (one replay guard + one lock for both). */
function verifyCode(code, who) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ code: String(code || '') });
    const req = http.request({ socketPath: OPS, method: 'POST', path: '/verify', timeout: 15_000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-Behemoth-User': who } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        if (res.statusCode < 300) return resolve();
        let msg = 'Wrong or already-used server code.';
        try {
          msg = JSON.parse(b).error || msg;
        } catch {
          /* keep */
        }
        reject(fail(res.statusCode === 429 ? 429 : 403, msg, 'BAD_CODE'));
      });
    });
    req.on('error', () => reject(fail(503, "The ops helper (which checks the server code) isn't reachable.")));
    req.end(data);
  });
}

const short = (c) => ({
  id: c.Id.slice(0, 12),
  name: (c.Names?.[0] || '').replace(/^\//, ''),
  image: c.Image,
  state: c.State,
  status: c.Status,
  created: c.Created,
  ports: (c.Ports || []).map((p) => ({ ip: p.IP || null, host: p.PublicPort || null, container: p.PrivatePort, proto: p.Type })),
  compose: c.Labels?.['com.docker.compose.project'] ? { project: c.Labels['com.docker.compose.project'], service: c.Labels['com.docker.compose.service'] || null } : null,
  vessels: c.Labels?.['org.behemoth.created-by'] === 'vessels',
});

/** One stats sample → CPU % (of the whole machine) + memory. */
function statsOf(s) {
  const cpuDelta = (s.cpu_stats?.cpu_usage?.total_usage || 0) - (s.precpu_stats?.cpu_usage?.total_usage || 0);
  const sysDelta = (s.cpu_stats?.system_cpu_usage || 0) - (s.precpu_stats?.system_cpu_usage || 0);
  const cpus = s.cpu_stats?.online_cpus || s.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
  const cache = s.memory_stats?.stats?.inactive_file ?? s.memory_stats?.stats?.cache ?? 0;
  return { cpuPct: sysDelta > 0 ? Math.round((cpuDelta / sysDelta) * cpus * 1000) / 10 : 0, memUsed: Math.max(0, (s.memory_stats?.usage || 0) - cache), memLimit: s.memory_stats?.limit || null };
}

function jsonBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => {
      b += c;
      if (b.length > 256 * 1024) req.destroy(fail(413, 'Too big.'));
    });
    req.on('end', () => {
      try {
        resolve(b ? JSON.parse(b) : {});
      } catch {
        reject(fail(400, 'Bad JSON.'));
      }
    });
  });
}

async function handle(req, url, who) {
  const parts = url.pathname.split('/').filter(Boolean);
  const m = req.method;
  const [a, b, c] = parts;
  if (m === 'GET' && a === 'status') {
    const r = await docker('GET', '/version').catch((err) => ({ status: 503, body: { message: err.message } }));
    if (r.status >= 300) return { ok: false, error: r.body?.message };
    // Phase 20 (AI engines): memory, CPUs and whether Docker can hand out NVIDIA GPUs.
    const info = await docker('GET', '/info').catch(() => ({ status: 500 }));
    const i = info.status < 300 ? info.body || {} : {};
    return { ok: true, version: r.body.Version, api: r.body.ApiVersion, os: r.body.Os, arch: r.body.Arch, memTotal: i.MemTotal || null, ncpu: i.NCPU || null, gpu: Boolean(i.Runtimes && i.Runtimes.nvidia) };
  }
  if (a === 'containers') {
    if (m === 'GET' && !b) return { containers: must(await docker('GET', '/containers/json?all=1'), 'Listing containers').map(short) };
    if (m === 'POST' && !b) {
      const body = await jsonBody(req);
      const { name, create, risky } = rules.checkCreate(body.spec);
      if (risky.length) {
        if (!body.code) throw Object.assign(fail(403, `This container needs the server code: ${risky.join('; ')}.`, 'NEEDS_CODE'), { risky });
        await verifyCode(body.code, who);
      }
      // Pull first if the image isn't here yet.
      const have = await docker('GET', `/images/${encodeURIComponent(create.Image)}/json`);
      if (have.status === 404) await pull(create.Image);
      const made = must(await docker('POST', `/containers/create${name ? `?name=${encodeURIComponent(name)}` : ''}`, { json: create }), 'Creating the container');
      must(await docker('POST', `/containers/${made.Id}/start`), 'Starting it');
      log(`${who}: created container ${name || made.Id.slice(0, 12)} (${create.Image})${risky.length ? ` RISKY [${risky.join('; ')}] — code OK` : ''}`);
      return { id: made.Id.slice(0, 12), risky };
    }
    const id = rules.ref(b, 'container');
    if (m === 'GET' && !c) {
      const i = must(await docker('GET', `/containers/${id}/json`), 'Inspecting');
      // Env VALUES can be passwords — only the names leave the helper.
      return { id: i.Id.slice(0, 12), name: i.Name.replace(/^\//, ''), image: i.Config?.Image, created: i.Created, state: i.State, restart: i.HostConfig?.RestartPolicy?.Name, envNames: (i.Config?.Env || []).map((e) => e.split('=')[0]), mounts: (i.Mounts || []).map((x) => ({ type: x.Type, source: x.Type === 'volume' ? x.Name : x.Source, target: x.Destination, rw: x.RW })), ports: i.NetworkSettings?.Ports || {}, privileged: Boolean(i.HostConfig?.Privileged), network: i.HostConfig?.NetworkMode, labels: i.Config?.Labels || {} };
    }
    if (m === 'GET' && c === 'logs') {
      const tail = Math.min(Math.max(Number(url.searchParams.get('tail')) || 200, 1), 5000);
      const r = await docker('GET', `/containers/${id}/logs?stdout=1&stderr=1&timestamps=1&tail=${tail}`, { raw: true });
      if (r.status >= 400) throw fail(r.status === 404 ? 404 : 400, 'Reading its logs failed.');
      return { lines: demux(r.body).split('\n').filter(Boolean).slice(-tail) };
    }
    if (m === 'GET' && c === 'stats') return statsOf(must(await docker('GET', `/containers/${id}/stats?stream=false`, { timeout: 20_000 }), 'Its stats'));
    if (m === 'POST' && ['start', 'stop', 'restart'].includes(c)) {
      const r = await docker('POST', `/containers/${id}/${c}${c === 'start' ? '' : '?t=10'}`);
      if (r.status !== 304) must(r, `${c[0].toUpperCase()}${c.slice(1)}`);
      log(`${who}: ${c} ${id}`);
      return { ok: true };
    }
    if (m === 'DELETE' && !c) {
      must(await docker('DELETE', `/containers/${id}?force=1`), 'Removing it');
      log(`${who}: removed container ${id}`);
      return { ok: true };
    }
    if (m === 'POST' && c === 'exec') {
      const body = await jsonBody(req);
      const argv = rules.cleanExec(body.cmd);
      await verifyCode(body.code, who); // always: a shell in a container
      const ex = must(await docker('POST', `/containers/${id}/exec`, { json: { Cmd: argv, AttachStdout: true, AttachStderr: true, Tty: false } }), 'Starting the command');
      const r = await docker('POST', `/exec/${ex.Id}/start`, { json: { Detach: false, Tty: false }, raw: true, timeout: 120_000 });
      const info = must(await docker('GET', `/exec/${ex.Id}/json`), 'Its result');
      log(`${who}: exec in ${id}: ${argv.join(' ').slice(0, 200)} → ${info.ExitCode}`);
      return { exitCode: info.ExitCode, output: demux(r.body).slice(-200_000) };
    }
  }
  if (a === 'images') {
    if (m === 'GET' && !b) return { images: must(await docker('GET', '/images/json'), 'Listing images').map((i) => ({ id: i.Id.replace(/^sha256:/, '').slice(0, 12), tags: i.RepoTags || [], digests: i.RepoDigests || [], size: i.Size, created: i.Created })) };
    if (m === 'GET' && b === 'updates') return imageUpdates();
    if (m === 'POST' && b === 'pull') {
      const body = await jsonBody(req);
      const image = rules.imageRef(body.image);
      await pull(image);
      log(`${who}: pulled ${image}`);
      return { ok: true, image };
    }
    if (m === 'DELETE' && b) {
      must(await docker('DELETE', `/images/${rules.ref(b, 'image')}`), 'Removing the image');
      log(`${who}: removed image ${b}`);
      return { ok: true };
    }
  }
  if (a === 'compose') {
    if (m === 'GET' && !b) return stackState(stackOf(url.searchParams.get('dir')));
    if (m === 'GET' && b === 'logs') {
      const st = stackOf(url.searchParams.get('dir'));
      const svc = url.searchParams.get('service');
      const tail = Math.min(Math.max(Number(url.searchParams.get('tail')) || 200, 1), 5000);
      const r = await compose(st, ['logs', '--no-color', '--timestamps', '--tail', String(tail), ...(svc ? [rules.ref(svc, 'service')] : [])], { timeout: 60_000 });
      return { lines: r.stdout.split('\n').filter(Boolean).slice(-tail) };
    }
    if (m === 'POST' && !b) {
      const body = await jsonBody(req);
      const st = stackOf(body.dir);
      const op = String(body.op || '');
      if (!['up', 'down', 'pull', 'restart'].includes(op)) throw fail(400, 'up, down, pull or restart.');
      if (op === 'up' || op === 'restart') {
        const { risky } = await stackCheck(st); // the file NOW, not when it was looked at
        if (risky.length) {
          if (!body.code) throw Object.assign(fail(403, `This stack needs the server code: ${risky.join('; ')}.`, 'NEEDS_CODE'), { risky });
          await verifyCode(body.code, who);
        }
      }
      const args = { up: ['up', '-d', '--remove-orphans'], down: ['down'], pull: ['pull'], restart: ['restart'] }[op];
      const r = await compose(st, args);
      log(`${who}: compose ${op} ${st.project} (${st.dir}) → ${r.ok ? 'ok' : 'FAILED'}`);
      if (!r.ok) throw fail(400, `docker compose ${op} failed: ${r.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400)}`);
      return { ok: true, output: `${r.stdout}${r.stderr}`.slice(-20_000) };
    }
  }
  if (m === 'GET' && a === 'volumes') return { volumes: (must(await docker('GET', '/volumes'), 'Listing volumes').Volumes || []).map((v) => ({ name: v.Name, driver: v.Driver, created: v.CreatedAt, labels: v.Labels || {}, mountpoint: v.Mountpoint || null })) };
  // THE AI NETWORK (Phase 20): one fixed bridge network, "bhm-ai", that the
  // local AI engines and OpenClaw join, so OpenClaw reaches an engine by its
  // container name (http://bhm-ai-ollama:11434) — no host port opened for it.
  // Only this one name can be made (no general network API); made once,
  // then just looked up. → { name, gateway, subnet } (OpenClaw trusts ONLY
  // the gateway address: what Behemoth's connections come from).
  if (m === 'POST' && a === 'networks' && b === AI_NETWORK && !c) {
    let r = await docker('GET', `/networks/${AI_NETWORK}`);
    if (r.status === 404) {
      const made = await docker('POST', '/networks/create', { json: { Name: AI_NETWORK, Driver: 'bridge', CheckDuplicate: true, Labels: { 'org.behemoth.created-by': 'vessels', 'org.behemoth.purpose': 'ai' } } });
      if (made.status !== 409) must(made, `Creating the network ${AI_NETWORK}`); // 409: made just now by another call
      log(`${who}: created the network ${AI_NETWORK}`);
      r = await docker('GET', `/networks/${AI_NETWORK}`);
    }
    const n = must(r, `The network ${AI_NETWORK}`);
    const cfg = (n.IPAM?.Config || []).find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(String(x.Gateway || ''))) || {};
    return { name: AI_NETWORK, gateway: cfg.Gateway || null, subnet: cfg.Subnet || null };
  }
  if (m === 'GET' && a === 'networks') return { networks: must(await docker('GET', '/networks'), 'Listing networks').map((n) => ({ id: n.Id.slice(0, 12), name: n.Name, driver: n.Driver, scope: n.Scope, internal: n.Internal })) };
  throw fail(404, 'Not here.');
}

// ---- compose stacks ---------------------------------------------------------------------
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];
const BAD_DIRS = new Set(['/', '/etc', '/root', '/boot', '/proc', '/sys', '/dev', '/usr', '/var', '/opt', '/home', '/tmp', '/srv', '/run']);

/** A site folder with a compose file → { dir, file, project }. */
function stackOf(dirIn) {
  const d = String(dirIn || '');
  if (!d.startsWith('/') || d.includes('\0') || d.split('/').includes('..')) throw fail(400, 'Folder: an absolute path without "..".');
  let dir;
  try {
    dir = fs.realpathSync(d);
  } catch {
    throw fail(404, `${d} doesn't exist.`);
  }
  if (BAD_DIRS.has(dir)) throw fail(400, `${dir} is a system folder.`);
  const file = COMPOSE_FILES.map((f) => path.join(dir, f)).find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  if (!file) throw fail(404, `No compose.yaml in ${dir}.`);
  const project = `site-${path.basename(dir).toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 50) || 'stack'}`;
  return { dir, file, project };
}

/** `docker compose …` for one stack (as root; fixed PATH; DOCKER_HOST = our socket). */
function compose(st, args, { timeout = 15 * 60_000 } = {}) {
  return new Promise((resolve) => {
    execFile('docker', ['compose', '--project-directory', st.dir, '-f', st.file, '-p', st.project, ...args], { cwd: st.dir, timeout, maxBuffer: 16 * 1024 * 1024, env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', DOCKER_HOST: `unix://${DOCKER}`, HOME: '/root', LANG: 'C' } }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }),
    );
  });
}

/** The stack's normalised config → services + what's risky (rules.composeRisky). */
async function stackCheck(st) {
  const c = await compose(st, ['config', '--format', 'json'], { timeout: 60_000 });
  if (!c.ok) throw fail(400, `The compose file doesn't parse: ${c.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
  return rules.composeRisky(JSON.parse(c.stdout));
}

async function stackState(st) {
  const { services, risky } = await stackCheck(st);
  const ps = await compose(st, ['ps', '-a', '--format', 'json'], { timeout: 60_000 });
  const rows = ps.stdout
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        const j = JSON.parse(l);
        return Array.isArray(j) ? j : [j];
      } catch {
        return [];
      }
    });
  return { dir: st.dir, file: path.basename(st.file), project: st.project, services, risky, containers: rows.map((r) => ({ name: r.Name, service: r.Service, state: r.State, status: r.Status, image: r.Image })) };
}

/**
 * "Update available" (Updates + Vessels): for every image a container uses,
 * ask its REGISTRY (through Docker: GET /distribution/<ref>/json — Docker
 * signs in with its own saved credentials and sends a HEAD for the manifest,
 * which Docker Hub doesn't count as a pull) which digest the tag points at
 * now, and compare it with the digest this image was pulled at (RepoDigests).
 * Skipped: images pinned by digest (name@sha256:… never change), images
 * built here (no RepoDigests, or the registry doesn't know them) and private
 * registries Docker isn't signed in to. At most 40 images.
 * → { images: [{ image, containers: [names], newer, current, latest, skipped?, error? }] }
 */
async function imageUpdates() {
  const all = must(await docker('GET', '/containers/json?all=1'), 'Listing containers');
  const byImage = new Map();
  for (const c of all) {
    if (!c.Image || /^sha256:/.test(c.Image) || /^[0-9a-f]{12,64}$/.test(c.Image)) continue; // its tag was removed
    const list = byImage.get(c.Image) || [];
    list.push((c.Names?.[0] || '').replace(/^\//, ''));
    byImage.set(c.Image, list);
  }
  const out = [];
  for (const [image, containers] of [...byImage].slice(0, 40)) {
    const row = { image, containers, newer: false, current: null, latest: null };
    out.push(row);
    try {
      rules.imageRef(image);
    } catch {
      row.skipped = 'unusual name';
      continue;
    }
    if (image.includes('@')) {
      row.skipped = 'pinned by digest';
      continue;
    }
    const local = await docker('GET', `/images/${encodeURI(image)}/json`);
    const repoDigests = local.status < 300 ? local.body?.RepoDigests || [] : [];
    if (!repoDigests.length) {
      row.skipped = 'built on this server';
      continue;
    }
    row.current = repoDigests[0].split('@')[1] || null;
    const r = await docker('GET', `/distribution/${encodeURI(image)}/json`, { timeout: 30_000 }).catch((err) => ({ status: 503, body: { message: err.message } }));
    if (r.status >= 300) {
      const msg = String(r.body?.message || `registry answered ${r.status}`);
      // Built here (Docker's containerd store gives local builds a digest too) or a
      // private registry Docker isn't signed in to: nothing to compare with.
      if ([401, 403, 404].includes(r.status) || /denied|unauthorized|not found|manifest unknown/i.test(msg)) row.skipped = "not in a registry Docker can read (built here, or a private registry it isn't signed in to)";
      else row.error = msg.replace(/\s+/g, ' ').trim().slice(0, 200);
      continue;
    }
    row.latest = r.body?.Descriptor?.digest || null;
    row.newer = Boolean(row.latest) && !repoDigests.some((d) => d.endsWith(`@${row.latest}`));
  }
  return { images: out, checkedAt: new Date().toISOString() };
}

/** Pull an image (the stream must be read to the end; errors are in it). */
async function pull(image) {
  const [repo, tag] = image.includes('@') ? [image, null] : image.match(/^(.*?)(?::([^:/]+))?$/).slice(1);
  const r = await docker('POST', `/images/create?fromImage=${encodeURIComponent(repo)}${tag ? `&tag=${encodeURIComponent(tag)}` : ''}`, { raw: true, timeout: 15 * 60_000 });
  const text = r.body.toString('utf8');
  const err = text
    .split('\n')
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .find((x) => x?.error);
  if (r.status >= 400 || err) throw fail(400, `Pulling ${image} failed: ${err?.error || r.status}`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://docker-helper');
  const who = String(req.headers['x-behemoth-user'] || '?').replace(/[^\w.@-]/g, '').slice(0, 60) || '?';
  try {
    const out = await handle(req, url, who);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) log(`${req.method} ${url.pathname}: ${err.message}`);
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: err.message, code: err.code, ...(err.risky ? { risky: err.risky } : {}) }));
  }
});

if (require.main === module) {
  if (process.getuid?.() !== 0 && process.env.DOCKER_HELPER_ALLOW_USER !== '1') {
    console.error('The Docker helper runs as root (systemd: behemoth-docker).');
    process.exit(1);
  }
  try {
    fs.unlinkSync(SOCKET);
  } catch {
    /* not there */
  }
  server.listen(SOCKET, () => {
    try {
      const gid = process.env.DOCKER_HELPER_GID ? Number(process.env.DOCKER_HELPER_GID) : Number(execFileSync('getent', ['group', GROUP]).toString().split(':')[2]);
      fs.chownSync(SOCKET, process.getuid(), gid);
      fs.chmodSync(SOCKET, 0o660);
    } catch (err) {
      log(`Can't hand the socket to group "${GROUP}": ${err.message} — refusing to run with a wrong owner`);
      process.exit(1);
    }
    log(`Behemoth Docker helper listening on ${SOCKET} (group ${GROUP}) → ${DOCKER}`);
  });
}

module.exports = { demux, statsOf, short };
