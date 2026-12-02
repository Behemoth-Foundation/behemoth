/**
 * =============================================================================
 * status/tunnel.js — The status pages' Cloudflare tunnel (Phase 17)
 * =============================================================================
 * One click from "a status page on this server" to "a status page on the
 * internet" — even behind NAT, with no open port:
 *   quick   a random https://<words>.trycloudflare.com address (to try it)
 *   named   your own Cloudflare tunnel: paste its token, and in Cloudflare
 *           point the tunnel's public hostname at http://localhost:8099
 * Either way the tunnel reaches ONLY the fixed local listener
 * (127.0.0.1:8099, ops-helper/tunnel.js) that serves the status pages'
 * static files — never Behemoth. Pages are at <address>/<page>/.
 *
 * WHERE:
 *   helper     this server: the root ops helper installs the pinned
 *              cloudflared (SHA-256 checked), writes the listener and runs
 *              behemoth-tunnel.service — with the SERVER code
 *   container  Docker: cloudflared is a compose service (profile "tunnel",
 *              pinned image) — Behemoth can't start containers, so it shows
 *              the exact commands instead
 *   none       development: not available
 * The named tunnel's token is SEALED here (secretBox) so a restart doesn't
 * need it pasted again; the helper keeps its working copy root-only.
 * =============================================================================
 */

const config = require('../config/env');
const db = require('../config/db');
const secretBox = require('../utils/secretBox');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const settings = () => db.getClient().db().collection('statusTunnel');
const ops = () => require('../services/ops');
const HOST_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function mode() {
  if (config.container) return 'container';
  return ops().helperUp() ? 'helper' : 'none';
}

const DOCKER_HELP = {
  quick: 'docker compose --profile quick-tunnel up -d   (the address: docker compose logs quick-tunnel | grep trycloudflare)',
  named: 'Put TUNNEL_TOKEN=<your token> in .env, then: docker compose --profile tunnel up -d   (in Cloudflare, point the hostname at http://caddy:8099)',
};

/** Where things stand (the helper's view + what Behemoth remembers). */
async function state() {
  const m = mode();
  const s = (await settings().findOne({ _id: 'tunnel' })) || {};
  const base = { mode: m, hostname: s.hostname || '', tokenSaved: Boolean(s.token), lastMode: s.lastMode || null };
  if (m === 'container') return { ...base, docker: DOCKER_HELP };
  if (m === 'none') return { ...base, note: 'The tunnel needs a real server (the root ops helper) or the Docker stack.' };
  try {
    const t = await ops().helper('GET', '/tunnel');
    const publicUrl = t.mode === 'quick' ? t.url : t.mode === 'named' && s.hostname ? `https://${s.hostname}` : null;
    return { ...base, ...t, publicUrl };
  } catch (err) {
    return { ...base, error: err.message };
  }
}

async function start({ code, mode: want, token, hostname } = {}, by) {
  if (mode() !== 'helper') throw httpError(400, mode() === 'container' ? `In Docker: ${DOCKER_HELP[want === 'named' ? 'named' : 'quick']}` : 'The tunnel needs a real server (the root ops helper).');
  const m = want === 'named' ? 'named' : 'quick';
  const s = (await settings().findOne({ _id: 'tunnel' })) || {};
  let tok = null;
  if (m === 'named') {
    tok = String(token || '').trim() || (s.token ? secretBox.open(s.token) : '');
    if (!tok) throw httpError(400, 'Paste the tunnel token from Cloudflare.');
  }
  const host = String(hostname ?? s.hostname ?? '')
    .trim()
    .toLowerCase();
  if (host && !HOST_RE.test(host)) throw httpError(400, 'Public hostname: like status.example.com (the one you set in Cloudflare).');
  const r = await ops().helper('POST', '/tunnel/start', { json: { code, mode: m, token: tok || undefined }, user: by });
  await settings().updateOne({ _id: 'tunnel' }, { $set: { lastMode: m, hostname: host, ...(m === 'named' ? { token: secretBox.seal(tok) } : {}), startedBy: by, startedAt: new Date() } }, { upsert: true });
  return { ...r, auditNote: `status tunnel started (${m})` };
}

async function stop({ code, forget } = {}, by) {
  if (mode() !== 'helper') throw httpError(400, 'In Docker: docker compose --profile tunnel --profile quick-tunnel stop');
  const r = await ops().helper('POST', '/tunnel/stop', { json: { code }, user: by });
  await settings().updateOne({ _id: 'tunnel' }, { $set: { stoppedBy: by, stoppedAt: new Date() }, ...(forget ? { $unset: { token: '' } } : {}) }, { upsert: true });
  return { ...r, auditNote: `status tunnel stopped${forget ? ' (token forgotten)' : ''}` };
}

module.exports = { state, start, stop, mode, DOCKER_HELP };
