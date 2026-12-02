/**
 * =============================================================================
 * services/prefs.js — Each person's console preferences (Settings → Appearance)
 * =============================================================================
 * MongoDB "consolePrefs", one document per person ("console:<id>"):
 *   theme       'system' | 'light' | 'dark'
 *   background  { kind: 'preset', id }   a built-in wallpaper (the client draws
 *                                        them — apps/settings/wallpapers.js)
 *             | { kind: 'image', file }  a picture they uploaded
 *   icons       { [appId]: [col, row] }  where they dragged each desktop icon
 *                                        (grid cells — desktop/Desktop.jsx);
 *                                        {} = the default columns
 *
 * Uploaded pictures live in server/data/backgrounds (git-ignored),
 * named by random id; only PNG / JPEG / WebP (checked by their first bytes,
 * not the name), max 10 MB. They're served only to signed-in people
 * (routes/settings.js). Replacing or resetting a background deletes the old
 * picture.
 * =============================================================================
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('../config/db');

const DIR = path.resolve(__dirname, '..', '..', 'data', 'backgrounds');
const MAX_BYTES = 10 * 1024 * 1024;
const THEMES = ['system', 'light', 'dark'];
const PRESETS = ['waves', 'aurora', 'midnight', 'sunset', 'graphite', 'ocean'];
const DEFAULTS = { theme: 'system', background: { kind: 'preset', id: 'waves' }, icons: {} };

const httpError = (status, message) => Object.assign(new Error(message), { status });
const col = () => db.getClient().db().collection('consolePrefs');
const keyOf = (user) => `${user.kind || 'console'}:${user.id}`;

async function get(user) {
  const doc = await col().findOne({ _id: keyOf(user) });
  return { theme: doc?.theme || DEFAULTS.theme, background: doc?.background || DEFAULTS.background, icons: doc?.icons || DEFAULTS.icons };
}

/**
 * A desktop icon layout from the client → a clean copy, or a 400. Only short
 * app-id-looking keys and small whole-number grid cells; the client decides
 * which apps exist and re-places anything that doesn't fit the screen.
 */
function cleanIcons(icons) {
  if (!icons || typeof icons !== 'object' || Array.isArray(icons)) throw httpError(400, 'Bad icon layout.');
  const entries = Object.entries(icons);
  if (entries.length > 64) throw httpError(400, 'Bad icon layout.');
  const out = {};
  for (const [id, cell] of entries) {
    const ok = /^[a-z][a-z0-9-]{0,31}$/.test(id) && Array.isArray(cell) && cell.length === 2 && cell.every((n) => Number.isInteger(n) && n >= 0 && n < 100);
    if (!ok) throw httpError(400, 'Bad icon layout.');
    out[id] = [cell[0], cell[1]];
  }
  return out;
}

/** Delete an uploaded picture (ignores presets / already gone). */
async function dropImage(bg) {
  if (bg?.kind !== 'image' || !/^[a-f0-9]{24}\.(png|jpg|webp)$/.test(bg.file || '')) return;
  await fsp.rm(path.join(DIR, bg.file), { force: true });
}

async function set(user, { theme, background, icons }) {
  const now = await get(user);
  const next = { ...now };
  if (theme !== undefined) {
    if (!THEMES.includes(theme)) throw httpError(400, 'Theme must be system, light or dark.');
    next.theme = theme;
  }
  if (icons !== undefined) next.icons = cleanIcons(icons);
  if (background !== undefined) {
    if (background?.kind === 'preset') {
      if (!PRESETS.includes(background.id)) throw httpError(400, 'Unknown wallpaper.');
      next.background = { kind: 'preset', id: background.id };
    } else if (background?.kind === 'image') {
      // Only a picture this person uploaded (and that still exists).
      const owned = await col().findOne({ _id: keyOf(user), uploads: background.file });
      if (!owned || !fs.existsSync(path.join(DIR, background.file))) throw httpError(400, 'That picture is gone — upload it again.');
      next.background = { kind: 'image', file: background.file };
    } else {
      throw httpError(400, 'Unknown background.');
    }
    if (now.background?.kind === 'image' && now.background.file !== next.background.file) {
      await dropImage(now.background);
      await col().updateOne({ _id: keyOf(user) }, { $pull: { uploads: now.background.file } });
    }
  }
  await col().updateOne({ _id: keyOf(user) }, { $set: { theme: next.theme, background: next.background, icons: next.icons, updatedAt: new Date() } }, { upsert: true });
  return next;
}

/** What kind of picture these bytes are (by their signature), or null. */
function sniff(buf) {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Store an uploaded picture and make it the background. `stream` = the request. */
async function upload(user, stream) {
  const chunks = [];
  let size = 0;
  for await (const c of stream) {
    size += c.length;
    if (size > MAX_BYTES) throw httpError(413, 'That picture is too big (max 10 MB).');
    chunks.push(c);
  }
  const buf = Buffer.concat(chunks);
  const ext = sniff(buf);
  if (!ext) throw httpError(415, 'Use a PNG, JPEG or WebP picture.');
  await fsp.mkdir(DIR, { recursive: true, mode: 0o700 });
  const file = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
  await fsp.writeFile(path.join(DIR, file), buf, { mode: 0o600 });
  await col().updateOne({ _id: keyOf(user) }, { $addToSet: { uploads: file } }, { upsert: true });
  return set(user, { background: { kind: 'image', file } });
}

/** Path of a picture for serving (only names this code made). */
function imagePath(file) {
  if (!/^[a-f0-9]{24}\.(png|jpg|webp)$/.test(String(file))) return null;
  const p = path.join(DIR, file);
  return fs.existsSync(p) ? p : null;
}

module.exports = { get, set, upload, imagePath, PRESETS, THEMES };
