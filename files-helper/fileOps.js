/**
 * =============================================================================
 * files-helper/fileOps.js — The file operations behind the Files app
 * =============================================================================
 * Used by the root file helper (helper.js, in production) and directly by
 * Behemoth in local development. Plain Node, no packages.
 *
 *   list(dir)                       folder contents (max 5,000 entries)
 *   stat(p)                         one entry
 *   readText(p)                     a text file up to 2 MB (+ its mtime)
 *   openRead(p)                     { stream, size, name } for preview / download
 *   writeText(p, text, mtime)       save; refused if the file changed since
 *                                   `mtime` (someone else edited it)
 *   upload(dir, name, stream, ow)   stream a new file in (temp → rename)
 *   mkdir(dir, name) · rename(p, newName) · chmod(p, '0644')
 *   trash(p, by)                    "delete" = move to the Recycle Bin
 *   trashList() · restore(id) · purge(id | 'all') · autoPurge(days)
 *   find(query, roots)              files / folders whose NAME contains the
 *                                   text (console Search) — time-boxed walk
 *
 * Safety (fileRules.js): every path is resolved (symlinks followed) before
 * the rules are checked; new files are written to a temp file in the same
 * folder and renamed in (never half-written); a saved file keeps its owner
 * and permissions; a NEW file gets the owner of its folder (so a file you
 * upload to /home/deploy/… belongs to deploy, not root).
 *
 * Errors are thrown as { status, message, code } for the HTTP layer.
 * =============================================================================
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { createRules, badName, cleanPath } = require('./fileRules');

const MAX_LIST = 5000;
const MAX_TEXT = 2 * 1024 * 1024;

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });

/**
 * @param {{ installRoot: string, trashDir: string, uploadMaxBytes?: number }} opts
 */
function createFileOps(opts) {
  const rules = createRules(opts);
  const trashDir = opts.trashDir;
  const uploadMax = opts.uploadMaxBytes || 512 * 1024 * 1024;

  // ---------------------------------------------------------------------------
  // uid / gid → names (/etc/passwd, /etc/group), refreshed every minute
  // ---------------------------------------------------------------------------
  let ids = { at: 0, users: new Map(), groups: new Map() };
  function names() {
    if (Date.now() - ids.at < 60_000) return ids;
    const read = (file) => {
      const m = new Map();
      try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          const f = line.split(':');
          if (f.length > 2 && !line.startsWith('#')) m.set(Number(f[2]), f[0]);
        }
      } catch {
        /* numbers then */
      }
      return m;
    };
    ids = { at: Date.now(), users: read('/etc/passwd'), groups: read('/etc/group') };
    return ids;
  }
  const owner = (uid) => names().users.get(uid) ?? String(uid);
  const group = (gid) => names().groups.get(gid) ?? String(gid);

  // ---------------------------------------------------------------------------
  // Path helpers
  // ---------------------------------------------------------------------------
  function mustPath(p) {
    const c = cleanPath(p);
    if (!c) throw fail(400, 'Use a full path starting with "/".');
    return c;
  }

  /** Real path of something that exists (symlinks resolved). */
  async function real(p) {
    try {
      return await fsp.realpath(mustPath(p));
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw fail(404, "That doesn't exist (any more).");
      if (err.code === 'EACCES') throw fail(403, 'No permission to open that.');
      throw err;
    }
  }

  /** Real path for something about to be created: real(parent) + name. */
  async function realNew(dir, name) {
    const bad = badName(name);
    if (bad) throw fail(400, bad);
    return path.join(await real(dir), name);
  }

  const check = (why) => {
    if (why) throw fail(403, why, 'BLOCKED');
  };

  const typeOf = (st) => (st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other');

  function describe(full, st, extra = {}) {
    return {
      name: path.basename(full) || '/',
      path: full,
      type: typeOf(st),
      size: st.isFile() ? st.size : null,
      mtime: st.mtimeMs,
      mode: (st.mode & 0o7777).toString(8).padStart(4, '0'),
      owner: owner(st.uid),
      group: group(st.gid),
      locked: rules.readBlocked(full) ? true : undefined,
      readOnly: rules.writeBlocked(full) ? true : undefined,
      ...extra,
    };
  }

  /** Give a NEW file / folder the owner of the folder it's in. */
  async function inheritOwner(target, dir) {
    if (process.getuid?.() !== 0) return; // only root can chown
    try {
      const st = await fsp.stat(dir);
      await fsp.lchown(target, st.uid, st.gid);
    } catch {
      /* keep root */
    }
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------
  async function list(dir) {
    const d = await real(dir);
    let entries;
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOTDIR') throw fail(400, "That's a file, not a folder.");
      if (err.code === 'EACCES') throw fail(403, 'No permission to open that folder.');
      throw err;
    }
    const truncated = entries.length > MAX_LIST;
    const out = [];
    for (const e of entries.slice(0, MAX_LIST)) {
      const full = path.join(d, e.name);
      try {
        const lst = await fsp.lstat(full);
        if (lst.isSymbolicLink()) {
          let target = null;
          let targetType = 'missing';
          try {
            target = await fsp.readlink(full);
            targetType = typeOf(await fsp.stat(full));
          } catch {
            /* broken link */
          }
          out.push(describe(full, lst, { target, targetType }));
        } else {
          out.push(describe(full, lst));
        }
      } catch {
        out.push({ name: e.name, path: full, type: 'other', size: null, mtime: null, mode: null, owner: '?', group: '?', error: true });
      }
    }
    const self = await fsp.stat(d);
    return { path: d, parent: d === '/' ? null : path.dirname(d), entries: out, truncated, total: entries.length, dir: describe(d, self) };
  }

  async function stat(p) {
    const r = await real(p);
    return describe(r, await fsp.stat(r));
  }

  async function readText(p) {
    const r = await real(p);
    check(rules.readBlocked(r));
    const st = await fsp.stat(r);
    if (!st.isFile()) throw fail(400, "That isn't a file.");
    if (st.size > MAX_TEXT) throw fail(413, `Too big to open as text (${Math.round(st.size / 1024 / 1024)} MB, max 2 MB) — download it instead.`, 'TOO_BIG');
    const buf = await fsp.readFile(r);
    // A NUL byte in the first 8 KB = binary (images, archives, databases…).
    if (buf.subarray(0, 8192).includes(0)) throw fail(415, "That's not a text file — download it, or preview it if it's an image.", 'BINARY');
    return { path: r, text: buf.toString('utf8'), mtime: st.mtimeMs, size: st.size, readOnly: Boolean(rules.writeBlocked(r)), why: rules.writeBlocked(r) || undefined };
  }

  async function openRead(p) {
    const r = await real(p);
    check(rules.readBlocked(r));
    const st = await fsp.stat(r);
    if (!st.isFile()) throw fail(400, "That isn't a file.");
    return { stream: fs.createReadStream(r), size: st.size, name: path.basename(r), path: r };
  }

  // ---------------------------------------------------------------------------
  // Changing
  // ---------------------------------------------------------------------------

  /** Write `source` (string / Buffer / stream) to a temp file next to `target`, then rename it in. */
  async function atomicWrite(target, source, { mode, uid, gid, limit } = {}) {
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.behemoth-${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      if (typeof source === 'string' || Buffer.isBuffer(source)) {
        await fsp.writeFile(tmp, source, { mode: mode ?? 0o644 });
      } else {
        let bytes = 0;
        const out = fs.createWriteStream(tmp, { mode: mode ?? 0o644 });
        source.on('data', (c) => {
          bytes += c.length;
          if (limit && bytes > limit) source.destroy(fail(413, `Too big — the upload limit is ${Math.round(limit / 1024 / 1024)} MB.`, 'TOO_BIG'));
        });
        await pipeline(source, out);
      }
      // New content keeps the file's permissions — minus setuid / setgid (fileRules.js header).
      if (mode !== undefined) await fsp.chmod(tmp, mode & ~0o6000);
      if (uid !== undefined && process.getuid?.() === 0) await fsp.chown(tmp, uid, gid);
      await fsp.rename(tmp, target);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (err.code === 'EACCES') throw fail(403, 'No permission to write there.');
      if (err.code === 'ENOSPC') throw fail(507, 'The disk is full.');
      throw err;
    }
  }

  async function writeText(p, text, expectedMtime) {
    if (typeof text !== 'string') throw fail(400, 'Nothing to save.');
    if (Buffer.byteLength(text) > MAX_TEXT) throw fail(413, 'Too big to save from the editor (max 2 MB).');
    const r = await real(p);
    check(rules.writeBlocked(r));
    const st = await fsp.stat(r);
    if (!st.isFile()) throw fail(400, "That isn't a file.");
    // Someone (or something) changed it since it was opened → don't overwrite.
    if (expectedMtime !== undefined && Math.abs(st.mtimeMs - Number(expectedMtime)) > 1) {
      throw fail(409, 'The file was changed since you opened it. Reload it to see the current version.', 'STALE');
    }
    await atomicWrite(r, text, { mode: st.mode & 0o7777, uid: st.uid, gid: st.gid });
    return stat(r);
  }

  async function upload(dir, name, stream, overwrite = false) {
    const target = await realNew(dir, name);
    check(rules.writeBlocked(target));
    let existing = null;
    try {
      existing = await fsp.lstat(target);
    } catch {
      /* new */
    }
    if (existing && !overwrite) throw fail(409, `"${name}" already exists here.`, 'EXISTS');
    if (existing && !existing.isFile()) throw fail(409, `"${name}" is a folder or link — choose another name.`, 'EXISTS');
    const dirReal = path.dirname(target);
    if (existing) {
      await atomicWrite(target, stream, { mode: existing.mode & 0o7777, uid: existing.uid, gid: existing.gid, limit: uploadMax });
    } else {
      await atomicWrite(target, stream, { limit: uploadMax });
      await inheritOwner(target, dirReal);
    }
    return stat(target);
  }

  async function mkdir(dir, name) {
    const target = await realNew(dir, name);
    check(rules.writeBlocked(target));
    try {
      await fsp.mkdir(target);
    } catch (err) {
      if (err.code === 'EEXIST') throw fail(409, `"${name}" already exists here.`, 'EXISTS');
      if (err.code === 'EACCES') throw fail(403, 'No permission to create a folder there.');
      throw err;
    }
    await inheritOwner(target, path.dirname(target));
    return stat(target);
  }

  async function rename(p, newName) {
    const from = await lreal(p);
    check(rules.removeBlocked(from));
    const to = await realNew(path.dirname(from), newName);
    check(rules.writeBlocked(to));
    if (fs.existsSync(to)) throw fail(409, `"${newName}" already exists here.`, 'EXISTS');
    await fsp.rename(from, to);
    return stat(to);
  }

  /**
   * Resolve everything EXCEPT the last part: renaming / deleting a symlink
   * acts on the link itself, not on what it points to.
   */
  async function lreal(p) {
    const c = mustPath(p);
    if (c === '/') return '/';
    const full = path.join(await real(path.dirname(c)), path.basename(c));
    try {
      await fsp.lstat(full);
    } catch {
      throw fail(404, "That doesn't exist (any more).");
    }
    return full;
  }

  async function chmod(p, mode) {
    if (!/^[0-7]{3,4}$/.test(String(mode))) throw fail(400, 'Permissions must be 3 or 4 octal digits, e.g. 644 or 0755.');
    // SECURITY: never setuid / setgid (fileRules.js header) — sticky (1xxx) is fine.
    if (parseInt(mode, 8) & 0o6000) throw fail(400, 'Behemoth never sets the setuid / setgid bits (a root-owned setuid program runs as root for anyone). Use SSH if you really need one.');
    const r = await real(p);
    check(rules.writeBlocked(r));
    await fsp.chmod(r, parseInt(mode, 8));
    return stat(r);
  }

  // ---------------------------------------------------------------------------
  // Recycle Bin: <trashDir>/<id>/item  +  <trashDir>/<id>/meta.json
  // ---------------------------------------------------------------------------
  async function ensureTrash() {
    await fsp.mkdir(trashDir, { recursive: true, mode: 0o700 });
  }

  /** Move across disks if needed (rename can't cross filesystems). */
  async function move(from, to) {
    try {
      await fsp.rename(from, to);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      await fsp.cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      await fsp.rm(from, { recursive: true, force: true });
    }
  }

  async function sizeOf(p) {
    const st = await fsp.lstat(p);
    if (!st.isDirectory()) return st.size;
    let total = 0;
    for (const e of await fsp.readdir(p)) total += await sizeOf(path.join(p, e)).catch(() => 0);
    return total;
  }

  async function trash(p, by) {
    const from = await lreal(p);
    check(rules.removeBlocked(from));
    await ensureTrash();
    const st = await fsp.lstat(from);
    const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    const slot = path.join(trashDir, id);
    await fsp.mkdir(slot, { mode: 0o700 });
    const size = await sizeOf(from).catch(() => null);
    try {
      await move(from, path.join(slot, 'item'));
    } catch (err) {
      await fsp.rm(slot, { recursive: true, force: true });
      if (err.code === 'EACCES' || err.code === 'EPERM') throw fail(403, 'No permission to delete that.');
      throw err;
    }
    const meta = { id, originalPath: from, name: path.basename(from), type: typeOf(st), size, deletedAt: new Date().toISOString(), deletedBy: by || 'unknown' };
    await fsp.writeFile(path.join(slot, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });
    return meta;
  }

  async function trashList() {
    await ensureTrash();
    const items = [];
    for (const id of await fsp.readdir(trashDir)) {
      try {
        items.push(JSON.parse(await fsp.readFile(path.join(trashDir, id, 'meta.json'), 'utf8')));
      } catch {
        /* half-written slot — ignore */
      }
    }
    return items.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
  }

  const slotOf = (id) => {
    if (!/^[0-9TZ-]+-[0-9a-f]{6}$/.test(String(id))) throw fail(400, 'Unknown item.');
    return path.join(trashDir, id);
  };

  async function restore(id) {
    const slot = slotOf(id);
    let meta;
    try {
      meta = JSON.parse(await fsp.readFile(path.join(slot, 'meta.json'), 'utf8'));
    } catch {
      throw fail(404, 'That item is no longer in the Recycle Bin.');
    }
    // Back where it was — or next to it with " (restored)" if the name is taken.
    const dir = path.dirname(meta.originalPath);
    await fsp.mkdir(dir, { recursive: true });
    let target = meta.originalPath;
    if (fs.existsSync(target)) {
      const ext = path.extname(meta.name);
      target = path.join(dir, `${path.basename(meta.name, ext)} (restored ${new Date().toISOString().slice(0, 16).replace('T', ' ')})${ext}`);
    }
    check(rules.writeBlocked(target));
    await move(path.join(slot, 'item'), target);
    await fsp.rm(slot, { recursive: true, force: true });
    return { ...meta, restoredTo: target };
  }

  async function purge(id) {
    await ensureTrash();
    if (id === 'all') {
      const all = await fsp.readdir(trashDir);
      for (const x of all) await fsp.rm(path.join(trashDir, x), { recursive: true, force: true });
      return { removed: all.length };
    }
    await fsp.rm(slotOf(id), { recursive: true, force: true });
    return { removed: 1 };
  }

  /** Empty items older than `days` (the helper runs this every hour). */
  async function autoPurge(days = 7) {
    const cutoff = Date.now() - days * 86400_000;
    let removed = 0;
    for (const item of await trashList()) {
      if (Date.parse(item.deletedAt) < cutoff) {
        await fsp.rm(path.join(trashDir, item.id), { recursive: true, force: true });
        removed += 1;
      }
    }
    return { removed };
  }


  // ---------------------------------------------------------------------------
  // Find by name (console Search, routes/search.js)
  // ---------------------------------------------------------------------------
  // A breadth-first walk from `roots`, matching the NAME (case-insensitive
  // substring). Bounded so it can never hog the server: FIND_BUDGET_MS of
  // work, FIND_MAX_SCAN entries looked at, FIND_MAX_HITS results. Symlinks
  // are not followed (no loops, no escaping), system / cache trees are
  // skipped, and private key / password files never appear (DENY_READ).
  const FIND_BUDGET_MS = 2500;
  const FIND_MAX_SCAN = 300_000;
  const FIND_MAX_HITS = 50;
  const FIND_SKIP_TREES = ['/proc', '/sys', '/dev', '/run', '/snap', '/boot', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/var/lib/docker', '/System', '/Library', '/private/var', '/Volumes'];
  const FIND_SKIP_NAMES = new Set(['node_modules', '.git', '.cache', '.npm', '.Trash']);

  async function find(query, roots = ['/']) {
    const needle = String(query || '').trim().toLowerCase();
    if (needle.length < 2) throw fail(400, 'Type at least 2 letters.');
    const started = Date.now();
    const hits = [];
    let scanned = 0;
    let truncated = false;
    const queue = [];
    for (const r of roots) {
      const c = cleanPath(r);
      if (c) queue.push(c);
    }
    while (queue.length) {
      if (Date.now() - started > FIND_BUDGET_MS || scanned > FIND_MAX_SCAN || hits.length >= FIND_MAX_HITS) {
        truncated = true;
        break;
      }
      const dir = queue.shift();
      if (FIND_SKIP_TREES.some((t) => dir === t || dir.startsWith(`${t}/`)) || rules.readBlocked(dir)) continue;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue; // no permission / vanished
      }
      for (const e of entries) {
        scanned += 1;
        const full = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
        if (rules.readBlocked(full)) continue;
        if (e.name.toLowerCase().includes(needle)) {
          hits.push({ name: e.name, path: full, type: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : e.isSymbolicLink() ? 'link' : 'other' });
          if (hits.length >= FIND_MAX_HITS) break;
        }
        // Only real folders are walked into (never through a symlink).
        if (e.isDirectory() && !FIND_SKIP_NAMES.has(e.name)) queue.push(full);
      }
    }
    return { query: needle, hits, scanned, ms: Date.now() - started, truncated };
  }

  return { list, stat, readText, openRead, writeText, upload, mkdir, rename, chmod, trash, trashList, restore, purge, autoPurge, find, rules };
}

module.exports = { createFileOps };
