/**
 * =============================================================================
 * bhm/zip.js — A small, STRICT zip reader for .bhm packages (Phase 19)
 * =============================================================================
 * Node has no built-in unzip, and a general zip library would be the biggest
 * thing in this phase. A .bhm package needs very little of the format, so
 * this reads exactly that and refuses everything else:
 *   - the central directory (the real list of files — not the local headers,
 *     which a crafted file can make disagree with it);
 *   - methods 0 (stored) and 8 (deflate) only; no encryption, no ZIP64, no
 *     multi-disk archives, no data descriptors that disagree;
 *   - every file inflated with a hard output limit and its CRC-32 checked;
 *   - symlinks (Unix mode bits in the external attributes) refused.
 * Path rules (zip-slip, depth, names) are package.js's job; this only says
 * what's in the archive.
 *
 *   readZip(buf, { maxFiles, maxTotal, maxFile }) → [{ name, data }]
 * Throws { status: 400, message } on anything wrong.
 * =============================================================================
 */

const zlib = require('node:zlib');

const bad = (m) => Object.assign(new Error(`Package: ${m}`), { status: 400, code: 'BAD_PACKAGE' });

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const LOC = 0x04034b50;

/** The End Of Central Directory record — searched for from the end (a comment may follow it). */
function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i -= 1) if (buf.readUInt32LE(i) === EOCD) return i;
  throw bad("it isn't a zip file (a .bhm package is a zip renamed).");
}

function readZip(buf, { maxFiles = 500, maxTotal = 20 * 1024 * 1024, maxFile = 10 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw bad("it isn't a zip file.");
  const e = findEocd(buf);
  const disk = buf.readUInt16LE(e + 4);
  const cdDisk = buf.readUInt16LE(e + 6);
  const count = buf.readUInt16LE(e + 10);
  const cdSize = buf.readUInt32LE(e + 12);
  const cdOff = buf.readUInt32LE(e + 16);
  if (disk !== 0 || cdDisk !== 0 || buf.readUInt16LE(e + 8) !== count) throw bad('multi-part zips are not supported.');
  if (count === 0xffff || cdOff === 0xffffffff || cdSize === 0xffffffff) throw bad('ZIP64 archives are not supported (a package is small).');
  if (count > maxFiles) throw bad(`too many files (${count}, the limit is ${maxFiles}).`);
  if (cdOff + cdSize > e) throw bad('its directory is damaged.');

  const out = [];
  const seen = new Set();
  let total = 0;
  let p = cdOff;
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > e || buf.readUInt32LE(p) !== CEN) throw bad('its directory is damaged.');
    const madeBy = buf.readUInt16LE(p + 4) >> 8; // 3 = Unix
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const ext = buf.readUInt32LE(p + 38);
    const loc = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + xlen + clen;

    if (flags & 0x1) throw bad(`${name} is encrypted.`);
    if (csize === 0xffffffff || usize === 0xffffffff || loc === 0xffffffff) throw bad('ZIP64 entries are not supported.');
    // Unix mode in the high 16 bits: a symlink (0o120000) is never unpacked.
    if (madeBy === 3 && ((ext >>> 16) & 0o170000) === 0o120000) throw bad(`${name} is a symbolic link — not allowed.`);
    if (name.endsWith('/')) continue; // a folder entry: folders come from the file paths
    if (seen.has(name)) throw bad(`${name} is in it twice.`);
    seen.add(name);
    if (method !== 0 && method !== 8) throw bad(`${name} uses a compression a package can't (only stored / deflate).`);
    if (usize > maxFile) throw bad(`${name} is too big (${usize} bytes).`);
    total += usize;
    if (total > maxTotal) throw bad(`it unpacks to more than ${Math.round(maxTotal / 1048576)} MB.`);

    // The local header: only to find where the data starts.
    if (loc + 30 > buf.length || buf.readUInt32LE(loc) !== LOC) throw bad(`${name}: damaged.`);
    const start = loc + 30 + buf.readUInt16LE(loc + 26) + buf.readUInt16LE(loc + 28);
    if (start + csize > cdOff) throw bad(`${name}: damaged.`);
    const raw = buf.subarray(start, start + csize);
    let data;
    try {
      data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw, { maxOutputLength: Math.max(usize, 1) });
    } catch {
      throw bad(`${name}: it doesn't unpack (damaged, or bigger than it says).`);
    }
    if (data.length !== usize) throw bad(`${name}: its size doesn't match.`);
    if ((zlib.crc32(data) >>> 0) !== crc) throw bad(`${name}: its checksum doesn't match (damaged).`);
    out.push({ name, data });
  }
  return out;
}

module.exports = { readZip };
