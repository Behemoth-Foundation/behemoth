/**
 * =============================================================================
 * services/apps.js — The App Store: which of Behemoth's apps are switched on
 * =============================================================================
 * Not every server needs every app (a box with one static site may never
 * want the Database explorer or the Vault). An admin switches apps on or off
 * in the App Store; the choice is for the WHOLE Behemoth (every account).
 *
 * Switching an app OFF does three things:
 *   1. it disappears from everyone's desktop (GET /api/auth/me →
 *      capabilities.apps.disabled; desktop/apps.jsx appsFor());
 *   2. its API is CLOSED: every request under its routes (ROUTES below)
 *      gets 404 { code: 'APP_DISABLED' } (gate(), mounted in app.js before
 *      the app's router) — hiding a button is not a security control, a
 *      closed route is;
 *   3. its background work stops where it has any — the Uptime monitor's
 *      timers, the Overview's metrics sampler (lifecycle(): started / stopped
 *      on the switch, no restart). Data is KEPT: switching the app back on
 *      picks up where it left off.
 *   4. its server code isn't even loaded until first used while on (app.js
 *      lazyRoute()) — the footprint of an app nobody uses is close to zero.
 * Search (routes/search.js) also leaves out groups whose app is off.
 *
 * CORE apps can't be switched off — Behemoth itself needs them: Sites (what
 * everything else is about), Security (the SOC engine behind blocks, agents
 * and alerts), Users, Settings, About and the App Store itself.
 *
 * Stored in MongoDB "behemothSettings" { _id: 'apps', disabled: [ids],
 * updatedBy, updatedAt }, cached in memory (one Behemoth process). Every
 * change is audited (console.apps.changed — routes/apps.js).
 * =============================================================================
 */

const db = require('../config/db');
const config = require('../config/env');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const col = () => db.getClient().db().collection('behemothSettings');

/**
 * Every app the store knows. routes: API path prefixes that belong to it
 * (longest match wins — /api/ops/jobs is Jobs, the rest of /api/ops is
 * Deploy). hostOnly: hidden anyway in a container — unless viaHostAgent and
 * a host agent is set up (agents/host.js, Phase 18b). defaultOff: OFF until
 * someone switches it on (kept in behemothSettings.apps.on).
 */
const CATALOG = [
  { id: 'sites', category: 'Sites', name: 'Sites', core: true, description: 'The websites and apps Behemoth looks after — every other app works per site.' },
  { id: 'overview', category: 'Server', name: 'Overview', routes: ['/api/system/overview', '/api/system/metrics'], description: 'Live CPU, memory, disk and network for the server, with history.' },
  { id: 'processes', category: 'Server', name: 'Processes', routes: ['/api/system/processes'], description: 'Every running process; end one (with a 2FA code).' },
  { id: 'services', category: 'Server', name: 'Services', hostOnly: true, viaHostAgent: true, routes: ['/api/system/services'], description: 'systemd and PM2 services: start, stop, restart.' },
  { id: 'logs', category: 'Server', name: 'Logs', routes: ['/api/logs'], description: "Live logs: Behemoth's own, nginx, the journal and every site's logs." },
  { id: 'files', category: 'Server', name: 'Files', routes: ['/api/files'], description: 'The whole disk through the root helper, with hard safety rules.' },
  { id: 'env', category: 'Sites', name: 'Environment Manager', routes: ['/api/env'], description: "Edit Behemoth's and the sites' .env settings safely, with backups." },
  { id: 'security', category: 'Security', name: 'Security', core: true, description: 'The SOC: detection rules, alerts, incidents, blocks and firewalls.' },
  { id: 'uptime', category: 'Sites', name: 'Uptime', routes: ['/api/uptime'], description: 'Up / down monitors, response times, certificate and domain expiry.' },
  { id: 'backups', category: 'Data', name: 'Backups', routes: ['/api/backups'], description: 'Encrypted backups of Behemoth, your sites and any folder — to S3, SFTP, FTP(S), WebDAV, SMB, cloud drives or a disk. One-button restore, monthly proof.' },
  { id: 'database', category: 'Data', name: 'Database', routes: ['/api/dbx'], description: "A read-only explorer for Behemoth's and the sites' MongoDB databases." },
  { id: 'changes', category: 'Sites', name: 'Changes', routes: ['/api/changes'], description: 'Who changed what, and maintenance windows with notices to the sites.' },
  { id: 'deploy', category: 'Sites', name: 'Deploy', hostOnly: true, routes: ['/api/ops'], description: "Deploy and update Behemoth; run the sites' deploy scripts." },
  // No routes: the Sites app uses /api/agents too — switching Agents off only hides the app.
  { id: 'agents', category: 'Server', name: 'Agents', description: 'Your other servers through the Behemoth agent: health, what is approved on them, signed rolling agent updates and a test console.' },
  { id: 'updates', category: 'Server', name: 'Updates', routes: ['/api/updates'], description: 'Everything that needs updating in one place — Ubuntu, Node.js, each site\'s npm packages, Behemoth itself — fixed with one button, health-checked, announced as maintenance.' },
  { id: 'vessels', category: 'Server', name: 'Vessels', hostOnly: true, viaHostAgent: true, defaultOff: true, routes: ['/api/vessels'], description: 'Containers (Docker): start, stop, logs, a terminal, images, volumes and networks — through a root helper that passes on a checked subset of Docker, never the docker group.' },
  { id: 'ai', category: 'Tools', name: 'AI', defaultOff: true, routes: ['/api/ai'], description: 'Local AI engines (Ollama, llama.cpp, vLLM) as containers on your servers, and a chat with them — or with cloud models.' },
  { id: 'jobs', category: 'Server', name: 'Jobs', routes: ['/api/ops/jobs'], description: 'Cron jobs and systemd timers: see them, run one now.' },
  { id: 'users', category: 'Behemoth', name: 'Users', core: true, description: 'Accounts, roles and 2FA.' },
  { id: 'vault', category: 'Security', name: 'Vault', routes: ['/api/vault'], description: 'An end-to-end encrypted password vault.' },
  { id: 'settings', category: 'Behemoth', name: 'Settings', core: true, description: 'Your theme, wallpaper and account.' },
  { id: 'appstore', category: 'Behemoth', name: 'App Store', core: true, description: 'Switch apps on and off.' },
  { id: 'about', category: 'Behemoth', name: 'About', core: true, description: 'Version and what Behemoth is.' },
];
const BY_ID = new Map(CATALOG.map((a) => [a.id, a]));
/** The App Store's groups, in this order (Custom: .bhm apps, a later phase). */
const CATEGORIES = ['Sites', 'Server', 'Security', 'Data', 'Tools', 'Custom', 'Behemoth'];

// Route prefix → app, longest first (so /api/ops/jobs beats /api/ops).
const ROUTES = CATALOG.flatMap((a) => (a.routes || []).map((r) => [r, a.id])).sort((x, y) => y[0].length - x[0].length);

let disabled = new Set(CATALOG.filter((a) => a.defaultOff).map((a) => a.id)); // off-by-default apps: off even before the first load
let loaded = false;

/** Read the stored choice (once; then kept in memory). */
async function load() {
  const doc = await col().findOne({ _id: 'apps' });
  disabled = new Set((doc?.disabled || []).filter((id) => BY_ID.has(id) && !BY_ID.get(id).core));
  // Off-by-default apps stay off until someone switched them on.
  const on = new Set(doc?.on || []);
  for (const a of CATALOG) if (a.defaultOff && !on.has(a.id)) disabled.add(a.id);
  loaded = true;
}

/** Is this app switched on? (Before the first load, everything is.) */
const isEnabled = (id) => !disabled.has(id);

/** Which app an API path belongs to (or null). */
function appOfPath(p) {
  for (const [prefix, id] of ROUTES) if (p === prefix || p.startsWith(`${prefix}/`) || p.startsWith(`${prefix}?`)) return id;
  return null;
}

/**
 * Express middleware for /api: a request to a switched-off app's routes →
 * 404 APP_DISABLED (before the app's own router runs).
 */
function gate(req, res, next) {
  const id = appOfPath(req.originalUrl.split('?')[0]);
  if (id && !isEnabled(id)) return res.status(404).json({ error: `The ${BY_ID.get(id).name} app is switched off (App Store).`, code: 'APP_DISABLED' });
  return next();
}

/** The store's list: every app with on / off, core and why it may be hidden. */
function catalog({ hostAgent = false } = {}) {
  return CATALOG.map(({ id, name, category, description, core, hostOnly, viaHostAgent }) => ({
    id,
    name,
    category,
    description,
    core: Boolean(core),
    enabled: isEnabled(id),
    // In a container the host-only apps are hidden whatever the switch says.
    unavailable: hostOnly && config.container && !(viaHostAgent && hostAgent) ? (viaHostAgent ? 'Behemoth runs in a container — set up a host agent (Agents app → “Behemoth’s host”) to use it.' : 'Not available when Behemoth runs in a container.') : null,
  }));
}

/** Switch one app on / off. → { id, name, enabled } */
async function set(id, enabled, by) {
  if (!loaded) await load();
  const app = BY_ID.get(String(id));
  if (!app) throw httpError(404, 'No such app.');
  if (app.core && !enabled) throw httpError(400, `${app.name} is part of Behemoth itself and can't be switched off.`);
  const next = new Set(disabled);
  if (enabled) next.delete(app.id);
  else next.add(app.id);
  const on = CATALOG.filter((a) => a.defaultOff && !next.has(a.id)).map((a) => a.id);
  await col().updateOne({ _id: 'apps' }, { $set: { disabled: [...next].filter((x) => !BY_ID.get(x).defaultOff).sort(), on, updatedBy: by, updatedAt: new Date() } }, { upsert: true });
  const was = isEnabled(app.id);
  disabled = next;
  if (was !== Boolean(enabled)) runHook(app.id, enabled ? 'start' : 'stop');
  return { id: app.id, name: app.name, enabled: Boolean(enabled) };
}

// -----------------------------------------------------------------------------
// Background work that starts / stops with the switch (no restart needed)
// -----------------------------------------------------------------------------
const log = require('../utils/logger')('apps');
const lifecycles = new Map(); // id → { start, stop }

/** An app's background work: started now if the app is on, and on every switch after. */
function lifecycle(id, hooks) {
  lifecycles.set(id, hooks);
  if (isEnabled(id)) runHook(id, 'start');
}
function runHook(id, which) {
  const fn = lifecycles.get(id)?.[which];
  if (!fn) return;
  Promise.resolve()
    .then(fn)
    .catch((err) => log.error(`${BY_ID.get(id)?.name || id}: couldn't ${which}: ${err.message}`));
}

/** For /api/auth/me: what the desktop must hide. */
const disabledList = () => [...disabled];

module.exports = { CATALOG, CATEGORIES, load, isEnabled, appOfPath, gate, catalog, set, disabledList, lifecycle };
