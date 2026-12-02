/**
 * =============================================================================
 * services/files.js — The Files app's file operations, via the root helper
 * =============================================================================
 * Two ways to reach the disk, same operations (files-helper/fileOps.js) and
 * the same rules (files-helper/fileRules.js) either way:
 *
 *   helper  (production) — the root file helper on BEHEMOTH_FILES_SOCKET
 *           (/run/behemoth/files.sock): the WHOLE disk.
 *   local   no helper (local development, or the helper isn't running) —
 *           Behemoth does it itself, as its own user: only what that
 *           user may read / write. The window says which mode it's in.
 *
 * The routes (routes/files.js) check sign-in + the 2FA step-up and write the
 * audit log; this file only moves bytes.
 * =============================================================================
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const config = require('../config/env');
const { createFileOps } = require('../../../files-helper/fileOps');
const log = require('../utils/logger')('files');

const local = createFileOps({
  installRoot: config.installRoot,
  trashDir: config.files.localTrashDir,
  uploadMaxBytes: config.files.uploadMaxMb * 1024 * 1024,
});

const helperUp = () => Boolean(config.files.socket) && fs.existsSync(config.files.socket);

/** Which mode we're in right now (for the window's banner). */
function mode() {
  return helperUp() ? { mode: 'helper', note: 'Whole disk (root file helper).' } : { mode: 'local', note: `Limited to what "${require('node:os').userInfo().username}" can access — the root file helper isn't running here.` };
}

/**
 * One request to the helper.
 * @param {string} method
 * @param {string} route  e.g. '/list'
 * @param {{ query?: object, json?: object, stream?: import('stream').Readable, user?: string, raw?: boolean }} opts
 * raw = resolve with the response stream (for /read) instead of parsed JSON.
 */
function helper(method, route, { query = {}, json, stream, user, raw } = {}) {
  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined)).toString();
    const req = http.request(
      {
        socketPath: config.files.socket,
        method,
        path: `${route}${qs ? `?${qs}` : ''}`,
        headers: { 'X-Behemoth-User': user || '?', ...(json ? { 'Content-Type': 'application/json' } : {}) },
        timeout: stream ? 0 : 60_000,
      },
      (res) => {
        if (raw && res.statusCode === 200) {
          return resolve({ stream: res, size: Number(res.headers['content-length']) || null, name: decodeURIComponent(res.headers['x-file-name'] || 'download') });
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let body = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          } catch {
            /* keep {} */
          }
          if (res.statusCode >= 400) return reject(Object.assign(new Error(body.error || 'File helper error.'), { status: res.statusCode, code: body.code }));
          return resolve(body);
        });
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('The file helper took too long.'), { status: 504 })));
    req.on('error', (err) => {
      log.warn(`file helper unreachable: ${err.message}`);
      reject(Object.assign(new Error("The root file helper isn't answering — check: systemctl status behemoth-files"), { status: 503 }));
    });
    if (json) req.end(JSON.stringify(json));
    else if (stream) stream.pipe(req);
    else req.end();
  });
}

const use = () => helperUp();

module.exports = {
  mode,
  list: (p, user) => (use() ? helper('GET', '/list', { query: { path: p }, user }) : local.list(p)),
  stat: (p, user) => (use() ? helper('GET', '/stat', { query: { path: p }, user }) : local.stat(p)),
  readText: (p, user) => (use() ? helper('GET', '/text', { query: { path: p }, user }) : local.readText(p)),
  openRead: (p, user) => (use() ? helper('GET', '/read', { query: { path: p }, user, raw: true }) : local.openRead(p)),
  writeText: (p, text, mtime, user) => (use() ? helper('POST', '/write', { json: { path: p, text, mtime }, user }) : local.writeText(p, text, mtime)),
  upload: (dir, name, stream, overwrite, user) =>
    use() ? helper('PUT', '/upload', { query: { dir, name, overwrite: overwrite ? '1' : undefined }, stream, user }) : local.upload(dir, name, stream, overwrite),
  mkdir: (dir, name, user) => (use() ? helper('POST', '/mkdir', { json: { dir, name }, user }) : local.mkdir(dir, name)),
  rename: (p, newName, user) => (use() ? helper('POST', '/rename', { json: { path: p, newName }, user }) : local.rename(p, newName)),
  chmod: (p, m, user) => (use() ? helper('POST', '/chmod', { json: { path: p, mode: m }, user }) : local.chmod(p, m)),
  trash: (p, user) => (use() ? helper('POST', '/trash', { json: { path: p }, user }) : local.trash(p, user)),
  // Name search (Search bar). Helper = whole disk; local = only what this user can read.
  find: (q, roots, user) => (use() ? helper('GET', '/find', { query: { q, roots: roots.join(',') }, user }) : local.find(q, roots)),
  trashList: (user) => (use() ? helper('GET', '/trash', { user }) : local.trashList()),
  restore: (id, user) => (use() ? helper('POST', '/restore', { json: { id }, user }) : local.restore(id)),
  purge: (id, user) => (use() ? helper('POST', '/purge', { json: { id }, user }) : local.purge(id)),
};
