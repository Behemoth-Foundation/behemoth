/**
 * =============================================================================
 * @behemoth/agent-node — lib/ip.js: the client's address, cleaned up
 * =============================================================================
 * Uses req.ip (Express — set `app.set('trust proxy', 1)` behind nginx /
 * Cloudflare so it's the real client, not the proxy), else the socket's
 * address. "::ffff:203.0.113.5" → "203.0.113.5".
 * =============================================================================
 */

function normaliseIp(ip) {
  const s = String(ip || '').trim();
  return s.toLowerCase().startsWith('::ffff:') && s.includes('.') ? s.slice(7) : s;
}

const clientIp = (req) => normaliseIp(req?.ip || req?.socket?.remoteAddress || '');

module.exports = { clientIp, normaliseIp };
