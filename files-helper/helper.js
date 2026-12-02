#!/usr/bin/env node
/**
 * =============================================================================
 * files-helper/helper.js — Behemoth's root file helper (production server only)
 * =============================================================================
 * Why it exists: Behemoth runs as its own unprivileged user, but the Files
 * app should see the WHOLE disk (/etc/nginx, /var/log, /root…). So this tiny
 * service runs as root and does file operations — and nothing else (no
 * shell, no commands) — for Behemoth.
 *
 * How it's locked down:
 *   - It listens ONLY on a Unix socket: /run/behemoth/files.sock, mode
 *     0660, group = Behemoth's group. No network port at all; only root
 *     and Behemoth's user can connect.
 *   - It enforces fileRules.js itself (private keys never readable; system
 *     areas, account / sudo files, Behemoth's .env and its own code read-only;
 *     essential folders never deleted), after resolving symlinks.
 *   - deploy.sh installs it to /opt/behemoth-files (root-owned), so the
 *     code running as root can't be changed by Behemoth's user, and runs it
 *     with systemd hardening (deploy/systemd/behemoth-files.service.template).
 *   - Who asked + what is logged to the journal (journalctl -u
 *     behemoth-files). Behemoth separately checks the 2FA step-up and
 *     writes its own audit log BEFORE calling here.
 *
 * Protocol: plain HTTP over the socket (server/src/services/files.js).
 *   GET  /list?path=  /stat?path=  /text?path=  /read?path= (raw stream)
 *   GET  /trash
 *   POST /write {path,text,mtime} · /mkdir {dir,name} · /rename {path,newName}
 *        /chmod {path,mode} · /trash {path} · /restore {id} · /purge {id}
 *   PUT  /upload?dir=&name=&overwrite=1   (raw body)
 *   Header X-Behemoth-User: the signed-in Behemoth user (for the log line).
 *
 * Settings (environment, from /etc/behemoth/files-helper.env):
 *   FILES_SOCKET, FILES_SOCKET_GROUP, BEHEMOTH_ROOT, FILES_TRASH_DIR,
 *   FILES_TRASH_DAYS (7), FILES_UPLOAD_MAX_MB (100)
 * =============================================================================
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createFileOps } = require('./fileOps');

const SOCKET = process.env.FILES_SOCKET || '/run/behemoth/files.sock';
const GROUP = process.env.FILES_SOCKET_GROUP || 'behemoth';
const TRASH_DAYS = Number(process.env.FILES_TRASH_DAYS) || 7;

/**
 * The deploy scripts on the ROOT allow-list (/etc/behemoth/deploy-targets.d,
 * written by the ops helper) — read-only in the Files app, so nobody can
 * change what an approved config runs (fileRules.js). Cached 30 s.
 */
const TARGETS_DIR = process.env.DEPLOY_TARGETS_DIR || '/etc/behemoth/deploy-targets.d';
let approved = { at: 0, set: new Set() };
function protectedFiles() {
  if (Date.now() - approved.at < 30_000) return approved.set;
  const set = new Set();
  try {
    for (const f of fs.readdirSync(TARGETS_DIR)) {
      if (!/^[0-9a-f]{24}\.json$/.test(f)) continue;
      try {
        const script = JSON.parse(fs.readFileSync(path.join(TARGETS_DIR, f), 'utf8')).script;
        if (typeof script === 'string' && script.startsWith('/')) set.add(fs.realpathSync(script));
      } catch {
        /* unreadable entry / missing script → nothing to protect */
      }
    }
  } catch {
    /* no allow-list yet */
  }
  approved = { at: Date.now(), set };
  return set;
}

const ops = createFileOps({
  protectedFiles,
  installRoot: process.env.BEHEMOTH_ROOT || '/opt/behemoth/current',
  trashDir: process.env.FILES_TRASH_DIR || '/var/lib/behemoth-trash',
  uploadMaxBytes: (Number(process.env.FILES_UPLOAD_MAX_MB) || 100) * 1024 * 1024,
});

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

/** Read a small JSON body (max 4 MB — a 2 MB text file + JSON escaping). */
function jsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) {
        reject(Object.assign(new Error('Request too big.'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('Bad JSON.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const send = (res, status, obj) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://helper');
  const q = Object.fromEntries(url.searchParams);
  const who = String(req.headers['x-behemoth-user'] || '?').slice(0, 60);
  const route = `${req.method} ${url.pathname}`;
  try {
    let out;
    switch (route) {
      case 'GET /list':
        out = await ops.list(q.path);
        break;
      case 'GET /stat':
        out = await ops.stat(q.path);
        break;
      case 'GET /text':
        out = await ops.readText(q.path);
        break;
      case 'GET /read': {
        const f = await ops.openRead(q.path);
        log(`${who} read ${f.path}`);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': f.size, 'X-File-Name': encodeURIComponent(f.name) });
        f.stream.pipe(res);
        return;
      }
      case 'GET /find':
        // Name search (console Search). Roots come from Behemoth; the walk
        // itself is bounded and skips system trees (fileOps.find).
        out = await ops.find(q.q, q.roots ? String(q.roots).split(',').slice(0, 10) : ['/']);
        break;
      case 'GET /trash':
        out = await ops.trashList();
        break;
      case 'PUT /upload':
        out = await ops.upload(q.dir, q.name, req, q.overwrite === '1');
        log(`${who} upload ${out.path} (${out.size} bytes)`);
        break;
      case 'POST /write': {
        const b = await jsonBody(req);
        out = await ops.writeText(b.path, b.text, b.mtime);
        log(`${who} save ${out.path}`);
        break;
      }
      case 'POST /mkdir': {
        const b = await jsonBody(req);
        out = await ops.mkdir(b.dir, b.name);
        log(`${who} mkdir ${out.path}`);
        break;
      }
      case 'POST /rename': {
        const b = await jsonBody(req);
        out = await ops.rename(b.path, b.newName);
        log(`${who} rename ${b.path} -> ${out.path}`);
        break;
      }
      case 'POST /chmod': {
        const b = await jsonBody(req);
        out = await ops.chmod(b.path, b.mode);
        log(`${who} chmod ${b.mode} ${out.path}`);
        break;
      }
      case 'POST /trash': {
        const b = await jsonBody(req);
        out = await ops.trash(b.path, who);
        log(`${who} delete (to Recycle Bin) ${out.originalPath}`);
        break;
      }
      case 'POST /restore': {
        const b = await jsonBody(req);
        out = await ops.restore(b.id);
        log(`${who} restore ${out.restoredTo}`);
        break;
      }
      case 'POST /purge': {
        const b = await jsonBody(req);
        out = await ops.purge(b.id);
        log(`${who} empty Recycle Bin (${b.id})`);
        break;
      }
      default:
        return send(res, 404, { error: 'Unknown operation.' });
    }
    return send(res, 200, out);
  } catch (err) {
    if (!err.status) log(`ERROR ${route}: ${err.stack || err.message}`);
    if (res.headersSent) return res.destroy();
    return send(res, err.status || 500, { error: err.status ? err.message : 'The file helper hit an error.', code: err.code });
  }
});

// --- Socket: remove a stale one, listen, then 0660 root:<app group> -----------
fs.mkdirSync(path.dirname(SOCKET), { recursive: true });
try {
  fs.unlinkSync(SOCKET);
} catch {
  /* none */
}
server.listen(SOCKET, () => {
  try {
    // FILES_SOCKET_GID (a number) is for testing off-Linux, where there's no getent.
    const gid = process.env.FILES_SOCKET_GID ? Number(process.env.FILES_SOCKET_GID) : Number(execFileSync('getent', ['group', GROUP]).toString().split(':')[2]);
    if (!Number.isInteger(gid)) throw new Error('no such group');
    fs.chownSync(SOCKET, process.getuid() === 0 ? 0 : process.getuid(), gid);
    fs.chmodSync(SOCKET, 0o660);
  } catch (err) {
    log(`Can't hand the socket to group "${GROUP}": ${err.message} — refusing to run with a wrong owner`);
    process.exit(1);
  }
  log(`Behemoth file helper listening on ${SOCKET} (group ${GROUP})`);
});

// Empty Recycle Bin items older than FILES_TRASH_DAYS, every hour.
setInterval(() => ops.autoPurge(TRASH_DAYS).then((r) => r.removed && log(`Recycle Bin: removed ${r.removed} item(s) older than ${TRASH_DAYS} days`)).catch(() => {}), 3600_000).unref();
ops.autoPurge(TRASH_DAYS).catch(() => {});

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
