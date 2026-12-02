/**
 * =============================================================================
 * agent/lib/sources.js — Reading logs to ship to Behemoth's SOC
 * =============================================================================
 * What's read:
 *   host:nginx   /var/log/nginx/access.log      (if hostLogs is on — the
 *   host:ssh     journalctl -u ssh -u sshd       installer's choice; this
 *   host:ufw     kernel journal, "[UFW BLOCK]"   host's root decides)
 *   site:<siteId>:<n>   each approved site's logs (allow.js) — never a
 *                       file that isn't on the allow-list
 *
 * Files: remembered by inode + position, so a restart carries on where it
 * stopped; a rotated / truncated file starts again from 0. The first read of
 * a file sends only its last 64 KB (a "backfill" — Behemoth raises alerts for
 * it but never auto-blocks on old lines). Journals: journalctl --after-cursor.
 * At most MAX_BYTES per file per round — a flood can't stall the agent.
 * Positions are saved (/var/lib/behemoth-agent/cursors.json) only AFTER
 * Behemoth accepted the lines: nothing is lost, little is sent twice.
 * =============================================================================
 */

const fs = require('node:fs');
const { PATHS, run, readJson, writeJsonAtomic } = require('./util');
const allow = require('./allow');

const MAX_BYTES = 1024 * 1024;
const BACKFILL = 64 * 1024;
const MAX_LINE = 64 * 1024; // a honeypot hit carries the served file (≤ 20 KB)

/** The sources to read now: host ones (if on) + every approved site's logs. */
function current(cfg) {
  const out = [];
  if (cfg.hostLogs !== false) {
    out.push({ id: 'host:nginx', kind: 'file', path: '/var/log/nginx/access.log', format: 'nginx' });
    out.push({ id: 'host:ssh', kind: 'journal', args: ['-u', 'ssh', '-u', 'sshd'], since: '24 hours ago', format: 'ssh' });
    out.push({ id: 'host:ufw', kind: 'journal', args: ['-k'], since: '1 hour ago', format: 'ufw', filter: '[UFW BLOCK]' });
  }
  for (const e of allow.list()) {
    if (e.kind !== 'site') continue;
    (e.logs || []).forEach((l, i) => out.push({ id: `site:${e.id}:${i}`, kind: 'file', path: l.path, format: l.format, siteId: e.id }));
  }
  return out;
}

function readFile(src, cur) {
  let st;
  try {
    st = fs.statSync(src.path);
  } catch {
    return { lines: [], next: cur, missing: true };
  }
  let pos = cur?.pos || 0;
  let backfill = false;
  if (!cur || cur.ino !== st.ino || st.size < pos) {
    // First read (or rotated): last BACKFILL bytes the first time, else from 0.
    pos = cur ? 0 : Math.max(0, st.size - BACKFILL);
    backfill = !cur;
  }
  if (st.size <= pos) return { lines: [], next: { ino: st.ino, pos } };
  const len = Math.min(st.size - pos, MAX_BYTES);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(src.path, 'r');
  try {
    fs.readSync(fd, buf, 0, len, pos);
  } finally {
    fs.closeSync(fd);
  }
  let text = buf.toString('utf8');
  // Only whole lines; a half-written last line waits for the next round.
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) return { lines: [], next: { ino: st.ino, pos: len === MAX_BYTES ? pos + len : pos } };
  text = text.slice(0, lastNl);
  const consumed = Buffer.byteLength(text, 'utf8') + 1;
  let lines = text.split('\n');
  if (backfill && pos > 0) lines = lines.slice(1); // the first one is probably cut
  const now = Date.now();
  return { lines: lines.filter(Boolean).map((l) => ({ t: now, text: l.slice(0, MAX_LINE) })), next: { ino: st.ino, pos: pos + consumed }, backfill };
}

async function readJournal(src, cur) {
  const args = [...src.args, '-o', 'json', '--no-pager', '-n', '2000'];
  if (cur?.cursor) args.push(`--after-cursor=${cur.cursor}`);
  else args.push(`--since=${src.since}`);
  const r = await run('journalctl', args, { timeout: 20_000 });
  if (!r.ok && !r.stdout) return { lines: [], next: cur, missing: true };
  let cursor = cur?.cursor || null;
  const lines = [];
  for (const raw of r.stdout.split('\n')) {
    if (!raw) continue;
    let j;
    try {
      j = JSON.parse(raw);
    } catch {
      continue;
    }
    cursor = j.__CURSOR || cursor;
    const msg = Array.isArray(j.MESSAGE) ? Buffer.from(j.MESSAGE).toString('utf8') : String(j.MESSAGE || '');
    if (src.filter && !msg.includes(src.filter)) continue;
    lines.push({ t: Math.floor(Number(j.__REALTIME_TIMESTAMP || 0) / 1000) || Date.now(), text: msg.slice(0, MAX_LINE) });
  }
  return { lines, next: { cursor }, backfill: !cur };
}

/**
 * One round: read every source. → { batches, commit() } — call commit()
 * after Behemoth accepted the batches to save the new positions.
 */
async function collect(cfg) {
  const cursors = readJson(PATHS.cursors, {});
  const next = { ...cursors };
  const batches = [];
  const status = {};
  for (const src of current(cfg)) {
    const r = src.kind === 'file' ? readFile(src, cursors[src.id]) : await readJournal(src, cursors[src.id]);
    status[src.id] = r.missing ? 'missing' : 'ok';
    if (r.next) next[src.id] = r.next;
    if (r.lines.length) batches.push({ source: src.id, format: src.format, siteId: src.siteId || null, backfill: Boolean(r.backfill), lines: r.lines });
  }
  // Forget positions of sources that are gone (site removed from the list).
  const ids = new Set(current(cfg).map((s) => s.id));
  for (const k of Object.keys(next)) if (!ids.has(k)) delete next[k];
  return { batches, status, commit: () => writeJsonAtomic(PATHS.cursors, next) };
}

module.exports = { collect, current };
