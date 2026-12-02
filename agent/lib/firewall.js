/**
 * =============================================================================
 * agent/lib/firewall.js — Blocking an IP on THIS server (for the SOC)
 * =============================================================================
 * No code is needed (SOC automations must be able to block at 3 a.m.), so
 * the safety rules live HERE, where Behemoth can't change them:
 *   never  private / loopback / link-local / CGNAT / multicast addresses,
 *          this server's own addresses, Behemoth's address, anyone with an
 *          open SSH connection right now, or anything in
 *          /etc/behemoth-agent/trusted (one IP or CIDR per line — the
 *          host's root edits it).
 *   max    1000 blocks, 30 days each.
 *
 * Backend: nftables if `nft` exists — table inet behemoth_agent with sets
 * block4 / block6 (with timeouts, so blocks end by themselves) and a drop
 * rule at the start of input. Otherwise UFW (ufw insert 1 deny from IP);
 * UFW has no timeouts, so expiries are kept in
 * /var/lib/behemoth-agent/blocks.json and swept every minute.
 * =============================================================================
 */

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const dns = require('node:dns/promises');
const { PATHS, fail, log, run, readJson, writeJsonAtomic } = require('./util');

const TABLE = 'behemoth_agent';
const MAX_BLOCKS = 1000;

// ---- address checks -----------------------------------------------------------
function v4ToInt(ip) {
  return ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
}
function inCidr4(ip, cidr) {
  const [base, bits = '32'] = cidr.split('/');
  const b = Number(bits);
  const mask = b === 0 ? 0 : (~0 << (32 - b)) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
}
const PRIVATE4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4', '240.0.0.0/4'];
function isPrivate(ip) {
  if (net.isIPv4(ip)) return PRIVATE4.some((c) => inCidr4(ip, c));
  const l = ip.toLowerCase();
  if (l.startsWith('::ffff:')) return isPrivate(l.slice(7));
  return l === '::' || l === '::1' || /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || l.startsWith('ff');
}

function trustedList() {
  try {
    return fs
      .readFileSync(PATHS.trusted, 'utf8')
      .split('\n')
      .map((l) => l.replace(/#.*/, '').trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
function matches(ip, entry) {
  if (entry.includes('/') && net.isIPv4(ip) && net.isIPv4(entry.split('/')[0])) return inCidr4(ip, entry);
  return entry.toLowerCase() === ip.toLowerCase();
}

/** Peers with an SSH connection open right now (never lock out whoever is working). */
async function sshPeers() {
  const r = await run('ss', ['-Htn', 'state', 'established', '( sport = :22 )']);
  return r.stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/).pop())
    .filter(Boolean)
    .map((a) => a.replace(/^\[|\]?:\d+$/g, '').replace(/\]$/, '').replace(/^::ffff:/i, ''));
}

async function refuseReason(ip, behemothHost) {
  if (!net.isIP(ip)) return 'not an IP address';
  if (isPrivate(ip)) return 'a private / local address';
  const own = Object.values(os.networkInterfaces())
    .flat()
    .map((i) => i?.address)
    .filter(Boolean);
  if (own.includes(ip)) return "this server's own address";
  if (trustedList().some((t) => matches(ip, t))) return 'on this server\'s trusted list (/etc/behemoth-agent/trusted)';
  if ((await sshPeers()).includes(ip)) return 'connected over SSH right now';
  if (behemothHost) {
    const addrs = net.isIP(behemothHost) ? [behemothHost] : await dns.lookup(behemothHost, { all: true }).then((r) => r.map((x) => x.address)).catch(() => []);
    if (addrs.includes(ip)) return "Behemoth's own address";
  }
  return null;
}

// ---- backends -------------------------------------------------------------------
let backend = null;
async function detect() {
  if (backend) return backend;
  if ((await run('nft', ['--version'])).ok) backend = 'nft';
  else if ((await run('ufw', ['--version'])).ok) backend = 'ufw';
  else backend = 'none';
  return backend;
}

async function nftEnsure() {
  const r = await run('nft', ['list', 'table', 'inet', TABLE]);
  if (r.ok) return;
  const script = [
    `add table inet ${TABLE}`,
    `add set inet ${TABLE} block4 { type ipv4_addr; flags timeout; }`,
    `add set inet ${TABLE} block6 { type ipv6_addr; flags timeout; }`,
    `add chain inet ${TABLE} input { type filter hook input priority -10; policy accept; }`,
    `add rule inet ${TABLE} input ip saddr @block4 drop`,
    `add rule inet ${TABLE} input ip6 saddr @block6 drop`,
  ].join('\n');
  const tmp = `${PATHS.state}/nft-setup.nft`;
  fs.writeFileSync(tmp, script, { mode: 0o600 });
  const c = await run('nft', ['-f', tmp]);
  fs.rmSync(tmp, { force: true });
  if (!c.ok) throw fail(500, `nftables setup failed: ${c.stderr.trim().slice(0, 200)}`);
}

const blocks = () => readJson(PATHS.blocks, {});
const saveBlocks = (b) => writeJsonAtomic(PATHS.blocks, b);

async function block({ ip, minutes = 1440, reason = '' }, behemothHost, who) {
  ip = String(ip || '').trim();
  const why = await refuseReason(ip, behemothHost);
  if (why) throw fail(400, `Not blocking ${ip}: ${why}.`, 'REFUSED');
  const mins = Math.min(Math.max(Math.round(Number(minutes) || 1440), 1), 30 * 1440);
  const b = blocks();
  if (!b[ip] && Object.keys(b).length >= MAX_BLOCKS) throw fail(409, `This server already has ${MAX_BLOCKS} blocks.`);
  const kind = await detect();
  if (kind === 'nft') {
    await nftEnsure();
    const set = net.isIPv4(ip) ? 'block4' : 'block6';
    await run('nft', ['delete', 'element', 'inet', TABLE, set, `{ ${ip} }`]); // refresh the timeout
    const r = await run('nft', ['add', 'element', 'inet', TABLE, set, `{ ${ip} timeout ${mins}m }`]);
    if (!r.ok) throw fail(500, `nft: ${r.stderr.trim().slice(0, 200)}`);
  } else if (kind === 'ufw') {
    if (!b[ip]) {
      const r = await run('ufw', ['insert', '1', 'deny', 'from', ip, 'comment', 'behemoth-agent']);
      if (!r.ok) throw fail(500, `ufw: ${r.stderr.trim().slice(0, 200)}`);
    }
  } else throw fail(501, 'No firewall here (neither nftables nor UFW is installed).', 'NO_FIREWALL');
  b[ip] = { until: Date.now() + mins * 60_000, reason: String(reason).slice(0, 200), by: who, at: Date.now() };
  saveBlocks(b);
  log(`${who}: blocked ${ip} for ${mins} min (${kind})${reason ? ` — ${reason}` : ''}`);
  return { ip, until: new Date(b[ip].until), backend: kind };
}

async function unblock({ ip }, who) {
  ip = String(ip || '').trim();
  if (!net.isIP(ip)) throw fail(400, 'Not an IP address.');
  const kind = await detect();
  if (kind === 'nft') await run('nft', ['delete', 'element', 'inet', TABLE, net.isIPv4(ip) ? 'block4' : 'block6', `{ ${ip} }`]);
  if (kind === 'ufw') await run('ufw', ['delete', 'deny', 'from', ip]);
  const b = blocks();
  delete b[ip];
  saveBlocks(b);
  log(`${who}: unblocked ${ip}`);
  return { ip, backend: kind };
}

/** Every minute: end expired blocks (UFW has no timeouts; nft ones end by themselves). */
async function sweep() {
  const b = blocks();
  const now = Date.now();
  const expired = Object.keys(b).filter((ip) => b[ip].until <= now);
  if (!expired.length) return;
  const kind = await detect();
  for (const ip of expired) {
    if (kind === 'ufw') await run('ufw', ['delete', 'deny', 'from', ip]);
    delete b[ip];
  }
  saveBlocks(b);
}

const listBlocks = async () => ({ backend: await detect(), blocks: Object.entries(blocks()).map(([ip, v]) => ({ ip, ...v, until: new Date(v.until), at: new Date(v.at) })) });

module.exports = { block, unblock, sweep, list: listBlocks, detect, isPrivate };
