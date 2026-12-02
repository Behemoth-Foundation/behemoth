/**
 * =============================================================================
 * services/envFile.js — Read and write a .env file WITHOUT disturbing it
 * =============================================================================
 * The Env Manager edits .env files that people also edit by
 * hand. So a save changes ONLY the value part of the lines that changed:
 * comments, blank lines, ordering, inline "# comments" and quoting style of
 * every other line stay byte-for-byte the same.
 *
 *   const doc = envFile.parse(text);      // lines + key → line index
 *   envFile.get(doc, 'PORT')              // '5050' (unquoted, comment removed)
 *   envFile.set(doc, 'PORT', '5051')      // rewrites just that line's value
 *   envFile.remove(doc, 'OLD_KEY')        // comments the line out (never deletes text)
 *   envFile.serialize(doc)                // back to text
 *
 * Parsing follows dotenv's rules (what most Node apps use):
 *   KEY=value            → value
 *   KEY=value   # note   → value   (a # after whitespace starts a comment)
 *   KEY="a # b"          → a # b   (quotes keep # and spaces)
 *   KEY='x'              → x
 *   export KEY=value     → value
 * When the same key appears twice, the LAST one wins (dotenv does the same),
 * so set() edits the last occurrence.
 *
 * Writing a value: plain when it's safe, otherwise wrapped in double quotes
 * (or single quotes if it contains a double quote). Values with line breaks
 * are refused — settings are expected to be single-line, and a newline could
 * inject a second KEY=value line.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LINE_RE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/;
const KEY_RE = /^[A-Z][A-Z0-9_]{0,99}$/;
const MAX_VALUE = 4096;

/**
 * Split the text after "KEY=" into { value, rest } where `rest` is whatever
 * followed the value on the line (spaces + "# comment"), kept verbatim.
 */
function splitValue(raw) {
  const s = raw;
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0];
    const end = s.indexOf(q, 1);
    if (end > 0) return { value: s.slice(1, end), quote: q, rest: s.slice(end + 1) };
  }
  // Unquoted: a "#" preceded by whitespace (or at the very start) begins a comment.
  const m = s.match(/(^|\s+)#.*$/);
  const valuePart = m ? s.slice(0, m.index) : s;
  const rest = m ? s.slice(m.index) : '';
  const value = valuePart.trimEnd();
  return { value, quote: '', rest: valuePart.slice(value.length) + rest };
}

/**
 * Parse .env text.
 * @returns {{ lines: Array<{ raw: string, key?: string, prefix?: string, eq?: string, value?: string, quote?: string, rest?: string }>, index: Map<string, number>, eol: string, finalNewline: boolean }}
 */
function parse(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const finalNewline = text.length === 0 || text.endsWith('\n');
  const body = finalNewline && text.length ? text.slice(0, -eol.length) : text;
  const lines = (body.length ? body.split(eol) : []).map((raw) => {
    const m = raw.match(LINE_RE);
    if (!m || raw.trimStart().startsWith('#')) return { raw };
    const [, prefix, key, eq, after] = m;
    const { value, quote, rest } = splitValue(after);
    return { raw, key, prefix, eq, value, quote, rest };
  });
  const index = new Map();
  lines.forEach((l, i) => l.key && index.set(l.key, i)); // last occurrence wins
  return { lines, index, eol, finalNewline };
}

function serialize(doc) {
  const text = doc.lines.map((l) => l.raw).join(doc.eol);
  return doc.finalNewline ? text + doc.eol : text;
}

/** Current value of a key, or undefined when it isn't in the file. */
function get(doc, key) {
  const i = doc.index.get(key);
  return i === undefined ? undefined : doc.lines[i].value;
}

/** Every key → value (last occurrence wins). */
function toObject(doc) {
  const out = {};
  for (const [key, i] of doc.index) out[key] = doc.lines[i].value;
  return out;
}

/** Why a key or value can't be written (null = fine). */
function invalid(key, value) {
  if (!KEY_RE.test(key)) return `"${key}" isn't a valid setting name (A–Z, 0–9 and _ only)`;
  if (typeof value !== 'string') return `${key}: value must be text`;
  if (/[\r\n\0]/.test(value)) return `${key}: line breaks aren't allowed in a value`;
  if (value.length > MAX_VALUE) return `${key}: value is too long (max ${MAX_VALUE} characters)`;
  if (value.includes('"') && value.includes("'")) return `${key}: a value can't contain both ' and " quotes`;
  return null;
}

/** How a value is written after "KEY=" (keeps the line's old quote style if it still fits). */
function encode(value, preferredQuote = '') {
  const needsQuotes = value !== value.trim() || /\s#|^#|["'`]/.test(value) || value.includes(' ');
  let q = preferredQuote;
  if (!q && needsQuotes) q = '"';
  if (q === '"' && value.includes('"')) q = "'";
  if (q === "'" && value.includes("'")) q = '"';
  return q ? `${q}${value}${q}` : value;
}

/**
 * Set a key's value. Existing key → only its value is rewritten (inline
 * comment and quoting kept). New key → appended at the end of the file
 * (with `comment` as a "# …" line above it, when given).
 */
function set(doc, key, value, { comment } = {}) {
  const problem = invalid(key, value);
  if (problem) throw Object.assign(new Error(problem), { status: 400 });
  const i = doc.index.get(key);
  if (i !== undefined) {
    const l = doc.lines[i];
    // An unquoted value followed by "  # comment": keep that spacing.
    const rest = l.rest || '';
    const encoded = encode(value, l.quote);
    doc.lines[i] = { ...l, value, quote: encoded[0] === '"' || encoded[0] === "'" ? encoded[0] : '', raw: `${l.prefix}${key}${l.eq}${encoded}${rest}` };
    return;
  }
  // New key: appended at the end, after a blank line and an optional
  // "# Added in Behemoth…" note so a person reading the file knows where
  // it came from. (A comment can't contain a line break — checked above for
  // values; the caller builds it from a username and a date.)
  const encoded = encode(value);
  if (comment) {
    if (doc.lines.length && doc.lines[doc.lines.length - 1].raw.trim() !== '') doc.lines.push({ raw: '' });
    doc.lines.push({ raw: `# ${String(comment).replace(/[\r\n]/g, ' ')}` });
  }
  doc.lines.push({ raw: `${key}=${encoded}`, key, prefix: '', eq: '=', value, quote: '', rest: '' });
  doc.index.set(key, doc.lines.length - 1);
}

/**
 * Remove a key: the line is COMMENTED OUT (with a note), not deleted, so
 * nothing anyone wrote is ever lost and it's easy to bring back by hand.
 */
function remove(doc, key, note = 'removed in Behemoth') {
  const i = doc.index.get(key);
  if (i === undefined) return;
  // Every occurrence (dotenv would otherwise fall back to an earlier one).
  doc.lines.forEach((l, idx) => {
    if (l.key === key) doc.lines[idx] = { raw: `# ${l.raw.trim()}   # ${note}` };
  });
  doc.index.delete(key);
}

/** Short fingerprint of the file's content — detects edits made in between. */
function fingerprint(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Read a file (missing → empty text). */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

/**
 * Write a file ATOMICALLY: write a temp file next to it, then rename over it.
 * Readers (an app starting up, nodemon) only ever see the old or the new file,
 * never half of one. Keeps the existing permissions (0600 for .env).
 */
function writeAtomic(file, text) {
  let mode = 0o600;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    /* new file */
  }
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, mode); // umask may have trimmed it
  fs.renameSync(tmp, file);
}

module.exports = { parse, serialize, get, set, remove, toObject, invalid, encode, fingerprint, readText, writeAtomic, KEY_RE };
