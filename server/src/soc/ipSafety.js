/**
 * =============================================================================
 * soc/ipSafety.js — Which addresses must NEVER be blocked (and IP helpers)
 * =============================================================================
 * Every block — by a person or automatic — goes through check() first. It
 * answers a reason (refused) or null (safe to block). Never blocked:
 *
 *   - private / loopback / link-local / CGNAT / multicast addresses
 *     (127.0.0.1 is Nginx itself; 10.x is often a cloud provider's private network)
 *   - Cloudflare's ranges — ALL web traffic arrives from them, so a UFW block
 *     on one would take the site down. Read from the nginx real-IP file
 *     deploy.sh generates (SOC_CLOUDFLARE_REALIP_CONF), with a built-in copy
 *     as a fallback.
 *   - SOC_TRUSTED_IPS (Behemoth's .env) and /etc/behemoth/deploy.conf's
 *     SSH_ALLOW_FROM (the addresses SSH is limited to)
 *   - the address of the person doing the blocking
 *   - ranges wider than /24 (IPv4) or /64 (IPv6) — almost always a typo
 * (soc/response.js adds one more: an IP someone signed in from in the last
 * 24 hours.) The root UFW wrapper (deploy/behemoth-fw) repeats the address
 * checks on its own, so even a bug here can't make it block Cloudflare.
 * =============================================================================
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const config = require('../config/env');

const MIN_PREFIX = { 4: 24, 6: 64 };

// Cloudflare's published ranges (cloudflare.com/ips-v4 + ips-v6) — only used
// when the nginx file can't be read (local development).
const CLOUDFLARE_FALLBACK = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22', '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32',
  '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];

const PRIVATE = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16',
  '224.0.0.0/4', '240.0.0.0/4', '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8',
  // Documentation ranges (never real traffic) — the UFW wrapper refuses them too.
  '192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24', '2001:db8::/32',
];

/** "::ffff:1.2.3.4" → "1.2.3.4"; trims. */
function normalise(ip) {
  const s = String(ip || '').trim();
  return s.startsWith('::ffff:') ? s.slice(7) : s;
}

/**
 * "1.2.3.4" or "1.2.3.0/24" → { ip, prefix, family (4|6), text } or null.
 * text is the canonical way it's stored and shown ("1.2.3.4" for a /32).
 */
function parse(raw) {
  const s = normalise(raw);
  const [addr, pre, extra] = s.split('/');
  if (extra !== undefined) return null;
  const family = net.isIP(addr);
  if (!family) return null;
  const max = family === 4 ? 32 : 128;
  const prefix = pre === undefined ? max : Number(pre);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max || (pre !== undefined && !/^\d+$/.test(pre))) return null;
  return { ip: addr, prefix, family, text: prefix === max ? addr : `${addr}/${prefix}` };
}

/** A net.BlockList holding CIDR strings / single IPs (bad entries skipped). */
function listOf(entries) {
  const bl = new net.BlockList();
  for (const e of entries) {
    const p = parse(e);
    if (!p) continue;
    const type = p.family === 4 ? 'ipv4' : 'ipv6';
    if (p.prefix === (p.family === 4 ? 32 : 128)) bl.addAddress(p.ip, type);
    else bl.addSubnet(p.ip, p.prefix, type);
  }
  return bl;
}

const privateList = listOf(PRIVATE);

// -----------------------------------------------------------------------------
// Lists read from files (cached for a minute — they rarely change)
// -----------------------------------------------------------------------------
let cache = { at: 0 };

/** Pull "KEY=value" out of a dotenv / shell file without loading it. */
function readKey(file, key) {
  try {
    const line = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .reverse()
      .find((l) => l.trim().startsWith(`${key}=`));
    if (!line) return '';
    return line
      .slice(line.indexOf('=') + 1)
      .replace(/\s+#.*$/, '')
      .trim()
      .replace(/^['"]|['"]$/g, '');
  } catch {
    return '';
  }
}

const splitList = (s) =>
  String(s || '')
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

function lists() {
  if (Date.now() - cache.at < 60_000) return cache;
  let cloudflare = [];
  try {
    cloudflare = [...fs.readFileSync(config.soc.cloudflareConf, 'utf8').matchAll(/set_real_ip_from\s+([0-9a-fA-F:./]+)\s*;/g)].map((m) => m[1]);
  } catch {
    /* not on this machine */
  }
  if (cloudflare.length < 5) cloudflare = CLOUDFLARE_FALLBACK;
  const trusted = [
    ...config.soc.trustedIps,
    ...splitList(readKey('/etc/behemoth/deploy.conf', 'SSH_ALLOW_FROM')),
  ];
  cache = { at: Date.now(), cloudflare, trusted: [...new Set(trusted)], cloudflareList: listOf(cloudflare), trustedList: listOf(trusted) };
  return cache;
}

/** Does `bl` hold any address of the parsed target (single IP or range)? */
function overlaps(bl, entries, t) {
  const type = t.family === 4 ? 'ipv4' : 'ipv6';
  if (t.prefix === (t.family === 4 ? 32 : 128)) return bl.check(t.ip, type);
  // A range: blocked when it contains one of the entries, or sits inside one.
  if (bl.check(t.ip, type)) return true;
  const inside = listOf([t.text]);
  return entries.some((e) => {
    const p = parse(e);
    return p && p.family === t.family && inside.check(p.ip, type);
  });
}

/** Is this IP one of ours (office / trusted)? Used to keep rules quiet too. */
function isTrusted(ip) {
  const t = parse(ip);
  if (!t) return false;
  const l = lists();
  return overlaps(l.trustedList, l.trusted, t);
}

function isPrivate(ip) {
  const t = parse(ip);
  return Boolean(t && overlaps(privateList, PRIVATE, t));
}

function isCloudflare(ip) {
  const t = parse(ip);
  if (!t) return false;
  const l = lists();
  return overlaps(l.cloudflareList, l.cloudflare, t);
}

/**
 * Why this address can't be blocked — or null when it can.
 * @param {string} raw - IP or CIDR
 * @param {{ byIp?: string }} [opts] - byIp = the person blocking (never themselves)
 */
function check(raw, { byIp } = {}) {
  const t = parse(raw);
  if (!t) return "That isn't an IP address or range (e.g. 203.0.113.7 or 203.0.113.0/24).";
  if (t.prefix < MIN_PREFIX[t.family]) return `Ranges wider than /${MIN_PREFIX[t.family]} can't be blocked here (too easy to block real customers by mistake).`;
  if (overlaps(privateList, PRIVATE, t)) return 'Private, loopback and internal addresses are never blocked (127.0.0.1 is Nginx itself).';
  const l = lists();
  if (overlaps(l.cloudflareList, l.cloudflare, t)) return "That's a Cloudflare address — every visitor's traffic comes through those. Blocking it would take the site down.";
  if (overlaps(l.trustedList, l.trusted, t)) return "That's a trusted address (SOC_TRUSTED_IPS / SECURITY_TRUSTED_IPS / the SSH allow-list).";
  const me = byIp && parse(byIp);
  if (me && overlaps(listOf([me.text]), [me.text], t)) return "That's your own address — you'd lock yourself out.";
  return null;
}

module.exports = { parse, normalise, check, isTrusted, isPrivate, isCloudflare, listOf, lists };
