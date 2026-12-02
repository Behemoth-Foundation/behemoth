/**
 * =============================================================================
 * soc/cloudflare.js — Push SOC blocks into a Cloudflare IP List (WAF)
 * =============================================================================
 * For sites behind Cloudflare: the server's own firewall only ever sees
 * Cloudflare's addresses, so attackers are stopped at Cloudflare instead.
 * Behemoth keeps a Cloudflare account-level IP list in step with the SOC's
 * blocks; ONE custom WAF rule (made once by you in the dashboard) does the
 * blocking:  (ip.src in $behemoth_blocklist)  → Block.
 *
 * Cloudflare API v4 (verified Nov 2026):
 *   GET    /accounts/{acc}/rules/lists                      the lists
 *   POST   /accounts/{acc}/rules/lists  {name, kind:'ip'}   make one
 *   GET    /accounts/{acc}/rules/lists/{list}                one list
 *   GET    /accounts/{acc}/rules/lists/{list}/items?search=  find an item
 *   POST   /accounts/{acc}/rules/lists/{list}/items  [{ip, comment}]
 *   DELETE /accounts/{acc}/rules/lists/{list}/items  {items:[{id}]}
 *   GET    /accounts/{acc}/rules/lists/bulk_operations/{op}  pending|running|completed|failed
 * Adding / removing items is asynchronous and an account may have only ONE
 * pending bulk operation — so every change here goes through a queue per
 * account and waits for its operation to finish.
 * The API token needs "Account Filter Lists: Edit" (nothing else).
 * Single IPv6 addresses are sent as their /64 (Cloudflare's IPv6 list items
 * are /64 or wider).
 * =============================================================================
 */

const net = require('node:net');

// Overridable only for tests (a local mock of the API).
const BASE = process.env.BEHEMOTH_CLOUDFLARE_API || 'https://api.cloudflare.com/client/v4';
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const ACC_RE = /^[0-9a-f]{32}$/;
const LIST_NAME_RE = /^[a-z0-9_]{1,50}$/;

async function call(token, method, path, body) {
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'Behemoth-SOC/1.0' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw httpError(502, `Can't reach Cloudflare: ${err.cause?.code || err.message}`);
  }
  let j = {};
  try {
    j = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok || j.success === false) {
    const msg = (j.errors || []).map((e) => e.message).join('; ') || `HTTP ${res.status}`;
    throw httpError(res.status === 401 || res.status === 403 ? 400 : 502, `Cloudflare: ${msg}${res.status === 403 ? ' (the token needs "Account Filter Lists: Edit")' : ''}`);
  }
  return j;
}

/** "203.0.113.9" → itself; a single IPv6 → its /64; ranges as they are. */
function cfIp(ip) {
  const [addr, pre] = String(ip).split('/');
  if (net.isIPv6(addr) && (pre === undefined || Number(pre) > 64)) {
    const full = expand6(addr);
    return `${full.split(':').slice(0, 4).join(':')}::/64`;
  }
  return String(ip);
}
function expand6(a) {
  const [h, t = ''] = a.split('::');
  const head = h ? h.split(':') : [];
  const tail = t ? t.split(':') : [];
  const mid = Array(8 - head.length - tail.length).fill('0');
  return [...head, ...(a.includes('::') ? mid : []), ...tail].map((x) => x || '0').join(':');
}

// ---- checks used by the site's firewall settings ---------------------------------
/** The list (must exist and be an IP list) → { id, name, items }. */
async function checkList({ accountId, listId, token }) {
  if (!ACC_RE.test(String(accountId))) throw httpError(400, 'Cloudflare account ID: the 32-character ID from the dashboard (Account home → ⋯ → Copy account ID).');
  const j = await call(token, 'GET', `/accounts/${accountId}/rules/lists/${encodeURIComponent(listId)}`);
  if (j.result?.kind !== 'ip') throw httpError(400, `Cloudflare list "${j.result?.name}" is not an IP list.`);
  return { id: j.result.id, name: j.result.name, items: j.result.num_items ?? null };
}

/** Find the list by name, or make it. → { id, name } */
async function ensureList({ accountId, token, name = 'behemoth_blocklist' }) {
  if (!ACC_RE.test(String(accountId))) throw httpError(400, 'Cloudflare account ID: the 32-character ID from the dashboard.');
  if (!LIST_NAME_RE.test(name)) throw httpError(400, 'List name: lowercase letters, digits and _ only.');
  const all = await call(token, 'GET', `/accounts/${accountId}/rules/lists`);
  const found = (all.result || []).find((l) => l.name === name);
  if (found) {
    if (found.kind !== 'ip') throw httpError(400, `A list called ${name} exists but isn't an IP list.`);
    return { id: found.id, name: found.name };
  }
  const j = await call(token, 'POST', `/accounts/${accountId}/rules/lists`, { name, kind: 'ip', description: 'Addresses blocked by Behemoth SOC (kept in step automatically)' });
  return { id: j.result.id, name: j.result.name };
}

// ---- changes (one at a time per account) --------------------------------------------
const queues = new Map(); // accountId → promise chain

function queued(accountId, fn) {
  const prev = queues.get(accountId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(accountId, next);
  return next;
}

async function waitOperation(cfg, op) {
  for (let i = 0; i < 30; i += 1) {
    const j = await call(cfg.token, 'GET', `/accounts/${cfg.accountId}/rules/lists/bulk_operations/${op}`);
    const st = j.result?.status;
    if (st === 'completed') return;
    if (st === 'failed') throw httpError(502, `Cloudflare: ${j.result.error || 'the change failed'}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw httpError(504, 'Cloudflare took too long to apply the change.');
}

async function findItem(cfg, ip) {
  const want = cfIp(ip);
  const j = await call(cfg.token, 'GET', `/accounts/${cfg.accountId}/rules/lists/${cfg.listId}/items?search=${encodeURIComponent(want.split('/')[0])}`);
  return (j.result || []).find((x) => x.ip === want) || null;
}

/** Add an address (no-op if it's there). → { ok, already? } */
function add(cfg, ip, comment = '') {
  return queued(cfg.accountId, async () => {
    if (await findItem(cfg, ip)) return { ok: true, already: true };
    const j = await call(cfg.token, 'POST', `/accounts/${cfg.accountId}/rules/lists/${cfg.listId}/items`, [{ ip: cfIp(ip), comment: String(comment).slice(0, 200) }]);
    if (j.result?.operation_id) await waitOperation(cfg, j.result.operation_id);
    return { ok: true };
  });
}

/** Remove an address (no-op if it isn't there). */
function remove(cfg, ip) {
  return queued(cfg.accountId, async () => {
    const item = await findItem(cfg, ip);
    if (!item) return { ok: true, absent: true };
    const j = await call(cfg.token, 'DELETE', `/accounts/${cfg.accountId}/rules/lists/${cfg.listId}/items`, { items: [{ id: item.id }] });
    if (j.result?.operation_id) await waitOperation(cfg, j.result.operation_id);
    return { ok: true };
  });
}

module.exports = { checkList, ensureList, add, remove, cfIp };
