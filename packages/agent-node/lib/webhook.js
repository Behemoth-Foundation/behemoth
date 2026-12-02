/**
 * =============================================================================
 * @behemoth/agent-node — lib/webhook.js: Behemoth's maintenance notices
 * =============================================================================
 *   app.post('/hooks/behemoth', maintenanceWebhook({
 *     secret: process.env.BEHEMOTH_WEBHOOK_SECRET,   // whsec_… (Sites app)
 *     onEvent: (type, data) => {
 *       // type: maintenance.scheduled | started | ended | cancelled | test
 *       // data: { id, startsAt, endsAt, notice, … }
 *     },
 *   }));
 *   maintenance.active() / .current()   — what the last events said (in memory)
 *
 * Behemoth signs every notice the STANDARD WEBHOOKS way
 * (https://www.standardwebhooks.com): headers webhook-id, webhook-timestamp,
 * webhook-signature ("v1,<base64 HMAC-SHA256 of id.timestamp.body>", with
 * the secret's bytes after "whsec_"). Refused: a bad / missing signature, a
 * timestamp more than 5 minutes off, an id seen before (a replay).
 * Mount it BEFORE express.json() for its path (it reads the raw body itself)
 * — or use express.raw() for that route.
 * Behemoth's side: server/src/maintenance/webhooks.js (the Sites app →
 * Maintenance sets the address + secret; the Changes app sends the events).
 * Every event carries the window's whole state:
 *   data: { id, kind, title, startsAt, endsAt, affects, notice,
 *           status: scheduled | started | ended | cancelled, site: { id, name } }
 * A changed window arrives again as maintenance.scheduled (or .started).
 * Retries reuse the webhook-id, so a retry already handled is just answered 204.
 * =============================================================================
 */

const crypto = require('node:crypto');

const TOLERANCE_SEC = 5 * 60;

/** → true, or throws Error(reason). headers: lower-case names. body: Buffer | string (raw). */
function verifyWebhook({ secret, headers, body }) {
  const id = String(headers['webhook-id'] || '');
  const ts = String(headers['webhook-timestamp'] || '');
  const sigs = String(headers['webhook-signature'] || '');
  if (!id || !/^\d+$/.test(ts) || !sigs) throw new Error('missing webhook headers');
  if (Math.abs(Date.now() / 1000 - Number(ts)) > TOLERANCE_SEC) throw new Error('timestamp too far off');
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  if (key.length < 16) throw new Error('the secret looks wrong (whsec_…)');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.`).update(body).digest();
  const ok = sigs.split(' ').some((s) => {
    const [v, b64] = s.split(',');
    if (v !== 'v1' || !b64) return false;
    const got = Buffer.from(b64, 'base64');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
  if (!ok) throw new Error('bad signature');
  return true;
}

/** The raw body (Buffer) — from express.raw(), or read from the stream. */
function rawBody(req, limit = 256 * 1024) {
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  if (req.body !== undefined && req.readableEnded) return Promise.reject(new Error('the body was already parsed — mount this before express.json() (or use express.raw() for this route)'));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too big'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const state = { current: null }; // the maintenance window Behemoth last announced

function maintenanceWebhook({ secret, onEvent = () => {}, onError = (err) => console.error(`[behemoth webhook] ${err.message}`) } = {}) {
  if (!secret) throw new Error('maintenanceWebhook: the secret (whsec_…) is needed.');
  const seen = new Map(); // webhook-id → expiry (replays)
  return async function handler(req, res) {
    const send = (code, text) => {
      res.statusCode = code;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(text ? `${text}\n` : undefined);
    };
    try {
      const body = await rawBody(req);
      verifyWebhook({ secret, headers: req.headers, body });
      const id = String(req.headers['webhook-id']);
      const now = Date.now();
      for (const [k, exp] of seen) if (exp < now) seen.delete(k);
      if (seen.has(id)) return send(204); // already handled — say OK, do nothing
      seen.set(id, now + TOLERANCE_SEC * 2000);
      const msg = JSON.parse(body.toString('utf8'));
      const type = String(msg.type || '');
      if (type === 'maintenance.scheduled' || type === 'maintenance.started') state.current = { ...msg.data, status: type.split('.')[1] };
      if (type === 'maintenance.ended' || type === 'maintenance.cancelled') state.current = null;
      await onEvent(type, msg.data || {});
      return send(204);
    } catch (err) {
      onError(err);
      return send(400, 'Refused.');
    }
  };
}

const maintenance = {
  current: () => state.current,
  active: () => state.current?.status === 'started',
};

module.exports = { maintenanceWebhook, verifyWebhook, maintenance };
