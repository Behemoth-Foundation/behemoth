/**
 * =============================================================================
 * sites/index.js — The Sites app: the websites / apps Behemoth looks after
 * =============================================================================
 * A SITE is everything Behemoth knows about one website or app on this
 * server (MongoDB "sites"):
 *
 *   { name, slug, description,
 *     location:  'local'      (on this server) | 'agent' (another server,
 *                             through the Behemoth agent — agentId says which;
 *                             paths are on THAT server, checked by the agent,
 *                             and the agent must APPROVE the site — with its
 *                             own code — before Behemoth may touch its files)
 *     domain:    'shop.example.com'       (optional — DNS is checked)
 *     healthUrl: 'https://…/health'       (optional — answers 2xx/3xx = up)
 *     root:      '/var/www/shop'          (its folder on this server)
 *     envFile, envExample                  (its .env + documented example)
 *     logs:      [{ path, format: nginx | json-ecs | syslog | plain, label }]
 *     process:   { kind: systemd | pm2 | docker | none, name }
 *     database:  { uri (SEALED — never sent to the browser) }
 *     deploy: [deploy configs — sites/deploys.js]
 *     maintenance: { url, secret (SEALED), verifiedAt, … } | null — its
 *                maintenance webhook (maintenance/webhooks.js)
 *     firewall: { mode, … } — how SOC blocks reach it (soc/firewalls.js)
 *     hosting:  { type: static | proxy | php, …fields, status } | null — its
 *               web server, set up by Behemoth from these fields
 *               (sites/hosting.js, Phase 16 — the wizard's "Serve it" step)
 *     createdBy/At, updatedBy/At }
 *
 * CAPABILITIES (capabilitiesOf) — what Behemoth can do for a site, worked out
 * from what's filled in. Other apps use them to decide what to show: e.g.
 * no envExample in Behemoth syntax → the Env Manager says "not supported"
 * for that site; no database → the Database app doesn't offer it.
 *
 * CHECKS (check) — the "Add site" wizard's live checks, one result per field:
 *   { field, ok: true | false | null (= couldn't check here), message }
 * Files are looked at through the Files app's service (the root helper in
 * production, so the whole disk), EXCEPT log files: the Logs app reads those
 * as Behemoth's own user, so that's what's checked.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const { ObjectId, MongoClient } = require('mongodb');
const db = require('../config/db');
const files = require('../services/files');
const services = require('../services/services');
const secretBox = require('../utils/secretBox');
const mongoUri = require('../utils/mongoUri');

const col = () => db.getClient().db().collection('sites');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

const LOG_FORMATS = ['nginx', 'json-ecs', 'syslog', 'plain'];
const PROCESS_KINDS = ['systemd', 'pm2', 'docker', 'none'];
const MAX_LOGS = 20;
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// A process name: systemd unit / PM2 app / container name.
const PROCESS_NAME_RE = /^[a-zA-Z0-9@._-]{1,100}$/;
// Folders a site may never claim as its root (the whole disk or a system area).
const BAD_ROOTS = new Set(['/', '/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var', '/opt', '/home', '/tmp']);
// The first line that marks a .env.example as written in Behemoth's env
// syntax (the Env Manager's job from the next phase on).
const ENV_SYNTAX_RE = /^#\s*@behemoth-env\s+1\b/;

let indexed = false;
async function ensureIndexes() {
  if (indexed) return;
  await col().createIndex({ slug: 1 }, { unique: true });
  indexed = true;
}

// -----------------------------------------------------------------------------
// Validation (every field the browser can send)
// -----------------------------------------------------------------------------

/** "My Shop!" → "my-shop" */
const slugify = (name) =>
  String(name)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'site';

/** An absolute, normalised path ("" = not set). Throws on anything odd. */
function cleanPath(value, label) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (!s.startsWith('/') || s.includes('\0')) throw httpError(400, `${label}: an absolute path, starting with /.`);
  const n = path.posix.normalize(s);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

function cleanUrl(value, label) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    throw httpError(400, `${label}: a full address like https://example.com/health.`);
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw httpError(400, `${label}: http:// or https:// only.`);
  return u.href;
}

/**
 * Turn what the browser sent into a clean site document (without ids /
 * timestamps). `existing` = the stored site when editing (keeps the sealed
 * database URI unless a new one — or an explicit removal — is sent).
 */
function normalise(body, existing = null) {
  const b = body || {};
  const name = String(b.name ?? '').trim().slice(0, 60);
  if (!name) throw httpError(400, 'Give the site a name.');
  const location = b.location === 'agent' ? 'agent' : 'local';
  const agentId = location === 'agent' ? String(b.agentId || '') : null;
  if (location === 'agent' && !ObjectId.isValid(agentId)) throw httpError(400, 'Pick the server (its Behemoth agent) this site is on.');

  const domain = String(b.domain ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (domain && !DOMAIN_RE.test(domain)) throw httpError(400, 'Domain: like shop.example.com (no https://, no path).');

  const root = cleanPath(b.root, 'Folder');
  if (!root) throw httpError(400, "The site's folder on its server is needed.");
  if (BAD_ROOTS.has(root)) throw httpError(400, `${root} is a system folder — pick the site's own folder (e.g. /var/www/${slugify(name)}).`);

  const envFile = cleanPath(b.envFile, '.env file');
  const envExample = cleanPath(b.envExample, '.env.example');

  const logs = (Array.isArray(b.logs) ? b.logs : []).filter((l) => String(l?.path ?? '').trim());
  if (logs.length > MAX_LOGS) throw httpError(400, `At most ${MAX_LOGS} logs per site.`);
  const cleanLogs = logs.map((l, i) => {
    const format = LOG_FORMATS.includes(l.format) ? l.format : 'plain';
    return { path: cleanPath(l.path, `Log ${i + 1}`), format, label: String(l.label ?? '').trim().slice(0, 40) || path.basename(String(l.path)) };
  });
  if (new Set(cleanLogs.map((l) => l.path)).size !== cleanLogs.length) throw httpError(400, 'The same log is listed twice.');

  const kind = PROCESS_KINDS.includes(b.process?.kind) ? b.process.kind : 'none';
  const pname = String(b.process?.name ?? '').trim();
  if (kind !== 'none' && !PROCESS_NAME_RE.test(pname)) throw httpError(400, 'Process name: letters, digits and @ . _ - only (the systemd unit, PM2 app or container name).');

  // Database: { uri } = set / replace, { remove: true } = drop, else keep.
  let database = existing?.database || null;
  if (b.database?.remove) database = null;
  else if (String(b.database?.uri ?? '').trim()) {
    const uri = String(b.database.uri).trim();
    if (!mongoUri.looksValid(uri)) throw httpError(400, 'Database: a MongoDB connection string (mongodb://… or mongodb+srv://…).');
    if (mongoUri.insecureRemote(uri) && !b.database.allowInsecure) {
      throw httpError(400, 'Database: a REMOTE MongoDB without TLS — use mongodb+srv://… or tls=true (or tick "private link" for e.g. a VPN).');
    }
    database = { uri: secretBox.seal(uri), shown: mongoUri.redact(uri).replace(/\/\/[^@/]*@/, '//'), allowInsecure: Boolean(b.database.allowInsecure) };
  }

  return {
    name,
    description: String(b.description ?? '').trim().slice(0, 200),
    location,
    agentId,
    domain,
    healthUrl: cleanUrl(b.healthUrl, 'Health check'),
    root,
    envFile,
    envExample,
    logs: cleanLogs,
    process: { kind, name: kind === 'none' ? '' : pname },
    database,
    // "Serve it" (sites/hosting.js) — fields only; the status is kept.
    hosting: require('./hosting').normalise(b.hosting, existing?.hosting),
    // Set through their own dialogs (routes) — kept as they are on edits.
    deploy: existing?.deploy || [],
    maintenance: existing?.maintenance || null,
    firewall: existing?.firewall || { mode: 'none' },
  };
}

// -----------------------------------------------------------------------------
// Capabilities + what the browser may see
// -----------------------------------------------------------------------------

/**
 * What Behemoth can do for this site. `envSyntax` is filled in by check()
 * (it needs to read the file); stored as site.envSyntax after a check.
 */
function capabilitiesOf(site) {
  return {
    health: Boolean(site.healthUrl),
    logs: site.logs?.length || 0,
    env: !site.envFile ? 'none' : site.envSyntax === true ? 'supported' : site.envSyntax === false ? 'unsupported' : 'unknown',
    process: site.process?.kind && site.process.kind !== 'none' ? site.process.kind : null,
    database: Boolean(site.database?.uri),
    deploy: (site.deploy || []).length > 0,
    // Connected = its webhook passed a Test since its address / secret last changed.
    maintenance: Boolean(site.maintenance?.url && site.maintenance?.verifiedAt),
    firewall: site.firewall?.mode || 'none',
    agent: site.location === 'agent',
  };
}

function publicFirewall(f) {
  const mode = f?.mode || 'none';
  const cf = f?.cloudflare;
  return { mode, cloudflare: cf ? { accountId: cf.accountId, listId: cf.listId, listName: cf.listName, tokenSet: Boolean(cf.token), checkedAt: cf.checkedAt || null } : null, updatedBy: f?.updatedBy || null, updatedAt: f?.updatedAt || null };
}

/** The site as the browser sees it — never the sealed database URI. */
function publicSite(s) {
  return {
    id: String(s._id),
    name: s.name,
    slug: s.slug,
    description: s.description || '',
    location: s.location,
    agentId: s.agentId || null,
    domain: s.domain || '',
    healthUrl: s.healthUrl || '',
    root: s.root,
    envFile: s.envFile || '',
    envExample: s.envExample || '',
    logs: s.logs || [],
    process: s.process || { kind: 'none', name: '' },
    database: s.database ? { set: true, shown: s.database.shown || 'set', allowInsecure: Boolean(s.database.allowInsecure) } : null,
    capabilities: capabilitiesOf(s),
    // How SOC blocks reach this site (soc/firewalls.js) — never the Cloudflare token.
    firewall: publicFirewall(s.firewall),
    // Its maintenance webhook — never the secret.
    maintenance: require('../maintenance/webhooks').publicHook(s.maintenance),
    // The SOC block-list feed (agents/feed.js) — never the token itself.
    feed: s.feed ? { createdAt: s.feed.createdAt, createdBy: s.feed.createdBy, lastFetchAt: s.feed.lastFetchAt || null } : null,
    lastCheck: s.lastCheck || null,
    // Its web server (Phase 16) + where it would be applied.
    hosting: s.hosting || null,
    hostingMode: require('./hosting').mode(s),
    createdBy: s.createdBy,
    createdAt: s.createdAt,
    updatedBy: s.updatedBy,
    updatedAt: s.updatedAt,
  };
}

// -----------------------------------------------------------------------------
// Live checks (the wizard + "Check again")
// -----------------------------------------------------------------------------
const result = (field, ok, message) => ({ field, ok, message });
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer within ${ms / 1000} s`)), ms))]);

async function checkPathType(field, p, want, user) {
  try {
    const st = await files.stat(p, user);
    if (want === 'dir' && st.type !== 'dir') return result(field, false, `${p} is not a folder.`);
    if (want === 'file' && st.type !== 'file') return result(field, false, `${p} is not a file.`);
    return result(field, true, want === 'dir' ? `Folder found (owner ${st.owner || '?'}).` : `Found (${st.size ?? 0} bytes).`);
  } catch (err) {
    return result(field, false, err.status === 404 || /ENOENT|no such/i.test(err.message) ? `${p} doesn't exist.` : String(err.message).slice(0, 200));
  }
}

/**
 * Ask the site's agent about its paths in one go (exists / type, and the
 * first line of the .env.example — never file contents). → { check, firstLine }
 */
async function agentPaths(site, user) {
  const agents = require('../agents');
  const want = [{ path: site.root }, ...(site.envFile ? [{ path: site.envFile }] : []), ...(site.envExample ? [{ path: site.envExample, firstLine: true }] : []), ...site.logs.map((l) => ({ path: l.path }))];
  let info = null;
  let error = null;
  try {
    info = new Map((await agents.send(site.agentId, 'inspect', { paths: want }, { by: user })).map((x) => [x.path, x]));
  } catch (err) {
    error = err.message;
  }
  return {
    check: async (field, p, type, okText) => {
      if (error) return result(field, null, `Couldn't ask the agent: ${error}`);
      const x = info.get(p);
      if (!x?.exists) return result(field, false, `${p} ${x?.error && x.error !== 'not found' ? `— ${x.error}` : "doesn't exist on that server"}.`);
      if (type === 'dir' && x.type !== 'dir') return result(field, false, `${p} is not a folder.`);
      if (type === 'file' && x.type !== 'file') return result(field, false, `${p} is not a file.`);
      return result(field, true, okText || (type === 'dir' ? 'Folder found (on its server).' : `Found (${x.size ?? 0} bytes).`));
    },
    firstLine: (p) => {
      if (error) throw new Error(`Couldn't ask the agent: ${error}`);
      const x = info.get(p);
      if (!x?.exists) throw new Error(`${p} doesn't exist on that server.`);
      return x.firstLine || '';
    },
  };
}

async function check(draft, user) {
  const out = [];
  const site = normalise(draft); // throws 400 on invalid input — shown in the wizard

  // On another server: the agent looks at the paths (exists / type only).
  const viaAgent = site.location === 'agent' ? await agentPaths(site, user) : null;
  const pathCheck = (field, p, want) => (viaAgent ? viaAgent.check(field, p, want) : checkPathType(field, p, want, user));

  // Folder
  out.push(await pathCheck('root', site.root, 'dir'));

  // Domain → DNS
  if (site.domain) {
    try {
      const addrs = await withTimeout(dns.lookup(site.domain, { all: true }), 5000, 'DNS');
      out.push(result('domain', true, `Resolves to ${addrs.map((a) => a.address).slice(0, 4).join(', ')}.`));
    } catch (err) {
      out.push(result('domain', false, /ENOTFOUND|ENODATA/.test(err.code || err.message) ? `${site.domain} doesn't resolve (no DNS record yet?).` : String(err.message).slice(0, 200)));
    }
  }

  // Health check URL
  if (site.healthUrl) {
    const started = Date.now();
    try {
      const res = await fetch(site.healthUrl, { redirect: 'manual', signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'Behemoth-Sites/1.0' } });
      await res.body?.cancel();
      const ok = res.status >= 200 && res.status < 400;
      out.push(result('healthUrl', ok, `HTTP ${res.status} in ${Date.now() - started} ms${ok ? '' : ' — expected 2xx/3xx'}.`));
    } catch (err) {
      out.push(result('healthUrl', false, err.name === 'TimeoutError' ? 'No answer within 6 s.' : `Couldn't reach it: ${String(err.cause?.code || err.message).slice(0, 120)}.`));
    }
  }

  // .env + its example (and: is the example in Behemoth's env syntax?)
  let envSyntax = null;
  if (site.envFile) out.push(await pathCheck('envFile', site.envFile, 'file'));
  if (site.envExample) {
    try {
      const text = viaAgent ? viaAgent.firstLine(site.envExample) : (await files.readText(site.envExample, user)).text;
      const first = String(text).split('\n').find((l) => l.trim());
      envSyntax = ENV_SYNTAX_RE.test(first || '');
      out.push(
        result(
          'envExample',
          envSyntax ? true : null,
          envSyntax ? 'Written in Behemoth env syntax — the Environment Manager can edit this site.' : "Found, but not in Behemoth env syntax (first line '# @behemoth-env 1') — the Environment Manager won't edit this site's .env.",
        ),
      );
    } catch (err) {
      out.push(result('envExample', false, String(err.message).slice(0, 200)));
    }
  } else if (site.envFile) {
    out.push(result('envExample', null, "No .env.example given — the Environment Manager needs one (in Behemoth env syntax) to edit this site's .env."));
  }

  // Logs — readable by Behemoth's OWN user (that's who the Logs app reads as);
  // on an agent: the agent (root) reads them.
  if (viaAgent) for (const [i, l] of site.logs.entries()) out.push(await viaAgent.check(`logs.${i}`, l.path, 'file', `${l.label}: found — shipped to the SOC once the site is approved on its agent.`));
  for (const [i, l] of viaAgent ? [] : site.logs.entries()) {
    try {
      await fs.promises.access(l.path, fs.constants.R_OK);
      out.push(result(`logs.${i}`, true, `${l.label}: readable.`));
    } catch (err) {
      out.push(result(`logs.${i}`, false, err.code === 'ENOENT' ? `${l.path} doesn't exist (yet).` : `${l.path}: Behemoth's user can't read it (add it to the file's group, e.g. adm).`));
    }
  }

  // The process
  if (viaAgent) {
    if (site.process.kind !== 'none') out.push(result('process', null, `${site.process.kind} "${site.process.name}" is checked by the agent when you approve the site.`));
  } else if (site.process.kind === 'systemd') {
    if (process.platform !== 'linux') out.push(result('process', null, 'systemd is checked on a Linux server.'));
    else {
      const r = await services.exec('/usr/bin/systemctl', ['show', `${site.process.name}.service`, '--property=LoadState,ActiveState,SubState', '--no-pager'], 10_000);
      const p = Object.fromEntries(r.stdout.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      out.push(p.LoadState === 'loaded' ? result('process', p.ActiveState === 'active', `${site.process.name}.service is ${p.ActiveState} (${p.SubState}).`) : result('process', false, `No systemd unit called ${site.process.name}.service.`));
    }
  } else if (site.process.kind === 'pm2') {
    const pm2 = await services.pm2List();
    if (!pm2.available) out.push(result('process', null, pm2.reason));
    else {
      const app = pm2.apps.find((a) => a.name === site.process.name);
      out.push(app ? result('process', app.status === 'online', `PM2 app ${app.name}: ${app.status}.`) : result('process', false, `No PM2 app called ${site.process.name} (Behemoth sees PM2 for its own user only).`));
    }
  } else if (site.process.kind === 'docker') {
    // Through the Docker helper (Vessels): the site's compose stack, else a container by name.
    const vessels = require('../services/vessels');
    const why = vessels.unavailable();
    if (why) out.push(result('process', null, `Docker: ${why}`));
    else {
      try {
        const stack = await vessels.siteStack(site);
        if (stack) {
          const runningN = stack.containers.filter((c) => c.state === 'running').length;
          out.push(result('process', runningN > 0, `Compose stack ${stack.project}: ${runningN} of ${stack.containers.length || stack.services.length} running (an .env save runs "up").`));
        } else {
          const c = await vessels.containerState(site.process.name);
          out.push(result('process', c.running && c.health !== 'unhealthy', `Container ${c.name}: ${c.status}${c.health ? ` (${c.health})` : ''}.`));
        }
      } catch (err) {
        out.push(result('process', false, err.status === 404 ? `No container called ${site.process.name} (and no compose.yaml in ${site.root}).` : `Docker: ${err.message}`));
      }
    }
  }

  // The database (connect + ping)
  if (draft.database?.uri) {
    const client = new MongoClient(String(draft.database.uri).trim(), { serverSelectionTimeoutMS: 6000, connectTimeoutMS: 6000, appName: 'behemoth-sites' });
    try {
      await client.connect();
      await client.db().command({ ping: 1 });
      out.push(result('database', true, `Connected (database "${client.db().databaseName}").`));
    } catch (err) {
      out.push(result('database', false, `Couldn't connect: ${String(err.message).slice(0, 160)}`));
    } finally {
      await client.close().catch(() => {});
    }
  }

  return { results: out, envSyntax, ok: out.every((r) => r.ok !== false) };
}

// -----------------------------------------------------------------------------
// CRUD
// -----------------------------------------------------------------------------
/** The Uptime app keeps a default monitor per site (uptime/index.js syncSites) — in the background. */
function uptimeSync() {
  require('../uptime')
    .syncSites()
    .catch(() => {});
}

async function mustHaveAgent(doc) {
  if (doc.location === 'agent' && !(await require('../agents').get(doc.agentId))) throw httpError(400, "That server's agent doesn't exist (any more) — pick another one.");
}

/**
 * + agent: { id, name, online, status: approved | changed | not_approved }
 * for sites on another server (status = is what Behemoth has the same as
 * what the agent approved?).
 */
function withAgent(pub, s, agentsById) {
  if (s.location !== 'agent') return pub;
  const a = agentsById.get(String(s.agentId));
  const { siteHash, siteToEntry } = require('../agents/hash');
  const approval = a ? require('../agents').approvalOf(a, String(s._id), siteHash(siteToEntry(s))) : { status: 'not_approved' };
  return { ...pub, agent: a ? { id: a.id, name: a.name, online: a.online, ...approval } : { id: s.agentId, name: '(removed)', online: false, status: 'not_approved' } };
}
const agentMap = async () => new Map((await require('../agents').list()).map((a) => [a.id, a]));

async function list() {
  await ensureIndexes();
  const all = await col().find({}).sort({ name: 1 }).toArray();
  const byId = all.some((s) => s.location === 'agent') ? await agentMap() : new Map();
  return all.map((s) => withAgent(publicSite(s), s, byId));
}

async function byId(id) {
  if (!ObjectId.isValid(String(id))) return null;
  return col().findOne({ _id: new ObjectId(String(id)) });
}

async function get(id) {
  const s = await byId(id);
  if (!s) throw httpError(404, 'No such site.');
  return withAgent(publicSite(s), s, s.location === 'agent' ? await agentMap() : new Map());
}

/** A slug nobody uses yet: "shop", "shop-2"… */
async function freeSlug(name, exceptId) {
  const base = slugify(name);
  for (let i = 1; i < 1000; i += 1) {
    const slug = i === 1 ? base : `${base}-${i}`;
    const hit = await col().findOne({ slug, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }, { projection: { _id: 1 } });
    if (!hit) return slug;
  }
  throw httpError(409, 'Too many sites with that name.');
}

/** Create — runs the checks once and keeps their summary (envSyntax, lastCheck). */
async function create(body, by, user) {
  await ensureIndexes();
  const doc = normalise(body);
  await mustHaveAgent(doc);
  if (await col().findOne({ name: doc.name }, { projection: { _id: 1 } })) throw httpError(409, 'Another site already has that name.');
  const checked = await check(body, user).catch(() => null);
  const now = new Date();
  const full = {
    ...doc,
    slug: await freeSlug(doc.name),
    envSyntax: checked?.envSyntax ?? null,
    lastCheck: checked ? { at: now, ok: checked.ok, problems: checked.results.filter((r) => r.ok === false).length } : null,
    createdBy: by,
    createdAt: now,
    updatedBy: by,
    updatedAt: now,
  };
  require('./hosting').validate(full); // bad hosting fields → 400 before saving
  const r = await col().insertOne(full);
  const saved = { ...full, _id: r.insertedId };
  uptimeSync();
  return withAgent(publicSite(saved), saved, saved.location === 'agent' ? await agentMap() : new Map());
}

async function update(id, body, by, user) {
  const s = await byId(id);
  if (!s) throw httpError(404, 'No such site.');
  const doc = normalise(body, s);
  await mustHaveAgent(doc);
  if (await col().findOne({ name: doc.name, _id: { $ne: s._id } }, { projection: { _id: 1 } })) throw httpError(409, 'Another site already has that name.');
  // The check needs the REAL database URI to test it: the new one if sent,
  // else the stored (sealed) one.
  const forCheck = { ...body, database: body?.database?.uri ? body.database : s.database && !body?.database?.remove ? { uri: secretBox.open(s.database.uri) } : null };
  const checked = await check(forCheck, user).catch(() => null);
  const now = new Date();
  const set = {
    ...doc,
    slug: doc.name === s.name ? s.slug : await freeSlug(doc.name, s._id),
    envSyntax: checked?.envSyntax ?? s.envSyntax ?? null,
    lastCheck: checked ? { at: now, ok: checked.ok, problems: checked.results.filter((r) => r.ok === false).length } : s.lastCheck,
    updatedBy: by,
    updatedAt: now,
  };
  require('./hosting').validate({ ...s, ...set }); // bad hosting fields → 400 before saving
  await col().updateOne({ _id: s._id }, { $set: set });
  const saved = { ...s, ...set };
  uptimeSync();
  return withAgent(publicSite(saved), saved, saved.location === 'agent' ? await agentMap() : new Map());
}

/** Re-run the checks for a stored site (and remember the summary). */
async function recheck(id, user) {
  const s = await byId(id);
  if (!s) throw httpError(404, 'No such site.');
  const body = { ...publicSite(s), database: s.database ? { uri: secretBox.open(s.database.uri), allowInsecure: s.database.allowInsecure } : null };
  const checked = await check(body, user);
  const now = new Date();
  await col().updateOne({ _id: s._id }, { $set: { envSyntax: checked.envSyntax, lastCheck: { at: now, ok: checked.ok, problems: checked.results.filter((r) => r.ok === false).length } } });
  return { ...checked, site: publicSite({ ...s, envSyntax: checked.envSyntax, lastCheck: { at: now, ok: checked.ok } }) };
}

async function remove(id) {
  const s = await byId(id);
  if (!s) throw httpError(404, 'No such site.');
  await col().deleteOne({ _id: s._id });
  uptimeSync();
  return publicSite(s);
}

/**
 * For other parts of Behemoth (later phases): a site with its database URI
 * OPENED — server-side only, never for the browser.
 */
async function internal(id) {
  const s = await byId(id);
  if (!s) return null;
  return { ...s, id: String(s._id), databaseUri: s.database ? secretBox.open(s.database.uri) : null };
}

// -----------------------------------------------------------------------------
// Firewall: how the SOC's blocks reach this site (soc/firewalls.js)
// -----------------------------------------------------------------------------
/**
 * { mode: none | behemoth | feed | cloudflare,
 *   cloudflare: { accountId, listId?, listName?, token? } }
 * Cloudflare: the token is checked against the list (or the list is made,
 * "behemoth_blocklist", when no list ID is given) and stored SEALED; leave
 * the token empty to keep the stored one. After saving, the blocks already
 * in force are pushed to a new firewall in the background.
 */
async function setFirewall(id, body, by) {
  const s = await byId(id);
  if (!s) throw httpError(404, 'No such site.');
  const firewalls = require('../soc/firewalls');
  const mode = String(body?.mode || 'none');
  if (!firewalls.MODES.includes(mode)) throw httpError(400, 'Firewall: none, behemoth, feed or cloudflare.');
  const fw = { mode, updatedBy: by, updatedAt: new Date() };
  const notes = [];
  if (mode === 'behemoth' && s.location === 'agent') {
    const a = await require('../agents').get(s.agentId);
    if (!a) throw httpError(400, "This site's agent doesn't exist any more.");
    if (!['nft', 'ufw'].includes(a.firewall)) notes.push(`The agent on ${a.name} reports no firewall (install nftables there) — blocks will fail until it has one.`);
  }
  if (mode === 'feed' && !s.feed) notes.push('Make a feed token (App package) and give your firewall the feed address with it.');
  if (mode === 'cloudflare') {
    const cf = body?.cloudflare || {};
    const old = s.firewall?.cloudflare || null;
    const accountId = String(cf.accountId || old?.accountId || '').trim().toLowerCase();
    const tokenText = String(cf.token || '').trim();
    if (!tokenText && !old?.token) throw httpError(400, 'Cloudflare: an API token with "Account Filter Lists: Edit" is needed.');
    const token = tokenText || secretBox.open(old.token);
    const cloudflare = require('../soc/cloudflare');
    const list = String(cf.listId || '').trim()
      ? await cloudflare.checkList({ accountId, listId: String(cf.listId).trim(), token })
      : await cloudflare.ensureList({ accountId, token, name: String(cf.listName || 'behemoth_blocklist').trim() });
    fw.cloudflare = { accountId, listId: list.id, listName: list.name, token: secretBox.seal(token), checkedAt: new Date() };
    notes.push(`In Cloudflare, add ONE custom WAF rule (Security → WAF → Custom rules) for the zone(s): expression (ip.src in $${list.name}), action Block.`);
  }
  await col().updateOne({ _id: s._id }, { $set: { firewall: fw } });
  // Bring a new firewall up to date with the blocks already in force.
  const key = mode === 'behemoth' && s.location === 'agent' ? `agent:${s.agentId}` : mode === 'cloudflare' ? `cf:${fw.cloudflare.accountId}:${fw.cloudflare.listId}` : null;
  if (key) firewalls.sync(key).catch(() => {});
  return { name: s.name, firewall: publicFirewall(fw), notes, auditNote: `firewall → ${mode}` };
}

// -----------------------------------------------------------------------------
// Sites on another server: approval on its agent (the AGENT's code)
// -----------------------------------------------------------------------------

/** Send the site (folder, .env, logs, process) to its agent to approve. */
async function approveOnAgent(id, code, by) {
  const s = await byId(id);
  if (!s) throw httpError(404, 'No such site.');
  if (s.location !== 'agent') throw httpError(400, 'This site is on this server — nothing to approve on an agent.');
  const { siteToEntry } = require('../agents/hash');
  await require('../agents').send(s.agentId, 'approve', { entry: siteToEntry(s), code }, { by });
  return { name: s.name, auditNote: 'approved on its agent' };
}

/** Take the site off its agent's allow-list (Behemoth can't touch its files any more). */
async function removeFromAgent(id, code, by) {
  const s = await byId(id);
  if (!s) throw httpError(404, 'No such site.');
  if (s.location !== 'agent') throw httpError(400, 'This site is on this server.');
  await require('../agents').send(s.agentId, 'remove', { id: String(s._id), code }, { by });
  return { name: s.name, auditNote: 'removed from its agent' };
}

module.exports = { list, get, create, update, remove, check, recheck, internal, approveOnAgent, removeFromAgent, setFirewall, capabilitiesOf, LOG_FORMATS, PROCESS_KINDS };
