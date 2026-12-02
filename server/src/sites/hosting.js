/**
 * =============================================================================
 * sites/hosting.js — "Serve it": a site's web server, set up from its fields
 * =============================================================================
 * A site's hosting fields live in site.hosting (saved with the wizard):
 *   { type: static | proxy | php, webRoot, spa, port, host (Docker only),
 *     www, https: none | letsencrypt | cloudflare, email, agree, maxBodyMB,
 *     app: { command, user } (proxy: run the app as a systemd unit),
 *     status: { state: running | ok | failed | removed, op, at, by, url,
 *               certificate: { mode, expires }, unit, error, where } }
 *
 * WHERE it's applied (mode):
 *   helper     this server: the ROOT ops helper runs ops-helper/hosting.js
 *              in a unit (after checking the fields + the person's SERVER
 *              code); the run is an opsRuns record (kind 'hosting')
 *   agent      another server: its GO agent renders the same templates and
 *              applies them (its own code — agent-go/hosting.go)
 *   container  Behemoth in Docker: a Caddy site block in the shared
 *              caddy-sites volume, loaded through Caddy's admin socket
 *              (Caddy checks it and keeps the old config if it's wrong)
 *   none       development without the helper: preview only
 *
 * preview()  shows EXACTLY the file that will be written, before anyone
 *            types a code — nothing is hidden behind the button.
 * After a good apply: the site's nginx access log is added to its logs
 * (the SOC + the Logs app), and an app unit becomes its process.
 *
 * TARGETS: a site (kind 'site'), or a public STATUS PAGE (kind 'status',
 * Phase 17): served the same way as a static site whose folder is the
 * page's own (status/ writes it) — same checks, same code gate, same
 * rollback; its slug is "status-<page>" so its files never clash with a site's.
 * =============================================================================
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { ObjectId } = require('mongodb');
const config = require('../config/env');
const db = require('../config/db');
const log = require('../utils/logger')('hosting');
const H = require('../../../ops-helper/hosting');

const col = () => db.getClient().db().collection('sites');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const ops = () => require('../services/ops');

// Docker (compose.yaml): the shared volumes + Caddy's admin socket.
const CADDY_SITES = process.env.BEHEMOTH_CADDY_SITES || '/caddy/sites';
const CADDY_MAIN = process.env.BEHEMOTH_CADDY_MAIN || '/caddy/Caddyfile';
const CADDY_SOCKET = process.env.BEHEMOTH_CADDY_ADMIN || '/run/caddy-admin/admin.sock';
const WWW_DIR = process.env.BEHEMOTH_WWW_DIR || '/srv/www';
const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

/** The fields the browser may set (saved on the site). Status is kept. */
function normalise(b, existing) {
  if (!b || !b.type || b.type === 'none') return existing?.status ? { type: 'none', status: existing.status } : null;
  const h = {
    type: ['static', 'proxy', 'php'].includes(b.type) ? b.type : 'static',
    webRoot: String(b.webRoot || '').trim().slice(0, 120),
    spa: b.spa === true,
    port: b.port != null && b.port !== '' ? Math.round(Number(b.port)) || null : null,
    host: String(b.host || '').trim().toLowerCase().slice(0, 253),
    www: b.www === true,
    https: ['none', 'letsencrypt', 'cloudflare'].includes(b.https) ? b.https : 'letsencrypt',
    email: String(b.email || '').trim().slice(0, 254),
    agree: b.agree === true,
    maxBodyMB: Math.min(Math.max(Math.round(Number(b.maxBodyMB) || 50), 1), 1024),
    app: b.app && String(b.app.command || '').trim() ? { command: String(b.app.command).trim().slice(0, 2000), user: String(b.app.user || '').trim().slice(0, 32) } : null,
    status: existing?.status || null,
  };
  return h;
}

/** Site → the runner's input (hosting.clean() checks it). */
function rawSpec(site) {
  const h = site.hosting || {};
  return {
    slug: site.slug,
    name: site.name,
    domain: site.domain,
    root: site.root,
    type: h.type,
    webRoot: h.webRoot,
    spa: h.spa,
    port: h.port,
    www: h.www,
    https: h.https,
    email: h.email,
    agree: h.agree,
    maxBodyMB: h.maxBodyMB,
    app: h.app ? { command: h.app.command, user: h.app.user, envFile: site.envFile || '' } : null,
  };
}

/** Check a site's hosting fields (the wizard's save) → null or throws 400. */
function validate(site) {
  if (!site.hosting || site.hosting.type === 'none') return null;
  if (mode(site) === 'container') return caddySpec(site);
  return H.clean(rawSpec(site));
}

function mode(site) {
  if (site.location === 'agent') return 'agent';
  if (config.container) return 'container';
  return ops().helperUp() ? 'helper' : 'none';
}

// -----------------------------------------------------------------------------
// Docker: Caddy site blocks
// -----------------------------------------------------------------------------
/** Caddy's version of the checks: proxy to a container / the host, static under /srv/www. */
function caddySpec(site) {
  const h = site.hosting || {};
  if (h.type === 'php') throw httpError(400, 'PHP sites need a server with nginx + PHP-FPM — in Docker, run PHP in its own container and pick "an app on a port".');
  const base = H.clean({ ...rawSpec(site), type: h.type === 'proxy' ? 'proxy' : 'static', root: h.type === 'proxy' ? '/srv/www' : site.root, app: null, https: h.https === 'cloudflare' ? 'cloudflare' : h.https === 'none' ? 'none' : 'letsencrypt', agree: h.https === 'letsencrypt' ? h.agree : true, email: h.email || 'x@example.com' });
  if (h.https === 'letsencrypt' && h.agree !== true) throw httpError(400, "Let's Encrypt: agree to its Subscriber Agreement first.");
  if (base.type === 'static' && !(base.docroot === WWW_DIR || base.docroot.startsWith(`${WWW_DIR}/`))) throw httpError(400, `In Docker, a static site's folder must be inside ${WWW_DIR} (the www volume Caddy can read).`);
  if (base.type === 'proxy') {
    base.host = h.host || 'host.docker.internal';
    if (!HOST_RE.test(base.host)) throw httpError(400, 'App host: a container name or host.docker.internal.');
  }
  base.email = h.https === 'letsencrypt' ? String(h.email || '') : '';
  return base;
}

/** The Caddy site block (Caddy gets / renews Let's Encrypt certificates by itself). */
function renderCaddy(spec) {
  const names = [spec.domain, ...(spec.www ? [`www.${spec.domain}`] : [])].map((d) => (spec.https === 'none' ? `http://${d}` : d)).join(', ');
  const lines = [`# Behemoth site "${spec.name}" (${spec.slug}) — GENERATED by Behemoth from the site's fields. Do not edit.`, `${names} {`, '\tencode gzip'];
  if (spec.https === 'cloudflare') lines.push(`\ttls /etc/caddy/sites/certs/${spec.slug}.crt /etc/caddy/sites/certs/${spec.slug}.key`);
  else if (spec.https === 'letsencrypt' && spec.email) lines.push(`\ttls ${spec.email}`);
  lines.push('\t@hidden {', '\t\tpath */.*', '\t\tnot path /.well-known/*', '\t}', '\trespond @hidden 404');
  if (spec.type === 'static') {
    lines.push(`\troot * ${spec.docroot}`);
    if (spec.spa) lines.push('\ttry_files {path} /index.html');
    lines.push('\tfile_server');
  } else {
    lines.push(`\trequest_body {`, `\t\tmax_size ${spec.maxBodyMB}MB`, '\t}', `\treverse_proxy ${spec.host}:${spec.port}`);
  }
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

/** POST the main Caddyfile (it imports every site block) to Caddy's admin socket. */
function caddyLoad() {
  const text = fs.readFileSync(CADDY_MAIN, 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: CADDY_SOCKET, method: 'POST', path: '/load', headers: { 'Content-Type': 'text/caddyfile', 'Content-Length': Buffer.byteLength(text) }, timeout: 60_000 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => (res.statusCode < 300 ? resolve() : reject(new Error(`Caddy refused it: ${body.slice(0, 400)}`))));
    });
    req.on('timeout', () => req.destroy(new Error('Caddy took too long to answer.')));
    req.on('error', (err) => reject(new Error(`Can't reach Caddy's admin socket (${CADDY_SOCKET}): ${err.code || err.message} — is this the compose.yaml stack?`)));
    req.end(text);
  });
}

async function caddyApply(site, cert) {
  const spec = caddySpec(site);
  const file = path.join(CADDY_SITES, `behemoth-site-${spec.slug}.caddy`);
  const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (spec.https === 'cloudflare') {
    const certs = path.join(CADDY_SITES, 'certs');
    fs.mkdirSync(certs, { recursive: true, mode: 0o700 });
    if (cert?.crt && cert?.key) {
      checkCert(cert);
      fs.writeFileSync(path.join(certs, `${spec.slug}.crt`), `${String(cert.crt).trim()}\n`, { mode: 0o600 });
      fs.writeFileSync(path.join(certs, `${spec.slug}.key`), `${String(cert.key).trim()}\n`, { mode: 0o600 });
    } else if (!fs.existsSync(path.join(certs, `${spec.slug}.crt`))) throw httpError(400, 'Paste the Cloudflare origin certificate + key.');
  }
  fs.writeFileSync(file, renderCaddy(spec), { mode: 0o644 });
  try {
    await caddyLoad();
  } catch (err) {
    if (prev != null) fs.writeFileSync(file, prev);
    else fs.rmSync(file, { force: true });
    await caddyLoad().catch(() => {});
    throw httpError(400, `${err.message} (the previous config is back)`);
  }
  return { url: `${spec.https === 'none' ? 'http' : 'https'}://${spec.domain}/`, certificate: spec.https === 'none' ? null : { mode: spec.https === 'cloudflare' ? 'cloudflare' : 'letsencrypt (Caddy)' } };
}

async function caddyRemove(site) {
  fs.rmSync(path.join(CADDY_SITES, `behemoth-site-${site.slug}.caddy`), { force: true });
  await caddyLoad();
}

/** A pasted origin certificate must parse and its key belong to it. */
function checkCert(cert) {
  const crypto = require('node:crypto');
  try {
    const x = new crypto.X509Certificate(String(cert.crt));
    if (!x.checkPrivateKey(crypto.createPrivateKey(String(cert.key)))) throw new Error('mismatch');
  } catch {
    throw httpError(400, "Origin certificate: that isn't a certificate + its own private key (PEM).");
  }
}

// -----------------------------------------------------------------------------
// The API
// -----------------------------------------------------------------------------
/** A status page as a hosting target (a static site in its own folder). */
async function statusTarget(id) {
  if (!ObjectId.isValid(String(id))) throw httpError(404, 'No such status page.');
  const p = await db.getClient().db().collection('statusPages').findOne({ _id: new ObjectId(String(id)) });
  if (!p) throw httpError(404, 'No such status page.');
  if (!p.domain) throw httpError(400, 'Give the status page its domain first (Edit → Custom domain).');
  return asStatusTarget(p);
}
function asStatusTarget(p) {
  return {
    _id: p._id,
    _col: 'statusPages',
    slug: `status-${p.slug}`,
    name: p.title,
    domain: p.domain,
    root: path.join(require('../status').statusDir(), p.slug),
    location: 'local',
    envFile: '',
    hosting: { type: 'static', https: p.https || 'letsencrypt', email: p.email, agree: p.agree, www: false, maxBodyMB: 1, status: p.hosting?.status || null },
  };
}
const loadTarget = (id, kind) => (kind === 'status' ? statusTarget(id) : siteOf(id));

async function siteOf(id) {
  if (!ObjectId.isValid(String(id))) throw httpError(404, 'No such site.');
  const s = await col().findOne({ _id: new ObjectId(String(id)) });
  if (!s) throw httpError(404, 'No such site.');
  if (!s.hosting || s.hosting.type === 'none') throw httpError(400, 'This site has no hosting set up — Edit → Serve it.');
  return s;
}

/** EXACTLY what will be written (before any code is typed). */
async function preview(id, kind = 'site') {
  const s = await loadTarget(id, kind);
  const m = mode(s);
  if (m === 'container') return { mode: m, file: `${CADDY_SITES}/behemoth-site-${s.slug}.caddy`, conf: renderCaddy(caddySpec(s)) };
  const spec = H.clean(rawSpec(s));
  return {
    mode: m,
    file: `/etc/nginx/sites-available/${H.confName(s.slug)}`,
    conf: H.render(spec, { phpSocket: spec.type === 'php' ? '/run/php/php-fpm.sock (the installed version)' : undefined }),
    unit: spec.app ? { file: `/etc/systemd/system/${H.unitName(s.slug)}`, text: H.renderUnit(spec) } : null,
  };
}

const setStatus = (s, status) =>
  db
    .getClient()
    .db()
    .collection(s._col || 'sites')
    .updateOne({ _id: s._id }, { $set: { 'hosting.status': { ...status, at: new Date() } } });

/** After a good apply: its access log → the site's logs; its app unit → its process. */
async function adopt(s, result) {
  if (s._col) return; // a status page has no logs / process of its own
  const set = {};
  const logs = s.logs || [];
  if (result?.accessLog && !logs.some((l) => l.path === result.accessLog)) set.logs = [...logs, { path: result.accessLog, format: 'nginx', label: 'nginx (Behemoth hosting)' }].slice(0, 20);
  if (result?.unit && (!s.process || s.process.kind === 'none')) set.process = { kind: 'systemd', name: result.unit.replace(/\.service$/, '') };
  if (Object.keys(set).length) await col().updateOne({ _id: s._id }, { $set: set });
}

async function apply(id, { code, cert } = {}, by, kind = 'site') {
  const s = await loadTarget(id, kind);
  const m = mode(s);
  if (s.hosting.status?.state === 'running' && Date.now() - new Date(s.hosting.status.at).getTime() < 30 * 60_000) throw httpError(409, 'A hosting change for this site is already running.', 'BUSY');
  const base = { op: 'apply', by, where: m };
  if (m === 'none') throw httpError(400, 'Setting up the web server needs a real server (the root ops helper), an agent, or the Docker stack — the preview shows what it would write.');
  if (m === 'container') {
    const r = await caddyApply(s, cert).catch(async (err) => {
      await setStatus(s, { ...base, state: 'failed', error: err.message });
      throw err;
    });
    await setStatus(s, { ...base, state: 'ok', ...r });
    return { state: 'ok', ...r, auditNote: `hosting ${s.slug} (Caddy)` };
  }
  if (m === 'agent') {
    const spec = H.clean(rawSpec(s)); // checked here for a quick answer…
    await setStatus(s, { ...base, state: 'running' });
    // …but the agent gets the RAW fields and checks them again itself.
    require('../agents')
      .send(s.agentId, 'hosting.apply', { spec: rawSpec(s), code, cert: spec.https === 'cloudflare' ? cert || null : null }, { by, timeoutMs: 20 * 60_000 })
      .then(async (r) => {
        await setStatus(s, { ...base, state: 'ok', url: r.url, certificate: r.certificate || null, unit: r.unit || null });
        await adopt(await col().findOne({ _id: s._id }), r);
      })
      .catch((err) => setStatus(s, { ...base, state: 'failed', error: err.message }));
    return { state: 'running', auditNote: `hosting ${s.slug} (agent)` };
  }
  // helper
  const spec = H.clean(rawSpec(s));
  const r = await ops().helper('POST', '/hosting/apply', { json: { code, spec, cert: spec.https === 'cloudflare' ? cert || undefined : undefined }, user: by });
  const rec = await ops().record('hosting', r.unit, by, { job: `Hosting: ${s.name}`, siteId: String(s._id), targetCol: s._col || 'sites', op: 'apply' });
  await setStatus(s, { ...base, state: 'running', runId: String(rec._id) });
  return { state: 'running', runId: String(rec._id), auditNote: `hosting ${s.slug} (${spec.type}, ${spec.https})` };
}

async function remove(id, { code } = {}, by, kind = 'site') {
  const s = await loadTarget(id, kind);
  const m = mode(s);
  const base = { op: 'remove', by, where: m };
  if (m === 'none') throw httpError(400, 'Removing the web server config needs a real server (the root ops helper), an agent, or the Docker stack.');
  if (m === 'container') {
    await caddyRemove(s);
    await setStatus(s, { ...base, state: 'removed' });
    return { state: 'removed', auditNote: `hosting removed ${s.slug}` };
  }
  if (m === 'agent') {
    await require('../agents').send(s.agentId, 'hosting.remove', { slug: s.slug, code }, { by, timeoutMs: 5 * 60_000 });
    await setStatus(s, { ...base, state: 'removed' });
    return { state: 'removed', auditNote: `hosting removed ${s.slug} (agent)` };
  }
  const r = await ops().helper('POST', '/hosting/remove', { json: { code, slug: s.slug }, user: by });
  const rec = await ops().record('hosting', r.unit, by, { job: `Hosting removed: ${s.name}`, siteId: String(s._id), targetCol: s._col || 'sites', op: 'remove' });
  await setStatus(s, { ...base, state: 'running', runId: String(rec._id) });
  return { state: 'running', runId: String(rec._id), auditNote: `hosting removed ${s.slug}` };
}

/** The runner's JSON lines in a run's journal → its events. */
function eventsOf(lines) {
  const out = [];
  for (const raw of lines || []) {
    const l = typeof raw === 'string' ? raw : raw?.text || '';
    const at = l.indexOf('{"t":');
    if (at < 0) continue;
    try {
      out.push(JSON.parse(l.slice(at)));
    } catch {
      /* not one of ours */
    }
  }
  return out;
}

/** A hosting run's log for the site's Hosting panel. */
async function run(runId) {
  const r = await ops().getRun(runId);
  if (r.kind !== 'hosting') throw httpError(404, 'Not a hosting run.');
  const ev = eventsOf(r.lines);
  return { id: String(r._id), status: r.status, op: r.op, log: ev.filter((e) => e.t === 'log' || e.t === 'step').map((e) => (e.t === 'step' ? `— ${e.step}` : e.msg)), error: ev.find((e) => e.t === 'error')?.msg || null, result: ev.find((e) => e.t === 'result') || null };
}

// When a helper run ends: the site's status (+ adopt the log / unit).
let subscribed = false;
function start() {
  if (subscribed) return;
  subscribed = true;
  require('../soc/bus').subscribe(async ({ type, ctx }) => {
    if (type !== 'ops.run.done' || ctx.kind !== 'hosting') return;
    try {
      const r = await ops().getRun(ctx.runId);
      const doc = await db
        .getClient()
        .db()
        .collection(r.targetCol || 'sites')
        .findOne({ _id: new ObjectId(String(r.siteId)) });
      if (!doc) return;
      const s = r.targetCol === 'statusPages' ? asStatusTarget(doc) : doc;
      const ev = eventsOf(r.lines);
      const result = ev.find((e) => e.t === 'result');
      const error = ev.find((e) => e.t === 'error')?.msg || (ctx.status === 'success' ? null : 'The hosting run failed — see its log.');
      const base = { op: r.op, by: r.by, where: 'helper', runId: ctx.runId };
      if (ctx.status === 'success' && result) {
        await setStatus(s, { ...base, state: r.op === 'remove' ? 'removed' : 'ok', url: result.url || null, certificate: result.certificate || null, unit: result.unit || null });
        if (r.op !== 'remove') await adopt(s, result);
      } else await setStatus(s, { ...base, state: 'failed', error });
    } catch (err) {
      log.warn(`finishing a hosting run: ${err.message}`);
    }
  });
}

module.exports = { normalise, validate, preview, apply, remove, run, start, mode, renderCaddy, caddySpec, rawSpec };
