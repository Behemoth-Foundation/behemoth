/**
 * lib/format.js — Numbers people can read (bytes, rates, durations)
 *   bytes(1536)        → "1.5 KB"      (1024-based, like `free -h` / `df -h`)
 *   rate(250000)       → "244 KB/s"
 *   duration(93784)    → "1d 2h 3m"    (seconds)
 *   since(timestampMs) → "3h 12m"      (how long ago)
 * null / undefined → "—".
 */
const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function bytes(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  let v = Math.abs(n);
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${UNITS[i]}`;
}

export const rate = (n) => (n == null ? '—' : `${bytes(n)}/s`);

export function duration(sec) {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (!d && !h && !m) return `${Math.floor(sec)}s`;
  return [d && `${d}d`, (d || h) && `${h}h`, `${m}m`].filter(Boolean).join(' ');
}

export const since = (ms) => (ms ? duration((Date.now() - ms) / 1000) : '—');

export const percent = (v) => (v == null ? '—' : `${Math.round(v * 10) / 10}%`);
